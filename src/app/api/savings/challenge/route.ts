import { connection, NextResponse } from "next/server";
import { challengeInputSchema, challengeSummaries, createChallenge } from "@/lib/savings";
import { withUndo } from "@/lib/undo-route";

/** Box challenges with progress (Home card). */
export async function GET() {
  await connection();
  return NextResponse.json({ challenges: await challengeSummaries() });
}

/** Start a box challenge. */
export const POST = withUndo(async (req: Request) => {
  const p = challengeInputSchema.safeParse(await req.json().catch(() => null));
  if (!p.success) return NextResponse.json({ error: p.error.issues[0]?.message }, { status: 400 });
  try {
    return NextResponse.json({ saving: await createChallenge(p.data) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
});
