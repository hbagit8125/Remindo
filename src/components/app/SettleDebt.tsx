"use client";

import { useEffect, useState } from "react";
import { clsx } from "clsx";
import { Check, Loader2 } from "lucide-react";
import { api, refreshAll, useData } from "./client";
import { useToast } from "./toast";
import { Modal, primaryBtn } from "@/components/screens/MoneyPlus";
import { ACCOUNT_META, type Account, type AgendaItem } from "@/components/types";
import { formatINR } from "@/lib/money";

/**
 * Ticking a debt reminder ("Collect ₹400 from Ravi", "Pay back Nimmi ₹200", a split follow-up)
 * asks which account the money came into / went out of, then settles the debt, logs the entry
 * on that account and ticks the reminder, all as one Undo.
 */
export const SETTLE_EVENT = "remindo:settle-debt";
type DueLite = { id: string; person: string; direction: "they_owe" | "i_owe"; amountPaise: number; note: string | null };
/** What's being settled: a ticked reminder, everything with one person, or a single debt. */
export type SettleRequest = { dues: DueLite[]; splitId?: string | null; reminder?: AgendaItem; person?: string };

export function openSettleDebt(req: SettleRequest | AgendaItem) {
  const detail: SettleRequest = "reminderId" in req ? { dues: req.debt?.dues || [], splitId: req.debt?.splitId, reminder: req } : req;
  window.dispatchEvent(new CustomEvent(SETTLE_EVENT, { detail }));
}

export function SettleDebtHost() {
  const [req, setReq] = useState<SettleRequest | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    const on = (e: Event) => {
      setReq((e as CustomEvent).detail as SettleRequest);
      setN((x) => x + 1);
    };
    window.addEventListener(SETTLE_EVENT, on);
    return () => window.removeEventListener(SETTLE_EVENT, on);
  }, []);
  return req?.dues.length ? <SettleDebtSheet key={n} req={req} onClose={() => setReq(null)} /> : null;
}

const NONE = "none";
const memoKey = (dir: string) => `remindo:debtAccount:${dir}`;
function remembered(dir: string) {
  try {
    return localStorage.getItem(memoKey(dir));
  } catch {
    return null;
  }
}

function SettleDebtSheet({ req, onClose }: { req: SettleRequest; onClose: () => void }) {
  const { toast } = useToast();
  const { dues, reminder: item } = req;
  // Mixed (settling up both ways with one person) counts as money in if they owed you more.
  const net = dues.reduce((s, d) => s + (d.direction === "they_owe" ? d.amountPaise : -d.amountPaise), 0);
  const incoming = net >= 0;
  const choosable = dues.length > 1 && !req.person;
  const accounts = (useData<{ accounts: Account[] }>("/api/accounts").data?.accounts || []).filter((a) => !incoming || a.kind !== "card");
  const [picked, setPicked] = useState<string[]>(dues.map((d) => d.id));
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  // Default: the account used last time for this direction, else your first bank.
  const memo = remembered(incoming ? "in" : "out");
  const fallback = accounts.find((a) => a.id === memo)?.id ?? (memo === NONE ? NONE : (accounts.find((a) => a.kind === "bank") || accounts[0])?.id ?? NONE);
  const account = chosen ?? fallback;
  const accountName = accounts.find((a) => a.id === account)?.name;

  const total = dues.filter((d) => picked.includes(d.id)).reduce((s, d) => s + d.amountPaise, 0);
  const people = dues.filter((d) => picked.includes(d.id)).map((d) => d.person);
  const partial = picked.length < dues.length;

  async function settle() {
    if (!picked.length) return setErr("Pick at least one person");
    setBusy(true);
    const accountId = account === NONE ? null : account;
    try {
      if (item) {
        await api("/api/occurrence", {
          method: "POST",
          json: { reminderId: item.reminderId, occurrenceAt: item.occurrenceAt, action: "done", settle: { dueIds: picked, accountId, log: true } },
        });
      } else if (req.person) {
        await api("/api/dues/settle-person", { method: "POST", json: { person: req.person, accountId } });
      } else {
        await api(`/api/dues/${dues[0].id}`, { method: "POST", json: { log: true, accountId } });
      }
      try {
        localStorage.setItem(memoKey(incoming ? "in" : "out"), account);
      } catch {
        // Private mode: just won't remember the choice.
      }
      refreshAll();
      const who = [...new Set(people)].length > 2 ? `${people.length} people` : [...new Set(people)].join(" & ");
      const amt = formatINR(Math.abs(req.person ? net : total));
      toast({
        message: `${incoming ? `${amt} from ${who}` : `Paid ${who} ${amt}`}${accountName ? ` · ${incoming ? "into" : "from"} ${accountName}` : ""}${partial && item ? " · reminder stays for the rest" : ""}`,
      });
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  async function justTick() {
    if (!item) return;
    setBusy(true);
    try {
      await api("/api/occurrence", { method: "POST", json: { reminderId: item.reminderId, occurrenceAt: item.occurrenceAt, action: "done" } });
      refreshAll();
      toast({ message: `“${item.title}” done · debt still open` });
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal title={req.person ? `Settle up with ${req.person}` : incoming ? "Got the money?" : "Paid it back?"} onClose={onClose}>
      <p className="-mt-2 mb-4 text-sm text-muted">
        This settles the debt{req.splitId ? " in the split" : dues.length > 1 ? "s" : ""} and adds the entry to the account you pick.
      </p>

      <p className="mb-1.5 text-xs font-medium text-muted">{choosable ? "Who paid you back?" : req.person ? "Open debts" : incoming ? "From" : "To"}</p>
      <div className="mb-4 space-y-1.5">
        {dues.map((d) => {
          const on = picked.includes(d.id);
          return (
            <button
              key={d.id}
              type="button"
              role="checkbox"
              aria-checked={on}
              onClick={() => choosable && setPicked(on ? picked.filter((x) => x !== d.id) : [...picked, d.id])}
              className={clsx("flex w-full items-center gap-3 rounded-xl border px-3 py-2.5 text-left text-sm", on ? "border-emerald-400/60 bg-emerald-500/10" : "border-line")}
            >
              {choosable && (
                <span className={clsx("grid h-5 w-5 shrink-0 place-items-center rounded-md border", on ? "border-emerald-500 bg-emerald-500 text-white" : "border-line")}>
                  {on && <Check className="h-3.5 w-3.5" />}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{req.person ? (d.direction === "they_owe" ? "They owe you" : "You owe them") : d.person}</span>
                {d.note && <span className="block truncate text-xs text-muted">{d.note}</span>}
              </span>
              <span className="font-semibold tabular-nums">{formatINR(d.amountPaise)}</span>
            </button>
          );
        })}
      </div>

      <p className="mb-1.5 text-xs font-medium text-muted">{incoming ? "Received in" : "Paid from"}</p>
      <div role="radiogroup" aria-label={incoming ? "Received in" : "Paid from"} className="mb-4 grid grid-cols-2 gap-2">
        {accounts.map((a) => (
          <button
            key={a.id}
            type="button"
            role="radio"
            aria-checked={account === a.id}
            onClick={() => setChosen(a.id)}
            className={clsx("flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left text-sm", account === a.id ? "border-indigo-400 bg-indigo-500/10" : "border-line hover:bg-raised")}
          >
            <span className="text-lg">{ACCOUNT_META[a.kind].emoji}</span>
            <span className="min-w-0">
              <span className="block truncate font-medium">{a.name}</span>
              <span className="block text-xs tabular-nums text-muted">{formatINR(a.balancePaise)}</span>
            </span>
          </button>
        ))}
        <button
          type="button"
          role="radio"
          aria-checked={account === NONE}
          onClick={() => setChosen(NONE)}
          className={clsx("rounded-xl border px-3 py-2.5 text-left text-sm", account === NONE ? "border-indigo-400 bg-indigo-500/10" : "border-line hover:bg-raised")}
        >
          <span className="block font-medium">No account</span>
          <span className="block text-xs text-muted">Log it without one</span>
        </button>
      </div>

      {err && <p className="mb-3 text-sm text-rose-500">{err}</p>}
      <button data-submit disabled={busy || !picked.length} onClick={settle} className={clsx(primaryBtn, "w-full")}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
        {incoming ? `Received ${formatINR(Math.abs(req.person ? net : total))}` : `Paid ${formatINR(Math.abs(req.person ? net : total))}`}
        {accountName ? ` · ${accountName}` : ""}
      </button>
      {item && (
        <button type="button" disabled={busy} onClick={justTick} className="mt-3 w-full py-2 text-center text-sm text-muted hover:text-fg">
          Only tick the reminder (debt stays open)
        </button>
      )}
    </Modal>
  );
}
