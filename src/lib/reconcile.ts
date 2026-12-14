import { and, desc, eq, isNull, lte, or } from "drizzle-orm";
import { accounts, balanceChecks, db, transactions, type Transaction } from "@/db";
import { formatINR } from "./money";

/**
 * Balance check: compare an account with what the bank app says, and point at the
 * entries most likely to explain a gap. A check that matches (or was closed with an
 * adjustment) is a "matched" mark: next time only entries after it need looking at.
 */

const signed = (t: Transaction, id: string) => {
  const incoming = t.type === "transfer" ? t.toAccountId === id && t.accountId !== id : t.type === "income";
  return incoming ? t.amountPaise : -t.amountPaise;
};

async function entriesOf(id: string, upTo: string) {
  return db()
    .select()
    .from(transactions)
    .where(and(or(eq(transactions.accountId, id), eq(transactions.toAccountId, id)), lte(transactions.date, upTo)));
}

export async function lastMatch(id: string, before?: string) {
  const rows = await db().select().from(balanceChecks).where(eq(balanceChecks.accountId, id)).orderBy(desc(balanceChecks.date), desc(balanceChecks.createdAt));
  return rows.find((c) => (c.bankPaise === c.appPaise || c.adjustmentId) && (!before || c.date <= before)) ?? null;
}

export async function listChecks(id: string) {
  return db().select().from(balanceChecks).where(eq(balanceChecks.accountId, id)).orderBy(desc(balanceChecks.date), desc(balanceChecks.createdAt));
}

export type Suggestion = { kind: "exact" | "flipped" | "pair" | "duplicate" | "unassigned"; text: string; entryIds: string[]; amountPaise: number };

/** What Remindo says on `date`, the gap to the bank, and the likely causes. */
export async function analyzeBalance(id: string, bankPaise: number, date: string) {
  const [acc] = await db().select().from(accounts).where(eq(accounts.id, id));
  if (!acc) return null;
  const rows = await entriesOf(id, date);
  const appPaise = acc.openingBalancePaise + rows.reduce((s, t) => s + signed(t, id), 0);
  const gap = appPaise - bankPaise; // > 0: Remindo shows more than the bank
  const match = await lastMatch(id, date);
  const since = match?.date ?? null;
  const recent = rows.filter((t) => !since || t.date > since).sort((a, b) => b.date.localeCompare(a.date));
  const card = acc.kind === "card";
  const out: Suggestion[] = [];
  const name = (t: Transaction) => `${t.note || t.category} (${formatINR(t.amountPaise)}, ${t.date.slice(8)}/${t.date.slice(5, 7)})`;

  if (gap !== 0) {
    const g = Math.abs(gap);
    // One entry the size of the gap, in the direction that would explain it.
    for (const t of recent.filter((t) => t.amountPaise === g && Math.sign(signed(t, id)) === Math.sign(gap))) {
      out.push({
        kind: "exact",
        text: gap > 0 ? `${name(t)} adds exactly the gap. Did this money really come in here, or was it added twice?` : `${name(t)} takes out exactly the gap. Did this really leave this account, or was it added twice?`,
        entryIds: [t.id],
        amountPaise: g,
      });
    }
    // Saved the wrong way round: an expense that was income (or the other way) is off by twice its amount.
    for (const t of recent.filter((t) => t.type !== "transfer" && t.amountPaise * 2 === g && Math.sign(signed(t, id)) === Math.sign(gap))) {
      out.push({ kind: "flipped", text: `${name(t)} may be saved the wrong way round (${t.type === "income" ? "income instead of an expense" : "an expense instead of income"}). That's off by exactly 2×.`, entryIds: [t.id], amountPaise: g });
    }
    // Two entries that together make up the gap.
    if (!out.length) {
      const same = recent.filter((t) => Math.sign(signed(t, id)) === Math.sign(gap) && t.amountPaise < g);
      for (let i = 0; i < same.length && out.length < 2; i++)
        for (let j = i + 1; j < same.length && out.length < 2; j++)
          if (same[i].amountPaise + same[j].amountPaise === g) out.push({ kind: "pair", text: `${name(same[i])} + ${name(same[j])} add up to the gap.`, entryIds: [same[i].id, same[j].id], amountPaise: g });
    }
    // Money that should be here but isn't on any account.
    const loose = await db()
      .select()
      .from(transactions)
      .where(and(isNull(transactions.accountId), isNull(transactions.toAccountId), lte(transactions.date, date)));
    const looseRecent = loose.filter((t) => (!since || t.date > since) && t.date >= acc.createdAt.toISOString().slice(0, 10));
    for (const t of looseRecent.filter((t) => t.amountPaise === g && (gap > 0 ? t.type === "expense" : t.type === "income"))) {
      out.push({ kind: "unassigned", text: `${name(t)} isn't on any account. If it was ${t.type === "expense" ? "paid from" : "received in"} ${acc.name}, that's the gap.`, entryIds: [t.id], amountPaise: g });
    }
    if (looseRecent.length && !out.some((s) => s.kind === "unassigned")) {
      out.push({
        kind: "unassigned",
        text: `${looseRecent.length} ${looseRecent.length === 1 ? "entry isn't" : "entries aren't"} on any account. If some were ${card ? "spent on" : "paid from or received in"} ${acc.name}, put them on it.`,
        entryIds: looseRecent.map((t) => t.id),
        amountPaise: looseRecent.reduce((s, t) => s + (t.type === "income" ? t.amountPaise : -t.amountPaise), 0),
      });
    }
  }
  // Look-alikes on this account (same amount and note within a week), whatever the gap.
  const seen = new Set<string>();
  for (const t of recent) {
    if (seen.has(t.id)) continue;
    const twins = recent.filter(
      (u) =>
        u.id !== t.id &&
        u.type === t.type &&
        u.amountPaise === t.amountPaise &&
        (u.note || "").toLowerCase() === (t.note || "").toLowerCase() &&
        (t.note || u.category === t.category) &&
        Math.abs(new Date(u.date).getTime() - new Date(t.date).getTime()) <= 7 * 86400000,
    );
    const habit = rows.filter((u) => u.amountPaise === t.amountPaise && (u.note || "").toLowerCase() === (t.note || "").toLowerCase()).length >= 4;
    if (twins.length && !habit) {
      [t, ...twins].forEach((u) => seen.add(u.id));
      out.push({ kind: "duplicate", text: `${t.note || t.category} ${formatINR(t.amountPaise)} is here ${twins.length + 1} times in a week. Remove any extra copies.`, entryIds: [t.id, ...twins.map((u) => u.id)], amountPaise: t.amountPaise * twins.length });
    }
  }
  return {
    account: { id: acc.id, name: acc.name, kind: acc.kind },
    date,
    appPaise,
    bankPaise,
    gapPaise: gap,
    since,
    sinceCount: recent.length,
    suggestions: out.slice(0, 8),
    entries: Object.fromEntries(
      [...rows, ...(await db().select().from(transactions).where(and(isNull(transactions.accountId), isNull(transactions.toAccountId))))]
        .filter((t) => out.some((s) => s.entryIds.includes(t.id)))
        .map((t) => [t.id, t]),
    ),
  };
}

/** Save the check; `adjust` adds an "Adjustment" entry so Remindo matches the bank from here on. */
export async function saveBalanceCheck(id: string, bankPaise: number, date: string, adjust = false) {
  const res = await analyzeBalance(id, bankPaise, date);
  if (!res) return null;
  const undo = await import("./undo");
  return undo.recorded({ title: `Balance check · ${res.account.name} ${res.gapPaise === 0 ? "matched" : `off by ${undo.money(Math.abs(res.gapPaise))}`}`, kind: "add" }, async (rec) => {
    let adjustmentId: string | null = null;
    if (adjust && res.gapPaise !== 0) {
      const { createTransactions } = await import("./create");
      const [t] = await createTransactions([
        {
          // Remindo shows more than the bank → money went out that wasn't logged.
          type: res.gapPaise > 0 ? "expense" : "income",
          amount: Math.abs(res.gapPaise) / 100,
          category: "Adjustment",
          note: `Balance check: matched to bank (${formatINR(bankPaise)})`,
          date,
          accountId: id,
        },
      ]);
      adjustmentId = t.id;
    }
    const [c] = await db().insert(balanceChecks).values({ accountId: id, date, bankPaise, appPaise: res.appPaise, adjustmentId }).returning();
    rec(undo.removed("balanceChecks", [c.id]));
    return { check: c, ...res };
  });
}
