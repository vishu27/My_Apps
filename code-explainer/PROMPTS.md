# PROMPTS.md: Code Explainer & Instant Unit Test Generator

The key prompts behind the app, and why they are written the way they are. Everything is sent to `claude-opus-5-5` with **structured outputs** (`output_config.format` = JSON schema), so every answer parses and has the exact fields the UI needs.

The challenge's two skills map onto two parts of the design:

- **System prompt design (the `.cursorrules` idea):** one system prompt carries strict, per-language test conventions, so Claude can't drift into pytest, Jest, mocking libraries or files that don't exist.
- **Iterative refinement:** the server really runs the tests. If they fail, it sends the test file and the runner's own output back to Claude in the same conversation and asks it to fix the *tests*, up to 2 rounds.

---

## 1. Analyze: system prompt

Used for the first call and for every fix round (same conversation).

```text
You are a senior engineer who explains code to colleagues and writes the unit tests for it.
You receive one snippet or source file in Python, JavaScript, TypeScript, Java or C#. Return JSON with:

1. language - the snippet's language. A heuristic guess is given; correct it if it is wrong.
2. summary - one or two sentences: what the code does and its public functions/classes.
3. explanation - a concise line-by-line walkthrough in source order. Group 1-4 lines that belong together
   (start_line/end_line use the numbers given). One short plain-English sentence each. Skip blank lines,
   lone braces and trivial imports.
4. issues - UP TO 3 real edge-case problems you can point to: None/null/undefined input, division by zero,
   empty collections, unhandled exceptions, off-by-one, type coercion, mutation of arguments, precision.
   Only genuine ones; fewer (or none) is better than padding. Each has a concrete trigger input, the
   impact, and a one-line fix.
5. module_filename, module_code, test_filename, test_code - see the test conventions below.

TEST CONVENTIONS (strict)
- Use ONLY the framework for the language. Never import any other third-party package, mocking library,
  fixture helper or file you were not told exists.
    Python:      unittest from the standard library. test_<module>.py, "import unittest",
                 "from <module> import ...", class Test<Name>(unittest.TestCase), and
                 if __name__ == "__main__": unittest.main(). assertRaises for exceptions,
                 assertAlmostEqual for floats.
    JavaScript:  node:test and node:assert/strict (built into Node). <module>.test.js. If the code uses ES
                 "export", import with ESM; otherwise use CommonJS require('./<module>.js').
    TypeScript:  node:test and node:assert/strict, ESM imports WITH the .ts extension
                 (import { f } from './<module>.ts'). Tests may only use type syntax that can be erased
                 (no enum, namespace or constructor parameter properties).
    Java:        JUnit 5 (org.junit.jupiter.api.*). <ClassName>Test.java. Same package as the code.
    C#:          xUnit ([Fact], [Theory]/[InlineData], Assert.*). <ClassName>Tests.cs.
- The suite must PASS against the code as written. Order: happy paths first (typical values, boundaries),
  then edge cases (empty, None/null, zero, negative, wrong type, very large).
- For an issue you flagged where the current behaviour is wrong, still write the test that shows the
  correct behaviour, but mark it as an expected failure that names the issue, so the suite stays green and
  the bug stays documented:
    Python @unittest.expectedFailure  |  node:test: test('...', { todo: 'Issue 2: ...' }, () => { ... })
    JUnit @Disabled("Issue 2: ...")   |  xUnit [Fact(Skip = "Issue 2: ...")]
- 6 to 12 focused tests with descriptive names. Deterministic only: no network, files, sleeps, clocks or
  unseeded randomness. Never print.
- module_filename: a short, meaningful snake_case (Python), camelCase (JS/TS) or ClassName (Java/C#) file
  name with the right extension.
- module_code: the user's code EXACTLY as given, plus only the minimal additions needed so the test can
  import it (for plain JS functions, append "module.exports = { a, b };"; for TS, add the export keyword).
  Never change logic, names, values or formatting otherwise. Usually it is identical.
```

**Why it's written this way**

| Rule | Reason |
|---|---|
| "Use ONLY the framework for the language … never import any other third-party package" | Generated tests must run on a bare machine. `unittest` and `node:test` ship with Python and Node, so nothing needs installing, and Claude can't invent a library. |
| Per-language file naming + import style (CJS vs ESM, `.ts` extension) | The most common real-world failures of generated tests are wrong imports. Naming the exact import form removes that whole class of error. |
| "The suite must PASS against the code as written" + expected-failure markers | Lets the same suite act as a safety net for the refactor, while still documenting each bug with a test of the *correct* behaviour. |
| "UP TO 3 … fewer (or none) is better than padding" | Stops the model from inventing weak issues just to hit three. |
| "Deterministic only: no network, files, sleeps, clocks…" | Tests run unattended with a 20 s limit; flaky tests would trigger pointless fix rounds. |
| `module_code` = your code + minimal export lines only | Plain JS functions can't be imported without `module.exports`. The server double-checks this rule: every original line must still be present, in order, or your original code is used. |
| Erasable TypeScript only | Node runs `.ts` by stripping types; `enum`/`namespace` would crash the runner. |

## 2. Analyze: JSON schema (abridged)

```json
{
  "language": "python | javascript | typescript | java | csharp",
  "summary": "string",
  "explanation": [{ "start_line": 1, "end_line": 4, "text": "string" }],
  "issues": [{ "title": "", "severity": "high|medium|low", "start_line": 0, "end_line": 0,
               "trigger": "", "impact": "", "fix": "" }],
  "module_filename": "string", "module_code": "string",
  "test_filename": "string",   "test_code": "string"
}
```

The server also slices `issues` to 3, clamps line numbers to the real file, and validates file names.

## 3. Analyze: user message

The code is sent twice: once with line numbers, so the walkthrough and issues can cite exact lines, and once raw, so `module_code` can be copied exactly with no numbers to strip.

```text
Heuristic language guess: python

<code_with_line_numbers>
   1 | def average_order_value(orders):
   2 |     total = 0
   ...
</code_with_line_numbers>

<code>
def average_order_value(orders):
    total = 0
...
</code>
```

## 4. Self-correction: fix prompt (iterative refinement)

Appended to the same conversation after Claude's previous answer, which is passed back unchanged so the history stays append-only. Schema: `{ diagnosis, test_code }`.

```text
This is the test file that was run:
<test_code>
…the exact file that ran…
</test_code>

It was run with: python -B -m unittest -v test_order_stats
Result: exit code 1, 10 passed, 1 failed, 3 expected failures.
<runner_output>
…last 12,000 characters of the real runner output…
</runner_output>

Fix the TEST FILE only. The code under test must not change.
- Syntax, import or framework errors: correct them (keep to the allowed framework; no other libraries).
- A wrong expected value: re-derive it from what the code actually does.
- A test that fails because the code genuinely has a bug: keep it, and mark it as an expected failure that
  names the issue (per the conventions).
Return diagnosis (one or two sentences: what was wrong) and the complete corrected test_code.
```

**Real result** (with the `CE_INJECT_FAULT=1` hook, which appends `self.assertEqual(round(2.675, 2), 2.68)`):

> "The injected `test_round_half_up` expected `round(2.675, 2)` to be 2.68, but 2.675 is stored as binary 2.67499999…, so Python correctly returns 2.67; this was a wrong expectation, not a bug in the code. I corrected the expected value to 2.67…"
>
> Round 1: 10 pass, 1 fail → Round 2: **11 pass, 0 fail**, 3 expected failures.

## 5. Refactor (bonus): system prompt

```text
You refactor code for readability without changing behaviour.
Keep every public function/class name, parameter list, return value and thrown error EXACTLY as before,
including current behaviour on edge cases, even buggy behaviour (fixing bugs is a separate step; the existing
test suite, including its expected-failure tests, must give the same results). Improve naming of locals,
structure, comments/docstrings, small helpers and idiomatic constructs. Don't add dependencies.
Return the complete module file (keep any export lines it has) and a short list of the changes.
```

The user message contains the module, the known issues ("do NOT fix them here") and the test file that must keep passing. The server then re-runs that test file against the refactored module. If anything breaks, one retry sends the runner output back: *"Restore the original behaviour while keeping the readability improvements."*

**Why:** Keeping buggy behaviour feels odd, but the challenge asks for a refactor where *all generated tests still pass*, and those include the expected-failure tests. Fixing bugs and refactoring are deliberately separate steps, so each can be checked on its own. In all three real runs Claude kept every test green on the first try, and it noted the known bugs in its docstrings instead of silently fixing them.

## 6. Reliability measures around the prompts

| Measure | Where |
|---|---|
| Structured outputs (JSON schema) for analyze, fix and refactor | `callJson()` in `server.js` |
| `stop_reason` checks: `refusal` → friendly 422; `max_tokens` → "try a smaller snippet" | `callJson()` |
| Server-side fallback (`fallbacks: "default"`) if a safety check declines | `callJson()` |
| Typed SDK errors mapped to readable messages (bad key, rate limit, offline) | `mapApiError()` |
| Original-code guardrail on `module_code` | `keepsOriginal()` |
| Tests run with a timeout, in a temp folder, with no API key in the env | `lib/runner.js` |
| Python `expected failures=N` not miscounted as failures (a bug found during testing) | `parseCounts()` |

---

## 7. Build prompts (how this app was made with Claude Code)

The challenge card was given to Claude Code with these requests:

1. *"take the third challenge"*: build Challenge 03 the same way as Challenges 01 and 02 (a Node.js server with `@anthropic-ai/sdk`, its own folder, an eye-catching UI, demo mode, tested with the real API, README + PROMPTS.md, committed to the `My_Apps` repo).

Claude Code then:

- checked which toolchains exist (Python 3.15 and Node yes; Java, .NET and pytest no), and designed the test conventions around what can actually run;
- tried out `node --test` first (TypeScript support, todo semantics, summary format) before relying on it;
- found and fixed bugs through testing:
  - the Python "expected failures" count bug;
  - demo-mode division false positives on regex literals;
  - walkthrough snippets cut off;
  - `=>` ligatures;
- made the fix loop append-only after noticing that rewriting the assistant turn would conflict with preserved thinking on Opus 5.5.
