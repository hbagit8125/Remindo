"use client";

import { parsePdfLines, parseTable, type StatementRow } from "@/lib/statement";

/** Split one CSV/TSV/"delimited" line, honouring quotes. */
function splitLine(line: string, sep: string) {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else q = !q;
    } else if (c === sep && !q) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function parseText(text: string) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  // The separator that splits the header-ish lines into the most columns.
  const seps = [",", "\t", "~", "|", ";"];
  const sample = lines.slice(0, 40);
  const sep = seps.map((s) => ({ s, n: sample.reduce((a, l) => a + splitLine(l, s).length, 0) })).sort((a, b) => b.n - a.n)[0].s;
  return parseTable(lines.map((l) => splitLine(l, sep)));
}

async function parseSpreadsheet(buf: ArrayBuffer) {
  const XLSX = await import("xlsx");
  const wb = XLSX.read(buf, { type: "array", cellDates: false });
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: false, defval: "" });
    const parsed = parseTable(rows);
    if (parsed.length) return parsed;
  }
  return [];
}

async function parsePdf(buf: ArrayBuffer, password?: string) {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), password }).promise;
  const lines: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    // Group text pieces into lines by their vertical position, then read left → right.
    const rows = new Map<number, { x: number; s: string }[]>();
    for (const it of content.items as { str: string; transform: number[] }[]) {
      if (!it.str?.trim()) continue;
      const y = Math.round(it.transform[5] / 3) * 3;
      rows.set(y, [...(rows.get(y) || []), { x: it.transform[4], s: it.str }]);
    }
    for (const y of [...rows.keys()].sort((a, b) => b - a))
      lines.push(
        rows
          .get(y)!
          .sort((a, b) => a.x - b.x)
          .map((r) => r.s)
          .join(" "),
      );
  }
  return parsePdfLines(lines);
}

export type ReadResult = { rows: StatementRow[] } | { needsPassword: true; wrong?: boolean };

/** Read a statement file on the phone. PDFs locked with a password ask for it (it's only used here). */
export async function readStatement(file: File, password?: string): Promise<ReadResult> {
  const name = file.name.toLowerCase();
  const buf = await file.arrayBuffer();
  if (name.endsWith(".pdf") || file.type === "application/pdf") {
    try {
      return { rows: await parsePdf(buf, password) };
    } catch (e) {
      if ((e as { name?: string }).name === "PasswordException") return { needsPassword: true, wrong: !!password };
      throw new Error("Couldn't read this PDF. Try the Excel or CSV download instead");
    }
  }
  if (/\.(xlsx?|xlsm|ods)$/.test(name)) return { rows: await parseSpreadsheet(buf) };
  // CSV / TXT / "delimited": try as text, fall back to the spreadsheet reader.
  const text = new TextDecoder().decode(buf);
  const rows = parseText(text);
  return { rows: rows.length ? rows : await parseSpreadsheet(buf) };
}
