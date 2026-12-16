// Instant Mock API & Fake Data Generator - local Node.js server
//
// Run:   npm install && npm start      ->  http://localhost:8791
// Key:   set ANTHROPIC_API_KEY before starting, or paste a key into the UI (sent only to this local
//        server). Without a key the app runs in a clearly-labelled DEMO mode (templates + fake data).
//
// Two surfaces on one port:
//   /__/api/*   control API for the UI (design, generate, chaos, log). Same-origin only: it can spend API credit.
//   /api/*      the generated mock REST API. Callable from any localhost frontend (CORS), with Chaos Mode.

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UserError, LIMITS, parseSchemaJson, normalizeModel, openApi } from "./lib/schema.js";
import { MODEL, designWithClaude, designDemo, generateWithClaude, generateDemo } from "./lib/generate.js";
import { Store } from "./lib/store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const SAMPLES_DIR = path.join(HERE, "samples");
const DATA_FILE = path.join(HERE, "data", "seed.json");
const PORT = Number(process.env.PORT) || 8791;
const BASE = `http://localhost:${PORT}`;

const store = new Store();
let meta = { description: "", mode: null, generatedAt: null, quality: null };
const chaos = { enabled: false, delayRate: 50, minDelay: 500, maxDelay: 2000, errorRate: 20, errors: [500, 429] };
const log = []; let logSeq = 0;

const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8" };
const str = (v) => (typeof v === "string" ? v : "");

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(status === 204 ? undefined : JSON.stringify(obj, null, 2));
}

async function readJsonBody(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new UserError(413, `Request body is too large (limit ${Math.round(limit / 1024)} KB).`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch (e) { throw new UserError(400, `Body isn't valid JSON: ${e.message}`); }
}

// ---------------------------------------------------------------- request guards
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const SELF_ORIGIN = new RegExp(`^http://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${PORT}$`, "i");
function checkHost(req) { if (!LOCAL_HOST.test(req.headers.host || "")) throw new UserError(403, `Open the app at ${BASE}`); } // blocks DNS rebinding
function checkJson(req) {
  if (["POST", "PUT", "PATCH"].includes(req.method) && !/^application\/json\b/i.test(req.headers["content-type"] || "")) {
    throw new UserError(415, "Send the body as JSON with Content-Type: application/json.");
  }
}

// ---------------------------------------------------------------- chaos + log (mock API only)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function applyChaos(req, res, url) {
  if (!chaos.enabled || url.searchParams.get("_chaos") === "off" || req.headers["x-mock-chaos"] === "off") return null;
  const notes = [];
  if (Math.random() * 100 < chaos.delayRate) {
    const ms = Math.round(chaos.minDelay + Math.random() * (chaos.maxDelay - chaos.minDelay));
    notes.push(`delay ${ms}ms`);
    await sleep(ms);
  }
  if (chaos.errors.length && Math.random() * 100 < chaos.errorRate) {
    const code = chaos.errors[Math.floor(Math.random() * chaos.errors.length)];
    notes.push(`error ${code}`);
    const body = code === 429 ? { error: "Too many requests (Chaos Mode). Retry after 2 seconds." } : { error: "Internal server error (Chaos Mode)." };
    sendJson(res, code, body, { "X-Mock-Chaos": notes.join(", "), ...(code === 429 ? { "Retry-After": "2" } : {}) });
    return { handled: true, note: notes.join(", ") };
  }
  if (notes.length) res.setHeader("X-Mock-Chaos", notes.join(", "));
  return notes.length ? { handled: false, note: notes.join(", ") } : null;
}
function record(entry) {
  log.push({ seq: ++logSeq, at: new Date().toISOString(), ...entry });
  if (log.length > 200) log.shift();
}

// ---------------------------------------------------------------- mock API: /api/...
async function handleMock(req, res, url) {
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN.test(origin)) throw new UserError(403, "Only pages served from localhost may call this mock API.");
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", "X-Total-Count, X-Mock-Chaos, Retry-After, Location, Link");
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Mock-Chaos", "Access-Control-Max-Age": "600" });
    return res.end();
  }
  const started = Date.now();
  const entry = { method: req.method, path: url.pathname + url.search, status: 0, ms: 0, chaos: null };
  try {
    const c = await applyChaos(req, res, url);
    entry.chaos = c?.note || null;
    if (c?.handled) { entry.status = res.statusCode; return; }
    const out = await routeMock(req, url);
    entry.status = out.status;
    sendJson(res, out.status, out.body, out.headers);
  } catch (err) {
    entry.status = err instanceof UserError ? err.status : 500;
    throw err;
  } finally {
    entry.ms = Date.now() - started;
    record(entry);
  }
}

async function routeMock(req, url) {
  checkJson(req);
  const parts = url.pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent); // drop "api"
  const q = url.searchParams;
  if (!store.resources.length) throw new UserError(503, "No mock API yet: generate one in the app first.");
  if (!parts.length) {
    if (req.method !== "GET") throw new UserError(405, "Method not allowed.");
    return { status: 200, body: { resources: store.resources.map((r) => ({ name: r.name, count: store.data[r.name].length, endpoints: [`GET /api/${r.name}`, `GET /api/${r.name}/:id`, `POST /api/${r.name}`, `PATCH /api/${r.name}/:id`, `DELETE /api/${r.name}/:id`] })) } };
  }
  const [name, id, child] = parts;
  if (parts.length > 3) throw new UserError(404, "Not found.");
  if (child) {
    if (req.method !== "GET") throw new UserError(405, "Nested routes are read-only.");
    const { items, total } = store.children(name, id, child, q);
    return { status: 200, body: items, headers: { "X-Total-Count": String(total) } };
  }
  if (id === undefined) {
    if (req.method === "GET") {
      const { items, total } = store.list(name, q);
      return { status: 200, body: items, headers: { "X-Total-Count": String(total) } };
    }
    if (req.method === "POST") {
      const row = store.create(name, await readJsonBody(req, 100_000));
      return { status: 201, body: row, headers: { Location: `/api/${name}/${row.id}` } };
    }
    throw new UserError(405, `${req.method} isn't supported on /api/${name}. Use GET or POST.`);
  }
  if (req.method === "GET") return { status: 200, body: store.get(name, id, q) };
  if (req.method === "PATCH") return { status: 200, body: store.update(name, id, await readJsonBody(req, 100_000)) };
  if (req.method === "PUT") return { status: 200, body: store.replace(name, id, await readJsonBody(req, 100_000)) };
  if (req.method === "DELETE") return { status: 200, body: store.remove(name, id, { cascade: /^(true|1)$/i.test(q.get("cascade") || "") }) };
  throw new UserError(405, `${req.method} isn't supported on /api/${name}/${id}.`);
}

// ---------------------------------------------------------------- control API: /__/api/...
function checkSelf(req) {
  const origin = req.headers.origin;
  if (origin && !SELF_ORIGIN.test(origin)) throw new UserError(403, "Requests from other websites are not allowed.");
  checkJson(req);
}

function state() {
  return {
    model: MODEL, server_key: Boolean(process.env.ANTHROPIC_API_KEY), limits: LIMITS, base_url: BASE,
    resources: store.resources, counts: Object.fromEntries(store.resources.map((r) => [r.name, store.data[r.name].length])),
    version: store.version, chaos, meta,
  };
}

async function handleControl(req, res, url) {
  checkSelf(req);
  const route = `${req.method} ${url.pathname.slice(7)}`; // after "/__/api"
  switch (route) {
    case "GET /status": case "GET /state": return sendJson(res, 200, state());

    // Step 1: data model, from JSON (parsed locally) or plain English (Claude, or demo templates).
    case "POST /design": {
      const body = await readJsonBody(req, 200_000);
      const input = str(body.input).trim();
      if (!input) throw new UserError(400, "Describe your data, e.g. \"An inventory system with Products, Categories and Suppliers\", or paste a JSON schema.");
      if (input.length > 20_000) throw new UserError(413, "That description is too long (20,000 characters max).");
      if (/^[[{]/.test(input)) {
        let obj;
        try { obj = JSON.parse(input); } catch (e) { throw new UserError(400, `That looks like JSON but doesn't parse: ${e.message}`); }
        const model = normalizeModel(parseSchemaJson(obj), { strict: true });
        return sendJson(res, 200, { ...model, mode: "json", notes: "Parsed from your JSON schema (no AI needed)." });
      }
      const apiKey = str(body.api_key).trim() || process.env.ANTHROPIC_API_KEY;
      return sendJson(res, 200, apiKey ? await designWithClaude(input, { apiKey }) : designDemo(input));
    }

    // Step 2: records for the model, loaded into the mock API.
    case "POST /generate": {
      const body = await readJsonBody(req, 200_000);
      if (!Array.isArray(body.resources)) throw new UserError(400, "Send the resources from the design step.");
      const { resources } = normalizeModel(parseSchemaJson({ resources: body.resources }), { strict: true });
      const count = Math.trunc(Number(body.count ?? 18));
      if (!(count >= LIMITS.minRecords && count <= LIMITS.maxRecords)) throw new UserError(400, `Records per resource must be ${LIMITS.minRecords}-${LIMITS.maxRecords}.`);
      const cells = resources.reduce((n, r) => n + r.fields.length, 0) * count;
      if (cells > 1500) throw new UserError(400, `That's ${cells} values to generate; keep it under 1,500 (fewer fields or records).`);
      const apiKey = str(body.api_key).trim() || process.env.ANTHROPIC_API_KEY;
      const args = { resources, count, edgeCases: body.edge_cases !== false, description: str(body.description).slice(0, 4000) };
      const started = Date.now();
      const out = apiKey ? await generateWithClaude(args, { apiKey }) : generateDemo(args);
      store.load(resources, out.data);
      meta = { description: args.description, mode: out.mode, generatedAt: new Date().toISOString(), quality: out.quality, count, edgeCases: args.edgeCases };
      try { await saveSeed(); } catch (err) { console.log(`Couldn't save data/seed.json (${err.message}); the API still works until restart.`); }
      return sendJson(res, 200, { ...state(), mode: out.mode, quality: out.quality, usage: out.usage, elapsed_ms: Date.now() - started });
    }

    case "GET /data": return sendJson(res, 200, { version: store.version, data: store.data });
    case "POST /reset": store.reset(); return sendJson(res, 200, state());
    case "POST /chaos": {
      const b = await readJsonBody(req, 10_000);
      const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
      if (b.enabled !== undefined) chaos.enabled = b.enabled === true || b.enabled === "true" || b.enabled === 1; // "false" is off
      chaos.delayRate = num(b.delayRate, 0, 100, chaos.delayRate);
      chaos.errorRate = num(b.errorRate, 0, 100, chaos.errorRate);
      chaos.minDelay = num(b.minDelay, 0, 10_000, chaos.minDelay);
      chaos.maxDelay = Math.max(chaos.minDelay, num(b.maxDelay, 0, 10_000, chaos.maxDelay));
      if (Array.isArray(b.errors)) chaos.errors = [...new Set(b.errors.map(Number).filter((c) => [429, 500, 503].includes(c)))];
      return sendJson(res, 200, chaos);
    }
    case "GET /log": {
      const since = Number(url.searchParams.get("since")) || 0;
      return sendJson(res, 200, { seq: logSeq, entries: log.filter((e) => e.seq > since) });
    }
    case "GET /openapi.json":
      if (!store.resources.length) throw new UserError(404, "Generate a mock API first.");
      return sendJson(res, 200, openApi(store.resources, BASE), { "Content-Disposition": "attachment; filename=\"openapi.json\"" });
    case "GET /export":
      if (!store.resources.length) throw new UserError(404, "Generate a mock API first.");
      return sendJson(res, 200, store.data, { "Content-Disposition": "attachment; filename=\"db.json\"" });
    default: throw new UserError(404, "Not found.");
  }
}

// ---------------------------------------------------------------- persistence (the generated seed survives restarts)
async function saveSeed() {
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  await fs.writeFile(DATA_FILE, JSON.stringify({ resources: store.resources, data: store.seed, meta }, null, 1));
}
async function loadSeed() {
  try {
    const saved = JSON.parse(await fs.readFile(DATA_FILE, "utf8"));
    const { resources } = normalizeModel(saved.resources, { strict: true });
    store.load(resources, Object.fromEntries(resources.map((r) => [r.name, (saved.data[r.name] || []).map(({ id, ...rest }) => rest)])));
    meta = saved.meta || meta;
    console.log(`Restored the last mock API: ${resources.map((r) => `${r.name} (${store.data[r.name].length})`).join(", ")}`);
  } catch (err) {
    if (err.code !== "ENOENT") console.log(`Couldn't restore data/seed.json (${err.message}); starting empty.`);
  }
}

async function serveFile(dir, rel, res) {
  const file = path.resolve(dir, rel);
  if (!file.startsWith(dir + path.sep)) return sendJson(res, 404, { error: "Not found" });
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  } catch { sendJson(res, 404, { error: "Not found" }); }
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, BASE); decodeURIComponent(url.pathname); }
  catch { return sendJson(res, 400, { error: "Bad request" }); }
  const quiet = url.pathname === "/__/api/log" || url.pathname === "/__/api/data";
  if (!quiet) console.log(`${new Date().toLocaleTimeString()} ${req.method} ${url.pathname}${url.search}`);
  try {
    checkHost(req);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return await handleMock(req, res, url);
    if (url.pathname.startsWith("/__/api/")) return await handleControl(req, res, url);
    if (req.method !== "GET") throw new UserError(405, "Method not allowed.");
    if (url.pathname.startsWith("/samples/")) return await serveFile(SAMPLES_DIR, decodeURIComponent(url.pathname.slice(9)), res);
    return await serveFile(PUBLIC_DIR, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, ""), res);
  } catch (err) {
    const known = err instanceof UserError;
    if (!known) console.error(err);
    if (!res.headersSent) sendJson(res, known ? err.status : 500, { error: known ? err.message : "Unexpected server error.", ...(err.details ? { details: err.details } : {}) });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use - the app is probably already running.`);
    console.error(`Open ${BASE}, or stop the other copy first, or set PORT to another number.`);
  } else console.error(`Server failed to start: ${err.message}`);
  process.exit(1);
});

await loadSeed();
server.listen(PORT, "127.0.0.1", () => {
  console.log(`Instant Mock API running at ${BASE}  (Ctrl+C to stop)`);
  console.log(`Mock endpoints: ${BASE}/api/<resource>`);
  console.log(`API key: ${process.env.ANTHROPIC_API_KEY ? "found in ANTHROPIC_API_KEY" : "not set - demo mode unless a key is entered in the UI"}`);
});
