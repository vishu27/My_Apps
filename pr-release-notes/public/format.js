// Markdown output, shared by the browser (preview, copy, download) and the CLI.

const LEVEL = { high: 3, medium: 2, low: 1 };
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

// Combine the rule-based flags with Claude's risk notes.
//   both:      a rule fired and Claude confirmed it (with its explanation)
//   ai:        Claude found something the rules missed
//   rule:      demo mode (no AI): the rule alone
//   dismissed: AI mode, a rule fired but Claude judged it a false positive
export function mergeRisks(rules = [], notes = [], aiMode = false) {
  const used = new Set();
  const out = rules.map((r) => {
    const i = notes.findIndex((n, idx) => !used.has(idx) && (n.file === r.file || r.file.endsWith(n.file) || n.file.endsWith(r.file)));
    if (i >= 0) {
      used.add(i);
      const n = notes[i];
      return { file: r.file, level: n.level, categories: [r.category], rule_reasons: r.reasons, ai_reason: n.reason, reviewer_focus: n.reviewer_focus, source: "both" };
    }
    return { file: r.file, level: r.level, categories: [r.category], rule_reasons: r.reasons, source: aiMode ? "dismissed" : "rule", dismissed: aiMode };
  });
  // Several rules on one file share Claude's single note: fold them together.
  const byFile = new Map();
  for (const r of out) {
    const key = `${r.file}\u0000${r.dismissed ? 1 : 0}`;
    const cur = byFile.get(key);
    if (!cur) { byFile.set(key, r); continue; }
    cur.categories.push(...r.categories.filter((c) => !cur.categories.includes(c)));
    cur.rule_reasons.push(...r.rule_reasons);
    if (LEVEL[r.level] > LEVEL[cur.level]) cur.level = r.level;
    cur.ai_reason ||= r.ai_reason; cur.reviewer_focus ||= r.reviewer_focus;
    if (r.source === "both") cur.source = "both";
  }
  notes.forEach((n, i) => {
    if (used.has(i)) return;
    const existing = [...byFile.values()].find((r) => !r.dismissed && r.file === n.file);
    if (existing) { existing.ai_reason ||= n.reason; existing.reviewer_focus ||= n.reviewer_focus; return; }
    byFile.set(`${n.file}\u0000ai${i}`, { file: n.file, level: n.level, categories: [], rule_reasons: [], ai_reason: n.reason, reviewer_focus: n.reviewer_focus, source: "ai" });
  });
  // A file Claude confirmed shouldn't also appear as dismissed.
  const confirmed = new Set([...byFile.values()].filter((r) => !r.dismissed).map((r) => r.file));
  return [...byFile.values()].filter((r) => !(r.dismissed && confirmed.has(r.file)))
    .sort((a, b) => (a.dismissed ? 1 : 0) - (b.dismissed ? 1 : 0) || LEVEL[b.level] - LEVEL[a.level] || a.file.localeCompare(b.file));
}

export function sourceLine(meta) {
  const s = meta.source;
  const where = s.kind === "repo" ? `\`${s.name}\` (${s.branch}, ${s.range})` : s.filename ? `\`${s.filename}\`` : "a pasted diff";
  return `Generated from ${where} · ${meta.totals.files} files (+${meta.totals.additions} −${meta.totals.deletions})${meta.commits ? ` · ${meta.commits} commit${meta.commits > 1 ? "s" : ""}` : ""}`;
}

export function prMarkdown(pr, risks, meta) {
  const L = [`## ${pr.title}`, "", pr.summary, "", "### What changed"];
  for (const g of pr.what_changed) { L.push("", `**${g.area}**`); for (const c of g.changes) L.push(`- ${c}`); }
  L.push("", "### Why it matters", ...pr.why_it_matters.map((w) => `- ${w}`));
  L.push("", "### Manual QA checklist", ...pr.qa_checklist.map((q) => `- [ ] ${q.step.trim().replace(/[.!]+$/, "")}. _Expected:_ ${q.expected}`));
  if (pr.breaking_changes.length) L.push("", "### ⚠️ Breaking changes / deploy notes", ...pr.breaking_changes.map((b) => `- ${b}`));
  const live = risks.filter((r) => !r.dismissed);
  if (live.length) {
    L.push("", `### 🔍 Risk review (${live.length})`, "", "| Level | File | Why | Reviewer focus |", "|---|---|---|---|");
    for (const r of live) {
      L.push(`| ${{ high: "🔴 High", medium: "🟠 Medium", low: "🟡 Low" }[r.level]} | \`${cell(r.file)}\` | ${cell(r.ai_reason || r.rule_reasons.join(" "))} | ${cell(r.reviewer_focus || "Review carefully")} |`);
    }
  }
  L.push("", `<sub>${sourceLine(meta)}</sub>`);
  return L.join("\n") + "\n";
}

const SECTIONS = [["new", "✨ New"], ["improved", "👍 Improved"], ["fixed", "🛠️ Fixed"]];

export function releaseMarkdown(rn, audience = "end_users") {
  const L = [`# ${rn.headline}`, "", rn.intro];
  for (const [cat, label] of SECTIONS) {
    const items = rn.items.filter((i) => i.category === cat);
    if (!items.length) continue;
    L.push("", `## ${label}`);
    for (const i of items) {
      L.push(audience === "product_managers"
        ? `- **${i.title}**: ${i.description} _Who's affected: ${i.who_benefits}_`
        : `- **${i.title}**: ${i.description}`);
    }
  }
  if (rn.heads_up.length) L.push("", audience === "product_managers" ? "## Heads-up for support & sales" : "## Good to know", ...rn.heads_up.map((h) => `- ${h}`));
  if (rn.internal_changes_omitted > 0) L.push("", `_Plus ${rn.internal_changes_omitted} behind-the-scenes improvement${rn.internal_changes_omitted > 1 ? "s" : ""}._`);
  return L.join("\n") + "\n";
}
