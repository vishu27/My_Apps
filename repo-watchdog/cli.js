#!/usr/bin/env node
// Headless Repo Watchdog: terminal summary as the completion alert.
//   node cli.js [repo]              one run on <repo> (default: the bundled demo repo)
//   node cli.js [repo] --scan       list the checklist only, change nothing
//   node cli.js [repo] --watch      watch the repo; every new commit triggers a run (Ctrl+C to stop)
// Uses ANTHROPIC_API_KEY if set, otherwise demo mode. Exit code: 0 ok, 1 usage/setup error, 2 run error.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Watchdog } from "./lib/watchdog.js";
import { terminalSummary } from "./lib/report.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const repoArg = args.find((a) => !a.startsWith("--"));
if ([...flags].some((f) => !["--scan", "--watch", "--help"].includes(f)) || flags.has("--help")) {
  console.log("Usage: node cli.js [repo] [--scan | --watch]");
  process.exit(flags.has("--help") ? 0 : 1);
}
let wd;
try { wd = new Watchdog(ROOT); } catch (err) { console.error(err.message); process.exit(1); }
let shown = 0;
const ICON = { issue: "▸", tool: " ", edit: " ✎", revert: " ↩", verify: " ✓", done: " ■", error: "✖", warn: "!", plan: " …" };
const print = () => {
  for (const e of wd.events.filter((x) => x.seq > shown)) console.log(`${e.at.slice(11, 19)} ${ICON[e.kind] ?? "·"} ${e.text}`);
  shown = wd.eventSeq;
};
const ticker = setInterval(print, 250);

try {
  await wd.setRepo(repoArg || await wd.ensureDemoRepo());
  console.log(`Repo Watchdog (${wd.mode() === "ai" ? "AI" : "DEMO"} mode) on ${wd.s.repo_path}`);
  if (flags.has("--scan")) {
    print(); clearInterval(ticker);
    const p = wd.preview;
    if (p.error) { console.error(p.error); process.exit(2); }
    console.log(`\n${p.files} Python files, ${p.issues.length} issues:`);
    for (const i of p.issues) console.log(`  ${i.id}  ${i.kind.padEnd(12)} ${(i.file || "").padEnd(24)} ${i.title}`);
    process.exit(0);
  }
  if (flags.has("--watch")) {
    wd.setWatch(true, true);
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { wd.setWatch(false); print(); process.exit(0); });
  } else {
    const run = await wd.run();
    print(); clearInterval(ticker);
    console.log(`\n${terminalSummary(run)}`);
    console.log(`Report: ${path.join(ROOT, "output", "runs", run.id, "WATCHDOG_REPORT.md")}`);
    process.exit(run.error ? 2 : 0);
  }
} catch (err) { print(); console.error(err.message); process.exit(err.status === 400 ? 1 : 2); }
