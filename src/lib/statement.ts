/**
 * Bank statement → plain rows. Works on what a file reader gives back:
 * - a table (CSV / Excel / HDFC "delimited" export): rows of cells with a header row;
 * - the text lines of a PDF statement.
 * Pure functions (no I/O) so they run in the browser — the statement never leaves the phone,
 * only these rows are sent for matching.
 */

export type StatementRow = {
  date: string; // yyyy-mm-dd
  description: string;
  /** + money in, − money out (paise). */
  amountPaise: number;
  /** Balance after this row, if the statement has it. */
  balancePaise: number | null;
};

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

/** "05/12/26", "05-12-2026", "05 Dec 2026", "05-Dec-26", "2026-12-05" → "2026-12-05". */
export function parseDate(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/\-. ](\d{1,2})[/\-. ](\d{2,4})\b/);
  if (m) return iso(year(+m[3]), +m[2], +m[1]);
  m = s.match(/^(\d{1,2})[\s\-/]([A-Za-z]{3,4})[A-Za-z]*[\s\-/,]*(\d{2,4})\b/);
  if (m && MONTHS[m[2].toLowerCase()]) return iso(year(+m[3]), MONTHS[m[2].toLowerCase()], +m[1]);
  return null;
}
const year = (y: number) => (y < 100 ? 2000 + y : y);
function iso(y: number, mo: number, d: number) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** "1,23,456.78", "₹ 500", "500.00 Cr", "(250)" → paise (sign only from Dr/Cr/brackets/minus). */
export function parseAmount(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? Math.round(raw * 100) : null;
  let s = String(raw ?? "").trim();
  if (!s || s === "-") return null;
  let sign = 1;
  if (/\bdr\.?$/i.test(s) || /^\(.*\)$/.test(s) || /^-/.test(s)) sign = -1;
  s = s.replace(/\b(cr|dr)\.?$/i, "").replace(/[₹,\s()]|INR|Rs\.?/gi, "").replace(/^-/, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return sign * Math.round(parseFloat(s) * 100);
}

const H = {
  date: /^(txn\.?\s*|transaction\s*|tran\s*|posting\s*)?date$|^date$/i,
  valueDate: /value\s*(dt|date)/i,
  desc: /narration|description|particulars|remarks|details|transaction\s*details/i,
  debit: /withdrawal|debit|^dr\.?$|paid\s*out|money\s*out/i,
  credit: /deposit|credit|^cr\.?$|paid\s*in|money\s*in/i,
  amount: /^amount|txn\s*amount|transaction\s*amount/i,
  drcr: /^(dr\s*\/\s*cr|cr\s*\/\s*dr|type|txn\s*type)$/i,
  balance: /balance/i,
};

/** Rows of cells (with a header row somewhere near the top) → statement rows. */
export function parseTable(table: unknown[][]): StatementRow[] {
  const cells = table.map((r) => (r || []).map((c) => (c == null ? "" : String(c).trim())));
  const head = cells.findIndex((r) => r.some((c) => H.date.test(c) || /date/i.test(c)) && r.some((c) => H.debit.test(c) || H.credit.test(c) || H.amount.test(c)));
  if (head < 0) return [];
  const h = cells[head];
  const col = (re: RegExp, not?: RegExp) => h.findIndex((c) => re.test(c) && !(not && not.test(c)));
  const cDate = col(/date/i, H.valueDate) >= 0 ? col(/date/i, H.valueDate) : col(/date/i);
  const cDesc = col(H.desc);
  const cDebit = col(H.debit, H.balance);
  const cCredit = col(H.credit, H.balance);
  const cAmount = col(H.amount);
  const cDrCr = col(H.drcr);
  const cBal = col(H.balance);
  const out: StatementRow[] = [];
  for (const r of cells.slice(head + 1)) {
    const date = parseDate(r[cDate]);
    if (!date) continue; // separators, "Opening balance", totals
    let amount: number | null = null;
    const dr = cDebit >= 0 ? parseAmount(r[cDebit]) : null;
    const cr = cCredit >= 0 ? parseAmount(r[cCredit]) : null;
    if (dr) amount = -Math.abs(dr);
    else if (cr) amount = Math.abs(cr);
    else if (cAmount >= 0) {
      const a = parseAmount(r[cAmount]);
      if (a != null) {
        const t = (cDrCr >= 0 ? r[cDrCr] : "").toLowerCase();
        amount = t.startsWith("d") ? -Math.abs(a) : t.startsWith("c") ? Math.abs(a) : a;
      }
    }
    if (!amount) continue;
    out.push({ date, description: cleanDescription(cDesc >= 0 ? r[cDesc] : ""), amountPaise: amount, balancePaise: cBal >= 0 ? parseAmount(r[cBal]) : null });
  }
  return out;
}

const NUM = /^-?[\d,]+\.\d{2}(\s*(cr|dr))?$/i;

/**
 * Text lines of a PDF statement → rows. A row starts with a date and ends with
 * "amount balance"; whether it's money in or out comes from how the balance moved
 * (HDFC prints withdrawals and deposits in separate columns that text loses).
 * Lines without a date continue the previous row's narration.
 */
export function parsePdfLines(lines: string[]): StatementRow[] {
  const out: StatementRow[] = [];
  let prevBal: number | null = null;
  let opening: number | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const ob = line.match(/opening\s*balance[^\d-]*(-?[\d,]+\.\d{2})/i);
    if (ob && opening == null) {
      opening = parseAmount(ob[1]);
      prevBal = opening;
      continue;
    }
    const date = parseDate(line);
    const tokens = line.split(" ");
    const nums: number[] = [];
    while (tokens.length && NUM.test(tokens[tokens.length - 1])) nums.unshift(parseAmount(tokens.pop())!);
    if (!date || nums.length < 2) {
      // Wrapped narration of the row above.
      if (out.length && !date && !nums.length && !/^(page|statement|date|narration|closing|opening|\*)/i.test(line)) out[out.length - 1].description = cleanDescription(`${out[out.length - 1].description} ${line}`);
      continue;
    }
    const bal = nums[nums.length - 1];
    const amt = Math.abs(nums[nums.length - 2]);
    // Drop the leading date, and a value date / ref number sitting before the amounts.
    const text = tokens
      .slice(1)
      .filter((t, i, a) => !(i >= a.length - 2 && (parseDate(t) || /^\d{6,}$/.test(t))))
      .join(" ");
    let sign = 0;
    if (prevBal != null) sign = bal - prevBal === amt ? 1 : prevBal - bal === amt ? -1 : 0;
    if (!sign) sign = /\b(cr|credit|deposit|neft cr|imps.*cr|salary|refund|interest)\b/i.test(text) ? 1 : -1;
    out.push({ date, description: cleanDescription(text), amountPaise: sign * amt, balancePaise: bal });
    prevBal = bal;
  }
  return out;
}

/** "UPI-SWIGGY-swiggy@icici-ICIC0001-123456789-PAYMENT" → "SWIGGY" (keeps the useful part). */
export function cleanDescription(s: string) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  const upi = t.match(/^UPI[-/ ]+([^-/@]+?)[-/]+[\w.\-]*@/i);
  if (upi) return title(upi[1]);
  const neft = t.match(/^(NEFT|IMPS|RTGS)\s*(CR|DR)?[-/ ]+(?:[A-Z0-9]+[-/ ]+)?([A-Za-z][A-Za-z .&]{2,}?)[-/]/i);
  if (neft) return `${neft[1].toUpperCase()} · ${title(neft[3])}`;
  return t.slice(0, 120);
}
const title = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());

/** Rows → the date range and the bank's balance at the end of it (when the statement has balances). */
export function summarize(rows: StatementRow[]) {
  if (!rows.length) return null;
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  // The last row in the file order is the latest balance (statements list oldest → newest).
  const withBal = rows.filter((r) => r.balancePaise != null);
  const last = withBal.length ? (withBal[withBal.length - 1].date >= withBal[0].date ? withBal[withBal.length - 1] : withBal[0]) : null;
  return { from: sorted[0].date, to: sorted[sorted.length - 1].date, count: rows.length, closingPaise: last?.balancePaise ?? null };
}
