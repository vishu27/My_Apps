// Risk Highlighter: rule-based flags for changes that deserve extra reviewer attention.
// Runs without AI (works in demo mode and the CLI); Claude then explains and extends them.

const R = (level, category, reason) => ({ level, category, reason });

// Real SQL shape (two keywords in the right order), so UI text like `Select ${n} items` or
// "where are you" doesn't count.
const SQLISH = /\bSELECT\b[\s\S]*\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+[\w."]+\s+SET\b|\bDELETE\s+FROM\b|\bWHERE\s+[\w."]+\s*(=|<|>|!=|\bIN\b|\bLIKE\b)/i;
function sqlBuiltFromStrings(line) {
  // template literal with ${...} (sql`...` tagged templates parameterise, so they're fine)
  for (const m of line.matchAll(/([\w$.]*)`([^`]*)(`|$)/g)) {
    if (!/(^|\.)sql$/i.test(m[1]) && m[2].includes("${") && SQLISH.test(m[2])) return true;
  }
  // "..." + value, value + "...", "..." % value, "...".format(...), f"...{value}..."
  for (const m of line.matchAll(/(\bf)?(["'])((?:\\.|(?!\2).)*)\2/g)) {
    if (!SQLISH.test(m[3])) continue;
    const before = line.slice(0, m.index), after = line.slice(m.index + m[0].length);
    if (/^\s*(\+\s*[\w$(]|%\s*[\w(]|\.format\()/.test(after) || /[\w$)\]]\s*\+\s*$/.test(before)) return true;
    if (m[1] && /\{[^}]+\}/.test(m[3])) return true;
  }
  return false;
}

// Rules on the file path.
const PATH_RULES = [
  [/(^|\/)\.env(\.[\w-]+)?$|(^|\/)[\w-]*\.env$/i, R("high", "Secrets & environment", "Environment file changed: check no real secrets are committed and every environment gets the new variables.")],
  [/\.(pem|key|p12|pfx|jks|keystore)$|(^|\/)(id_rsa|id_ed25519)|credentials|secrets?\.(json|ya?ml|toml)$/i, R("high", "Secrets & environment", "Key or credentials file in the diff.")],
  // "auth" but not "author(s)/AuthorCard" (authorization is fine); "token" but not "tokenizer".
  [/(^|\/)(auth(?!or(?!i[sz]ation))|login|sessions?|oauth|sso|jwt|permissions?|rbac|acl|security)[\w.-]*(\/|$)|(auth(?!or(?!i[sz]ation))|login|session|token(?!i[sz])|password|permission)[\w-]*\.\w+$/i, R("high", "Authentication & access", "Authentication / session / permission code changed.")],
  [/(^|\/)(migrations?|db\/migrate|alembic|flyway|liquibase)\/|\.sql$|schema\.prisma$|(^|\/)schema\.rb$/i, R("medium", "Database", "Database schema or migration: check it's reversible and safe on existing data.")],
  [/(^|\/)config\/(database|db)\.|database\.(ya?ml|json|js|ts)$|knexfile|ormconfig|sequelize|typeorm\.config/i, R("medium", "Database", "Database connection settings changed.")],
  [/(^|\/)\.github\/workflows\/|\.gitlab-ci\.yml$|azure-pipelines|Jenkinsfile|\.circleci\//i, R("medium", "CI / deployment", "CI/CD pipeline changed: it can affect releases and has access to deploy secrets.")],
  [/Dockerfile|docker-compose|\.tf$|\.tfvars$|(^|\/)(k8s|kubernetes|helm|charts|deploy|infra)\/|nginx\.conf|Procfile|serverless\.ya?ml/i, R("medium", "Infrastructure", "Infrastructure / deployment configuration changed.")],
  [/(^|\/)(package\.json|requirements[\w-]*\.txt|pyproject\.toml|Pipfile|go\.mod|pom\.xml|build\.gradle(\.kts)?|Gemfile|Cargo\.toml|composer\.json|[\w.-]+\.csproj)$/i, R("medium", "Dependencies", "Dependencies changed: new packages bring new code into the build.")],
  [/(payment|billing|invoice|checkout|stripe|paypal|pricing|refund|subscription)/i, R("medium", "Payments", "Payment / billing code: mistakes here cost money.")],
  [/(^|\/)(settings|config)\.(py|js|ts|json|ya?ml|toml)$|application(-\w+)?\.(properties|ya?ml)$|appsettings(\.\w+)?\.json$|web\.config$/i, R("low", "Configuration", "Application configuration changed.")],
];

// Rules on ADDED lines (what the change introduces).
const CODE_RULES = [
  [/\b(DROP\s+(TABLE|COLUMN|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, R("high", "Database", "Destructive SQL (DROP/TRUNCATE): data will be lost on deploy.")],
  [/\bDELETE\s+FROM\s+\w+\s*;?\s*$/i, R("high", "Database", "DELETE without a WHERE clause.")],
  [/\bALTER\s+TABLE\b.*\b(NOT\s+NULL|DROP\s+NOT\s+NULL|TYPE)\b/i, R("medium", "Database", "Column constraint or type change on an existing table.")],
  [/rejectUnauthorized\s*:\s*false|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true|CURLOPT_SSL_VERIFYPEER\s*,\s*(0|false)/i, R("high", "Security", "TLS certificate checking is turned off.")],
  [/Access-Control-Allow-Origin["']?\s*[:,]\s*["']\*|origin\s*:\s*["']\*["']|cors\(\s*\)/i, R("medium", "Security", "CORS opened to every origin.")],
  [/sameSite\s*[:=]\s*["']?(none|lax)|httpOnly\s*[:=]\s*false|secure\s*[:=]\s*false/i, R("medium", "Authentication & access", "Cookie security attributes were relaxed.")],
  // Bare eval()/exec() (not `regex.exec(...)` or `db.exec(...)`), Function constructor, shell calls.
  [/(?<![\w.$])(eval|exec)\s*\(|new Function\s*\(|child_process|subprocess\.\w+\(.*shell\s*=\s*True|os\.system\(/i, R("high", "Security", "Dynamic code or shell execution added.")],
  [/dangerouslySetInnerHTML|\.innerHTML\s*=|v-html=|\|\s*safe\b|mark_safe\(/i, R("medium", "Security", "Raw HTML rendering: check the input is escaped (XSS).")],
  [{ test: sqlBuiltFromStrings }, R("high", "Security", "SQL built by string concatenation (SQL injection risk).")],
  [/\b(maxAge|expiresIn|ttl|timeout)\b.*\b(days?|DAYS|7\s*\*\s*24|\d{6,})/i, R("low", "Authentication & access", "Session / token lifetime changed.")],
  [/@(PermitAll|AllowAnonymous)|permission_classes\s*=\s*\[\s*AllowAny|skip_before_action\s+:authenticate|\brequireLogin\b.*removed/i, R("high", "Authentication & access", "An endpoint is now reachable without signing in.")],
];

const LEVELS = { high: 3, medium: 2, low: 1 };

export function findRisks(files, secretFindings = []) {
  const out = new Map(); // one entry per file + category; keep the highest level and every reason
  const add = (file, rule, detail) => {
    const key = `${file}\u0000${rule.category}`;
    const cur = out.get(key);
    if (!cur) out.set(key, { file, level: rule.level, category: rule.category, reasons: [detail ? `${rule.reason} (${detail})` : rule.reason] });
    else {
      if (LEVELS[rule.level] > LEVELS[cur.level]) cur.level = rule.level;
      const r = detail ? `${rule.reason} (${detail})` : rule.reason;
      if (!cur.reasons.includes(r) && cur.reasons.length < 4) cur.reasons.push(r);
    }
  };

  for (const f of files) {
    if (f.noise && !/package-lock|yarn\.lock|pnpm-lock/.test(f.path)) continue;
    // Test files don't ship: only the code rules (e.g. a committed secret) apply to them.
    const isTest = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.\w+$|_test\.\w+$|(^|\/)test_\w+\.py$/i.test(f.path);
    // Docs and sample data (README, *.md, *.diff fixtures) talk ABOUT code: only secret checks apply.
    const isDoc = /\.(md|mdx|markdown|txt|rst|adoc|diff|patch|log|csv|tsv)$/i.test(f.path);
    for (const [re, rule] of PATH_RULES) {
      if ((isTest || isDoc) && rule.category !== "Secrets & environment") continue;
      if (rule.category === "Payments" && /\.sql$/i.test(f.path)) continue;
      if (re.test(f.path) || (f.oldPath && re.test(f.oldPath))) add(f.path, rule);
    }
    const added = f.hunks.filter((l) => l[0] === "+");
    const removed = f.hunks.filter((l) => l[0] === "-");
    for (const [re, rule] of isDoc ? [] : CODE_RULES) {
      const hit = added.find((l) => re.test(l));
      if (hit) add(f.path, rule, `"${hit.slice(1).trim().slice(0, 70)}"`);
    }
    // A login check that disappears is worse than one that's added.
    const authGone = !isDoc && removed.some((l) => /\b(requireLogin|requireAuth|isAuthenticated|login_required|@Authorize|authenticate)\b/.test(l))
      && !added.some((l) => /\b(requireLogin|requireAuth|isAuthenticated|login_required|@Authorize|authenticate)\b/.test(l));
    if (authGone) add(f.path, R("high", "Authentication & access", "A sign-in check was removed."));
    if (f.status === "deleted" && !f.noise) add(f.path, R("low", "Removed code", "File deleted: check nothing still uses it."));
    if (f.additions + f.deletions > 600 && !f.noise) add(f.path, R("low", "Review size", `Large change (${f.additions + f.deletions} lines): hard to review in one go.`));
  }
  for (const s of secretFindings) {
    if (s.added) add(s.file, R("high", "Secrets & environment", "Something that looks like a real secret was added. It has been redacted before sending to the AI, but it is in your diff: remove it and rotate it."), s.kind);
  }
  return [...out.values()].sort((a, b) => LEVELS[b.level] - LEVELS[a.level] || a.file.localeCompare(b.file));
}
