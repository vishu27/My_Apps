// Small shared helpers: errors, atomic JSON files, hashing, local dates and the {{date:+n}} template.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export class UserError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

// Write to a temp file, then rename over the target: a crash mid-write never leaves half a JSON file.
export function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  try { fs.renameSync(tmp, file); }
  catch { fs.writeFileSync(file, fs.readFileSync(tmp)); fs.rmSync(tmp, { force: true }); } // e.g. a virus scanner holds the target
}
export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (err) { if (err.code === "ENOENT") return fallback; throw err; }
}

export const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
const pad = (n) => String(n).padStart(2, "0");

// Local (machine time zone) date/time strings: the calendar and due dates are "your" local time.
export const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const isoMinute = (d) => `${isoDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
export function parseLocal(s) { // "2026-12-21" or "2026-12-21T10:30" as LOCAL time; null if invalid
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(String(s || ""));
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] && d.getHours() === +(m[4] || 0) ? d : null;
}
export const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const prettyDate = (d) => `${DAY[d.getDay()]} ${d.getDate()} ${MONTH[d.getMonth()]}`;
export const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
export const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

export function addBusinessDays(d, n) {
  const out = startOfDay(d);
  const step = n < 0 ? -1 : 1;
  let left = Math.abs(n);
  while (left > 0) { out.setDate(out.getDate() + step); if (out.getDay() !== 0 && out.getDay() !== 6) left--; }
  return out;
}

// Sample files say "{{date:+3}}" (3 business days from today) or "{{iso:-1}}" so the demo never goes stale.
export function fillDates(text, now = new Date()) {
  return String(text).replace(/\{\{(date|iso):([+-]?\d+)\}\}/g, (_, kind, n) => {
    const d = addBusinessDays(now, Number(n));
    return kind === "iso" ? isoDate(d) : prettyDate(d);
  });
}
