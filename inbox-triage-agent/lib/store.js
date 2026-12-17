// Persistent state: the message ledger (idempotency), tasks, drafts, holds, briefs and a live event log.
// Everything lives in state/state.json, written atomically after each change.
//
// Message status:  queued -> processing -> triaged | needs_review | failed
// A message id is accepted once. Seeing it again (same file re-dropped, or copied under a new name)
// is logged as a duplicate and never processed again.

import path from "node:path";
import { atomicWriteJson, readJson, isoDate } from "./util.js";

const EMPTY = () => ({ version: 1, messages: {}, order: [], tasks: [], drafts: [], holds: [], skipped: [], briefs: [], counters: { task: 0, draft: 0 }, lastBriefSeq: 0, processedSeq: 0 });

export class Store {
  constructor(dir) {
    this.file = path.join(dir, "state.json");
    this.s = { ...EMPTY(), ...readJson(this.file, EMPTY()) };
    this.events = []; this.eventSeq = 0;
    // A crash while a message was "processing" may have left some actions done: never redo it automatically.
    for (const m of Object.values(this.s.messages)) {
      if (m.status === "processing") { m.status = "needs_review"; m.error = "Interrupted while processing (app restarted). Check its actions, then retry if needed."; }
    }
    this.save();
  }
  save() { atomicWriteJson(this.file, this.s); }
  reset() { this.s = EMPTY(); this.events = []; this.save(); this.event("system", "State cleared."); }

  event(kind, text, extra = {}) {
    this.events.push({ seq: ++this.eventSeq, at: new Date().toISOString(), kind, text, ...extra });
    if (this.events.length > 500) this.events.shift();
  }

  // ---- messages
  get(id) { return this.s.messages[id]; }
  list() { return this.s.order.map((id) => this.s.messages[id]); }
  counts() {
    const c = { total: 0, queued: 0, processing: 0, triaged: 0, needs_review: 0, failed: 0 };
    for (const m of this.list()) { c.total++; c[m.status]++; }
    return c;
  }
  /** Returns "new" | "duplicate" | "conflict". */
  ingest(msg) {
    const old = this.s.messages[msg.id];
    if (old) return old.hash === msg.hash ? "duplicate" : "conflict";
    this.s.messages[msg.id] = { ...msg, status: "queued", attempts: 0, actions: [], trace: [], ingested_at: new Date().toISOString() };
    this.s.order.push(msg.id);
    this.save();
    return "new";
  }
  skip(entry) { this.s.skipped.push({ at: new Date().toISOString(), ...entry }); if (this.s.skipped.length > 200) this.s.skipped.shift(); this.save(); }
  update(id, patch) { Object.assign(this.s.messages[id], patch); this.save(); }
  trace(id, entry) { const m = this.s.messages[id]; m.trace.push({ at: new Date().toISOString(), ...entry }); if (m.trace.length > 80) m.trace.shift(); }
  action(id, entry) { this.s.messages[id].actions.push({ at: new Date().toISOString(), ...entry }); }
  markProcessed() { this.s.processedSeq++; }

  // ---- tasks
  tasks() { return this.s.tasks; }
  addTask(t) {
    const task = { id: `T-${String(++this.s.counters.task).padStart(3, "0")}`, status: "open", created_at: new Date().toISOString(), ...t };
    this.s.tasks.push(task); this.save();
    return task;
  }
  // ---- drafts (never sent: a human approves or discards them)
  drafts() { return this.s.drafts; }
  addDraft(d) {
    const draft = { id: `D-${String(++this.s.counters.draft).padStart(3, "0")}`, status: "pending_review", created_at: new Date().toISOString(), ...d };
    this.s.drafts.push(draft); this.save();
    return draft;
  }
  draft(id) { return this.s.drafts.find((d) => d.id === id); }
  // ---- calendar holds for proposed slots
  holds() { return this.s.holds.filter((h) => h.status !== "released").map((h) => ({ ...h, start: new Date(h.start), end: new Date(h.end), title: `Tentative: ${h.title}` })); }
  addHold(h) { this.s.holds.push({ status: "tentative", ...h }); }
  releaseHolds(draftId) { for (const h of this.s.holds) if (h.draft_id === draftId) h.status = "released"; }
  // ---- briefs
  addBrief(b) { this.s.briefs.push(b); this.s.lastBriefSeq = this.s.processedSeq; this.save(); }
  briefDue() { return this.s.processedSeq > this.s.lastBriefSeq; }
  today() { return isoDate(new Date()); }
}
