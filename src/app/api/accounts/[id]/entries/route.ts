import { connection, NextResponse } from "next/server";
import { accountEntries } from "@/lib/moneyplus";

/** One account's entries (in and out), newest first, with the running balance. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await params;
  const res = await accountEntries(id);
  if (!res) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(res);
}
