"use client";

import { useEffect, useMemo, useState } from "react";
import { clsx } from "clsx";
import {
  Check,
  ChevronRight,
  Loader2,
  Settings2,
  Sparkles,
  Target,
  Trash2,
} from "lucide-react";
import { api, refreshAll, useData } from "./client";
import { useToast } from "./toast";
import { field, label } from "./ReminderEditor";
import { Modal, ghostBtn, primaryBtn } from "@/components/screens/MoneyPlus";
import { ACCOUNT_META, type Account } from "@/components/types";
import { formatINR } from "@/lib/money";
import {
  boxValue,
  challengePace,
  challengeTotal,
  endAfterWeeks,
  pickBoxes,
  PRESETS,
  type ChallengeConfig,
} from "@/lib/challenge";

/**
 * Box challenge: 100 boxes (₹20 … ₹2,000) ticked in any order as you can afford them.
 * Each week: type what you can put in → it picks open boxes that add up to it → save, and the
 * money moves from your account into the challenge pot.
 */

type Pace = ReturnType<typeof challengePace>;
type Entry = {
  id: string;
  type: string;
  amountPaise: number;
  date: string;
  note: string | null;
  boxes: number[] | null;
};
type Detail = {
  id: string;
  name: string;
  challenge: ChallengeConfig;
  entries: Entry[];
  challengeStatus: { ticked: number[]; pace: Pace };
};
type Summary = {
  id: string;
  name: string;
  challenge: ChallengeConfig;
  ticked: number[];
  pace: Pace;
};

const EVENT = "remindo:box-challenge";
/** Open a challenge's boxes (or the "start a challenge" form with "new"). */
export function openChallenge(id: string | "new") {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: id }));
}

export function ChallengeHost() {
  const [id, setId] = useState<string | null>(null);
  useEffect(() => {
    const on = (e: Event) => setId((e as CustomEvent).detail as string);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  if (!id) return null;
  return id === "new" ? (
    <ChallengeForm
      onClose={() => setId(null)}
      onCreated={(nid) => setId(nid)}
    />
  ) : (
    <ChallengeSheet key={id} id={id} onClose={() => setId(null)} />
  );
}

const nice = (d: string) =>
  new Date(`${d}T00:00:00`).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year:
      d.slice(0, 4) === new Date().getFullYear().toString()
        ? undefined
        : "numeric",
  });
const rupees = (p: number) => (p / 100).toLocaleString("en-IN");
const ACCOUNT_KEY = "remindo:challengeAccount";

// ------------------------------------------------------------- progress (shared by sheet + Home card)

function PaceLine({ pace }: { pace: Pace }) {
  if (pace.done)
    return (
      <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">
        All boxes ticked 🎉
      </p>
    );
  const unit = pace.every === "day" ? "day" : "week";
  if (!pace.week)
    return (
      <p className="text-sm text-muted">
        Starts soon · about {formatINR(pace.perWeekPaise)} a {unit}
      </p>
    );
  const ahead = pace.aheadPaise >= 0;
  return (
    <p className="text-sm">
      <span className="text-muted">
        {unit === "day" ? "Day" : "Week"} {pace.week} of {pace.weeks} ·{" "}
      </span>
      <span
        className={clsx(
          "font-medium",
          ahead
            ? "text-emerald-600 dark:text-emerald-400"
            : "text-amber-600 dark:text-amber-400",
        )}
      >
        {ahead
          ? `${formatINR(pace.aheadPaise)} ahead`
          : `${formatINR(-pace.aheadPaise)} behind`}
      </span>
      <span className="text-muted">
        {" "}
        · aim {formatINR(pace.perWeekPaise)}/{unit}
      </span>
    </p>
  );
}

function Bar({ pace }: { pace: Pace }) {
  const done = Math.min(100, (pace.savedPaise / pace.totalPaise) * 100);
  const expected = Math.min(100, (pace.expectedPaise / pace.totalPaise) * 100);
  return (
    <div
      className="relative mt-2 h-2.5 overflow-hidden rounded-full bg-raised"
      aria-label={`${Math.round(done)}% saved`}
    >
      <div
        className="h-full rounded-full bg-gradient-to-r from-amber-400 to-amber-500"
        style={{ width: `${done}%` }}
      />
      {pace.week > 0 && !pace.done && (
        <div
          className="absolute inset-y-0 w-0.5 bg-fg/60"
          style={{ left: `${expected}%` }}
          title="Where an even pace would be"
        />
      )}
    </div>
  );
}

/** Home: one compact card per running challenge. */
export function ChallengeCards() {
  const { data } = useData<{ challenges: Summary[] }>("/api/savings/challenge");
  const list = (data?.challenges || []).filter(
    (c) => !c.pace.over || !c.pace.done,
  );
  if (!list.length) return null;
  return (
    <div className="mb-5 space-y-2">
      {list.map((c) => (
        <button
          key={c.id}
          onClick={() => openChallenge(c.id)}
          className="card block w-full rounded-2xl bg-gradient-to-br from-amber-500/15 via-amber-500/5 to-transparent p-4 text-left hover:bg-raised"
        >
          <div className="flex items-center gap-2">
            <Target className="h-4 w-4 text-amber-500" />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">
              {c.name}
            </span>
            <span className="text-xs tabular-nums text-muted">
              {c.ticked.length}/{c.challenge.count} boxes
            </span>
            <ChevronRight className="h-4 w-4 text-subtle" />
          </div>
          <p className="mt-2 text-lg font-semibold tabular-nums">
            {formatINR(c.pace.savedPaise)}{" "}
            <span className="text-sm font-normal text-muted">
              of {formatINR(c.pace.totalPaise)}
            </span>
          </p>
          <Bar pace={c.pace} />
          <div className="mt-2">
            <PaceLine pace={c.pace} />
          </div>
        </button>
      ))}
    </div>
  );
}

// ------------------------------------------------------------- the boxes

function ChallengeSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const { toast } = useToast();
  const { data, reload } = useData<{ saving: Detail }>(`/api/savings/${id}`);
  const accounts = (
    useData<{ accounts: Account[] }>("/api/accounts").data?.accounts || []
  ).filter((a) => a.kind !== "card");
  const s = data?.saving;
  const c = s?.challenge;
  const ticked = useMemo(() => new Set(s?.challengeStatus.ticked || []), [s]);
  const [picked, setPicked] = useState<number[]>([]);
  const [have, setHave] = useState("");
  const [note, setNote] = useState("");
  const [account, setAccount] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  if (!s || !c) {
    return (
      <Modal title="Box challenge" onClose={onClose}>
        <div className="grid place-items-center py-10">
          <Loader2 className="h-6 w-6 animate-spin text-muted" />
        </div>
      </Modal>
    );
  }
  if (editing)
    return <ChallengeForm existing={s} onClose={() => setEditing(false)} />;

  const pace = s.challengeStatus.pace;
  const open = Array.from({ length: c.count }, (_, i) => i).filter(
    (i) => !ticked.has(i),
  );
  const pickedPaise = picked.reduce((t, i) => t + boxValue(c, i), 0);
  // Account: what you used last time, else the challenge's own, else none.
  let remembered: string | null = null;
  try {
    remembered = localStorage.getItem(`${ACCOUNT_KEY}:${id}`);
  } catch {
    // Private mode.
  }
  const from =
    account !== undefined
      ? account
      : remembered === "none"
        ? null
        : accounts.some((a) => a.id === remembered)
          ? remembered
          : c.accountId;
  const fromAcc = accounts.find((a) => a.id === from);

  function suggest(value: string) {
    setHave(value);
    const paise = Math.round(Number(value) * 100);
    if (!value || !paise) {
      setNote("");
      return setPicked([]);
    }
    const res = pickBoxes(
      open.map((i) => ({ i, paise: boxValue(c!, i) })),
      paise,
    );
    setPicked(res.boxes);
    setNote(
      !res.boxes.length
        ? `No open box fits ₹${rupees(paise)}; the smallest open one is ₹${rupees(boxValue(c!, open[0] ?? 0))}.`
        : res.exact
          ? `${res.boxes.length === 1 ? "This box makes" : `These ${res.boxes.length} boxes make`} exactly ₹${rupees(res.paise)}.`
          : `Closest under ₹${rupees(paise)} is ₹${rupees(res.paise)} (₹${rupees(paise - res.paise)} left over).`,
    );
  }

  const toggle = (i: number) => {
    if (ticked.has(i)) return;
    setNote("");
    setPicked((p) =>
      p.includes(i)
        ? p.filter((x) => x !== i)
        : [...p, i].sort((a, b) => a - b),
    );
  };

  async function save() {
    setBusy("save");
    try {
      await api(`/api/savings/${id}/challenge`, {
        method: "POST",
        json: { boxes: picked, accountId: from ?? null },
      });
      try {
        localStorage.setItem(`${ACCOUNT_KEY}:${id}`, from ?? "none");
      } catch {
        // Private mode: just won't remember.
      }
      toast({
        message: `Saved ${formatINR(pickedPaise)} · ${picked.length} ${picked.length === 1 ? "box" : "boxes"} ticked${fromAcc ? ` · from ${fromAcc.name}` : ""}`,
      });
      setPicked([]);
      setHave("");
      setNote("");
      refreshAll();
      reload();
    } catch (e) {
      toast({ message: (e as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function removeEntry(e: Entry) {
    setBusy(e.id);
    try {
      await api(`/api/saving-entries/${e.id}`, { method: "DELETE" });
      toast({
        message: `Unticked ${e.boxes?.length || 0} boxes · ${formatINR(e.amountPaise)}`,
      });
      refreshAll();
      reload();
    } catch (err) {
      toast({ message: (err as Error).message, tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  const deposits = s.entries.filter(
    (e) => e.type === "deposit" && e.boxes?.length,
  );

  return (
    <Modal title={s.name} onClose={onClose}>
      <div className="-mt-2 mb-4 rounded-2xl bg-gradient-to-br from-amber-500/15 via-amber-500/5 to-transparent p-4">
        <div className="flex items-baseline justify-between gap-2">
          <p className="text-2xl font-semibold tabular-nums">
            {formatINR(pace.savedPaise)}
          </p>
          <p className="text-sm tabular-nums text-muted">
            of {formatINR(pace.totalPaise)}
          </p>
        </div>
        <Bar pace={pace} />
        <div className="mt-2 flex items-center justify-between gap-2">
          <PaceLine pace={pace} />
          <button
            onClick={() => setEditing(true)}
            aria-label="Challenge settings"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-raised"
          >
            <Settings2 className="h-4 w-4" />
          </button>
        </div>
        <p className="mt-1 text-xs text-muted">
          {ticked.size}/{c.count} boxes · {formatINR(pace.leftPaise)} left ·
          ends {nice(c.end)}
        </p>
      </div>

      {!pace.done && (
        <div className="mb-3">
          <label className={label} htmlFor="have">
            How much can you put in {c.every === "day" ? "today" : "this week"}?
          </label>
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">
              ₹
            </span>
            <input
              id="have"
              inputMode="decimal"
              value={have}
              onChange={(e) => suggest(e.target.value.replace(/[^\d.]/g, ""))}
              placeholder={String(pace.perWeekPaise / 100)}
              className={clsx(field, "pl-7 text-lg font-semibold tabular-nums")}
            />
          </div>
          <p
            className={clsx(
              "mt-1.5 flex items-start gap-1.5 text-xs",
              note ? "text-fg" : "text-muted",
            )}
          >
            <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
            {note ||
              "Type an amount and the boxes that add up to it light up, or tap boxes yourself."}
          </p>
        </div>
      )}

      <div
        className="mb-4 grid grid-cols-10 gap-[3px]"
        role="group"
        aria-label="Boxes"
      >
        {Array.from({ length: c.count }, (_, i) => {
          const done = ticked.has(i);
          const on = picked.includes(i);
          const v = boxValue(c, i) / 100;
          return (
            <button
              key={i}
              type="button"
              onClick={() => toggle(i)}
              disabled={done}
              aria-pressed={on}
              aria-label={`₹${v}${done ? ", ticked" : on ? ", picked" : ""}`}
              className={clsx(
                "relative grid aspect-square place-items-center rounded-md px-0 text-[clamp(9px,2.7vw,12px)] font-semibold tabular-nums leading-none tracking-tight transition focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-400",
                done
                  ? "bg-emerald-500/15 text-emerald-700/60 dark:text-emerald-300/50"
                  : on
                    ? "bg-indigo-500 text-white shadow-[0_2px_8px_-2px] shadow-indigo-500/60"
                    : "bg-amber-400/90 text-amber-950 hover:bg-amber-300",
              )}
            >
              {done ? (
                <Check className="h-3.5 w-3.5" />
              ) : v >= 10000 ? (
                `${v / 1000}k`
              ) : (
                v
              )}
            </button>
          );
        })}
      </div>

      {picked.length > 0 && (
        <div className="sticky bottom-0 -mx-5 mb-4 border-t border-line bg-[var(--bg)] px-5 pb-1 pt-3">
          <p className="mb-2 text-xs font-medium text-muted">From</p>
          <div className="no-scrollbar -mx-5 mb-3 flex gap-2 overflow-x-auto px-5">
            {accounts.map((a) => (
              <button
                key={a.id}
                onClick={() => setAccount(a.id)}
                className={clsx(
                  "flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm",
                  from === a.id
                    ? "border-indigo-400 bg-indigo-500/10 font-medium"
                    : "border-line",
                )}
              >
                <span>{ACCOUNT_META[a.kind].emoji}</span>
                {a.name}
              </button>
            ))}
            <button
              onClick={() => setAccount(null)}
              className={clsx(
                "shrink-0 rounded-full border px-3 py-1.5 text-sm",
                from == null
                  ? "border-indigo-400 bg-indigo-500/10 font-medium"
                  : "border-line",
              )}
            >
              No account
            </button>
          </div>
          <button
            data-submit
            onClick={save}
            disabled={!!busy}
            className={clsx(primaryBtn, "w-full")}
          >
            {busy === "save" ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Check className="h-4 w-4" />
            )}
            Save {formatINR(pickedPaise)} · tick {picked.length}{" "}
            {picked.length === 1 ? "box" : "boxes"}
          </button>
        </div>
      )}

      {deposits.length > 0 && (
        <section>
          <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
            Saved so far
          </p>
          <div className="card divide-y divide-line overflow-hidden rounded-2xl">
            {deposits.map((e) => (
              <div key={e.id} className="flex items-center gap-3 px-3 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium tabular-nums">
                    {formatINR(e.amountPaise)}
                  </span>
                  <span className="block truncate text-xs text-muted">
                    {nice(e.date)} · {e.boxes!.length}{" "}
                    {e.boxes!.length === 1 ? "box" : "boxes"}:{" "}
                    {e
                      .boxes!.map((b) => `₹${rupees(boxValue(c, b))}`)
                      .join(", ")}
                  </span>
                </span>
                <button
                  onClick={() => removeEntry(e)}
                  disabled={!!busy}
                  aria-label="Untick these boxes"
                  className="grid h-9 w-9 place-items-center rounded-lg text-muted hover:bg-raised hover:text-rose-500"
                >
                  {busy === e.id ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Trash2 className="h-4 w-4" />
                  )}
                </button>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted">
            Removing a line unticks its boxes and takes back the transfer from
            your account.
          </p>
        </section>
      )}
    </Modal>
  );
}

// ------------------------------------------------------------- start / edit

const DAYS = [
  ["SU", "Sun"],
  ["MO", "Mon"],
  ["TU", "Tue"],
  ["WE", "Wed"],
  ["TH", "Thu"],
  ["FR", "Fri"],
  ["SA", "Sat"],
] as const;

function ChallengeForm({
  existing,
  onClose,
  onCreated,
}: {
  existing?: Detail;
  onClose: () => void;
  onCreated?: (id: string) => void;
}) {
  const { toast } = useToast();
  const accounts = (
    useData<{ accounts: Account[] }>("/api/accounts").data?.accounts || []
  ).filter((a) => a.kind !== "card");
  const today = new Date().toLocaleDateString("en-CA");
  const c = existing?.challenge;
  const locked = !!existing?.challengeStatus.ticked.length;
  const [name, setName] = useState(existing?.name || "₹1 lakh box challenge");
  const [count, setCount] = useState(String(c?.count ?? 100));
  const [first, setFirst] = useState(String((c?.firstPaise ?? 2000) / 100));
  const [step, setStep] = useState(String((c?.stepPaise ?? 2000) / 100));
  const [start, setStart] = useState(c?.start || today);
  const [every, setEvery] = useState<"week" | "day">(c?.every || "week");
  const [weeks, setWeeks] = useState(
    String(
      c
        ? Math.round(
            ((Date.parse(c.end) - Date.parse(c.start)) / 864e5 + 1) /
              (c.every === "day" ? 1 : 7),
          )
        : 52,
    ),
  );
  const [accountId, setAccountId] = useState<string | null>(
    c ? c.accountId : null,
  );
  const [weekday, setWeekday] = useState<ChallengeConfig["weekday"]>(
    c?.weekday || "SU",
  );
  const [time, setTime] = useState(c?.time || "19:00");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const cfg = {
    count: Number(count) || 0,
    firstPaise: Math.round(Number(first) * 100) || 0,
    stepPaise: Math.round(Number(step) * 100) || 0,
  };
  const total = challengeTotal(cfg);
  const end = endAfterWeeks(start, Math.max(1, Number(weeks) || 52), every);
  const preset = PRESETS.find(
    (p) =>
      p.count === cfg.count &&
      p.firstPaise === cfg.firstPaise &&
      p.stepPaise === cfg.stepPaise,
  )?.id;
  const defaultAccount =
    accountId ??
    (existing
      ? null
      : ((accounts.find((a) => a.kind === "bank") || accounts[0])?.id ?? null));

  async function submit() {
    if (cfg.count < 2 || cfg.firstPaise <= 0)
      return setErr("Set at least 2 boxes and a first box amount");
    setBusy(true);
    setErr("");
    const body = {
      name: name.trim() || "Box challenge",
      count: cfg.count,
      first: cfg.firstPaise / 100,
      step: cfg.stepPaise / 100,
      start,
      end,
      accountId: defaultAccount,
      weekday,
      time,
      every,
    };
    try {
      if (existing) {
        await api(`/api/savings/${existing.id}/challenge`, {
          method: "PATCH",
          json: body,
        });
        toast({ message: "Challenge updated" });
        refreshAll();
        onClose();
      } else {
        const res = await api<{ saving: { id: string } }>(
          "/api/savings/challenge",
          { method: "POST", json: body },
        );
        toast({
          message: `${body.name} started · reminder ${every === "day" ? "every day" : `every ${DAYS.find((d) => d[0] === weekday)![1]}`} at ${time}`,
        });
        refreshAll();
        onCreated?.(res.saving.id);
      }
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title={existing ? "Challenge settings" : "Start a box challenge"}
      onClose={onClose}
    >
      {!existing && (
        <p className="-mt-2 mb-4 text-sm text-muted">
          Tick boxes in any order as you can afford them. You get a reminder
          with how much to aim for.
        </p>
      )}

      {!locked && (
        <div className="mb-4 grid grid-cols-2 gap-2">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => {
                setCount(String(p.count));
                setFirst(String(p.firstPaise / 100));
                setStep(String(p.stepPaise / 100));
                const daily = "every" in p && p.every === "day";
                setEvery(daily ? "day" : "week");
                setWeeks(daily ? "365" : "52");
                if (!existing)
                  setName(
                    p.id === "lakh"
                      ? "₹1 lakh box challenge"
                      : p.id === "52week"
                        ? "52-week challenge"
                        : p.id === "365"
                          ? "365-day challenge"
                          : "Starter box challenge",
                  );
              }}
              className={clsx(
                "rounded-xl border p-2.5 text-left text-xs",
                preset === p.id
                  ? "border-amber-400 bg-amber-500/10"
                  : "border-line hover:bg-raised",
              )}
            >
              <span className="block font-semibold">{p.label}</span>
              <span className="text-muted">{p.hint}</span>
            </button>
          ))}
        </div>
      )}

      <label className="mb-3 block">
        <span className={label}>Name</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          className={field}
        />
      </label>

      <div className="mb-1 grid grid-cols-3 gap-2">
        <label>
          <span className={label}>Boxes</span>
          <input
            inputMode="numeric"
            disabled={locked}
            value={count}
            onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))}
            className={field}
          />
        </label>
        <label>
          <span className={label}>First box ₹</span>
          <input
            inputMode="decimal"
            disabled={locked}
            value={first}
            onChange={(e) => setFirst(e.target.value.replace(/[^\d.]/g, ""))}
            className={field}
          />
        </label>
        <label>
          <span className={label}>Goes up by ₹</span>
          <input
            inputMode="decimal"
            disabled={locked}
            value={step}
            onChange={(e) => setStep(e.target.value.replace(/[^\d.]/g, ""))}
            className={field}
          />
        </label>
      </div>
      <p className="mb-4 text-xs text-muted">
        {cfg.count > 0 && cfg.firstPaise > 0 ? (
          <>
            ₹{rupees(cfg.firstPaise)} to ₹{rupees(boxValue(cfg, cfg.count - 1))}{" "}
            · total{" "}
            <span className="font-semibold text-fg">{formatINR(total)}</span>
            {locked && " · box amounts are fixed once you've ticked some"}
          </>
        ) : (
          "Set the boxes above"
        )}
      </p>

      <div className="mb-1 grid grid-cols-2 gap-2">
        <label>
          <span className={label}>Starts</span>
          <input
            type="date"
            value={start}
            onChange={(e) => setStart(e.target.value)}
            className={field}
          />
        </label>
        <label>
          <span className={label}>{every === "day" ? "Days" : "Weeks"}</span>
          <input
            inputMode="numeric"
            value={weeks}
            onChange={(e) => setWeeks(e.target.value.replace(/\D/g, ""))}
            className={field}
          />
        </label>
      </div>
      <p className="mb-4 text-xs text-muted">
        Ends {nice(end)} · about{" "}
        {formatINR(
          Math.ceil(total / Math.max(1, Number(weeks) || 52) / 100) * 100,
        )}{" "}
        a {every}
      </p>

      <span className={label}>Money comes from</span>
      <div className="no-scrollbar mb-4 flex gap-2 overflow-x-auto">
        {accounts.map((a) => (
          <button
            key={a.id}
            type="button"
            onClick={() => setAccountId(a.id)}
            className={clsx(
              "flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm",
              defaultAccount === a.id
                ? "border-indigo-400 bg-indigo-500/10 font-medium"
                : "border-line",
            )}
          >
            <span>{ACCOUNT_META[a.kind].emoji}</span>
            {a.name}
          </button>
        ))}
      </div>

      <span className={label}>Put money in</span>
      <div
        role="radiogroup"
        aria-label="How often"
        className="mb-2 grid grid-cols-2 gap-1 rounded-xl bg-raised p-1 text-sm font-medium"
      >
        {(["week", "day"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="radio"
            aria-checked={every === k}
            onClick={() => {
              if (k === every) return;
              // Keep the same end date roughly: 52 weeks ↔ 364 days.
              setWeeks(
                String(
                  k === "day"
                    ? (Number(weeks) || 52) * 7
                    : Math.max(1, Math.round((Number(weeks) || 365) / 7)),
                ),
              );
              setEvery(k);
            }}
            className={clsx(
              "rounded-lg py-1.5",
              every === k ? "bg-surface shadow-sm" : "text-muted",
            )}
          >
            Every {k}
          </button>
        ))}
      </div>
      {every === "week" && (
        <div className="mb-2 grid grid-cols-7 gap-1">
          {DAYS.map(([k, l]) => (
            <button
              key={k}
              type="button"
              onClick={() => setWeekday(k)}
              className={clsx(
                "rounded-lg border py-2 text-xs font-medium",
                weekday === k
                  ? "border-indigo-400 bg-indigo-500/10"
                  : "border-line",
              )}
            >
              {l}
            </button>
          ))}
        </div>
      )}
      <input
        type="time"
        value={time}
        onChange={(e) => setTime(e.target.value)}
        aria-label="Reminder time"
        className={clsx(field, "mb-4")}
      />

      {err && <p className="mb-3 text-sm text-rose-500">{err}</p>}
      <button
        data-submit
        onClick={submit}
        disabled={busy}
        className={clsx(primaryBtn, "w-full")}
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : (
          <Target className="h-4 w-4" />
        )}
        {existing ? "Save" : `Start · ${formatINR(total)}`}
      </button>
      {existing && (
        <button onClick={onClose} className={clsx(ghostBtn, "mt-2 w-full")}>
          Back to boxes
        </button>
      )}
    </Modal>
  );
}
