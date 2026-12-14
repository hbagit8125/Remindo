"use client";

import { useState } from "react";
import { clsx } from "clsx";
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, CheckCircle2, ChevronDown, FileUp, Pencil, Scale } from "lucide-react";
import { BalanceCheck } from "./BalanceCheck";
import { StatementImport } from "./StatementImport";
import { useData } from "./client";
import { useSheet } from "./AddSheet";
import { txValue } from "./rows";
import { openSelfTransfer } from "./SelfTransfer";
import { Modal, ghostBtn } from "@/components/screens/MoneyPlus";
import { ACCOUNT_META, type Account, type Transaction } from "@/components/types";
import { formatINR } from "@/lib/money";

type Entry = Transaction & { signedPaise: number; balanceAfterPaise: number; otherAccountName: string | null };
type Check = { id: string; date: string; bankPaise: number; appPaise: number; adjustmentId: string | null };
type Statement = { checks?: Check[]; account: { id: string; name: string; kind: Account["kind"]; openingBalancePaise: number; balancePaise: number }; inPaise: number; outPaise: number; count: number; entries: Entry[] };

const monthLabel = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString("en-IN", { month: "long", year: "numeric" });
const dayLabel = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });

/** One account's statement: every entry in or out, newest first, with the balance after each. */
export function AccountEntries({ a, onClose, onEdit }: { a: Account; onClose: () => void; onEdit: () => void }) {
  const { data, loading } = useData<Statement>(`/api/accounts/${a.id}/entries`);
  const { open } = useSheet();
  const [filter, setFilter] = useState<"all" | "in" | "out">("all");
  const [shut, setShut] = useState<Record<string, boolean>>({});
  const [checking, setChecking] = useState(false);
  const [importing, setImporting] = useState(false);
  const card = a.kind === "card";
  const checks = data?.checks || [];
  const matched = checks.find((c) => c.bankPaise === c.appPaise || c.adjustmentId);
  const latest = checks[0];

  const entries = (data?.entries || []).filter((e) => filter === "all" || (filter === "in" ? e.signedPaise > 0 : e.signedPaise < 0));
  // A line where the bank last matched: entries above it haven't been checked yet.
  const markId = matched && filter === "all" && entries.some((x) => x.date > matched.date) ? entries.find((x) => x.date <= matched.date)?.id : undefined;
  const months = new Map<string, Entry[]>();
  for (const e of entries) {
    const m = e.date.slice(0, 7);
    months.set(m, [...(months.get(m) || []), e]);
  }

  return (
    <Modal title={`${ACCOUNT_META[a.kind].emoji} ${a.name}`} onClose={onClose}>
      <div className="card -mt-1 mb-4 rounded-2xl p-4">
        <p className="text-xs text-muted">{card ? "You owe" : "Balance"}</p>
        <p className={clsx("text-2xl font-semibold tabular-nums", (card ? a.balancePaise < 0 : a.balancePaise < 0) && "text-rose-500")}>
          {formatINR(card ? Math.abs(a.balancePaise) : a.balancePaise)}
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-xs text-muted">{card ? "Paid / refunds" : "Money in"}</p>
            <p className="font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">+{formatINR(data?.inPaise || 0)}</p>
          </div>
          <div>
            <p className="text-xs text-muted">{card ? "Spent" : "Money out"}</p>
            <p className="font-semibold tabular-nums text-rose-500">−{formatINR(data?.outPaise || 0)}</p>
          </div>
        </div>
        {data && data.account.openingBalancePaise !== 0 && <p className="mt-2 text-xs text-muted">Started at {formatINR(data.account.openingBalancePaise)}</p>}
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button onClick={() => setChecking(true)} className="flex items-center justify-center gap-1.5 rounded-xl bg-indigo-500 py-2.5 text-sm font-semibold text-white hover:bg-indigo-600">
            <Scale className="h-4 w-4" /> Check balance
          </button>
          <button onClick={() => setImporting(true)} className="flex items-center justify-center gap-1.5 rounded-xl bg-indigo-500/15 py-2.5 text-sm font-semibold text-indigo-600 hover:bg-indigo-500/25 dark:text-indigo-300">
            <FileUp className="h-4 w-4" /> Statement
          </button>
        </div>
        {latest && (
          <p className={clsx("mt-2 flex items-center justify-center gap-1 text-xs", latest === matched ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400")}>
            {latest === matched ? <CheckCircle2 className="h-3.5 w-3.5" /> : null}
            {latest === matched
              ? `Matched the bank on ${dayLabel(latest.date)}${latest.adjustmentId ? " (with an adjustment)" : ""}`
              : `Was off by ${formatINR(Math.abs(latest.appPaise - latest.bankPaise))} on ${dayLabel(latest.date)}${matched ? ` · last matched ${dayLabel(matched.date)}` : ""}`}
          </p>
        )}
        <div className="mt-3 flex gap-2">
          <button onClick={onEdit} className={clsx(ghostBtn, "flex flex-1 items-center justify-center gap-1.5")}>
            <Pencil className="h-3.5 w-3.5" /> Edit account
          </button>
          <button
            onClick={() => {
              onClose();
              openSelfTransfer({ from: { kind: "account", id: a.id } });
            }}
            className={clsx(ghostBtn, "flex flex-1 items-center justify-center gap-1.5")}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" /> Move money
          </button>
        </div>
      </div>

      <div role="tablist" className="mb-3 grid grid-cols-3 gap-1 rounded-xl bg-raised p-1 text-sm font-medium">
        {(["all", "in", "out"] as const).map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} onClick={() => setFilter(f)} className={clsx("rounded-lg py-1.5", filter === f ? "bg-surface shadow-sm" : "text-muted")}>
            {f === "all" ? "All" : f === "in" ? "In" : "Out"}
          </button>
        ))}
      </div>

      {loading && !data ? (
        <p className="py-8 text-center text-sm text-muted">Loading…</p>
      ) : !entries.length ? (
        <p className="py-8 text-center text-sm text-muted">{data?.count ? "Nothing here for this filter." : `No entries on ${a.name} yet. Pick it under “Paid with” when you add one.`}</p>
      ) : (
        <div className="space-y-3">
          {[...months].map(([m, list]) => {
            const closed = shut[m];
            const net = list.reduce((s, e) => s + e.signedPaise, 0);
            return (
              <section key={m}>
                <button onClick={() => setShut({ ...shut, [m]: !closed })} className="flex w-full items-center gap-2 px-1 py-1 text-left text-xs font-semibold uppercase tracking-wide text-muted">
                  <ChevronDown className={clsx("h-3.5 w-3.5 transition", closed && "-rotate-90")} />
                  <span className="flex-1">{monthLabel(m)}</span>
                  <span className={clsx("tabular-nums normal-case", net >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500")}>
                    {net >= 0 ? "+" : "−"}
                    {formatINR(Math.abs(net))}
                  </span>
                </button>
                {!closed && (
                  <div className="card divide-y divide-line overflow-hidden rounded-2xl">
                    {list.map((e) => {
                      const mark = e.id === markId;
                      const inflow = e.signedPaise > 0;
                      const title = e.type === "transfer" ? (inflow ? `From ${e.otherAccountName || "another account"}` : `To ${e.otherAccountName || "savings"}`) : e.note || e.category;
                      return (
                        <div key={e.id}>
                        {mark && (
                          <p className="flex items-center gap-1.5 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="h-3.5 w-3.5" /> Matched the bank on {dayLabel(matched!.date)} · {formatINR(card ? -matched!.bankPaise : matched!.bankPaise)}
                          </p>
                        )}
                        <button
                          onClick={() => {
                            onClose();
                            open({ mode: "expense", id: e.id, value: txValue(e) });
                          }}
                          className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-raised"
                        >
                          <span className={clsx("grid h-9 w-9 shrink-0 place-items-center rounded-xl", e.type === "transfer" ? "bg-indigo-500/15 text-indigo-500" : inflow ? "bg-emerald-500/15 text-emerald-600" : "bg-rose-500/15 text-rose-500")}>
                            {e.type === "transfer" ? <ArrowLeftRight className="h-4 w-4" /> : inflow ? <ArrowDownLeft className="h-4 w-4" /> : <ArrowUpRight className="h-4 w-4" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">{title}</span>
                            <span className="block truncate text-xs text-muted">
                              {dayLabel(e.date)}
                              {e.type !== "transfer" && e.note ? ` · ${e.category}` : ""}
                              {e.type === "transfer" && e.note ? ` · ${e.note}` : ""}
                            </span>
                          </span>
                          <span className="text-right">
                            <span className={clsx("block text-sm font-semibold tabular-nums", inflow ? "text-emerald-600 dark:text-emerald-400" : "")}>
                              {inflow ? "+" : "−"}
                              {formatINR(Math.abs(e.signedPaise))}
                            </span>
                            <span className="block text-[11px] tabular-nums text-subtle">{formatINR(card ? -e.balanceAfterPaise : e.balanceAfterPaise)}</span>
                          </span>
                        </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
          {data && data.count > data.entries.length && <p className="text-center text-xs text-muted">Showing the latest {data.entries.length} of {data.count}</p>}
        </div>
      )}
      {importing && <StatementImport a={a} onClose={() => setImporting(false)} closeAll={onClose} />}
      {checking && <BalanceCheck a={a} onClose={() => setChecking(false)} closeAll={onClose} />}
    </Modal>
  );
}
