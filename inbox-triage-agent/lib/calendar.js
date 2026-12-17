// Calendar mock (the card's bonus): your busy events, relative to today, plus tentative holds for slots
// the agent has proposed in drafts, so two meeting requests never get offered the same time.

import { readJson, addBusinessDays, startOfDay, parseLocal, isoMinute, prettyDate, hhmm } from "./util.js";

export const WORK = { start: 9 * 60, end: 17 * 60 + 30 }; // 09:00-17:30, Mon-Fri
const STEP = 30;

export function loadCalendar(file, now = new Date()) {
  const raw = readJson(file, { events: [] });
  const events = [];
  for (const e of raw.events || []) {
    // Recurring events cover a year of working days, so slots far ahead still respect lunch and stand-up.
    const days = e.every_weekday ? Array.from({ length: 260 }, (_, i) => i) : [e.business_day ?? 0];
    for (const bd of days) {
      const day = addBusinessDays(now, bd);
      const at = (t) => { const [h, m] = t.split(":").map(Number); const d = new Date(day); d.setHours(h, m, 0, 0); return d; };
      events.push({ title: e.title, start: at(e.start), end: at(e.end) });
    }
  }
  return events.sort((a, b) => a.start - b.start);
}

const overlaps = (s, e, list) => list.some((x) => s < x.end && e > x.start);

/** Free slots between two dates (inclusive), at most 2 per day and `limit` in total, spread over days. */
export function freeSlots({ events, holds }, { earliest, latest, duration, partOfDay = "any", limit = 6 }, now = new Date()) {
  const busy = [...events, ...holds];
  const out = [];
  const minStart = new Date(now.getTime() + 2 * 3600_000); // nothing in the next two hours
  for (let day = startOfDay(earliest); day <= latest && out.length < limit; day.setDate(day.getDate() + 1)) {
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    const from = partOfDay === "afternoon" ? 13 * 60 : WORK.start;
    const to = partOfDay === "morning" ? 12 * 60 : WORK.end;
    let perDay = 0;
    for (let m = from; m + duration <= to && perDay < 2 && out.length < limit; m += STEP) {
      const s = new Date(day); s.setHours(0, m, 0, 0);
      const e = new Date(s.getTime() + duration * 60_000);
      if (s < minStart || overlaps(s, e, busy)) continue;
      out.push(slot(s, e));
      perDay++;
      m += 90; // spread the two picks of a day apart
    }
  }
  return out;
}

export const slot = (s, e) => ({ start: isoMinute(s), end: isoMinute(e), label: `${prettyDate(s)}, ${hhmm(s)}-${hhmm(e)}` });

/** Validate a slot the model wants to propose: real times, working hours, weekday, still free. Returns an error string or null. */
export function checkProposedSlot({ events, holds }, p, now = new Date()) {
  const s = parseLocal(p.start), e = parseLocal(p.end);
  if (!s || !e) return `"${p.start}" / "${p.end}" must be local times like 2026-12-21T10:00`;
  if (e <= s) return `slot ${p.start} ends before it starts`;
  if (s < now) return `slot ${p.start} is in the past`;
  if (s.getDay() === 0 || s.getDay() === 6) return `slot ${p.start} is on a weekend`;
  const sm = s.getHours() * 60 + s.getMinutes(), em = e.getHours() * 60 + e.getMinutes();
  if (s.toDateString() !== e.toDateString() || sm < WORK.start || em > WORK.end) return `slot ${p.start} is outside working hours (09:00-17:30)`;
  const clash = [...events, ...holds].find((x) => s < x.end && e > x.start);
  if (clash) return `slot ${p.start} clashes with "${clash.title}" - call check_availability for free times`;
  return null;
}
