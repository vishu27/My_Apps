// Runs generated unit tests locally, in a throw-away temp folder, with a timeout and a minimal
// environment (the API key is NOT passed to the code under test).
//   Python      -> python -m unittest   (standard library)
//   JavaScript  -> node --test          (built into Node)
//   TypeScript  -> node --test          (Node strips the types natively)
//   Java / C#   -> generated only; no JDK / .NET SDK is assumed

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TIMEOUT_MS = 20_000;
const MAX_OUTPUT = 40_000;
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,80}\.(py|js|mjs|cjs|ts|mts|java|cs)$/;
// The extensions each runner can actually load (a .js module can't be imported by a Python test).
const EXTENSIONS = { python: /\.py$/, javascript: /\.(js|mjs|cjs)$/, typescript: /\.(ts|mts|js|mjs)$/, java: /\.java$/, csharp: /\.cs$/ };

function probe(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 8000, windowsHide: true });
    return r.status === 0 ? (r.stdout || r.stderr).trim().split(/\r?\n/)[0] : null;
  } catch { return null; }
}

// Which runners exist on this machine (checked once at startup).
const PYTHON = ["python", "python3", "py"].find((c) => probe(c, ["--version"])) || null;
export const TOOLCHAINS = {
  python: PYTHON ? probe(PYTHON, ["--version"]) : null,
  javascript: `Node ${process.version}`,
  typescript: `Node ${process.version} (built-in type stripping)`,
  java: null,
  csharp: null,
};

export const FRAMEWORKS = {
  python: "unittest (standard library)",
  javascript: "node:test + node:assert/strict",
  typescript: "node:test + node:assert/strict",
  java: "JUnit 5",
  csharp: "xUnit",
};

function commandFor(language, testFile) {
  if (language === "python") return PYTHON ? [PYTHON, ["-B", "-m", "unittest", "-v", testFile.replace(/\.py$/, "")]] : null;
  if (language === "javascript" || language === "typescript") return [process.execPath, ["--test", "--test-reporter=spec", testFile]];
  return null;
}

function killTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else child.kill("SIGKILL");
}

// Pull pass/fail counts out of the runner's own summary lines.
function parseCounts(language, out) {
  const n = (re) => Number(out.match(re)?.[1] || 0);
  if (language === "python") {
    const total = n(/Ran (\d+) tests?/);
    // "expected failures=N" also contains "failures=N", so exclude it explicitly.
    const failed = n(/(?<!expected )failures=(\d+)/) + n(/errors=(\d+)/) + n(/unexpected successes=(\d+)/);
    const expected = n(/expected failures=(\d+)/);
    const skipped = n(/skipped=(\d+)/);
    return { total, passed: Math.max(0, total - failed - expected - skipped), failed, expected_failures: expected, skipped };
  }
  return { total: n(/ℹ tests (\d+)/), passed: n(/ℹ pass (\d+)/), failed: n(/ℹ fail (\d+)/) + n(/ℹ cancelled (\d+)/),
    expected_failures: n(/ℹ todo (\d+)/), skipped: n(/ℹ skipped (\d+)/) };
}

export async function runTests(language, files) {
  const { moduleFilename, moduleCode, testFilename, testCode } = files;
  if (!SAFE_NAME.test(moduleFilename) || !SAFE_NAME.test(testFilename) || moduleFilename === testFilename) {
    return { ran: false, reason: "Unsafe or invalid file names were proposed, so the tests were not run." };
  }
  const ext = EXTENSIONS[language];
  if (!ext || !ext.test(moduleFilename) || !ext.test(testFilename)) {
    return { ran: false, reason: `The file names (${moduleFilename}, ${testFilename}) don't match ${language}, so the tests were not run.` };
  }
  const cmd = commandFor(language, testFilename);
  if (!cmd) {
    const what = { java: "a Java JDK with JUnit 5", csharp: "the .NET SDK with xUnit", python: "Python" }[language] || language;
    return { ran: false, reason: `Not run: ${what} isn't installed on this computer. The test file is ready to download and run in your project.` };
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "code-explainer-"));
  try {
    await fs.writeFile(path.join(dir, moduleFilename), moduleCode, "utf8");
    await fs.writeFile(path.join(dir, testFilename), testCode, "utf8");
    const started = Date.now();
    const env = {
      PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: dir, TMP: dir, USERPROFILE: process.env.USERPROFILE,
      PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1", NO_COLOR: "1", FORCE_COLOR: "0",
    };
    const { code, output, timedOut, summary } = await new Promise((resolve) => {
      const child = spawn(cmd[0], cmd[1], { cwd: dir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      // Keep the END of the output: that's where Python prints "Ran N tests" and the verdict.
      // setEncoding decodes UTF-8 across chunk boundaries (no broken characters).
      // The summary lines are also collected as they stream past, so trimming can never lose them
      // (node prints its summary BEFORE the failure details, Python prints it at the very end).
      let output = ""; let timedOut = false; let trimmed = false; let partial = ""; const summary = [];
      const SUMMARY = /^\s*(ℹ (tests|pass|fail|cancelled|skipped|todo) \d+|Ran \d+ tests? in|OK\b|FAILED \()/;
      const add = (d) => {
        output += d;
        const lines = (partial + d).split(/\r?\n/); partial = lines.pop();
        for (const l of lines) if (SUMMARY.test(l)) summary.push(l.trim());
        if (output.length > MAX_OUTPUT * 4) { output = output.slice(-MAX_OUTPUT * 2); trimmed = true; }
      };
      child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      child.stdout.on("data", add); child.stderr.on("data", add);
      const finish = (r) => {
        if (SUMMARY.test(partial)) summary.push(partial.trim());
        r.summary = summary.join("\n");
        if (r.output.length > MAX_OUTPUT) { r.output = r.output.slice(-MAX_OUTPUT); trimmed = true; }
        if (trimmed) r.output = "[... earlier output trimmed ...]\n" + r.output;
        resolve(r);
      };
      const timer = setTimeout(() => { timedOut = true; killTree(child); }, TIMEOUT_MS);
      child.on("error", (err) => { clearTimeout(timer); finish({ code: -1, output: `Could not start the test runner: ${err.message}`, timedOut }); });
      child.on("close", (code) => { clearTimeout(timer); finish({ code, output, timedOut }); });
    });
    const clean = output.replaceAll(dir + path.sep, "").replaceAll(dir, ".").replace(/\x1b\[[0-9;]*m/g, "");
    const counts = parseCounts(language, summary || clean);
    return {
      ran: true, command: `${path.basename(cmd[0])} ${cmd[1].join(" ")}`, exit_code: code, timed_out: timedOut,
      ok: code === 0 && !timedOut && counts.total > 0, ...counts,
      output: timedOut ? `${clean}\n\n[Stopped after ${TIMEOUT_MS / 1000} s - the code or a test may loop forever or wait for input.]` : clean,
      ms: Date.now() - started,
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
