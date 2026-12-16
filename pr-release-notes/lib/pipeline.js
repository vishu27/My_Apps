// One pipeline for the web server and the CLI:
// input (pasted diff / commit list / local repo) -> parse -> redact secrets -> risk flags -> Claude or demo.

import { parseDiff, redactSecrets } from "./diff.js";
import { readRepo } from "./git.js";
import { findRisks } from "./risk.js";
import { generateWithClaude, generateHeuristic, AUDIENCES, UserError } from "./generate.js";

export const MAX_DIFF_CHARS = 5_000_000;

export async function prepare({ diff, filename, repo, mode, count, base } = {}) {
  let source, text, gitCommits = null;
  if (repo) {
    const r = await readRepo(repo, { mode, count, base });
    source = { kind: "repo", name: r.name, branch: r.branch, range: r.range, path: r.repo };
    text = r.diff; gitCommits = r.commits;
  } else {
    text = String(diff || "").replace(/^﻿/, "");
    if (!text.trim()) throw new UserError(400, "Paste a git diff (or a commit list), upload a .diff/.patch file, or enter a repo path.");
    source = { kind: "paste", filename: /^[\w .()-]{1,120}$/.test(String(filename || "")) ? filename : null };
  }
  if (text.length > MAX_DIFF_CHARS) throw new UserError(413, `That diff is ${(text.length / 1e6).toFixed(1)} MB; the limit is 5 MB. Pick fewer commits.`);

  const parsed = parseDiff(text);
  const commits = gitCommits ?? parsed.commits;
  if (!parsed.files.length && !commits.length) {
    throw new UserError(400, "That doesn't look like git diff output or a commit list. Try: git diff main...your-branch");
  }
  const secrets = redactSecrets(parsed.files, commits); // before anything is shown or sent anywhere
  const risks = findRisks(parsed.files, secrets);
  return { source, files: parsed.files, commits, risks, secrets, totals: parsed.totals };
}

// What the UI shows before generating (no AI, no cost).
export function overview(p) {
  return {
    source: p.source, totals: p.totals,
    files: p.files.map(({ path, oldPath, status, additions, deletions, binary, noise }) => ({ path, oldPath, status, additions, deletions, binary, noise })),
    commits: p.commits.map(({ sha, subject, author, date }) => ({ sha, subject, author, date })),
    risks: p.risks,
    secrets: p.secrets.filter((s) => s.added || s.file.startsWith("commit ")).map(({ file, kind }) => ({ file, kind })),
  };
}

export async function generate(p, { apiKey, audience = "end_users" } = {}) {
  if (!AUDIENCES[audience]) audience = "end_users";
  const input = { source: p.source, files: p.files, commits: p.commits, risks: p.risks, secretsRedacted: p.secrets.length };
  const started = Date.now();
  const out = apiKey ? await generateWithClaude(input, { apiKey, audience }) : generateHeuristic(input, { audience });
  return { ...out, audience, elapsed_ms: Date.now() - started };
}
