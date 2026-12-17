// Shared helpers: errors, JSON files, child processes (no shell, no API key in the child's environment).

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  try { fs.renameSync(tmp, file); } catch { fs.writeFileSync(file, fs.readFileSync(tmp)); fs.rmSync(tmp, { force: true }); }
}
export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); } catch (err) { if (err.code === "ENOENT") return fallback; throw err; }
}

/** Child environment: never pass the Claude API key to code from the repo under test. */
export function childEnv(extra = {}) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8", ...extra };
  for (const k of Object.keys(env)) if (/^ANTHROPIC_/i.test(k)) delete env[k];
  return env;
}

/** Run a program (argument array, no shell). Resolves { code, stdout, stderr, ms, timedOut }. */
export function run(cmd, args, { cwd, input, timeout = 120_000, env, maxOutput = 400_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try { child = spawn(cmd, args, { cwd, env: env || childEnv(), windowsHide: true }); }
    catch (err) { resolve({ code: -1, stdout: "", stderr: err.message, ms: 0, timedOut: false }); return; }
    let out = "", errOut = "", timedOut = false, truncated = false;
    // decode as UTF-8 streams, so a character split across two chunks isn't mangled
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    const cap = (s, d) => { if (s.length > maxOutput) { truncated = true; return s; } return s + d; };
    child.stdout.on("data", (d) => { out = cap(out, d); });
    child.stderr.on("data", (d) => { errOut = cap(errOut, d); });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeout);
    child.on("error", (err) => { clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: `${errOut}${err.message}`, ms: Date.now() - t0, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout: out, stderr: errOut, ms: Date.now() - t0, timedOut, truncated }); });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}
function killTree(child) {
  if (process.platform === "win32") spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else child.kill("SIGKILL");
}

export const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
export const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}\n... (${String(s).length - n} more characters)` : String(s));
