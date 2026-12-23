import { NextResponse } from "next/server";
import { z } from "zod";
import { challengeInputSchema, tickBoxes, updateChallenge } from "@/lib/savings";
import { isoDay } from "@/lib/day";
import { withUndo } from "@/lib/undo-route";

type Ctx = { params: Promise<{ id: string }> };

/** Tick boxes: { boxes: [0-based…], accountId?: uuid | null, date? }. */
export const POST = withUndo(async (req: Request, { params }: Ctx) => {
  const p = z
    .object({ boxes: z.array(z.number().int().min(0)).min(1).max(366), accountId: z.string().uuid().nullish(), date: isoDay().nullish() })
    .safeParse(await req.json().catch(() => null));
  if (!p.success) return NextResponse.json({ error: p.error.issues[0]?.message }, { status: 400 });
  try {
    const entry = await tickBoxes((await params).id, p.data.boxes, { accountId: p.data.accountId, date: p.data.date || undefined });
    return NextResponse.json({ entry });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
});

/** Change the challenge's settings (name, dates, account, reminder day/time). */
export const PATCH = withUndo(async (req: Request, { params }: Ctx) => {
  const p = challengeInputSchema.safeParse(await req.json().catch(() => null));
  if (!p.success) return NextResponse.json({ error: p.error.issues[0]?.message }, { status: 400 });
  try {
    const s = await updateChallenge((await params).id, p.data);
    return s ? NextResponse.json({ saving: s }) : NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
});
