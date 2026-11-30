"use client";

import { useEffect, useState } from "react";
import { clsx } from "clsx";
import { ArrowDownUp, Loader2 } from "lucide-react";
import { api, refreshAll, useData } from "./client";
import { field, label } from "./ReminderEditor";
import { useToast } from "./toast";
import { Modal, primaryBtn } from "@/components/screens/MoneyPlus";
import { ACCOUNT_META, type Account } from "@/components/types";
import { formatINR } from "@/lib/money";
import { SAVING_KINDS, type SavingKind } from "@/lib/savings-kinds";

/** Open the self-transfer sheet from anywhere (optionally with "from"/"to" picked). */
export const SELF_TRANSFER_EVENT = "remindo:self-transfer";
export type Place = { kind: "account" | "saving"; id: string };
export function openSelfTransfer(preset?: { from?: Place; to?: Place }) {
  window.dispatchEvent(new CustomEvent(SELF_TRANSFER_EVENT, { detail: preset || {} }));
}

/** Mounted once in the app shell. */
export function SelfTransferHost() {
  const [preset, setPreset] = useState<{ from?: Place; to?: Place } | null>(null);
  useEffect(() => {
    const on = (e: Event) => setPreset((e as CustomEvent).detail || {});
    window.addEventListener(SELF_TRANSFER_EVENT, on);
    return () => window.removeEventListener(SELF_TRANSFER_EVENT, on);
  }, []);
  return preset ? <SelfTransferSheet preset={preset} onClose={() => setPreset(null)} /> : null;
}

type SavingLite = { id: string; name: string; kind: SavingKind; valuePaise: number };
type Option = Place & { name: string; emoji: string; balance: number; card?: boolean };

const same = (a?: Place | null, b?: Place | null) => Boolean(a && b && a.kind === b.kind && a.id === b.id);

function SelfTransferSheet({ preset, onClose }: { preset: { from?: Place; to?: Place }; onClose: () => void }) {
  const { toast } = useToast();
  const acc = useData<{ accounts: Account[] }>("/api/accounts").data?.accounts || [];
  const sav = useData<{ savings: SavingLite[] }>("/api/savings").data?.savings || [];
  const options: Option[] = [
    ...acc.map((a) => ({ kind: "account" as const, id: a.id, name: a.name, emoji: ACCOUNT_META[a.kind].emoji, balance: a.balancePaise, card: a.kind === "card" })),
    ...sav.map((s) => ({ kind: "saving" as const, id: s.id, name: s.name, emoji: SAVING_KINDS[s.kind]?.emoji || "💰", balance: s.valuePaise })),
  ];
  const [pickedFrom, setFrom] = useState<Place | null>(preset.from ?? null);
  const [to, setTo] = useState<Place | null>(preset.to ?? null);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(new Date().toLocaleDateString("en-CA"));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  // Default "from": your first bank account.
  const bank = acc.find((a) => a.kind === "bank") || acc[0];
  const from: Place | null = pickedFrom ?? (bank && !same({ kind: "account", id: bank.id }, to) ? { kind: "account", id: bank.id } : null);
  const fromOpt = options.find((o) => same(o, from)) ?? null;
  const toOpt = options.find((o) => same(o, to)) ?? null;

  const paise = Math.round((Number(amount) || 0) * 100);
  const fromAfter = fromOpt ? fromOpt.balance - paise : 0;
  // A card's balance is what you owe (negative); paying it moves it towards zero.
  const toAfter = toOpt ? toOpt.balance + paise : 0;
  const savingShort = fromOpt?.kind === "saving" && paise > fromOpt.balance;
  const ok = from && to && !same(from, to) && paise > 0 && !savingShort && !(fromOpt?.card && toOpt?.kind === "saving");

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      await api("/api/self-transfer", { method: "POST", json: { from, to, amount: paise / 100, date, note: note || null } });
      toast({ message: `Moved ${formatINR(paise)} from ${fromOpt?.name} to ${toOpt?.name}` });
      refreshAll();
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal title="Self transfer" onClose={onClose}>
      <div className="grid gap-4">
        <div>
          <label className={label}>Amount (₹)</label>
          <input
            className={clsx(field, "text-2xl font-semibold")}
            autoFocus
            type="text"
            inputMode="decimal"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
          />
        </div>
        <Picker options={options} title="From" value={from} other={to} onPick={setFrom} />
        <div className="-my-2 flex justify-center">
          <button
            type="button"
            onClick={() => {
              setFrom(to);
              setTo(from);
            }}
            className="grid h-9 w-9 place-items-center rounded-full border border-line text-muted hover:bg-raised"
            aria-label="Swap"
          >
            <ArrowDownUp className="h-4 w-4" />
          </button>
        </div>
        <Picker options={options} title="To" value={to} other={from} onPick={setTo} />

        {fromOpt && toOpt && paise > 0 && (
          <div className="rounded-2xl bg-raised px-3 py-2.5 text-xs">
            <p>
              {fromOpt.emoji} {fromOpt.name}: {fromOpt.card ? `owes ${formatINR(-fromOpt.balance)} → ${formatINR(-fromAfter)}` : `${formatINR(fromOpt.balance)} → `}
              {!fromOpt.card && <b className={fromAfter < 0 ? "text-rose-500" : ""}>{formatINR(fromAfter)}</b>}
            </p>
            <p>
              {toOpt.emoji} {toOpt.name}: {toOpt.card ? `owes ${formatINR(Math.max(0, -toOpt.balance))} → ` : `${formatINR(toOpt.balance)} → `}
              <b className="text-emerald-600 dark:text-emerald-400">{toOpt.card ? formatINR(Math.max(0, -toAfter)) : formatINR(toAfter)}</b>
            </p>
            {savingShort && <p className="mt-1 font-medium text-rose-500">Only {formatINR(fromOpt.balance)} is in {fromOpt.name}.</p>}
            {!savingShort && fromOpt.kind === "account" && !fromOpt.card && fromAfter < 0 && <p className="mt-1 text-amber-600">This takes {fromOpt.name} below zero.</p>}
            {fromOpt.card && toOpt.kind === "saving" && <p className="mt-1 font-medium text-rose-500">Pick a bank account to fund a saving.</p>}
            <p className="mt-1 text-muted">Moving your own money: not counted as spending or income.</p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={label}>Date</label>
            <input className={field} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div>
            <label className={label}>Note</label>
            <input className={field} placeholder="Optional" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        </div>
        {err && <p className="text-sm text-rose-500">{err}</p>}
        <button data-submit className={primaryBtn} disabled={busy || !ok} onClick={save}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />} Move {paise > 0 ? formatINR(paise) : "money"}
        </button>
      </div>
    </Modal>
  );
}

function Picker({ options, value, onPick, other, title }: { options: Option[]; value: Place | null; onPick: (p: Place) => void; other: Place | null; title: string }) {
  return (
    <div>
      <label className={label}>{title}</label>
      {(["account", "saving"] as const).map((kind) => {
        const list = options.filter((o) => o.kind === kind);
        if (!list.length) return null;
        return (
          <div key={kind} className="mb-2">
            <p className="mb-1 text-[11px] font-medium uppercase tracking-wider text-subtle">{kind === "account" ? "Accounts" : "Savings"}</p>
            <div className="flex flex-wrap gap-1.5">
              {list.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  disabled={same(o, other)}
                  onClick={() => onPick({ kind: o.kind, id: o.id })}
                  className={clsx(
                    "rounded-2xl border px-3 py-1.5 text-left text-xs transition disabled:opacity-30",
                    same(o, value) ? "border-indigo-400 bg-indigo-500/15" : "border-line hover:bg-raised",
                  )}
                >
                  <span className="block font-medium">
                    {o.emoji} {o.name}
                  </span>
                  <span className={clsx("block tabular-nums text-muted", o.balance < 0 && "text-rose-500")}>{o.card ? `owes ${formatINR(Math.max(0, -o.balance))}` : formatINR(o.balance)}</span>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
