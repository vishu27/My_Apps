# Smart Meeting Notes & Action-Item Extractor (Challenge 01)

Paste messy meeting notes or upload a `.txt` file. Claude extracts **Key Decisions**, **Action Items** (owner, due date,
priority) and **Open Questions**. You can copy the result as Markdown in one click, or switch to an **Engineering Jira**
or **Executive Email** version.

Built with Node.js and the official Anthropic SDK (`@anthropic-ai/sdk`). Uses model `claude-opus-5-5`.

## Run

Requires Node.js 20 or later.

1. Get an Anthropic API key from https://platform.claude.com, then in PowerShell:
   ```powershell
   $env:ANTHROPIC_API_KEY = "sk-ant-..."
   ```
   (Or skip this and paste the key into the app's "API key" box.)
2. Install and start:
   ```powershell
   npm install
   npm start
   ```
   Or double-click `start.cmd`, which installs dependencies on first run and opens the browser.
3. Open http://localhost:8787 (set `PORT` to use a different port).

Without a key the app runs in a labelled **demo mode** that uses keyword heuristics instead of AI, so the UI can still be shown.

## Tested with the real API

Run on 2026-12-15 against `claude-opus-5-5` (AI mode, key from `ANTHROPIC_API_KEY`), sending
[`samples/client-call.txt`](samples/client-call.txt) with the meeting date set to 2026-12-15.

| Metric | Value |
|---|---|
| HTTP status | 200, `mode: "ai"` |
| Response time | 14.2 s |
| Tokens | 1,344 input, 1,466 output (943 of them thinking) |
| Approximate cost | $0.035 (at $4 / $20 per million input / output tokens) |

**Result: Acme Logistics Client Call**

> Acme raised slow fleet-page dashboard load times (>10s) as their top complaint; Raj will add an index and caching
> to fix it. The team also agreed to pilot Okta SSO with Acme in Q1, will send a revised seat quote, and moved the
> QBR to January.

**Key Decisions**
- Pilot SSO (Okta) with Acme in Q1.
- Move the QBR with Acme to January.

**Action Items**

| Task | Owner | Due | Priority |
|---|---|---|---|
| Add an index to the unindexed shipments query and implement caching to fix the slow load times on Acme's fleet page dashboard (currently >10s). | Raj | next Wed | high |
| Send Acme a revised quote for extra seats, addressing Bill's request for a discount at 200+ seats. | Sara | Monday | medium |
| Write up an incident report for last Tuesday's outage and share it with Acme. | Unassigned | Not specified | medium |
| Check internally whether Acme requires EU data residency and report back. | Hannah | Not specified | medium |

**Open Questions**
- Who on our side owns the Okta integration?
- Date discrepancy: the notes say the call was on 12 Dec, but the provided meeting date is 2026-12-15. Relative
  deadlines ('Monday', 'next Wed') were left unresolved until this is confirmed.

What this run shows:
- An item with no clear owner or deadline came back as `Unassigned` / `Not specified`, with nothing invented.
- An urgent, customer-facing problem was marked `high`; the rest stayed `medium`.
- The meeting date was deliberately left at the test date rather than the call date in the notes. The model flagged
  the mismatch as an open question instead of guessing dates for "Monday" and "next Wed". With the correct meeting
  date, those phrases are resolved to `YYYY-MM-DD`.

## Files

| File | Purpose |
|---|---|
| `server.js` | Local HTTP server (Node built-in `http`), Claude call through the SDK, JSON schema, validation, normalisation |
| `public/index.html` | UI: input, upload/drag-drop, results, format toggle, copy/download |
| `samples/client-call.txt` | Messy sample to try the upload with |
| `PROMPTS.md` | Key prompts and prompt-design notes |

## Edge cases handled

- Empty or too-short input
- Input over 200k characters is rejected, never silently truncated
- Uploads that aren't .txt, or are over 1 MB
- Files starting with a UTF-8 BOM
- Missing owner or date, shown highlighted as "Unassigned" / "Not specified"
- Relative dates ("Friday") resolved using the meeting date
- Invalid key, rate limits, connection failures, refusals and cut-off responses, each shown as a readable message
- `|` and line breaks escaped in Markdown tables, and all output HTML-escaped
- Repeated Ctrl+Enter sends only one request
- Starting a second copy while the port is in use prints a clear message instead of crashing
- Static files can't be read from outside `public/`, and the server listens on localhost only
