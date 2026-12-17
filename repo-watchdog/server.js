// Repo Watchdog - Self-Healing Repo & TODO Watchdog Agent (AI Build Challenge 07)
//
// Run:  npm install && npm start  ->  http://localhost:8793      (headless: npm run watchdog -- <repo>)
// Key:  ANTHROPIC_API_KEY in the environment, or paste one in the UI (kept in this server's memory only).
//       Without a key a clearly-labelled DEMO mode uses simple heuristics with the same tools and guardrails.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Watchdog } from "./lib/watchdog.js";
import { MODEL } from "./lib/agent.js";
import { desktopToast, postWebhook } from "./lib/report.js";
import { UserError } from "./lib/util.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8793;
const BASE = `http://localhost:${PORT}`;
let wd;
try { wd = new Watchdog(ROOT); } catch (err) { console.error(err.message); process.exit(1); }

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const SELF_ORIGIN = new RegExp(`^http://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${PORT}$`, "i");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
async function body(req) {
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) throw new UserError(415, "Send JSON (Content-Type: application/json).");
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 100_000) throw new UserError(413, "Request too large."); chunks.push(c); }
  const t = Buffer.concat(chunks).toString("utf8");
  if (!t.trim()) return {};
  try { const v = JSON.parse(t); if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("expected an object"); return v; }
  catch (e) { throw new UserError(400, `Body isn't valid JSON: ${e.message}`); }
}

const slimIssue = (i) => ({ id: i.id, kind: i.kind, file: i.file, line: i.line, symbol: i.symbol, title: i.title, status: i.status, summary: i.summary || null, reason: i.reason || null, suggestion: i.suggestion || null, remaining: i.remaining || [], edits: i.edits ?? null, attempts_reverted: i.attempts_reverted ?? 0, ms: i.ms ?? null, items: (i.items || []).map((f) => ({ kind: f.kind, line: f.line, symbol: f.symbol, detail: f.detail })) });
function state(since = 0) {
  const r = wd.current;
  return {
    model: MODEL, mode: wd.mode(), key_source: wd.apiKey ? "pasted" : process.env.ANTHROPIC_API_KEY ? "env" : null,
    repo_path: wd.s.repo_path, demo_path: wd.paths.demo, settings: wd.s.settings, watching: wd.watching,
    preview: wd.preview ? { ...wd.preview, issues: (wd.preview.issues || []).map(slimIssue) } : null,
    current: r ? { id: r.id, branch: r.branch, phase: r.phase, active: r.active, mode: r.mode, started_at: r.started_at, tests_before: r.tests_before, reverts: r.reverts, issues: r.issues.map(slimIssue) } : null,
    runs: wd.s.runs, usage: wd.usage,
    events: wd.events.filter((e) => e.seq > since), event_seq: wd.eventSeq,
  };
}

async function api(req, res, url) {
  const origin = req.headers.origin;
  if (origin && !SELF_ORIGIN.test(origin)) throw new UserError(403, "Requests from other websites are not allowed.");
  const p = url.pathname.slice(4);
  let m;
  if (req.method === "GET" && p === "/state") return send(res, 200, state(Number(url.searchParams.get("since")) || 0));
  if (req.method === "GET" && (m = p.match(/^\/runs\/(\d{8}-\d{6}(?:-\d+)?)$/))) {
    const d = wd.runDetail(m[1]);
    if (!d) throw new UserError(404, "No such run.");
    return send(res, 200, { ...d, run: { ...d.run, issues: d.run.issues.map((i) => ({ ...slimIssue(i), trace: i.trace || [] })) } });
  }
  if (req.method === "GET") throw new UserError(p.startsWith("/runs/") ? 404 : 405, p.startsWith("/runs/") ? "No such run." : "Method not allowed.");
  if (req.method !== "POST") throw new UserError(405, "Method not allowed.");
  const b = await body(req);
  if (p === "/repo") {
    if (typeof b.path !== "string" || !b.path.trim()) throw new UserError(400, "Give the path of a git repository.");
    if (wd.current) throw new UserError(409, "Wait for the current run to finish.");
    await wd.setRepo(b.path);
    return send(res, 200, state());
  }
  if (p === "/demo") {
    if (wd.current) throw new UserError(409, "Wait for the current run to finish.");
    const dir = await wd.ensureDemoRepo({ reset: b.reset === true });
    await wd.setRepo(dir);
    return send(res, 200, state());
  }
  if (p === "/scan") { await wd.rescan(); return send(res, 200, state()); }
  if (p === "/run") {
    const kinds = Array.isArray(b.kinds) ? b.kinds.filter((k) => ["docs", "todo", "failing_test", "syntax_error"].includes(k)) : null;
    if (wd.current) throw new UserError(409, "A run is already in progress.");
    if (!wd.s.repo_path) throw new UserError(400, "Choose a repository first.");
    wd.start({ onlyKinds: kinds?.length ? kinds : null }).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    return send(res, 202, state());
  }
  if (p === "/stop") { wd.stop(); return send(res, 200, state()); }
  if (p === "/watch") {
    if (!wd.s.repo_path) throw new UserError(400, "Choose a repository first.");
    wd.setWatch(b.enabled === true, typeof b.auto_fix === "boolean" ? b.auto_fix : undefined);
    return send(res, 200, state());
  }
  if (p === "/key") {
    const k = String(b.api_key || "").trim();
    if (k && !/^sk-ant-[A-Za-z0-9_-]{10,}$/.test(k)) throw new UserError(400, "That doesn't look like an Anthropic API key (sk-ant-...).");
    wd.apiKey = k || null;
    wd.event("system", k ? "API key set for this session (memory only)." : "Pasted API key removed.");
    return send(res, 200, state());
  }
  if (p === "/settings") {
    const s = wd.s.settings;
    if (typeof b.toast === "boolean") s.toast = b.toast;
    if (typeof b.webhook_url === "string") {
      const w = b.webhook_url.trim();
      if (w && !/^https?:\/\/\S+$/i.test(w)) throw new UserError(400, "The webhook URL must start with http:// or https://.");
      s.webhook_url = w;
    }
    if (["low", "medium", "high"].includes(b.effort)) s.effort = b.effort;
    wd.save();
    return send(res, 200, state());
  }
  if (p === "/notify-test") {
    const out = { toast: wd.s.settings.toast ? await desktopToast("Repo Watchdog test", "Notifications are working.") : { ok: false, detail: "desktop toast is off" } };
    const hook = wd.s.settings.webhook_url || process.env.WATCHDOG_WEBHOOK_URL;
    if (hook) out.webhook = await postWebhook(hook, "Repo Watchdog test: notifications are working.");
    return send(res, 200, out);
  }
  throw new UserError(404, "Not found.");
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, BASE); } catch { return send(res, 400, { error: "Bad request" }); }
  try {
    if (!LOCAL_HOST.test(req.headers.host || "")) throw new UserError(403, `Open the app at ${BASE}`);
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (req.method !== "GET") throw new UserError(405, "Method not allowed.");
    let rel;
    try { rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, ""); } catch { throw new UserError(400, "Bad URL."); }
    const file = path.resolve(ROOT, "public", rel);
    if (!file.startsWith(path.join(ROOT, "public") + path.sep) || !fs.existsSync(file)) throw new UserError(404, "Not found.");
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(fs.readFileSync(file));
  } catch (err) {
    const known = err instanceof UserError;
    if (!known) console.error(err);
    if (!res.headersSent) send(res, known ? err.status : 500, { error: known ? err.message : "Unexpected server error." });
  }
});
server.on("error", (err) => { console.error(err.code === "EADDRINUSE" ? `Port ${PORT} is in use - the app is probably already running at ${BASE}.` : `Server failed: ${err.message}`); process.exit(1); });
server.listen(PORT, "127.0.0.1", async () => {
  console.log(`Repo Watchdog at ${BASE}  (Ctrl+C to stop)`);
  console.log(`Mode: ${wd.mode() === "ai" ? `AI (${MODEL})` : "DEMO - no ANTHROPIC_API_KEY (paste one in the UI for AI mode)"}`);
  try {
    if (!wd.s.repo_path || !fs.existsSync(wd.s.repo_path)) await wd.setRepo(await wd.ensureDemoRepo());
    else await wd.rescan();
  } catch (err) { console.error(`Startup: ${err.message}`); }
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { wd.stop(); process.exit(0); });
