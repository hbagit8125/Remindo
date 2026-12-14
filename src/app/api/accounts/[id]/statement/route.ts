import { connection, NextResponse } from "next/server";
import { z } from "zod";
import { matchStatement } from "@/lib/statement-match";

type Ctx = { params: Promise<{ id: string }> };

const row = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string().max(300),
  amountPaise: z.number().int(),
  balancePaise: z.number().int().nullable(),
});

/** Statement rows (read on the phone) → how they line up with this account's entries. Nothing is saved. */
export async function POST(req: Request, { params }: Ctx) {
  await connection();
  const { id } = await params;
  const parsed = z.object({ rows: z.array(row).min(1).max(3000) }).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid statement" }, { status: 400 });
  const res = await matchStatement(id, parsed.data.rows);
  if (!res) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(res);
}
