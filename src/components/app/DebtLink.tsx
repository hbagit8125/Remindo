"use client";

import { clsx } from "clsx";
import { Handshake } from "lucide-react";
import { useData } from "./client";
import { formatINR } from "@/lib/money";
import type { Due } from "../types";

/** What the entry does to a debt. "new" starts one, "existing" counts it against an open one. */
export type DebtValue = { mode: "off" | "new" | "existing"; person: string; amount: number | null; dueId: string | null };
export const blankDebt = (): DebtValue => ({ mode: "off", person: "", amount: null, dueId: null });

/** Body to send with the entry, or null (also null while the form isn't filled in yet). */
export function debtPayload(type: string, v: DebtValue) {
  if (type !== "expense" && type !== "income") return null;
  if (v.mode === "new" && v.person.trim()) return { action: "create" as const, person: v.person.trim(), amount: v.amount || null };
  if (v.mode === "existing" && v.dueId) return { action: "settle" as const, dueId: v.dueId };
  return null;
}

/** A problem to show before saving, or "". */
export function debtError(type: string, total: number, v: DebtValue) {
  if (v.mode === "off" || (type !== "expense" && type !== "income")) return "";
  if (v.mode === "new" && !v.person.trim()) return "Who is the debt with?";
  if (v.mode === "new" && v.amount && v.amount > total) return "The debt can't be more than the entry";
  if (v.mode === "existing" && !v.dueId) return "Pick the debt this pays";
  return "";
}

type DuesData = { open: Due[] };
type SplitsData = { known?: string[] };

export function DebtLink({ type, total, value, onChange }: { type: "expense" | "income"; total: number; value: DebtValue; onChange: (v: DebtValue) => void }) {
  const { data } = useData<DuesData>("/api/dues");
  const { data: people } = useData<SplitsData>("/api/splits");
  const set = (p: Partial<DebtValue>) => onChange({ ...value, ...p });
  const expense = type === "expense";
  // Expense pays back what I owe; income is someone paying me back.
  const open = (data?.open || []).filter((d) => d.direction === (expense ? "i_owe" : "they_owe"));
  const totalPaise = Math.round((total || 0) * 100);
  const known = [...new Set([...(people?.known || []), ...(data?.open || []).map((d) => d.person)])].filter((p) => p !== "me");
  const q = value.person.trim().toLowerCase();
  const suggestions = known.filter((k) => k.toLowerCase() !== q && (!q || k.toLowerCase().includes(q))).slice(0, 6);

  const modes: { id: DebtValue["mode"]; label: string }[] = [
    { id: "off", label: "None" },
    { id: "new", label: expense ? "They owe me" : "I borrowed" },
    { id: "existing", label: expense ? "Paying back" : "Paid me back" },
  ];

  return (
    <div className={clsx("rounded-2xl", value.mode === "off" ? "border border-line px-3 py-2" : "border border-amber-400/40 bg-amber-500/[0.06] p-3")}>
      <div className="flex items-center gap-2">
        <Handshake className="h-4 w-4 text-amber-500" />
        <span className="flex-1 text-sm font-semibold">Debt</span>
      </div>
      <div role="radiogroup" aria-label="Link to a debt" className="mt-2 grid grid-cols-3 gap-1 rounded-xl bg-raised p-1 text-xs font-medium">
        {modes.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={value.mode === m.id}
            onClick={() => set({ mode: m.id })}
            className={clsx("rounded-lg px-2 py-1.5 transition", value.mode === m.id ? "bg-surface text-fg shadow-sm" : "text-muted hover:text-fg")}
          >
            {m.label}
          </button>
        ))}
      </div>

      {value.mode === "new" && (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-muted">{expense ? "You paid — someone owes you for it. You'll get a reminder to collect." : "Someone lent you this — you'll get a reminder to pay it back."}</p>
          <input
            value={value.person}
            onChange={(e) => set({ person: e.target.value })}
            placeholder={expense ? "Who owes you?" : "Who lent it?"}
            aria-label="Person"
            className="w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-amber-400"
          />
          {suggestions.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {suggestions.map((p) => (
                <button key={p} type="button" onClick={() => set({ person: p })} className="rounded-full border border-line px-2.5 py-1 text-xs hover:bg-raised">
                  {p}
                </button>
              ))}
            </div>
          )}
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted">Amount owed</span>
            <span className="relative flex-1">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">₹</span>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                value={value.amount ?? ""}
                onChange={(e) => set({ amount: e.target.value ? Number(e.target.value) : null })}
                placeholder={total ? String(total) : "All of it"}
                aria-label="Amount owed"
                className="w-full rounded-xl border border-line bg-surface py-2 pl-7 pr-3 text-sm outline-none focus:border-amber-400"
              />
            </span>
          </label>
          <p className="text-xs text-muted">Leave empty for the full {totalPaise ? formatINR(totalPaise) : "amount"}; type less if only part is owed.</p>
        </div>
      )}

      {value.mode === "existing" && (
        <div className="mt-3 space-y-1.5">
          {!data ? (
            <p className="text-xs text-muted">Loading debts…</p>
          ) : open.length === 0 ? (
            <p className="text-xs text-muted">{expense ? "You don't owe anyone right now." : "No one owes you right now."}</p>
          ) : (
            open.map((d) => {
              const picked = value.dueId === d.id;
              const left = d.amountPaise - totalPaise;
              return (
                <button
                  key={d.id}
                  type="button"
                  role="radio"
                  aria-checked={picked}
                  onClick={() => set({ dueId: d.id })}
                  className={clsx("flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left text-sm transition", picked ? "border-amber-400 bg-amber-500/10" : "border-line hover:bg-raised")}
                >
                  <span className={clsx("grid h-4 w-4 shrink-0 place-items-center rounded-full border", picked ? "border-amber-500" : "border-line")}>
                    {picked && <span className="h-2 w-2 rounded-full bg-amber-500" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{d.person}</span>
                    {d.note && <span className="block truncate text-xs text-muted">{d.note}</span>}
                  </span>
                  <span className="text-right">
                    <span className="block font-semibold tabular-nums">{formatINR(d.amountPaise)}</span>
                    {picked && totalPaise > 0 && (
                      <span className={clsx("block text-xs", left <= 0 ? "text-emerald-500" : "text-muted")}>{left <= 0 ? "settles fully" : `${formatINR(left)} left after`}</span>
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
