// Turns a parsed diff into (1) a PR description for reviewers and (2) release notes for people who
// never read code. Same facts, two roles and two audiences; see PROMPTS.md for the reasoning.

import Anthropic from "@anthropic-ai/sdk";
import { compactForPrompt, fileLabel } from "./diff.js";

export const MODEL = "claude-opus-5-5";

export class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ------------------------------------------------------------------ shared context block
export function contextBlock({ source, files, commits, risks, secretsRedacted }) {
  const totals = files.reduce((t, f) => ({ a: t.a + f.additions, d: t.d + f.deletions }), { a: 0, d: 0 });
  const compact = compactForPrompt(files);
  const lines = [];
  lines.push(source.kind === "repo"
    ? `Repository: ${source.name} (branch ${source.branch}, ${source.range})`
    : `Source: a pasted diff${source.filename ? ` (${source.filename})` : ""}`);
  if (commits.length) {
    lines.push("", `Commit messages (${commits.length}, newest first): the author's own words; use them for the "why".`);
    for (const c of commits.slice(0, 60)) {
      lines.push(`- ${c.subject}`);
      if (c.body) lines.push(...c.body.slice(0, 700).split("\n").map((l) => `    ${l}`));
    }
  } else lines.push("", "No commit messages were provided: infer intent only from the code, and say so where it matters.");
  lines.push("", `Files changed: ${files.length} (+${totals.a} -${totals.d})`, ...files.map((f) => `- ${fileLabel(f)}`));
  if (risks.length) {
    lines.push("", "Automated risk flags (pattern rules, may include false positives):");
    for (const r of risks) lines.push(`- [${r.level}] ${r.file}: ${r.category}: ${r.reasons.join(" ")}`);
  }
  if (secretsRedacted) lines.push("", `${secretsRedacted} likely secret value(s) were replaced with [REDACTED] before sending.`);
  if (compact.omitted.length) lines.push("", `The diff was too large to send in full; content omitted for: ${compact.omitted.join(", ")}.`);
  lines.push("", "<diff>", compact.text, "</diff>");
  return lines.join("\n");
}

// ------------------------------------------------------------------ PR description
export const PR_SYSTEM = `You are a staff engineer writing the pull-request description that reviewers will read before
looking at the diff. Audience: other engineers on the team. Be precise, specific and brief.

Rules
- Use only facts from the diff and commit messages. Never invent ticket numbers, metrics, customer
  names or motivations. If the reason for a change isn't stated or obvious, write the most likely reason
  and mark it "(author to confirm)".
- title: imperative mood, at most 72 characters, conventional-commit prefix if the commits use one
  (e.g. "feat(checkout): allow guest checkout").
- summary: 1-2 sentences, what this PR does overall.
- what_changed: group by area (feature or module, not file by file), at most 5 bullets per area and
  about 20 in total: the reviewer reads the diff for details. Each change is one short bullet; name
  files, functions, config keys and tables in \`backticks\`. Call out behaviour changes, removed code and
  new configuration explicitly.
- Fill in EVERY section; a long what_changed must never crowd out the QA checklist or risk notes.
- why_it_matters: 2-4 bullets: the user or business effect, and the engineering effect.
- qa_checklist: 5-10 concrete manual test steps a tester can follow in the running product, each with
  the expected result. Cover the main happy path, edge cases visible in the code (empty, invalid,
  expired, logged-out...), regression of behaviour the diff touches, and every risky area.
  No "verify the code works"-style steps; no automated-test steps.
- breaking_changes: anything that needs action from other developers, operators or clients (removed
  columns, new required env vars, changed API responses, migrations). Empty if none.
- risk_notes: for each automated flag that is real, plus anything risky the rules missed: which file,
  level, why it's risky IN THIS DIFF (one sentence), and what the reviewer should check. Drop flags that
  are false positives.`;

const PR_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["title", "summary", "what_changed", "why_it_matters", "qa_checklist", "breaking_changes", "risk_notes"],
  properties: {
    title: { type: "string" },
    summary: { type: "string" },
    what_changed: { type: "array", items: { type: "object", additionalProperties: false, required: ["area", "changes"],
      properties: { area: { type: "string" }, changes: { type: "array", items: { type: "string" } } } } },
    why_it_matters: { type: "array", items: { type: "string" } },
    qa_checklist: { type: "array", items: { type: "object", additionalProperties: false, required: ["step", "expected"],
      properties: { step: { type: "string" }, expected: { type: "string" } } } },
    breaking_changes: { type: "array", items: { type: "string" } },
    risk_notes: { type: "array", items: { type: "object", additionalProperties: false, required: ["file", "level", "reason", "reviewer_focus"],
      properties: { file: { type: "string" }, level: { type: "string", enum: ["high", "medium", "low"] }, reason: { type: "string" }, reviewer_focus: { type: "string" } } } },
  },
};

// ------------------------------------------------------------------ release notes
export const AUDIENCES = {
  end_users: {
    label: "End users",
    brief: `Audience: the people who USE the product (shoppers, customers). They have never seen the code.
Write warmly and simply, in the second person ("you can now..."), about what they can do or what
works better. One or two short sentences per item.`,
  },
  product_managers: {
    label: "Product managers",
    brief: `Audience: product managers, support and sales. They know the product well but don't read code.
Write in a crisp, factual third person. For each item say what changed for customers and who is
affected, and put anything support or sales must know (behaviour changes, limits, things customers
will notice or ask about) in heads_up.`,
  },
};

export const RN_SYSTEM = (audience) => `You write release notes. You receive a code diff and commit messages and translate them into
what changed FOR PEOPLE, with no technical jargon.

${AUDIENCES[audience].brief}

Rules
- Describe outcomes, not implementation. Never mention code, files, functions, variables, databases,
  tables, columns, migrations, APIs, endpoints, configuration, environment variables, dependencies,
  libraries, cookies, sessions, tokens, tests, refactoring, commits, branches or deployments.
  Translate instead: "remember me keeps you signed in for 7 days", not "session maxAge 7d".
- Leave out changes nobody outside engineering would notice (tests, refactors, CI, dependency updates,
  logging, internal config). Count them in internal_changes_omitted.
- Only state what the diff supports. No invented numbers, dates, version names or promises.
- items: category "new" (something you couldn't do before), "improved" (works better or faster), or
  "fixed" (something that was wrong). Short title (max 8 words), plain description, and who_benefits.
- heads_up: things readers must do or will notice (e.g. "you'll need to sign in again"). Empty if none.
- headline: one line, max 12 words, the most important change. intro: one sentence.
- If nothing in the diff is user-visible, return no items and say so in the intro.`;

const RN_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["headline", "intro", "items", "heads_up", "internal_changes_omitted"],
  properties: {
    headline: { type: "string" },
    intro: { type: "string" },
    items: { type: "array", items: { type: "object", additionalProperties: false, required: ["category", "title", "description", "who_benefits"],
      properties: { category: { type: "string", enum: ["new", "improved", "fixed"] }, title: { type: "string" }, description: { type: "string" }, who_benefits: { type: "string" } } } },
    heads_up: { type: "array", items: { type: "string" } },
    internal_changes_omitted: { type: "integer" },
  },
};

// Words that give away engineering-speak. Checked after generation; a hit triggers one rewrite.
// Whole words only (plus plural/tense endings), so "ci" doesn't match "city" or "env" "envelope".
// Words that are often plain English ("library", "query", "branch", "exception") are left out.
const JARGON = ["api", "endpoint", "refactor", "null", "undefined", "regex", "commit", "merge", "deploy", "deployment",
  "backend", "back-end", "frontend", "front-end", "database", "schema", "migration", "config", "env", "environment variable",
  "dependency", "dependencies", "sdk", "json", "sql", "http", "cache", "async", "pull request", "repo", "repository", "codebase",
  "function", "parameter", "boolean", "timeout", "jwt", "oauth", "middleware", "column", "uuid", "tls", "ssl", "cors", "xss",
  "stack trace", "cookie", "session", "token", "maxage", "ttl", "samesite", "payload", "webhook", "unit test", "linter",
  "pipeline", "ci", "rounding mode", "half-up", "truncate", "truncation"];
const JARGON_RE = new RegExp(`\\b(${JARGON.map((w) => w.replace(/[-\s]/g, "[-\\s]")).join("|")})(s|es|d|ed|ing)?\\b`, "gi");

// Product names that look like camelCase but are everyday words for readers.
const BRANDS = /^(i(Phone|Pad|Pod|OS|PadOS|Cloud|Tunes|Message|Mac)|macOS|watchOS|tvOS|visionOS|e(Bay|SIM|Book|Books|Reader)|youTube)s?$/;

export function findJargon(rn) {
  const text = [rn.headline, rn.intro, ...rn.items.flatMap((i) => [i.title, i.description, i.who_benefits]), ...rn.heads_up].join("\n");
  const hits = new Set();
  for (const m of text.matchAll(JARGON_RE)) hits.add(m[0].toLowerCase());
  for (const m of text.matchAll(/`[^`]+`/g)) hits.add(m[0]);                                    // code spans
  for (const m of text.matchAll(/\b[\w-]+\.(js|ts|py|sql|json|ya?ml|env|java|cs|rb|go|md)\b/gi)) hits.add(m[0]); // file names
  for (const m of text.matchAll(/\b[a-z]+[A-Z][A-Za-z]+\b|\b[a-z]+_[a-z_]+\b/g)) {               // camelCase / snake_case
    if (!BRANDS.test(m[0])) hits.add(m[0]);                                                      // ...but iPhone, macOS are plain words
  }
  return [...hits];
}

// ------------------------------------------------------------------ Claude calls
function mapApiError(err) {
  if (err instanceof Anthropic.AuthenticationError) return new UserError(401, "The API key was rejected. Check it and try again.");
  if (err instanceof Anthropic.PermissionDeniedError) return new UserError(403, "This API key doesn't have access to the model.");
  if (err instanceof Anthropic.RateLimitError) return new UserError(429, "Rate limited by the Claude API - wait a moment and retry.");
  if (err instanceof Anthropic.BadRequestError) return new UserError(400, `Claude API rejected the request: ${err.message}`);
  if (err instanceof Anthropic.APIConnectionError) return new UserError(502, "Couldn't reach the Claude API. Check your internet connection.");
  if (err instanceof Anthropic.APIError) return new UserError(502, `Claude API error ${err.status}: ${err.message}`);
  return err;
}

async function callJson(client, usage, { system, schema, messages, effort = "medium", max_tokens = 24000 }) {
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
  if (response.stop_reason === "refusal") throw new UserError(422, "The model declined to process this diff.");
  if (response.stop_reason === "max_tokens") throw new UserError(422, "The response was cut off - try a smaller diff.");
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try { return { data: JSON.parse(text), content: response.content }; }
  catch { throw new UserError(502, "The model returned invalid JSON. Please retry."); }
}

export async function generateWithClaude(input, { apiKey, audience = "end_users" }) {
  const client = new Anthropic({ apiKey });
  const usage = { input_tokens: 0, output_tokens: 0 };
  const context = contextBlock(input);

  const prTask = (async () => {
    const messages = [{ role: "user", content: `${context}\n\nWrite the pull-request description.` }];
    const first = await callJson(client, usage, { system: PR_SYSTEM, schema: PR_SCHEMA, messages });
    const gaps = prGaps(first.data, input);
    if (!gaps.length) return { pr: first.data, repaired: [] };
    // The schema can't require non-empty lists, so check, and send the gaps back once (history unchanged).
    messages.push({ role: "assistant", content: first.content });
    messages.push({ role: "user", content: `Your description is incomplete: ${gaps.join("; ")}.
Return the complete pull-request description again with every section filled in. Keep what_changed brief.` });
    try {
      const second = await callJson(client, usage, { system: PR_SYSTEM, schema: PR_SCHEMA, messages });
      // keep the repair only if it actually has fewer gaps
      return prGaps(second.data, input).length <= gaps.length ? { pr: second.data, repaired: gaps } : { pr: first.data, repaired: [] };
    } catch (err) {
      if (err instanceof UserError && err.status === 401) throw err;
      return { pr: first.data, repaired: [], repairFailed: err.message };
    }
  })();

  const rnTask = (async () => {
    const messages = [{ role: "user", content: `${context}\n\nWrite the release notes for ${AUDIENCES[audience].label.toLowerCase()}.` }];
    const first = await callJson(client, usage, { system: RN_SYSTEM(audience), schema: RN_SCHEMA, messages });
    const firstHits = findJargon(first.data);
    if (!firstHits.length) return { rn: first.data, jargon: { first: [], final: [], rewritten: false } };
    // One rewrite round: same conversation (history unchanged), told exactly which terms to replace.
    messages.push({ role: "assistant", content: first.content });
    messages.push({ role: "user", content: `These words are jargon for ${AUDIENCES[audience].label.toLowerCase()}: ${firstHits.map((h) => `"${h}"`).join(", ")}.
Rewrite the release notes without them: say what the reader experiences instead. Keep every fact; return the complete notes.` });
    try {
      const second = await callJson(client, usage, { system: RN_SYSTEM(audience), schema: RN_SCHEMA, messages });
      const finalHits = findJargon(second.data);
      if (finalHits.length > firstHits.length) return { rn: first.data, jargon: { first: firstHits, final: firstHits, rewritten: false } };
      return { rn: second.data, jargon: { first: firstHits, final: finalHits, rewritten: true } };
    } catch (err) {
      if (err instanceof UserError && err.status === 401) throw err;
      return { rn: first.data, jargon: { first: firstHits, final: firstHits, rewritten: false } };
    }
  })();

  const [pr, rn] = await Promise.all([prTask, rnTask]);
  return { mode: "ai", model: MODEL, pr: pr.pr, completeness: { repaired: pr.repaired, remaining: prGaps(pr.pr, input) }, release: rn.rn, jargon: rn.jargon, usage };
}

// Sections a reviewer relies on. (Seen in testing: a long what_changed, then empty QA and risk lists.)
export function prGaps(pr, input) {
  const gaps = [];
  if (!pr.what_changed.length) gaps.push("what_changed is empty");
  if (!pr.why_it_matters.length) gaps.push("why_it_matters is empty");
  if (pr.qa_checklist.length < 4) gaps.push(`qa_checklist has ${pr.qa_checklist.length} steps (need 5-10)`);
  const flagged = input.risks.filter((r) => r.level !== "low").length;
  if (flagged && !pr.risk_notes.length) gaps.push(`risk_notes is empty although ${flagged} automated risk flags were raised (confirm or dismiss each)`);
  const bullets = pr.what_changed.reduce((n, g) => n + g.changes.length, 0);
  if (bullets > 30) gaps.push(`what_changed has ${bullets} bullets (keep it under 25)`);
  return gaps;
}

// ------------------------------------------------------------------ demo mode (no key)
const TYPES = { feat: "new", feature: "new", fix: "fixed", bugfix: "fixed", perf: "improved", improve: "improved" };

export function generateHeuristic({ files, commits, risks }, { audience = "end_users" } = {}) {
  const top = (p) => p.includes("/") ? p.split("/").slice(0, p.startsWith("src/") ? 2 : 1).join("/") : "(root)";
  const areas = new Map();
  for (const f of files) {
    const verb = { added: "Added", deleted: "Removed", renamed: "Renamed" }[f.status] || "Updated";
    const list = areas.get(top(f.path)) || [];
    list.push(`${verb} \`${f.path}\` (+${f.additions} −${f.deletions})`);
    areas.set(top(f.path), list);
  }
  const conv = commits.map((c) => {
    const m = c.subject.match(/^(\w+)(\([^)]*\))?!?:\s*(.+)$/);
    return m ? { type: m[1].toLowerCase(), text: m[3] } : { type: "", text: c.subject };
  });
  const what = files.length ? `${files.length} file${files.length === 1 ? "" : "s"}` : `${commits.length} commit${commits.length === 1 ? "" : "s"}`;
  const title = conv.length === 1 ? commits[0].subject.slice(0, 72) : `Update ${what}${conv[0] ? `: ${conv[0].text}` : ""}`.slice(0, 72);
  const qa = [
    ...[...areas.keys()].filter((a) => !/test/i.test(a)).slice(0, 5).map((a) => ({ step: `Use the parts of the product that rely on \`${a}\``, expected: "They behave as before, plus the intended change" })),
    ...[...new Set(risks.filter((r) => r.level === "high").map((r) => r.category))].map((c) => ({ step: `Review the ${c.toLowerCase()} changes with a second reviewer`, expected: "Signed off before merge" })),
  ];
  const items = conv.filter((c) => TYPES[c.type]).map((c) => ({
    category: TYPES[c.type], title: c.text.replace(/^./, (s) => s.toUpperCase()).slice(0, 60), description: c.text, who_benefits: "Everyone using this part of the product",
  }));
  const release = {
    headline: items[0]?.title || "Behind-the-scenes improvements",
    intro: items.length ? "Demo mode: built from commit messages (feat/fix/perf). Add an API key for real, jargon-free notes."
      : "Demo mode can't describe user-facing changes without conventional commit messages (feat:/fix:). Add an API key for real notes.",
    items, heads_up: [], internal_changes_omitted: conv.length - items.length,
  };
  return {
    mode: "demo", model: "heuristic-demo",
    pr: {
      title,
      summary: `Demo mode: a structural summary of ${what}. Add an API key for a real description.`,
      what_changed: [...areas].map(([area, changes]) => ({ area, changes })),
      why_it_matters: commits.length ? commits.slice(0, 4).map((c) => c.subject) : ["Demo mode can't infer intent without commit messages (author to confirm)."],
      qa_checklist: qa.length ? qa : [{ step: "Exercise the changed feature end to end", expected: "Works as intended" }],
      breaking_changes: [],
      risk_notes: [],
    },
    release, jargon: { first: [], final: findJargon(release), rewritten: false },
    audience,
  };
}
