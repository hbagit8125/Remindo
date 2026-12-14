import { connection, NextResponse } from "next/server";
import { z } from "zod";
import { assignAccount, unassignedEntries } from "@/lib/moneyplus";
import { withUndo } from "@/lib/undo-route";

/** Entries that aren't on any account yet. */
export async function GET() {
  await connection();
  return NextResponse.json(await unassignedEntries());
}

/** { ids, accountId }: put those entries on that account. */
export const POST = withUndo(async (req: Request) => {
  const parsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(500), accountId: z.string().uuid() }).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid input" }, { status: 400 });
  try {
    const updated = await assignAccount(parsed.data.ids, parsed.data.accountId);
    return NextResponse.json({ updated });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 400 });
  }
});
