import { connection, NextResponse } from "next/server";
import { accountEntries } from "@/lib/moneyplus";
import { listChecks } from "@/lib/reconcile";

/** One account's entries (in and out), newest first, with the running balance. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  const { id } = await params;
  const res = await accountEntries(id);
  if (!res) return NextResponse.json({ error: "Not found" }, { status: 404 });
  // Past balance checks, so the list can show "matched the bank on …". Empty until the migration runs.
  const checks = await listChecks(id).catch(() => []);
  return NextResponse.json({ ...res, checks });
}
