// Code Explainer & Instant Unit Test Generator - local Node.js server
//
// Run:   npm install && npm start      ->  http://localhost:8789
// Key:   set ANTHROPIC_API_KEY before starting, or paste a key into the UI
//        (it is sent only to this local server). Without a key the app runs in
//        a clearly-labelled heuristic DEMO mode.
//
// Flow: code -> detect language -> Claude: explanation + up to 3 issues + test file
//       -> run the tests locally -> failures? send the runner output back to Claude to fix
//          the TESTS (never the code), up to 2 rounds -> final report.
//       Bonus: refactor for readability, then re-run the same tests against the refactor.

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { detectLanguage, LANGUAGES } from "./public/detect.js";
import { runTests, TOOLCHAINS, FRAMEWORKS } from "./lib/runner.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const SAMPLES_DIR = path.join(HERE, "samples");
const PORT = Number(process.env.PORT) || 8789;
const MODEL = "claude-opus-5-5";
const MAX_CODE_CHARS = 30_000;
const MAX_BODY_BYTES = 1_000_000;
const MAX_FIX_ROUNDS = 2;

// ------------------------------------------------------------------ prompts
const ANALYZE_SYSTEM = `You are a senior engineer who explains code to colleagues and writes the unit tests for it.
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
  Never change logic, names, values or formatting otherwise. Usually it is identical.`;

const ANALYZE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["language", "summary", "explanation", "issues", "module_filename", "module_code", "test_filename", "test_code"],
  properties: {
    language: { type: "string", enum: Object.keys(LANGUAGES) },
    summary: { type: "string" },
    explanation: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["start_line", "end_line", "text"],
        properties: { start_line: { type: "integer" }, end_line: { type: "integer" }, text: { type: "string" } },
      },
    },
    issues: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["title", "severity", "start_line", "end_line", "trigger", "impact", "fix"],
        properties: {
          title: { type: "string" }, severity: { type: "string", enum: ["high", "medium", "low"] },
          start_line: { type: "integer" }, end_line: { type: "integer" },
          trigger: { type: "string" }, impact: { type: "string" }, fix: { type: "string" },
        },
      },
    },
    module_filename: { type: "string" },
    module_code: { type: "string" },
    test_filename: { type: "string" },
    test_code: { type: "string" },
  },
};

const FIX_SCHEMA = {
  type: "object", additionalProperties: false, required: ["diagnosis", "test_code"],
  properties: { diagnosis: { type: "string" }, test_code: { type: "string" } },
};

const fixPrompt = (run, testCode) => `This is the test file that was run:
<test_code>
${testCode}
</test_code>

It was run with: ${run.command}
Result: ${run.timed_out ? "TIMED OUT" : `exit code ${run.exit_code}`}, ${run.passed} passed, ${run.failed} failed, ${run.expected_failures} expected failures.
<runner_output>
${run.output.slice(-12_000)}
</runner_output>

Fix the TEST FILE only. The code under test must not change.
- Syntax, import or framework errors: correct them (keep to the allowed framework; no other libraries).
- A wrong expected value: re-derive it from what the code actually does.
- A test that fails because the code genuinely has a bug: keep it, and mark it as an expected failure that
  names the issue (per the conventions).
Return diagnosis (one or two sentences: what was wrong) and the complete corrected test_code.`;

const REFACTOR_SYSTEM = `You refactor code for readability without changing behaviour.
Keep every public function/class name, parameter list, return value and thrown error EXACTLY as before,
including current behaviour on edge cases, even buggy behaviour (fixing bugs is a separate step; the existing
test suite, including its expected-failure tests, must give the same results). Improve naming of locals,
structure, comments/docstrings, small helpers and idiomatic constructs. Don't add dependencies.
Return the complete module file (keep any export lines it has) and a short list of the changes.`;

const REFACTOR_SCHEMA = {
  type: "object", additionalProperties: false, required: ["refactored_code", "changes"],
  properties: { refactored_code: { type: "string" }, changes: { type: "array", items: { type: "string" } } },
};

// ------------------------------------------------------------------ helpers
class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const str = (v) => (typeof v === "string" ? v : "");
const numbered = (code) => code.split("\n").map((l, i) => `${String(i + 1).padStart(4)} | ${l}`).join("\n");

function mapApiError(err) {
  if (err instanceof Anthropic.AuthenticationError) return new UserError(401, "The API key was rejected. Check it and try again.");
  if (err instanceof Anthropic.PermissionDeniedError) return new UserError(403, "This API key doesn't have access to the model.");
  if (err instanceof Anthropic.RateLimitError) return new UserError(429, "Rate limited by the Claude API - wait a moment and retry.");
  if (err instanceof Anthropic.BadRequestError) return new UserError(400, `Claude API rejected the request: ${err.message}`);
  if (err instanceof Anthropic.APIConnectionError) return new UserError(502, "Couldn't reach the Claude API. Check your internet connection.");
  if (err instanceof Anthropic.APIError) return new UserError(502, `Claude API error ${err.status}: ${err.message}`);
  return err;
}

// Streams (then waits for the final message) so large files with long answers don't hit the SDK's
// non-streaming time limit. max_tokens covers thinking + the JSON, which repeats the module code.
async function callJson(client, usage, { system, schema, messages, effort = "medium", max_tokens = 32000 }) {
  let response;
  try {
    response = await client.beta.messages.stream({
      model: MODEL, max_tokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if a safety check declines, the API reruns on a fallback model
      system, messages,
      output_config: { effort, format: { type: "json_schema", schema } },
    }).finalMessage();
  } catch (err) { throw mapApiError(err); }
  usage.input_tokens += response.usage?.input_tokens || 0;
  usage.output_tokens += response.usage?.output_tokens || 0;
  if (response.stop_reason === "refusal") throw new UserError(422, "The model declined to process this code.");
  if (response.stop_reason === "max_tokens") throw new UserError(422, "The response was cut off - try a smaller snippet.");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try { return { data: JSON.parse(text), content: response.content }; }
  catch { throw new UserError(502, "The model returned invalid JSON. Please retry."); }
}

// Guardrail: the file we test must be the user's code. Every non-blank original line must still be there,
// in order, so the model can only ADD lines (exports), never change the logic.
function keepsOriginal(original, candidate) {
  const want = original.split("\n").map((l) => l.trim()).filter(Boolean);
  const have = candidate.split("\n").map((l) => l.trim());
  // Adding a visibility keyword is allowed (the prompt asks for "export" in TypeScript, for example).
  const bare = (l) => l.replace(/^(export\s+(default\s+)?|public\s+)/, "");
  let i = 0;
  for (const line of have) if (i < want.length && (line === want[i] || bare(line) === want[i])) i++;
  return i === want.length;
}

const FAULTS = {
  python: `\n\nclass TestInjectedFault(unittest.TestCase):\n    def test_round_half_up(self):\n        self.assertEqual(round(2.675, 2), 2.68)\n`,
  javascript: `\n\ntest('decimal addition is exact', () => {\n  assert.equal(0.1 + 0.2, 0.3);\n});\n`,
  typescript: `\n\ntest('decimal addition is exact', () => {\n  assert.equal(0.1 + 0.2, 0.3);\n});\n`,
};

const summaryOf = (run) => (run.ran
  ? { passed: run.passed, failed: run.failed, expected_failures: run.expected_failures, total: run.total, ok: run.ok, timed_out: run.timed_out }
  : { skipped: true, reason: run.reason });

// ------------------------------------------------------------------ AI path
async function analyzeWithClaude(code, hint, runLocally, apiKey, filename) {
  const client = new Anthropic({ apiKey });
  const usage = { input_tokens: 0, output_tokens: 0 };
  // An uploaded file keeps its own name, so the downloaded test imports the user's real file.
  const fileNote = filename ? `\nThe code is the user's file "${filename}": use exactly that as module_filename (if it matches the language).` : "";
  const user = `Heuristic language guess: ${hint || "unknown"}${fileNote}

<code_with_line_numbers>
${numbered(code)}
</code_with_line_numbers>

<code>
${code}
</code>`;
  const messages = [{ role: "user", content: user }];
  const { data, content } = await callJson(client, usage, { system: ANALYZE_SYSTEM, schema: ANALYZE_SCHEMA, messages });

  const lines = code.split("\n").length;
  const clampLine = (n) => Math.min(Math.max(1, Number(n) || 1), lines);
  const result = {
    language: data.language,
    summary: data.summary,
    explanation: data.explanation.map((e) => ({ start_line: clampLine(e.start_line), end_line: clampLine(Math.max(e.start_line, e.end_line)), text: e.text })),
    issues: data.issues.slice(0, 3).map((x) => ({ ...x, start_line: clampLine(x.start_line), end_line: clampLine(Math.max(x.start_line, x.end_line)) })),
    module_filename: data.module_filename, test_filename: data.test_filename,
    framework: FRAMEWORKS[data.language],
  };
  let moduleCode = data.module_code;
  let warning = null;
  if (!keepsOriginal(code, moduleCode)) {
    moduleCode = code;
    warning = "The model changed your code when preparing it for testing, so your original code was used instead.";
  }
  result.module_code = moduleCode;
  result.module_changed = moduleCode !== code;
  result.warning = warning;

  // Iterative refinement: run, and on failure feed the runner output back (tests only).
  let testCode = data.test_code;
  let firstAction = "Generated tests";
  // Test hook (off by default): CE_INJECT_FAULT=1 appends one classic float mistake to the first draft
  // so the self-correction loop can be demonstrated even when Claude's first draft already passes.
  if (process.env.CE_INJECT_FAULT === "1" && FAULTS[data.language]) {
    testCode += FAULTS[data.language];
    firstAction = "Generated tests (+1 injected faulty test, CE_INJECT_FAULT)";
  }
  const rounds = [];
  let run = runLocally ? await runTests(data.language, { moduleFilename: data.module_filename, moduleCode, testFilename: data.test_filename, testCode })
    : { ran: false, reason: "Local test run was switched off." };
  rounds.push({ round: 1, action: firstAction, ...summaryOf(run) });
  messages.push({ role: "assistant", content }); // unchanged, append-only history
  for (let i = 0; i < MAX_FIX_ROUNDS && run.ran && !run.ok; i++) {
    messages.push({ role: "user", content: fixPrompt(run, testCode) });
    const fix = await callJson(client, usage, { system: ANALYZE_SYSTEM, schema: FIX_SCHEMA, messages, effort: "medium" });
    messages.push({ role: "assistant", content: fix.content });
    testCode = fix.data.test_code;
    run = await runTests(data.language, { moduleFilename: data.module_filename, moduleCode, testFilename: data.test_filename, testCode });
    rounds.push({ round: i + 2, action: "Claude fixed the tests", diagnosis: fix.data.diagnosis, ...summaryOf(run) });
  }
  return { mode: "ai", ...result, test_code: testCode, run, rounds, usage };
}

async function refactorWithClaude(body, apiKey) {
  const client = new Anthropic({ apiKey });
  const usage = { input_tokens: 0, output_tokens: 0 };
  const issues = (Array.isArray(body.issues) ? body.issues : []).slice(0, 3).map((x, i) => `Issue ${i + 1}: ${str(x.title)}`).join("\n");
  const messages = [{
    role: "user",
    content: `Language: ${body.language}\nFile: ${body.module_filename}\n${issues ? `Known issues (do NOT fix them here):\n${issues}\n` : ""}
<module_code>
${body.module_code}
</module_code>

These tests must give the same results after your refactor:
<test_code filename="${body.test_filename}">
${body.test_code}
</test_code>`,
  }];
  let { data, content } = await callJson(client, usage, { system: REFACTOR_SYSTEM, schema: REFACTOR_SCHEMA, messages });
  const files = (code) => ({ moduleFilename: body.module_filename, moduleCode: code, testFilename: body.test_filename, testCode: body.test_code });
  // "Behaviour unchanged" means the SAME results as the original code gave: not necessarily all green
  // (if the analysis left a failing test, the refactor must fail it the same way).
  const b = body.baseline && typeof body.baseline === "object" ? body.baseline : null;
  const hasBaseline = b && ["total", "passed", "failed", "expected_failures"].every((k) => Number.isInteger(b[k]));
  const same = (run) => run.ran && !run.timed_out && (hasBaseline
    ? run.total === b.total && run.passed === b.passed && run.failed === b.failed && run.expected_failures === b.expected_failures
    : run.ok);
  const want = hasBaseline ? `${b.passed} passed, ${b.failed} failed, ${b.expected_failures} expected failures` : "all passing";
  const rounds = [];
  let run = body.run_tests ? await runTests(body.language, files(data.refactored_code)) : { ran: false, reason: "Local test run was switched off." };
  run.same = same(run);
  rounds.push({ round: 1, action: "Refactored", ...summaryOf(run), same: run.same });
  if (run.ran && !run.same) {
    messages.push({ role: "assistant", content });
    messages.push({ role: "user", content: `The original code gave: ${want}. Your refactor gives: ${run.passed} passed, ${run.failed} failed, ${run.expected_failures} expected failures${run.timed_out ? " (TIMED OUT)" : ""}.\n<runner_output>\n${run.output.slice(-12_000)}\n</runner_output>\nRestore the original behaviour while keeping the readability improvements. Return the complete file again.` });
    ({ data } = await callJson(client, usage, { system: REFACTOR_SYSTEM, schema: REFACTOR_SCHEMA, messages }));
    run = await runTests(body.language, files(data.refactored_code));
    run.same = same(run);
    rounds.push({ round: 2, action: "Claude restored behaviour", ...summaryOf(run), same: run.same });
  }
  return { mode: "ai", refactored_code: data.refactored_code, changes: data.changes, run, rounds, usage, baseline: hasBaseline ? want : null };
}

// ------------------------------------------------------------------ demo path (no key)
// Heuristics so the UI can be shown without a key. Clearly NOT AI. It still runs a real smoke test.
function analyzeHeuristic(code, language) {
  const lines = code.split("\n");
  const explanation = [], issues = [];
  const funcs = [];
  lines.forEach((raw, i) => {
    const l = raw.trim(); const n = i + 1;
    if (!l || /^[{}();]+$/.test(l)) return;
    // Only unindented definitions are module-level (methods and nested helpers can't be imported).
    const topLevel = !/^\s/.test(raw);
    let m, text = null;
    if ((m = l.match(/^(?:export\s+)?(?:async\s+)?(?:def|function)\s+(\w+)\s*\(([^)]*)\)/))) {
      if (topLevel) funcs.push(m[1]);
      text = `${topLevel ? "Defines" : /\bself\b|\bthis\b/.test(m[2]) || /^\s+def\b/.test(raw) ? "Defines method" : "Defines helper"} ${m[1]}(${m[2].trim()}).`;
    } else if ((m = l.match(/^(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/))) { if (topLevel) funcs.push(m[1]); text = `Defines ${m[1]} as an arrow function.`; }
    else if ((language === "java" || language === "csharp") && (m = l.match(/^(?:public\s+|private\s+|protected\s+|static\s+)*(?:[\w<>[\]]+\s+)(\w+)\s*\(([^)]*)\)\s*\{?$/))
      && !/^(if|for|while|switch|return|throw|new|await|catch)\b/.test(l)) { funcs.push(m[1]); text = `Declares method ${m[1]}(${m[2].trim()}).`; }
    else if (/^class\b|^\w.*\bclass\s+\w+/.test(l)) text = "Declares a class.";
    else if (/^(for|while)\b/.test(l)) text = "Starts a loop.";
    else if (/^(if|elif|else if)\b/.test(l)) text = "Checks a condition.";
    else if (/^else\b/.test(l)) text = "Otherwise branch.";
    else if (/^return\b/.test(l)) text = `Returns ${l.replace(/^return\s*/, "").replace(/;$/, "") || "nothing"}.`;
    else if (/^(raise|throw)\b/.test(l)) text = "Raises an error.";
    else if (/^(try|except|catch|finally)\b/.test(l)) text = "Error handling.";
    if (text) explanation.push({ start_line: n, end_line: n, text });
    // Division by a variable or len(...) (not by a number literal), ignoring comment lines and regex literals.
    if (issues.length < 3 && !/^(#|\/\/|\*)/.test(l) && !/\.match\(|\/\^/.test(l) && /[\w)\]]\s*\/\s*(?!\d)(len\(|[A-Za-z_])/.test(l)) {
      issues.push({ title: "Possible division by zero", severity: "high", start_line: n, end_line: n,
        trigger: "A zero (or empty collection) as the divisor", impact: "Crashes or returns Infinity/NaN", fix: "Check the divisor before dividing." });
    }
    if (issues.length < 3 && /\[0\]/.test(l)) issues.push({ title: "Assumes a non-empty collection", severity: "medium", start_line: n, end_line: n,
      trigger: "An empty list/array", impact: "IndexError / undefined", fix: "Handle the empty case first." });
    if (issues.length < 3 && /^except\s*:/.test(l)) issues.push({ title: "Bare except hides errors", severity: "medium", start_line: n, end_line: n,
      trigger: "Any unexpected error", impact: "Bugs are silently swallowed", fix: "Catch specific exceptions." });
  });
  const ext = LANGUAGES[language]?.ext || "txt";
  const base = language === "python" ? "module" : language === "java" || language === "csharp" ? "Module" : "module";
  const moduleFilename = `${base}.${ext}`;
  let moduleCode = code, testFilename, testCode;
  const names = [...new Set(funcs)].slice(0, 8);
  if (language === "python") {
    testFilename = "test_module.py";
    testCode = `import unittest\nimport module\n\n\nclass TestSmoke(unittest.TestCase):\n    """Demo mode: only checks the functions exist. Add an API key for real tests."""\n\n${names.map((f) => `    def test_${f}_exists(self):\n        self.assertTrue(callable(getattr(module, "${f}", None)))\n`).join("\n") || "    def test_imports(self):\n        self.assertIsNotNone(module)\n"}\n\nif __name__ == "__main__":\n    unittest.main()\n`;
  } else if (language === "javascript" || language === "typescript") {
    const isEsm = language === "typescript" || /^\s*(export|import)\s/m.test(code);
    let tested = names;
    if (isEsm && names.length) {
      // Export every top-level function that isn't exported yet (only adds the keyword).
      moduleCode = code.replace(new RegExp(`^(async\\s+function|function|const|let)\\s+(${names.join("|")})\\b`, "gm"), "export $1 $2");
    } else if (/module\.exports/.test(code)) {
      const exportsText = code.slice(code.indexOf("module.exports"));
      tested = names.filter((f) => new RegExp(`\\b${f}\\b`).test(exportsText));
    } else if (names.length) {
      moduleCode = `${code}\n\nmodule.exports = { ${names.join(", ")} };\n`;
    }
    testFilename = `module.test.${ext}`;
    const imp = isEsm ? `import * as mod from "./${moduleFilename}";` : `const mod = require("./${moduleFilename}");`;
    const head = isEsm ? `import test from "node:test";\nimport assert from "node:assert/strict";` : `const test = require("node:test");\nconst assert = require("node:assert/strict");`;
    testCode = `${head}\n${imp}\n\n// Demo mode: only checks the functions exist. Add an API key for real tests.\n${tested.map((f) => `test("${f} is exported", () => {\n  assert.equal(typeof mod.${f}, "function");\n});\n`).join("\n") || `test("module loads", () => {\n  assert.ok(mod);\n});\n`}`;
  } else {
    testFilename = language === "java" ? "ModuleTest.java" : "ModuleTests.cs";
    testCode = `// Demo mode can't write ${LANGUAGES[language]?.label || ""} tests. Add an API key for real tests.\n`;
  }
  return {
    mode: "demo", language,
    summary: `Demo mode: keyword-based walkthrough of ${names.length} function(s). Add an API key for a real explanation.`,
    explanation, issues, module_filename: moduleFilename, module_code: moduleCode, module_changed: moduleCode !== code,
    test_filename: testFilename, test_code: testCode, framework: FRAMEWORKS[language], warning: null,
  };
}

// ------------------------------------------------------------------ http
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".py": "text/plain; charset=utf-8", ".ts": "text/plain; charset=utf-8", ".java": "text/plain; charset=utf-8", ".cs": "text/plain; charset=utf-8",
};

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new UserError(413, "Request is too large.");
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new UserError(400, "Request body must be JSON."); }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function readCode(body) {
  const code = str(body.code).replace(/^﻿/, "").replace(/\r\n/g, "\n");
  if (!code.trim()) throw new UserError(400, "Paste some code or upload a source file first.");
  if (code.length > MAX_CODE_CHARS) throw new UserError(413, `That's ${code.length.toLocaleString()} characters - the limit is ${MAX_CODE_CHARS.toLocaleString()}. Paste one function or class at a time.`);
  if (code.trim().split("\n").length < 2 && code.trim().length < 15) throw new UserError(400, "That's too short to explain - paste a whole function.");
  return code;
}
const keyFrom = (body) => str(body.api_key).trim() || process.env.ANTHROPIC_API_KEY;

async function handleAnalyze(req, res) {
  const body = await readJsonBody(req);
  const code = readCode(body);
  const chosen = LANGUAGES[str(body.language)] ? str(body.language) : null;
  const detected = detectLanguage(code);
  const hint = chosen || detected.language;
  const runLocally = body.run_tests !== false;
  const filename = /^[A-Za-z_][\w.-]{0,80}\.(py|js|mjs|cjs|ts|mts|java|cs)$/.test(str(body.filename)) ? str(body.filename) : null;
  const apiKey = keyFrom(body);
  const started = Date.now();
  let out;
  if (apiKey) out = await analyzeWithClaude(code, hint, runLocally, apiKey, filename);
  else {
    if (!hint) throw new UserError(400, "Couldn't tell which language this is. Pick it from the language menu.");
    out = analyzeHeuristic(code, hint);
    out.run = runLocally ? await runTests(hint, { moduleFilename: out.module_filename, moduleCode: out.module_code, testFilename: out.test_filename, testCode: out.test_code })
      : { ran: false, reason: "Local test run was switched off." };
    out.rounds = [{ round: 1, action: "Demo smoke test", ...summaryOf(out.run) }];
  }
  sendJson(res, 200, { ...out, detected: detected.language, model: apiKey ? MODEL : "heuristic-demo", elapsed_ms: Date.now() - started });
}

async function handleRefactor(req, res) {
  const body = await readJsonBody(req);
  if (!LANGUAGES[str(body.language)]) throw new UserError(400, "Analyze the code first.");
  for (const k of ["module_filename", "module_code", "test_filename", "test_code"]) if (!str(body[k])) throw new UserError(400, "Analyze the code first.");
  if (body.module_code.length > MAX_CODE_CHARS * 1.2) throw new UserError(413, "That code is too long to refactor here.");
  const apiKey = keyFrom(body);
  if (!apiKey) throw new UserError(400, "Refactoring needs AI mode - add an API key.");
  const started = Date.now();
  const out = await refactorWithClaude({ ...body, run_tests: body.run_tests !== false }, apiKey);
  sendJson(res, 200, { ...out, model: MODEL, elapsed_ms: Date.now() - started });
}

async function serveFile(dir, rel, res) {
  const file = path.resolve(dir, rel);
  if (!file.startsWith(dir + path.sep)) return sendJson(res, 404, { error: "Not found" });
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  } catch { sendJson(res, 404, { error: "Not found" }); }
}

// This server runs code on the machine, so only this app's own page may call it.
// - Host must be localhost: blocks DNS-rebinding pages that point their own domain at 127.0.0.1.
// - A browser sends Origin on cross-site POSTs: it must be this server.
// - POSTs must be application/json: a cross-site page can't send that without a CORS preflight,
//   which this server never approves.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
function checkLocalRequest(req) {
  if (!LOCAL_HOST.test(req.headers.host || "")) throw new UserError(403, "Open the app at http://localhost:" + PORT);
  const origin = req.headers.origin;
  if (origin && !new RegExp(`^http://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${PORT}$`, "i").test(origin)) {
    throw new UserError(403, "Requests from other websites are not allowed.");
  }
  if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] || "")) {
    throw new UserError(415, "Send the request as application/json.");
  }
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch { return sendJson(res, 400, { error: "Bad request" }); }
  console.log(`${new Date().toLocaleTimeString()} ${req.method} ${pathname}`);
  try {
    checkLocalRequest(req);
    if (req.method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, { model: MODEL, server_key: Boolean(process.env.ANTHROPIC_API_KEY), toolchains: TOOLCHAINS, frameworks: FRAMEWORKS });
    }
    if (req.method === "POST" && pathname === "/api/analyze") return await handleAnalyze(req, res);
    if (req.method === "POST" && pathname === "/api/refactor") return await handleRefactor(req, res);
    if (req.method === "GET" && pathname.startsWith("/samples/")) return await serveFile(SAMPLES_DIR, pathname.slice(9), res);
    if (req.method === "GET") return await serveFile(PUBLIC_DIR, pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""), res);
    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    if (status === 500) console.error(err);
    else console.log(`  -> ${status}: ${err.message}`);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "Unexpected server error." : err.message });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use - the app is probably already running.`);
    console.error(`Open http://localhost:${PORT}, or stop the other copy first, or set PORT to another number.`);
  } else console.error(`Server failed to start: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Code Explainer running at http://localhost:${PORT}  (Ctrl+C to stop)`);
  console.log(`API key: ${process.env.ANTHROPIC_API_KEY ? "found in ANTHROPIC_API_KEY" : "not set - demo mode unless a key is entered in the UI"}`);
  console.log(`Test runners: Python ${TOOLCHAINS.python ? "yes" : "no"}, Node yes, Java no, C# no`);
});
