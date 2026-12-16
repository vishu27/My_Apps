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

const unquote = (p) => {
  p = p.trim();
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return p.replace(/^[ab]\//, "");
};

export function parseDiff(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const byPath = new Map();
  const commits = [];
  let file = null, commit = null, inMessage = false;

  const start = (path, oldPath = path) => {
    // `git log -p` shows the same file once per commit: merge them into one entry.
    file = byPath.get(path) || { path, oldPath, status: "modified", additions: 0, deletions: 0, binary: false, hunks: [] };
    byPath.set(path, file);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    // ---- commit headers (git log -p / git show / format-patch)
    if ((m = line.match(/^commit ([0-9a-f]{7,40})\b/))) { commit = { sha: m[1].slice(0, 7), subject: "", body: [] }; commits.push(commit); inMessage = false; file = null; continue; }
    if ((m = line.match(/^From ([0-9a-f]{40}) /))) { commit = { sha: m[1].slice(0, 7), subject: "", body: [] }; commits.push(commit); file = null; continue; }
    // `git log --oneline` (a plain commit list): "a1b2c3d Fix login redirect"
    if (!file && !inMessage && (m = line.match(/^([0-9a-f]{7,40}) (?!\|)(.+)$/))) { commits.push({ sha: m[1].slice(0, 7), subject: m[2].replace(/^\([^)]*\)\s*/, ""), body: [] }); commit = null; continue; }
    if (commit && !file && line === "---") { inMessage = false; continue; } // format-patch: end of message, stat follows
    if (commit && !file) {
      if ((m = line.match(/^Subject: (?:\[PATCH[^\]]*\]\s*)?(.*)/))) { commit.subject = m[1]; inMessage = true; continue; }
      if (/^(Author|Date|Merge|From):/.test(line)) continue;
      if (line === "" && !commit.subject) { inMessage = true; continue; }
      if (inMessage && /^ {4}/.test(line)) { const t = line.slice(4); if (!commit.subject) commit.subject = t; else commit.body.push(t); continue; }
      if (inMessage && commit.subject && !/^(diff --git|---|\+\+\+|index )/.test(line) && line !== "---") { if (line.trim()) commit.body.push(line.trim()); continue; }
    }
    // ---- file headers
    if ((m = line.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/))) { start(unquote(m[2]), unquote(m[1])); continue; }
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const oldP = line.slice(4).split("\t")[0], newP = lines[i + 1].slice(4).split("\t")[0];
      if (!file || (file.hunks.length && !file.headerOnly)) {
        // Plain unified diff without a `diff --git` line.
        start(newP === "/dev/null" ? unquote(oldP) : unquote(newP), unquote(oldP));
      }
      if (oldP === "/dev/null") file.status = "added";
      if (newP === "/dev/null") file.status = "deleted";
      i++; continue;
    }
    if (!file) continue;
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if ((m = line.match(/^rename from (.+)/))) { file.oldPath = unquote(m[1]); file.status = "renamed"; }
    else if (line.startsWith("rename to ")) file.status = "renamed";
    else if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") file.binary = true;
    else if (line.startsWith("@@")) file.hunks.push(line);
    else if (file.hunks.length && /^[+\- \\]/.test(line)) {
      file.hunks.push(line);
      if (line[0] === "+") file.additions++;
      else if (line[0] === "-") file.deletions++;
    }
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

export function redactSecrets(files) {
  const findings = [];
  for (const f of files) {
    f.hunks = f.hunks.map((line, idx) => {
      if (line.startsWith("@@") || line[0] === " ") {
        // context lines can hold secrets too, but they aren't new: mask quietly
      }
      let out = line;
      for (const [kind, re] of SECRET_PATTERNS) {
        out = out.replace(re, () => { findings.push({ file: f.path, kind, added: line[0] === "+", line: idx }); return "[REDACTED]"; });
      }
      out = out.replace(ASSIGNMENT, (all, key, sep, value) => {
        if (PLACEHOLDER.test(value) || value === "[REDACTED]") return all;
        findings.push({ file: f.path, kind: `Value of ${key}`, added: line[0] === "+", line: idx });
        return `${key}${sep}[REDACTED]`;
      });
      return out;
    });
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
