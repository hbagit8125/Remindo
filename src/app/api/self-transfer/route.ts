import { NextResponse } from "next/server";
import { selfTransfer, selfTransferSchema } from "@/lib/savings";
import { withUndo } from "@/lib/undo-route";

/** Move money between your accounts and savings. */
export const POST = withUndo(async (req: Request) => {
  const p = selfTransferSchema.safeParse(await req.json().catch(() => null));
  if (!p.success) return NextResponse.json({ error: p.error.issues[0]?.message }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, ...(await selfTransfer(p.data)) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
});
