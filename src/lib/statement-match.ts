import { eq, or } from "drizzle-orm";
import { accounts, db, transactions, type Transaction } from "@/db";
import type { StatementRow } from "./statement";

const signedFor = (t: Transaction, id: string) => {
  const incoming = t.type === "transfer" ? t.toAccountId === id && t.accountId !== id : t.type === "income";
  return incoming ? t.amountPaise : -t.amountPaise;
};
const days = (a: string, b: string) => Math.abs(new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) / 86400000;
const words = (s: string | null | undefined) => new Set((s || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
const overlap = (a: string | null | undefined, b: string | null | undefined) => {
  const A = words(a);
  return [...words(b)].filter((w) => A.has(w)).length;
};

export type AppEntry = Transaction & { signedPaise: number };
export type BankLine = StatementRow & { i: number };

/**
 * Line up a bank statement with an account's entries for the same dates:
 * - matched: same amount and direction within 3 days;
 * - amountDiffers: same day-ish and direction but a different amount (a typo);
 * - missing: on the statement, not in Remindo;
 * - extra: in Remindo, not on the statement.
 */
export async function matchStatement(accountId: string, rows: StatementRow[]) {
  const [acc] = await db().select().from(accounts).where(eq(accounts.id, accountId));
  if (!acc || !rows.length) return null;
  const lines: BankLine[] = rows.map((r, i) => ({ ...r, i })).sort((a, b) => a.date.localeCompare(b.date) || a.i - b.i);
  const from = lines[0].date;
  const to = lines[lines.length - 1].date;
  const all = await db()
    .select()
    .from(transactions)
    .where(or(eq(transactions.accountId, accountId), eq(transactions.toAccountId, accountId)));
  const inRange: AppEntry[] = all.filter((t) => t.date >= from && t.date <= to).map((t) => ({ ...t, signedPaise: signedFor(t, accountId) }));

  const used = new Set<string>();
  const matched: { bank: BankLine; app: AppEntry }[] = [];
  const left: BankLine[] = [];
  for (const b of lines) {
    const pick = inRange
      .filter((t) => !used.has(t.id) && t.signedPaise === b.amountPaise && days(t.date, b.date) <= 3)
      .sort((x, y) => days(x.date, b.date) - days(y.date, b.date) || overlap(y.note, b.description) - overlap(x.note, b.description))[0];
    if (pick) {
      used.add(pick.id);
      matched.push({ bank: b, app: pick });
    } else left.push(b);
  }
  // Leftovers on both sides that look like the same payment with a different amount.
  const amountDiffers: { bank: BankLine; app: AppEntry }[] = [];
  const missing: BankLine[] = [];
  for (const b of left) {
    const pick = inRange
      .filter((t) => !used.has(t.id) && Math.sign(t.signedPaise) === Math.sign(b.amountPaise) && days(t.date, b.date) <= 2)
      .filter((t) => {
        const ratio = Math.abs(t.signedPaise) / Math.abs(b.amountPaise);
        return overlap(t.note, b.description) > 0 || (ratio > 0.8 && ratio < 1.25);
      })
      .sort((x, y) => Math.abs(Math.abs(x.signedPaise) - Math.abs(b.amountPaise)) - Math.abs(Math.abs(y.signedPaise) - Math.abs(b.amountPaise)))[0];
    if (pick) {
      used.add(pick.id);
      amountDiffers.push({ bank: b, app: pick });
    } else missing.push(b);
  }
  const extra = inRange.filter((t) => !used.has(t.id)).sort((a, b) => a.date.localeCompare(b.date));

  // Balances at the end of the statement, when it has them.
  const appAtEnd = acc.openingBalancePaise + all.filter((t) => t.date <= to).reduce((s, t) => s + signedFor(t, accountId), 0);
  const lastWithBal = [...rows].reverse().find((r) => r.balancePaise != null && r.date === to) ?? [...rows].reverse().find((r) => r.balancePaise != null);
  const bankAtEnd = lastWithBal?.balancePaise ?? null;
  return {
    account: { id: acc.id, name: acc.name, kind: acc.kind },
    from,
    to,
    counts: { bank: lines.length, matched: matched.length, amountDiffers: amountDiffers.length, missing: missing.length, extra: extra.length },
    matched,
    amountDiffers,
    missing,
    extra,
    appAtEndPaise: appAtEnd,
    bankAtEndPaise: bankAtEnd,
  };
}
