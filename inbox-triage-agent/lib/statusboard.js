// The team's status board: the facts the agent may use when it answers a status question.

import { readJson, fillDates } from "./util.js";

export function loadBoard(file, now = new Date()) {
  return (readJson(file, { entries: [] }).entries || []).map((e) => JSON.parse(fillDates(JSON.stringify(e), now)));
}

const STOP = new Set(["the", "and", "for", "are", "where", "what", "when", "did", "does", "status", "update", "yet", "out", "with", "about", "is", "on", "we", "of", "a", "to", "go"]);
const terms = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w));

/** Entries that share keywords with the query, best first (prefix match, so "deploy" finds "deployed"). */
export function searchBoard(board, query) {
  const q = terms(query);
  if (!q.length) return [];
  return board
    .map((e) => {
      const hay = terms(`${e.topic} ${(e.keywords || []).join(" ")} ${e.status} ${e.details}`);
      const score = q.reduce((n, w) => n + (hay.some((h) => h === w || (w.length > 3 && (h.startsWith(w) || w.startsWith(h)))) ? 1 : 0), 0);
      return { e, score };
    })
    .filter((x) => x.score > 0 && x.score >= Math.min(2, q.length) * 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ e }) => ({ topic: e.topic, status: e.status, details: e.details, owner: e.owner, updated: e.updated }));
}
