// Inbox watcher: scans inbox/ for *.json files. A file holds one message, an array of messages, or
// { "messages": [...] } (a JSON feed). Every message gets a stable id (its own, or a content hash) and is
// offered to the ledger, which accepts each id once.

import fs from "node:fs";
import path from "node:path";
import { sha1 } from "./util.js";

const CHANNELS = new Set(["email", "slack", "ticket"]);
const clip = (s, n) => String(s ?? "").slice(0, n);

export function normalize(raw, file, mtime) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "not an object" };
  const body = clip(raw.body ?? raw.text ?? "", 20_000);
  const from = clip(raw.from ?? raw.sender ?? raw.user ?? "", 200).trim();
  if (!from || !(body.trim() || String(raw.subject || "").trim())) return { error: "needs at least 'from' and a 'subject' or 'body'" };
  const channel = CHANNELS.has(raw.channel) ? raw.channel : raw.ticket_id ? "ticket" : "email";
  const subject = clip(raw.subject ?? (raw.ticket_id ? `Ticket ${raw.ticket_id}` : body.split("\n")[0]), 300).trim();
  const received = !Number.isNaN(Date.parse(raw.received)) ? new Date(raw.received).toISOString() : new Date(mtime).toISOString();
  const hash = sha1(JSON.stringify([channel, from, subject, body]));
  const rawId = raw.id == null ? "" : String(raw.id); // JSON ids may be numbers: tools compare strings
  const id = /^[A-Za-z0-9._-]{1,64}$/.test(rawId) ? rawId : `m-${hash.slice(0, 10)}`;
  const meta = [raw.ticket_id && `ticket ${raw.ticket_id}`, raw.priority && `priority ${raw.priority}`, raw.slack_channel && `Slack ${raw.slack_channel}`].filter(Boolean).join(", ");
  return { msg: { id, channel, from, to: clip(raw.to, 200), subject, body, received, meta, hash, file } };
}

export class Watcher {
  constructor(dir, store) { this.dir = dir; this.store = store; this.seen = new Map(); }

  /** Read new or changed files; returns the number of NEW messages queued. */
  scan() {
    fs.mkdirSync(this.dir, { recursive: true });
    let added = 0;
    const files = fs.readdirSync(this.dir).filter((f) => f.toLowerCase().endsWith(".json") && !/^[.~]/.test(f)).sort();
    for (const f of files) {
      const full = path.join(this.dir, f);
      let st;
      try { st = fs.statSync(full); } catch { continue; } // deleted between readdir and stat
      if (!st.isFile()) continue;
      const key = `${st.mtimeMs}:${st.size}`;
      if (this.seen.get(f) === key) continue; // unchanged since the last scan
      if (st.size > 2_000_000) { this.seen.set(f, key); this.store.skip({ file: f, reason: "file larger than 2 MB" }); this.store.event("warn", `${f}: skipped (larger than 2 MB)`); continue; }
      let data;
      try { data = JSON.parse(fs.readFileSync(full, "utf8").replace(/^﻿/, "")); }
      catch (err) {
        if (Date.now() - st.mtimeMs < 3000) continue; // probably still being written: look again next scan
        this.seen.set(f, key);
        this.store.skip({ file: f, reason: `not valid JSON (${err.message.slice(0, 80)})` });
        this.store.event("warn", `${f}: skipped, not valid JSON`);
        continue;
      }
      this.seen.set(f, key);
      const items = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [data];
      for (const [i, raw] of items.slice(0, 500).entries()) {
        const where = items.length > 1 ? `${f} #${i + 1}` : f;
        const { msg, error } = normalize(raw, f, st.mtimeMs);
        if (error) { this.store.skip({ file: where, reason: error }); this.store.event("warn", `${where}: skipped (${error})`); continue; }
        const r = this.store.ingest(msg);
        if (r === "new") { added++; this.store.event("ingest", `${msg.id} queued: ${msg.subject}`, { message_id: msg.id }); }
        else if (r === "duplicate" && this.store.get(msg.id).file === f) continue; // same file read again (e.g. after a restart)
        else if (r === "duplicate") { this.store.skip({ file: where, id: msg.id, reason: "duplicate: already processed or queued" }); this.store.event("dup", `${where}: ${msg.id} already seen, skipped (idempotency)`, { message_id: msg.id }); }
        else { this.store.skip({ file: where, id: msg.id, reason: "id reused with different content: kept the first version" }); this.store.event("warn", `${where}: id ${msg.id} reused with different content, skipped`, { message_id: msg.id }); }
      }
    }
    return added;
  }
}
