import { normalizeCategory } from "@/lib/categories";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, transactions } from "@/db";
import { transactionInputSchema } from "@/lib/money";
import { checkBudgetAlerts, inputToTxRow, monthOf } from "@/lib/finance";
import { withUndo } from "@/lib/undo-route";
import { syncCardsFor } from "@/lib/cards";
import { changeRow, money } from "@/lib/undo";
import { z } from "zod";
import { checkDebtLink, debtLinkSchema, linkDebt } from "@/lib/moneyplus";

type Ctx = { params: Promise<{ id: string }> };

export const PATCH = withUndo(async (req: Request, { params }: Ctx) => {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  const parsed = transactionInputSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message }, { status: 400 });
  // Optional { debt } next to the entry's fields: link it to a new or existing debt in the same step.
  const debtParsed = z.object({ debt: debtLinkSchema.nullish() }).safeParse(body);
  if (!debtParsed.success) return NextResponse.json({ error: debtParsed.error.issues[0]?.message }, { status: 400 });
  const debt = debtParsed.data.debt;
  const bad = debt ? await checkDebtLink(parsed.data.type, parsed.data.amount, debt) : null;
  if (bad) return NextResponse.json({ error: bad }, { status: 400 });
  const category = await normalizeCategory(parsed.data.category, parsed.data.type);
  const [prev] = await db().select().from(transactions).where(eq(transactions.id, id));
  const updated = await changeRow("transactions", id, (u) => (u ? `Edited ${u.type} ${money(u.amountPaise)} · ${u.note || u.category}` : null), "edit", async () => {
    const [row] = await db().update(transactions).set(inputToTxRow({ ...parsed.data, category })).where(eq(transactions.id, id)).returning();
    return row;
  });
  if (!updated) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (updated.type === "expense") await checkBudgetAlerts([monthOf(updated.date)]).catch(() => null);
  await syncCardsFor([prev?.accountId, prev?.toAccountId, updated.accountId, updated.toAccountId]);
  const linked = debt ? await linkDebt(updated, debt) : null;
  return NextResponse.json({ transaction: updated, debt: linked });
});

export const DELETE = withUndo(async (_req: Request, { params }: Ctx) => {
  const { id } = await params;
  const [t] = await db().select().from(transactions).where(eq(transactions.id, id));
  if (t) {
    await changeRow("transactions", id, `Deleted ${t.type} ${money(t.amountPaise)} · ${t.note || t.category}`, "delete", () => db().delete(transactions).where(eq(transactions.id, id)));
    await syncCardsFor([t.accountId, t.toAccountId]);
  }
  return NextResponse.json({ ok: true });
});
