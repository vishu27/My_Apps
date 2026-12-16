#!/usr/bin/env node
// CLI: same pipeline as the web app, writes PR_DESCRIPTION.md and RELEASE_NOTES.md.
//
//   node cli.js --repo "C:\path\to\repo" --commits 3
//   node cli.js --repo . --base main
//   node cli.js --repo . --uncommitted
//   node cli.js --diff changes.diff --audience product_managers --out notes
//   git diff main...HEAD | node cli.js --diff -

import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { prepare, generate } from "./lib/pipeline.js";
import { mergeRisks, prMarkdown, releaseMarkdown } from "./public/format.js";

const HELP = `PR Summary & Release Notes Generator

Input (pick one):
  --repo <path>         a local git repository
      --commits <n>     ...its last n commits (default 3)
      --base <branch>   ...or everything on the current branch since <branch>
      --uncommitted     ...or the uncommitted changes
  --diff <file|->       a diff / patch / "git log -p" / commit list file ("-" reads stdin)

Options:
  --audience <who>      end_users (default) or product_managers
  --out <dir>           where to write PR_DESCRIPTION.md and RELEASE_NOTES.md (default: current folder)
  --risks-only          only print the risk flags (no AI call, no files written)
  -h, --help

Uses ANTHROPIC_API_KEY if set; otherwise runs in demo mode (no AI).`;

const { values: a } = parseArgs({
  options: {
    repo: { type: "string" }, commits: { type: "string" }, base: { type: "string" }, uncommitted: { type: "boolean" },
    diff: { type: "string" }, audience: { type: "string", default: "end_users" }, out: { type: "string", default: "." },
    "risks-only": { type: "boolean" }, help: { type: "boolean", short: "h" },
  },
});
if (a.help || (!a.repo && !a.diff)) { console.log(HELP); process.exit(a.help ? 0 : 1); }
if (!["end_users", "product_managers"].includes(a.audience)) { console.error(`--audience must be end_users or product_managers (got "${a.audience}")`); process.exit(1); }
if (a.repo && a.diff) { console.error("Use either --repo or --diff, not both."); process.exit(1); }

const readStdin = async () => { const chunks = []; for await (const c of process.stdin) chunks.push(c); return Buffer.concat(chunks).toString("utf8"); };
const ICON = { high: "\x1b[31m●\x1b[0m HIGH  ", medium: "\x1b[33m●\x1b[0m MEDIUM", low: "\x1b[90m●\x1b[0m LOW   " };

try {
  const input = a.repo
    ? { repo: path.resolve(a.repo), mode: a.uncommitted ? "uncommitted" : a.base ? "branch" : "commits", count: Number(a.commits || 3), base: a.base }
    : { diff: a.diff === "-" ? await readStdin() : await fs.readFile(a.diff, "utf8"), filename: a.diff === "-" ? null : path.basename(a.diff) };
  const p = await prepare(input);
  console.log(`\n${p.source.kind === "repo" ? `${p.source.name} (${p.source.branch}, ${p.source.range})` : p.source.filename || "stdin"}: ${p.totals.files} files, +${p.totals.additions} -${p.totals.deletions}, ${p.commits.length} commits`);
  if (p.secrets.length) console.log(`\x1b[31m${p.secrets.length} likely secret(s) found and redacted before sending.\x1b[0m`);

  if (!a["risks-only"]) {
    const key = process.env.ANTHROPIC_API_KEY;
    console.log(key ? "Asking Claude (PR description + release notes in parallel)..." : "No ANTHROPIC_API_KEY: demo mode (no AI).");
    const out = await generate(p, { apiKey: key, audience: a.audience });
    const risks = mergeRisks(p.risks, out.pr.risk_notes, out.mode === "ai");
    const meta = { source: p.source, totals: p.totals, commits: p.commits.length };
    await fs.mkdir(a.out, { recursive: true });
    const prFile = path.join(a.out, "PR_DESCRIPTION.md"), rnFile = path.join(a.out, "RELEASE_NOTES.md");
    await fs.writeFile(prFile, prMarkdown(out.pr, risks, meta));
    await fs.writeFile(rnFile, releaseMarkdown(out.release, out.audience));
    console.log(`\nTitle: ${out.pr.title}`);
    if (out.completeness?.repaired.length) console.log(`Completeness check: sent back ${out.completeness.repaired.length} gap(s): ${out.completeness.repaired.join("; ")}`);
    if (out.jargon.rewritten) console.log(`Jargon check: rewrote ${out.jargon.first.length} term(s) (${out.jargon.first.join(", ")}); ${out.jargon.final.length ? `left: ${out.jargon.final.join(", ")}` : "now clean"}`);
    console.log(`Wrote ${prFile}\nWrote ${rnFile}`);
    if (out.usage) console.log(`${(out.elapsed_ms / 1000).toFixed(1)} s · ${out.usage.input_tokens} in / ${out.usage.output_tokens} out tokens`);
    printRisks(risks.filter((r) => !r.dismissed).map((r) => ({ level: r.level, file: r.file, text: r.ai_reason || r.rule_reasons[0] })));
  } else {
    printRisks(p.risks.map((r) => ({ level: r.level, file: r.file, text: `${r.category}: ${r.reasons[0]}` })));
  }
} catch (err) {
  console.error(`\x1b[31mError:\x1b[0m ${err.message}`);
  process.exit(1);
}

function printRisks(list) {
  console.log(`\nRisk flags (${list.length}):`);
  if (!list.length) console.log("  none");
  for (const r of list) console.log(`  ${ICON[r.level]}  ${r.file}\n            ${r.text}`);
  console.log("");
}
