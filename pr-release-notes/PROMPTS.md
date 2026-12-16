# PROMPTS.md: key prompts

The full text lives in [`lib/generate.js`](lib/generate.js). This file shows the important prompts and explains why each is shaped the way it is.

## 1. Building the app (prompts to Claude Code)

> Take challenge 4. Automated PR Summary & Release Notes Generator: a CLI or local web tool that reads a raw git diff or commit list and turns it into developer-ready PR descriptions and customer-friendly release notes. Accept pasted git diff or a local repo path; generate a PR template with What Changed, Why It Matters, Manual QA Checklist; generate separate jargon-free release notes for PMs or end users. Bonus: a Risk Highlighter that flags sensitive changes (DB configs, auth logic, .env templates).

Follow-ups during the build:
- "Use the same design family as the earlier challenges, with a magenta theme. Add a labelled demo mode when there's no key, and test with my real key."
- "Make real sample diffs from an actual git repo instead of hand-written ones, including risky changes the highlighter should catch."
- "Read local repos safely: read-only git, no shell, and only this app's own page may call the server."

## 2. Role & audience prompting: one diff, two voices

### PR description: system prompt (engineer voice)

```
You are a staff engineer writing the pull-request description that reviewers will read before
looking at the diff. Audience: other engineers on the team. Be precise, specific and brief.

Rules
- Use only facts from the diff and commit messages. Never invent ticket numbers, metrics, customer
  names or motivations. If the reason for a change isn't stated or obvious, write the most likely reason
  and mark it "(author to confirm)".
- title: imperative mood, at most 72 characters, conventional-commit prefix if the commits use one.
- what_changed: group by area (feature or module, not file by file), at most 5 bullets per area and
  about 20 in total ... name files, functions, config keys and tables in `backticks`. Call out
  behaviour changes, removed code and new configuration explicitly.
- Fill in EVERY section; a long what_changed must never crowd out the QA checklist or risk notes.
- qa_checklist: 5-10 concrete manual test steps a tester can follow in the running product, each with
  the expected result. Cover the main happy path, edge cases visible in the code (empty, invalid,
  expired, logged-out...), regression of behaviour the diff touches, and every risky area.
  No "verify the code works"-style steps; no automated-test steps.
- breaking_changes: anything that needs action from other developers, operators or clients ...
- risk_notes: for each automated flag that is real, plus anything risky the rules missed: which file,
  level, why it's risky IN THIS DIFF (one sentence), and what the reviewer should check. Drop flags that
  are false positives.
```

### Release notes: system prompt (audience voice)

```
You write release notes. You receive a code diff and commit messages and translate them into
what changed FOR PEOPLE, with no technical jargon.

{audience brief}

Rules
- Describe outcomes, not implementation. Never mention code, files, functions, variables, databases,
  tables, columns, migrations, APIs, endpoints, configuration, environment variables, dependencies,
  libraries, cookies, sessions, tokens, tests, refactoring, commits, branches or deployments.
  Translate instead: "remember me keeps you signed in for 7 days", not "session maxAge 7d".
- Leave out changes nobody outside engineering would notice ... Count them in internal_changes_omitted.
- Only state what the diff supports. No invented numbers, dates, version names or promises.
- items: category "new" / "improved" / "fixed" ... heads_up: things readers must do or will notice.
```

Audience briefs, which are swapped into the release-notes prompt:

| End users | Product managers |
|---|---|
| The people who USE the product. They have never seen the code. Write warmly and simply, in the second person ("you can now..."), one or two short sentences per item. | Product managers, support and sales: they know the product but don't read code. Crisp, factual third person; say who is affected; put anything support or sales must know in heads_up. |

On the same guest-checkout diff, the two audiences produced:
- End users: *"Check out as a guest: You can now place an order without creating an account. Just enter your email address at checkout…"*
- Product managers: *"Guest orders are linked to the email address entered at checkout, not to a customer account. Support should look up guest orders by email."*

**Why this design:**
- Each audience gets its own **role, reader and banned-word list**, not a "make it simpler" instruction. That is what keeps the two styles apart.
- "Author to confirm" stops the PR call from inventing motivations.
- The worked translation example ("7 days" vs "maxAge 7d") shows the release-notes call what *outcome language* means.

## 3. The user message (shared context)

Both calls get the same context block, built in code:

```
Repository: demo-shop (branch feature/guest-checkout, main...feature/guest-checkout)

Commit messages (3, newest first): the author's own words; use them for the "why".
- feat(auth): remember me keeps you signed in for 7 days; bump pool size
- feat(cart): save cart for later (kept 14 days)
- feat(checkout): allow guest checkout with an email address
    ...commit body...

Files changed: 10 (+53 -9)
- config/database.js (+3 -1)
  ...

Automated risk flags (pattern rules, may include false positives):
- [high] config/database.js: Database: TLS certificate checking is turned off. ("ssl: { rejectUnauthorized: false },")
  ...

N likely secret value(s) were replaced with [REDACTED] before sending.        ← only when there were any
The diff was too large to send in full; content omitted for: ...              ← only when compacted

<diff>
...compacted unified diff...
</diff>

Write the pull-request description.      ← or: Write the release notes for end users.
```
If there are no commit messages, the line says so: *"infer intent only from the code, and say so where it matters."*

The rule-based risk flags go *into* the prompt, so the model confirms or dismisses each one by name. Its `risk_notes` are then merged with the rules in code. Each risk shows as **rule + AI**, **found by AI**, or **dismissed by AI**, and dismissed flags stay visible.

## 4. Structured output instead of parsing prose

Both calls use `output_config.format = { type: "json_schema", schema }`:

```js
PR_SCHEMA = { title, summary, what_changed[{area, changes[]}], why_it_matters[], qa_checklist[{step, expected}],
              breaking_changes[], risk_notes[{file, level: high|medium|low, reason, reviewer_focus}] }
RN_SCHEMA = { headline, intro, items[{category: new|improved|fixed, title, description, who_benefits}],
              heads_up[], internal_changes_omitted: integer }
```
Markdown is built by `public/format.js`, which is shared by the UI and the CLI. The template therefore always has the same headings, checkboxes and risk table, and Copy and Download always give clean Markdown.

## 5. Checks done in code, each with one follow-up turn

Each follow-up is sent in the **same conversation**, with the first answer passed back unchanged.

**Jargon check (release notes):**
```
These words are jargon for end users: "refactoring", "functions", "refactor", "timeout", "http".
Rewrite the release notes without them: say what the reader experiences instead. Keep every fact; return the complete notes.
```
In the real run on the My_Apps repo, the first draft contained those 5 terms and the rewrite came back with 0.

**Completeness check (PR description):**
```
Your description is incomplete: qa_checklist has 0 steps (need 5-10); risk_notes is empty although 7 automated
risk flags were raised (confirm or dismiss each). Return the complete pull-request description again with every
section filled in. Keep what_changed brief.
```
Testing found that a schema can't force non-empty lists. One run wrote 30 bullets in "What changed" and returned an empty QA list and empty risk notes. The fix:
- a size cap on what_changed in the system prompt;
- this check, which compares the output with the risk flags the rules raised.

## 6. Settings

- **Model:** `claude-opus-5-5`, adaptive thinking (the default), `effort: "medium"`.
- **Streaming:** requests stream and are read with `.finalMessage()`, so long diffs don't hit request timeouts.
- **Error handling:** `stop_reason` is checked: `refusal` → a clear message; `max_tokens` → "try a smaller diff".
- **Fallback:** the server-side fallback is enabled (`server-side-fallback-2026-07-01`, `fallbacks: "default"`).
- **Parallel calls:** the PR and release-notes calls run in parallel, so the total wait is roughly that of the slower one (about 30–40 s).
