// The target repository: config (.watchdog.json + .watchdog/rules.md), git, scanning, tests and the
// isolated worktree the agent works in. The agent never touches the developer's own working tree.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run, UserError, readJson, clip } from "./util.js";

const PYSCAN = path.join(path.dirname(fileURLToPath(import.meta.url)), "pyscan.py");
export const PYTHON = process.env.PYTHON || "python";

const DEFAULTS = {
  test_command: [PYTHON, "-m", "unittest", "discover", "-s", "tests", "-t", ".", "-v"],
  protected: ["tests/", "test/", ".watchdog", ".watchdog.json", "setup.py", "setup.cfg", "pyproject.toml", "conftest.py", ".github/"],
  max_issues: 25,
  fix_failing_tests: true,
  test_timeout_seconds: 120,
};

export async function git(cwd, args, opts = {}) {
  const r = await run("git", ["-c", "core.quotepath=false", ...args], { cwd, timeout: 60_000, ...opts });
  if (r.code !== 0 && !opts.allowFail) throw new UserError(500, `git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split("\n")[0]}`);
  return r;
}

/** Validate a repo path and read its watchdog config. */
export async function openRepo(dir) {
  const root = path.resolve(String(dir || "").trim().replace(/^"|"$/g, ""));
  if (!dir || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new UserError(400, `Folder not found: ${root}`);
  const top = await git(root, ["rev-parse", "--show-toplevel"], { allowFail: true });
  if (top.code !== 0) throw new UserError(400, "That folder is not a git repository. The watchdog works on an isolated branch, so it needs git (run `git init` and commit first).");
  const repoRoot = path.resolve(top.stdout.trim());
  const head = await git(repoRoot, ["rev-parse", "--verify", "HEAD"], { allowFail: true });
  if (head.code !== 0) throw new UserError(400, "The repository has no commits yet. Commit your code first: fixes go on a branch made from HEAD.");
  const branch = (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  const dirty = (await git(repoRoot, ["status", "--porcelain", "--untracked-files=no"])).stdout.trim().split("\n").filter(Boolean).length;
  const user = readJson(path.join(repoRoot, ".watchdog.json"), {});
  const config = { ...DEFAULTS, ...pick(user) };
  const rulesFile = path.join(repoRoot, ".watchdog", "rules.md");
  const rules = fs.existsSync(rulesFile) ? clip(fs.readFileSync(rulesFile, "utf8"), 4000) : "";
  return { root: repoRoot, name: path.basename(repoRoot), head: head.stdout.trim(), branch, dirty, config, rules, hasConfig: Object.keys(user).length > 0 };
}
function pick(u) {
  const out = {};
  if (Array.isArray(u.test_command) && u.test_command.length && u.test_command.every((x) => typeof x === "string")) out.test_command = u.test_command;
  if (Array.isArray(u.protected) && u.protected.every((x) => typeof x === "string")) out.protected = [...new Set([...DEFAULTS.protected, ...u.protected])];
  if (Number.isInteger(u.max_issues) && u.max_issues > 0) out.max_issues = Math.min(u.max_issues, 100);
  if (typeof u.fix_failing_tests === "boolean") out.fix_failing_tests = u.fix_failing_tests;
  if (Number.isInteger(u.test_timeout_seconds) && u.test_timeout_seconds > 0) out.test_timeout_seconds = Math.min(u.test_timeout_seconds, 900);
  return out;
}

/** Scan with the Python helper; group into issues the agent works on. */
export async function scan(root) {
  const r = await run(PYTHON, [PYSCAN, "scan", root], { timeout: 120_000, maxOutput: 50_000_000 });
  if (r.code !== 0) throw new UserError(500, `Scanner failed: ${r.timedOut ? "timed out" : (r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`}. Is Python 3 installed (set PYTHON=... if it isn't on PATH)?`);
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch { throw new UserError(500, `Scanner output couldn't be read${r.truncated ? " (the repository is too large)" : ""}.`); }
  const { files, issues } = parsed;
  return { files, findings: issues };
}

/** One issue per file for documentation (docstrings + hints), one per TODO, one per syntax error. */
export function groupIssues(findings, failingTests, config) {
  const out = [];
  const docs = new Map();
  for (const f of findings) {
    if (f.kind === "missing_docstring" || f.kind === "missing_type_hints") {
      if (!docs.has(f.file)) docs.set(f.file, []);
      docs.get(f.file).push(f);
    } else if (f.kind === "todo") {
      out.push({ kind: "todo", file: f.file, line: f.line, symbol: f.symbol, title: f.detail, items: [f] });
    } else if (f.kind === "syntax_error") {
      out.push({ kind: "syntax_error", file: f.file, line: f.line, symbol: null, title: `Syntax error: ${f.detail}`, items: [f] });
    }
  }
  for (const [file, items] of docs) {
    const symbols = [...new Set(items.map((i) => i.symbol))];
    out.push({ kind: "docs", file, line: items[0].line, symbol: null, title: `Document ${symbols.length} symbol${symbols.length > 1 ? "s" : ""}: ${symbols.join(", ")}`, items });
  }
  if (config.fix_failing_tests) for (const t of failingTests) out.push({ kind: "failing_test", file: t.file || null, line: null, symbol: t.id, title: `Failing test: ${t.id}`, items: [], test: t });
  const order = { syntax_error: 0, failing_test: 1, docs: 2, todo: 3 };
  out.sort((a, b) => order[a.kind] - order[b.kind] || String(a.file).localeCompare(String(b.file)) || (a.line || 0) - (b.line || 0));
  return out.map((x, i) => ({ id: `I-${String(i + 1).padStart(2, "0")}`, status: "open", ...x }));
}

// ---------------------------------------------------------------- tests

/** Run the test command; parse unittest (-v) and pytest output into per-test results. */
export async function runTests(cwd, config) {
  const [cmd, ...args] = config.test_command;
  const r = await run(cmd === "python" ? PYTHON : cmd, args, { cwd, timeout: config.test_timeout_seconds * 1000 });
  const text = `${r.stdout}\n${r.stderr}`;
  const failed = new Map();
  let passed = 0;
  // unittest -v: "test_x (pkg.mod.Class.test_x) ... ok|FAIL|ERROR"
  for (const m of text.matchAll(/^(\w+) \(([\w.]+)\)(?:\n.*?)? \.\.\. (ok|FAIL|ERROR|skipped.*|expected failure|unexpected success)\s*$/gm)) {
    if (m[3] === "ok" || m[3].startsWith("skipped") || m[3] === "expected failure") passed++;
    else failed.set(m[2], { id: m[2], status: m[3] });
  }
  // unittest failure headers (also catches import errors: "ERROR: test_mod (unittest.loader._FailedTest...)")
  for (const m of text.matchAll(/^(FAIL|ERROR): (\w+) \(([\w.]+)\)/gm)) if (!failed.has(m[3])) failed.set(m[3], { id: m[3], status: m[1] });
  // pytest: "PASSED/FAILED tests/test_x.py::test_y"
  for (const m of text.matchAll(/^(FAILED|ERROR) ([\w/\\.-]+::[\w:[\]-]+)/gm)) failed.set(m[2], { id: m[2], status: m[1] });
  const pyPassed = text.match(/=+ .*?(\d+) passed/);
  if (pyPassed) passed = Math.max(passed, Number(pyPassed[1]));
  const ran = Number((text.match(/^Ran (\d+) tests?/m) || [])[1]) || passed + failed.size;
  for (const f of failed.values()) {
    f.file = testFile(f.id);
    f.output = failureBlock(text, f.id);
  }
  const ok = r.code === 0 && !r.timedOut;
  return { ok, code: r.code, timedOut: r.timedOut, ran, passed, failed: [...failed.values()], ms: r.ms, output: clip(text.trim(), 6000) };
}
function testFile(id) {
  if (id.includes("::")) return id.split("::")[0];
  const parts = id.split(".");
  return parts.length > 2 ? `${parts.slice(0, -2).join("/")}.py` : null;
}
function failureBlock(text, id) {
  const i = text.indexOf(`(${id})\n---`);
  const j = i >= 0 ? i : text.indexOf(id);
  if (j < 0) return "";
  const block = text.slice(j, j + 2500).split(/\n={20,}\n/)[0];
  return clip(block, 1800);
}

/** Did `now` get worse than `base`? New failing tests, fewer tests, or a crash/timeout. */
export function regression(base, now) {
  const before = new Set(base.failed.map((f) => f.id));
  const newly = now.failed.filter((f) => !before.has(f.id));
  if (now.timedOut) return { worse: true, why: "the test run timed out", newly };
  if (newly.length) return { worse: true, why: `${newly.length} test${newly.length > 1 ? "s" : ""} newly failing: ${newly.map((f) => f.id).join(", ")}`, newly };
  if (now.ran < base.ran) return { worse: true, why: `only ${now.ran} of ${base.ran} tests ran (import error?)`, newly };
  if (!now.ok && base.ok) return { worse: true, why: `the test command now exits with code ${now.code}`, newly };
  return { worse: false, newly: [] };
}

// ---------------------------------------------------------------- worktree on a timestamped branch

export async function createWorktree(repo, dir, branch) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await git(repo.root, ["worktree", "add", "-b", branch, dir, repo.head]);
  return dir;
}
export async function removeWorktree(repo, dir, { deleteBranch, branch } = {}) {
  await git(repo.root, ["worktree", "remove", "--force", dir], { allowFail: true });
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  await git(repo.root, ["worktree", "prune"], { allowFail: true });
  if (deleteBranch && branch) await git(repo.root, ["branch", "-D", branch], { allowFail: true });
}
export async function diff(dir) {
  return (await git(dir, ["diff", "--no-color", "HEAD"])).stdout;
}
export async function commit(dir, message) {
  await git(dir, ["add", "-u"]); // tracked files only: no caches or stray files
  const ident = ["-c", "user.name=Repo Watchdog", "-c", "user.email=watchdog@localhost"];
  const r = await run("git", [...ident, "commit", "-q", "-m", message], { cwd: dir, timeout: 60_000 });
  if (r.code !== 0) throw new UserError(500, `git commit failed: ${(r.stderr || r.stdout).trim().split("\n")[0]}`);
  return (await git(dir, ["rev-parse", "--short", "HEAD"])).stdout.trim();
}

/** Is a repo-relative path one the agent may edit? */
export function editable(config, rel) {
  const p = rel.replace(/\\/g, "/");
  if (!p.endsWith(".py")) return `only Python source files can be edited (${p})`;
  const name = p.split("/").pop();
  if (/^test_|_test\.py$|^conftest\.py$/.test(name)) return `${p} is a test file: tests are the referee and are never edited`;
  for (const prot of config.protected) {
    const q = prot.replace(/\\/g, "/");
    if (q.endsWith("/") ? p.startsWith(q) || p.includes(`/${q}`) : p === q || p.startsWith(`${q}/`)) return `${p} is protected by the repo's watchdog config`;
  }
  return null;
}

/** Resolve a repo-relative path inside the worktree; refuse anything outside it or in .git. */
export function safePath(root, rel) {
  const p = String(rel || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p || p.startsWith("/") || /^[a-z]:/i.test(p)) return { error: "Use a path relative to the repo root, e.g. shopkit/pricing.py." };
  const full = path.resolve(root, p);
  const rootAbs = path.resolve(root);
  if (full !== rootAbs && !full.startsWith(rootAbs + path.sep)) return { error: `${p} is outside the repository.` };
  if (/(^|\/)\.git(\/|$)/.test(p)) return { error: "The .git folder is off limits." };
  return { full, rel: path.relative(rootAbs, full).replace(/\\/g, "/") };
}

/** Python AST invariance: identical apart from docstrings, annotations and typing imports? */
export async function sameCode(before, after) {
  const r = await run(PYTHON, [PYSCAN, "same"], { input: JSON.stringify({ before, after }), timeout: 30_000, maxOutput: 1_000_000 });
  if (r.code !== 0) return { same: false, error: (r.stderr || "checker failed").trim().split("\n").pop() };
  return JSON.parse(r.stdout);
}
export async function syntaxOk(src) {
  const r = await run(PYTHON, [PYSCAN, "syntax"], { input: src, timeout: 30_000 });
  if (r.code !== 0) return { ok: false, error: "syntax checker failed" };
  return JSON.parse(r.stdout);
}
