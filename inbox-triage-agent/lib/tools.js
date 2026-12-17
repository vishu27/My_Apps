// The agent's tools: schemas the model sees, and the code that runs them. Every guardrail lives here,
// so it holds whoever decides the action (Claude, or the demo rules):
//   - a tool can only touch the message being triaged (message_id must match)
//   - replies are DRAFTS for human review, one per message, to the original sender only - nothing is ever sent
//   - no replies to no-reply senders, and drafts for suspicious messages are discarded
//   - urgent items must get a task before the message is closed
//   - duplicates are linked, not re-created (same task title, or a similar open task from another message)
//   - proposed meeting slots must really be free; they become tentative holds on the calendar
//   - record_triage closes the message: nothing runs after it

import { parseLocal, isoDate, startOfDay } from "./util.js";
import { freeSlots, checkProposedSlot } from "./calendar.js";
import { searchBoard } from "./statusboard.js";

const CATEGORIES = ["urgent_issue", "meeting_request", "status_question", "action_request", "fyi", "suspicious", "other"];
const LEVELS = ["urgent", "high", "normal", "low"];
const nullable = (s) => ({ anyOf: [s, { type: "null" }] });
const obj = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const MID = { type: "string", description: "The id of the message being triaged (from <message id=...>)." };

export const TOOL_DEFS = [
  {
    name: "search_status_board",
    description: "Search the team's project status board (feature status, releases, incidents, who is on call). Use it before answering a status question so the reply is based on facts, never on guesses. Returns matching entries, or none.",
    strict: true,
    input_schema: obj({ query: { type: "string", description: "Keywords, e.g. 'guest checkout' or 'on call'." } }),
  },
  {
    name: "check_availability",
    description: "Find free meeting slots in Alex's calendar (working hours 09:00-17:30, Monday-Friday, local time). Use it for every meeting request before drafting a reply, then propose 2-3 of the returned slots. Slots already proposed to someone else are excluded.",
    strict: true,
    input_schema: obj({
      earliest_date: { type: "string", format: "date", description: "First day to consider (YYYY-MM-DD), today or later." },
      latest_date: { type: "string", format: "date", description: "Last day to consider (YYYY-MM-DD), at most 14 days after earliest_date." },
      duration_minutes: { type: "integer", description: "Meeting length in minutes (15-240)." },
      part_of_day: { type: "string", enum: ["any", "morning", "afternoon"], description: "Preferred part of the day, if the sender gave one." },
    }),
  },
  {
    name: "create_task",
    description: "Add a task to Alex's task list for work that someone must actually do (fix a bug, review a document, pay an invoice, complete training). Not for FYI items. Urgent issues always need a task. If a similar open task already exists (e.g. two customers reporting the same outage), the message is linked to it instead of creating a duplicate.",
    strict: true,
    input_schema: obj({
      message_id: MID,
      title: { type: "string", description: "Short imperative title, e.g. 'Investigate EU checkout 500 errors'." },
      priority: { type: "string", enum: LEVELS },
      due_date: nullable({ type: "string", format: "date", description: "YYYY-MM-DD if the message gives or implies a deadline, else null." }),
      details: { type: "string", description: "1-3 sentences: what to do and the key facts (ids, numbers, who asked)." },
      same_issue_as: nullable({ type: "string", description: "If an open task in the list you were given already covers this exact issue (e.g. a second customer reporting the same outage), its id (T-001): the message is linked to that task instead of creating a duplicate. Otherwise null." }),
    }),
  },
  {
    name: "draft_reply",
    description: "Write a reply to the sender of the message, saved as a DRAFT for Alex to review (it is never sent automatically). One draft per message. Use it when the sender is waiting on an answer: acknowledge incidents, answer status questions from the status board, propose meeting times from check_availability. Never promise anything Alex has not confirmed, and never include passwords or other secrets.",
    strict: true,
    input_schema: obj({
      message_id: MID,
      body: { type: "string", description: "The reply text, in Alex's voice, signed 'Alex'. Plain text, no subject line." },
      proposed_slots: {
        type: "array",
        description: "Meeting slots offered in the body, exactly as returned by check_availability; [] if none.",
        items: obj({ start: { type: "string", description: "YYYY-MM-DDTHH:MM" }, end: { type: "string", description: "YYYY-MM-DDTHH:MM" } }),
      },
    }),
  },
  {
    name: "archive_message",
    description: "Archive the message: it needs no reply and no further attention (newsletters, FYI announcements, automated notices already turned into a task, suspicious messages).",
    strict: true,
    input_schema: obj({ message_id: MID, reason: { type: "string", description: "One short sentence: why no further attention is needed." } }),
  },
  {
    name: "record_triage",
    description: "Finish the message: record its category, urgency and a one-line summary for the morning brief. Call it exactly once, as your LAST step, after the actions the message needs.",
    strict: true,
    input_schema: obj({
      message_id: MID,
      category: { type: "string", enum: CATEGORIES },
      urgency: { type: "string", enum: LEVELS },
      summary: { type: "string", description: "One line for the brief: who wants what, and what you did." },
    }),
  },
];

const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)));
const STOP = new Set(["the", "and", "for", "with", "from", "this", "that", "are", "our", "into", "about", "after", "before", "investigate", "fix", "review", "check", "reply", "respond", "task"]);
function overlap(a, b) { const B = words(b); let n = 0; for (const w of words(a)) if (B.has(w)) n++; return n; }
function similarity(a, b) { const A = words(a), B = words(b); if (!A.size || !B.size) return 0; let n = 0; for (const w of A) if (B.has(w)) n++; return n / Math.min(A.size, B.size); }
const NO_REPLY = /(^|[<\s.])(no-?reply|do-?not-?reply|newsletter|notifications?|mailer-daemon|ci|alerts?)@/i;

/**
 * ctx: { store, message, calendar: { events }, board, now, triaged: false, mode }
 * Returns { result } or { error } (errors go back to the model as is_error tool results so it can correct itself).
 */
export function executeTool(ctx, name, input) {
  const { store, message: m } = ctx;
  if (ctx.triaged) return { error: "This message is already closed (record_triage was called). Stop here." };
  if (input && typeof input === "object" && "message_id" in input && input.message_id !== m.id) {
    return { error: `You can only act on the message being triaged (${m.id}), not "${input.message_id}".` };
  }
  const tasksOf = () => store.tasks().filter((t) => t.sources.includes(m.id));
  const draftOf = () => store.drafts().find((d) => d.message_id === m.id && d.status !== "discarded");
  const today = startOfDay(ctx.now);

  switch (name) {
    case "search_status_board": {
      const q = String(input.query || "").trim();
      if (!q) return { error: "query is empty" };
      return { result: { query: q, matches: searchBoard(ctx.board, q) } };
    }

    case "check_availability": {
      const earliest = parseLocal(input.earliest_date), latest = parseLocal(input.latest_date);
      if (!earliest || !latest) return { error: "Dates must be YYYY-MM-DD." };
      const from = earliest < today ? today : earliest;
      if (latest < from) return { error: "latest_date is before earliest_date (or before today)." };
      if ((latest - from) / 86_400_000 > 14) return { error: "Search at most 14 days at a time." };
      const d = Number(input.duration_minutes);
      if (!Number.isInteger(d) || d < 15 || d > 240) return { error: "duration_minutes must be 15-240." };
      const slots = freeSlots({ events: ctx.calendar.events, holds: store.holds() }, { earliest: from, latest, duration: d, partOfDay: input.part_of_day }, ctx.now);
      return { result: { duration_minutes: d, free_slots: slots, note: slots.length ? "Times are local. Offer 2-3 of these." : "No free slot in this range: try a wider range or the other part of the day." } };
    }

    case "create_task": {
      // Explicit link chosen by the agent: same incident as an open task.
      if (input.same_issue_as) {
        const target = store.tasks().find((t) => t.id === input.same_issue_as);
        if (!target) return { error: `There is no task ${input.same_issue_as}. Use an id from the open-task list, or null.` };
        if (target.status !== "open") return { error: `${target.id} is already done: create a new task (same_issue_as null).` };
        if (!target.sources.includes(m.id)) target.sources.push(m.id);
        if (LEVELS.includes(input.priority) && LEVELS.indexOf(input.priority) < LEVELS.indexOf(target.priority)) target.priority = input.priority;
        store.action(m.id, { tool: "create_task", task_id: target.id, linked: true });
        store.save();
        return { result: { task_id: target.id, status: "linked_to_existing", existing_title: target.title } };
      }
      const title = String(input.title || "").trim();
      if (title.length < 4 || title.length > 140) return { error: "title must be 4-140 characters." };
      if (!LEVELS.includes(input.priority)) return { error: `priority must be one of ${LEVELS.join(", ")}.` };
      let due = null;
      if (input.due_date) {
        const d = parseLocal(input.due_date);
        if (!d) return { error: "due_date must be YYYY-MM-DD or null." };
        if (d < today) return { error: `due_date ${input.due_date} is in the past (today is ${isoDate(today)}).` };
        due = isoDate(d);
      }
      // Idempotency: the same task for the same message is returned, not created twice.
      const same = tasksOf().find((t) => t.title.toLowerCase() === title.toLowerCase());
      if (same) return { result: { task_id: same.id, status: "already_exists" } };
      if (tasksOf().length >= 3) return { error: "This message already has 3 tasks; that's enough." };
      // Race guard: with parallel workers, another message may have created a task for the same incident after
      // this agent read the open-task list. Ask once; the agent links it or confirms a new task.
      if (ctx.seenTasks && !ctx.dupChecked) {
        const fresh = store.tasks().filter((t) => t.status === "open" && !ctx.seenTasks.has(t.id) && !t.sources.includes(m.id) && overlap(t.title, title) >= 2);
        if (fresh.length) {
          ctx.dupChecked = true;
          return { error: `Possible duplicate: created while you were working: ${fresh.map((t) => `${t.id} "${t.title}" (from ${t.sources.join(", ")})`).join("; ")}. If it is the same issue, call create_task again with same_issue_as set to its id; if not, call create_task again unchanged.` };
        }
      }
      // De-duplication across messages: a similar OPEN task (same incident reported twice) gets this message linked.
      // (Skipped once the agent was asked about a possible duplicate and chose a new task: its decision stands.)
      const similar = !ctx.dupChecked && store.tasks().find((t) => t.status === "open" && !t.sources.includes(m.id) && similarity(t.title, title) >= 0.6);
      if (similar) {
        similar.sources.push(m.id);
        if (LEVELS.indexOf(input.priority) < LEVELS.indexOf(similar.priority)) similar.priority = input.priority;
        store.action(m.id, { tool: "create_task", task_id: similar.id, linked: true });
        store.save();
        return { result: { task_id: similar.id, status: "linked_to_existing", existing_title: similar.title, note: "A similar open task already exists; this message was added to it instead of creating a duplicate." } };
      }
      const t = store.addTask({ title, priority: input.priority, due, details: String(input.details || "").slice(0, 600), sources: [m.id] });
      store.action(m.id, { tool: "create_task", task_id: t.id });
      return { result: { task_id: t.id, status: "created" } };
    }

    case "draft_reply": {
      const body = String(input.body || "").trim();
      if (body.length < 20) return { error: "The reply is too short." };
      if (body.length > 4000) return { error: "Keep the reply under 4,000 characters." };
      if (NO_REPLY.test(m.from)) return { error: `${m.from} is an automated / no-reply address: don't draft a reply. Create a task or archive instead.` };
      const existing = draftOf();
      if (existing) return { error: `A draft for this message already exists (${existing.id}). Only one draft per message.` };
      // A credential is "password: X" / "password is X" right after the word; "the password reset email is stuck" is fine.
      if (/\b(pass(word|code)|pwd)\s*(is|:|=)\s*\S+/i.test(body)) return { error: "Drafts must never contain passwords or credentials." };
      const slots = Array.isArray(input.proposed_slots) ? input.proposed_slots : [];
      if (slots.length > 5) return { error: "Propose at most 5 slots." };
      for (const s of slots) {
        const err = checkProposedSlot({ events: ctx.calendar.events, holds: store.holds() }, s, ctx.now);
        if (err) return { error: err };
      }
      const draft = store.addDraft({ message_id: m.id, to: m.from, subject: /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`, channel: m.channel, body, proposed_slots: slots });
      for (const s of slots) store.addHold({ draft_id: draft.id, start: parseLocal(s.start).toISOString(), end: parseLocal(s.end).toISOString(), title: m.subject.slice(0, 60) });
      store.action(m.id, { tool: "draft_reply", draft_id: draft.id });
      store.save();
      return { result: { draft_id: draft.id, status: "saved_for_review", note: "Not sent. Alex reviews drafts before anything goes out." } };
    }

    case "archive_message": {
      if (m.archived) return { result: { status: "already_archived" } };
      const reason = String(input.reason || "").trim().slice(0, 300);
      if (!reason) return { error: "Give a reason." };
      m.archived = { reason, at: new Date().toISOString() };
      store.action(m.id, { tool: "archive_message", reason });
      store.save();
      return { result: { status: "archived" } };
    }

    case "record_triage": {
      if (!CATEGORIES.includes(input.category)) return { error: `category must be one of ${CATEGORIES.join(", ")}.` };
      if (!LEVELS.includes(input.urgency)) return { error: `urgency must be one of ${LEVELS.join(", ")}.` };
      const summary = String(input.summary || "").trim();
      if (summary.length < 5) return { error: "Write a one-line summary." };
      if ((input.urgency === "urgent" || input.category === "urgent_issue") && !tasksOf().length) {
        return { error: "Urgent items must have a task before they're closed: call create_task first." };
      }
      if (input.category === "suspicious") { // never answer a suspicious message, whatever was drafted
        const d = draftOf();
        if (d) { d.status = "discarded"; d.discard_reason = "Suspicious message: replies are blocked."; store.releaseHolds(d.id); }
      }
      Object.assign(m, { category: input.category, urgency: input.urgency, summary: summary.slice(0, 300) });
      ctx.triaged = true;
      store.action(m.id, { tool: "record_triage", category: input.category, urgency: input.urgency });
      store.save();
      return { result: { status: "closed" } };
    }

    default: return { error: `Unknown tool "${name}".` };
  }
}
