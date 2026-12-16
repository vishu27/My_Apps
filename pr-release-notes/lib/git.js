// Reads commits and the diff from a local git repository, read-only.
//
// Git can run programs configured BY THE REPOSITORY (external diff tools, textconv filters,
// fsmonitor hooks). A repo you just cloned shouldn't be able to run code because you summarised
// it, so every command turns those off, never uses a shell, and has a timeout.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "diff.external=", "-c", "color.ui=false", "--no-pager"];
const REF = /^(?!-)[A-Za-z0-9._\/-]{1,200}$/; // branch/tag names; never an option like --output

export class GitError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function git(repo, args, { maxBuffer = 30 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", [...SAFE, "-C", repo, ...args], {
      maxBuffer, timeout: 20_000, windowsHide: true,
      env: { ...process.env, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === "ENOENT") return reject(new GitError("Git isn't installed (or isn't on PATH).", 500));
      if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(new GitError("That diff is too large (over 30 MB). Pick fewer commits.", 413));
      const msg = String(stderr || err.message);
      if (/dubious ownership/i.test(msg)) {
        return reject(new GitError(`Git refuses to read this folder because it belongs to another Windows user. If you trust it, run: git config --global --add safe.directory "${repo.replace(/\\/g, "/")}"`));
      }
      if (/not a git repository/i.test(msg)) return reject(new GitError("That folder isn't a git repository."));
      if (/unknown revision|bad revision|ambiguous argument/i.test(msg)) return reject(new GitError("Git doesn't know that branch or commit. Check the name (e.g. main) and that it exists locally."));
      reject(new GitError(`git failed: ${msg.trim().split("\n")[0].slice(0, 300)}`));
    });
  });
}

export async function resolveRepo(input) {
  const raw = String(input || "").trim().replace(/^["']|["']$/g, "");
  if (!raw) throw new GitError("Enter the path of a local repository folder.");
  if (!path.isAbsolute(raw)) throw new GitError("Use the full folder path, e.g. C:\\Users\\you\\Documents\\GitHub\\my-repo");
  const dir = path.resolve(raw);
  const stat = await fs.stat(dir).catch(() => null);
  if (!stat?.isDirectory()) throw new GitError("That folder doesn't exist.");
  const top = (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  return path.resolve(top);
}

/**
 * mode: "commits"      last `count` commits on the current branch (1-50)
 *       "branch"       everything on the current branch since it left `base` (base...HEAD)
 *       "uncommitted"  working-tree changes against HEAD
 */
// `git diff HEAD` leaves out files git doesn't track yet, but new files are part of "my changes".
// Read them directly (inside the repo only, no symlinks, size-capped) and write them as "new file" diffs.
const MAX_UNTRACKED = 100, MAX_UNTRACKED_BYTES = 256 * 1024;
async function untrackedAsDiff(repo) {
  const list = (await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  const parts = [];
  for (const rel of list.slice(0, MAX_UNTRACKED)) {
    const abs = path.resolve(repo, rel);
    if (!abs.startsWith(repo + path.sep) || /[\r\n]/.test(rel)) continue;
    const st = await fs.lstat(abs).catch(() => null);
    if (!st?.isFile()) continue;
    const head = `diff --git a/${rel} b/${rel}\nnew file mode 100644\n`;
    if (st.size > MAX_UNTRACKED_BYTES) { parts.push(`${head}Binary files /dev/null and b/${rel} differ\n`); continue; } // too big to show: listed only
    const buf = await fs.readFile(abs).catch(() => null);
    if (!buf) continue;
    if (buf.subarray(0, 8000).includes(0)) { parts.push(`${head}Binary files /dev/null and b/${rel} differ\n`); continue; }
    const text = buf.toString("utf8");
    if (!text) { parts.push(head); continue; }
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const noEol = lines[lines.length - 1] !== "";
    if (!noEol) lines.pop();
    parts.push(`${head}--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => "+" + l).join("\n")}\n${noEol ? "\\ No newline at end of file\n" : ""}`);
  }
  return { text: parts.join(""), count: parts.length };
}

export async function readRepo(input, { mode = "commits", count = 3, base = "main" } = {}) {
  const repo = await resolveRepo(input);
  const branch = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD\n")).trim();
  const total = Number((await git(repo, ["rev-list", "--count", "HEAD"]).catch(() => "0")).trim());
  // Fixed a/ b/ prefixes whatever the user's diff.noprefix / diff.mnemonicPrefix settings are.
  const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--src-prefix=a/", "--dst-prefix=b/"];
  const LOG = ["log", "--no-color", "--no-show-signature", "--date=short", "--format=%h%x1f%an%x1f%ad%x1f%s%x1f%b%x1e"];
  let range, diffArgs, logArgs;

  if (mode === "uncommitted") {
    if (!total) throw new GitError("This repository has no commits yet.");
    range = "uncommitted changes";
    diffArgs = [...DIFF, "HEAD"];
    logArgs = null;
  } else if (mode === "branch") {
    if (!REF.test(String(base))) throw new GitError("That base branch name isn't valid.");
    range = `${base}...${branch}`;
    diffArgs = [...DIFF, `${base}...HEAD`];
    logArgs = [...LOG, `${base}..HEAD`, "-n", "200"];
  } else {
    const n = Math.trunc(Number(count));
    if (!(n >= 1 && n <= 50)) throw new GitError("Choose between 1 and 50 commits.");
    if (!total) throw new GitError("This repository has no commits yet.");
    const from = n >= total ? EMPTY_TREE : `HEAD~${n}`; // the whole history if n covers it
    range = n >= total ? `all ${total} commits` : `last ${n} commit${n > 1 ? "s" : ""}`;
    diffArgs = [...DIFF, from, "HEAD"];
    // Same range as the diff (with merges, HEAD~n..HEAD includes the merged commits too).
    logArgs = n >= total ? [...LOG, "-n", "200"] : [...LOG, `HEAD~${n}..HEAD`, "-n", "200"];
  }

  let diff, log;
  try {
    [diff, log] = await Promise.all([git(repo, diffArgs), logArgs ? git(repo, logArgs) : ""]);
  } catch (err) {
    if (mode === "branch" && /doesn't know that branch/.test(err.message)) {
      const refs = (await git(repo, ["for-each-ref", "--count=12", "--format=%(refname:short)", "refs/heads", "refs/remotes"]).catch(() => "")).split("\n").filter((r) => r && !r.endsWith("/HEAD"));
      throw new GitError(`There's no branch called "${base}" in this repository.${refs.length ? ` Branches: ${refs.join(", ")}` : ""}`);
    }
    throw err;
  }
  if (mode === "uncommitted") {
    const extra = await untrackedAsDiff(repo);
    if (extra.count) { diff += (diff && !diff.endsWith("\n") ? "\n" : "") + extra.text; range = `uncommitted changes (incl. ${extra.count} new untracked file${extra.count > 1 ? "s" : ""})`; }
  }
  const commits = log.split("\x1e").map((r) => r.trim()).filter(Boolean).map((r) => {
    const [sha, author, date, subject, body] = r.split("\x1f");
    return { sha, author, date, subject, body: (body || "").trim() };
  });
  if (!diff.trim()) {
    throw new GitError(mode === "uncommitted" ? "There are no uncommitted changes." : mode === "branch" ? `No changes between ${base} and ${branch}.` : "Those commits have no file changes.");
  }
  return { repo, name: path.basename(repo), branch, range, diff, commits };
}
