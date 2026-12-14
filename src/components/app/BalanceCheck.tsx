"use client";

import { useState } from "react";
import { clsx } from "clsx";
import { AlertTriangle, CheckCircle2, Loader2, Scale } from "lucide-react";
import { api, refreshAll } from "./client";
import { useToast } from "./toast";
import { useSheet } from "./AddSheet";
import { txValue } from "./rows";
import { Modal, primaryBtn, ghostBtn } from "@/components/screens/MoneyPlus";
import type { Account, Transaction } from "@/components/types";
import { formatINR } from "@/lib/money";

type Suggestion = { kind: "exact" | "flipped" | "pair" | "duplicate" | "unassigned"; text: string; entryIds: string[]; amountPaise: number };
type Result = { appPaise: number; bankPaise: number; gapPaise: number; since: string | null; sinceCount: number; suggestions: Suggestion[]; entries: Record<string, Transaction> };

const today = () => new Date().toLocaleDateString("en-CA");
const nice = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

const KIND_LABEL: Record<Suggestion["kind"], string> = {
  exact: "Same amount as the gap",
  flipped: "Maybe the wrong way round",
  pair: "Two entries add up to it",
  duplicate: "Possible duplicate",
  unassigned: "Not on any account",
};

/** Type what the bank app shows; see the gap and the entries most likely behind it. */
export function BalanceCheck({ a, onClose, closeAll }: { a: Account; onClose: () => void; closeAll?: () => void }) {
  const { toast } = useToast();
  const { open } = useSheet();
  const card = a.kind === "card";
  const [bank, setBank] = useState("");
  const [date, setDate] = useState(today());
  const [res, setRes] = useState<Result | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");

  // Cards: the bank shows what you owe as a positive number; Remindo keeps it as minus.
  const bankValue = () => (card ? -Math.abs(Number(bank)) : Number(bank));

  async function compare() {
    if (bank.trim() === "" || Number.isNaN(Number(bank))) return setErr(card ? "Type the amount owed from your card app" : "Type the balance from your bank app");
    setErr("");
    setBusy("compare");
    try {
      setRes(await api<Result>(`/api/accounts/${a.id}/check`, { method: "POST", json: { bank: bankValue(), date } }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function save(adjust: boolean) {
    setBusy(adjust ? "adjust" : "save");
    try {
      await api(`/api/accounts/${a.id}/check`, { method: "POST", json: { bank: bankValue(), date, save: true, adjust } });
      refreshAll();
      toast({ message: res?.gapPaise === 0 ? `${a.name} matches your bank ✓` : adjust ? `${a.name} adjusted to match your bank` : "Check saved" });
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(null);
    }
  }

  async function act(s: Suggestion) {
    setBusy(s.entryIds.join());
    try {
      if (s.kind === "unassigned") await api("/api/accounts/unassigned", { method: "POST", json: { ids: s.entryIds, accountId: a.id } });
      // Keep the first copy, remove the later ones.
      else if (s.kind === "duplicate") for (const id of s.entryIds.slice(1)) await api(`/api/transactions/${id}`, { method: "DELETE" });
      refreshAll();
      toast({ message: s.kind === "unassigned" ? `Moved to ${a.name}` : "Extra copies removed" });
      await compare();
    } catch (e) {
      toast({ message: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  const openEntry = (t: Transaction) => {
    onClose();
    closeAll?.();
    open({ mode: "expense", id: t.id, value: txValue(t) });
  };

  const gap = res?.gapPaise ?? 0;
  const shown = (p: number) => formatINR(card ? Math.abs(p) : p);

  return (
    <Modal title={`Check ${a.name}`} onClose={onClose}>
      {!res ? (
        <>
          <p className="-mt-2 mb-4 text-sm text-muted">
            Open your {card ? "card" : "bank"} app and type the {card ? "amount you owe" : "balance"} it shows. Remindo compares it with its own figure and points at the entries most likely to be wrong.
          </p>
          <label className="mb-3 block">
            <span className="mb-1 block text-xs font-medium text-muted">{card ? "Amount owed (bank app)" : "Balance in your bank app"}</span>
            <span className="relative block">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">₹</span>
              <input
                autoFocus
                inputMode="decimal"
                value={bank}
                onChange={(e) => setBank(e.target.value.replace(/[^\d.-]/g, ""))}
                onKeyDown={(e) => e.key === "Enter" && compare()}
                placeholder="0.00"
                aria-label={card ? "Amount owed" : "Bank balance"}
                className="w-full rounded-xl border border-line bg-surface py-3 pl-7 pr-3 text-lg font-semibold tabular-nums outline-none focus:border-indigo-400"
              />
            </span>
          </label>
          <label className="mb-4 block">
            <span className="mb-1 block text-xs font-medium text-muted">As of (end of the day)</span>
            <input type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-sm outline-none" />
          </label>
          {err && <p className="mb-3 text-sm text-rose-500">{err}</p>}
          <button onClick={compare} disabled={!!busy} className={clsx(primaryBtn, "w-full")}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Scale className="h-4 w-4" />} Compare
          </button>
        </>
      ) : (
        <>
          <div className={clsx("mb-4 rounded-2xl p-4", gap === 0 ? "bg-emerald-500/10" : "bg-amber-500/10")}>
            <div className="flex items-center gap-2">
              {gap === 0 ? <CheckCircle2 className="h-5 w-5 text-emerald-500" /> : <AlertTriangle className="h-5 w-5 text-amber-500" />}
              <p className="font-semibold">{gap === 0 ? "Matches your bank" : `Off by ${formatINR(Math.abs(gap))}`}</p>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
              <div>
                <p className="text-xs text-muted">Remindo</p>
                <p className="font-semibold tabular-nums">{shown(res.appPaise)}</p>
              </div>
              <div>
                <p className="text-xs text-muted">Bank app</p>
                <p className="font-semibold tabular-nums">{shown(res.bankPaise)}</p>
              </div>
            </div>
            {gap !== 0 && (
              <p className="mt-2 text-xs text-muted">
                Remindo shows {formatINR(Math.abs(gap))} {(card ? gap < 0 : gap > 0) ? "more" : "less"}
                {card ? " owed" : ""} than the bank. {res.since ? `Looking at the ${res.sinceCount} entries since it last matched on ${nice(res.since)}.` : `Looking at all ${res.sinceCount} entries (no earlier match yet).`}
              </p>
            )}
          </div>

          {gap !== 0 && (
            <>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Likely causes</p>
              {res.suggestions.length === 0 ? (
                <p className="mb-4 rounded-xl bg-raised p-3 text-sm text-muted">
                  Nothing stands out. Compare the latest entries in the account list with your bank statement, starting from {res.since ? nice(res.since) : "the most recent"}; an entry with a wrong amount or date is the usual cause.
                </p>
              ) : (
                <div className="mb-4 space-y-2">
                  {res.suggestions.map((s, i) => (
                    <div key={i} className="card rounded-2xl p-3">
                      <p className="text-xs font-semibold text-amber-600 dark:text-amber-400">{KIND_LABEL[s.kind]}</p>
                      <p className="mt-0.5 text-sm">{s.text}</p>
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {s.entryIds.slice(0, 4).map((id) =>
                          res.entries[id] ? (
                            <button key={id} onClick={() => openEntry(res.entries[id])} className="rounded-full border border-line px-2.5 py-1 text-xs hover:bg-raised">
                              Open {res.entries[id].note || res.entries[id].category} · {nice(res.entries[id].date)}
                            </button>
                          ) : null,
                        )}
                        {(s.kind === "unassigned" || s.kind === "duplicate") && (
                          <button onClick={() => act(s)} disabled={!!busy} className="rounded-full bg-indigo-500 px-2.5 py-1 text-xs font-medium text-white">
                            {busy === s.entryIds.join() ? "…" : s.kind === "unassigned" ? `Put ${s.entryIds.length > 1 ? "them" : "it"} on ${a.name}` : "Remove extra copies"}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {err && <p className="mb-3 text-sm text-rose-500">{err}</p>}
          {gap === 0 ? (
            <button onClick={() => save(false)} disabled={!!busy} className={clsx(primaryBtn, "w-full")}>
              {busy === "save" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} Save as matched
            </button>
          ) : (
            <div className="space-y-2">
              <button onClick={compare} disabled={!!busy} className={clsx(primaryBtn, "w-full")}>
                {busy === "compare" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Scale className="h-4 w-4" />} Compare again after fixing
              </button>
              <button onClick={() => save(true)} disabled={!!busy} className={clsx(ghostBtn, "w-full")}>
                Can&apos;t find it: add a {formatINR(Math.abs(gap))} adjustment
              </button>
              <button onClick={() => setRes(null)} className="w-full py-1.5 text-center text-sm text-muted hover:text-fg">
                Change the bank amount or date
              </button>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
