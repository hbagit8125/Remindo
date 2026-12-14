"use client";

import { useState } from "react";
import { clsx } from "clsx";
import { Check, ChevronDown, ChevronRight, CircleDashed, Loader2 } from "lucide-react";
import { api, refreshAll, useData } from "./client";
import { useToast } from "./toast";
import { Modal } from "@/components/screens/MoneyPlus";
import { ACCOUNT_META, categoryMeta, type Account, type Transaction } from "@/components/types";
import { formatINR } from "@/lib/money";

type Data = { entries: Transaction[]; trackedFrom: string | null; started: Record<string, string> };

const dayLabel = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });

/** "N entries aren't on any account" banner for the Accounts page. Hidden when there are none. */
export function UnassignedBanner({ accounts }: { accounts: Account[] }) {
  const { data } = useData<Data>("/api/accounts/unassigned");
  const [open, setOpen] = useState(false);
  const recent = (data?.entries || []).filter((e) => !data?.trackedFrom || e.date >= data.trackedFrom);
  if (!data || !accounts.length || !data.entries.length) return null;
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className={clsx("card mb-4 flex w-full items-center gap-3 rounded-2xl p-3.5 text-left", recent.length && "border-amber-400/50 bg-amber-500/[0.06]")}
      >
        <span className={clsx("grid h-9 w-9 shrink-0 place-items-center rounded-xl", recent.length ? "bg-amber-500/15 text-amber-500" : "bg-raised text-muted")}>
          <CircleDashed className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold">
            {recent.length ? `${recent.length} ${recent.length === 1 ? "entry isn't" : "entries aren't"} on any account` : "Older entries without an account"}
          </span>
          <span className="block text-xs text-muted">{recent.length ? "They're missing from your balances. Tap to sort them" : `${data.entries.length} from before you added accounts`}</span>
        </span>
        <ChevronRight className="h-4 w-4 text-subtle" />
      </button>
      {open && <UnassignedSheet data={data} accounts={accounts} onClose={() => setOpen(false)} />}
    </>
  );
}

function UnassignedSheet({ data, accounts, onClose }: { data: Data; accounts: Account[]; onClose: () => void }) {
  const { toast } = useToast();
  const [picked, setPicked] = useState<string[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [showOld, setShowOld] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [warn, setWarn] = useState<{ accountId: string; early: number } | null>(null);

  const list = data.entries.filter((e) => !hidden.includes(e.id));
  const recent = list.filter((e) => !data.trackedFrom || e.date >= data.trackedFrom);
  const old = list.filter((e) => data.trackedFrom && e.date < data.trackedFrom);
  const pickedRows = list.filter((e) => picked.includes(e.id));
  const total = pickedRows.reduce((s, e) => s + (e.type === "income" ? e.amountPaise : -e.amountPaise), 0);

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const toggleAll = (rows: Transaction[]) => {
    const ids = rows.map((r) => r.id);
    const all = ids.every((id) => picked.includes(id));
    setPicked((p) => (all ? p.filter((x) => !ids.includes(x)) : [...new Set([...p, ...ids])]));
  };

  async function assign(accountId: string, sure = false) {
    // Entries from before this account was added are already in its starting balance.
    const start = data.started[accountId];
    const early = pickedRows.filter((e) => start && e.date < start).length;
    if (early && !sure) return setWarn({ accountId, early });
    setWarn(null);
    setBusy(accountId);
    try {
      await api("/api/accounts/unassigned", { method: "POST", json: { ids: picked, accountId } });
      const name = accounts.find((a) => a.id === accountId)?.name;
      toast({ message: `${picked.length} ${picked.length === 1 ? "entry" : "entries"} moved to ${name}` });
      setHidden((h) => [...h, ...picked]);
      setPicked([]);
      refreshAll();
    } catch (e) {
      toast({ message: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  const row = (e: Transaction) => {
    const on = picked.includes(e.id);
    return (
      <button key={e.id} type="button" role="checkbox" aria-checked={on} onClick={() => toggle(e.id)} className={clsx("flex w-full items-center gap-3 px-3 py-2.5 text-left", on ? "bg-indigo-500/10" : "hover:bg-raised")}>
        <span className={clsx("grid h-5 w-5 shrink-0 place-items-center rounded-md border", on ? "border-indigo-500 bg-indigo-500 text-white" : "border-line")}>{on && <Check className="h-3.5 w-3.5" />}</span>
        <span className="text-lg">{categoryMeta(e.category).emoji}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{e.note || e.category}</span>
          <span className="block truncate text-xs text-muted">
            {dayLabel(e.date)}
            {e.method ? ` · ${e.method.toUpperCase()}` : ""}
          </span>
        </span>
        <span className={clsx("text-sm font-semibold tabular-nums", e.type === "income" && "text-emerald-600 dark:text-emerald-400")}>
          {e.type === "income" ? "+" : "−"}
          {formatINR(e.amountPaise)}
        </span>
      </button>
    );
  };

  const group = (rows: Transaction[], label: string) => (
    <section>
      <div className="mb-1.5 flex items-center px-1 text-xs font-semibold uppercase tracking-wide text-muted">
        <span className="flex-1">{label}</span>
        <button onClick={() => toggleAll(rows)} className="normal-case text-indigo-500">
          {rows.every((r) => picked.includes(r.id)) ? "Clear" : "Select all"}
        </button>
      </div>
      <div className="card divide-y divide-line overflow-hidden rounded-2xl">
        {rows.map(row)}
      </div>
    </section>
  );

  return (
    <Modal title="Entries without an account" onClose={onClose}>
      <p className="-mt-2 mb-4 text-sm text-muted">These don&apos;t count in any balance. Tick the ones paid from the same account, then pick it below.</p>

      <div className="space-y-4 pb-40">
        {recent.length ? group(recent, `Since you added accounts · ${recent.length}`) : <p className="py-4 text-center text-sm text-muted">All sorted ✓</p>}

        {old.length > 0 && (
          <section>
            <button onClick={() => setShowOld(!showOld)} className="flex w-full items-center gap-2 rounded-xl bg-raised px-3 py-2.5 text-left text-sm">
              <ChevronDown className={clsx("h-4 w-4 transition", !showOld && "-rotate-90")} />
              <span className="flex-1">
                <span className="block font-medium">Before you added accounts · {old.length}</span>
                <span className="block text-xs text-muted">Already inside your starting balances; usually best left as they are</span>
              </span>
            </button>
            {showOld && (
              <div className="mt-2">
                {group(old, `Before ${data.trackedFrom ? dayLabel(data.trackedFrom) : ""}`)}
              </div>
            )}
          </section>
        )}
      </div>

      {picked.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-[70] border-t border-line bg-surface/95 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur md:absolute">
          <p className="mb-2 text-sm">
            <span className="font-semibold">{picked.length} selected</span>
            <span className="text-muted"> · {total >= 0 ? "+" : "−"}{formatINR(Math.abs(total))} · Put on:</span>
          </p>
          {warn ? (
            <div className="rounded-xl border border-amber-400/50 bg-amber-500/10 p-3 text-sm">
              <p>
                {warn.early} of these {warn.early === 1 ? "is" : "are"} from before you added {accounts.find((a) => a.id === warn.accountId)?.name}. Its starting balance already includes them, so they&apos;d be
                counted twice.
              </p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button onClick={() => setWarn(null)} className="rounded-lg border border-line py-1.5 font-medium">
                  Cancel
                </button>
                <button onClick={() => assign(warn.accountId, true)} className="rounded-lg bg-amber-500 py-1.5 font-semibold text-white">
                  Move anyway
                </button>
              </div>
            </div>
          ) : (
            <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4">
              {accounts.map((a) => (
                <button
                  key={a.id}
                  disabled={!!busy}
                  onClick={() => assign(a.id)}
                  className="flex shrink-0 items-center gap-1.5 rounded-full border border-line px-3 py-2 text-sm font-medium hover:border-indigo-400"
                >
                  {busy === a.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <span>{ACCOUNT_META[a.kind].emoji}</span>}
                  {a.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
