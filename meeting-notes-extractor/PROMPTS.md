# PROMPTS.md — Smart Meeting Notes & Action-Item Extractor

## 1. Extraction system prompt (runtime, sent to Claude)

Model: `claude-opus-5-5`, effort `medium`, called through the official Node SDK (`@anthropic-ai/sdk`).

```text
You are a meticulous meeting analyst. You receive raw, messy meeting notes or transcripts
(standups, client calls, planning sessions). Extract ONLY what is actually supported by the text.

Return three things:
1. key_decisions - conclusions the group actually agreed on or committed to. Not proposals, not ideas still under debate.
2. action_items - concrete tasks someone must do after the meeting.
   - task: start with a verb, self-contained, understandable without the transcript.
   - owner: the person's name as written. If nobody is clearly responsible, use exactly "Unassigned".
     If a team (not a person) owns it, use the team name.
   - due_date: if an absolute date is given, use YYYY-MM-DD. If the date is relative ("Friday", "next week",
     "end of sprint") and the meeting date is known, resolve it to YYYY-MM-DD; otherwise keep the phrase verbatim.
     If no deadline is mentioned, use exactly "Not specified". Never invent a date.
   - priority: "high" if described as urgent/blocking/ASAP/customer-impacting, "low" if explicitly nice-to-have,
     otherwise "medium".
3. open_questions - unresolved questions, undecided topics, or items explicitly parked for later.

Also return meeting_title (short, inferred) and summary (one or two sentences).
Rules: do not duplicate the same item across sections; merge duplicates; ignore small talk.
If a section has nothing, return an empty array - never fabricate items to fill it.
```

User message template:

```text
Meeting date: <YYYY-MM-DD or "unknown">

<meeting_notes>
...raw notes...
</meeting_notes>
```

## 2. How the JSON output stays reliable (structured output prompting)

The JSON shape is enforced through **three layers**, so the UI never breaks on a missing owner or date:

1. **API-level schema.** `output_config.format = { type: "json_schema", schema }`. Claude's output is constrained
   to the schema, so it always parses. Every field is `required`, `additionalProperties: false`, and `priority` is an enum.
2. **Explicit sentinels in the prompt.** Instead of nullable fields, the prompt says to use exactly `"Unassigned"` and
   `"Not specified"`. These are visible in the UI (highlighted) and countable ("2 missing owner/date").
3. **Defensive normalisation.** `normalizeResult()` (server) and `sanitize()` (browser) fill in blanks, drop empty
   strings, and coerce unknown priorities to `medium`.

Other choices:
- **Meeting date in the input** lets the model turn "by Friday" into a real date without guessing.
- **`<meeting_notes>` tags** separate the data from the instructions, so text inside the notes isn't treated as commands.
- **Hard input limit (200k chars), no silent truncation.** Notes that are too long get a clear error.
- **Stop reasons are checked:** `refusal` and `max_tokens` give the user a readable error instead of half-parsed JSON.
- **Typed SDK errors** (`AuthenticationError`, `RateLimitError`, `APIConnectionError`, ...) are mapped to clear messages.
- **`fallbacks: "default"`** (beta `server-side-fallback-2026-07-01`): if a safety check declines the request,
  the API reruns it on a fallback model inside the same call.

## 3. Tone & audience toggle (bonus)

The same structured JSON is rendered three ways **client-side**. There's no second LLM call, so switching views
is instant, free and consistent:

| View | Audience | Shape |
|---|---|---|
| Structured / Raw Markdown | Everyone | Title, summary, decisions, action table, open questions |
| Engineering · Jira | Developers | Sub-task checkboxes sorted by priority, `@assignee`, ⚠ UNASSIGNED flags, acceptance criteria, blockers |
| Executive · Email | Leadership | Subject line, decisions first, only high-priority next steps, "decisions needed from you" |

## 4. Build prompts (how AI helped build it)

Built with Claude Code from the challenge card. Key prompts used:

1. *"Take challenge 1 from this PDF and build a real-time working app hosted on the local machine."*
2. The first version was a zero-install PowerShell server, because the machine had no Node or Python yet.
   *"Rewrite the server in Node.js"* then moved it to Node's built-in `http` module and the official Anthropic SDK.
   The UI didn't change.
3. *"Make the UI never break on missing owners or dates"* → this produced the schema + sentinel + normaliser layering.
4. *"Add a tone & audience toggle for Jira vs executive email"* → pure formatter functions over the same JSON.
