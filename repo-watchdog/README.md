# 🐕 Repo Watchdog — Self-Healing Repo & TODO Watchdog Agent

**AI Build Challenge 07 · Agentic AI.** An autonomous maintenance agent. It scans a Python repository for
failing tests, missing docstrings or type hints, and unresolved `TODO:` tags. It fixes what is safe on an
**isolated, timestamped git branch**, proves **every single edit** with the repo's own test suite
(auto-reverting any edit that breaks a test), and tells you what it fixed, the diff, and which TODOs it left
for human judgment.

```
 watch / on demand ─► scan ─► baseline tests ─► for each issue:  plan ─► edit ─► run tests ─┬─► keep
                                                                   ▲                       └─► auto-revert + failure output back to Claude
                                                                   └──────── self-correct ◄──┘
                     ─► final verification ─► commit on watchdog/<timestamp> ─► report + PR description + diff ─► toast / webhook / terminal
```

## Run it

```powershell
cd "C:\AI Apps\repo-watchdog"
npm install
npm start          # http://localhost:8793   (or double-click start.cmd)
```

- **AI mode:** set `ANTHROPIC_API_KEY` in the environment, or paste a key in the UI. A pasted key stays in the server's memory only.
  Model `claude-opus-5-5`.
- **Demo mode** (no key; clearly labelled in the UI) runs the same tools, guardrails, test loop, branch and
  reports. Simple heuristics write one-line docstrings and name-based hints. One deliberately naive TODO
  fix shows the auto-revert, and every other TODO and failing test is skipped as "needs Claude".
- The bundled **demo repo** (`samples/demo-repo` → copied to `workspace/shopkit` and `git init`-ed) has docstring debt,
  5 TODOs of varying difficulty, and one failing test. *Reset demo repo* recreates it.
- **Headless / terminal alert:**
  ```powershell
  npm run watchdog -- C:\path\to\repo        # one run, terminal summary
  node cli.js C:\path\to\repo --scan         # checklist only, changes nothing
  node cli.js C:\path\to\repo --watch        # every new commit triggers a run
  ```

Requirements: Node 20+, git, Python 3 on PATH (or `PYTHON=...`). The scanner is standard-library only.

## How the card's requirements map to the app

| Card | Where |
|---|---|
| **Trigger & scanner:** on demand or watch a folder; checklist of missing type hints/docstrings and `TODO:` tags | *Run watchdog* button, `cli.js`. Watch mode polls `.py` mtimes and HEAD every 4 s and rescans on change. With *auto-run* on, every new commit starts a run. `lib/pyscan.py` walks the AST for public functions, classes and methods without docstrings or annotations, and uses `tokenize` to find `TODO/FIXME/XXX` comments. The baseline test run adds **failing tests** to the checklist. |
| **Plan → edit → verify loop:** run the tests via a shell tool, auto-revert edits that break a test | `lib/tools.js`: `replace_in_file` runs the test suite after **every** edit and compares it with the last known-good state. Any newly failing test, fewer tests run, or a timeout reverts the edit on the spot, and the failing output goes back to Claude as an `is_error` tool result so it can self-correct. Each issue is a transaction: if it isn't marked fixed, all its edits roll back. A final full-suite check guards the whole branch before anything is committed. |
| **Completion alert:** notification/webhook/terminal summary with issues fixed, git diff, complex TODOs skipped | Windows toast, a webhook (`{"text": ...}` works with Slack/Teams/Discord bridges) and a terminal summary (CLI). Each run also writes `output/runs/<id>/WATCHDOG_REPORT.md` (fixed, skipped-for-human with reason and next step, auto-reverted edits, diff), `changes.diff` and `run.json` (full tool trace). |
| **Self-verification loops** | Test-runner output is the feedback signal. The `unittest -v` and pytest output is parsed per test, so the agent sees *which* test broke and why. `mark_fixed` is verified too: a failing-test issue must now pass, a TODO comment must be gone, and documentation is re-scanned. |
| **Scoped autonomy** | Each repo carries its own `.watchdog.json` (test command, protected paths, limits) and `.watchdog/rules.md` (house rules, injected into the system prompt, the same idea as `.cursorrules`). Code-enforced limits: only `.py` source in the issue's file; tests, config and protected paths are read-only; no shell (the only runnable command is the configured test suite, via `execFile` without a shell); `ANTHROPIC_*` variables are stripped from every child process. **Documentation edits must leave the Python AST identical** apart from docstrings, annotations and typing imports. A TODO edit is capped at 60 changed lines. The developer's working tree is never touched, because everything happens in a `git worktree`. |
| **Bonus:** ready-to-merge PR description, verified fixes committed to a new timestamped branch | `PR_DESCRIPTION.md` (what changed, why it is safe, what was left for a human, a review checklist), with a *Copy markdown* button in the UI. Verified fixes are committed to `watchdog/YYYYMMDD-HHMMSS`. A run with nothing verified deletes its branch. |

## The agent

`lib/agent.js` uses a manual tool-use loop rather than the SDK runner, so every call goes through the guardrails and is traced.

- One short conversation per issue keeps the context small and makes rollback per issue simple.
- Request settings:
  - `claude-opus-5-5` with `effort` set explicitly (default medium; low/medium/high in Settings);
  - `strict: true` tool schemas and `tool_choice: auto`;
  - top-level `cache_control`, with a system prompt that stays stable across issues;
  - server-side refusal fallback (`server-side-fallback-2026-07-01`, `fallbacks: "default"`).
- `refusal` and `max_tokens` stop reasons are handled.
- If Claude stops with the issue still open, it is nudged once. `mark_fixed`/`skip_issue` run last within a turn.
- Typed SDK errors are mapped. Out of credits (402), a bad key (401) and a forbidden key (403) **halt the run**, and the remaining issues stay open.

Tools: `read_file`, `replace_in_file`, `run_tests`, `mark_fixed`, `skip_issue`. The prompts are in [PROMPTS.md](PROMPTS.md).

## Test results (real runs, 17 Dec 2026)

**Real Claude run on the demo repo** (`claude-opus-5-5`, effort medium):

- 9 issues, 99 s, 21 API calls.
- Tokens: 6,970 output; 43,721 cache-read and 39,254 cache-write input.
- **7 fixed:**
  - the failing test (`format_price` now uses `{amount:,.2f}`);
  - all 3 documentation issues (Google-style docstrings and hints that follow `rules.md`);
  - 3 TODOs: the empty-list average, the O(n²) dedupe made linear, and the `DEFAULT_TAX_RATE` constant.
- **2 skipped for a human:**
  - The live FX API TODO: it needs credentials, caching and fallback design.
  - The `raise ValueError` TODO. Claude read `tests/test_pricing.py` first, quoted the test and the SHOP-112 product decision, and left it to the product owner.
- **Tests:** 16 run, 1 failing → 16 run, 0 failing.
- **Independent check:** the branch `watchdog/…125607` was checked out in a separate worktree. `unittest` passed 16/16, and the re-scan showed only the 2 human TODOs left. The developer's `main` working tree was clean.

**Fake-Messages-API probe** (scripted tool calls through the real loop):

| Scripted behaviour | Result |
|---|---|
| Documentation edit that also changes code (`code.strip().upper()`) | Rejected by the AST check: "changes code behaviour". Claude then made a correct edit, which was accepted. |
| Edit to `tests/test_orders.py` | Refused: test files are never edited. |
| Text-only answer with the issue still open | Nudged once, then skipped. |
| `mark_fixed` without an edit | Refused. |
| Doing what the ValueError TODO says | **Auto-reverted** (`test_discount_clamps_over_100` newly failing), then skipped citing the test. |
| `400 credit balance is too low` | Issue unresolved, run halted cleanly, verified fixes still committed. |

The request checks also passed: model, effort, strict tools, `cache_control`, `fallbacks: "default"`, `tool_choice: auto`, and `rules.md` present in the system prompt.

**Demo mode:** 3 documentation issues fixed, the ValueError TODO auto-reverted and skipped, the rest skipped as "needs Claude", and the run committed to a branch.

**Server and lifecycle checks:**

- **Request guards:**
  - Non-localhost Host → 403. Cross-origin POST → 403. Form POST → 415.
  - Bad JSON or an array body → 400. Bad `%` encoding → 400. Path traversal → 404.
  - Missing or invalid run id → 404.
  - Not a folder → 400. Not a git repo, or a repo with no commits → 400 with an explanation.
  - Bad key format → 400. Non-http webhook → 400.
  - A second server or CLI on the same folder is refused by `state/watchdog.lock`, which is taken over if its pid is dead.
- **Concurrency:** three simultaneous `POST /api/run` → one 202 and two 409. Changing the repo mid-run → 409.
- **Stop:** sent during start-up it leaves all 9 issues open; sent mid-run it keeps the verified fixes and commits them.
- **Watch mode:** a new commit in the demo repo was detected, a run started automatically, and it found the new TODO.

## Bugs found and fixed while testing

| Bug | Fix |
|---|---|
| The worktree checkout uses CRLF (Windows `core.autocrlf`), so `old_text` copied from `read_file` never matched. | `replace_in_file` matches on LF text and writes back with the file's own line endings. `read_file` and the prompt show LF. |
| Two quick `POST /api/run` requests both started runs (the "running" flag was set after an `await`). They also collided on the branch name, and the failed run's cleanup deleted the other run's worktree. | The run slot is claimed synchronously before any `await`. Branch names get a `-2`, `-3` suffix when a stamp is taken. Cleanup only removes a worktree that its own run created. |
| Stop pressed during run start-up was lost. | The `stopRequested` reset moved to the synchronous claim. |
| Event rows in the activity feed picked up the checklist card style (`.issue` class clash). | Event classes are prefixed `k-`. |
| Duplicate log lines for edits and reverts. | One line per tool call, plus the revert line. |

## Files

```
server.js            HTTP server + localhost guards (port 8793)
cli.js               headless runs, --scan, --watch; terminal summary
lib/pyscan.py        AST/tokenize scanner + "same code apart from docs/annotations" checker (stdlib only)
lib/repo.js          repo config, git worktree/branch/commit, test runner + unittest/pytest parser, path scoping
lib/tools.js         the agent's tools and every guardrail (verify after each edit, auto-revert, AST check, rollback)
lib/agent.js         Claude loop, system/issue prompts, API error mapping
lib/demo.js          demo-mode heuristics driving the same tools
lib/watchdog.js      run orchestration, watch mode, lock, events, notifications
lib/report.js        WATCHDOG_REPORT.md, PR_DESCRIPTION.md, terminal summary, toast, webhook
public/index.html    UI: target repo · checklist · live plan/edit/verify feed · report/diff/PR/runs/alerts
samples/demo-repo    the demo Python project (shopkit) with .watchdog.json and .watchdog/rules.md
```

Runtime folders (git-ignored): `workspace/` (the demo repo), `worktrees/` (temporary, removed after each run),
`state/`, `output/runs/`.

## Use it on your own repo

1. Commit your work. The watchdog branches from `HEAD`, and uncommitted changes are not included (the UI warns about them).
2. Optionally add `.watchdog.json`:
   ```json
   {
     "test_command": ["python", "-m", "pytest", "-q"],
     "protected": ["migrations/"],
     "max_issues": 25,
     "fix_failing_tests": true,
     "test_timeout_seconds": 120
   }
   ```
3. Optionally add `.watchdog/rules.md` with your house style.
4. Run the watchdog, then review the branch: `git diff main...watchdog/<id>`.
