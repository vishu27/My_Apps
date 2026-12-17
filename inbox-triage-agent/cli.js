#!/usr/bin/env node
// Headless agent (no web UI): the "background" way to run Morning Brief Bot.
//   node cli.js            watch inbox/ and triage new messages until Ctrl+C
//   node cli.js --once     triage what's in inbox/ now, write output/DAILY_BRIEF.md, exit
// Uses ANTHROPIC_API_KEY if set, otherwise demo mode.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Runner } from "./lib/runner.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
if (args.some((a) => !["--once", "--help", "-h"].includes(a)) || args.includes("--help") || args.includes("-h")) {
  console.log("Usage: node cli.js [--once]\n  --once   process the inbox once, write the brief, and exit");
  process.exit(args.includes("--help") || args.includes("-h") ? 0 : 1);
}
const runner = new Runner(ROOT, { concurrency: Number(process.env.CONCURRENCY) || 4 });
let shown = 0;
const print = () => { for (const e of runner.store.events.slice(shown)) console.log(`${e.at.slice(11, 19)}  ${e.kind.padEnd(6)} ${e.text}${e.brief ? `  - ${e.brief}` : ""}`); shown = runner.store.events.length; };
const ticker = setInterval(print, 300);
console.log(`Morning Brief Bot (${runner.mode() === "ai" ? "AI" : "DEMO"} mode) - inbox: ${runner.paths.inbox}`);

if (args.includes("--once")) {
  const r = await runner.runOnce();
  print(); clearInterval(ticker);
  if (r?.halted) { console.error(`\nStopped: ${r.halted}`); process.exit(3); }
  if (r) console.log(`\n${r.headline.title}: ${r.headline.body}\nBrief: ${r.files.main}`);
  else console.log("\nNothing new in the inbox.");
  const c = runner.store.counts();
  process.exit(c.failed ? 2 : 0);
} else {
  runner.start();
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { runner.stop(); print(); process.exit(0); });
}
