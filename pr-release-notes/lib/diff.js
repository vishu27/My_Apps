// Parsing and preparing git diffs (no dependencies).
//   parseDiff(text)        -> { files, commits, totals }   accepts `git diff`, `git show`, `git log -p`
//                                                          and `git format-patch` output
//   redactSecrets(files)   -> masks likely secrets IN PLACE before anything is sent to the API
//   compactForPrompt(...)  -> a size-limited text version of the diff for the prompt

const NOISE = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum|packages\.lock\.json)$/i,
  /\.(min\.(js|css)|map|snap|svg|ico|png|jpe?g|gif|webp|pdf|woff2?|ttf|eot|zip|gz|jar|dll|exe|so|dylib)$/i,
  /(^|\/)(dist|build|out|vendor|node_modules|\.next|coverage|__pycache__)\//i,
];
export const isNoise = (p) => NOISE.some((re) => re.test(p));

// git quotes unusual paths ("a/caf\303\251.txt"): undo the C-style escapes, octal bytes as UTF-8.
function cUnescape(s) {
  if (!/\\/.test(s)) return s;
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && /^[0-7]{3}$/.test(s.slice(i + 1, i + 4))) { bytes.push(parseInt(s.slice(i + 1, i + 4), 8)); i += 3; }
    else if (s[i] === "\\" && i + 1 < s.length) { const c = s[++i]; bytes.push(...Buffer.from({ n: "\n", t: "\t", r: "\r" }[c] ?? c)); }
    else bytes.push(...Buffer.from(s[i]));
  }
  return Buffer.from(bytes).toString("utf8");
}
const unquote = (p) => {
  p = p.trim();
  return p.startsWith('"') && p.endsWith('"') ? cUnescape(p.slice(1, -1)) : p;
};
// Side prefixes: a/ b/ by default, c/ i/ w/ o/ with diff.mnemonicPrefix, 1/ 2/ for --no-index.
// Strip them only as a pair of DIFFERENT prefixes, so a real folder like "c/" survives in a plain diff.
function stripPair(oldP, newP) {
  const P = /^([abciwo12])\//;
  const a = oldP.match(P)?.[1], b = newP.match(P)?.[1];
  if (oldP === "/dev/null" && b) return [oldP, newP.slice(2)];
  if (newP === "/dev/null" && a) return [oldP.slice(2), newP];
  if (a && b && a !== b) return [oldP.slice(2), newP.slice(2)];
  return [oldP, newP];
}
// "diff --git a/x b/x": both sides, quoted or not; with diff.noPrefix the two halves are equal paths.
function gitHeaderPaths(rest) {
  let m = rest.match(/^("(?:[^"\\]|\\.)+"|[abciwo12]\/.+?) ("(?:[^"\\]|\\.)+"|[abciwo12]\/.+)$/);
  if (m) return stripPair(unquote(m[1]), unquote(m[2]));
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " " && rest.slice(0, half) === rest.slice(half + 1)) return [rest.slice(0, half), rest.slice(0, half)];
  m = rest.match(/^(\S+) (\S+)$/);
  return m ? [m[1], m[2]] : null;
}

export function parseDiff(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const byPath = new Map();
  const commits = [];
  let file = null, commit = null, inMessage = false;
  // Lines still expected in the current hunk (from "@@ -a,b +c,d @@"). While > 0 every line is
  // content, so a removed "--- note" or the format-patch signature "-- " can't be misread.
  let oldLeft = 0, newLeft = 0, lenient = false, gitHeader = false;

  const start = (path, oldPath = path) => {
    // `git log -p` shows the same file once per commit: merge them into one entry.
    file = byPath.get(path) || { path, oldPath, status: "modified", additions: 0, deletions: 0, binary: false, hunks: [] };
    byPath.set(path, file);
    oldLeft = newLeft = 0; lenient = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    // ---- inside a hunk
    if (file && (oldLeft > 0 || newLeft > 0 || lenient)) {
      const c = line[0];
      const header = lenient && (/^(diff --git |commit [0-9a-f]{7,40}\b|From [0-9a-f]{40} |@@ )/.test(line) || (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")));
      if (!header) {
        if (c === "+") { file.additions++; newLeft--; file.hunks.push(line); continue; }
        if (c === "-") { file.deletions++; oldLeft--; file.hunks.push(line); continue; }
        if (c === " " || (line === "" && !lenient)) { oldLeft--; newLeft--; file.hunks.push(line === "" ? " " : line); continue; } // pasted diffs often lose the space on empty context lines
        if (c === "\\") { file.hunks.push(line); continue; } // "\ No newline at end of file"
        oldLeft = newLeft = 0; lenient = false; // the counts were wrong (hand-edited diff): stop the hunk here
      } else { oldLeft = newLeft = 0; lenient = false; }
    }
    if (file && line.startsWith("\\")) { file.hunks.push(line); continue; }
    // ---- commit headers (git log -p / git show / format-patch)
    if ((m = line.match(/^commit ([0-9a-f]{7,40})\b/))) { commit = { sha: m[1].slice(0, 7), subject: "", body: [] }; commits.push(commit); inMessage = false; file = null; continue; }
    if ((m = line.match(/^From ([0-9a-f]{40}) /))) { commit = { sha: m[1].slice(0, 7), subject: "", body: [] }; commits.push(commit); file = null; continue; }
    // `git log --oneline` (a plain commit list): "a1b2c3d Fix login redirect", also with --graph ("* | a1b2c3d ...")
    if (!file && !inMessage && (m = line.match(/^[*|\\/ ]*([0-9a-f]{7,40}) (?!\|)(.+)$/))) { commits.push({ sha: m[1].slice(0, 7), subject: m[2].replace(/^\([^)]*\)\s*/, ""), body: [] }); commit = null; continue; }
    if (commit && !file && line === "---") { inMessage = false; continue; } // format-patch: end of message, stat follows
    if (commit && !file) {
      if ((m = line.match(/^Subject: (?:\[PATCH[^\]]*\]\s*)?(.*)/))) { commit.subject = m[1]; inMessage = true; continue; }
      if (/^(Author|Date|Merge|From):/.test(line)) continue;
      if (line === "" && !commit.subject) { inMessage = true; continue; }
      if (inMessage && /^ {4}/.test(line)) { const t = line.slice(4); if (!commit.subject) commit.subject = t; else commit.body.push(t); continue; }
      if (inMessage && commit.subject && !/^(diff --git|---|\+\+\+|index )/.test(line) && line !== "---") { if (line.trim()) commit.body.push(line.trim()); continue; }
    }
    // ---- file headers
    if (line.startsWith("diff --git ")) {
      const paths = gitHeaderPaths(line.slice(11));
      if (paths) { start(paths[1], paths[0]); gitHeader = true; continue; }
    }
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const [oldP, newP] = stripPair(unquote(line.slice(4).split("\t")[0]), unquote(lines[i + 1].slice(4).split("\t")[0]));
      // Plain unified diff (no `diff --git` line): the ---/+++ pair starts the file.
      if (!file || !gitHeader) start(newP === "/dev/null" ? oldP : newP, oldP);
      if (oldP === "/dev/null") file.status = "added";
      if (newP === "/dev/null") file.status = "deleted";
      gitHeader = false;
      i++; continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if ((m = line.match(/^rename from (.+)/))) { file.oldPath = unquote(m[1]); file.status = "renamed"; }
    else if (line.startsWith("rename to ")) file.status = "renamed";
    else if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") file.binary = true;
    else if ((m = line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/))) {
      file.hunks.push(line); gitHeader = false;
      oldLeft = m[1] === undefined ? 1 : Number(m[1]);
      newLeft = m[2] === undefined ? 1 : Number(m[2]);
    } else if (line.startsWith("@@")) { file.hunks.push(line); gitHeader = false; lenient = true; } // "@@ @@" without line counts (hand-written)
  }
  const files = [...byPath.values()].map((f) => ({ ...f, noise: isNoise(f.path) }));
  for (const c of commits) c.body = c.body.join("\n").trim();
  const totals = files.reduce((t, f) => ({ files: t.files + 1, additions: t.additions + f.additions, deletions: t.deletions + f.deletions }), { files: 0, additions: 0, deletions: 0 });
  return { files, commits: commits.filter((c) => c.subject), totals };
}

// ---- secrets: masked before anything leaves the machine
const SECRET_PATTERNS = [
  ["Private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["Anthropic/OpenAI-style API key", /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g],
  ["AWS access key", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["Stripe live key", /\b(sk|rk)_live_[A-Za-z0-9]{16,}/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];
// key = value pairs whose value looks real (not a placeholder like "change-me" or "replace_me")
const ASSIGNMENT = /\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*)(\s*[:=]\s*["']?)([^\s"',;]{8,})/gi;
const PLACEHOLDER = /^(change[-_]?me|replace[-_]?me|your[-_]|example|xxx+|\*+|<.*>|\$\{.*\}|process\.env|os\.environ|null|none|undefined|true|false|whsec_replace_me|sk_test_|pk_test_|dummy|placeholder|todo|redacted)/i;

// Files where `KEY=value` holds literal values. In source code an unquoted value is a variable or an
// expression (`token = req.headers.authorization`), so there only quoted literals count.
const CONFIG_FILE = /(^|\/)\.env([.\w-]*)$|\.(env|ini|cfg|conf|properties|ya?ml|toml|tfvars|npmrc|pypirc|netrc)$|(^|\/)(\.npmrc|\.pypirc|\.netrc|credentials)$/i;

function maskLine(line, isConfig, report) {
  let out = line;
  for (const [kind, re] of SECRET_PATTERNS) out = out.replace(re, () => { report(kind); return "[REDACTED]"; });
  return out.replace(ASSIGNMENT, (all, key, sep, value) => {
    if (PLACEHOLDER.test(value) || value === "[REDACTED]") return all;
    if (!isConfig && !/["']$/.test(sep)) return all; // code: only "literal" values
    report(`Value of ${key}`);
    return `${key}${sep}[REDACTED]`;
  });
}

export function redactSecrets(files, commits = []) {
  const findings = [];
  for (const f of files) {
    const isConfig = CONFIG_FILE.test(f.path);
    // Context and removed lines are masked too (they still go to the AI), but only added ones count as "added".
    f.hunks = f.hunks.map((line, idx) => line.startsWith("@@") ? line
      : maskLine(line, isConfig, (kind) => findings.push({ file: f.path, kind, added: line[0] === "+", line: idx })));
  }
  for (const c of commits) {
    const report = (kind) => findings.push({ file: `commit ${c.sha}`, kind, added: false });
    c.subject = maskLine(c.subject, false, report);
    if (c.body) c.body = String(c.body).split("\n").map((l) => maskLine(l, false, report)).join("\n");
  }
  return findings;
}

const STATUS = { added: "new file", deleted: "deleted", renamed: "renamed", modified: "modified" };

export function fileLabel(f) {
  const status = f.status === "renamed" ? `renamed from ${f.oldPath}` : STATUS[f.status];
  return `${f.path} (${status}${f.binary ? ", binary" : ""}, +${f.additions} -${f.deletions})`;
}

// Size-limited diff text for the prompt: noise and binary files are listed but not shown,
// very large files are cut, and once the budget is used up the rest are listed by name only.
export function compactForPrompt(files, { budget = 120_000, perFile = 12_000 } = {}) {
  let used = 0;
  const parts = [], omitted = [];
  for (const f of files) {
    const head = `### ${fileLabel(f)}`;
    if (f.binary || f.noise) { parts.push(`${head}\n(${f.binary ? "binary file" : "generated/lock file"}: content omitted)`); continue; }
    let body = f.hunks.join("\n");
    if (body.length > perFile) body = body.slice(0, perFile) + `\n… (${body.length - perFile} more characters of this file omitted)`;
    if (used + body.length > budget) { omitted.push(f.path); parts.push(`${head}\n(content omitted: diff too large)`); continue; }
    used += body.length;
    parts.push(`${head}\n${body}`);
  }
  return { text: parts.join("\n\n"), omitted, chars: used };
}
