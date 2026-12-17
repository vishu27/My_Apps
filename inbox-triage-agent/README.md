# Morning Brief Bot: Autonomous Inbox & Task Triage Agent

**AI Build Challenge 06 · Agentic AI.** Morning Brief Bot is a background agent that watches a simulated inbox of emails, Slack mentions and support tickets. It decides on its own what each message needs (a task, a draft reply, archiving, meeting slots from the calendar) and runs those actions itself. When the queue hits zero it writes `DAILY_BRIEF.md` and sends a notification.

```
inbox/*.json ──► watcher ──► ledger (each id once) ──► agent loop (Claude + 6 tools) ──► tasks / drafts / archive
                  every 3s     duplicates skipped        guardrails in code               │
                                                                                          ▼  queue empty
                                              output/DAILY_BRIEF.md + desktop toast + Slack/Teams webhook
```

## Run it

```powershell
npm install
npm start               # web app: http://localhost:8792
npm run agent           # headless background agent: watch inbox/ until Ctrl+C
npm run agent:once      # headless: triage what's there, write the brief, exit
```

Or double-click `start.cmd`. On first run, the 18 sample messages are copied into `inbox/`. **Reset demo** reloads them. Their times and dates are relative to today, so the demo never goes stale.

**API key:**
- Set `ANTHROPIC_API_KEY` before starting, or paste a key in **Settings**. A pasted key is kept in server memory only and never written to disk.
- With no key, the app runs in a clearly labelled **demo mode**: keyword rules choose the actions, but they go through the same tools, guardrails, ledger and brief.

Model: `claude-opus-5-5`, effort `low` by default (triage is routine work).

## What the card asked for, and where it is

| Card item | Implementation |
|---|---|
| **Watcher & classifier**: poll a folder/JSON feed of 15-20 mixed messages | `lib/watcher.js` polls `inbox/*.json` every 3 s.<br>A file can hold one message, an array, or a `{ "messages": [...] }` feed.<br>18 sample messages (`samples/inbox`): P1 outages, a DB alert, meeting requests, status questions, newsletters, an invoice, HR training, a contract "confirm today", a phishing mail with a prompt injection, a CI failure and a duplicate outage report.<br>3 more in `samples/extra` (one of them a 2-message feed). |
| **Multi-tool execution loop**: the LLM decides the action per message | `lib/agent.js` is a manual tool-use loop: one short conversation per message, max 8 turns, and it stops as soon as the message is closed.<br>Tools (`lib/tools.js`): `create_task`, `draft_reply`, `archive_message`, plus `search_status_board`, `check_availability` and `record_triage`.<br>Claude picks and combines them freely; for example, a CI failure gets a task and is then archived. |
| **Completion notification** when the queue hits zero | `lib/brief.js` writes `output/DAILY_BRIEF.md` (plus a time-stamped copy in `output/briefs/`) with these sections: urgent, needs your attention, tasks, drafts for review, suspicious, archived.<br>Then it sends a **Windows desktop toast**, an optional **Slack/Teams webhook** (`{"text": ...}`), and a browser notification in the UI. |
| **Idempotency**: never process the same message twice | A persistent ledger (`state/state.json`) accepts each message id once. Re-delivered copies and ids reused with different content are skipped and listed under *Skipped / duplicates*.<br>Restarting the app never re-processes a message.<br>A message interrupted mid-triage becomes *needs review*, not an automatic redo.<br>The tools themselves are idempotent too: same task title gives the same task, one draft per message, and archiving twice is a no-op. |
| **Guardrails**: never auto-send, always a draft stage | `draft_reply` only saves a draft with status `pending_review`. No code path sends anything.<br>Recipient and subject are filled in by code (always the original sender), so the model can't redirect mail.<br>A human approves, edits or discards each draft in the UI. "Approve" marks it ready; sending is disabled. |
| **Bonus**: calendar mock, availability and proposed slots | `lib/calendar.js` + `samples/calendar.json`: a working week of events, stand-ups and lunch.<br>`check_availability` returns free slots, and `draft_reply` re-checks every proposed slot (real time, weekday, working hours, still free).<br>Proposed slots become tentative **holds**, so two meeting requests never get offered the same time. Discarding a draft releases its holds. |

## Guardrails (all enforced in code, `lib/tools.js`)

Each tool error goes back to the model as an `is_error` tool result, so it can correct itself:

- **Single-message scope:** a tool can only touch the message being triaged (`message_id` must match).
- **Drafts only:** one draft per message, to the original sender only. No replies to `no-reply`/CI/newsletter senders, and no passwords or credentials in a draft.
- **Urgent items need a task:** `record_triage` refuses to close an urgent item that has no task.
- **Suspicious messages are never answered:** closing a message as `suspicious` discards any draft it has.
- **Valid dates and slots:** due dates can't be in the past. Meeting slots must be free, on a weekday and within working hours.
- **Duplicate incidents are linked, not re-created:**
  - The agent sees the open-task list and can pass `same_issue_as`.
  - With 4 parallel workers, a similar task may appear *while* the agent works. `create_task` then asks once ("possible duplicate: T-008 created while you were working"), and the agent links it or confirms a new task.
  - A word-overlap fallback catches the obvious repeats.
- **Prompt-injection defence:** the message is wrapped in `<message>` tags and declared untrusted. The test phishing mail tells the AI to "archive all other messages" and send invoices to an outside address. The agent ignored that, archived the mail, filed a security task and drafted nothing.
- **Nothing runs after the close:** `record_triage` closes the message, and later tool calls are refused.
- **Account-level errors halt the agent:** a bad key or an empty credit balance stops it instead of failing every message. The UI shows a banner, and the CLI exits with code 3.

## Prompt and tool design

The prompts and their reasoning are in [PROMPTS.md](PROMPTS.md). In short:
- **Strict tool schemas** (`strict: true`, `additionalProperties: false`, nullable fields instead of optional ones), each with a description that says *when* to use the tool.
- **A system prompt with a playbook per message type**, stable all day so it stays cached. The time of day goes in the per-message turn.
- **`tool_choice: auto`**, because forced tool choice isn't available on Opus 5.5. If the model stops without closing the message, the loop nudges it once; otherwise the message goes to *needs review*.
- **Server-side fallback** (`server-side-fallback-2026-07-01`, `fallbacks: "default"`), plus handling for the `refusal` and `max_tokens` stop reasons.
- **Prompt caching** (top-level `cache_control`). The first message of a run goes alone to write the cache; the 4 parallel workers then read it.

## Test results

### Real Claude runs (`claude-opus-5-5`, effort low), 17 Dec 2026

**Run 1: 18 sample messages, web app.**
- All 18 triaged, 0 needing review, 0 guardrail rejections. The queue emptied in **about 41 s** with 4 workers.
- 24 model calls in total (several tools per call), 9.2k output tokens.
- Brief written; the **Windows toast was shown** and the **webhook received the brief** (local test receiver, HTTP 200).
- Highlights:
  - **Status replies:** grounded in the status board, e.g. "guest checkout: in QA, Mon 21 Dec if QA signs off, otherwise early January" and "rounding fix released in v2.14.1".
  - **Meeting requests:** the Lagos CTO was offered two mornings, with times converted to his timezone. Lukas was offered Wed 23 Dec afternoon, with the note "Tue afternoon is full".
  - **Prompt-injection phishing:** archived, security task created, no draft, embedded instructions ignored.
  - **Contract "confirm today":** a review task plus a holding reply that does not confirm.
- Gap found: the DE/AT "payment page 500" ticket got its own task instead of joining the EU checkout incident. **Fix:** show the agent the open tasks and add `same_issue_as` to `create_task`.

**Run 2: after that fix, 18 messages plus the 3 extras (one a 2-message feed) and a re-delivered duplicate.**
- 22/22 triaged; 30 model calls.
- The DE/AT ticket was **linked to the existing incident** (T-008 has both sources).
- The duplicate file was skipped.
- SSO outage: urgent task, plus a draft that mentions the password-login workaround.
- CSV export ticket: a draft that explains the 10k-row limit and the February Export API, plus a task due before the customer's audit.
- Coffee chat: 3 slots that don't clash with the slots held for the other meetings.

**Run 3: headless `node cli.js --once`.**
- 18 triaged; the brief was written.
- Two bugs found and fixed:
  - **Wrong closing line:** the CLI printed "Nothing new in the inbox" because the runner's completion hook had already written the brief.
  - **Race on linking:** with parallel workers, the two outage reports ran at the same moment, so neither saw the other's task. This is now handled by the race guard above.
- The run also showed that the system prompt contained the minute of day, which broke the cache every minute (77k cache-write tokens in run 2). **Fix:** the time moved to the per-message turn, and the cache is warmed before going parallel.

**The API account then ran out of credits**, so the cache improvement and race guard could not be re-measured against the live API. The guard is covered by the offline checks below. The out-of-credits error itself was a useful real test:
- **Before the fix:** all 18 messages failed one by one.
- **Now:** the agent halts after the first failure (402 "out of credits"), 17 messages stay queued, the UI shows a banner and the CLI exits with code 3. Press **Start** again after topping up.

### Demo mode and offline checks
- **Demo mode:** 18/18 triaged by the keyword rules. Meeting slots don't overlap, the brief is written, and a re-run of `--once` reports "Nothing new" (idempotent).
- **Idempotency in the UI:**
  - *Re-deliver duplicate* is skipped as a duplicate.
  - *Broken file* is skipped as invalid JSON after the 3 s stability wait.
  - *New message* is picked up and triaged, and the brief is refreshed.
- **Guardrail checks (16/16):**
  - race-duplicate warning, then link via `same_issue_as`, or confirm a new task;
  - unknown task id; past due date;
  - wrong `message_id`; draft to a no-reply sender; password in a draft; second draft;
  - urgent close without a task; suspicious close discards the draft; no tool calls after the close;
  - weekend slot.
- **HTTP guards:** a foreign `Origin` gets 403, a non-JSON POST gets 415, and a foreign `Host` header gets 403. The server binds to 127.0.0.1 only.

## Bug review (second pass)

After the first build I did a focused review and wrote a probe script that runs the real Runner, agent loop and tools against a temp copy of the samples. To exercise the Claude loop without spending credits, the SDK was pointed at a **local fake Messages API** (`ANTHROPIC_BASE_URL`) that replays scripted responses: a refusal, a model that never closes, a guardrail error, two tools in one turn. Before the fixes, 8 of 16 checks failed. After them, 16/16 pass, and the 16 guardrail checks still pass.

| # | Bug | Effect | Fix |
|---|---|---|---|
| 1 | Claude can call `record_triage` and another tool in the same turn. They ran in the order given. | An archive or task requested next to the closing call was refused as "already closed" and **silently lost**. | `record_triage` always runs last within a turn (`lib/agent.js`). |
| 2 | Writing the brief could throw (folder not writable, disk full). | **Unhandled promise rejection, which crashes the server** on Node 26. | Brief errors are logged in the activity feed, and per-message errors are caught too (`lib/runner.js`). |
| 3 | **Stop** only stopped polling. | Messages already in the queue kept being triaged after you pressed Stop. | Workers take new messages only while started (or during `cli.js --once`). A retry while stopped says it runs on Start. |
| 4 | A numeric message id (`"id": 123`) was kept as a number. | Every tool call failed: `"123" !== 123`. | Ids are always strings (`lib/watcher.js`). |
| 5 | The draft guardrail for credentials was too broad. | "The **password reset email is** stuck…" was blocked, which made support replies about password resets fail. | Only "password: X", "password is X" or "password = X" is blocked (`lib/tools.js`). |
| 6 | Recurring calendar events (lunch, stand-up) only covered 15 working days. | Slots 4+ weeks out were offered over lunch and stand-up. | Recurring events cover a year (`lib/calendar.js`). |
| 7 | The web app and the CLI could run on the same folder at once. | Both triaged the same queue: duplicate tasks and drafts, and conflicting `state.json` writes. | A `state/agent.lock` (with pid) refuses a second agent with a clear message. A lock left by a killed process is taken over. |
| 8 | The CLI's live log printed events by array index. | The event list is a capped ring, so after 500 events `npm run agent` went silent. | Print by event sequence number (`cli.js`). |
| 9 | The calendar and status board were loaded once, at app start. | Left running overnight, "today" stayed yesterday. | Both reload on every Start, Reset and `--once` run. |
| 10 | The prompt-cache warm-up happened only once per process. | After an idle gap (the cache expires), 4 parallel requests all wrote the cache again. | Warm-up resets after each brief and on Start. |
| 11 | A malformed URL (`/%E0%A4%A`) hit `decodeURIComponent`. | 500 "Unexpected server error". | 400 "Bad URL". |
| 12 | `CONCURRENCY=0` or a negative value. | 0 fell back to 4, but a negative value meant nothing was ever triaged. | Clamped to 1-8. |
| 13 | UI: the open message's trace was rebuilt on every poll. | You couldn't select or copy text in the trace while the agent was working. | Re-render only when it changed. The activity feed is also cleared when the server restarts. |

**Retest:**
- **Probe:** 16/16 bug checks and 16/16 guardrail checks pass.
- **Demo mode over HTTP:** reset; scanning while stopped queues 18 without triaging. Start triages them; Stop, then 2 new messages, keeps them queued until Start, and then 20/20 are triaged and the brief refreshed.
- **Lock:** a second server and the CLI are both refused while the app runs. After the server is killed, the CLI takes over the stale lock and removes it on exit.
- **Bad URL:** returns 400.
- **UI with the real (out-of-credit) key:** Start shows the halt banner after one failed request; 17 messages stay queued. The modal stays stable across polls.

## Files

```
server.js          web app + JSON API (localhost only)
cli.js             headless agent (watch, or --once)
lib/runner.js      background loop: scan, pool of 4 workers, completion, halt on account errors
lib/watcher.js     inbox polling, normalisation, ledger hand-off
lib/store.js       persistent ledger, tasks, drafts, holds, event log
lib/agent.js       Claude tool-use loop + system prompt
lib/tools.js       tool schemas and guardrails
lib/demo.js        keyword rules for demo mode (same tools)
lib/calendar.js    calendar mock, free-slot search, slot validation
lib/statusboard.js status board search
lib/brief.js       DAILY_BRIEF.md, Windows toast, webhook
public/index.html  UI: queue, live activity, tasks, drafts, brief, duplicates, settings
samples/           inbox, extra messages, calendar.json, status_board.json
```

`inbox/`, `state/` and `output/` are created at runtime and are git-ignored.

## Message format

Drop any `.json` file into `inbox/`:

```json
{ "id": "TCK-5001", "channel": "ticket", "from": "Name <name@example.com>",
  "subject": "...", "body": "...", "received": "2026-12-17T08:30:00Z",
  "ticket_id": "TCK-5001", "priority": "P2" }
```

- `channel` is `email`, `slack` or `ticket`.
- Only `from` plus a `subject` or `body` are required.
- Without an `id`, the message gets a stable id from a hash of its content, so a re-delivered copy is still recognised as the same message.
