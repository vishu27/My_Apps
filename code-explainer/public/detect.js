// Heuristic language detection, shared by the browser (live badge while typing) and the server
// (fallback + demo mode). Claude confirms the language during analysis.

const RULES = {
  python: [
    [/^\s*def\s+\w+\s*\(.*\)\s*(->\s*[^:]+)?:\s*$/m, 4], [/^\s*from\s+[\w.]+\s+import\s+/m, 3], [/^\s*elif\b/m, 4],
    [/^\s*(if|for|while|with|try|except|else)\b.*:\s*$/m, 2], [/\bself\b/, 2], [/\b(None|True|False)\b/, 1],
    [/^\s*class\s+\w+(\(.*\))?:\s*$/m, 3], [/\blambda\b.*:/, 1], [/^\s*#/m, 1], [/\bf"/, 1],
  ],
  javascript: [
    [/\bfunction\s+\w*\s*\(/, 2], [/\b(const|let|var)\s+\w+\s*=/, 2], [/=>/, 1], [/\bconsole\.log\(/, 2],
    [/\brequire\(['"]/, 3], [/\bmodule\.exports\b/, 3], [/===|!==/, 2], [/^\s*export\s+(default\s+)?(function|const|class)/m, 1],
    [/\$\{/, 1], [/;\s*$/m, 1],
  ],
  typescript: [
    [/\w\s*:\s*(string|number|boolean|any|unknown|void|never)(\[\])?\s*[,)=;{]/, 4], [/^\s*(export\s+)?interface\s+\w+\s*\{/m, 2],
    [/^\s*(export\s+)?type\s+\w+\s*=/m, 3], [/\bas\s+const\b/, 3], [/\)\s*:\s*\w+(<[^>]+>)?(\[\])?\s*(=>|\{)/, 2],
    [/\breadonly\s+\w+/, 2], [/<\w+>\(/, 1],
  ],
  java: [
    [/\bpublic\s+(final\s+)?class\s+\w+/, 3], [/\bSystem\.out\.print/, 4], [/^\s*import\s+java\./m, 4], [/^\s*package\s+[\w.]+;/m, 3],
    [/\b(public|private|protected)\s+(static\s+)?(final\s+)?(int|long|double|boolean|void|String)\s+\w+\s*\(/, 3],
    [/\bString\[\]/, 2], [/\bnew\s+(ArrayList|HashMap)</, 2], [/\.length\(\)/, 1], [/@Override/, 2],
  ],
  csharp: [
    [/^\s*using\s+System(\.[\w.]+)?;/m, 4], [/^\s*namespace\s+[\w.]+/m, 3], [/\bConsole\.Write(Line)?\(/, 4],
    [/\{\s*get;\s*(private\s+)?set;\s*\}/, 4], [/\b(public|private|internal)\s+(static\s+)?(string|int|bool|decimal|double|void)\s+[A-Z]\w*\s*\(/, 2],
    [/\bvar\s+\w+\s*=\s*new\b/, 1], [/\.Length\b/, 1], [/\bstring\s+\w+/, 1], [/\b(IEnumerable|List|Dictionary)</, 1],
  ],
};

export const LANGUAGES = {
  python: { label: "Python", ext: "py" },
  javascript: { label: "JavaScript", ext: "js" },
  typescript: { label: "TypeScript", ext: "ts" },
  java: { label: "Java", ext: "java" },
  csharp: { label: "C#", ext: "cs" },
};

export function detectLanguage(code) {
  const src = String(code || "");
  if (!src.trim()) return { language: null, confidence: 0 };
  const scores = {};
  for (const [lang, rules] of Object.entries(RULES)) scores[lang] = rules.reduce((s, [re, w]) => s + (re.test(src) ? w : 0), 0);
  // TypeScript is JavaScript plus types: only pick it when type syntax is clearly present.
  if (scores.typescript >= 3) scores.typescript += scores.javascript; else scores.typescript = 0;
  // Java and C# share a lot; C#-only markers decide.
  if (scores.csharp >= 4 && scores.csharp >= scores.java) scores.java = Math.min(scores.java, scores.csharp - 1);
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [best, top] = ranked[0];
  if (top < 2) return { language: null, confidence: 0 };
  const second = ranked[1][1];
  return { language: best, confidence: Math.min(1, (top - second + 1) / (top + 1)) };
}
