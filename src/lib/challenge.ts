/**
 * Box challenge maths (client-safe, no I/O).
 * Boxes are worth first, first+step, first+2·step, … (₹20, ₹40 … ₹2,000 for the "₹1 lakh" one).
 * You tick whichever ones you can afford each week, in any order.
 */

export type ChallengeConfig = {
  count: number;
  firstPaise: number;
  stepPaise: number;
  /** yyyy-mm-dd: the challenge runs start … end. */
  start: string;
  end: string;
  /** Default account the money comes from (null = ask / not linked). */
  accountId: string | null;
  /** Weekly reminder: MO…SU and HH:mm. */
  weekday: "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
  time: string;
  /** How often you put money in (and get the reminder). Older challenges: weekly. */
  every?: "week" | "day";
};

export const boxValue = (c: Pick<ChallengeConfig, "firstPaise" | "stepPaise">, i: number) => c.firstPaise + i * c.stepPaise;
export const boxValues = (c: Pick<ChallengeConfig, "count" | "firstPaise" | "stepPaise">) => Array.from({ length: c.count }, (_, i) => boxValue(c, i));
export const challengeTotal = (c: Pick<ChallengeConfig, "count" | "firstPaise" | "stepPaise">) => c.count * c.firstPaise + (c.stepPaise * c.count * (c.count - 1)) / 2;

export const PRESETS = [
  { id: "lakh", label: "₹1 lakh · 100 boxes", hint: "₹20 to ₹2,000", count: 100, firstPaise: 2000, stepPaise: 2000 },
  { id: "52week", label: "52-week · ₹50 steps", hint: "₹50 to ₹2,600", count: 52, firstPaise: 5000, stepPaise: 5000 },
  { id: "small", label: "Starter · 100 boxes", hint: "₹10 to ₹1,000", count: 100, firstPaise: 1000, stepPaise: 1000 },
  { id: "365", label: "365 days · ₹1 steps", hint: "₹1 to ₹365", count: 365, firstPaise: 100, stepPaise: 100, every: "day" },
] as const satisfies readonly { id: string; label: string; hint: string; count: number; firstPaise: number; stepPaise: number; every?: "week" | "day" }[];

export const periodDays = (c: Pick<ChallengeConfig, "every">) => (c.every === "day" ? 1 : 7);
export const periodWord = (c: Pick<ChallengeConfig, "every">) => (c.every === "day" ? "day" : "week");

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : Math.abs(a));

/**
 * "I have ₹X this week": the fewest open boxes that add up to exactly X. If no mix is exact,
 * the closest one below X. Returns box indexes.
 */
export function pickBoxes(open: { i: number; paise: number }[], targetPaise: number): { boxes: number[]; paise: number; exact: boolean } {
  const items = open.filter((b) => b.paise > 0 && b.paise <= targetPaise);
  if (!items.length || targetPaise <= 0) return { boxes: [], paise: 0, exact: false };
  // Work in units of the common step to keep the table small (₹20 steps → ₹10,000 = 500 cells).
  const unit = items.reduce((g, b) => gcd(g, b.paise), items[0].paise);
  const T = Math.floor(targetPaise / unit);
  if (T > 200_000) return { boxes: [], paise: 0, exact: false };
  const INF = 1e9;
  // best[s] = fewest boxes summing to s; from[s] = [item index, previous sum].
  const best = new Array<number>(T + 1).fill(INF);
  const from: Int32Array = new Int32Array(T + 1).fill(-1);
  const prev: Int32Array = new Int32Array(T + 1).fill(-1);
  best[0] = 0;
  // Bigger boxes first: with equal counts, the mix that clears bigger boxes wins.
  const order = [...items].sort((a, b) => b.paise - a.paise);
  for (let k = 0; k < order.length; k++) {
    const v = order[k].paise / unit;
    for (let s = T; s >= v; s--) {
      if (best[s - v] + 1 < best[s]) {
        best[s] = best[s - v] + 1;
        from[s] = k;
        prev[s] = s - v;
      }
    }
  }
  let s = T;
  while (s > 0 && best[s] >= INF) s--;
  const boxes: number[] = [];
  for (let cur = s; cur > 0 && from[cur] >= 0; cur = prev[cur]) boxes.push(order[from[cur]].i);
  return { boxes: boxes.sort((a, b) => a - b), paise: s * unit, exact: s * unit === targetPaise };
}

const DAY = 86_400_000;
const at = (d: string) => Date.parse(`${d}T00:00:00Z`);

/**
 * Period 1 (week 1, or day 1 for a daily challenge) starts on the start date. How you're doing
 * against an even pace to the end date. Field names say "week" but mean the challenge's period.
 */
export function challengePace(c: ChallengeConfig, savedPaise: number, today: string) {
  const total = challengeTotal(c);
  const len = periodDays(c) * DAY;
  const weeks = Math.max(1, Math.ceil((at(c.end) - at(c.start) + DAY) / len));
  const week = Math.min(weeks, Math.max(1, Math.floor((at(today) - at(c.start)) / len) + 1));
  const started = today >= c.start;
  // Whole rupees: "₹1,805 behind", not "₹1,804.62".
  const expected = started ? Math.round((total * week) / weeks / 100) * 100 : 0;
  const left = Math.max(0, total - savedPaise);
  const weeksLeft = started ? weeks - week + 1 : weeks;
  return {
    totalPaise: total,
    savedPaise,
    leftPaise: left,
    weeks,
    week: started ? week : 0,
    weeksLeft,
    /** By the end of this week, at an even pace. */
    expectedPaise: expected,
    aheadPaise: savedPaise - expected,
    /** What to put in each week from now (this one included) to finish on time. */
    perWeekPaise: weeksLeft ? Math.ceil(left / weeksLeft / 100) * 100 : left,
    every: periodWord(c),
    done: left === 0,
    over: today > c.end,
  };
}

/** The last day of `n` weeks (or days) from `start`: 52 weeks from a Wed → the Tuesday 52 weeks on. */
export function endAfterWeeks(start: string, n: number, every: "week" | "day" = "week") {
  return new Date(at(start) + (n * (every === "day" ? 1 : 7) - 1) * DAY).toISOString().slice(0, 10);
}
