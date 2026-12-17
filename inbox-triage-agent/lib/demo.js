// Demo mode (no API key): keyword rules decide the actions, but they run through the SAME executeTool
// as Claude does, so every guardrail, the ledger and the brief behave exactly as in AI mode.

import { executeTool } from "./tools.js";
import { briefOf } from "./agent.js";
import { isoDate, addBusinessDays, MONTH, startOfDay } from "./util.js";

const firstName = (from) => (String(from).match(/^"?([A-Za-zÀ-ÿ'-]+)/) || [, "there"])[1];

function dueFrom(text, now) {
  const m = text.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i);
  if (!m) return null;
  const d = new Date(now.getFullYear(), MONTH.findIndex((x) => x.toLowerCase() === m[2].slice(0, 3).toLowerCase()), Number(m[1]));
  if (d < startOfDay(now)) d.setFullYear(d.getFullYear() + 1);
  return isoDate(d);
}

export function triageDemo(ctx) {
  const { message: m, store, now } = ctx;
  const text = `${m.subject}\n${m.body}`.toLowerCase();
  const id = m.id;
  const call = (tool, input) => {
    const out = executeTool(ctx, tool, input);
    store.trace(id, { kind: "tool", tool, input, ...(out.error ? { error: out.error } : { result: out.result }) });
    store.event("tool", `${id} → ${tool}${out.error ? " ✗" : ""}`, { message_id: id, tool, error: out.error || null, brief: briefOf(tool, input, out) });
    return out;
  };
  const hi = `Hi ${firstName(m.from)},\n\n`;
  const sign = "\n\nBest,\nAlex";
  const subj = m.subject.replace(/^(re|fwd?):\s*/i, "").slice(0, 70);

  if (/(username and|your) password so|verify your (account|mailbox)|mailbox (will be )?suspended|gift card|wire transfer/.test(text)) {
    call("archive_message", { message_id: id, reason: "Looks like phishing (asks for credentials under time pressure)." });
    call("create_task", { message_id: id, title: `Report phishing attempt to security: ${subj}`, priority: "high", due_date: null, details: `Sender: ${m.from}. Do not reply or click links.` });
    return close("suspicious", "high", `Phishing attempt from ${m.from} archived and flagged for security.`);
  }
  if (/(build|tests?) (failed|failing)|failed on main|nightly build/.test(text)) {
    call("create_task", { message_id: id, title: `Fix failing build: ${subj}`, priority: "high", due_date: null, details: m.body.slice(0, 200) });
    call("archive_message", { message_id: id, reason: "Automated CI notice, tracked as a task." });
    return close("action_request", "high", `CI failure turned into a task.`);
  }
  if (/\b500\b|outage|is down|internal server error|cpu at|p1\b|sev ?1|lagging|can't log in|login (is )?broken/.test(text)) {
    const t = call("create_task", { message_id: id, title: `Investigate: ${subj}`, priority: "urgent", due_date: isoDate(now), details: m.body.slice(0, 200) });
    call("draft_reply", { message_id: id, proposed_slots: [], body: `${hi}Thanks for flagging this - we're on it and treating it as urgent. I'll update you as soon as we know more.${sign}` });
    return close("urgent_issue", "urgent", `Urgent: ${subj} (${t.result?.task_id || "task"}).`);
  }
  if (/\b(meet|meeting|call|catch up|catch-up|sync|planning|sit down|chat|walk through)\b|\b\d{2,3} ?min/.test(text) && /\?|can we|could we|would you|are you free|availability|if you have time/.test(text)) {
    const dur = Number((text.match(/(\d{2,3})\s*(?:min|minutes)/) || [])[1]) || (/\b(an|1|one) hour\b|60 ?min/.test(text) ? 60 : 30);
    const part = /morning/.test(text) ? "morning" : /afternoon/.test(text) ? "afternoon" : "any";
    const av = call("check_availability", { earliest_date: isoDate(addBusinessDays(now, 1)), latest_date: isoDate(addBusinessDays(now, 6)), duration_minutes: Math.min(240, Math.max(15, dur)), part_of_day: part });
    const slots = (av.result?.free_slots || []).slice(0, 3);
    const list = slots.map((s) => `- ${s.label}`).join("\n");
    call("draft_reply", { message_id: id, proposed_slots: slots.map(({ start, end }) => ({ start, end })), body: `${hi}Happy to meet. Would one of these work for you?\n${list}\n\nI'll send an invite once you pick one.${sign}` });
    return close("meeting_request", "normal", `Meeting request from ${firstName(m.from)}: ${slots.length} slots proposed in a draft.`);
  }
  if (/where are we|status|\beta\b|shipped|go out|released|update on/.test(text)) {
    const q = subj.replace(/where are we on|status|update|\?/gi, " ").trim() || subj;
    const found = call("search_status_board", { query: q }).result?.matches || [];
    if (found.length) {
      call("draft_reply", { message_id: id, proposed_slots: [], body: `${hi}Quick update on ${found[0].topic}: ${found[0].status}. ${found[0].details}${sign}` });
    } else {
      call("create_task", { message_id: id, title: `Find out status for ${firstName(m.from)}: ${subj}`, priority: "normal", due_date: null, details: m.body.slice(0, 200) });
      call("draft_reply", { message_id: id, proposed_slots: [], body: `${hi}Good question - I'll check with the team and get back to you today.${sign}` });
    }
    return close("status_question", "normal", `Status question from ${firstName(m.from)} answered in a draft.`);
  }
  if (/feature request|would love to see|on your radar/.test(text)) {
    const found = call("search_status_board", { query: subj.replace(/feature request:?/i, "") }).result?.matches || [];
    call("draft_reply", { message_id: id, proposed_slots: [], body: `${hi}Thanks for the suggestion - I've passed it to the product team.${found.length ? ` Current status: ${found[0].status}. ${found[0].details}` : ""}${sign}` });
    return close("other", "low", `Feature request from ${firstName(m.from)}, acknowledged in a draft.`);
  }
  if (/newsletter|unsubscribe|recap|no action needed|digest|fyi|deployed .*staging/.test(text)) {
    call("archive_message", { message_id: id, reason: "FYI / newsletter, no action needed." });
    return close("fyi", "low", `FYI: ${subj}`);
  }
  if (/invoice|due|deadline|complete|review|confirm|approve|reply with|reply in the thread|order by|can someone help|never arrives/.test(text)) {
    const due = dueFrom(`${m.subject} ${m.body}`, now);
    call("create_task", { message_id: id, title: subj, priority: /today|asap|urgent/.test(text) ? "high" : "normal", due_date: due, details: m.body.slice(0, 200) });
    if (/confirm|let me know|reply|order/.test(text)) call("draft_reply", { message_id: id, proposed_slots: [], body: `${hi}Thanks - noted. I'll look at this and get back to you${due ? ` before ${due}` : " shortly"}.${sign}` });
    return close("action_request", /today|asap/.test(text) ? "high" : "normal", `Action for Alex: ${subj}${due ? ` (due ${due})` : ""}.`);
  }
  call("archive_message", { message_id: id, reason: "No action identified by the demo rules." });
  return close("other", "low", subj);

  function close(category, urgency, summary) {
    call("record_triage", { message_id: id, category, urgency, summary });
    return { ok: ctx.triaged, usage: null };
  }
}
