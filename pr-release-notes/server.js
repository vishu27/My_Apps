// PR Summary & Release Notes Generator - local Node.js server
//
// Run:   npm install && npm start      ->  http://localhost:8790
// Key:   set ANTHROPIC_API_KEY before starting, or paste a key into the UI (sent only to this
//        local server). Without a key the app runs in a clearly-labelled heuristic DEMO mode.
// CLI:   node cli.js --help

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepare, overview, generate } from "./lib/pipeline.js";
import { MODEL, AUDIENCES, UserError } from "./lib/generate.js";
import { GitError } from "./lib/git.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const SAMPLES_DIR = path.join(HERE, "samples");
const PORT = Number(process.env.PORT) || 8790;
const MAX_BODY_BYTES = 12_000_000; // a 5 MB diff grows when JSON-escaped (quotes, \n, non-ASCII); the 5 MB diff limit is checked after parsing

const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".diff": "text/plain; charset=utf-8", ".patch": "text/plain; charset=utf-8" };
const str = (v) => (typeof v === "string" ? v : "");

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new UserError(413, "Request is too large (limit about 5 MB of diff).");
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new UserError(400, "Request body must be JSON."); }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

// The same request body works for /api/inspect and /api/generate.
function inputFrom(body) {
  if (body.source === "repo") return { repo: str(body.repo), mode: str(body.mode) || "commits", count: Number(body.count) || 3, base: str(body.base) || "main" };
  return { diff: str(body.diff), filename: str(body.filename) };
}

// This server reads local repositories, so only this app's own page may call it.
// Host must be localhost (blocks DNS rebinding); Origin, when sent, must be this server; POSTs must be
// application/json, which a cross-site page can't send without a CORS preflight that is never approved.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
function checkLocalRequest(req) {
  if (!LOCAL_HOST.test(req.headers.host || "")) throw new UserError(403, `Open the app at http://localhost:${PORT}`);
  const origin = req.headers.origin;
  if (origin && !new RegExp(`^http://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${PORT}$`, "i").test(origin)) throw new UserError(403, "Requests from other websites are not allowed.");
  if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] || "")) throw new UserError(415, "Send the request as application/json.");
}

async function serveFile(dir, rel, res) {
  const file = path.resolve(dir, rel);
  if (!file.startsWith(dir + path.sep)) return sendJson(res, 404, { error: "Not found" });
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  } catch { sendJson(res, 404, { error: "Not found" }); }
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch { return sendJson(res, 400, { error: "Bad request" }); }
  console.log(`${new Date().toLocaleTimeString()} ${req.method} ${pathname}`);
  try {
    checkLocalRequest(req);
    if (req.method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, { model: MODEL, server_key: Boolean(process.env.ANTHROPIC_API_KEY), audiences: Object.fromEntries(Object.entries(AUDIENCES).map(([k, v]) => [k, v.label])) });
    }
    if (req.method === "POST" && pathname === "/api/inspect") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, overview(await prepare(inputFrom(body))));
    }
    if (req.method === "POST" && pathname === "/api/generate") {
      const body = await readJsonBody(req);
      const p = await prepare(inputFrom(body));
      const apiKey = str(body.api_key).trim() || process.env.ANTHROPIC_API_KEY;
      const out = await generate(p, { apiKey, audience: str(body.audience) });
      return sendJson(res, 200, { ...overview(p), ...out });
    }
    if (req.method === "GET" && pathname.startsWith("/samples/")) return await serveFile(SAMPLES_DIR, pathname.slice(9), res);
    if (req.method === "GET") return await serveFile(PUBLIC_DIR, pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""), res);
    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    const known = err instanceof UserError || err instanceof GitError;
    const status = known ? err.status : 500;
    if (status === 500 && !known) console.error(err);
    else console.log(`  -> ${status}: ${err.message}`);
    if (!res.headersSent) sendJson(res, status, { error: known ? err.message : "Unexpected server error." });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use - the app is probably already running.`);
    console.error(`Open http://localhost:${PORT}, or stop the other copy first, or set PORT to another number.`);
  } else console.error(`Server failed to start: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`PR Summary & Release Notes running at http://localhost:${PORT}  (Ctrl+C to stop)`);
  console.log(`API key: ${process.env.ANTHROPIC_API_KEY ? "found in ANTHROPIC_API_KEY" : "not set - demo mode unless a key is entered in the UI"}`);
});
