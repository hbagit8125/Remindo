"use client";

import { AlertTriangle } from "lucide-react";
import { formatINR } from "@/lib/money";
import { ApiError } from "./client";

export type Duplicate = { id: string; date: string; note: string | null; category: string; amountPaise: number; type: string; accountName: string | null; sameDay: boolean };

/** The look-alike entry from a 409 "looks like you already added this", if that's what the error is. */
export function duplicateOf(e: unknown): Duplicate | null {
  return e instanceof ApiError && e.status === 409 && e.data?.duplicate ? (e.data.duplicate as Duplicate) : null;
}

const when = (d: string) => {
  const today = new Date().toLocaleDateString("en-CA");
  const yest = new Date(Date.now() - 86400000).toLocaleDateString("en-CA");
  return d === today ? "today" : d === yest ? "yesterday" : `on ${new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })}`;
};

export function describeDuplicate(d: Duplicate) {
  return `${formatINR(d.amountPaise)} · ${d.note || d.category} ${when(d.date)}${d.accountName ? ` from ${d.accountName}` : ""}`;
}

/** "Looks like you already added this" with Add anyway / Don't add. */
export function DuplicateWarning({ dup, busy, onAdd, onCancel }: { dup: Duplicate; busy?: boolean; onAdd: () => void; onCancel: () => void }) {
  return (
    <div role="alert" className="mt-3 rounded-2xl border border-amber-400/50 bg-amber-500/10 p-3">
      <div className="flex gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
        <div className="min-w-0 text-sm">
          <p className="font-semibold">Already added?</p>
          <p className="text-muted">
            You {dup.sameDay ? "already have" : "recently added"} {describeDuplicate(dup)}.
          </p>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className="rounded-xl border border-line py-2 text-sm font-medium hover:bg-raised">
          Don&apos;t add
        </button>
        <button type="button" onClick={onAdd} disabled={busy} className="rounded-xl bg-amber-500 py-2 text-sm font-semibold text-white hover:bg-amber-600">
          Add anyway
        </button>
      </div>
    </div>
  );
}
