// Plain-English CSV & Data Explorer - local Node.js server
//
// Run:   npm install && npm start      ->  http://localhost:8788
// Key:   set ANTHROPIC_API_KEY before starting, or paste a key into the UI
//        (it is sent only to this local server). Without a key the app runs in
//        a clearly-labelled keyword DEMO mode.
//
// Flow: upload CSV -> clean + type columns -> load into SQLite (then reopen read-only)
//       -> question + column profile go to Claude -> guarded SELECT runs locally
//       -> (on SQL error, the error is fed back to Claude once to self-correct)
//       -> Claude writes a short takeaway from the actual result rows.

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { parseCsv } from "./lib/csv.js";
import { createDataset, getDataset, dropAll, runQuery, TABLE } from "./lib/dataset.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const SAMPLES_DIR = path.join(HERE, "samples");
const PORT = Number(process.env.PORT) || 8788;
const MODEL = "claude-opus-5-5";
const MAX_FILE_CHARS = 5_000_000;
const MAX_BODY_BYTES = 14_000_000; // a 5 MB CSV can nearly double in size once JSON-escaped
const MAX_ATTEMPTS = 2; // first try + one self-correction

// ------------------------------------------------------------------ prompts
const SQL_SYSTEM = `You turn plain-English questions about ONE table into ONE read-only SQLite query.
The user is non-technical; they will see your one-sentence "approach", the result rows and a chart.

Table and column facts are injected below each question: exact column names, types, empty-cell counts,
ranges and the most common values. Use ONLY those columns. Never guess a column that is not listed.

SQL rules
- The table is named data. Wrap every column name in double quotes, e.g. "unit_cost".
- Exactly one SELECT statement (WITH ... SELECT is fine). Never INSERT, UPDATE, DELETE, CREATE, DROP, ALTER,
  PRAGMA, ATTACH or multiple statements. The database is read-only anyway.
- Numbers are already cleaned (no currency symbols or thousands separators). Empty cells are NULL; aggregates
  skip them. When you count or average, think about whether NULLs matter.
- DATE columns hold text 'YYYY-MM-DD'. Compare them as strings; use strftime('%Y-%m', "col") for months and
  strftime('%Y', "col") for years.
- Text comparisons in SQLite are case-sensitive: match values with LOWER("col") = LOWER('value'), or use LIKE
  for partial matches. Prefer spellings that appear in the listed common values.
- Give computed columns short readable aliases (avg_unit_cost, total_revenue, order_count) and ROUND money
  and averages to 2 decimals.
- For "highest / lowest / top / which X" questions, return ALL groups ordered best-first (not LIMIT 1), so the
  user can compare; the first row is the answer.
- For "show rows" questions, select the useful columns (SELECT * is fine) with a sensible ORDER BY. No LIMIT
  is needed; the app caps what it displays.

Chart recommendation
- "bar": comparing a number across categories (up to ~30 groups).
- "line": a number over time; x must be a date or month/year column ordered ascending.
- "none": row listings, a single number, or text results.
- x and y must be column names or aliases in your SELECT output; y must be numeric.

If the question can't be answered from these columns, set answerable to false, sql to "", and use
clarification to say briefly what the data does contain. Otherwise clarification is "".`;

const SQL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answerable", "approach", "sql", "chart", "clarification"],
  properties: {
    answerable: { type: "boolean" },
    approach: { type: "string" },
    sql: { type: "string" },
    chart: {
      type: "object",
      additionalProperties: false,
      required: ["type", "x", "y", "title"],
      properties: {
        type: { type: "string", enum: ["bar", "line", "none"] },
        x: { type: "string" },
        y: { type: "string" },
        title: { type: "string" },
      },
    },
    clarification: { type: "string" },
  },
};

const TAKEAWAY_SYSTEM = `You explain query results to a non-technical person in plain English.
Write a takeaway of one or two short sentences that directly answers their question using the actual numbers
in the result. Lead with the answer. For row listings, say how many rows matched and anything notable.
If nothing matched, say so and suggest a likely reason (a different spelling, an empty column).
Don't mention SQL, tables or queries. No headings, no bullet points, no markdown.`;

// Column profile + sample rows -> the context block that is injected into every question.
function contextBlock(ds) {
  const cols = ds.profile.map((p) => {
    const facts = [`type ${p.type === "DATE" ? "DATE (text YYYY-MM-DD)" : p.type}`, `${p.distinct} distinct`];
    if (p.nulls) facts.push(`${p.nulls} empty`);
    if (p.min !== undefined) facts.push(`range ${p.min} to ${p.max}`);
    if (p.avg !== undefined) facts.push(`avg ${p.avg}`);
    if (p.top_values?.length) facts.push(`common values: ${p.top_values.map((v) => JSON.stringify(v)).join(", ")}`);
    const orig = p.header !== p.name ? ` (original header "${p.header}")` : "";
    return `- "${p.name}"${orig}: ${facts.join("; ")}`;
  });
  return `<table name="${TABLE}" source_file=${JSON.stringify(ds.name)} rows="${ds.rowCount}">
${cols.join("\n")}
</table>
<sample_rows>
${ds.promptRows.map((r) => JSON.stringify(r)).join("\n")}
</sample_rows>`;
}

// ------------------------------------------------------------------ helpers
class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const str = (v) => (typeof v === "string" ? v.trim() : "");

function mapApiError(err) {
  if (err instanceof Anthropic.AuthenticationError) return new UserError(401, "The API key was rejected. Check it and try again.");
  if (err instanceof Anthropic.PermissionDeniedError) return new UserError(403, "This API key doesn't have access to the model.");
  if (err instanceof Anthropic.RateLimitError) return new UserError(429, "Rate limited by the Claude API - wait a moment and retry.");
  if (err instanceof Anthropic.BadRequestError) return new UserError(400, `Claude API rejected the request: ${err.message}`);
  if (err instanceof Anthropic.APIConnectionError) return new UserError(502, "Couldn't reach the Claude API. Check your internet connection.");
  if (err instanceof Anthropic.APIError) return new UserError(502, `Claude API error ${err.status}: ${err.message}`);
  return err;
}

function addUsage(total, u) {
  if (!u) return;
  total.input_tokens += u.input_tokens || 0;
  total.output_tokens += u.output_tokens || 0;
}

async function callClaude(client, params) {
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if a safety check declines, the API reruns on a fallback model
      ...params,
    });
  } catch (err) { throw mapApiError(err); }
  if (response.stop_reason === "refusal") throw new UserError(422, "The model declined to answer this question.");
  if (response.stop_reason === "max_tokens") throw new UserError(422, "The model's answer was cut off. Try a simpler question.");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { response, text };
}

// ------------------------------------------------------------------ AI path
async function askClaude(ds, question, history, apiKey) {
  const client = new Anthropic({ apiKey });
  const usage = { input_tokens: 0, output_tokens: 0 };
  const prior = history.length
    ? `\n<previous_questions>\n${history.map((h) => `Q: ${h.question}\nSQL: ${h.sql}`).join("\n\n")}\n</previous_questions>\nThe new question may be a follow-up to these.\n`
    : "";
  const messages = [{ role: "user", content: `${contextBlock(ds)}\n${prior}\nQuestion: ${question}` }];

  let plan, result, lastError = null, attempts = 0;
  while (attempts < MAX_ATTEMPTS) {
    attempts++;
    const { response, text } = await callClaude(client, {
      max_tokens: 8000,
      system: SQL_SYSTEM,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SQL_SCHEMA } },
      messages,
    });
    addUsage(usage, response.usage);
    try { plan = JSON.parse(text); } catch { throw new UserError(502, "The model returned invalid JSON. Please retry."); }
    if (!plan.answerable) return { mode: "ai", answerable: false, clarification: plan.clarification || "That can't be answered from this file.", usage, attempts };

    try {
      result = runQuery(ds, plan.sql);
      lastError = null;
      break;
    } catch (err) {
      // Self-correction: show the model its own query and the exact error, then let it try once more.
      lastError = err.message;
      messages.push({ role: "assistant", content: response.content });
      messages.push({ role: "user", content: `That query failed when run on SQLite:\n${err.message}\nFix it and return the corrected JSON.` });
    }
  }
  if (lastError) throw new UserError(422, `Couldn't build a working query for that question (${lastError}). Try rephrasing it.`);

  // Second, cheaper call: a plain-English takeaway grounded in the actual rows.
  // If it fails (rate limit, network), still return the rows: they are the real answer.
  const shown = result.rows.slice(0, 40).map((r) => JSON.stringify(r).slice(0, 600));
  let plain;
  try {
    const { response: tr, text: takeaway } = await callClaude(client, {
      max_tokens: 3000,
      system: TAKEAWAY_SYSTEM,
      output_config: { effort: "low" },
      messages: [{
        role: "user",
        content: `Question: ${question}\nWhat was computed: ${plan.approach}\nRows matched: ${result.total}${result.total > shown.length ? ` (first ${shown.length} shown)` : ""}\nColumns: ${result.columns.join(", ")}\n<rows>\n${shown.join("\n") || "(no rows)"}\n</rows>`,
      }],
    });
    addUsage(usage, tr.usage);
    // The UI shows plain text, so drop any stray markdown emphasis the model adds.
    plain = takeaway.replace(/\*\*|__|`/g, "").replace(/^#+\s*/gm, "").trim();
  } catch (err) {
    console.log(`  takeaway failed: ${err.message}`);
    plain = `${result.total} row(s) matched. (The written summary couldn't be generated: ${err.message})`;
  }
  return { mode: "ai", answerable: true, approach: plan.approach, chart: plan.chart, takeaway: plain, ...result, usage, attempts };
}

// ------------------------------------------------------------------ demo path (no key)
// Keyword rules so the UI can be shown without a key. Clearly NOT AI.
function askHeuristic(ds, question) {
  const q = question.toLowerCase();
  const words = (s) => s.toLowerCase().replace(/[_\W]+/g, " ").trim();
  const mentions = (p) => [p.name, p.header].some((n) => q.includes(words(n))) ||
    words(p.name).split(" ").some((w) => w.length > 3 && new RegExp(`\\b${w}`).test(q));
  const nums = ds.profile.filter((p) => p.type === "INTEGER" || p.type === "REAL");
  // Grouping columns: few distinct values, and not a unique ID column.
  const cats = ds.profile.filter((p) => p.type === "TEXT" && p.distinct <= 30 && p.distinct < ds.rowCount);
  const dates = ds.profile.filter((p) => p.type === "DATE");
  const num = nums.find(mentions);
  const cat = cats.find(mentions);
  const agg = /\b(average|avg|mean)\b/.test(q) ? "AVG" : /\b(total|sum)\b/.test(q) ? "SUM"
    : /\b(how many|count|number of)\b/.test(q) ? "COUNT" : /\b(highest|most|max|top|biggest|largest)\b/.test(q) ? "MAX_GROUP"
    : /\b(lowest|least|min|smallest)\b/.test(q) ? "MIN_GROUP" : null;
  const qi = (n) => `"${n}"`;
  let sql, approach, chart = { type: "none", x: "", y: "", title: "" };

  const date = dates[0];
  const anyCol = ds.profile.find(mentions);
  if (anyCol && /\b(missing|empty|blank|null)\b/.test(q)) {
    sql = `SELECT * FROM ${TABLE} WHERE ${qi(anyCol.name)} IS NULL`;
    approach = `Rows where ${anyCol.header} is empty.`;
  } else if (num && date && /\b(trend|over time|by month|per month|monthly)\b/.test(q)) {
    const fn = agg === "AVG" ? "AVG" : "SUM";
    sql = `SELECT strftime('%Y-%m', ${qi(date.name)}) AS month, ROUND(${fn}(${qi(num.name)}), 2) AS value FROM ${TABLE} WHERE ${qi(date.name)} IS NOT NULL GROUP BY month ORDER BY month`;
    approach = `${fn === "AVG" ? "Average" : "Total"} ${num.header} for each month.`;
    chart = { type: "line", x: "month", y: "value", title: approach };
  } else if (cat && (num || agg === "COUNT")) {
    const fn = agg === "COUNT" || !num ? "COUNT" : agg === "SUM" ? "SUM" : agg === "AVG" ? "AVG" : "AVG";
    const expr = fn === "COUNT" ? "COUNT(*)" : `ROUND(${fn}(${qi(num.name)}), 2)`;
    const order = agg === "MIN_GROUP" ? "ASC" : "DESC";
    sql = `SELECT ${qi(cat.name)}, ${expr} AS value FROM ${TABLE} GROUP BY ${qi(cat.name)} ORDER BY value ${order}`;
    approach = `${fn === "COUNT" ? "Number of rows" : `${fn === "SUM" ? "Total" : "Average"} ${num.header}`} for each ${cat.header}.`;
    chart = { type: "bar", x: cat.name, y: "value", title: approach };
  } else {
    // "Show rows with status Pending": find a known value mentioned in the question.
    let hit = null;
    for (const p of ds.profile) for (const v of p.top_values || []) {
      if (typeof v === "string" && v.length > 1 && new RegExp(`\\b${v.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(q)) { hit = { p, v }; break; }
    }
    if (hit) {
      sql = `SELECT * FROM ${TABLE} WHERE LOWER(${qi(hit.p.name)}) = LOWER('${hit.v.replace(/'/g, "''")}')`;
      approach = `Rows where ${hit.p.header} is "${hit.v}".`;
    } else if (agg === "COUNT") {
      sql = `SELECT COUNT(*) AS row_count FROM ${TABLE}`;
      approach = "Total number of rows.";
    } else {
      sql = `SELECT * FROM ${TABLE} LIMIT 20`;
      approach = "Demo mode couldn't match this question, so here are the first 20 rows.";
    }
  }
  const result = runQuery(ds, sql);
  const first = result.rows[0];
  const last = result.rows[result.rows.length - 1];
  const takeaway = chart.type === "line" && first
    ? `From ${first.month} to ${last.month}, the value went from ${first.value} to ${last.value}.`
    : chart.type === "bar" && first
      ? `${first[result.columns[0]]} comes first with ${first.value}, out of ${result.total} groups.`
      : `${result.total} row(s) matched.`;
  return { mode: "demo", answerable: true, approach, chart, takeaway, ...result, attempts: 0 };
}

// Starter questions built from the column profile, so users see what's possible.
function suggestQuestions(ds) {
  const nums = ds.profile.filter((p) => p.type === "INTEGER" || p.type === "REAL");
  const cats = ds.profile.filter((p) => p.type === "TEXT" && p.distinct >= 2 && p.distinct <= 30);
  const dates = ds.profile.filter((p) => p.type === "DATE");
  const lc = (p) => p.header.toLowerCase();
  const out = [];
  if (cats[0] && nums[0]) out.push(`Which ${lc(cats[0])} had the highest average ${lc(nums[nums.length > 1 ? 1 : 0])}?`);
  const status = cats.find((p) => /status|state|stage/i.test(p.name)) || cats[1] || cats[0];
  if (status?.top_values?.length) out.push(`Show all rows with ${lc(status)} ${status.top_values[status.top_values.length > 1 ? 1 : 0]}`);
  if (dates[0] && nums[0]) out.push(`How did total ${lc(nums[nums.length - 1])} change by month?`);
  if (cats[0]) out.push(`How many rows are there for each ${lc(cats[cats.length > 1 ? 1 : 0])}?`);
  const withNulls = ds.profile.find((p) => p.nulls > 0);
  if (withNulls) out.push(`Which rows are missing ${lc(withNulls)}?`);
  return [...new Set(out)].slice(0, 5);
}

// ------------------------------------------------------------------ http
const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".js": "application/javascript; charset=utf-8", ".svg": "image/svg+xml",
};

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new UserError(413, "Request is too large.");
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new UserError(400, "Request body must be JSON."); }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function datasetSummary(ds) {
  return {
    dataset_id: ds.id, name: ds.name, row_count: ds.rowCount,
    columns: ds.profile, preview: ds.preview, notes: ds.notes, suggestions: suggestQuestions(ds),
  };
}

async function handleUpload(req, res) {
  const body = await readJsonBody(req);
  const text = typeof body.text === "string" ? body.text : "";
  const name = str(body.name).slice(0, 120) || "data.csv";
  if (!text.trim()) throw new UserError(400, "The file is empty.");
  if (text.length > MAX_FILE_CHARS) throw new UserError(413, "That file is over 5 MB. This tool is for small CSVs.");
  let parsed;
  try { parsed = parseCsv(text); } catch (err) { throw new UserError(400, err.message); }
  sendJson(res, 200, datasetSummary(createDataset(name, parsed)));
}

async function handleAsk(req, res) {
  const body = await readJsonBody(req);
  const ds = getDataset(str(body.dataset_id));
  if (!ds) throw new UserError(404, "That file is no longer loaded (the server may have restarted). Upload it again.");
  const question = str(body.question);
  if (!question) throw new UserError(400, "Type a question first.");
  if (question.length > 1000) throw new UserError(400, "That question is too long - keep it under 1,000 characters.");
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((h) => h && typeof h.question === "string" && typeof h.sql === "string")
    .slice(-3).map((h) => ({ question: h.question.slice(0, 500), sql: h.sql.slice(0, 2000) }));

  const apiKey = str(body.api_key) || process.env.ANTHROPIC_API_KEY;
  const started = Date.now();
  let out;
  if (apiKey) out = await askClaude(ds, question, history, apiKey);
  else {
    try { out = askHeuristic(ds, question); }
    catch (err) { throw new UserError(422, `Demo mode couldn't run that (${err.message}).`); }
  }
  sendJson(res, 200, { ...out, model: apiKey ? MODEL : "keyword-demo", elapsed_ms: Date.now() - started });
}

async function serveFile(dir, rel, res) {
  const file = path.resolve(dir, rel);
  if (!file.startsWith(dir + path.sep)) return sendJson(res, 404, { error: "Not found" });
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch { return sendJson(res, 400, { error: "Bad request" }); }
  console.log(`${new Date().toLocaleTimeString()} ${req.method} ${pathname}`);
  try {
    if (req.method === "GET" && pathname === "/api/status") return sendJson(res, 200, { model: MODEL, server_key: Boolean(process.env.ANTHROPIC_API_KEY) });
    if (req.method === "POST" && pathname === "/api/upload") return await handleUpload(req, res);
    if (req.method === "POST" && pathname === "/api/ask") return await handleAsk(req, res);
    if (req.method === "GET" && pathname.startsWith("/samples/")) return await serveFile(SAMPLES_DIR, pathname.slice("/samples/".length), res);
    if (req.method === "GET") return await serveFile(PUBLIC_DIR, pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""), res);
    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    if (status === 500) console.error(err);
    else console.log(`  -> ${status}: ${err.message}`);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "Unexpected server error." : err.message });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use - the app is probably already running.`);
    console.error(`Open http://localhost:${PORT}, or stop the other copy first, or set PORT to another number.`);
  } else console.error(`Server failed to start: ${err.message}`);
  process.exit(1);
});

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { dropAll(); process.exit(0); });

server.listen(PORT, "127.0.0.1", () => {
  console.log(`CSV Data Explorer running at http://localhost:${PORT}  (Ctrl+C to stop)`);
  console.log(`API key: ${process.env.ANTHROPIC_API_KEY ? "found in ANTHROPIC_API_KEY" : "not set - demo mode unless a key is entered in the UI"}`);
});
