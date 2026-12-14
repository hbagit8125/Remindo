import { NextResponse } from "next/server";
import { z } from "zod";
import { analyzeBalance, saveBalanceCheck } from "@/lib/reconcile";
import { withUndo } from "@/lib/undo-route";

type Ctx = { params: Promise<{ id: string }> };

const input = z.object({
  /** What the bank app shows (for a card: negative = you owe). */
  bank: z.coerce.number().min(-100_000_000).max(100_000_000),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** false = just look; true = save the check (and `adjust` to close the gap with an entry). */
  save: z.boolean().default(false),
  adjust: z.boolean().default(false),
});

/** Compare this account with the bank's balance and get the likely causes of any gap. */
export const POST = withUndo(async (req: Request, { params }: Ctx) => {
  const { id } = await params;
  const parsed = input.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid input" }, { status: 400 });
  const { bank, date, save, adjust } = parsed.data;
  const paise = Math.round(bank * 100);
  const res = save ? await saveBalanceCheck(id, paise, date, adjust) : await analyzeBalance(id, paise, date);
  if (!res) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(res);
});
