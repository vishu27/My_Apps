// Completion: when the queue hits zero, write DAILY_BRIEF.md (built from the ledger in code: every task,
// draft and urgent item is listed, nothing is paraphrased away) and send the notifications.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { prettyDate, hhmm, isoDate } from "./util.js";

const PRI = { urgent: 0, high: 1, normal: 2, low: 3 };
const ICON = { email: "✉️", slack: "💬", ticket: "🎫" };
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
const who = (from) => String(from).replace(/\s*<[^>]+>/, "").trim() || from;

export function renderBrief(store, now = new Date()) {
  const msgs = store.list();
  const done = msgs.filter((m) => m.status === "triaged");
  const attention = msgs.filter((m) => m.status === "needs_review" || m.status === "failed");
  const urgent = done.filter((m) => m.urgency === "urgent" || m.category === "urgent_issue");
  const tasks = store.tasks().filter((t) => t.status === "open").sort((a, b) => PRI[a.priority] - PRI[b.priority] || String(a.due || "9").localeCompare(String(b.due || "9")));
  const drafts = store.drafts().filter((d) => d.status === "pending_review");
  const archived = done.filter((m) => m.archived);
  const suspicious = done.filter((m) => m.category === "suspicious");
  const ref = (id) => { const m = store.get(id); return m ? `${ICON[m.channel] || ""} ${who(m.from)}: "${m.subject}"` : id; };

  const L = [];
  L.push(`# Daily Brief - ${prettyDate(now)} ${now.getFullYear()}`, "");
  L.push(`Generated ${hhmm(now)} by Morning Brief Bot. **${done.length} messages triaged**: ${urgent.length} urgent, ${tasks.length} open tasks, ${drafts.length} drafts waiting for your review, ${archived.length} archived${attention.length ? `, **${attention.length} need you**` : ""}.`, "");
  if (urgent.length) {
    L.push("## 🔴 Urgent", "");
    for (const m of urgent) {
      const t = store.tasks().filter((x) => x.sources.includes(m.id)).map((x) => x.id).join(", ");
      L.push(`- **${m.summary}** - ${ref(m.id)}${t ? ` → ${t}` : ""}`);
    }
    L.push("");
  }
  if (attention.length) {
    L.push("## ⚠️ Needs your attention", "", "The agent did not finish these; nothing was retried automatically.", "");
    for (const m of attention) L.push(`- ${ref(m.id)} - ${m.error || m.status}`);
    L.push("");
  }
  L.push("## ✅ Tasks", "");
  if (tasks.length) {
    L.push("| ID | Priority | Task | Due | From |", "|---|---|---|---|---|");
    for (const t of tasks) L.push(`| ${t.id} | ${t.priority} | ${cell(t.title)} | ${t.due ? prettyDate(new Date(`${t.due}T00:00`)) : "-"} | ${cell(t.sources.map((s) => who(store.get(s)?.from || s)).join(", "))}${t.sources.length > 1 ? ` (${t.sources.length} reports)` : ""} |`);
  } else L.push("_No new tasks._");
  L.push("");
  L.push("## ✉️ Drafts for review", "", "Nothing has been sent. Review, edit and approve each draft in the app.", "");
  if (drafts.length) {
    for (const d of drafts) {
      L.push(`### ${d.id} → ${who(d.to)}: ${d.subject}`, "");
      L.push(...d.body.split("\n").map((l) => `> ${l}`));
      if (d.proposed_slots?.length) L.push("", `Proposed slots (held as tentative): ${d.proposed_slots.map((s) => `${prettyDate(new Date(s.start))} ${s.start.slice(11)}-${s.end.slice(11)}`).join("; ")}`);
      L.push("");
    }
  } else L.push("_No drafts._", "");
  if (suspicious.length) {
    L.push("## 🛡️ Suspicious messages", "");
    for (const m of suspicious) L.push(`- ${ref(m.id)} - ${m.summary}`);
    L.push("");
  }
  L.push("## 🗂️ Archived", "");
  if (archived.length) for (const m of archived) L.push(`- ${ref(m.id)} - ${m.archived.reason}`);
  else L.push("_Nothing archived._");
  L.push("");
  const skipped = store.s.skipped.filter((s) => /duplicate|reused/.test(s.reason));
  if (skipped.length) L.push(`_${skipped.length} duplicate message${skipped.length > 1 ? "s were" : " was"} skipped (never processed twice)._`, "");
  return L.join("\n");
}

export function writeBrief(outDir, markdown, now = new Date()) {
  fs.mkdirSync(path.join(outDir, "briefs"), { recursive: true });
  const main = path.join(outDir, "DAILY_BRIEF.md");
  const stamped = path.join(outDir, "briefs", `DAILY_BRIEF-${isoDate(now)}-${hhmm(now).replace(":", "")}.md`);
  fs.writeFileSync(main, markdown);
  fs.writeFileSync(stamped, markdown);
  return { main, stamped };
}

export function headline(store) {
  const msgs = store.list().filter((m) => m.status === "triaged");
  const urgent = msgs.filter((m) => m.urgency === "urgent" || m.category === "urgent_issue").length;
  const drafts = store.drafts().filter((d) => d.status === "pending_review").length;
  const attention = store.list().filter((m) => m.status === "needs_review" || m.status === "failed").length;
  return { title: urgent ? `Inbox zero - ${urgent} urgent item${urgent > 1 ? "s" : ""}` : "Inbox zero", body: `${msgs.length} triaged, ${store.tasks().filter((t) => t.status === "open").length} tasks, ${drafts} drafts to review${attention ? `, ${attention} need you` : ""}.` };
}

// Windows desktop notification via PowerShell's toast API. Text goes in through environment variables
// (never spliced into the script), and the child gets no API key.
export function desktopToast({ title, body }) {
  if (process.platform !== "win32") return Promise.resolve({ ok: false, detail: "desktop toast is Windows-only (the UI also shows a browser notification)" });
  const script = [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
    "$x = $t.GetElementsByTagName('text')",
    "$x.Item(0).AppendChild($t.CreateTextNode($env:MBB_TITLE)) | Out-Null",
    "$x.Item(1).AppendChild($t.CreateTextNode($env:MBB_BODY)) | Out-Null",
    "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($t))",
  ].join("; ");
  const env = { ...process.env, MBB_TITLE: title.slice(0, 120), MBB_BODY: body.slice(0, 240) };
  delete env.ANTHROPIC_API_KEY;
  return new Promise((resolve) => {
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { env, windowsHide: true });
    let err = "";
    p.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => { p.kill(); resolve({ ok: false, detail: "timed out" }); }, 15_000);
    p.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, detail: e.message }); });
    p.on("close", (code) => { clearTimeout(timer); resolve(code === 0 && !err.trim() ? { ok: true, detail: "shown" } : { ok: false, detail: err.trim().split("\n")[0] || `exit ${code}` }); });
  });
}

// Slack / Teams-style incoming webhook: POST {"text": "..."}.
export async function postWebhook(url, { title, body }, markdown) {
  let u;
  try { u = new URL(url); } catch { return { ok: false, detail: "invalid URL" }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, detail: "only http(s) webhooks" };
  try {
    const res = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `*${title}*\n${body}\n\n${markdown.slice(0, 3500)}` }), signal: AbortSignal.timeout(8000) });
    return { ok: res.ok, detail: `HTTP ${res.status}` };
  } catch (err) { return { ok: false, detail: err.name === "TimeoutError" ? "timed out" : err.message }; }
}
