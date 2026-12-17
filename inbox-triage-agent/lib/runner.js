// The background agent: poll the inbox, triage queued messages (a few at a time), and when the queue
// hits zero write the brief and notify. Shared by the web app (server.js) and the headless CLI (cli.js).

import fs from "node:fs";
import path from "node:path";
import { Store } from "./store.js";
import { Watcher } from "./watcher.js";
import { loadCalendar } from "./calendar.js";
import { loadBoard } from "./statusboard.js";
import { triageWithClaude, MODEL } from "./agent.js";
import { triageDemo } from "./demo.js";
import { renderBrief, writeBrief, headline, desktopToast, postWebhook } from "./brief.js";
import { readJson, atomicWriteJson } from "./util.js";

function alive(pid) { try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } }

export class Runner {
  constructor(root, { concurrency = 4, pollMs = 3000 } = {}) {
    this.root = root;
    this.paths = { inbox: path.join(root, "inbox"), state: path.join(root, "state"), output: path.join(root, "output"), samples: path.join(root, "samples") };
    this.lock(); // before touching state: two agents on one folder would triage everything twice
    this.store = new Store(this.paths.state);
    this.watcher = new Watcher(this.paths.inbox, this.store);
    this.concurrency = concurrency; this.pollMs = pollMs;
    this.watching = false; this.active = new Set(); this.timer = null; this.apiKey = null; this.halted = null;
    this.usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, turns: 0 };
    this.settingsFile = path.join(this.paths.state, "settings.json");
    this.settings = { toast: true, webhook_url: "", effort: "low", ...readJson(this.settingsFile, {}) };
    this.reloadContext();
  }
  // One agent per folder (web app or CLI). A lock left by a dead process is taken over.
  lock() {
    fs.mkdirSync(this.paths.state, { recursive: true });
    const file = path.join(this.paths.state, "agent.lock");
    const held = readJson(file, null);
    if (held?.pid && held.pid !== process.pid && alive(held.pid)) {
      throw new Error(`Another Morning Brief Bot (pid ${held.pid}) is already using ${this.root}. Stop it first.`);
    }
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    process.once("exit", () => { try { if (readJson(file, null)?.pid === process.pid) fs.rmSync(file); } catch {} });
  }
  reloadContext() {
    const now = new Date();
    this.calendar = { events: loadCalendar(path.join(this.paths.samples, "calendar.json"), now) };
    this.board = loadBoard(path.join(this.paths.samples, "status_board.json"), now);
  }
  saveSettings(patch) { Object.assign(this.settings, patch); atomicWriteJson(this.settingsFile, this.settings); }
  key() { return this.apiKey || process.env.ANTHROPIC_API_KEY || null; }
  mode() { return this.key() ? "ai" : "demo"; }

  start() {
    if (this.watching) return;
    this.watching = true; this.halted = null; this.cacheWarm = false;
    this.reloadContext(); // calendar and status board are relative to today: refresh them on every start
    this.store.event("system", `Watching ${path.relative(this.root, this.paths.inbox)}/ every ${this.pollMs / 1000}s (${this.mode() === "ai" ? `Claude ${MODEL}` : "demo rules"}).`);
    this.tick();
  }
  stop(reason) {
    if (!this.watching) return;
    this.watching = false; clearTimeout(this.timer);
    this.store.event("system", reason ? `Stopped: ${reason}` : "Stopped watching.");
  }

  tick() {
    clearTimeout(this.timer);
    try { this.watcher.scan(); } catch (err) { this.store.event("warn", `Inbox scan failed: ${err.message}`); }
    this.pump();
    if (this.watching) this.timer = setTimeout(() => this.tick(), this.pollMs);
  }

  pump() {
    // Only while started (or during a headless --once run): Stop means "take no new messages".
    if (this.halted || !(this.watching || this.onceMode)) return;
    // Oldest first: the first report of an incident creates the task, later reports get linked to it.
    const queued = this.store.list().filter((m) => m.status === "queued" && !this.active.has(m.id)).sort((a, b) => String(a.received).localeCompare(String(b.received)));
    for (const m of queued) {
      // The first Claude call runs alone so it writes the prompt cache; the parallel workers then read it.
      const limit = this.mode() === "ai" && !this.cacheWarm ? 1 : this.concurrency;
      if (this.active.size >= limit) break;
      this.active.add(m.id);
      this.process(m.id)
        .catch((err) => { this.store.event("error", `${m.id}: ${err.message}`, { message_id: m.id }); }) // e.g. state file not writable
        .finally(() => { this.active.delete(m.id); this.pump(); this.maybeFinish(); });
    }
  }

  async process(id) {
    const store = this.store;
    const m = store.get(id);
    const mode = this.mode();
    store.update(id, { status: "processing", attempts: m.attempts + 1, mode, started_at: new Date().toISOString(), error: null });
    store.event("start", `${id} triage started (${mode === "ai" ? "Claude" : "demo rules"})`, { message_id: id });
    const ctx = { store, message: store.get(id), calendar: this.calendar, board: this.board, now: new Date(), triaged: false };
    const t0 = Date.now();
    try {
      const r = mode === "ai" ? await triageWithClaude(ctx, { apiKey: this.key(), effort: this.settings.effort }) : triageDemo(ctx);
      if (r.usage) { for (const k of Object.keys(this.usage)) this.usage[k] += r.usage[k] || 0; this.cacheWarm = true; }
      const ms = Date.now() - t0;
      if (ctx.triaged) {
        store.update(id, { status: "triaged", triaged_at: new Date().toISOString(), ms, usage: r.usage || null });
        store.event("done", `${id} triaged: ${ctx.message.category} / ${ctx.message.urgency} (${(ms / 1000).toFixed(1)}s)`, { message_id: id });
      } else {
        store.update(id, { status: "needs_review", error: r.reason, ms, usage: r.usage || null });
        store.event("warn", `${id} needs review: ${r.reason}`, { message_id: id });
      }
    } catch (err) {
      // Not retried automatically: some actions may already be done. A human can press Retry (tools are idempotent).
      store.update(id, { status: "failed", error: err.message, ms: Date.now() - t0 });
      store.event("error", `${id} failed: ${err.message}`, { message_id: id });
      if ([401, 402, 403].includes(err.status)) { this.halted = err.message; this.stop(`${err.message} Fix it, then press Start.`); }
    }
    store.markProcessed();
    store.save();
  }

  idle() { return this.active.size === 0 && !this.store.list().some((m) => m.status === "queued"); }

  async maybeFinish() {
    if (!this.idle() || !this.store.briefDue() || this.finishing) return;
    this.finishing = true;
    try { await this.finish(); }
    catch (err) { this.store.event("error", `Couldn't write the brief: ${err.message}`); } // never an unhandled rejection
    finally { this.finishing = false; }
  }

  /** Queue is empty: write DAILY_BRIEF.md and notify (toast + webhook). */
  async finish() {
    const now = new Date();
    this.cacheWarm = false; // the prompt cache expires after a few idle minutes: warm it again next run
    const md = renderBrief(this.store, now);
    const files = writeBrief(this.paths.output, md, now);
    const head = headline(this.store);
    const notified = {};
    if (this.settings.toast) notified.toast = await desktopToast(head);
    const hook = this.settings.webhook_url || process.env.NOTIFY_WEBHOOK_URL;
    if (hook) notified.webhook = await postWebhook(hook, head, md);
    this.store.addBrief({ at: now.toISOString(), file: path.relative(this.root, files.stamped), headline: head, notified });
    this.store.event("brief", `Queue empty: wrote output/DAILY_BRIEF.md. ${head.title}. ${head.body}`, { notified });
    this.lastFinish = { markdown: md, files, headline: head, notified };
    return this.lastFinish;
  }

  /** Headless run: scan, triage everything queued, write the brief, resolve. */
  async runOnce() {
    this.onceMode = true; this.reloadContext();
    this.watcher.scan();
    this.pump();
    const before = this.store.s.briefs.length;
    while ((!this.idle() && !this.halted) || this.active.size || this.finishing) await new Promise((r) => setTimeout(r, 250));
    if (this.halted) { this.onceMode = false; return { halted: this.halted }; }
    this.onceMode = false;
    if (this.store.briefDue()) return this.finish();
    return this.store.s.briefs.length > before ? this.lastFinish : null; // the completion hook may already have written it
  }

  retry(id) {
    const m = this.store.get(id);
    if (!m || !["failed", "needs_review"].includes(m.status)) return false;
    this.halted = null;
    this.store.update(id, { status: "queued", error: null });
    this.store.event("system", `${id} re-queued by you (tools skip work already done)${this.watching ? "" : "; it runs when you press Start"}.`, { message_id: id });
    this.pump();
    return true;
  }
}
