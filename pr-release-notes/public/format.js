// Markdown output, shared by the browser (preview, copy, download) and the CLI.

const LEVEL = { high: 3, medium: 2, low: 1 };
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

// Combine the rule-based flags with Claude's risk notes.
//   both:      a rule fired and Claude confirmed it (with its explanation)
//   ai:        Claude found something the rules missed
//   rule:      demo mode (no AI): the rule alone
//   dismissed: AI mode, a rule fired but Claude judged it a false positive
// Claude may write "`src/x.js`", "./src/x.js", "b/src/x.js" or "src\x.js".
const normPath = (p) => String(p ?? "").trim().replace(/^[`"']+|[`"']+$/g, "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^[ab]\//, "");
// Same file: equal, or one is a path-suffix of the other ("checkout.js" ~ "src/checkout/checkout.js").
const samePath = (a, b) => !!a && !!b && (a === b || a.endsWith("/" + b) || b.endsWith("/" + a));

export function mergeRisks(rules = [], notes = [], aiMode = false) {
  const ns = notes.map((n) => ({ ...n, file: normPath(n.file) }));
  const ruleFiles = [...new Set(rules.map((r) => r.file))];
  // A short name ("index.js") only counts when it points at exactly one flagged file.
  const target = (n) => { const hits = ruleFiles.filter((f) => samePath(f, n.file)); return hits.length === 1 ? hits[0] : ruleFiles.find((f) => f === n.file); };
  const notesFor = new Map(), used = new Set();
  ns.forEach((n, i) => { const f = target(n); if (f) { used.add(i); notesFor.set(f, [...(notesFor.get(f) || []), n]); } });

  const out = ruleFiles.map((file) => {
    const rs = rules.filter((r) => r.file === file);
    const entry = {
      file, categories: [...new Set(rs.map((r) => r.category))], rule_reasons: rs.flatMap((r) => r.reasons),
      level: rs.reduce((l, r) => (LEVEL[r.level] > LEVEL[l] ? r.level : l), "low"),
    };
    const fileNotes = notesFor.get(file);
    if (fileNotes) {
      // Claude's judgement sets the level (it may downgrade e.g. a placeholder-only .env.example).
      return { ...entry, level: fileNotes.reduce((l, n) => (LEVEL[n.level] > LEVEL[l] ? n.level : l), "low"),
        ai_reason: fileNotes.map((n) => n.reason).join(" "), reviewer_focus: fileNotes.map((n) => n.reviewer_focus).filter(Boolean).join(" "), source: "both" };
    }
    return { ...entry, source: aiMode ? "dismissed" : "rule", dismissed: aiMode };
  });
  // Things Claude found that the rules missed (one entry per file). A note with no file is about the whole change.
  const extra = new Map();
  ns.forEach((n, i) => {
    if (used.has(i)) return;
    const file = n.file || "(whole change)";
    const cur = extra.get(file);
    if (!cur) extra.set(file, { file, level: n.level, categories: [], rule_reasons: [], ai_reason: n.reason, reviewer_focus: n.reviewer_focus, source: "ai" });
    else { cur.ai_reason += " " + n.reason; cur.reviewer_focus = [cur.reviewer_focus, n.reviewer_focus].filter(Boolean).join(" "); if (LEVEL[n.level] > LEVEL[cur.level]) cur.level = n.level; }
  });
  return [...out, ...extra.values()]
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
