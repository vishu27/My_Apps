// Demo mode (no API key): simple heuristics drive the SAME tools as Claude, so the guardrails, per-edit test
// verification, auto-revert, branch, diff and report all behave for real. The fixes themselves are basic:
// generated one-line docstrings and name-based parameter hints. TODOs and failing tests need Claude, except
// one deliberately naive TODO fix that shows the auto-revert in action.

import fs from "node:fs";
import { executeTool } from "./tools.js";
import { safePath } from "./repo.js";
import { describe } from "./agent.js";

const PARAM_TYPES = {
  price: "float", amount: "float", total: "float", rate: "float", percent: "float", cost: "float",
  qty: "int", n: "int", count: "int", people: "int", limit: "int",
  sku: "str", code: "str", src: "str", dst: "str", currency: "str", name: "str", customer: "str", order_id: "str",
  names: "list[str]",
};

const words = (s) => s.replace(/^_+/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
const docFor = (symbol, isClass) => {
  const n = symbol.split(".").pop();
  if (isClass) return `${words(n).replace(/^./, (c) => c.toUpperCase())} record.`;
  const w = words(n).split(" ");
  const verb = { get: "Return", is: "Return whether", has: "Return whether", top: "Return the top", average: "Return the average", supported: "Return whether the value is supported" }[w[0]];
  return verb ? `${verb} ${w.slice(1).join(" ")}.`.replace(/\s+\./, ".") : `${w[0].replace(/^./, (c) => c.toUpperCase())} ${w.slice(1).join(" ")}.`.replace(/\s+\./, ".");
};

export async function fixWithDemo(ctx) {
  const call = async (name, input) => {
    const out = await executeTool(ctx, name, input);
    ctx.trace.push({ tool: name, input, ...(out.error ? { error: out.error } : { result: out.result }) });
    if (!String(out.error || "").startsWith("Edit reverted automatically")) ctx.log({ kind: "tool", tool: name, text: describe({ name, input }, out), error: Boolean(out.error) });
    return out;
  };
  const { issue } = ctx;
  const id = issue.id;
  await call("read_file", { path: issue.file || issue.test?.file || "", start_line: null, end_line: null });

  if (issue.kind === "docs") {
    const full = safePath(ctx.wt, issue.file).full;
    const bySymbol = new Map();
    for (const f of issue.items) bySymbol.set(f.symbol, [...(bySymbol.get(f.symbol) || []), f]);
    for (const [symbol, items] of bySymbol) {
      const text = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n");
      const name = symbol.split(".").pop();
      const isClass = items.some((f) => f.detail.startsWith("class"));
      const m = new RegExp(`^([ \\t]*)(?:async\\s+)?(def|class)\\s+${name}\\b([^\\n]*):[ \\t]*$`, "m").exec(text);
      if (!m) continue;
      const [line, indent, kw, sig] = m;
      let newSig = sig;
      if (kw === "def" && items.some((f) => f.kind === "missing_type_hints")) {
        newSig = sig.replace(/\(([^)]*)\)/, (_, params) => `(${params.split(",").map((p) => {
          const t = p.trim(); const [nm, def] = t.split("=").map((x) => x.trim());
          if (!t || nm.includes(":") || nm.startsWith("*") || nm === "self" || nm === "cls" || !PARAM_TYPES[nm]) return t;
          return def !== undefined ? `${nm}: ${PARAM_TYPES[nm]} = ${def}` : `${nm}: ${PARAM_TYPES[nm]}`;
        }).join(", ")})`);
      }
      const needsDoc = items.some((f) => f.kind === "missing_docstring");
      const replacement = `${indent}${kw} ${name}${newSig}:${needsDoc ? `\n${indent}    """${docFor(symbol, kw === "class")}"""` : ""}`;
      if (replacement !== line) await call("replace_in_file", { issue_id: id, path: issue.file, old_text: line, new_text: replacement });
    }
    const first = await call("mark_fixed", { issue_id: id, summary: "Added one-line docstrings and parameter type hints where the name made the type obvious (demo heuristics)." });
    if (first.error && /call mark_fixed again/.test(first.error)) await call("mark_fixed", { issue_id: id, summary: "Added one-line docstrings and obvious parameter type hints (demo heuristics); return types and the rest need Claude." });
    if (!ctx.finished) await call("skip_issue", { issue_id: id, reason: "Demo heuristics could not document these symbols.", suggestion: "Run with a Claude API key." });
    return {};
  }

  if (issue.kind === "todo" && /raise ValueError/i.test(issue.title)) {
    // Naive "do what the TODO says" edit: the tests define clamping as agreed behaviour, so this gets auto-reverted.
    const text = fs.readFileSync(safePath(ctx.wt, issue.file).full, "utf8").replace(/\r\n/g, "\n");
    const clamp = /^([ \t]*)(\w+) = max\((\w+), min\(\2, (\w+)\)\)[ \t]*$/m.exec(text);
    if (clamp) {
      const [line, ind, v, lo, hi] = clamp;
      const r = await call("replace_in_file", { issue_id: id, path: issue.file, old_text: line, new_text: `${ind}if not ${lo} <= ${v} <= ${hi}:\n${ind}    raise ValueError("${v} must be between ${lo} and ${hi}")` });
      if (r.error) {
        await call("skip_issue", { issue_id: id, reason: `Doing what the TODO says breaks an existing test (${(r.error.match(/newly failing: (.+?)\.(?:\s|$)/) || [, "see log"])[1].split(".").pop()}), so the agreed behaviour and the TODO disagree.`, suggestion: "Decide whether out-of-range values should be clamped or rejected, then update the test or delete the TODO." });
        return {};
      }
    }
  }
  await call("skip_issue", { issue_id: id, reason: issue.kind === "failing_test" ? "Demo mode: diagnosing a failing test needs Claude." : "Demo mode: resolving TODOs needs Claude.", suggestion: "Add a Claude API key and run again." });
  return {};
}
