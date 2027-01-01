import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db, savings, savingEntries, transactions, type Saving, type SavingEntry } from "@/db";
import { isoDay } from "./day";
import { toPaise } from "./money";
import { fmtLocal } from "./time";
import { SAVING_KIND_KEYS, SAVING_KINDS, type SavingKind } from "./savings-kinds";
import { boxValue, challengePace, type ChallengeConfig } from "./challenge";

/**
 * Savings & investments. Value = money put in − taken out + growth (interest, profit, dividends;
 * a loss is negative growth). For market investments you can just type today's value and the
 * difference is recorded as profit or loss.
 */

export const savingInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(SAVING_KIND_KEYS).default("other"),
  institution: z.string().trim().max(80).nullish(),
  ratePct: z.coerce.number().min(0).max(100).nullish(),
  maturityDate: isoDay().nullish(),
  notes: z.string().trim().max(1000).nullish(),
  /** Add interest by itself at ratePct (FD, RD, PPF, savings account…). */
  interestFreq: z.enum(["monthly", "quarterly", "halfyearly", "yearly"]).nullish(),
  /** Paid out to this account (non-cumulative FD) instead of staying in. */
  interestAccountId: z.string().uuid().nullish(),
  /** Interest dates count from here (e.g. when the FD was opened). Default: today. */
  interestFrom: isoDay().nullish(),
  /** New only: what's in it today (counted as money you put in). */
  startAmount: z.coerce.number().min(0).max(1_000_000_000).nullish(),
  /** New only: the account that money came from (makes a transfer). */
  fromAccountId: z.string().uuid().nullish(),
});
export type SavingInput = z.infer<typeof savingInputSchema>;

export const entryInputSchema = z.object({
  /** value = "it's worth this much now" → the difference becomes profit/loss. */
  type: z.enum(["deposit", "withdraw", "growth", "value"]),
  amount: z.coerce.number().min(0).max(1_000_000_000),
  /** growth only: true = a loss. */
  loss: z.boolean().optional(),
  date: isoDay(),
  note: z.string().trim().max(200).nullish(),
  /** deposit: paid from this account; withdraw: money went to this account. */
  accountId: z.string().uuid().nullish(),
});
export type EntryInput = z.infer<typeof entryInputSchema>;

const today = () => fmtLocal(new Date(), "yyyy-MM-dd");

export type SavingTotals = { inPaise: number; outPaise: number; growthPaise: number; valuePaise: number; investedPaise: number; returnPct: number | null };

export function totals(entries: Pick<SavingEntry, "type" | "amountPaise">[]): SavingTotals {
  let inP = 0,
    outP = 0,
    growth = 0;
  for (const e of entries) {
    if (e.type === "deposit") inP += e.amountPaise;
    else if (e.type === "withdraw") outP += e.amountPaise;
    else if (e.type === "growth") growth += e.amountPaise;
  }
  const invested = inP - outP;
  return {
    inPaise: inP,
    outPaise: outP,
    growthPaise: growth,
    valuePaise: invested + growth,
    investedPaise: invested,
    returnPct: invested > 0 ? Math.round((growth / invested) * 1000) / 10 : null,
  };
}

/** Every saving with its totals, plus the overall picture. */
export async function listSavings() {
  const rows = await db().select().from(savings).where(eq(savings.archived, false)).orderBy(asc(savings.createdAt));
  const entries = rows.length
    ? await db()
        .select()
        .from(savingEntries)
        .where(
          inArray(
            savingEntries.savingId,
            rows.map((r) => r.id),
          ),
        )
    : [];
  const yearStart = `${today().slice(0, 4)}-01-01`;
  const list = rows.map((s) => {
    const mine = entries.filter((e) => e.savingId === s.id);
    const last = mine.reduce((m, e) => (e.date > m ? e.date : m), "");
    const tot = totals(mine);
    const challenge = s.challenge ? { ticked: tickedBoxes(mine).size, pace: challengePace(s.challenge, tot.inPaise, today()) } : null;
    return { ...s, ...tot, lastDate: last || null, entryCount: mine.length, nextInterest: nextInterest(s, tot.valuePaise), challengeStatus: challenge };
  });
  const all = totals(entries.filter((e) => list.some((s) => s.id === e.savingId)));
  const earnedThisYear = entries.filter((e) => e.type === "growth" && e.date >= yearStart && list.some((s) => s.id === e.savingId)).reduce((t, e) => t + e.amountPaise, 0);
  return { savings: list, total: { ...all, earnedThisYear } };
}

export async function getSaving(id: string) {
  const [s] = await db().select().from(savings).where(eq(savings.id, id));
  if (!s) return null;
  const entries = await db().select().from(savingEntries).where(eq(savingEntries.savingId, id)).orderBy(desc(savingEntries.date), desc(savingEntries.createdAt));
  const tot = totals(entries);
  const challenge = s.challenge ? { ticked: [...tickedBoxes(entries)].sort((a, b) => a - b), pace: challengePace(s.challenge, tot.inPaise, today()) } : null;
  return { ...s, ...tot, entries, nextInterest: nextInterest(s, tot.valuePaise), challengeStatus: challenge };
}

// ------------------------------------------------------------- maturity reminder

async function syncMaturity(s: Saving) {
  // A box challenge uses its reminder for the weekly nudge instead.
  if (s.challenge) return syncChallengeReminder(s);
  const life = await import("./life");
  if (!s.maturityDate || s.archived || s.maturityDate < today()) {
    if (s.reminderId) {
      await life.deleteReminder(s.reminderId);
      await db().update(savings).set({ reminderId: null }).where(eq(savings.id, s.id));
    }
    return;
  }
  const id = await life.upsertReminder(
    s.reminderId,
    {
      title: `${s.name} matures`,
      notes: `${SAVING_KINDS[s.kind as SavingKind]?.label || "Saving"}${s.institution ? ` at ${s.institution}` : ""}. Decide whether to renew or withdraw, then update it in Money → Savings.`,
      date: s.maturityDate,
      time: "10:00",
      recurrence: "none",
      interval: 1,
      priority: "normal",
      category: "money",
      leadTimes: [60 * 24 * 7, 60 * 24, 0],
    },
    { kind: "saving", id: s.id },
  );
  if (id !== s.reminderId) await db().update(savings).set({ reminderId: id }).where(eq(savings.id, s.id));
}

// ------------------------------------------------------------- changes (all undoable)

function row(d: SavingInput) {
  return {
    name: d.name,
    kind: d.kind,
    institution: d.institution || null,
    ratePct: d.ratePct != null ? String(d.ratePct) : null,
    maturityDate: d.maturityDate || null,
    notes: d.notes || null,
    interestFreq: d.interestFreq && d.ratePct ? d.interestFreq : null,
    interestAccountId: d.interestFreq && d.ratePct ? d.interestAccountId || null : null,
    interestFrom: d.interestFreq && d.ratePct ? d.interestFrom || today() : null,
  };
}

export async function createSaving(d: SavingInput) {
  const u = await import("./undo");
  return u.recorded({ title: `Added saving “${d.name}”`, kind: "add" }, async (rec) => {
    // Interest is only ever added from today on (what's in it today already includes the past).
    const [s] = await db()
      .insert(savings)
      .values({ ...row(d), lastInterestDate: d.interestFreq ? today() : null })
      .returning();
    rec(u.removed("savings", [s.id]));
    if (d.startAmount) await addEntryInner(s, { type: "deposit", amount: d.startAmount, date: today(), note: "Starting amount", accountId: d.fromAccountId }, rec);
    await syncMaturity(s);
    return s;
  });
}

export async function updateSaving(id: string, d: SavingInput) {
  const u = await import("./undo");
  return u.recorded({ title: `Edited ${d.name}`, kind: "edit" }, async (rec) => {
    rec(await u.snap("savings", [id]));
    const [cur] = await db().select().from(savings).where(eq(savings.id, id));
    const next = row(d);
    // Turning interest on (or changing how it's counted) starts from today: no back-dated interest.
    const changed = next.interestFreq && (next.interestFreq !== cur?.interestFreq || next.interestFrom !== cur?.interestFrom || next.ratePct !== cur?.ratePct);
    const [s] = await db()
      .update(savings)
      .set({ ...next, ...(changed ? { lastInterestDate: today() } : {}) })
      .where(eq(savings.id, id))
      .returning();
    if (s) await syncMaturity(s);
    return s ?? null;
  });
}

/** Delete a saving with its history (Undo brings it all back). Bank transfers it made stay. */
export async function deleteSaving(id: string) {
  const u = await import("./undo");
  const [s] = await db().select().from(savings).where(eq(savings.id, id));
  if (!s) return null;
  return u.recorded({ title: `Deleted ${s.name}`, kind: "delete" }, async (rec) => {
    rec({ op: "seq", ops: [(await u.snap("savings", [id]))!, await u.snapWhere("savingEntries", "savingId", id)] });
    await db().delete(savingEntries).where(eq(savingEntries.savingId, id));
    await db().delete(savings).where(eq(savings.id, id));
    await syncMaturity({ ...s, archived: true });
    return s;
  });
}

const entryTitle = (s: Saving, type: string, paise: number, label: string) => {
  const amt = `₹${(Math.abs(paise) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  if (type === "deposit") return `Added ${amt} to ${s.name}`;
  if (type === "withdraw") return `Took ${amt} out of ${s.name}`;
  return paise < 0 ? `Loss ${amt} on ${s.name}` : `${label} ${amt} on ${s.name}`;
};

export async function addEntry(savingId: string, e: EntryInput) {
  const u = await import("./undo");
  const [s] = await db().select().from(savings).where(eq(savings.id, savingId));
  if (!s) return null;
  return u.recorded({ title: (x: SavingEntry | null) => (x ? entryTitle(s, x.type, x.amountPaise, SAVING_KINDS[s.kind as SavingKind]?.growth || "Growth") : null), kind: "add" }, (rec) =>
    addEntryInner(s, e, rec),
  );
}

async function addEntryInner(s: Saving, e: EntryInput, rec: (op: import("./undo").Op | null) => void): Promise<SavingEntry | null> {
  const u = await import("./undo");
  let type: string = e.type;
  let paise = toPaise(e.amount);
  if (e.type === "value") {
    // "It's worth ₹X now" → the change since the last value is profit or loss.
    const cur = totals(await db().select().from(savingEntries).where(eq(savingEntries.savingId, s.id)));
    paise = paise - cur.valuePaise;
    type = "growth";
    if (!paise) return null;
  } else if (e.type === "growth" && e.loss) paise = -paise;
  if (!paise) return null;
  if (type === "withdraw") {
    const cur = totals(await db().select().from(savingEntries).where(eq(savingEntries.savingId, s.id)));
    if (paise > cur.valuePaise) throw new Error(`Only ₹${(cur.valuePaise / 100).toLocaleString("en-IN")} is in ${s.name}`);
  }
  // Money moving between your bank and the saving is a transfer, never spending or income.
  let transactionId: string | null = null;
  if (e.accountId && (type === "deposit" || type === "withdraw")) {
    const { createTransactions } = await import("./create");
    const [tx] = await createTransactions([
      {
        type: "transfer",
        amount: Math.abs(paise) / 100,
        category: "Transfer",
        note: type === "deposit" ? `To ${s.name}` : `From ${s.name}`,
        date: e.date,
        accountId: type === "deposit" ? e.accountId : null,
        toAccountId: type === "withdraw" ? e.accountId : null,
      },
    ]);
    transactionId = tx.id;
  }
  const [row] = await db()
    .insert(savingEntries)
    .values({ savingId: s.id, type, amountPaise: paise, date: e.date, note: e.note || (e.type === "value" ? "Value updated" : null), transactionId })
    .returning();
  rec(u.removed("savingEntries", [row.id]));
  return row;
}

/** Remove one history line (and the bank transfer it made). */
export async function deleteEntry(id: string) {
  const u = await import("./undo");
  const [e] = await db().select().from(savingEntries).where(eq(savingEntries.id, id));
  if (!e) return null;
  return u.recorded({ title: "Removed a savings entry", kind: "delete" }, async (rec) => {
    rec(await u.snap("savingEntries", [id]));
    if (e.transactionId) {
      rec(await u.snap("transactions", [e.transactionId]));
      await db().delete(transactions).where(eq(transactions.id, e.transactionId));
    }
    await db().delete(savingEntries).where(and(eq(savingEntries.id, id)));
    // A box challenge: those boxes are open again; refresh the weekly reminder's numbers.
    const [sv] = await db().select().from(savings).where(eq(savings.id, e.savingId));
    if (sv?.challenge) await syncChallengeReminder(sv);
    return e;
  });
}

// ------------------------------------------------------------- box challenge

export const challengeInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  count: z.coerce.number().int().min(2).max(366),
  first: z.coerce.number().positive().max(1_000_000),
  step: z.coerce.number().min(0).max(1_000_000),
  start: isoDay(),
  end: isoDay(),
  accountId: z.string().uuid().nullish(),
  weekday: z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]).default("SU"),
  time: z.string().regex(/^\d{2}:\d{2}$/).default("19:00"),
  every: z.enum(["week", "day"]).default("week"),
});
export type ChallengeInput = z.infer<typeof challengeInputSchema>;

const toConfig = (d: ChallengeInput): ChallengeConfig => ({
  count: d.count,
  firstPaise: toPaise(d.first),
  stepPaise: toPaise(d.step),
  start: d.start,
  end: d.end,
  accountId: d.accountId || null,
  weekday: d.weekday,
  time: d.time,
  every: d.every,
});

/** Boxes already ticked (from the deposits that ticked them). */
export function tickedBoxes(entries: Pick<SavingEntry, "boxes" | "type">[]) {
  const set = new Set<number>();
  for (const e of entries) if (e.type === "deposit") for (const b of e.boxes || []) set.add(b);
  return set;
}

/** The weekly "tick your boxes" reminder, with how you're doing in its notes. */
async function syncChallengeReminder(s: Saving) {
  const life = await import("./life");
  const c = s.challenge!;
  const entries = await db().select().from(savingEntries).where(eq(savingEntries.savingId, s.id));
  const pace = challengePace(c, totals(entries).inPaise, today());
  const ticked = tickedBoxes(entries);
  if (s.archived || pace.done || today() > c.end) {
    if (s.reminderId) {
      await life.deleteReminder(s.reminderId);
      await db().update(savings).set({ reminderId: null }).where(eq(savings.id, s.id));
    }
    return;
  }
  const fmt = (p: number) => `₹${(p / 100).toLocaleString("en-IN")}`;
  // First reminder: the chosen weekday on or after the start (or today).
  const from = c.start > today() ? c.start : today();
  const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  const d0 = new Date(`${from}T00:00:00Z`);
  const daily = c.every === "day";
  const add = daily ? 0 : (days.indexOf(c.weekday) - d0.getUTCDay() + 7) % 7;
  const first = new Date(d0.getTime() + add * 86_400_000).toISOString().slice(0, 10);
  const id = await life.upsertReminder(
    s.reminderId,
    {
      title: `🎯 ${s.name}: tick ${daily ? "today's" : "this week's"} boxes`,
      notes: `${fmt(pace.savedPaise)} of ${fmt(pace.totalPaise)} saved · ${c.count - ticked.size} boxes left. Aim for about ${fmt(pace.perWeekPaise)} ${daily ? "today" : "this week"}${pace.aheadPaise >= 0 ? ` (you're ${fmt(pace.aheadPaise)} ahead)` : ` (${fmt(-pace.aheadPaise)} behind)`}. Open Money → Savings, type what you can put in, and tick the boxes it suggests.`,
      date: first,
      time: c.time,
      recurrence: daily ? "daily" : "weekly",
      weekdays: daily ? [] : [c.weekday],
      interval: 1,
      until: c.end,
      priority: "normal",
      category: "money",
      leadTimes: [0],
    },
    { kind: "challenge", id: s.id },
  );
  if (id !== s.reminderId) await db().update(savings).set({ reminderId: id }).where(eq(savings.id, s.id));
}

export async function createChallenge(d: ChallengeInput) {
  if (d.end < d.start) throw new Error("The end date is before the start");
  const u = await import("./undo");
  return u.recorded({ title: `Started “${d.name}”`, kind: "add" }, async (rec) => {
    const [s] = await db()
      .insert(savings)
      .values({ name: d.name, kind: "challenge", challenge: toConfig(d), notes: null })
      .returning();
    rec(u.removed("savings", [s.id]));
    await syncChallengeReminder(s);
    return s;
  });
}

/** Change the account, reminder day/time, name or dates. Box sizes can't change once boxes are ticked. */
export async function updateChallenge(id: string, d: ChallengeInput) {
  const u = await import("./undo");
  const [cur] = await db().select().from(savings).where(eq(savings.id, id));
  if (!cur?.challenge) return null;
  const entries = await db().select().from(savingEntries).where(eq(savingEntries.savingId, id));
  const next = toConfig(d);
  const ticked = tickedBoxes(entries);
  if (ticked.size && (next.firstPaise !== cur.challenge.firstPaise || next.stepPaise !== cur.challenge.stepPaise || next.count < Math.max(...ticked) + 1)) {
    throw new Error("Box amounts can't change after you've ticked boxes");
  }
  return u.recorded({ title: `Edited ${d.name}`, kind: "edit" }, async (rec) => {
    rec(await u.snap("savings", [id]));
    const [s] = await db().update(savings).set({ name: d.name, challenge: next }).where(eq(savings.id, id)).returning();
    await syncChallengeReminder(s);
    return s;
  });
}

/**
 * Tick boxes: one deposit for their total (from the account, as a transfer, if given), and this
 * week's reminder is ticked off. Deleting that deposit later unticks the boxes.
 */
export async function tickBoxes(savingId: string, boxes: number[], opts: { accountId?: string | null; date?: string } = {}) {
  const [s] = await db().select().from(savings).where(eq(savings.id, savingId));
  if (!s?.challenge) throw new Error("Not a box challenge");
  const c = s.challenge;
  const uniq = [...new Set(boxes)].sort((a, b) => a - b);
  if (!uniq.length) throw new Error("Pick at least one box");
  if (uniq.some((b) => b < 0 || b >= c.count || !Number.isInteger(b))) throw new Error("That box isn't in this challenge");
  const entries = await db().select().from(savingEntries).where(eq(savingEntries.savingId, savingId));
  const ticked = tickedBoxes(entries);
  const again = uniq.filter((b) => ticked.has(b));
  if (again.length) throw new Error(`Already ticked: ${again.map((b) => `₹${boxValue(c, b) / 100}`).join(", ")}`);
  const paise = uniq.reduce((t, b) => t + boxValue(c, b), 0);
  const date = opts.date || today();
  const accountId = opts.accountId === undefined ? c.accountId : opts.accountId;
  const u = await import("./undo");
  return u.recorded({ title: `Ticked ${uniq.length} ${uniq.length === 1 ? "box" : "boxes"} · ₹${(paise / 100).toLocaleString("en-IN")} into ${s.name}`, kind: "add" }, async (rec) => {
    const e = await addEntryInner(s, { type: "deposit", amount: paise / 100, date, note: `Boxes ${uniq.map((b) => `₹${(boxValue(c, b) / 100).toLocaleString("en-IN")}`).join(" + ")}`, accountId }, rec);
    await db().update(savingEntries).set({ boxes: uniq }).where(eq(savingEntries.id, e!.id));
    // This week's nudge is done: tick its occurrence if it's within the coming week.
    if (s.reminderId) {
      const { reminders, completions } = await import("@/db");
      const [r] = await db().select().from(reminders).where(eq(reminders.id, s.reminderId));
      if (r && r.status === "active" && r.dueAt.getTime() - Date.now() < (c.every === "day" ? 1 : 7) * 86_400_000) {
        const [done] = await db().select().from(completions).where(and(eq(completions.reminderId, r.id), eq(completions.occurrenceAt, r.dueAt)));
        if (!done) await import("./scheduler").then((m) => m.completeOccurrence(r.id, r.dueAt, "app"));
      }
    }
    const [fresh] = await db().select().from(savings).where(eq(savings.id, savingId));
    await syncChallengeReminder(fresh);
    return { ...e!, boxes: uniq };
  });
}

/** Challenges with their progress, for the Home card and the sheet. */
export async function challengeSummaries() {
  const rows = (await db().select().from(savings).where(and(eq(savings.kind, "challenge"), eq(savings.archived, false)))).filter((s) => s.challenge);
  if (!rows.length) return [];
  const entries = await db()
    .select()
    .from(savingEntries)
    .where(
      inArray(
        savingEntries.savingId,
        rows.map((r) => r.id),
      ),
    );
  return rows.map((s) => {
    const mine = entries.filter((e) => e.savingId === s.id);
    const ticked = tickedBoxes(mine);
    return { id: s.id, name: s.name, challenge: s.challenge!, ticked: [...ticked].sort((a, b) => a - b), pace: challengePace(s.challenge!, totals(mine).inPaise, today()) };
  });
}

// ------------------------------------------------------------- interest added by itself

export const INTEREST_MONTHS = { monthly: 1, quarterly: 3, halfyearly: 6, yearly: 12 } as const;

const addMonths = (d: string, n: number, dayOfMonth: number) => {
  const [y, m] = d.split("-").map(Number);
  const yy = y + Math.floor((m - 1 + n) / 12);
  const mm = ((((m - 1 + n) % 12) + 12) % 12) + 1;
  const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  return `${yy}-${String(mm).padStart(2, "0")}-${String(Math.min(dayOfMonth, last)).padStart(2, "0")}`;
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);

/**
 * The interest dates (and the share of a year each covers) after `after` up to `upTo`:
 * every 1/3/6/12 months from `from`, plus a part-period on the maturity date.
 */
export function interestDates(s: { interestFreq: string; interestFrom: string; maturityDate?: string | null }, after: string, upTo: string) {
  const n = INTEREST_MONTHS[s.interestFreq as keyof typeof INTEREST_MONTHS] || 12;
  const day = Number(s.interestFrom.slice(8, 10));
  const end = s.maturityDate && s.maturityDate < upTo ? s.maturityDate : upTo;
  const out: { date: string; years: number }[] = [];
  let prev = s.interestFrom;
  for (let k = 1; k < 1200; k++) {
    const d = addMonths(s.interestFrom, n * k, day);
    if (d > end) break;
    if (d > after) out.push({ date: d, years: n / 12 });
    prev = d;
  }
  // Matures between interest dates: the last bit, day by day.
  if (s.maturityDate && s.maturityDate <= upTo && s.maturityDate > prev && s.maturityDate > after) out.push({ date: s.maturityDate, years: daysBetween(prev, s.maturityDate) / 365 });
  return out;
}

/** Add interest that has come due (in the daily job). Returns lines like "Interest ₹1,850 · SBI FD". */
export async function creditInterest(now = new Date()) {
  const u = await import("./undo");
  const t = fmtLocal(now, "yyyy-MM-dd");
  const rows = await db().select().from(savings).where(eq(savings.archived, false));
  const done: { label: string; undoId: string | null }[] = [];
  for (const s of rows) {
    const rate = Number(s.ratePct);
    if (!s.interestFreq || !rate || !s.interestFrom) continue;
    const after = s.lastInterestDate || t;
    for (const { date, years } of interestDates({ interestFreq: s.interestFreq, interestFrom: s.interestFrom, maturityDate: s.maturityDate }, after, t).slice(0, 12)) {
      // Claim the date first so two runs can't both add it.
      const [claimed] = await db()
        .update(savings)
        .set({ lastInterestDate: date })
        .where(and(eq(savings.id, s.id), s.lastInterestDate ? eq(savings.lastInterestDate, s.lastInterestDate) : eq(savings.id, s.id)))
        .returning();
      if (!claimed) break;
      s.lastInterestDate = date;
      const entries = await db().select().from(savingEntries).where(eq(savingEntries.savingId, s.id));
      const value = totals(entries.filter((e) => e.date <= date)).valuePaise;
      const paise = Math.round((value * rate * years) / 100);
      if (paise <= 0) continue;
      const label = `Interest ₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })} · ${s.name}${s.interestAccountId ? " (paid out)" : ""}`;
      const { undoId } = await u.track(
        () =>
          u.recorded({ title: label, kind: "add" }, async (rec) => {
            await addEntryInner(s, { type: "growth", amount: paise / 100, date, note: `Interest at ${rate}%` }, rec);
            // Non-cumulative: the interest goes straight to your bank.
            if (s.interestAccountId) await addEntryInner(s, { type: "withdraw", amount: paise / 100, date, note: "Interest paid out", accountId: s.interestAccountId }, rec);
          }),
        { via: "app" },
      );
      done.push({ label, undoId });
    }
  }
  if (done.length) {
    const { sendTelegram, h } = await import("./telegram");
    for (const d of done) await sendTelegram(`📈 <b>${h(d.label)}</b>`, d.undoId ? [[{ text: "↩️ Undo", callback_data: `u:${d.undoId}` }]] : undefined).catch(() => null);
  }
  return done;
}

/** The next interest date and a rough amount, for the saving's page. */
export function nextInterest(s: Pick<Saving, "interestFreq" | "interestFrom" | "maturityDate" | "ratePct" | "lastInterestDate">, valuePaise: number, t = today()) {
  if (!s.interestFreq || !s.interestFrom || !Number(s.ratePct)) return null;
  const next = interestDates({ interestFreq: s.interestFreq, interestFrom: s.interestFrom, maturityDate: s.maturityDate }, s.lastInterestDate && s.lastInterestDate > t ? s.lastInterestDate : t, "9999-12-31")[0];
  if (!next) return null;
  return { date: next.date, paise: Math.round((valuePaise * Number(s.ratePct) * next.years) / 100) };
}

/**
 * "Not from my bank": keep the entry but drop the bank transfer it made
 * (e.g. the money was already in the fund, you were only recording it).
 */
export async function unlinkEntry(id: string) {
  const u = await import("./undo");
  const [e] = await db().select().from(savingEntries).where(eq(savingEntries.id, id));
  if (!e?.transactionId) return e ?? null;
  const [s] = await db().select().from(savings).where(eq(savings.id, e.savingId));
  return u.recorded({ title: `Unlinked a ${s?.name || "savings"} entry from the bank`, kind: "edit" }, async (rec) => {
    rec(await u.snap("savingEntries", [id]));
    rec(await u.snap("transactions", [e.transactionId]));
    await db().update(savingEntries).set({ transactionId: null }).where(eq(savingEntries.id, id));
    await db().delete(transactions).where(eq(transactions.id, e.transactionId!));
    return { ...e, transactionId: null };
  });
}

// ------------------------------------------------------------- self transfer

export const endpointSchema = z.object({ kind: z.enum(["account", "saving"]), id: z.string().uuid() });
export const selfTransferSchema = z.object({
  from: endpointSchema,
  to: endpointSchema,
  amount: z.coerce.number().positive().max(1_000_000_000),
  date: isoDay(),
  note: z.string().trim().max(200).nullish(),
});
export type SelfTransfer = z.infer<typeof selfTransferSchema>;

/**
 * Move your own money: account ⇄ account (incl. paying a card), account ⇄ saving, saving → saving.
 * Never counted as spending or income. One History entry, so one Undo puts it all back.
 */
export async function selfTransfer(t: SelfTransfer) {
  if (t.from.kind === t.to.kind && t.from.id === t.to.id) throw new Error("Pick two different places");
  const { accounts } = await import("@/db");
  const name = async (e: SelfTransfer["from"]) => {
    if (e.kind === "account") {
      const [a] = await db().select().from(accounts).where(eq(accounts.id, e.id));
      if (!a || a.archived) throw new Error("That account no longer exists");
      return { name: a.name, saving: null as Saving | null };
    }
    const [s] = await db().select().from(savings).where(eq(savings.id, e.id));
    if (!s || s.archived) throw new Error("That saving no longer exists");
    return { name: s.name, saving: s };
  };
  const from = await name(t.from);
  const to = await name(t.to);
  const u = await import("./undo");
  const amt = `₹${t.amount.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  return u.recorded({ title: `Moved ${amt} from ${from.name} to ${to.name}`, kind: "add" }, async (rec) => {
    const note = t.note || null;
    if (t.from.kind === "account" && t.to.kind === "account") {
      const { createTransactions } = await import("./create");
      const [tx] = await createTransactions([
        { type: "transfer", amount: t.amount, category: "Transfer", note: note || `${from.name} → ${to.name}`, date: t.date, accountId: t.from.id, toAccountId: t.to.id },
      ]);
      return { transactionId: tx.id };
    }
    if (t.from.kind === "account" && to.saving) {
      await addEntryInner(to.saving, { type: "deposit", amount: t.amount, date: t.date, note: note || `From ${from.name}`, accountId: t.from.id }, rec);
      return {};
    }
    if (from.saving && t.to.kind === "account") {
      await addEntryInner(from.saving, { type: "withdraw", amount: t.amount, date: t.date, note: note || `To ${to.name}`, accountId: t.to.id }, rec);
      return {};
    }
    // Saving → saving: out of one, into the other (no bank in between).
    await addEntryInner(from.saving!, { type: "withdraw", amount: t.amount, date: t.date, note: note || `Moved to ${to.name}` }, rec);
    await addEntryInner(to.saving!, { type: "deposit", amount: t.amount, date: t.date, note: note || `Moved from ${from.name}` }, rec);
    return {};
  });
}
