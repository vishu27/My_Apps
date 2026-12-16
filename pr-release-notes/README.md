# PR Summary & Release Notes Generator

**AI Build Challenge 04.** A local web app and CLI that take a raw `git diff`, a commit list, or a local repository and produce three things:

1. **A PR description for engineers**: What changed, Why it matters, a Manual QA checklist, and Breaking changes / deploy notes.
2. **Release notes with no jargon**, in one of two voices: **end users** ("you can now…") or **product managers / support** (factual, with "Heads-up for support & sales").
3. **★ Risk Highlighter (bonus)**: flags sensitive changes for extra reviewer attention (`.env` templates, auth/session code, DB config, migrations, TLS turned off, removed sign-in checks, secrets…). Rules run instantly with no AI; Claude then confirms each flag, dismisses false positives, and adds anything the rules missed.

Built with Node.js (no framework) and `@anthropic-ai/sdk`, model **`claude-opus-5-5`**.

## Run it

```powershell
npm install
npm start
```
Open **http://localhost:8790**.

- **API key**: set `ANTHROPIC_API_KEY` before starting, or paste a key into the UI. A pasted key goes only to this local server and is kept in the tab's session storage.
- **Without a key** the app runs in a clearly labelled **demo mode**. It uses heuristics: areas come from folders, release items from conventional commits (`feat:` / `fix:`), plus a generic QA list. The risk highlighter works fully in demo mode.

### CLI

```powershell
node cli.js --repo "C:\path\to\repo" --commits 3
node cli.js --repo . --base main --audience product_managers --out notes
node cli.js --repo . --uncommitted
node cli.js --diff samples\guest-checkout.diff
git diff main...HEAD | node cli.js --diff -
node cli.js --repo . --risks-only        # no AI call, just the flags
```
The CLI writes `PR_DESCRIPTION.md` and `RELEASE_NOTES.md` and prints the risk flags in colour. It uses the same pipeline as the web app.

## What you can feed it

| Input | Example |
|---|---|
| `git diff` / `git diff main...branch` | paste or upload `.diff` / `.patch` / `.txt` (drag and drop works) |
| `git show`, `git log -p`, `git format-patch` | commit messages are extracted, and files changed in several commits are merged |
| `git log --oneline` commit list | no diff needed; notes come from the commit messages |
| **Local repo**: last *N* commits (1–50) | runs `git diff HEAD~N HEAD` + `git log` |
| **Local repo**: current branch vs base | `git diff base...HEAD` + `git log base..HEAD` |
| **Local repo**: uncommitted changes | `git diff HEAD` |

Two sample diffs in `samples/` are real `git` output from a small demo shop repo. They use a fictional author.
- `guest-checkout.diff`: a 10-file feature branch with deliberately risky bits. It turns off TLS checking, runs `DROP COLUMN`, removes `requireLogin`, relaxes `sameSite` and adds `.env` keys.
- `invoice-rounding-fix.diff`: a small 2-file bug fix.

## How it works

```
input ─► parseDiff ─► redactSecrets ─► findRisks (rules) ─┬─► Claude: PR description (engineer voice) ─► completeness check ─► (1 repair turn)
                                                          └─► Claude: release notes (audience voice)  ─► jargon check       ─► (1 rewrite turn)
                                                                      ▼
                                       mergeRisks (rule ∪ AI, dismissed shown separately) ─► Markdown (format.js, shared by UI and CLI)
```

- **Two calls in parallel, two system prompts.** The calls take two completely different roles: a staff engineer writing for reviewers, and a release-notes writer for a named audience. Both return **structured JSON** (`output_config.format` with a JSON schema), so Markdown is rendered by code and never parsed out of prose.
- **Self-checks with one repair turn.** Each check is code, not an AI judge:
  - The **jargon check** is a whole-word list plus detection of file names, `camelCase`, `snake_case` and backticks. If it finds any, the same conversation gets one rewrite turn naming the exact words.
  - The **completeness check** fails when sections are empty, there are fewer than 4 QA steps, risk flags were raised but no risk notes came back, or what_changed is bloated. If it fails, the model gets one repair turn.
  - Both repair turns are append-only: history is passed back unchanged.
- **Secrets never leave the machine.** Private keys, `sk-`/`sk-ant-` keys, AWS, GitHub, Slack, live Stripe keys, JWTs, and `PASSWORD=`/`SECRET=`/`TOKEN=` assignments are masked before the prompt is built. Placeholders such as `change-me` and `whsec_replace_me` are not masked. The UI warns when added lines contain a real-looking secret.
- **Big diffs** are cut down for the prompt: a 120k-character budget, 12k per file, lockfiles/minified/dist files summarised only. The prompt tells the model which files were omitted.
- **Safe git.** It runs `execFile` (no shell) with `-c core.fsmonitor=false -c core.pager=cat --no-pager`, `--no-ext-diff --no-textconv`, `GIT_TERMINAL_PROMPT=0`, a 20 s timeout and a 30 MB buffer. Repo paths must be absolute. Branch names starting with `-` are rejected, so they can't inject options. Only `rev-parse`, `log` and `diff` are ever run.
- **Localhost-only server.** The server reads local repos, so:
  - it listens on 127.0.0.1;
  - the Host header must be localhost, which blocks DNS rebinding;
  - Origin must be this app;
  - POSTs must be `application/json`, which blocks cross-site form posts.

## Project layout

```
server.js            HTTP server: /api/status, /api/inspect (no AI), /api/generate, static files
cli.js               command-line version
lib/pipeline.js      input → parse → redact → risks → generate (shared by server and CLI)
lib/diff.js          diff / patch / log parser, secret redaction, prompt compaction
lib/git.js           read-only local repo access
lib/risk.js          risk highlighter rules
lib/generate.js      prompts, JSON schemas, Claude calls, jargon + completeness checks, demo mode
public/format.js     risk merge + Markdown builders (browser and CLI)
public/index.html    UI
samples/             two real diffs
```

## Test results (real runs, 16 Dec 2026)

**AI mode (`claude-opus-5-5`, effort medium):**

| Input | Audience | Time | Tokens in/out | Result |
|---|---|---|---|---|
| `guest-checkout.diff` (pasted) | end users | 38.6 s | 8,108 / 5,142 | 6 areas, 10 QA steps, 7 deploy notes, 8 risk notes. Release notes: 4 items, no jargon on the first pass. |
| `invoice-rounding-fix.diff` | end users | 30.3 s | 4,070 / 3,432 | 10 QA steps. Release notes: 1 improved, 1 fixed, plus "some totals may be 1 cent higher". |
| demo-shop repo, branch vs `main` | product managers | 36.7 s | 8,547 / 5,331 | 10 QA steps, 9 risk notes, 4 support heads-ups, completeness passed |
| **My_Apps repo** (real), last commit | end users | 37.9 s | 43,132 / 7,236 | Correctly described the Code Explainer security and bug fixes. Release notes: 12 items. **Jargon check caught** "refactoring, functions, refactor, timeout, http" and the rewrite came back clean. |

What the AI added beyond the rules on the guest-checkout diff:
- `restoreSavedCart` returns any cart by UUID with **no ownership check**.
- The new test is a **placeholder** (`assert.ok(true)`).
- The `stripe` package is added but never imported.
- `DROP COLUMN coupon` has no down-migration.

It downgraded `.env.example` from high to low, because the values are placeholders. It also wrote QA steps such as "Run both migrations on a copy of production data".

**Bug found by testing, and fixed.** The first repo run spent its output on a 30-bullet "What changed" and returned **empty** QA and risk lists, so every risk flag looked dismissed. JSON schemas can't require non-empty arrays, so I added:
- a cap on what_changed in the prompt;
- the code-side **completeness check** with one repair turn;
- a "Completeness check" badge in the UI.

The re-run had 10 QA steps and 9 risk notes.

**Demo mode, error handling and security (no key):**
- Both samples and the demo repo generate output. Rule flags on guest-checkout: 5 high, 2 medium.
- Friendly 400s for:
  - an empty input;
  - text that isn't a diff;
  - a relative path;
  - a missing folder;
  - a non-repo folder;
  - an unknown branch;
  - a `--output=x` base, which is rejected;
  - 99 commits;
  - main vs main ("No changes").
- An oneline commit list alone parses as 2 commits and 0 files.
- A cross-site Origin gets **403**, `text/plain` POST gets **415**, and a foreign Host header gets **403**.

## Bug review (second pass)

Every bug below was first reproduced with a probe script, then fixed and re-probed. All 21 probes pass.

| Area | Bug | Fix |
|---|---|---|
| Parser | The format-patch signature line `-- ` counted as a deleted line | Hunks are read by their `@@ -a,b +c,d @@` line counts |
| Parser | A removed `--- note` followed by an added `+++ note` (for example SQL comments) was read as a new file | Same: inside a hunk, every line is content |
| Parser | Pasted diffs whose empty context lines lost their leading space ended the hunk early | An empty line inside a hunk counts as context |
| Parser | `diff.mnemonicPrefix` paths (`i/` `w/`), `noprefix` and quoted non-ASCII paths (`caf\303\251.txt`) came out wrong | Prefixes are stripped as a pair, C-style escapes decoded; repo reads force `--src-prefix=a/ --dst-prefix=b/` |
| Parser | `git log --oneline --graph` lists weren't recognised | Graph characters before the hash are allowed |
| Secrets | Normal code (`token = req.headers.authorization`, `password: hashPassword(x)`) was flagged and **redacted**, hiding code from the AI and showing a false red warning | In source files only quoted literals count; unquoted values only in `.env`/ini/yaml/config files |
| Secrets | Secrets in commit messages were sent unredacted | Commit subjects and bodies are masked too |
| Risks | `AuthorCard.tsx`, `authors/`, `tokenizer.py` flagged as auth code; `regex.exec(...)` flagged as shell execution | Tighter path rules; `exec(`/`eval(` only when bare |
| Risks | ``WHERE id = ${id}`` (the classic injection) was missed, while plain text like `` `Select ${n} items` `` could be flagged | SQL check needs real SQL shape; ``sql`...` `` tagged templates are treated as safe |
| Risks | README/PROMPTS/`*.diff` fixtures were flagged for the SQL or "checkout" words they mention (7 false flags on the real My_Apps repo) | Docs and sample data are only checked for secrets |
| Merge | A note about `index.js` could attach to the wrong `index.js`; a note with no file matched every rule; a confirmed file lost its second rule category | Path-boundary matching, ambiguity check, all categories folded into one entry, file-less notes shown as "(whole change)" |
| Jargon | "iPhone", "iPad", "macOS", "iCloud" counted as camelCase jargon, forcing a pointless rewrite | Brand-name allowlist |
| AI calls | A failed repair or rewrite turn threw away a good first answer | The first answer is kept, and a rewrite is only used if it's better |
| Git | "Uncommitted changes" ignored **new untracked files** | Untracked files are added as new-file diffs (inside the repo only, no symlinks, 256 KB cap, binary detected) |
| Git | A wrong base branch only said "unknown branch" | The error lists the branches that exist |
| Git | With merges, the commit log and the diff covered different ranges | The log uses the same `HEAD~n..HEAD` range |
| UI | Changing commits/mode/base left a stale overview | The overview refreshes on change |
| Server/CLI | A JSON-escaped diff under 5 MB could exceed the 6 MB body limit; a bad `--audience` was silently ignored | 12 MB body limit (the 5 MB diff limit still applies); clear CLI errors |

After the fixes, a real AI run on the guest-checkout sample (product managers) took 33 s. Its risk notes merged onto the right files, the jargon check caught "commit" and the rewrite came back clean, and the completeness check passed.

## Limits

- The AI sees a compacted diff: very large changes rely on file names and commit messages for omitted files.
- Release-note quality depends on how much product meaning the diff carries. Pure refactors correctly produce "no user-facing changes".
- Risk rules are heuristics. The AI review filters false positives, and dismissed flags stay visible in the UI.
