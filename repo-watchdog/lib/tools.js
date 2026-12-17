// The agent's tools and every guardrail ("scoped autonomy"). The same code runs for Claude and the demo rules.
//
// Plan -> Edit -> Verify, enforced here:
//   - every accepted edit re-runs the test suite; an edit that makes any test fail (vs. the last green state)
//     is reverted on the spot and the failure output goes back to the agent so it can self-correct
//   - documentation fixes must not change behaviour: the Python AST minus docstrings/annotations/typing
//     imports must be identical before and after (checked by pyscan.py)
//   - tests, config and protected paths are read-only; only .py source inside the isolated worktree is editable
//   - an issue is a transaction: if it isn't marked fixed, every edit made for it is rolled back
//   - no shell: the only command the agent can run is the repo's own configured test command

import fs from "node:fs";
import { safePath, editable, runTests, regression, sameCode, syntaxOk, scan } from "./repo.js";
import { clip } from "./util.js";

const obj = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const nullable = (s) => ({ anyOf: [s, { type: "null" }] });
const ISSUE = { type: "string", description: "The id of the issue you are working on (e.g. I-03)." };
export const MAX_REVERTS = 3;
const MAX_CHANGED_LINES = 60;

export const TOOL_DEFS = [
  {
    name: "read_file",
    description: "Read a file of the repository (source, tests or config), with line numbers. Use it to understand the code and the tests that define the expected behaviour before you edit.",
    strict: true,
    input_schema: obj({
      path: { type: "string", description: "Path relative to the repo root, e.g. shopkit/pricing.py." },
      start_line: nullable({ type: "integer", description: "First line to show (1-based), or null for the start." }),
      end_line: nullable({ type: "integer", description: "Last line to show, or null for the end (max 400 lines per call)." }),
    }),
  },
  {
    name: "replace_in_file",
    description: "Edit a source file by replacing one exact snippet. old_text must appear exactly once (copy it from read_file, without the line numbers, with exact indentation). After the edit the test suite runs automatically: if any test breaks, the edit is reverted and you get the failing test output. Documentation issues may only add docstrings and type annotations (plus typing imports): any behaviour change is rejected.",
    strict: true,
    input_schema: obj({
      issue_id: ISSUE,
      path: { type: "string", description: "Path relative to the repo root." },
      old_text: { type: "string", description: "Exact text to replace (unique in the file). Include enough surrounding lines to be unique." },
      new_text: { type: "string", description: "The replacement text." },
    }),
  },
  {
    name: "run_tests",
    description: "Run the repository's test suite (the configured command; you cannot run anything else). Returns passed/failed counts and the output of failing tests.",
    strict: true,
    input_schema: obj({}),
  },
  {
    name: "mark_fixed",
    description: "Finish the issue as fixed after your edits are in place and the tests pass. The watchdog verifies it (docs: re-scan; TODO: the TODO comment is gone; failing test: it now passes) before accepting.",
    strict: true,
    input_schema: obj({ issue_id: ISSUE, summary: { type: "string", description: "One or two sentences for the developer: what you changed and why it is safe." } }),
  },
  {
    name: "skip_issue",
    description: "Leave the issue for a human: use it when the fix needs a product or design decision, conflicts with a test, needs credentials/external services, or is too large or risky for an automatic edit. All your edits for this issue are rolled back.",
    strict: true,
    input_schema: obj({
      issue_id: ISSUE,
      reason: { type: "string", description: "Why a human must decide (one or two sentences)." },
      suggestion: { type: "string", description: "Concrete next step for the developer (what to decide or do)." },
    }),
  },
];

const numbered = (text, from = 1) => text.split("\n").map((l, i) => `${String(from + i).padStart(4)}| ${l}`).join("\n");
const testLine = (t, ref) => {
  const pre = new Set(ref.failed.map((f) => f.id));
  const fails = t.failed.map((f) => `${f.id}${pre.has(f.id) ? " (already failing)" : ""}`);
  return `${t.ran} ran, ${t.ran - t.failed.length} passed, ${t.failed.length} failing${fails.length ? `: ${fails.join(", ")}` : ""}`;
};
function changedLines(a, b) {
  const A = a.split("\n"), B = b.split("\n");
  let s = 0; while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let e = 0; while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  return Math.max(A.length - s - e, B.length - s - e);
}

/**
 * ctx: { wt (worktree root), config, issue, run (shared: { reference: test result }), snapshots: Map(rel -> original),
 *        edits: [], reverts: 0, finished: false, confirmPartial: false, log(event) }
 */
export async function executeTool(ctx, name, input) {
  const { issue } = ctx;
  if (ctx.finished) return { error: "This issue is already finished. Stop here." };
  if (input && "issue_id" in input && input.issue_id !== issue.id) return { error: `You are working on ${issue.id} only, not "${input.issue_id}".` };

  switch (name) {
    case "read_file": {
      const p = safePath(ctx.wt, input.path);
      if (p.error) return { error: p.error };
      if (!fs.existsSync(p.full) || !fs.statSync(p.full).isFile()) return { error: `No such file: ${p.rel}` };
      if (fs.statSync(p.full).size > 400_000) return { error: `${p.rel} is too large to read.` };
      const lines = fs.readFileSync(p.full, "utf8").replace(/\r\n/g, "\n").split("\n");
      const from = Math.max(1, input.start_line || 1);
      if (from > lines.length) return { error: `${p.rel} has only ${lines.length} lines.` };
      const to = Math.max(from, Math.min(lines.length, input.end_line || lines.length, from + 399));
      return { result: `${p.rel} (lines ${from}-${to} of ${lines.length})\n${numbered(lines.slice(from - 1, to).join("\n"), from)}` };
    }

    case "run_tests": {
      const t = await runTests(ctx.wt, ctx.config);
      ctx.log({ kind: "verify", text: `tests: ${testLine(t, ctx.run.reference)}` });
      return { result: { summary: testLine(t, ctx.run.reference), failing_output: t.failed.map((f) => clip(f.output, 1500)).join("\n\n") || null } };
    }

    case "replace_in_file": {
      if (ctx.reverts >= MAX_REVERTS) return { error: `${MAX_REVERTS} edits for this issue already broke tests and were reverted. Stop editing: call skip_issue and explain.` };
      const p = safePath(ctx.wt, input.path);
      if (p.error) return { error: p.error };
      const why = editable(ctx.config, p.rel);
      if (why) return { error: `Not allowed: ${why}.` };
      if (issue.kind !== "failing_test" && p.rel !== issue.file) return { error: `This issue is about ${issue.file}; edit only that file.` };
      if (!fs.existsSync(p.full)) return { error: `No such file: ${p.rel}` };
      const raw = fs.readFileSync(p.full);
      const original = raw.toString("utf8");
      // Never rewrite a file we can't round-trip: a Latin-1/cp1252 file would come back with U+FFFD in it.
      if (!Buffer.from(original, "utf8").equals(raw)) return { error: `${p.rel} is not valid UTF-8, so it can't be edited safely. Skip this issue.` };
      // Match on LF text (the model sees LF lines) and write back with the file's own line endings.
      const eol = original.includes("\r\n") ? "\r\n" : "\n";
      const before = original.replace(/\r\n/g, "\n");
      const oldText = String(input.old_text ?? "").replace(/\r\n/g, "\n"), newText = String(input.new_text ?? "").replace(/\r\n/g, "\n");
      if (!oldText) return { error: "old_text is empty." };
      if (oldText === newText) return { error: "new_text is identical to old_text." };
      if (oldText.length > 8000 || newText.length > 12000) return { error: "Edit too large: replace a smaller snippet." };
      const count = before.split(oldText).length - 1;
      if (count === 0) return { error: "old_text was not found. Copy it exactly from read_file (without the line-number prefix, same indentation)." };
      if (count > 1) return { error: `old_text appears ${count} times; include more surrounding lines so it is unique.` };
      const after = before.replace(oldText, () => newText);
      const syn = await syntaxOk(after);
      if (!syn.ok) return { error: `That edit would not compile: ${syn.error}. Nothing was changed.` };
      if (issue.kind === "docs") {
        const same = await sameCode(before, after);
        if (!same.same) return { error: `Rejected: ${same.why || same.syntax_error || same.error || "this changes code behaviour"}. Documentation issues may only add docstrings, plain type annotations on functions and typing imports - nothing else (no renames, defaults, logic, class-attribute annotations or formatting of code). Nothing was changed.` };
      } else if (changedLines(before, after) > MAX_CHANGED_LINES) {
        return { error: `Rejected: the edit changes more than ${MAX_CHANGED_LINES} lines. That is too big for an unattended fix - make it smaller or skip_issue.` };
      }
      if (!ctx.snapshots.has(p.rel)) ctx.snapshots.set(p.rel, original);
      fs.writeFileSync(p.full, eol === "\n" ? after : after.replace(/\n/g, eol));
      // Verify: run the suite, compare with the last known state; auto-revert on any regression.
      const t = await runTests(ctx.wt, ctx.config);
      const reg = regression(ctx.run.reference, t);
      if (reg.worse) {
        fs.writeFileSync(p.full, original);
        ctx.reverts++;
        ctx.log({ kind: "revert", text: `edit to ${p.rel} reverted: ${reg.why}`, file: p.rel });
        const out = (reg.newly.length ? reg.newly : t.failed).map((f) => clip(f.output, 1500)).join("\n\n") || clip(t.output, 2000);
        return { error: `Edit reverted automatically: ${reg.why}.\n\n${out}\n\nThe file is back to how it was before this edit. ${ctx.reverts >= MAX_REVERTS ? "No more attempts: call skip_issue." : "Fix your approach, or call skip_issue if the tests show the change is not wanted."}` };
      }
      ctx.edits.push({ file: p.rel, lines: changedLines(before, after) });
      ctx.run.reference = t; // the new known-good state (may have fewer failures than before)
      return { result: { status: "applied_and_verified", tests: testLine(t, ctx.run.base) } };
    }

    case "mark_fixed": {
      if (!ctx.edits.length) return { error: "You haven't made an accepted edit for this issue yet. Edit first, or skip_issue." };
      const summary = String(input.summary || "").trim();
      if (summary.length < 10) return { error: "Write a short summary of the change." };
      if (issue.kind === "todo") {
        // Compare with the file before this issue's first edit, so a second TODO with the same text doesn't block it.
        const text = fs.readFileSync(safePath(ctx.wt, issue.file).full, "utf8");
        const start = ctx.snapshots.get(issue.file) ?? text;
        const marker = issue.items[0].detail.replace(/^\w+:\s*/, "").slice(0, 40);
        const n = (s) => (marker ? s.split(marker).length - 1 : 0);
        if (marker && n(text) >= n(start)) return { error: "The TODO comment is still in the file. Remove it (the work is done) before marking the issue fixed." };
      }
      if (issue.kind === "failing_test") {
        const t = await runTests(ctx.wt, ctx.config);
        if (t.failed.some((f) => f.id === issue.test.id)) return { error: `${issue.test.id} still fails:\n${clip(t.failed.find((f) => f.id === issue.test.id).output, 1500)}` };
      }
      if (issue.kind === "docs") {
        const { findings } = await scan(ctx.wt);
        const left = findings.filter((f) => f.file === issue.file && (f.kind === "missing_docstring" || f.kind === "missing_type_hints"));
        if (left.length && !ctx.confirmPartial) {
          ctx.confirmPartial = true;
          return { error: `Still missing in ${issue.file}: ${left.map((f) => `${f.symbol} (${f.detail})`).join("; ")}. Fix them, or call mark_fixed again to accept a partial fix.` };
        }
        ctx.remaining = left.map((f) => `${f.symbol}: ${f.detail}`);
      }
      ctx.finished = true;
      ctx.outcome = { status: "fixed", summary: summary.slice(0, 600) };
      return { result: { status: "fixed" } };
    }

    case "skip_issue": {
      const reason = String(input.reason || "").trim();
      if (reason.length < 10) return { error: "Explain why a human must decide." };
      ctx.finished = true;
      ctx.outcome = { status: "skipped", reason: reason.slice(0, 600), suggestion: String(input.suggestion || "").trim().slice(0, 600) };
      return { result: { status: "skipped", note: "Your edits for this issue will be rolled back." } };
    }

    default: return { error: `Unknown tool "${name}".` };
  }
}

/** Roll back every file this issue touched (used for skipped / unresolved issues). */
export function rollback(ctx) {
  for (const [rel, content] of ctx.snapshots) fs.writeFileSync(safePath(ctx.wt, rel).full, content);
  return ctx.snapshots.size;
}
