"use client";

import { useRef, useState } from "react";
import { clsx } from "clsx";
import { Check, CheckCircle2, ChevronDown, FileUp, Loader2, Lock } from "lucide-react";
import { api, refreshAll } from "./client";
import { useToast } from "./toast";
import { useSheet } from "./AddSheet";
import { txValue } from "./rows";
import { readStatement } from "./statementFile";
import { Modal, primaryBtn } from "@/components/screens/MoneyPlus";
import type { Account, Transaction } from "@/components/types";
import type { StatementRow } from "@/lib/statement";
import { formatINR } from "@/lib/money";

type Line = StatementRow & { i: number };
type App = Transaction & { signedPaise: number };
type Match = {
  from: string;
  to: string;
  counts: { bank: number; matched: number; amountDiffers: number; missing: number; extra: number };
  matched: { bank: Line; app: App }[];
  amountDiffers: { bank: Line; app: App }[];
  missing: Line[];
  extra: App[];
  appAtEndPaise: number;
  bankAtEndPaise: number | null;
};

const nice = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
const amt = (p: number) => `${p >= 0 ? "+" : "−"}${formatINR(Math.abs(p))}`;

/** Upload a bank statement, see what's missing / extra / different, and fix it from here. */
export function StatementImport({ a, onClose, closeAll }: { a: Account; onClose: () => void; closeAll?: () => void }) {
  const { toast } = useToast();
  const { open } = useSheet();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [locked, setLocked] = useState<{ wrong?: boolean } | null>(null);
  const [rows, setRows] = useState<StatementRow[] | null>(null);
  const [res, setRes] = useState<Match | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [pick, setPick] = useState<number[]>([]);
  const [showMatched, setShowMatched] = useState(false);

  async function match(list: StatementRow[]) {
    setRes(await api<Match>(`/api/accounts/${a.id}/statement`, { method: "POST", json: { rows: list } }));
    setPick([]);
  }

  async function read(f: File, pw?: string) {
    setErr("");
    setBusy("read");
    try {
      const r = await readStatement(f, pw);
      if ("needsPassword" in r) return setLocked({ wrong: r.wrong });
      setLocked(null);
      setPassword("");
      if (!r.rows.length) throw new Error("Couldn't find any transactions in this file. Try the Excel (.xls) or Delimited download from net banking");
      setRows(r.rows);
      await match(r.rows);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function addMissing() {
    if (!res) return;
    const lines = res.missing.filter((m) => pick.includes(m.i));
    setBusy("add");
    try {
      await api("/api/transactions", {
        method: "POST",
        json: {
          items: lines.map((m) => ({
            type: m.amountPaise > 0 ? "income" : "expense",
            amount: Math.abs(m.amountPaise) / 100,
            category: "Other",
            note: m.description || "From bank statement",
            date: m.date,
            accountId: a.id,
            method: a.kind === "card" ? "card" : "bank",
          })),
        },
      });
      refreshAll();
      toast({ message: `Added ${lines.length} ${lines.length === 1 ? "entry" : "entries"} from the statement · set their categories when you can` });
      await match(rows!);
    } catch (e) {
      toast({ message: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function applyBankAmount(p: { bank: Line; app: App }) {
    setBusy(p.app.id);
    try {
      const v = txValue(p.app);
      await api(`/api/transactions/${p.app.id}`, { method: "PATCH", json: { ...v, amount: Math.abs(p.bank.amountPaise) / 100 } });
      refreshAll();
      toast({ message: `Amount changed to ${formatINR(Math.abs(p.bank.amountPaise))}` });
      await match(rows!);
    } catch (e) {
      toast({ message: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function remove(t: App) {
    setBusy(t.id);
    try {
      await api(`/api/transactions/${t.id}`, { method: "DELETE" });
      refreshAll();
      toast({ message: `Deleted ${t.note || t.category}` });
      await match(rows!);
    } catch (e) {
      toast({ message: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function saveMatched() {
    if (!res?.bankAtEndPaise && res?.bankAtEndPaise !== 0) return;
    setBusy("save");
    try {
      await api(`/api/accounts/${a.id}/check`, { method: "POST", json: { bank: res.bankAtEndPaise / 100, date: res.to, save: true } });
      refreshAll();
      toast({ message: `${a.name} matches the statement up to ${nice(res.to)} ✓` });
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(null);
    }
  }

  const openEntry = (t: Transaction) => {
    onClose();
    closeAll?.();
    open({ mode: "expense", id: t.id, value: txValue(t) });
  };

  const balancesMatch = res && res.bankAtEndPaise != null && res.bankAtEndPaise === res.appAtEndPaise;
  const allGood = res && !res.counts.missing && !res.counts.extra && !res.counts.amountDiffers;

  return (
    <Modal title={`Statement · ${a.name}`} onClose={onClose}>
      {!res ? (
        <>
          <p className="-mt-2 mb-4 text-sm text-muted">
            Download a statement from {a.name.split(" ")[0]} net banking or the bank app (Excel, CSV/Delimited or PDF) and pick it here. It&apos;s read on this device. The file isn&apos;t uploaded; only the
            dates and amounts are compared with your entries.
          </p>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.txt,.xls,.xlsx,.pdf,text/csv,application/pdf,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) {
                setFile(f);
                read(f);
              }
            }}
          />
          {locked ? (
            <div className="mb-3 rounded-2xl border border-line p-3">
              <p className="mb-2 flex items-center gap-2 text-sm font-medium">
                <Lock className="h-4 w-4 text-muted" /> This PDF has a password
              </p>
              <p className="mb-2 text-xs text-muted">Banks usually use your customer ID or a mix of your name and date of birth. It&apos;s only used on this device to open the file.</p>
              <input
                type="password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && file && read(file, password)}
                aria-label="PDF password"
                className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-sm outline-none focus:border-indigo-400"
              />
              {locked.wrong && <p className="mt-1 text-xs text-rose-500">That password didn&apos;t open it.</p>}
              <button onClick={() => file && read(file, password)} disabled={!password || !!busy} className={clsx(primaryBtn, "mt-2 w-full")}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Open
              </button>
            </div>
          ) : (
            <button
              onClick={() => fileRef.current?.click()}
              disabled={!!busy}
              className="flex w-full flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-line py-8 text-sm text-muted hover:border-indigo-400 hover:text-fg"
            >
              {busy ? <Loader2 className="h-6 w-6 animate-spin" /> : <FileUp className="h-6 w-6" />}
              {busy ? "Reading the statement…" : "Choose statement file"}
            </button>
          )}
          {err && <p className="mt-3 text-sm text-rose-500">{err}</p>}
        </>
      ) : (
        <>
          <div className={clsx("mb-4 rounded-2xl p-4", allGood && (balancesMatch || res.bankAtEndPaise == null) ? "bg-emerald-500/10" : "bg-raised")}>
            <p className="text-sm text-muted">
              {nice(res.from)} – {nice(res.to)} · {res.counts.bank} transactions
            </p>
            <div className="mt-2 grid grid-cols-4 gap-2 text-center">
              {[
                { n: res.counts.matched, l: "match", c: "text-emerald-600 dark:text-emerald-400" },
                { n: res.counts.missing, l: "missing", c: res.counts.missing ? "text-amber-500" : "" },
                { n: res.counts.extra, l: "extra", c: res.counts.extra ? "text-amber-500" : "" },
                { n: res.counts.amountDiffers, l: "differ", c: res.counts.amountDiffers ? "text-amber-500" : "" },
              ].map((x) => (
                <div key={x.l}>
                  <p className={clsx("text-xl font-semibold tabular-nums", x.c)}>{x.n}</p>
                  <p className="text-[11px] text-muted">{x.l}</p>
                </div>
              ))}
            </div>
            {res.bankAtEndPaise != null && (
              <p className={clsx("mt-3 text-sm", balancesMatch ? "text-emerald-600 dark:text-emerald-400" : "")}>
                Balance on {nice(res.to)}: bank {formatINR(res.bankAtEndPaise)} · Remindo {formatINR(res.appAtEndPaise)}
                {balancesMatch ? " ✓" : ` · off by ${formatINR(Math.abs(res.appAtEndPaise - res.bankAtEndPaise))}`}
              </p>
            )}
          </div>

          {res.missing.length > 0 && (
            <section className="mb-4">
              <div className="mb-1.5 flex items-center px-1">
                <p className="flex-1 text-xs font-semibold uppercase tracking-wide text-muted">On the statement, not in Remindo</p>
                <button onClick={() => setPick(pick.length === res.missing.length ? [] : res.missing.map((m) => m.i))} className="text-xs text-indigo-500">
                  {pick.length === res.missing.length ? "Clear" : "Select all"}
                </button>
              </div>
              <div className="card divide-y divide-line overflow-hidden rounded-2xl">
                {res.missing.map((m) => {
                  const on = pick.includes(m.i);
                  return (
                    <button
                      key={m.i}
                      role="checkbox"
                      aria-checked={on}
                      onClick={() => setPick(on ? pick.filter((x) => x !== m.i) : [...pick, m.i])}
                      className={clsx("flex w-full items-center gap-3 px-3 py-2.5 text-left", on && "bg-indigo-500/10")}
                    >
                      <span className={clsx("grid h-5 w-5 shrink-0 place-items-center rounded-md border", on ? "border-indigo-500 bg-indigo-500 text-white" : "border-line")}>{on && <Check className="h-3.5 w-3.5" />}</span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{m.description || "(no description)"}</span>
                        <span className="block text-xs text-muted">{nice(m.date)}</span>
                      </span>
                      <span className={clsx("text-sm font-semibold tabular-nums", m.amountPaise > 0 && "text-emerald-600 dark:text-emerald-400")}>{amt(m.amountPaise)}</span>
                    </button>
                  );
                })}
              </div>
              {pick.length > 0 && (
                <button onClick={addMissing} disabled={!!busy} className={clsx(primaryBtn, "mt-2 w-full")}>
                  {busy === "add" ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Add {pick.length} to {a.name}
                </button>
              )}
            </section>
          )}

          {res.amountDiffers.length > 0 && (
            <section className="mb-4">
              <p className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wide text-muted">Amount is different</p>
              <div className="space-y-2">
                {res.amountDiffers.map((p) => (
                  <div key={p.app.id} className="card rounded-2xl p-3 text-sm">
                    <p className="font-medium">{p.app.note || p.app.category}</p>
                    <p className="text-xs text-muted">
                      {nice(p.app.date)} · Remindo {amt(p.app.signedPaise)} · bank {amt(p.bank.amountPaise)} ({p.bank.description})
                    </p>
                    <div className="mt-2 flex gap-1.5">
                      <button onClick={() => applyBankAmount(p)} disabled={!!busy} className="rounded-full bg-indigo-500 px-2.5 py-1 text-xs font-medium text-white">
                        {busy === p.app.id ? "…" : `Use ${formatINR(Math.abs(p.bank.amountPaise))}`}
                      </button>
                      <button onClick={() => openEntry(p.app)} className="rounded-full border border-line px-2.5 py-1 text-xs">
                        Open
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {res.extra.length > 0 && (
            <section className="mb-4">
              <p className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-muted">In Remindo, not on the statement</p>
              <p className="mb-1.5 px-1 text-xs text-muted">Added twice, put on the wrong account, or paid another way? Open to fix, or delete.</p>
              <div className="card divide-y divide-line overflow-hidden rounded-2xl">
                {res.extra.map((t) => (
                  <div key={t.id} className="flex items-center gap-3 px-3 py-2.5">
                    <button onClick={() => openEntry(t)} className="min-w-0 flex-1 text-left">
                      <span className="block truncate text-sm font-medium">{t.note || t.category}</span>
                      <span className="block text-xs text-muted">
                        {nice(t.date)} · {t.category}
                      </span>
                    </button>
                    <span className={clsx("text-sm font-semibold tabular-nums", t.signedPaise > 0 && "text-emerald-600 dark:text-emerald-400")}>{amt(t.signedPaise)}</span>
                    <button onClick={() => remove(t)} disabled={!!busy} className="rounded-full border border-rose-400/40 px-2 py-1 text-xs text-rose-500">
                      {busy === t.id ? "…" : "Delete"}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {res.matched.length > 0 && (
            <section className="mb-4">
              <button onClick={() => setShowMatched(!showMatched)} className="flex w-full items-center gap-2 px-1 text-xs font-semibold uppercase tracking-wide text-muted">
                <ChevronDown className={clsx("h-3.5 w-3.5 transition", !showMatched && "-rotate-90")} /> Matched · {res.matched.length}
              </button>
              {showMatched && (
                <div className="card mt-1.5 divide-y divide-line overflow-hidden rounded-2xl">
                  {res.matched.map((m) => (
                    <div key={m.app.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                      <span className="min-w-0 flex-1 truncate">{m.app.note || m.app.category}</span>
                      <span className="text-xs text-muted">{nice(m.app.date)}</span>
                      <span className="tabular-nums">{amt(m.app.signedPaise)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {err && <p className="mb-3 text-sm text-rose-500">{err}</p>}
          {balancesMatch ? (
            <button onClick={saveMatched} disabled={!!busy} className={clsx(primaryBtn, "w-full")}>
              {busy === "save" ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} Mark as matched up to {nice(res.to)}
            </button>
          ) : (
            <button onClick={() => { setRes(null); setRows(null); }} className="w-full py-2 text-center text-sm text-muted hover:text-fg">
              Pick a different file
            </button>
          )}
        </>
      )}
    </Modal>
  );
}
