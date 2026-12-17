// Morning Brief Bot - Autonomous Inbox & Task Triage Agent (AI Build Challenge 06)
//
// Run:  npm install && npm start   ->  http://localhost:8792     (headless: npm run agent)
// Key:  ANTHROPIC_API_KEY in the environment, or paste one in the UI (kept in this server's memory only).
//       Without a key the agent runs in a clearly-labelled DEMO mode (keyword rules, same tools and guardrails).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Runner } from "./lib/runner.js";
import { MODEL } from "./lib/agent.js";
import { renderBrief, desktopToast, postWebhook, headline } from "./lib/brief.js";
import { UserError, fillDates } from "./lib/util.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8792;
const BASE = `http://localhost:${PORT}`;
let runner;
try { runner = new Runner(ROOT, { concurrency: Math.min(8, Math.max(1, Number(process.env.CONCURRENCY) || 4)), pollMs: 3000 }); }
catch (err) { console.error(err.message); process.exit(1); }
const store = runner.store;

// ---------------------------------------------------------------- sample inbox
// Sample files carry relative times ("received_offset_minutes", "{{date:+3}}") so the demo is always "this morning".
function materialize(raw, now = new Date()) {
  const out = JSON.parse(fillDates(JSON.stringify(raw), now));
  const stamp = (m) => {
    const mins = Number(m.received_offset_minutes ?? -5);
    delete m.received_offset_minutes;
    m.received = new Date(now.getTime() + mins * 60_000).toISOString();
  };
  if (Array.isArray(out.messages)) out.messages.forEach(stamp); else stamp(out);
  return out;
}
function seedInbox() {
  fs.mkdirSync(runner.paths.inbox, { recursive: true });
  const dir = path.join(runner.paths.samples, "inbox");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  for (const f of files) fs.writeFileSync(path.join(runner.paths.inbox, f), JSON.stringify(materialize(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))), null, 2));
  return files.length;
}
function clearInbox() {
  if (!fs.existsSync(runner.paths.inbox)) return;
  for (const f of fs.readdirSync(runner.paths.inbox)) if (f.toLowerCase().endsWith(".json")) fs.rmSync(path.join(runner.paths.inbox, f), { force: true });
}
if (!fs.existsSync(runner.paths.inbox)) { const n = seedInbox(); console.log(`First run: put ${n} sample messages in inbox/.`); }

// ---------------------------------------------------------------- helpers
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".md": "text/markdown; charset=utf-8" };
function send(res, status, obj, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(obj));
}
async function body(req) {
  if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) throw new UserError(415, "Send JSON (Content-Type: application/json).");
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 200_000) throw new UserError(413, "Request too large."); chunks.push(c); }
  const t = Buffer.concat(chunks).toString("utf8");
  if (!t.trim()) return {};
  try { const v = JSON.parse(t); if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("expected an object"); return v; }
  catch (e) { throw new UserError(400, `Body isn't valid JSON: ${e.message}`); }
}
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const SELF_ORIGIN = new RegExp(`^http://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${PORT}$`, "i");

function summary(m) {
  const tasks = store.tasks().filter((t) => t.sources.includes(m.id)).map((t) => t.id);
  const draft = store.drafts().find((d) => d.message_id === m.id);
  return { id: m.id, channel: m.channel, from: m.from, subject: m.subject, received: m.received, status: m.status, category: m.category || null, urgency: m.urgency || null,
    summary: m.summary || null, archived: Boolean(m.archived), error: m.error || null, ms: m.ms || null, attempts: m.attempts, mode: m.mode || null, tasks, draft: draft ? { id: draft.id, status: draft.status } : null };
}
function state(since = 0) {
  const last = store.s.briefs.at(-1) || null;
  return {
    model: MODEL, mode: runner.mode(), key_source: runner.apiKey ? "pasted" : process.env.ANTHROPIC_API_KEY ? "env" : null,
    watching: runner.watching, halted: runner.halted, active: [...runner.active], settings: { toast: runner.settings.toast, webhook_url: runner.settings.webhook_url, effort: runner.settings.effort },
    counts: store.counts(), messages: store.list().map(summary), tasks: store.tasks(), drafts: store.drafts(),
    skipped: store.s.skipped.slice(-30), brief: last, brief_due: store.briefDue(), usage: runner.usage,
    events: store.events.filter((e) => e.seq > since), event_seq: store.eventSeq,
  };
}

// ---------------------------------------------------------------- routes
async function api(req, res, url) {
  const origin = req.headers.origin;
  if (origin && !SELF_ORIGIN.test(origin)) throw new UserError(403, "Requests from other websites are not allowed.");
  const p = url.pathname.slice(4); // after "/api"
  const M = req.method;
  let m;
  if (M === "GET" && p === "/state") return send(res, 200, state(Number(url.searchParams.get("since")) || 0));
  if (M === "GET" && (m = p.match(/^\/messages\/([A-Za-z0-9._-]+)$/))) {
    const msg = store.get(m[1]);
    if (!msg) throw new UserError(404, "No such message.");
    return send(res, 200, { ...summary(msg), body: msg.body, to: msg.to, meta: msg.meta, file: msg.file, trace: msg.trace, actions: msg.actions, archived: msg.archived || null });
  }
  if (M === "GET" && p === "/brief") {
    const file = path.join(runner.paths.output, "DAILY_BRIEF.md");
    return send(res, 200, { markdown: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, preview: renderBrief(store), last: store.s.briefs.at(-1) || null });
  }
  if (M === "GET" && p === "/brief.md") {
    const file = path.join(runner.paths.output, "DAILY_BRIEF.md");
    if (!fs.existsSync(file)) throw new UserError(404, "No brief yet: it's written when the queue hits zero.");
    res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": "attachment; filename=\"DAILY_BRIEF.md\"" });
    return res.end(fs.readFileSync(file));
  }
  if (M !== "POST") throw new UserError(405, "Method not allowed.");
  const b = await body(req);

  if (p === "/start") { runner.start(); return send(res, 200, state()); }
  if (p === "/stop") { runner.stop(); return send(res, 200, state()); }
  if (p === "/scan") { runner.tick(); return send(res, 200, state()); }
  if (p === "/key") {
    const k = String(b.api_key || "").trim();
    if (k && !/^sk-ant-[A-Za-z0-9_-]{10,}$/.test(k)) throw new UserError(400, "That doesn't look like an Anthropic API key (sk-ant-...).");
    runner.apiKey = k || null; runner.halted = null;
    store.event("system", k ? "API key set for this session (memory only)." : "Pasted API key removed.");
    return send(res, 200, state());
  }
  if (p === "/settings") {
    const patch = {};
    if (typeof b.toast === "boolean") patch.toast = b.toast;
    if (typeof b.webhook_url === "string") {
      const w = b.webhook_url.trim();
      if (w && !/^https?:\/\/[^\s]+$/i.test(w)) throw new UserError(400, "The webhook URL must start with http:// or https://.");
      patch.webhook_url = w;
    }
    if (["low", "medium", "high"].includes(b.effort)) patch.effort = b.effort;
    runner.saveSettings(patch);
    return send(res, 200, state());
  }
  if (p === "/notify-test") {
    const head = { title: "Morning Brief Bot test", body: "Notifications are working." };
    const out = { toast: runner.settings.toast ? await desktopToast(head) : { ok: false, detail: "desktop toast is off" } };
    const hook = runner.settings.webhook_url || process.env.NOTIFY_WEBHOOK_URL;
    if (hook) out.webhook = await postWebhook(hook, head, "This is a test from Morning Brief Bot.");
    return send(res, 200, out);
  }
  if (p === "/brief") { // write the brief now (e.g. after approving drafts)
    if (!runner.idle()) throw new UserError(409, "The agent is still working; the brief is written when the queue hits zero.");
    const r = await runner.finish();
    return send(res, 200, { ...state(), notified: r.notified });
  }
  if ((m = p.match(/^\/messages\/([A-Za-z0-9._-]+)\/retry$/))) {
    if (!runner.retry(m[1])) throw new UserError(409, "Only failed or needs-review messages can be retried.");
    return send(res, 200, state());
  }
  if ((m = p.match(/^\/drafts\/(D-\d+)$/))) {
    const d = store.draft(m[1]);
    if (!d) throw new UserError(404, "No such draft.");
    if (b.action === "edit") {
      const text = String(b.body || "").trim();
      if (text.length < 5 || text.length > 8000) throw new UserError(400, "The draft must be 5-8,000 characters.");
      if (d.status !== "pending_review") throw new UserError(409, "Only drafts waiting for review can be edited.");
      d.body = text; d.edited = true;
    } else if (b.action === "approve") {
      if (d.status !== "pending_review") throw new UserError(409, `This draft is ${d.status.replace("_", " ")}.`);
      d.status = "approved"; d.approved_at = new Date().toISOString();
    } else if (b.action === "discard") {
      if (d.status === "discarded") throw new UserError(409, "Already discarded.");
      d.status = "discarded"; store.releaseHolds(d.id);
    } else throw new UserError(400, "action must be approve, edit or discard.");
    store.save();
    store.event("human", `${d.id} ${b.action === "approve" ? "approved (ready to send; this demo never sends)" : b.action === "edit" ? "edited" : "discarded"}`, { message_id: d.message_id });
    return send(res, 200, state());
  }
  if ((m = p.match(/^\/tasks\/(T-\d+)$/))) {
    const t = store.tasks().find((x) => x.id === m[1]);
    if (!t) throw new UserError(404, "No such task.");
    if (!["open", "done"].includes(b.status)) throw new UserError(400, "status must be open or done.");
    t.status = b.status; store.save();
    return send(res, 200, state());
  }
  if (p === "/simulate") {
    fs.mkdirSync(runner.paths.inbox, { recursive: true });
    const stamp = Date.now();
    if (b.kind === "duplicate") { // the same message again under a new file name: must be skipped
      const first = store.list()[0];
      if (!first) throw new UserError(409, "Nothing processed yet to duplicate.");
      const src = path.join(runner.paths.inbox, first.file);
      if (!fs.existsSync(src)) throw new UserError(409, "The original file is gone.");
      fs.copyFileSync(src, path.join(runner.paths.inbox, `copy-of-${first.file.replace(/\.json$/, "")}-${stamp}.json`));
      return send(res, 200, { file: `copy-of-${first.file}`, note: `Re-delivered ${first.id}: the watcher should skip it.` });
    }
    if (b.kind === "broken") {
      fs.writeFileSync(path.join(runner.paths.inbox, `broken-${stamp}.json`), '{ "from": "someone", "subject": "half a file');
      return send(res, 200, { file: `broken-${stamp}.json` });
    }
    const dir = path.join(runner.paths.samples, "extra");
    const extras = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const next = extras.find((f) => !fs.existsSync(path.join(runner.paths.inbox, f)));
    if (!next) throw new UserError(409, "All extra sample messages have been delivered. Reset to start over.");
    fs.writeFileSync(path.join(runner.paths.inbox, next), JSON.stringify(materialize(JSON.parse(fs.readFileSync(path.join(dir, next), "utf8"))), null, 2));
    return send(res, 200, { file: next });
  }
  if (p === "/reset") {
    if (runner.active.size) throw new UserError(409, "Wait for the agent to finish the messages it's working on.");
    runner.stop(); store.reset(); clearInbox(); runner.watcher.seen.clear(); runner.reloadContext();
    runner.usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, turns: 0 };
    const n = seedInbox();
    store.event("system", `Reset: ${n} sample messages placed in inbox/. Press Start.`);
    return send(res, 200, state());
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
    try { rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, ""); }
    catch { throw new UserError(400, "Bad URL."); }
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
server.on("error", (err) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${PORT} is in use - the app is probably already running at ${BASE}.` : `Server failed: ${err.message}`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`Morning Brief Bot at ${BASE}  (Ctrl+C to stop)`);
  console.log(`Inbox folder: ${runner.paths.inbox}`);
  console.log(`Mode: ${runner.mode() === "ai" ? `AI (${MODEL})` : "DEMO - no ANTHROPIC_API_KEY (paste one in the UI for AI mode)"}`);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { runner.stop(); store.save(); process.exit(0); });
