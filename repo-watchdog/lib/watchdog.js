// Orchestrator shared by the web app and the CLI.
//
// A run: isolated worktree on a new timestamped branch -> baseline tests -> scan -> for each issue
// (plan -> edit -> verify, auto-revert) -> final verification -> commit verified fixes on the branch ->
// report + PR description + diff -> notify. The developer's own working tree is never modified.

import fs from "node:fs";
import path from "node:path";
import { openRepo, scan, groupIssues, runTests, regression, createWorktree, removeWorktree, diff, commit, git } from "./repo.js";
import { fixWithClaude, MODEL } from "./agent.js";
import { fixWithDemo } from "./demo.js";
import { rollback } from "./tools.js";
import { writeRunFiles, renderReport, renderPR, terminalSummary, counts, desktopToast, postWebhook } from "./report.js";
import { readJson, atomicWriteJson, stamp, UserError, run as runProc } from "./util.js";

function alive(pid) { try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } }
const summarize = (t) => `${t.ran} tests, ${t.failed.length} failing`;

export class Watchdog {
  constructor(appRoot) {
    this.appRoot = appRoot;
    this.paths = { state: path.join(appRoot, "state"), worktrees: path.join(appRoot, "worktrees"), runs: path.join(appRoot, "output", "runs"), demo: path.join(appRoot, "workspace", "shopkit"), samples: path.join(appRoot, "samples", "demo-repo") };
    this.lock();
    this.stateFile = path.join(this.paths.state, "state.json");
    this.s = { repo_path: null, runs: [], settings: { toast: true, webhook_url: "", effort: "medium", auto_fix: false }, ...readJson(this.stateFile, {}) };
    this.events = []; this.eventSeq = 0; this.current = null; this.preview = null; this.apiKey = null;
    this.usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, turns: 0 };
    this.watching = false; this.watchTimer = null; this.sig = null;
  }
  lock() {
    fs.mkdirSync(this.paths.state, { recursive: true });
    const file = path.join(this.paths.state, "watchdog.lock");
    const held = readJson(file, null);
    if (held?.pid && held.pid !== process.pid && alive(held.pid)) throw new Error(`Another Repo Watchdog (pid ${held.pid}) is already running from ${this.appRoot}. Stop it first.`);
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid }));
    process.once("exit", () => { try { if (readJson(file, null)?.pid === process.pid) fs.rmSync(file); } catch {} });
  }
  save() { atomicWriteJson(this.stateFile, this.s); }
  event(kind, text, extra = {}) {
    this.events.push({ seq: ++this.eventSeq, at: new Date().toISOString(), kind, text, ...extra });
    if (this.events.length > 800) this.events.shift();
  }
  key() { return this.apiKey || process.env.ANTHROPIC_API_KEY || null; }
  mode() { return this.key() ? "ai" : "demo"; }

  // ---------------------------------------------------------------- demo repo
  async ensureDemoRepo({ reset = false } = {}) {
    const dir = this.paths.demo;
    if (reset && fs.existsSync(dir)) {
      if (this.current) throw new UserError(409, "A run is in progress.");
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    if (!fs.existsSync(path.join(dir, ".git"))) {
      fs.cpSync(this.paths.samples, dir, { recursive: true });
      const ident = ["-c", "user.name=Demo Developer", "-c", "user.email=dev@localhost"];
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], [...ident, "commit", "-q", "-m", "shopkit: pricing, orders and currency helpers"]]) {
        const r = await runProc("git", args, { cwd: dir, timeout: 60_000 });
        if (r.code !== 0) throw new UserError(500, `Couldn't create the demo repo: ${(r.stderr || r.stdout).trim()}`);
      }
      this.event("system", "Demo repo ready: workspace/shopkit (a git repo with docstring debt, TODOs and one failing test).");
    }
    return dir;
  }

  // ---------------------------------------------------------------- target repo + preview scan
  async setRepo(p) {
    const repo = await openRepo(p);
    this.s.repo_path = repo.root; this.save();
    this.event("system", `Target repo: ${repo.root} (${repo.branch} @ ${repo.head.slice(0, 7)})${repo.hasConfig ? " with .watchdog.json" : ""}.`);
    this.sig = null;
    await this.rescan();
    return repo;
  }
  async rescan() {
    if (!this.s.repo_path) return null;
    try {
      const repo = await openRepo(this.s.repo_path);
      const { files, findings } = await scan(repo.root);
      this.preview = { at: new Date().toISOString(), repo, files, issues: groupIssues(findings, [], repo.config), findings: findings.length };
    } catch (err) { this.preview = { at: new Date().toISOString(), error: err.message }; }
    return this.preview;
  }

  // ---------------------------------------------------------------- watch mode
  setWatch(on, autoFix) {
    if (typeof autoFix === "boolean") { this.s.settings.auto_fix = autoFix; this.save(); }
    if (on && !this.watching) { this.watching = true; this.event("system", `Watching ${this.s.repo_path} for changes${this.s.settings.auto_fix ? " (new commits trigger a run)" : ""}.`); this.watchTick(); }
    if (!on && this.watching) { this.watching = false; clearTimeout(this.watchTimer); this.event("system", "Stopped watching."); }
  }
  async watchTick() {
    clearTimeout(this.watchTimer);
    if (!this.watching) return;
    try {
      const sig = await this.signature();
      if (this.sig && sig.files !== this.sig.files) { this.event("watch", "Change detected: rescanning."); await this.rescan(); }
      if (this.sig && sig.head !== this.sig.head && this.s.settings.auto_fix) {
        const branch = (await git(this.s.repo_path, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true })).stdout.trim();
        if (branch.startsWith("watchdog/")) this.event("watch", `HEAD is on the watchdog's own branch ${branch}: not starting a run on it.`);
        else if (this.current) { sig.head = this.sig.head; } // a run is busy: keep the old HEAD so this commit triggers a run afterwards
        else {
          this.event("watch", `New commit ${sig.head.slice(0, 7)}: starting a run.`);
          this.start().catch((err) => this.event("error", err.message));
        }
      }
      this.sig = sig;
    } catch (err) { this.event("warn", `Watch: ${err.message}`); }
    if (this.watching) this.watchTimer = setTimeout(() => this.watchTick(), 4000);
  }
  async signature() {
    const root = this.s.repo_path;
    const head = (await git(root, ["rev-parse", "HEAD"], { allowFail: true })).stdout.trim();
    let acc = "", n = 0;
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (n > 5000) return;
        if (e.isDirectory()) { if (!e.name.startsWith(".") && !["node_modules", "__pycache__", "venv", ".venv"].includes(e.name)) walk(path.join(d, e.name)); }
        else if (e.name.endsWith(".py")) { const st = fs.statSync(path.join(d, e.name)); acc += `${e.name}:${st.mtimeMs}:${st.size};`; n++; }
      }
    };
    walk(root);
    return { head, files: acc };
  }

  // ---------------------------------------------------------------- the run
  /** Start a run in the background; resolves when it has started. */
  async start(opts = {}) {
    if (this.current) throw new UserError(409, "A run is already in progress.");
    if (!this.s.repo_path) throw new UserError(400, "Choose a repository first.");
    const p = this.run(opts);
    p.catch((err) => this.event("error", `Run failed: ${err.message}`));
    return p;
  }

  async run({ onlyKinds } = {}) {
    if (this.current) throw new UserError(409, "A run is already in progress.");
    // Claim the run slot synchronously, before any await, so two requests can't both start a run.
    this.stopRequested = false;
    this.current = { id: "starting", phase: "starting", issues: [], reverts: 0, branch: "", mode: this.mode(), started_at: new Date().toISOString() };
    let repo, id;
    try {
      repo = await openRepo(this.s.repo_path);
      id = stamp();
      // unique branch even for two runs within the same second
      for (let i = 2; (await git(repo.root, ["rev-parse", "--verify", "--quiet", `refs/heads/watchdog/${id}`], { allowFail: true })).code === 0; i++) id = `${stamp()}-${i}`;
    } catch (err) { this.current = null; throw err; }
    const mode = this.mode();
    const run = this.current = {
      id, repo: { root: repo.root, name: repo.name, branch: repo.branch, head: repo.head, dirty: repo.dirty }, branch: `watchdog/${id}`,
      mode, model: MODEL, effort: this.s.settings.effort, started_at: new Date().toISOString(), phase: "starting", issues: [], reverts: 0, reverted_edits: [],
      tests_before: null, tests_after: null, diff: "", commit: null, stopped: false, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, turns: 0 },
    };
    const wt = path.join(this.paths.worktrees, `${repo.name}-${id}`);
    const t0 = Date.now();
    let halt = null, created = false;
    this.event("run", `Run ${id} started on ${repo.name} (${mode === "ai" ? `Claude ${MODEL}, effort ${run.effort}` : "demo heuristics"}). Isolated branch ${run.branch}.`);
    try {
      run.phase = "worktree";
      await createWorktree(repo, wt, run.branch);
      created = true;
      run.phase = "baseline";
      const base = await runTests(wt, repo.config);
      if (base.timedOut) throw new UserError(400, `The test suite timed out after ${repo.config.test_timeout_seconds} s before any edit, so edits can't be verified. Raise "test_timeout_seconds" in .watchdog.json or fix the hanging test.`);
      if (base.ran === 0 && !base.ok) throw new UserError(400, `The test command didn't run any tests (exit ${base.code}). Check "test_command" in .watchdog.json.\n${base.output.slice(0, 600)}`);
      run.tests_before = { summary: summarize(base), ran: base.ran, failed: base.failed.map((f) => f.id), ms: base.ms };
      this.event("verify", `Baseline: ${summarize(base)}${base.failed.length ? ` (${base.failed.map((f) => f.id.split(".").pop()).join(", ")})` : ""} in ${base.ms} ms.`);

      run.phase = "scan";
      const { files, findings } = await scan(wt);
      let issues = groupIssues(findings, base.failed, repo.config);
      if (onlyKinds?.length) issues = issues.filter((i) => onlyKinds.includes(i.kind));
      if (issues.length > repo.config.max_issues) { this.event("warn", `${issues.length} issues found; working on the first ${repo.config.max_issues} (max_issues).`); issues = issues.slice(0, repo.config.max_issues); }
      run.issues = issues;
      this.event("scan", `Scanned ${files} Python files: ${findings.length} findings grouped into ${issues.length} issues.`);

      const shared = { base, reference: base };
      run.phase = "fixing";
      for (const issue of issues) {
        if (this.stopRequested) { run.stopped = true; issue.status = "open"; issue.reason = "Run stopped before this issue."; continue; }
        if (halt) { issue.status = "open"; issue.reason = halt; continue; }
        issue.status = "working"; run.active = issue.id;
        const refStart = shared.reference;
        const ctx = {
          wt, config: repo.config, issue, run: shared, snapshots: new Map(), edits: [], reverts: 0, finished: false, trace: [],
          log: (e) => {
            this.event(e.kind, `${issue.id} ${e.text}`, { issue: issue.id, tool: e.tool, error: e.error });
            if (e.kind === "revert") { run.reverts++; run.reverted_edits.push({ issue: issue.id, file: e.file, why: e.text.replace(/^edit to \S+ reverted: /, "") }); }
          },
        };
        this.event("issue", `${issue.id} ${issue.title}`, { issue: issue.id });
        const t1 = Date.now();
        try {
          const r = mode === "ai"
            ? await fixWithClaude(ctx, { apiKey: this.key(), effort: run.effort, rules: repo.rules, shouldStop: () => this.stopRequested })
            : await fixWithDemo(ctx);
          if (r.usage) for (const k of Object.keys(run.usage)) { run.usage[k] += r.usage[k] || 0; this.usage[k] += r.usage[k] || 0; }
          if (ctx.outcome?.status === "fixed") Object.assign(issue, { status: "fixed", summary: ctx.outcome.summary, remaining: ctx.remaining || [] });
          else {
            const n = rollback(ctx); shared.reference = refStart;
            Object.assign(issue, ctx.outcome?.status === "skipped" ? { status: "skipped", reason: ctx.outcome.reason, suggestion: ctx.outcome.suggestion } : { status: "unresolved", reason: r.reason || "Not finished." });
            if (n) this.event("revert", `${issue.id} rolled back ${n} file${n > 1 ? "s" : ""} (${issue.status}).`, { issue: issue.id });
          }
        } catch (err) {
          const n = rollback(ctx); shared.reference = refStart;
          Object.assign(issue, { status: "unresolved", reason: err.message });
          this.event("error", `${issue.id} failed: ${err.message}${n ? " (edits rolled back)" : ""}`, { issue: issue.id });
          if ([401, 402, 403].includes(err.status)) halt = `${err.message} The run stopped; fix it and run again.`;
        }
        Object.assign(issue, { edits: ctx.edits.length, attempts_reverted: ctx.reverts, ms: Date.now() - t1, trace: ctx.trace });
        this.event("done", `${issue.id} ${issue.status}${issue.status === "fixed" ? `: ${issue.summary}` : issue.reason ? `: ${issue.reason}` : ""}`, { issue: issue.id, status: issue.status });
      }
      run.active = null;

      // Final verification of the whole branch: never commit something worse than the baseline.
      run.phase = "verify";
      const after = await runTests(wt, repo.config);
      run.tests_after = { summary: summarize(after), ran: after.ran, failed: after.failed.map((f) => f.id), ms: after.ms };
      const reg = regression(base, after);
      if (reg.worse) {
        await git(wt, ["checkout", "--", "."]);
        for (const i of run.issues) if (i.status === "fixed") Object.assign(i, { status: "unresolved", reason: `Final verification failed (${reg.why}); everything was rolled back.` });
        this.event("revert", `Final verification failed (${reg.why}): all edits rolled back.`);
        const again = await runTests(wt, repo.config);
        run.tests_after = { summary: summarize(again), ran: again.ran, failed: again.failed.map((f) => f.id), ms: again.ms };
      }
      this.event("verify", `Final tests: ${run.tests_after.summary} (baseline ${run.tests_before.summary}).`);
      run.diff = await diff(wt);

      run.phase = "commit";
      const c = counts(run);
      if (c.fixed && run.diff.trim()) {
        const msg = `Repo Watchdog: ${c.fixed} verified fix${c.fixed > 1 ? "es" : ""}\n\n${run.issues.filter((i) => i.status === "fixed").map((i) => `- ${i.title}: ${i.summary}`).join("\n")}\n\nEach edit was verified by the test suite (${run.tests_after.summary}).`;
        run.commit = await commit(wt, msg);
        this.event("commit", `Committed ${run.commit} on ${run.branch}.`);
      } else this.event("commit", "No verified fixes: nothing committed, branch removed.");
    } catch (err) {
      run.error = err.message;
      this.event("error", `Run ${id} aborted: ${err.message}`);
    } finally {
      if (created) try { await removeWorktree(repo, wt, { deleteBranch: !run.commit, branch: run.branch }); } catch (err) { this.event("warn", `Cleanup: ${err.message}`); }
      run.ms = Date.now() - t0; run.phase = "done"; run.finished_at = new Date().toISOString();
      if (!run.tests_before) run.tests_before = { summary: "not run" };
      const dir = path.join(this.paths.runs, id);
      try { writeRunFiles(dir, run); } catch (err) { this.event("error", `Couldn't write the report: ${err.message}`); }
      atomicWriteJson(path.join(dir, "run.json"), run);
      const c = counts(run);
      this.s.runs.unshift({ id, repo: run.repo.name, branch: run.branch, commit: run.commit, mode, counts: c, reverts: run.reverts, ms: run.ms, error: run.error || null, started_at: run.started_at, dir: path.relative(this.appRoot, dir) });
      this.s.runs = this.s.runs.slice(0, 30); this.save();
      this.current = null;
      await this.notify(run);
      this.rescan().catch(() => {});
    }
    return run;
  }

  async notify(run) {
    const c = counts(run);
    const title = run.error ? `Repo Watchdog: run failed` : `Repo Watchdog: ${c.fixed} fixed, ${c.skipped} for you`;
    const body = run.error ? run.error.slice(0, 200) : `${run.repo.name}: ${run.commit ? `branch ${run.branch}` : "no changes"}${run.reverts ? `, ${run.reverts} edits auto-reverted` : ""}. Tests ${run.tests_after?.summary || "-"}.`;
    run.notified = {};
    if (this.s.settings.toast) run.notified.toast = await desktopToast(title, body);
    const hook = this.s.settings.webhook_url || process.env.WATCHDOG_WEBHOOK_URL;
    if (hook) run.notified.webhook = await postWebhook(hook, `*${title}*\n${terminalSummary(run)}`);
    this.event("alert", `${title}. ${body}`, { notified: run.notified });
  }

  stop() { if (this.current) { this.stopRequested = true; this.event("system", "Stop requested: finishing the current issue, then wrapping up (verified fixes are still committed)."); } }

  runDetail(id) {
    if (!/^\d{8}-\d{6}(-\d+)?$/.test(id)) return null;
    const dir = path.join(this.paths.runs, id);
    const run = readJson(path.join(dir, "run.json"), null);
    if (!run) return null;
    return { run, report: renderReport(run), pr: renderPR(run), summary: terminalSummary(run) };
  }
}
