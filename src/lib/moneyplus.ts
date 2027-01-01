import { isoDay } from "./day";
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db, accounts, favourites, dues, goals, goalContributions, transactions, type Transaction } from "@/db";
import { ACCOUNT_KINDS, formatINR, toPaise, transactionInputSchema, type TransactionInput } from "./money";
import { createTransactions, createReminders } from "./create";
import { fmtLocal } from "./time";
import { summarize, listTransactions, shiftMonth } from "./finance";

const day = isoDay();

// ------------------------------------------------------------- accounts

export const accountInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(ACCOUNT_KINDS).default("bank"),
  openingBalance: z.coerce.number().min(-100_000_000).max(100_000_000).default(0),
  // Credit cards only.
  creditLimit: z.coerce.number().min(0).max(100_000_000).nullish(),
  statementDay: z.coerce.number().int().min(1).max(31).nullish(),
  dueDay: z.coerce.number().int().min(1).max(31).nullish(),
  payFromId: z.string().uuid().nullish(),
  /** Uses this other card's limit (cards that share one limit). */
  sharedLimitId: z.string().uuid().nullish(),
});

/** Columns for an account from the form. Card fields are cleared for other kinds. */
export function accountRow(d: z.infer<typeof accountInputSchema>) {
  const card = d.kind === "card";
  return {
    name: d.name,
    kind: d.kind,
    openingBalancePaise: toPaise(d.openingBalance),
    // A card that shares another card's limit has no limit of its own.
    creditLimitPaise: card && d.creditLimit && !d.sharedLimitId ? toPaise(d.creditLimit) : null,
    sharedLimitId: card ? d.sharedLimitId || null : null,
    statementDay: card ? d.statementDay || null : null,
    dueDay: card ? d.dueDay || null : null,
    payFromId: card ? d.payFromId || null : null,
  };
}

/**
 * Once you use accounts, a "Cash" one is added (₹0 to start) so cash in hand has a balance and
 * shows in every "paid with / from" picker. Only once: archive or delete it and it stays gone.
 */
async function ensureCashAccount(rows: (typeof accounts.$inferSelect)[]) {
  if (!rows.length) return null;
  const { getSetting, setSetting } = await import("./settings");
  const done = await getSetting<boolean>("cashAccountAdded");
  if (rows.some((a) => a.kind === "cash")) {
    // You already keep one: never add another, even if you remove it later.
    if (!done) await setSetting("cashAccountAdded", true);
    return null;
  }
  if (done) return null;
  await setSetting("cashAccountAdded", true);
  const [c] = await db().insert(accounts).values({ name: "Cash", kind: "cash", openingBalancePaise: 0 }).returning();
  return c;
}

/** Accounts with current balances (opening + income − expenses ± transfers). */
export async function listAccounts() {
  let rows = await db().select().from(accounts).where(eq(accounts.archived, false)).orderBy(asc(accounts.createdAt));
  if (!rows.length) return [];
  const cash = await ensureCashAccount(rows).catch(() => null);
  if (cash) rows = [...rows, cash];
  const sums = await db()
    .select({
      accountId: transactions.accountId,
      toAccountId: transactions.toAccountId,
      type: transactions.type,
      total: sql<number>`sum(${transactions.amountPaise})`.mapWith(Number),
    })
    .from(transactions)
    .groupBy(transactions.accountId, transactions.toAccountId, transactions.type);
  const cards = rows.some((a) => a.kind === "card") ? await import("./cards").then((m) => m.cardSummaries()) : new Map();
  return rows.map((a) => {
    let bal = a.openingBalancePaise;
    for (const s of sums) {
      if (s.accountId === a.id) bal += s.type === "income" ? s.total : -s.total;
      if (s.type === "transfer" && s.toAccountId === a.id) bal += s.total;
    }
    return { ...a, balancePaise: bal, card: cards.get(a.id) ?? null };
  });
}

/**
 * Everything that moved money in or out of one account, newest first, each with the
 * balance right after it (so the list reads like a bank statement).
 */
export async function accountEntries(id: string, limit = 300) {
  const [a] = await db().select().from(accounts).where(eq(accounts.id, id));
  if (!a) return null;
  const rows = await db()
    .select()
    .from(transactions)
    .where(sql`${transactions.accountId} = ${id} or ${transactions.toAccountId} = ${id}`)
    .orderBy(asc(transactions.date), asc(transactions.createdAt));
  const names = new Map((await db().select({ id: accounts.id, name: accounts.name }).from(accounts)).map((x) => [x.id, x.name]));
  let bal = a.openingBalancePaise;
  let inPaise = 0;
  let outPaise = 0;
  const out = rows.map((t) => {
    // A transfer into this account adds; everything else from it is income (+) or spending/moving out (−).
    const incoming = t.type === "transfer" ? t.toAccountId === id && t.accountId !== id : t.type === "income";
    const signed = incoming ? t.amountPaise : -t.amountPaise;
    bal += signed;
    if (signed > 0) inPaise += signed;
    else outPaise -= signed;
    const other = t.type === "transfer" ? (incoming ? t.accountId : t.toAccountId) : null;
    return { ...t, signedPaise: signed, balanceAfterPaise: bal, otherAccountName: other ? names.get(other) ?? null : null };
  });
  return {
    account: { id: a.id, name: a.name, kind: a.kind, openingBalancePaise: a.openingBalancePaise, balancePaise: bal },
    inPaise,
    outPaise,
    count: out.length,
    entries: out.reverse().slice(0, limit),
  };
}

/**
 * Spending and income that isn't on any account, so it can't show up in a balance.
 * `trackedFrom` is the day your first account was added: entries before it are already
 * inside your starting balances, so putting them on an account would count them twice.
 */
export async function unassignedEntries() {
  const rows = await db()
    .select()
    .from(transactions)
    .where(and(isNull(transactions.accountId), isNull(transactions.toAccountId)))
    .orderBy(desc(transactions.date), desc(transactions.createdAt));
  const accs = await db().select({ id: accounts.id, createdAt: accounts.createdAt }).from(accounts);
  const started = Object.fromEntries(accs.map((a) => [a.id, fmtLocal(a.createdAt, "yyyy-MM-dd")]));
  const trackedFrom = Object.values(started).sort()[0] ?? null;
  return { entries: rows, trackedFrom, started };
}

/** Put several entries on one account in one go (one Undo). */
export async function assignAccount(ids: string[], accountId: string) {
  const [acc] = await db().select().from(accounts).where(eq(accounts.id, accountId));
  if (!acc) throw new Error("Account not found");
  const undo = await import("./undo");
  return undo.recorded({ title: `Put ${ids.length} ${ids.length === 1 ? "entry" : "entries"} on ${acc.name}`, kind: "edit" }, async (rec) => {
    rec(await undo.snap("transactions", ids));
    // Only entries still without an account (a transfer keeps its own sides).
    const done = await db()
      .update(transactions)
      .set(acc.kind === "card" || acc.kind === "cash" ? { accountId, method: sql`coalesce(${transactions.method}, ${acc.kind})` } : { accountId })
      .where(and(inArray(transactions.id, ids), isNull(transactions.accountId), isNull(transactions.toAccountId), sql`${transactions.type} <> 'transfer'`))
      .returning({ id: transactions.id });
    await import("./cards").then((m) => m.syncCardsFor([accountId])).catch(() => null);
    return done.length;
  });
}

// ------------------------------------------------------------- favourites

export const favouriteInputSchema = z.object({
  label: z.string().trim().min(1).max(40),
  payload: transactionInputSchema.omit({ date: true }),
});

export async function listFavourites() {
  return db().select().from(favourites).orderBy(asc(favourites.sortOrder), asc(favourites.createdAt));
}

/** Log a favourite as today's entry. */
export async function logFavourite(id: string, now = new Date(), opts: { force?: boolean } = {}) {
  const [f] = await db().select().from(favourites).where(eq(favourites.id, id));
  if (!f) return null;
  const input = { ...(f.payload as Omit<TransactionInput, "date">), date: fmtLocal(now, "yyyy-MM-dd") };
  if (!opts.force) {
    const duplicate = await findDuplicate(input);
    if (duplicate) return { duplicate };
  }
  const [tx] = await createTransactions([input]);
  return { transaction: tx };
}

const shiftDay = (d: string, n: number) => new Date(new Date(`${d}T12:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);

/**
 * An entry that looks like the one about to be saved (same type and amount, same note —
 * or same category when there's no note — on the same account), so a double tap or a
 * re-entry can be caught. Same day always counts; within a week counts unless it's
 * something you log all the time (3+ times in the last 30 days, e.g. daily lunch).
 */
export async function findDuplicate(t: { type: string; amount: number; note?: string | null; category: string; date: string; accountId?: string | null }) {
  const paise = toPaise(t.amount);
  const note = (t.note || "").trim().toLowerCase();
  const rows = await db()
    .select()
    .from(transactions)
    .where(and(eq(transactions.type, t.type), eq(transactions.amountPaise, paise), gte(transactions.date, shiftDay(t.date, -30)), lt(transactions.date, shiftDay(t.date, 2))));
  const same = rows.filter(
    (r) =>
      (note ? (r.note || "").trim().toLowerCase() === note : !r.note && r.category.toLowerCase() === t.category.toLowerCase()) &&
      (!t.accountId || !r.accountId || r.accountId === t.accountId),
  );
  if (!same.length) return null;
  const sameDay = same.find((r) => r.date === t.date);
  const week = same.filter((r) => r.date >= shiftDay(t.date, -7)).sort((a, b) => b.date.localeCompare(a.date));
  const hit = sameDay ?? (same.length < 3 ? week[0] : undefined);
  if (!hit) return null;
  const [acc] = hit.accountId ? await db().select({ name: accounts.name }).from(accounts).where(eq(accounts.id, hit.accountId)) : [];
  return { id: hit.id, date: hit.date, note: hit.note, category: hit.category, amountPaise: hit.amountPaise, type: hit.type, accountName: acc?.name ?? null, sameDay: !!sameDay };
}
export type Duplicate = NonNullable<Awaited<ReturnType<typeof findDuplicate>>>;

/** Entries you log often (same note + amount, 3+ times in 60 days) that aren't favourites yet. */
export async function suggestFavourites(now = new Date()) {
  const since = fmtLocal(new Date(now.getTime() - 60 * 86400000), "yyyy-MM-dd");
  const rows = await db()
    .select({
      note: transactions.note,
      category: transactions.category,
      amountPaise: transactions.amountPaise,
      method: transactions.method,
      n: sql<number>`count(*)`.mapWith(Number),
    })
    .from(transactions)
    .where(and(eq(transactions.type, "expense"), gte(transactions.date, since)))
    .groupBy(transactions.note, transactions.category, transactions.amountPaise, transactions.method)
    .having(sql`count(*) >= 3`)
    .orderBy(desc(sql`count(*)`))
    .limit(5);
  const favs = await listFavourites();
  const key = (note: string | null, amt: number) => `${(note || "").toLowerCase()}|${amt}`;
  const have = new Set(favs.map((f) => key((f.payload as TransactionInput).note || null, toPaise((f.payload as TransactionInput).amount))));
  return rows
    .filter((r) => !have.has(key(r.note, r.amountPaise)))
    .map((r) => ({
      label: `${r.note || r.category} ${formatINR(r.amountPaise)}`,
      count: r.n,
      payload: { type: "expense" as const, amount: r.amountPaise / 100, category: r.category, note: r.note, method: r.method as TransactionInput["method"] },
    }));
}

// ------------------------------------------------------------- dues (split & owe)

export const dueInputSchema = z.object({
  person: z.string().trim().min(1).max(60),
  direction: z.enum(["they_owe", "i_owe"]),
  amount: z.coerce.number().positive().max(100_000_000),
  note: z.string().trim().max(200).nullish(),
  /** Remind me to collect/pay on this date (default: 3 days). null = no reminder. */
  remindOn: day.nullish(),
});
export type DueInput = z.infer<typeof dueInputSchema>;

export async function createDues(items: DueInput[], now = new Date()) {
  if (!items.length) return [];
  const { recorded, removed, money } = await import("./undo");
  return recorded(
    {
      title:
        items.length === 1
          ? `Added: ${items[0].direction === "they_owe" ? `${items[0].person} owes you` : `you owe ${items[0].person}`} ${money(toPaise(items[0].amount))}`
          : `Added ${items.length} dues`,
      kind: "add",
    },
    async (rec) => {
      const out = await insertDues(items, now);
      rec(removed("dues", out.map((d) => d.id)));
      return out;
    },
  );
}

async function insertDues(items: DueInput[], now: Date) {
  const out = [];
  for (const d of items) {
    // No date given (AI sends null, the form leaves it empty) → follow up in 3 days.
    const remindOn = d.remindOn || fmtLocal(new Date(now.getTime() + 3 * 86400000), "yyyy-MM-dd");
    let reminderId: string | null = null;
    if (remindOn) {
      const [r] = await createReminders([
        {
          title: d.direction === "they_owe" ? `Collect ${formatINR(toPaise(d.amount))} from ${d.person}` : `Pay back ${d.person} ${formatINR(toPaise(d.amount))}`,
          notes: d.note || null,
          date: remindOn,
          time: "19:00",
          recurrence: "none",
          interval: 1,
          priority: "normal",
          category: "money",
        },
      ]);
      reminderId = r.id;
    }
    const [row] = await db()
      .insert(dues)
      .values({ person: d.person, direction: d.direction, amountPaise: toPaise(d.amount), note: d.note || null, reminderId })
      .returning();
    out.push(row);
  }
  return out;
}

/** Tie an income/expense entry to a debt: start a new one from it, or count it against one already open. */
export const debtLinkSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    person: z.string().trim().min(1).max(60),
    /** Part of the entry that's owed (default: all of it). */
    amount: z.coerce.number().positive().max(100_000_000).nullish(),
    note: z.string().trim().max(200).nullish(),
  }),
  z.object({ action: z.literal("settle"), dueId: z.string().min(1) }),
]);
export type DebtLink = z.infer<typeof debtLinkSchema>;

/** Why this link can't be made (checked before anything is saved), or null if it's fine. */
export async function checkDebtLink(type: string, amount: number, link: DebtLink): Promise<string | null> {
  if (type !== "expense" && type !== "income") return "Only expenses and income can be linked to a debt";
  if (link.action === "create") return link.amount && link.amount > amount ? "The debt can't be more than the entry" : null;
  const [d] = await db().select().from(dues).where(eq(dues.id, link.dueId));
  if (!d || d.settledAt) return "That debt is already settled";
  if (d.direction !== (type === "expense" ? "i_owe" : "they_owe")) {
    return type === "expense" ? `${d.person} owes you — log their payback as income` : `You owe ${d.person} — log paying them as an expense`;
  }
  return null;
}

type TxLike = { id: string; type: string; amountPaise: number; note: string | null; category: string };

/**
 * An expense → "X owes me for this" (new) or "paying back X" (existing i_owe).
 * An income → "borrowed from X" (new) or "X paid me back" (existing they_owe).
 * The entry itself is the payment, so settling never logs a second entry.
 * A smaller payment than the debt just lowers what's left.
 */
export async function linkDebt(tx: TxLike, link: DebtLink, now = new Date()) {
  if (tx.type !== "expense" && tx.type !== "income") throw new Error("Only expenses and income can be linked to a debt");
  if (link.action === "create") {
    const paise = link.amount ? toPaise(link.amount) : tx.amountPaise;
    if (paise > tx.amountPaise) throw new Error("The debt can't be more than the entry");
    const [d] = await createDues(
      [{ person: link.person, direction: tx.type === "expense" ? "they_owe" : "i_owe", amount: paise / 100, note: link.note || tx.note || tx.category }],
      now,
    );
    return { due: d, created: true, leftPaise: d.amountPaise };
  }
  const [d] = await db().select().from(dues).where(eq(dues.id, link.dueId));
  if (!d || d.settledAt) throw new Error("That debt is already settled");
  const want = tx.type === "expense" ? "i_owe" : "they_owe";
  if (d.direction !== want) throw new Error(tx.type === "expense" ? `${d.person} owes you — log their payback as income` : `You owe ${d.person} — log paying them as an expense`);
  if (tx.amountPaise >= d.amountPaise) {
    await settleDue(d.id, { log: false }, now);
    return { due: d, created: false, leftPaise: 0 };
  }
  const left = d.amountPaise - tx.amountPaise;
  const undo = await import("./undo");
  await undo.recorded({ title: `Part payment ${undo.money(tx.amountPaise)} · ${d.person}`, kind: "edit", ref: `due:${d.id}` }, async (rec) => {
    rec(await undo.snap("dues", [d.id]));
    rec(await undo.snap("reminders", [d.reminderId]));
    await db().update(dues).set({ amountPaise: left }).where(eq(dues.id, d.id));
    if (d.reminderId) {
      const { reminders } = await import("@/db");
      await db()
        .update(reminders)
        .set({ title: d.direction === "they_owe" ? `Collect ${formatINR(left)} from ${d.person}` : `Pay back ${d.person} ${formatINR(left)}`, updatedAt: new Date() })
        .where(eq(reminders.id, d.reminderId));
    }
  });
  return { due: { ...d, amountPaise: left }, created: false, leftPaise: left };
}

export type ReminderDebt = { splitId: string | null; dues: { id: string; person: string; direction: "they_owe" | "i_owe"; amountPaise: number; note: string | null }[] };

/** Open debts behind "Collect ₹X from P" / "Pay back P" / split follow-up reminders. */
export async function debtsForReminders(ids: string[]) {
  const out = new Map<string, ReminderDebt>();
  if (!ids.length) return out;
  const { splits } = await import("@/db");
  const own = await db().select().from(dues).where(and(inArray(dues.reminderId, ids), isNull(dues.settledAt)));
  const sp = await db().select({ id: splits.id, reminderId: splits.reminderId }).from(splits).where(inArray(splits.reminderId, ids));
  const spDues = sp.length ? await db().select().from(dues).where(and(inArray(dues.splitId, sp.map((x) => x.id)), isNull(dues.settledAt))) : [];
  const pick = (d: typeof dues.$inferSelect) => ({ id: d.id, person: d.person, direction: d.direction as "they_owe" | "i_owe", amountPaise: d.amountPaise, note: d.note });
  for (const d of own) {
    const cur = out.get(d.reminderId!) || { splitId: null, dues: [] };
    cur.dues.push(pick(d));
    out.set(d.reminderId!, cur);
  }
  for (const x of sp) {
    const list = spDues.filter((d) => d.splitId === x.id).map(pick);
    if (list.length && x.reminderId) out.set(x.reminderId, { splitId: x.id, dues: list });
  }
  return out;
}

/**
 * Ticking a debt reminder: settle its debts (all, or the ones picked), logging the money
 * in/out of the chosen account. The reminder is ticked only once nothing is left open.
 */
export async function settleFromReminder(reminderId: string, occurrenceAt: Date, opts: { dueIds?: string[] | null; accountId?: string | null; log?: boolean }, via: "app" | "telegram" | "email" | "push" = "app") {
  const debt = (await debtsForReminders([reminderId])).get(reminderId);
  const ids = debt ? debt.dues.filter((d) => !opts.dueIds || opts.dueIds.includes(d.id)).map((d) => d.id) : [];
  for (const id of ids) await settleDue(id, { log: opts.log ?? true, accountId: opts.accountId || null });
  const left = (await debtsForReminders([reminderId])).get(reminderId)?.dues.length || 0;
  const { reminders, completions } = await import("@/db");
  const [r] = await db().select().from(reminders).where(eq(reminders.id, reminderId));
  if (!left && r) {
    const [done] = await db().select().from(completions).where(and(eq(completions.reminderId, reminderId), eq(completions.occurrenceAt, occurrenceAt)));
    if (!done) await import("./scheduler").then((m) => m.completeOccurrence(reminderId, occurrenceAt, via));
  }
  return { settled: ids.length, left };
}

export async function listDues() {
  const rows = await db().select().from(dues).orderBy(desc(dues.createdAt));
  const open = rows.filter((r) => !r.settledAt);
  return {
    open,
    settled: rows.filter((r) => r.settledAt).slice(0, 20),
    theyOwe: open.filter((r) => r.direction === "they_owe").reduce((s, r) => s + r.amountPaise, 0),
    iOwe: open.filter((r) => r.direction === "i_owe").reduce((s, r) => s + r.amountPaise, 0),
  };
}

/**
 * Mark settled and log the money.
 * - They paid you back → income "Refund" (added to your account).
 * - You paid back a plain due → expense.
 * - You paid back your share of a split → no new expense (your share was already counted);
 *   the split's expense is moved to the account you paid from.
 * The due's follow-up reminder is closed (and taken off today's lists).
 */
export async function settleDue(id: string, opts: { log: boolean; accountId?: string | null }, now = new Date()) {
  const undo = await import("./undo");
  const [cur] = await db().select().from(dues).where(eq(dues.id, id));
  if (!cur || cur.settledAt) return null;
  return undo.recorded(
    {
      title: cur.direction === "they_owe" ? `${cur.person} paid you back ${undo.money(cur.amountPaise)}` : `Paid back ${cur.person} ${undo.money(cur.amountPaise)}`,
      kind: "settle",
      ref: `due:${id}`,
    },
    async (rec) => {
      // Undo: open the due again (removes the refund entry) and bring its reminder back.
      const { splits } = await import("@/db");
      rec(await undo.snap("reminders", [cur.reminderId]));
      if (cur.splitId) {
        const [sp] = await db().select().from(splits).where(eq(splits.id, cur.splitId));
        rec(await undo.snap("transactions", [sp?.transactionId]));
        rec(await undo.snap("reminders", [sp?.reminderId]));
      }
      rec({ op: "unsettle", dueId: id });
      return settleDueInner(id, opts, now);
    },
  );
}

async function settleDueInner(id: string, opts: { log: boolean; accountId?: string | null }, now: Date) {
  const [d] = await db().update(dues).set({ settledAt: new Date() }).where(and(eq(dues.id, id), isNull(dues.settledAt))).returning();
  if (!d) return null;
  if (d.reminderId) {
    const { completeOccurrence } = await import("./scheduler");
    const { reminders } = await import("@/db");
    const [r] = await db().select().from(reminders).where(eq(reminders.id, d.reminderId));
    if (r && r.status === "active") await completeOccurrence(r.id, r.dueAt);
    if (r) await db().update(reminders).set({ status: "archived", updatedAt: new Date() }).where(eq(reminders.id, r.id));
  }
  const splitOwe = d.splitId && d.direction === "i_owe";
  if (splitOwe) {
    const { splits, transactions } = await import("@/db");
    const [sp] = await db().select().from(splits).where(eq(splits.id, d.splitId!));
    if (sp?.transactionId && (opts.accountId || sp.accountId)) {
      await db().update(transactions).set({ accountId: opts.accountId || sp.accountId }).where(eq(transactions.id, sp.transactionId));
    }
  } else if (opts.log) {
    let accountId = opts.accountId || null;
    if (!accountId && d.splitId) {
      const { splits } = await import("@/db");
      accountId = (await db().select().from(splits).where(eq(splits.id, d.splitId)))[0]?.accountId || null;
    }
    const [tx] = await createTransactions([
      d.direction === "they_owe"
        ? { type: "income", amount: d.amountPaise / 100, category: "Refund", note: `${d.person} paid back${d.note ? ` · ${d.note}` : ""}`, date: fmtLocal(now, "yyyy-MM-dd"), accountId }
        : { type: "expense", amount: d.amountPaise / 100, category: "Other", note: `Paid back ${d.person}${d.note ? ` · ${d.note}` : ""}`, date: fmtLocal(now, "yyyy-MM-dd"), accountId },
    ]);
    // Link the payback to the due so it can be traced (and undone).
    if (tx) await db().update(dues).set({ transactionId: tx.id }).where(eq(dues.id, d.id));
  }
  if (d.splitId) await import("./splits").then((m) => m.syncSplitReminder(d.splitId!));
  return d;
}

/** Undo "paid back": the due is open again and its payback entry is removed. */
export async function unsettleDue(id: string) {
  const [d] = await db().select().from(dues).where(eq(dues.id, id));
  if (!d || !d.settledAt) return null;
  await import("./undo").then((u) => u.markUndone(`due:${id}`));
  const { transactions } = await import("@/db");
  if (d.transactionId) await db().delete(transactions).where(eq(transactions.id, d.transactionId));
  const [row] = await db().update(dues).set({ settledAt: null, transactionId: null }).where(eq(dues.id, id)).returning();
  if (d.splitId) await import("./splits").then((m) => m.syncSplitReminder(d.splitId!));
  return row;
}

/** Settle up with someone: every open due with them, at once. */
export async function settlePerson(person: string, opts: { accountId?: string | null } = {}, now = new Date()) {
  const open = await db().select().from(dues).where(and(isNull(dues.settledAt)));
  const mine = open.filter((d) => d.person.toLowerCase() === person.toLowerCase());
  if (!mine.length) return 0;
  const { recorded } = await import("./undo");
  return recorded({ title: `Settled up with ${mine[0].person}`, kind: "settle" }, async () => {
    for (const d of mine) await settleDue(d.id, { log: true, accountId: opts.accountId }, now);
    return mine.length;
  });
}

// ------------------------------------------------------------- goals

export const goalInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  emoji: z.string().max(8).nullish(),
  target: z.coerce.number().positive().max(1_000_000_000),
  deadline: day.nullish(),
});

export async function listGoals(now = new Date()) {
  const rows = await db().select().from(goals).where(eq(goals.archived, false)).orderBy(asc(goals.createdAt));
  if (!rows.length) return [];
  const sums = await db()
    .select({ goalId: goalContributions.goalId, saved: sql<number>`sum(${goalContributions.amountPaise})`.mapWith(Number) })
    .from(goalContributions)
    .groupBy(goalContributions.goalId);
  const thisMonth = fmtLocal(now, "yyyy-MM");
  const monthSums = await db()
    .select({ goalId: goalContributions.goalId, saved: sql<number>`sum(${goalContributions.amountPaise})`.mapWith(Number) })
    .from(goalContributions)
    .where(gte(goalContributions.date, `${thisMonth}-01`))
    .groupBy(goalContributions.goalId);
  return rows.map((g) => {
    const saved = sums.find((s) => s.goalId === g.id)?.saved || 0;
    const left = Math.max(0, g.targetPaise - saved);
    const savedThisMonth = monthSums.find((s) => s.goalId === g.id)?.saved || 0;
    let monthsLeft: number | null = null;
    if (g.deadline) {
      const [y, m] = g.deadline.split("-").map(Number);
      const [cy, cm] = thisMonth.split("-").map(Number);
      // Count this month only if you haven't put anything aside yet this month.
      monthsLeft = Math.max(1, (y - cy) * 12 + (m - cm) + (savedThisMonth > 0 ? 0 : 1));
    }
    return {
      ...g,
      savedPaise: saved,
      savedThisMonthPaise: savedThisMonth,
      // Whole rupees, rounded up.
      perMonthPaise: monthsLeft ? Math.ceil(left / monthsLeft / 100) * 100 : null,
      monthsLeft,
    };
  });
}

export async function addContribution(goalId: string, amount: number, note: string | null, now = new Date()) {
  const { recorded, removed, money } = await import("./undo");
  const [g] = await db().select().from(goals).where(eq(goals.id, goalId));
  return recorded({ title: `${amount < 0 ? "Took" : "Added"} ${money(Math.abs(toPaise(amount)))} ${amount < 0 ? "from" : "to"} ${g?.name || "goal"}`, kind: "add" }, async (rec) => {
    const [row] = await db()
      .insert(goalContributions)
      .values({ goalId, amountPaise: toPaise(amount), note, date: fmtLocal(now, "yyyy-MM-dd") })
      .returning();
    rec(removed("goalContributions", [row.id]));
    return row;
  });
}

// ------------------------------------------------------------- yearly view

/** 12 months of spend/income, and the top categories' monthly trend. */
export async function yearInsights(year: number) {
  const rows = await db()
    .select()
    .from(transactions)
    .where(and(gte(transactions.date, `${year}-01-01`), lt(transactions.date, `${year + 1}-01-01`)));
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
  const byMonth = months.map((m) => {
    const s = summarize(m, rows.filter((r) => r.date.startsWith(m)));
    return { month: m, spent: s.spent, income: s.income };
  });
  const total = summarize(String(year), rows);
  const top = total.byCategory.slice(0, 5).map((c) => ({
    category: c.category,
    total: c.amount,
    months: months.map((m) => rows.filter((r) => r.type === "expense" && r.category === c.category && r.date.startsWith(m)).reduce((s, r) => s + r.amountPaise, 0)),
  }));
  return { year, months: byMonth, spent: total.spent, income: total.income, topCategories: top, byCategory: total.byCategory };
}

// ------------------------------------------------------------- monthly report

export async function monthlyReportData(month: string) {
  const [cur, prev] = await Promise.all([listTransactions(month), listTransactions(shiftMonth(month, -1))]);
  const s = summarize(month, cur);
  const p = summarize(shiftMonth(month, -1), prev);
  const biggest = cur.filter((t) => t.type === "expense").sort((a, b) => b.amountPaise - a.amountPaise)[0] as Transaction | undefined;
  return { month, current: s, previous: p, biggest, goals: await listGoals(), dues: await listDues() };
}
