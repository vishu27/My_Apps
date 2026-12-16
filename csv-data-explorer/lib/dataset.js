// Loads a cleaned CSV into a SQLite file, then reopens it READ-ONLY for querying.
// Also builds the column profile that is injected into the prompt, and guards
// every model-written query before it runs.

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const TMP = path.join(os.tmpdir(), "csv-data-explorer");
fs.mkdirSync(TMP, { recursive: true });

export const TABLE = "data";
const MAX_DATASETS = 5;
const datasets = new Map(); // id -> { db, file, name, columns, rowCount, profile, preview, notes }

export function createDataset(name, parsed) {
  const id = crypto.randomUUID();
  const file = path.join(TMP, `${id}.db`);

  // 1) write phase (a private connection that is closed straight after loading)
  const w = new DatabaseSync(file);
  try {
    const sqlType = (t) => (t === "DATE" ? "TEXT" : t);
    w.exec(`CREATE TABLE ${TABLE} (${parsed.columns.map((c) => `"${c.name}" ${sqlType(c.type)}`).join(", ")})`);
    const ins = w.prepare(`INSERT INTO ${TABLE} VALUES (${parsed.columns.map(() => "?").join(", ")})`);
    w.exec("BEGIN");
    for (const r of parsed.rows) ins.run(...r);
    w.exec("COMMIT");
  } finally { w.close(); }

  // 2) query phase: read-only connection. Even a query that slipped past the guard can't write.
  const db = new DatabaseSync(file, { readOnly: true });
  const ds = { id, db, file, name, columns: parsed.columns, rowCount: parsed.rows.length, notes: parsed.notes };
  ds.profile = profileColumns(ds);
  ds.preview = db.prepare(`SELECT * FROM ${TABLE} LIMIT 5`).all().map((r) => ({ ...r }));

  datasets.set(id, ds);
  while (datasets.size > MAX_DATASETS) dropDataset(datasets.keys().next().value);
  return ds;
}

export const getDataset = (id) => datasets.get(id);

export function dropDataset(id) {
  const ds = datasets.get(id); if (!ds) return;
  datasets.delete(id);
  try { ds.db.close(); } catch {}
  try { fs.unlinkSync(ds.file); } catch {}
}
export function dropAll() { for (const id of [...datasets.keys()]) dropDataset(id); }

// Per-column facts for the prompt: type, empties, distinct count, range, examples.
function profileColumns(ds) {
  const q = (sql) => ds.db.prepare(sql).get();
  return ds.columns.map((c) => {
    const col = `"${c.name}"`;
    const p = { name: c.name, header: c.header, type: c.type, nulls: c.nulls };
    p.distinct = q(`SELECT COUNT(DISTINCT ${col}) AS n FROM ${TABLE}`).n;
    if (c.type === "TEXT") {
      p.top_values = ds.db.prepare(
        `SELECT ${col} AS v, COUNT(*) AS n FROM ${TABLE} WHERE ${col} IS NOT NULL GROUP BY ${col} ORDER BY n DESC, v LIMIT 8`
      ).all().map((r) => r.v);
    } else {
      const r = q(`SELECT MIN(${col}) AS lo, MAX(${col}) AS hi${c.type !== "DATE" ? `, AVG(${col}) AS avg` : ""} FROM ${TABLE}`);
      p.min = r.lo; p.max = r.hi;
      if (r.avg != null) p.avg = Math.round(r.avg * 100) / 100;
    }
    return p;
  });
}

// ------------------------------------------------------------------ SQL guard
// (REPLACE alone is allowed: it's also a string function. "REPLACE INTO" is blocked.)
const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|replace\s+into|attach|detach|pragma|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release|load_extension|writefile|readfile)\b/i;

// Remove string literals, quoted identifiers and comments so keyword checks only see SQL code.
function stripLiterals(sql) {
  return sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

export function guardSql(sql) {
  let s = String(sql || "").trim().replace(/;\s*$/, "");
  if (!s) throw new Error("The query is empty.");
  const code = stripLiterals(s);
  if (code.includes(";")) throw new Error("Only a single statement is allowed.");
  if (!/^\s*(select|with)\b/i.test(code)) throw new Error("Only SELECT queries are allowed.");
  const bad = code.match(FORBIDDEN);
  if (bad) throw new Error(`The keyword ${bad[1].toUpperCase()} is not allowed in a read-only query.`);
  return s;
}

// Runs a guarded query on the read-only connection. Returns up to maxRows rows plus the true total.
export function runQuery(ds, sql, { maxRows = 200, maxScan = 100_000 } = {}) {
  const safe = guardSql(sql);
  const stmt = ds.db.prepare(safe);
  const columns = stmt.columns().map((c) => c.name);
  const rows = []; let total = 0;
  for (const r of stmt.iterate()) {
    if (total < maxRows) rows.push({ ...r });
    if (++total >= maxScan) break;
  }
  return { sql: safe, columns, rows, total, truncated: total > rows.length };
}
