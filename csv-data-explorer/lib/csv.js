// CSV parsing, cleaning and type inference.
//
// Real-world CSVs are messy: currency symbols, thousands separators, blank cells,
// "N/A", mixed date formats, ragged rows, duplicate headers. This module turns raw
// text into clean, typed columns and records every fix it made, so the UI can tell
// the user exactly what changed.

const NULL_TOKENS = new Set(["", "na", "n/a", "null", "none", "nil", "-", "--", "—", "?", "#n/a", "nan", "undefined"]);
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
for (const [i, m] of ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].entries()) MONTHS[m] = i + 1;

export const isNullToken = (v) => NULL_TOKENS.has(String(v).trim().toLowerCase());

// ------------------------------------------------------------------ parsing
// Pick the delimiter that splits the first few lines most consistently.
function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 10);
  let best = ",", bestScore = -1;
  for (const d of [",", ";", "\t", "|"]) {
    const counts = lines.map((l) => splitLine(l, d).length);
    if (counts[0] < 2) continue;
    const consistent = counts.filter((c) => c === counts[0]).length;
    const score = consistent * 100 + counts[0];
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}
const splitLine = (line, d) => parseRows(line, d)[0] || [];

// RFC 4180-style parser: quoted fields, "" escapes, delimiters and newlines inside quotes.
function parseRows(text, delim) {
  const rows = []; let row = []; let field = ""; let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field.trim() === "") { field = ""; inQuotes = true; }
    else if (c === delim) { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Header -> safe snake_case SQL identifier, unique within the table.
function toSqlNames(headers) {
  const used = new Set();
  return headers.map((h, i) => {
    let n = String(h).trim().toLowerCase()
      .replace(/[%]/g, " pct ").replace(/[#]/g, " num ").replace(/[$€£₹¥]/g, " ")
      .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    if (!n) n = `column_${i + 1}`;
    if (/^\d/.test(n)) n = `c_${n}`;
    let u = n, k = 2;
    while (used.has(u)) u = `${n}_${k++}`;
    used.add(u);
    return u;
  });
}

// ------------------------------------------------------------------ value parsers
// "$1,234.50", "(300)", "12%", "₹ 4,500", "USD 20" -> number. Returns null if not numeric.
export function parseNumber(raw) {
  let s = String(raw).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1).trim(); }
  s = s.replace(/^(usd|eur|gbp|inr|rs\.?|aud|cad)\s*/i, "").replace(/\s*(usd|eur|gbp|inr|aud|cad)$/i, "");
  s = s.replace(/[$€£₹¥]/g, "").replace(/\s+/g, "");
  if (s.startsWith("-")) { neg = !neg; s = s.slice(1); } else if (s.startsWith("+")) s = s.slice(1);
  s = s.replace(/^[$€£₹¥]/, "");
  const pct = s.endsWith("%"); if (pct) s = s.slice(0, -1);
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  if (!/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
  // More than 15 digits can't be stored exactly as a number (long IDs, card or phone numbers): keep as text.
  if (s.replace(/^0+|\..*$|e.*$/gi, "").length > 15) return null;
  const n = Number(s);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}

// Returns {y, m, d} parts for a date-looking value, without deciding D/M vs M/D yet.
function dateParts(raw) {
  const s = String(raw).trim();
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ][\d:.]+Z?)?$/))) return { kind: "ymd", y: +m[1], a: +m[2], b: +m[3] };
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[ T][\d:]+(?:\s*[AP]M)?)?$/i))) return { kind: "xy", a: +m[1], b: +m[2], y: fixYear(+m[3]) };
  if ((m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s-]([A-Za-z]{3,9})\.?[\s-,]+(\d{2}|\d{4})$/))) return named(+m[1], m[2], m[3]);
  if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/))) return named(+m[2], m[1], m[3]);
  return null;
}
const fixYear = (y) => (y < 100 ? (y < 50 ? 2000 + y : 1900 + y) : y);
function named(d, mon, y) {
  const mm = MONTHS[mon.toLowerCase()];
  return mm ? { kind: "ymd", y: fixYear(+y), a: mm, b: d } : null;
}
function validDate(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1000 || y > 9999) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCMonth() === mo - 1 ? `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null;
}

// ------------------------------------------------------------------ main entry
export function parseCsv(text, { maxRows = 100_000, maxCols = 100 } = {}) {
  const notes = [];
  text = String(text).replace(/^﻿/, "");
  if (!text.trim()) throw new Error("The file is empty.");
  const delim = detectDelimiter(text);
  if (delim !== ",") notes.push(`Detected ${delim === "\t" ? "tab" : `"${delim}"`} as the column separator.`);

  let rows = parseRows(text, delim).filter((r) => r.some((c) => c.trim() !== ""));
  if (rows.length < 2) throw new Error("The file needs a header row and at least one data row.");
  const headersRaw = rows[0].map((h) => h.trim());
  if (headersRaw.length > maxCols) throw new Error(`Too many columns (${headersRaw.length}, limit ${maxCols}).`);
  rows = rows.slice(1);
  if (rows.length > maxRows) throw new Error(`Too many rows (${rows.length.toLocaleString()}, limit ${maxRows.toLocaleString()}).`);

  const width = headersRaw.length;
  let ragged = 0;
  rows = rows.map((r) => {
    if (r.length !== width) ragged++;
    return r.length >= width ? r.slice(0, width) : [...r, ...Array(width - r.length).fill("")];
  });
  if (ragged) notes.push(`${ragged} row(s) had the wrong number of fields; they were padded or trimmed to ${width} columns.`);

  const names = toSqlNames(headersRaw);
  const headers = headersRaw.map((h, i) => h || names[i]);
  if (headersRaw.some((h) => !h)) notes.push("Blank column headers were given generated names.");

  const columns = names.map((name, ci) => inferColumn(name, headers[ci], rows.map((r) => r[ci]), notes));
  const data = rows.map((r) => columns.map((col, ci) => col.convert(r[ci])));
  return { columns: columns.map(({ convert, ...c }) => c), rows: data, notes, delimiter: delim };
}

function inferColumn(name, header, values, notes) {
  const present = values.filter((v) => !isNullToken(v));
  const nulls = values.length - present.length;
  const label = `“${header}”`;
  const base = { name, header, nulls };

  // Leading-zero codes (zip codes, IDs like 00123) stay text so the zeros aren't lost.
  const leadingZero = present.some((v) => /^0\d+$/.test(v.trim()));

  // ---- numbers
  const nums = present.map(parseNumber);
  const numOk = nums.filter((n) => n !== null).length;
  if (present.length && !leadingZero && numOk / present.length >= 0.8) {
    const cleaned = present.filter((v) => parseNumber(v) !== null && /[$€£₹¥,%()]|usd|eur|gbp|inr|rs\.?|aud|cad/i.test(v)).length;
    const isInt = nums.every((n) => n === null || Number.isInteger(n));
    const bad = present.length - numOk;
    if (cleaned) notes.push(`${label}: removed currency symbols, % signs or thousands separators from ${cleaned} value(s).`);
    if (bad) notes.push(`${label}: ${bad} value(s) weren't numbers and were treated as empty.`);
    if (nulls) notes.push(`${label}: ${nulls} empty cell(s) stored as NULL (ignored by averages and totals).`);
    return { ...base, type: isInt ? "INTEGER" : "REAL", nulls: nulls + bad,
      convert: (v) => (isNullToken(v) ? null : parseNumber(v)) };
  }

  // ---- dates (allowing mixed formats in one column)
  const parts = present.map(dateParts);
  const dateOk = parts.filter(Boolean).length;
  if (present.length && dateOk / present.length >= 0.8) {
    const xy = parts.filter((p) => p && p.kind === "xy");
    const dayFirst = xy.some((p) => p.a > 12) ? true : xy.some((p) => p.b > 12) ? false : null;
    const order = dayFirst === null ? "MM/DD" : dayFirst ? "DD/MM" : "MM/DD";
    const toIso = (raw) => {
      const p = dateParts(raw); if (!p) return null;
      if (p.kind === "ymd") return validDate(p.y, p.a, p.b);
      return order === "DD/MM" ? validDate(p.y, p.b, p.a) : validDate(p.y, p.a, p.b);
    };
    const formats = new Set(present.map((v) => v.trim().replace(/\d+/g, "9").replace(/[A-Za-z]+/g, "Mon")));
    const isoCount = present.filter((v) => toIso(v) === v.trim()).length;
    const bad = present.filter((v) => !toIso(v)).length;
    if (isoCount < present.length) notes.push(`${label}: converted ${present.length - isoCount} date(s) to YYYY-MM-DD${formats.size > 1 ? ` (found ${formats.size} different date formats)` : ""}.`);
    if (xy.length && dayFirst === null) notes.push(`${label}: dates like 03/04/2024 are ambiguous; read as MM/DD/YYYY.`);
    else if (xy.length) notes.push(`${label}: slash dates read as ${order}/YYYY (based on values such as day > 12).`);
    if (bad) notes.push(`${label}: ${bad} value(s) couldn't be read as dates and were treated as empty.`);
    return { ...base, type: "DATE", nulls: nulls + bad, convert: (v) => (isNullToken(v) ? null : toIso(v)) };
  }

  // ---- text
  const trimmedCount = present.filter((v) => v !== v.trim()).length;
  if (trimmedCount) notes.push(`${label}: trimmed stray spaces from ${trimmedCount} value(s).`);
  // Flag (don't silently merge) values that differ only in capitalisation, e.g. "Pending" vs "pending".
  const byLower = new Map();
  for (const v of new Set(present.map((x) => x.trim()))) {
    const k = v.toLowerCase();
    byLower.set(k, [...(byLower.get(k) || []), v]);
  }
  const caseClash = [...byLower.values()].filter((vs) => vs.length > 1);
  if (caseClash.length) notes.push(`${label}: ${caseClash.slice(0, 3).map((vs) => vs.map((v) => `"${v}"`).join(" / ")).join(", ")} differ only in capitalisation; questions match them case-insensitively.`);
  return { ...base, type: "TEXT", convert: (v) => (isNullToken(v) ? null : String(v).trim()) };
}
