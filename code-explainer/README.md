# Code Explainer & Instant Unit Test Generator

**Challenge 03.** A developer tool. Paste a function or upload a source file and you get:

1. **A plain-English walkthrough**, line by line (grouped where lines belong together)
2. **Up to 3 edge-case issues** (null input, division by zero, empty collections, unhandled exceptions…), each with the trigger input, the impact and a fix
3. **A ready-to-run unit test file** (`test_module.py`, `module.test.js`, …) covering happy paths and edge cases. **The app runs it on your computer**, and if anything fails it sends the runner output back to Claude to fix the tests (up to 2 rounds)
4. ★ **Refactor tab** (bonus): rewrites your code for readability, then **re-runs the same tests against the refactor** to prove behaviour didn't change

Languages: **Python, JavaScript, TypeScript, Java, C#**, auto-detected (you can override). Python, JS and TS tests are actually run. Java (JUnit 5) and C# (xUnit) tests are generated for you to run in your own project, because no JDK or .NET SDK is assumed.

Built with Node.js and the official `@anthropic-ai/sdk`, model **`claude-opus-5-5`**.

## Run it

Needs Node.js 24+ (Python 3 too, if you want Python tests to run).

```powershell
cd "C:\AI Apps\code-explainer"
npm.cmd install
node server.js
```

Then open <http://localhost:8789>. Or just double-click **`start.cmd`**.

> If PowerShell says *"running scripts is disabled"*, use `npm.cmd` instead of `npm` (or run `node server.js` directly).

**API key.** Set it once, then open a new terminal:

```powershell
setx ANTHROPIC_API_KEY "sk-ant-..."
```

Or paste a key into the *API key* box in the page. It's sent only to this local server and is kept in the tab's session storage. **Without a key** the app runs in a clearly labelled **demo mode**: keyword rules instead of AI, plus a real "functions exist" smoke test, so the page and the test runner can be shown offline.

## How it works

```
code ─▶ detect language (heuristics, shared by browser + server)
     ─▶ Claude (structured JSON output): summary, line-by-line explanation, ≤3 issues,
        module file + test file, following strict per-language test conventions
     ─▶ guardrail: the module file must still contain every line of your code, in order
     ─▶ run the tests locally (temp folder, 20 s limit, no API key in the environment)
     ─▶ failed?  send the test file + runner output back to Claude in the same conversation
                 ("fix the TEST, never the code; real bugs become expected failures")  ×2 max
     ─▶ result: explanation · issues · test file · pass/fail · refinement timeline
```

| Language | Test framework (no third-party libraries) | Run here? | Real bug in the code is marked with |
|---|---|---|---|
| Python | `unittest` (standard library) | ✅ `python -m unittest -v` | `@unittest.expectedFailure` |
| JavaScript | `node:test` + `node:assert/strict` | ✅ `node --test` | `{ todo: 'Issue N: …' }` |
| TypeScript | `node:test` + `node:assert/strict` | ✅ `node --test` (Node strips types natively) | `{ todo: 'Issue N: …' }` |
| Java | JUnit 5 | generated only | `@Disabled("Issue N: …")` |
| C# | xUnit | generated only | `[Fact(Skip = "Issue N: …")]` |

**Why "expected failures"?** The suite must pass against the code as it is today, otherwise it can't be used as a safety net for the refactor. Each flagged bug still gets a test that asserts the *correct* behaviour, marked so it's reported but doesn't fail the run. Once you fix the bug, the runner tells you that test now passes (Python reports an "unexpected success").

### Safety

- The tests (and your code) **run on your machine**. The checkbox *"Run the generated tests on this computer"* is on by default; switch it off for code you don't trust.
- Each run uses a fresh temp folder that is deleted afterwards, has a **20-second timeout** (the whole process tree is killed), gets no stdin, and runs with a **minimal environment: `ANTHROPIC_API_KEY` is not passed to it** (verified by a test).
- File names proposed by the model are checked against a strict pattern (no paths, no `..`).
- If the model changes your logic while preparing the module file, the app falls back to your original code and tells you.
- **Only this app's own page can call it.** Because the server runs code, a website open in another tab must not be able to send it code. Requests need a `localhost` Host header (this blocks DNS rebinding), an Origin of this server if one is sent, and `Content-Type: application/json`, which a cross-site page can't send without a CORS preflight that the server never approves.
- The server listens on `127.0.0.1` only. Request bodies are capped at 1 MB and code at 30,000 characters.

## Tested with the real API

All runs on 2026-12-16 with `claude-opus-5-5`, through the app's own HTTP API. Cost is at $4 / $20 per million input / output tokens.

| Sample | Issues Claude flagged | Tests (first run) | Time | Tokens in / out | ≈ Cost |
|---|---|---|---|---|---|
| `samples/order_stats.py` | empty list → ZeroDivisionError · negative discount accepted · negative `n` slices from the end | **12: 9 pass + 3 expected failures** ✅ | 25.8 s | 2,623 / 2,964 | $0.07 |
| `samples/durations.js` | unmatched input → TypeError on `null` · negative totals give "-1h -30m" · distance 0 → "Infinity min/km" | **10: 7 pass + 3 todo** ✅ | 23.8 s | 2,575 / 2,880 | $0.07 |
| `samples/cart.ts` | empty cart crashes `mostExpensive` · `splitEvenly(10, 3)` loses a cent · float error in `Math.floor` | **12: 9 pass + 3 todo** ✅ | 31.5 s | 2,651 / 3,673 | $0.08 |
| a tricky stats/formatting module (5 functions) | `median([])` unclear error · `percentile_rank([])` ÷ 0 · `bucket(0.3, 0.1)` float precision | **11: 8 pass + 3 expected failures** ✅ | 28.3 s | 2,957 / 3,590 | $0.08 |

Claude's first draft passed every time, so the **self-correction loop** was tested with the opt-in hook `CE_INJECT_FAULT=1`. It appends one classic wrong test to the first draft: `round(2.675, 2) == 2.68` in Python, `0.1 + 0.2 === 0.3` in JS.

| Sample | Round 1 | Round 2 (Claude fixed the tests) | Claude's diagnosis (shortened) |
|---|---|---|---|
| Python | 10 pass, **1 fail**, 3 xfail | **11 pass, 0 fail**, 3 xfail ✅ | "2.675 is stored as binary 2.67499999…, so Python correctly returns 2.67; this was a wrong expectation, not a bug in the code." (40.9 s, $0.14 total) |
| JavaScript | 9 pass, **1 fail**, 3 todo | **10 pass, 0 fail**, 3 todo ✅ | "hits IEEE-754 rounding (0.30000000000000004) … rewrote it to compare within Number.EPSILON. The three todo tests … stay unchanged." (36.5 s, $0.13 total) |

**Refactor (bonus).** Run on all three samples, each time with **all original tests still passing on the first try** (Python 9 + 3 xfail, JS 7 + 3 todo, TS 9 + 3 todo). Claude added docstrings, named constants (`MINUTES_PER_HOUR`, `CENTS_PER_UNIT`), small helpers and clearer local names. It deliberately kept the known bugs and noted them in the docstrings, since fixing them is a separate step.

Also checked:

- **Language detection:** all 5 languages detected correctly.
- **Errors:** empty input and an unknown language give friendly errors.
- **Java:** shows "generated, not run (no JDK)".
- **Runner:**
  - Pass/fail/expected-failure counts are correct.
  - An endless loop is stopped at 20 s.
  - `../evil.py` is refused.
  - The API key is absent in the test process.
- **UI** at desktop width, in both AI and demo mode.

### Bug review (2026-12-16)

Each bug was reproduced with a probe script before it was fixed, then re-checked.

| Bug | Before | After |
|---|---|---|
| **A website you visit could run code on your computer** by posting to the local server (`text/plain` needs no CORS preflight; a DNS-rebinding page could too) | probe file created, HTTP 200 | HTTP 403 / 415, nothing runs |
| The guardrail rejected the `export` keyword the prompt itself asks Claude to add to TypeScript, so unexported TS functions couldn't be imported by their tests | rejected | accepted (real run: `mathUtils.ts`, 7 pass + 3 todo) |
| Long Python output was cut before `Ran N tests`, so 300 failing tests were reported as **0 tests** | total 0 | total 300, failed 300 (summary lines are captured while streaming; the end of the output is kept) |
| A test could be paired with a module of another language (`.py` test + `.js` module) | ran | refused with a clear reason |
| Refactor was judged "all green" instead of "same results as before", so code whose tests still had a failure could never pass the check | wrong verdict | compares with the original counts |
| A refactor reply arriving after a newer analysis was shown against the new code | stale result shown | dropped |
| Large files: `max_tokens` 16,000 also has to hold the thinking, and non-streaming calls have a time limit | possible cut-off | streaming, 32,000 |
| Uploaded file name ignored, so the downloaded test imported a made-up module name | `stats_utils.py` | your file's name |
| Demo mode: class methods tested as module functions; partly exported TS failed | 1 fail each | pass |
| UI: Windows-1252 uploads garbled; Tab key trapped keyboard users; "✗ 0" badge after a timeout | | decoded / Esc then Tab leaves / "timeout" |

## Files

| File | What it is |
|---|---|
| `server.js` | HTTP server, prompts + JSON schemas, Claude calls, generate → run → fix loop, refactor, demo mode |
| `lib/runner.js` | Runs tests in a temp folder (timeout, minimal env, output parsing) |
| `public/detect.js` | Language detection, shared by the browser (live badge) and the server |
| `public/index.html` | The UI (single file, no build step) |
| `samples/` | Python, JavaScript and TypeScript samples, each with real edge-case bugs |
| `PROMPTS.md` | The key prompts, with the reasoning behind them |
