// Smart Meeting Notes & Action-Item Extractor - local Node.js server
//
// Run:   npm install && npm start      ->  http://localhost:8787
// Key:   set ANTHROPIC_API_KEY before starting, or paste a key into the UI
//        (it is sent only to this local server). Without a key the app runs in
//        a clearly-labelled heuristic DEMO mode.

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const PORT = Number(process.env.PORT) || 8787;
const MODEL = "claude-opus-5-5";
const MAX_CHARS = 200_000; // ~50k tokens; reject rather than silently truncate
const MAX_BODY_BYTES = 2_000_000;

// ------------------------------------------------------------------ prompt
const SYSTEM_PROMPT = `You are a meticulous meeting analyst. You receive raw, messy meeting notes or transcripts
(standups, client calls, planning sessions). Extract ONLY what is actually supported by the text.

Return three things:
1. key_decisions - conclusions the group actually agreed on or committed to. Not proposals, not ideas still under debate.
2. action_items - concrete tasks someone must do after the meeting.
   - task: start with a verb, self-contained, understandable without the transcript.
   - owner: the person's name as written. If nobody is clearly responsible, use exactly "Unassigned".
     If a team (not a person) owns it, use the team name.
   - due_date: if an absolute date is given, use YYYY-MM-DD. If the date is relative ("Friday", "next week",
     "end of sprint") and the meeting date is known, resolve it to YYYY-MM-DD; otherwise keep the phrase verbatim.
     If no deadline is mentioned, use exactly "Not specified". Never invent a date.
   - priority: "high" if described as urgent/blocking/ASAP/customer-impacting, "low" if explicitly nice-to-have,
     otherwise "medium".
3. open_questions - unresolved questions, undecided topics, or items explicitly parked for later.

Also return meeting_title (short, inferred) and summary (one or two sentences).
Rules: do not duplicate the same item across sections; merge duplicates; ignore small talk.
If a section has nothing, return an empty array - never fabricate items to fill it.`;

// JSON schema enforced by the API (structured outputs), so the reply always parses.
const RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["meeting_title", "summary", "key_decisions", "action_items", "open_questions"],
  properties: {
    meeting_title: { type: "string" },
    summary: { type: "string" },
    key_decisions: { type: "array", items: { type: "string" } },
    open_questions: { type: "array", items: { type: "string" } },
    action_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["task", "owner", "due_date", "priority"],
        properties: {
          task: { type: "string" },
          owner: { type: "string" },
          due_date: { type: "string" },
          priority: { type: "string", enum: ["high", "medium", "low"] },
        },
      },
    },
  },
};

// ------------------------------------------------------------------ helpers
class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const str = (v) => (typeof v === "string" ? v.trim() : "");
const strList = (xs) => (Array.isArray(xs) ? xs.map(str).filter(Boolean) : []);

// Normalise model output so the UI never breaks on missing fields.
function normalizeResult(r = {}) {
  return {
    meeting_title: str(r.meeting_title) || "Meeting summary",
    summary: str(r.summary),
    key_decisions: strList(r.key_decisions),
    open_questions: strList(r.open_questions),
    action_items: (Array.isArray(r.action_items) ? r.action_items : [])
      .filter((a) => a && str(a.task))
      .map((a) => ({
        task: str(a.task),
        owner: str(a.owner) || "Unassigned",
        due_date: str(a.due_date) || "Not specified",
        priority: ["high", "medium", "low"].includes(str(a.priority).toLowerCase())
          ? str(a.priority).toLowerCase()
          : "medium",
      })),
  };
}

async function extractWithClaude(notes, meetingDate, apiKey) {
  const client = new Anthropic({ apiKey });
  const userText =
    `Meeting date: ${meetingDate || "unknown"}\n\n<meeting_notes>\n${notes}\n</meeting_notes>`;

  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if a safety check declines, the API reruns on a fallback model
      system: SYSTEM_PROMPT,
      output_config: { effort: "medium", format: { type: "json_schema", schema: RESULT_SCHEMA } },
      messages: [{ role: "user", content: userText }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new UserError(401, "The API key was rejected. Check it and try again.");
    if (err instanceof Anthropic.PermissionDeniedError) throw new UserError(403, "This API key doesn't have access to the model.");
    if (err instanceof Anthropic.RateLimitError) throw new UserError(429, "Rate limited by the Claude API - wait a moment and retry.");
    if (err instanceof Anthropic.BadRequestError) throw new UserError(400, `Claude API rejected the request: ${err.message}`);
    if (err instanceof Anthropic.APIConnectionError) throw new UserError(502, "Couldn't reach the Claude API. Check your internet connection.");
    if (err instanceof Anthropic.APIError) throw new UserError(502, `Claude API error ${err.status}: ${err.message}`);
    throw err;
  }

  if (response.stop_reason === "refusal") throw new UserError(422, "The model declined to process these notes.");
  if (response.stop_reason === "max_tokens") throw new UserError(422, "The response was cut off. Try splitting the notes into smaller parts.");

  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new UserError(502, "The model returned invalid JSON. Please retry."); }
  return { result: normalizeResult(parsed), model: response.model, usage: response.usage };
}

// Heuristic fallback so the UI can be demoed without a key. Clearly NOT AI.
const NOT_NAMES = new Set(["someone", "somebody", "we", "they", "team", "everyone", "anyone", "it", "this", "need", "needs"]);
function extractWithHeuristics(notes) {
  const decisions = [], actions = [], questions = [];
  for (const raw of notes.split(/\r?\n/)) {
    const l = raw.replace(/^\s*([-*•]|\d+[.)])\s*/, "").trim();
    if (!l) continue;
    if (/\?\s*$/.test(l) || /\b(tbd|open question|not sure|unclear|parked?)\b/i.test(l)) { questions.push(l); continue; }
    if (/\b(decided|agreed|decision|we will go with|going with|approved|final(ized)?)\b/i.test(l)) { decisions.push(l); continue; }
    if (/^@?[A-Z][a-z]+\s+to\s/.test(l) ||
        /\b(will|to do|todo|action|needs? to|should|by (mon|tue|wed|thu|fri|sat|sun|next|end|eod|eow|\d))/i.test(l)) {
      let owner =
        l.match(/^@?([A-Z][a-z]+)\b(?:\s*[:\-]|\s+(?:will|to|needs|should))/)?.[1] ||
        l.match(/\b(?:owner|assigned to)\s*[:=]?\s*@?([A-Z][a-z]+)/i)?.[1] || "Unassigned";
      if (NOT_NAMES.has(owner.toLowerCase())) owner = "Unassigned";
      const due = l.match(/\b(?:by|before|due)\s+((?:next\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|eod|eow|end of (?:day|week|month|sprint)|\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/i)?.[1] || "Not specified";
      actions.push({ task: l, owner, due_date: due, priority: /urgent|asap|blocker|blocking|critical/i.test(l) ? "high" : "medium" });
    }
  }
  return {
    result: normalizeResult({
      meeting_title: "Meeting summary (demo mode)",
      summary: "Heuristic keyword extraction - set an API key for AI extraction.",
      key_decisions: decisions, action_items: actions, open_questions: questions,
    }),
    model: "heuristic-demo",
  };
}

// ------------------------------------------------------------------ http
const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml",
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new UserError(413, "Request is too large.");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new UserError(400, "Request body must be JSON."); }
}

async function handleExtract(req, res) {
  const parsed = await readJsonBody(req);
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  const notes = typeof body.notes === "string" ? body.notes : "";
  if (!notes.trim()) throw new UserError(400, "Please paste or upload some meeting notes first.");
  if (notes.trim().length < 20) throw new UserError(400, "That is too short to be meeting notes - add a bit more detail.");
  if (notes.length > MAX_CHARS) throw new UserError(413, `Notes are too long (${notes.length.toLocaleString()} chars, limit ${MAX_CHARS.toLocaleString()}). Split them into smaller parts.`);

  const apiKey = str(body.api_key) || process.env.ANTHROPIC_API_KEY;
  const started = Date.now();
  const out = apiKey
    ? await extractWithClaude(notes, str(body.meeting_date), apiKey)
    : extractWithHeuristics(notes);
  sendJson(res, 200, { ...out, mode: apiKey ? "ai" : "demo", elapsed_ms: Date.now() - started });
}

async function serveStatic(urlPath, res) {
  let rel;
  try { rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, ""); }
  catch { return sendJson(res, 400, { error: "Bad request" }); } // malformed %-encoding
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 404, { error: "Not found" });
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  console.log(`${new Date().toLocaleTimeString()} ${req.method} ${pathname}`);
  try {
    if (req.method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, { model: MODEL, server_key: Boolean(process.env.ANTHROPIC_API_KEY) });
    }
    if (req.method === "POST" && pathname === "/api/extract") return await handleExtract(req, res);
    if (req.method === "GET") return await serveStatic(pathname, res);
    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    const status = err instanceof UserError ? err.status : 500;
    if (status === 500) console.error(err);
    else console.log(`  -> ${status}: ${err.message}`);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? "Unexpected server error." : err.message });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use - the app is probably already running.`);
    console.error(`Open http://localhost:${PORT}, or stop the other copy first, or set PORT to another number.`);
  } else {
    console.error(`Server failed to start: ${err.message}`);
  }
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Meeting Notes Extractor running at http://localhost:${PORT}  (Ctrl+C to stop)`);
  console.log(`API key: ${process.env.ANTHROPIC_API_KEY ? "found in ANTHROPIC_API_KEY" : "not set - demo mode unless a key is entered in the UI"}`);
});
