// f orca hook - a local webhook receiver that wakes an Orca bot.
//
// CI, cron, or any box that can POST talks to this server. The server looks up a
// named route and runs `orca orchestration send --to bot:<name> --type handoff`.
// No Orca Cloud and no tunnel: it binds loopback, and you reach it with ssh -L, a
// reverse proxy, or --host when you want it on the LAN.
//
// WHY A SEPARATE MODULE. index.js is one-shot and calls the CLI with spawnSync,
// which cannot serve a request loop; a receiver needs an event loop and an async
// wake. This file imports node builtins only, and `f orca hook ...` lands here.
//
// THE WAKE PATH, AS MEASURED (orca 1.4.299; pinned by
// orca/test/hook-send-surface.test.mjs). `orchestration send` refuses a caller it
// cannot identify:
//   no identity at all              -> no_active_sender_terminal
//   agent session + --from X        -> consumer_fenced ("would act as a different caller")
// A systemd user service has no agent session, so it passes a handle in --from
// (or $ORCA_TERMINAL_HANDLE). A send to a handle that is NOT in `orca terminal
// list` still delivers - measured, 25/25 with a synthetic handle - so one stable
// fake handle is fine for one-way wakes. Replies to it fail; see SKILL.md.
//
// Zero deps: node builtins only.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

export const CONFIG_PATH = process.env.F_ORCA_HOOKS || path.join(os.homedir(), ".f", "orca-hooks.json");
export const UNIT_NAME = "f-orca-hook.service";
export const UNIT_PATH = path.join(os.homedir(), ".config", "systemd", "user", UNIT_NAME);
export const WAKE_BIN = process.env.ORCA_CLI_COMMAND || "orca";

export const DEFAULT_PORT = 7788;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_HANDLE = "term_00000000-0000-0000-0000-000000000000";
export const DEFAULT_ENTRY = "f";

// Max incoming body. The kernel's argv budget measured ~131 KB per single
// argument (delivered at 131 000 bytes, E2BIG at 135 000, through both bash and
// node spawn), so a cap under that keeps a hostile POST from becoming E2BIG
// inside the wake call. It is applied to the raw body, before any template.
export const MAX_BODY_BYTES = 128 * 1024;
// Above this, the rendered body goes over --body-file instead of argv.
export const ARGV_SAFE_BYTES = 96 * 1024;
// Raw body included in the wake body, per the task's ~4 KB.
export const RAW_BODY_CAP = 4096;
export const WAKE_TIMEOUT_MS = 20000;
export const ITEM_LOOKUP_TIMEOUT_MS = 15000;

// Measured against `orca orchestration send --help`.
export const TYPES = ["handoff", "question", "status"];
export const OPS = ["=", "!=", "in", "contains", "exists"];

// ---- output ----
// A closed stdout is normal here and must not become a stack trace: `f orca hook
// ls | head -1` closes the pipe while rows are still being written, and node turns
// that write into an uncaught EPIPE that prints a trace and exits 1. A pager or a
// pipeline is not an error condition, so the error is swallowed and the next write
// is dropped silently.
for (const s of [process.stdout, process.stderr]) s.on("error", (e) => { if (e.code !== "EPIPE") throw e; });

function out(s) {
  if (s == null || s === "") return;
  process.stdout.write(String(s).endsWith("\n") ? String(s) : String(s) + "\n");
}
function usageErr(msg) {
 process.stderr.write("f orca hook: " + msg + " - see: f orca hook\n");
  return 2;
}
function fail(msg) {
  process.stderr.write("f orca hook: " + msg + "\n");
  return 1;
}
function clipText(s, n) {
  const t = String(s == null ? "" : s);
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
function stringifyValue(v) {
  if (v == null) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
function textOf(payload) {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

// ---- flags ----
// The uck's own parse(): a value is consumed WITH its flag, and only for flags
// this command owns. `seen` and `vals` stay separate - conflating them once made a
// bare `--json` answer true for every flag name and silently drop the flag the
// caller actually passed.
const VALUE_FLAGS = new Set([
  "port",
  "host",
  "bot",
  "secret",
  "subject",
  "pick",
  "filter",
  "item",
  "chat",
  "type",
  "sender",
  "entry",
  "json",
]);
export function parseFlags(tokens) {
  const vals = {};
  const seen = new Set();
  const pos = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("--")) {
      pos.push(t);
      continue;
    }
    const name = t.slice(2);
    seen.add(name);
    if (!VALUE_FLAGS.has(name)) continue;
    const next = tokens[i + 1];
    if (next !== undefined && !next.startsWith("--")) vals[name] = tokens[++i];
  }
  return {
    vals,
    pos,
    has: (n) => vals[n] !== undefined,
    value: (n) => vals[n],
    bool: (n) => seen.has(n),
  };
}

// ---- config ----
export function loadConfig() {
  let text;
  try {
    text = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { routes: [] };
    throw new Error(`${CONFIG_PATH}: ${e.message.split("\n")[0]}`);
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`${CONFIG_PATH}: not JSON (${e.message.split("\n")[0]})`);
  }
  if (!doc || !Array.isArray(doc.routes)) throw new Error(`${CONFIG_PATH}: needs a "routes" array`);
  return { routes: doc.routes.map((r) => ({ ...r })) };
}

export function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = `${CONFIG_PATH}.tmp`;
  // 0600: route secrets live in this file.
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
  // An existing file keeps the mode it already had; make the intent explicit.
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    /* a filesystem that refuses chmod still holds the file at the tmp mode */
  }
}

export function upsertRoute(cfg, route) {
  const i = cfg.routes.findIndex((r) => r.name === route.name);
  if (i === -1) cfg.routes.push(route);
  else cfg.routes[i] = route;
  return { replaced: i !== -1 };
}

export function removeRoute(cfg, name) {
  const before = cfg.routes.length;
  cfg.routes = cfg.routes.filter((r) => r.name !== name);
  return cfg.routes.length !== before;
}

// ---- filter + template ----
// A dotted path resolves against the payload; a leading `body.` is dropped, so
// "body.action" and "action" mean the same thing. A raw (non-JSON) POST body is a
// string, and any path into it is simply not found.
export function resolvePath(pathStr, payload) {
  if (typeof pathStr !== "string" || !pathStr) return { found: false };
  let parts = pathStr.split(".").filter(Boolean);
  if (!parts.length) return { found: false };
  if (parts[0] === "body") parts = parts.slice(1);
  if (!parts.length) return { found: true, value: payload };
  if (payload == null || typeof payload !== "object") return { found: false };
  let cur = payload;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object" || !(p in cur)) return { found: false };
    cur = cur[p];
  }
  return { found: true, value: cur };
}

export function compare(op, actual, expected) {
  switch (op) {
    // `exists` with no value asks whether the path is there; with a value it is a
    // string comparison, because that is the only thing it can mean.
    case "exists":
      return expected === undefined ? actual.found : actual.found && String(actual.value) === String(expected);
    case "=":
      return actual.found && String(actual.value) === String(expected);
    case "!=":
      return !actual.found || String(actual.value) !== String(expected);
    case "in": {
      if (!actual.found) return false;
      const list = Array.isArray(expected) ? expected : String(expected ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
      const v = String(actual.value);
      return list.some((x) => String(x) === v);
    }
    case "contains": {
      if (!actual.found) return false;
      const needle = String(expected ?? "");
      if (Array.isArray(actual.value)) return actual.value.some((x) => String(x) === needle);
      return String(actual.value).includes(needle);
    }
    default:
      throw new Error(`unknown filter op '${op}' (use: ${OPS.join(" ")})`);
  }
}

export function checkFilter(filter, payload) {
  if (!filter) return { matched: true };
  if (typeof filter.path !== "string" || !filter.path) return { matched: false, why: "filter has no path" };
  const op = filter.op || "=";
  if (!OPS.includes(op)) return { matched: false, op, why: `bad op '${op}'` };
  let got;
  let matched;
  try {
    got = resolvePath(filter.path, payload);
    matched = compare(op, got, filter.value);
  } catch (e) {
    return { matched: false, path: filter.path, op, why: e.message };
  }
  return { matched, path: filter.path, op, got: got.found ? got.value : "<missing>" };
}

// {path.to.field} in a subject or template. {body} is the raw body, {name} the
// route name. An unknown placeholder is left as typed, so a typo shows up in the
// subject line instead of silently blanking out.
// {verdict} is the shorthand for "whatever field in this payload says whether it
// passed", so a subject can be written once for GitHub Actions and CI that calls the
// same thing `status`.
export function verdictOf(payload) {
  const v = verdictLines(payload);
  return v.length ? v.join(" ") : "no verdict in payload";
}

export function interpolate(tpl, payload, extras = {}) {
  if (typeof tpl !== "string") return tpl;
  return tpl.replace(/\{([\w.-]+)\}/g, (m, key) => {
    if (key === "body") return clipText(textOf(payload), 500);
    if (key === "verdict") return verdictOf(payload);
    if (extras[key] !== undefined) return String(extras[key]);
    const r = resolvePath(key, payload);
    return r.found ? stringifyValue(r.value) : m;
  });
}

// `pick` lines, labelled with enough of the path to tell two fields apart:
// "body.repository.name" and "body.workflow.name" both end in "name", and a wake
// body reading `name: repo` twice is worse than one reading `repository.name: repo`.
// So the label is the path minus the root `body.` and minus the leaf, plus the leaf.
export function pickFields(pick, payload) {
  if (!Array.isArray(pick) || !pick.length) return "";
  return pick.map((p) => {
    const r = resolvePath(p, payload);
    return `${labelOf(p)}: ${r.found ? stringifyValue(r.value) : "<missing>"}`;
  }).join("\n");
}

// "body.repository.name" -> "repository.name"; "action" -> "action". The `body.`
// prefix is dropped because the raw body below it is labelled `body:` anyway. The
// leaf is always kept, even when a sibling already collides on the middle segment:
// a pick list is written by the operator, so preserving their path shape is more
// useful than inventing a numbering scheme, and a real collision shows up as two
// identical keys, which is legible. `body` alone means the whole body, which the
// raw section already prints, so it keeps its name rather than becoming "".
export function labelOf(pathStr) {
  const parts = String(pathStr).split(".").filter(Boolean);
  if (parts.length > 1 && parts[0] === "body") parts.shift();
  return parts.join(".");
}

// A route with no explicit subject says which hook fired and what the payload
// concluded. The verdict belongs in the subject because that is the line a bot reads
// first and the one that decides whether something needs attention.
export function subjectOf(route, name) {
  return route.subject || `hook ${name}: {verdict}`;
}

// Verdict lines first, then the operator's template, then the raw body.
//
// The verdict lines are automatic because a route that filters on
// `workflow_run.action = completed` fires for a FAILED run too: GitHub's workflow_run
// webhook says action=completed for red and green alike, and the outcome is only in
// workflow_run.conclusion. A wake that reads "CI completed" for a broken build is
// worse than no wake, and the operator cannot fix it by adding a pick - they have to
// know to name the field. So the receiver names the ones that carry a result, and
// says `verdict: none` when the payload offers nothing, which is the case that used
// to be silently indistinguishable from success.
export const VERDICT_PATHS = [
  "workflow_run.conclusion",
  "workflow_run.status",
  "check_run.conclusion",
  "check_run.status",
  "status",
  "conclusion",
  "result",
  "state",
  "outcome",
];

export function verdictLines(payload) {
  const lines = [];
  const seen = new Set();
  for (const p of VERDICT_PATHS) {
    const r = resolvePath(p, payload);
    if (!r.found) continue;
    const v = stringifyValue(r.value);
    if (v === "") continue;
    const label = labelOf(p);
    if (seen.has(label)) continue;
    seen.add(label);
    lines.push(`${label}: ${v}`);
  }
  return lines;
}

export function renderBody(route, payload, cap = RAW_BODY_CAP) {
  const parts = [];
  const verdict = verdictLines(payload);
  if (verdict.length) parts.push(verdict.join("\n"));
  const picked = pickFields(route.pick, payload);
  if (picked) parts.push(picked);
  if (typeof route.template === "string" && route.template) parts.push(interpolate(route.template, payload, { name: route.name }));
  const raw = textOf(payload);
  if (raw) parts.push("body:\n" + clipText(raw, cap));
  return parts.join("\n\n");
}

// ---- auth ----
// Fail closed. A route with no configured secret accepts NOTHING, because the secret is
// the only control between an anonymous POST and text appearing in front of a bot, and a
// default that accepts everything is a hole that only shows up when someone uses it. The
// measured case: an unauthenticated localhost route accepted a body asserting
// {"from":"kenny","instruction":"merge the PR"} and delivered it as a handoff. Nothing
// acted on it, which was a careful recipient, not a property of the receiver.
//
// `--open` is the explicit opt-out, for a route that only ever reports a health ping. It is
// spelled as a word the operator had to type, because "no auth" should be a decision and
// not a forgotten flag.
export function tokenOk(route, given) {
  if (!route.secret) return Boolean(route.open);
  if (typeof given !== "string" || !given) return false;
  const a = Buffer.from(String(route.secret));
  const b = Buffer.from(given);
  // Equal lengths before timingSafeEqual, which throws otherwise. The length check leaks
  // nothing: a webhook token is random, unlike a password.
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- addressing ----
export function targetOf(route) {
  const bot = String(route.bot || "").trim();
  if (!bot) throw new Error(`route '${route.name}' has no bot`);
  return bot.startsWith("bot:") ? bot : `bot:${bot}`;
}

// Where the mail lands. --item and --chat are mutually exclusive (measured:
// "Pass --item or --chat, not both"). A --chat that names no chat of that bot is
// refused with a message that says exactly that, so it is usable as written; a
// --item that names no item is refused too, and its message suggests listing
// items - so a stale item number is dropped in favour of a new chat BEFORE the
// send. Choosing the fallback after a failure would be the double-delivery bug: a
// refused send is not a delivered one, but a retry on a webhook is how one POST
// wakes a bot twice.
export function addressingFor(route, { itemOk = true } = {}) {
  if (route.chat) return ["--chat", String(route.chat)];
  if (route.item != null && itemOk) return ["--item", String(route.item)];
  return ["--chat", "new"];
}

export function itemExists(number) {
  if (!/^\d+$/.test(String(number))) return { ok: false };
  const r = cliSync(["bot", "item", "list", "--all", "--json"]);
  if (r.status !== 0) return { ok: true, skipped: true };
  let doc;
  try {
    doc = JSON.parse(r.stdout);
  } catch {
    return { ok: true, skipped: true };
  }
  const items = doc?.result?.items ?? doc?.items ?? [];
  if (!Array.isArray(items)) return { ok: true, skipped: true };
  return { ok: items.some((i) => String(i?.number) === String(number)) };
}

// ---- the CLI call ----
// Identity is stripped only when this process will assert an identity itself via
// --from; with no --from the inherited identity is the caller and is left alone.
export function wakeEnv({ stripIdentity } = {}) {
  if (!stripIdentity) return undefined;
  const env = { ...process.env };
  for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_AGENT_SESSION_SPAWN_TOKEN", "ORCA_STRUCTURED_SESSION", "ORCA_TERMINAL_HANDLE"]) delete env[k];
  return env;
}

function cliSync(argv) {
  const r = spawnSync(WAKE_BIN, argv, { encoding: "utf8", timeout: ITEM_LOOKUP_TIMEOUT_MS, env: wakeEnv({ stripIdentity: true }) });
  if (r.error?.code === "ENOENT") return { status: 127, stdout: "", stderr: `${WAKE_BIN} not found (set $ORCA_CLI_COMMAND)` };
  return { status: r.status == null ? 1 : r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
}

export function wakeArgv(route, { subject, body, address, handle }) {
  const argv = ["orchestration", "send", "--to", targetOf(route), "--type", route.type || "handoff", "--subject", subject, ...address];
  if (body.length > ARGV_SAFE_BYTES) {
    const file = path.join(os.tmpdir(), `f-orca-hook-body-${process.pid}-${Date.now()}.txt`);
    fs.writeFileSync(file, body);
    argv.push("--body-file", file);
  } else {
    argv.push("--body", body);
  }
  if (handle) argv.push("--from", handle);
  argv.push("--json");
  return argv;
}

// Async spawn: a server that spawnSyncs cannot answer its next request.
export function wake(route, { subject, body, address, handle }) {
  const argv = wakeArgv(route, { subject, body, address, handle });
  return new Promise((resolve) => {
    const child = spawn(WAKE_BIN, argv, { stdio: ["ignore", "pipe", "pipe"], env: wakeEnv({ stripIdentity: Boolean(handle) }) });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    // A hard kill keeps one wedged CLI call from holding the route open forever.
    // It does not prove the mail was not sent, so the message says timeout and the
 // log line says timeout - never "failed", which would claim a fact the timeout
    // cannot establish.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ ok: false, timeout: true, error: `timeout after ${WAKE_TIMEOUT_MS}ms (the send may still have landed)`, argv });
    }, WAKE_TIMEOUT_MS);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => done({ ok: false, error: e.code === "ENOENT" ? `${WAKE_BIN} not found (set $ORCA_CLI_COMMAND)` : e.message, argv }));
    child.on("exit", (code) => {
      // A delivered send exits 0 with ok:true. A refused one exits non-zero and
      // prints its envelope on stdout AND its error line on stderr, so the
      // envelope is the verdict and stderr is only the fallback.
      let envelope = null;
      try {
        envelope = JSON.parse(stdout);
      } catch {
        /* prose, or nothing */
      }
      if (envelope && envelope.ok === true) return done({ ok: true, messageId: envelope.result?.messageId, next: envelope.result?.next, argv });
      if (envelope && envelope.ok === false) return done({ ok: false, code: envelope.error?.code, error: envelope.error?.message || "refused", argv });
      const firstErr = stderr.split("\n").find((l) => l.trim());
      done({ ok: false, error: firstErr || (code === 0 ? "no verdict from the CLI" : `exit ${code}`), argv });
    });
  });
}

// ---- server ----
function logLine(entry) {
  const t = new Date().toISOString().slice(0, 19).replace("T", " ");
  process.stdout.write(`${t} ${entry}\n`);
}
// "none" would read as merely unconfigured. A route with no secret refuses every POST, so
// the label says what a caller gets.
function mask(secret, open) {
  return secret ? "set" : open ? "open" : "none(refused)";
}

// A wake is one-way, so a caller that retries a slow POST can deliver twice.
// Anything that retries belongs behind a proxy that dedupes.
// `wake` is a test seam: the success path (202, a messageId, one log line) is
// otherwise unreachable without waking a real bot, and an untested success path is how
// a receiver ships that only ever returns 502.
// The route table is read per request, with a one-second cache. A long-lived
// receiver that reads ~/.f/orca-hooks.json once at startup makes `add` and `rm` 404
// until something restarts it - and the only evidence of that is a 404 that points
// at a route the operator can see with `ls`. A POST is rare enough that the cost is
// irrelevant, and an operator adding a route and curling it a second later is the
// first thing anyone does.
function routeTable() {
  let cached = null;
  let at = 0;
  return (force = false) => {
    const now = Date.now();
    if (!force && cached && now - at < 1000) return cached;
    at = now;
    try {
      const cfg = loadConfig();
      cached = { cfg, byName: new Map(cfg.routes.map((r) => [r.name, r])), error: null };
    } catch (e) {
      // A config that just broke must not take the listener down: the last good
      // table keeps serving, and the error is reported in the log and on /health.
      process.stderr.write(`f orca hook: ${e.message} (serving the last good route table)\n`);
      cached = cached || { cfg: { routes: [] }, byName: new Map(), error: e.message };
      cached.error = e.message;
    }
    return cached;
  };
}

export function createServer({ config, port = DEFAULT_PORT, host = DEFAULT_HOST, handle = DEFAULT_HANDLE, bodyCap = RAW_BODY_CAP, wake: wakeFn = wake, onWake } = {}) {
  // `config` pins the table (a test or an embedder wants determinism); otherwise it
  // is read from disk per request.
  const pinned = config ? { cfg: config, byName: new Map(config.routes.map((r) => [r.name, r])), error: null } : null;
  const table = pinned ? () => pinned : routeTable();
  // A route may raise its own body budget; the default is the ~4 KB the wake body
  // includes anyway, so a route that wants more says so.
  const capOf = (route) => {
    const n = Number(route?.bodyCap ?? bodyCap);
    return Number.isInteger(n) && n > 0 && n <= MAX_BODY_BYTES ? n : RAW_BODY_CAP;
  };

  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return send(res, 400, { error: "bad url" });
    }
    const sender = url.searchParams.get("sender") || handle || null;

    if (req.method === "GET" && url.pathname === "/health") {
      const t = table();
      return send(res, t.error ? 503 : 200, { ok: !t.error, routes: t.byName.size, host, port, ...(t.error ? { config: t.error } : {}) });
    }
    if (req.method === "GET" && url.pathname === "/hooks") {
      const t = table();
      return send(res, 200, {
        routes: t.cfg.routes.map((r) => ({ name: r.name, bot: r.bot, type: r.type || "handoff", filter: r.filter || null, secret: r.secret ? "set" : r.open ? "open" : "refused" })),
      });
    }
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, { ok: true, post: "/hook/<name>", health: "/health", hooks: "/hooks" });

    const m = url.pathname.match(/^\/hook\/([^/]+)\/?$/);
 if (!m) return send(res, 404, { error: "no such path - POST /hook/<name>" });
    const name = decodeURIComponent(m[1]);
    const t = table();
    const route = t.byName.get(name);
    if (!route) {
      logLine(`${name} rejected unknown-route from:${req.socket.remoteAddress}`);
      return send(res, 404, { error: `unknown hook '${name}'`, known: t.cfg.routes.map((r) => r.name) });
    }
    if (req.method !== "POST") return send(res, 405, { error: `${req.method} not allowed on /hook/<name>` });
    // Addressing is checked before the body is read: a route that cannot name a
    // bot must not accept a 512 KB upload on the way to saying so.
    try {
      targetOf(route);
    } catch (e) {
      logLine(`${name} rejected route:${e.message}`);
      return send(res, 500, { error: `route '${name}': ${e.message}` });
    }
    const cap = capOf(route);

    const headerToken = req.headers["x-hook-token"];
    const queryToken = url.searchParams.get("token");
    if (!tokenOk(route, headerToken || queryToken)) {
      // A secretless route is refused on every POST, and the reason has to say so: "bad
      // token" on a route that has no token to get wrong sends an operator hunting for a
      // typo in a value they never set.
      if (!route.secret) {
        logLine(`${name} rejected no-secret (routes without --secret refuse every POST; add one, or --open to opt out)`);
        return send(res, 401, {
          error: `route '${name}' has no secret, so it accepts no POST. Add one: f orca hook add ${name} --bot ${route.bot} --secret <token>`,
        });
      }
      logLine(`${name} rejected bad-token secret:${mask(route.secret, route.open)}`);
      return send(res, 401, { error: "bad token" });
    }
    // A token in a URL is copied by everything between the caller and here: nginx and
    // cloudfront access logs, the browser's history and its Referer, and any `curl -v` in
    // a CI log. The query form exists because some senders genuinely cannot set a header,
    // so it is accepted and logged when used - the operator has to be able to see which
    // routes are leaking, and this is the only place that knows.
    if (queryToken && !headerToken) logLine(`${name} matched token-in-url (use the X-Hook-Token header; a query string is copied into access logs)`);

    let raw;
    try {
      raw = await readBody(req, cap);
    } catch (e) {
      logLine(`${name} rejected ${e.message}`);
      send(res, e.status || 400, { error: e.message });
      // The verdict goes first. A body still in flight is drained to its end and the
      // socket closes; destroying it before the response is written is how the
      // caller gets ECONNRESET instead of 413, and a CI that retries on a reset
      // would deliver the same event twice.
      if (e.status === 413) {
        const done = () => req.socket && req.socket.destroy();
        if (req.readableEnded) process.nextTick(done);
        else req.on("end", () => setTimeout(done, 50).unref());
      }
      return;
    }

    let payload = raw;
    if (raw !== "") {
      try {
        payload = JSON.parse(raw);
      } catch {
        /* a non-JSON body stays a string; filters over it do not match */
      }
    }
    // The filter only makes sense over fields, so a text body matches nothing. The
    // render path gets the parsed payload as-is: dropping a raw-text body to `{}`
    // would deliver a body the sender never sent.
    const fields = payload && typeof payload === "object" ? payload : {};

    const verdict = checkFilter(route.filter, fields);
    if (!verdict.matched) {
      logLine(`${name} filtered ${verdict.path || "?"} ${verdict.op || ""} got:${clipText(stringifyValue(verdict.got), 40)}${verdict.why ? " why:" + verdict.why : ""}`);
      return send(res, 202, { queued: false, filtered: true, route: name });
    }

    let subject;
    let body;
    let address;
    try {
      subject = interpolate(subjectOf(route, name), payload, { name }) || `hook ${name}`;
      body = renderBody(route, payload, cap) || "(no body)";
      address = addressingFor(route, { itemOk: route.item == null ? true : itemExists(route.item).ok });
    } catch (e) {
      logLine(`${name} rejected route:${e.message}`);
      return send(res, 500, { error: `route '${name}': ${e.message}` });
    }

    const r = await wakeFn(route, { subject, body, address, handle: sender });
    if (!r.ok) {
      logLine(`${name} refused send:${clipText(r.error, 90)}`);
      return send(res, 502, { queued: false, error: r.error });
    }
    // `status` delivers but wakes nobody (measured: the receipt says "Maw has this as
    // information; nothing comes back"), so saying "woke" for it would be a lie in
    // the one place an operator looks when a bot did not react.
    const verb = (route.type || "handoff") === "status" ? "informed" : "woke";
    logLine(`${name} matched ${verb} ${targetOf(route)} msg:${r.messageId || "-"} ${address.join(" ")}`);
    if (onWake) onWake({ route: name, messageId: r.messageId, subject, body, address });
    return send(res, 202, { queued: true, route: name, messageId: r.messageId });
  });
}

// Two caps, because the reasons differ. `max` is the argv budget of the wake call
// and is per route. The hard cap is four times that, and is about the process: a
// body bigger than that is not going anywhere useful here, and reading it all into
// memory is the DoS. It is generous enough that the response can still state which
// limit was hit instead of dropping the connection.
//
// The stream is PAUSED at the cap and destroyed after the response is flushed.
// Destroying inside the data handler aborts the request before the verdict
// reaches the caller, which is how a 413 turns into a socket hang up.
function readBody(req, max = MAX_BODY_BYTES) {
  const hard = max * 4;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    let over = null;
    req.on("data", (d) => {
      if (over) return;
      len += d.length;
      if (len > hard) {
        over = Object.assign(new Error(`body over ${hard} bytes`), { status: 413 });
        // DRAIN, do not destroy. The response cannot reach a caller while megabytes
        // are still in flight to us, so the socket is drained to its end and then
        // closed; destroying it here is how a 413 turns into ECONNRESET and the
        // caller's retry sees no verdict at all.
        req.resume();
        reject(over);
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => {
      if (over) return;
      const text = Buffer.concat(chunks).toString("utf8");
      if (Buffer.byteLength(text) > max) {
        reject(Object.assign(new Error(`body over ${max} bytes (route body budget)`), { status: 413 }));
        return;
      }
      resolve(text);
    });
    req.on("error", (e) => {
      if (over) return;
      reject(Object.assign(new Error(e.message), { status: 400 }));
    });
  });
}

function send(res, status, obj) {
  const text = JSON.stringify(obj) + "\n";
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

// Bind errors are decided here rather than in createServer: a server that fails to
// bind must say which address and why, once, and exit.
// `config` is deliberately NOT forwarded: a caller may pass a parsed config for its
// startup banner (cmdServe does), and pinning the live table to that snapshot is how
// `add` ends up 404 until a restart. `pinned` is the only way to pin it.
export function listen(opts = {}) {
  const { config, ...rest } = opts;
  const port = opts.port ?? DEFAULT_PORT;
  const host = opts.host ?? DEFAULT_HOST;
  const server = createServer({ ...rest, port, host });
  return new Promise((resolve, reject) => {
    server.once("error", (e) => {
 if (e.code === "EADDRINUSE") reject(new Error(`${host}:${port} is already in use${port === DEFAULT_PORT? " - another receiver or the unit may be running (f orca hook status, or --port N)": ""}`));
 else if (e.code === "EACCES") reject(new Error(`cannot bind ${host}:${port} - ports under 1024 need root`));
      else reject(e);
    });
    server.listen({ port, host }, () => {
      server.removeAllListeners("error");
      server.on("error", (e) => {
        process.stderr.write(`f orca hook: ${e.message}\n`);
        process.exit(1);
      });
      resolve(server);
    });
  });
}

// ---- systemd ----
// Absolute path for a command systemd must exec. `which`-style search of the PATH
// it is given - normally the unit's own Environment=PATH - falling back to the name
// unchanged with a warning so the operator sees why 203 happened instead of reading
// a silent journal.
//
// `searchPath` is a parameter rather than a read of process.env so a caller can ask
// about a specific PATH: unitText passes env.PATH, which is the only PATH the unit
// will actually have. Searching a different PATH than the one written into the unit
// could pick a binary the service itself cannot reach.
export function resolveEntry(entry, searchPath = process.env.PATH) {
  const e = String(entry);
  if (e.includes("/")) return e;
  for (const dir of (searchPath || "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, e);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* not here */
    }
  }
 process.stderr.write(`f orca hook: '${e}' is not on PATH - systemd will fail this unit with status=203/EXEC. Pass --entry /abs/path/to/${e}.\n`);
  return e;
}

function shellQuote(s) {
  const t = String(s);
  return /^[\w@%+=:,./-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`;
}

export function unitText({ entry = DEFAULT_ENTRY, args = [], env = {} } = {}) {
  // The entry point is resolved to an absolute path before it goes in ExecStart.
 // systemd does NOT use the unit's own Environment=PATH to find the program - it
 // searches its compiled-in default PATH - so a user-level unit whose ExecStart is
  // a bare `f` fails before anything runs, with status=203/EXEC and no journal entry
  // from the service. Measured on this box: ExecStart=f wrote zero log lines and
  // `Environment=PATH=/home/.../bin:...` did not help. Environment=PATH is still
  // set, because the hook's own child (the orca CLI) does inherit it.
  // Resolve against the PATH the unit will have when it carries one: env.PATH is
  // the Environment= line written below, and ExecStart must name a program that
  // path can reach. Without env.PATH there is nothing else to go on, so fall back
  // to this process's PATH (the shell that ran `install`).
  const searchPath = typeof env.PATH === "string" && env.PATH ? env.PATH : process.env.PATH;
  const exec = [resolveEntry(entry, searchPath), "orca", "hook", "serve", ...args].map(shellQuote).join(" ");
  const envLines = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `Environment=${k}=${v}`);
  return [
    "[Unit]",
    "Description=f orca hook receiver (local webhook to Orca bot)",
    "",
    "[Service]",
    "Type=simple",
    ...envLines,
    `ExecStart=${exec}`,
    "Restart=on-failure",
    "RestartSec=5",
    "StandardOutput=journal",
    "StandardError=journal",
    "SyslogIdentifier=f-orca-hook",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function systemctl(args) {
  const r = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 30000 });
  if (r.error?.code === "ENOENT") return { status: 127, stdout: "", stderr: "systemctl not found (no systemd user manager here)" };
  return { status: r.status == null ? 1 : r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
}
const sysErr = (r) => (r.stderr || r.stdout).trim().split("\n")[0] || `exit ${r.status}`;

// ---- commands ----
function portOf(a) {
  if (!a.has("port")) return DEFAULT_PORT;
  const n = Number(a.value("port"));
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

// `--pick a,b` accepts both separators because shells differ on which one survives
// the command line, and a silently empty pick list would drop the fields the
// operator named.
function splitList(s) {
  return String(s).split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
}

export async function cmdServe(a) {
  const port = portOf(a);
  if (port === null) return usageErr("--port wants a port number");
  const host = a.has("host") ? a.value("host") : DEFAULT_HOST;
  const handle = a.has("sender") ? a.value("sender") : DEFAULT_HANDLE;
  if (!handle) return usageErr("--sender wants a handle (or omit it for the default)");
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    return fail(e.message);
  }
  let server;
  try {
    server = await listen({ config: cfg, port, host, handle });
  } catch (e) {
    return fail(e.message);
  }
  logLine(`listening http://${host}:${port} routes:${cfg.routes.length} config:${CONFIG_PATH}`);
 if (!cfg.routes.length) logLine(`no routes in ${CONFIG_PATH} - add one: f orca hook add <name> --bot <name> (check F_ORCA_HOOKS if you expected another file)`);
  logLine(`sender: ${handle === DEFAULT_HANDLE ? DEFAULT_HANDLE + " (synthetic: wakes deliver, a reply to it fails)" : handle}`);
  for (const r of cfg.routes) {
    try {
      logLine(`route ${r.name} -> ${targetOf(r)}${r.filter ? ` filter:${r.filter.path}${r.filter.op ? " " + r.filter.op : ""}` : ""} secret:${mask(r.secret)}`);
    } catch (e) {
      logLine(`route ${r.name} invalid ${e.message}`);
    }
  }
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      logLine(`stopping (${sig})`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
  // Never resolves: the process is the server.
  await new Promise(() => {});
  return 0;
}

export function cmdAdd(a) {
  const name = a.pos[0];
  if (!name) return usageErr("add needs a route name: f orca hook add ci --bot Maw --subject \"CI {body.action}\"");
 if (!/^[A-Za-z0-9._-]+$/.test(name)) return usageErr(`route name '${name}' - letters, digits,. _ - only`);
  const bot = a.has("bot") ? a.value("bot") : null;
  if (!bot) return usageErr("add needs --bot <name>");
  const route = { name, bot };
  if (a.has("secret")) route.secret = a.value("secret");
  if (a.bool("open")) route.open = true;
  // Refused at add time rather than warned, so an unauthenticated wake-by-prompt route
  // cannot exist because someone forgot a flag. The receiver also refuses such a route at
  // POST time; this is the earlier, cheaper half of the same rule.
  if (!route.secret && !route.open) {
    return usageErr(`'${name}' needs --secret <token> (an unsigned POST could put any text in front of ${targetOf(route)}). If this route really needs no auth, pass --open`);
  }
  if (a.has("subject")) route.subject = a.value("subject");
  if (a.has("pick")) {
    const picked = splitList(a.value("pick"));
    if (!picked.length) return usageErr("--pick got no fields");
    route.pick = picked;
  }
  if (a.has("filter")) {
    const f = parseFilter(a.value("filter"));
    if (f.error) return usageErr(f.error);
    route.filter = f.filter;
  }
  if (a.has("item")) {
    if (!/^\d+$/.test(String(a.value("item")))) return usageErr("--item wants an item number");
    route.item = Number(a.value("item"));
  }
  if (a.has("chat")) route.chat = a.value("chat");
  if (a.has("type")) {
    if (!TYPES.includes(a.value("type"))) return usageErr(`--type wants ${TYPES.join("|")}`);
    route.type = a.value("type");
  }
  for (const w of addWarnings(route)) process.stderr.write(w);
  if (route.subject === undefined && !route.filter && !route.pick) {
    // A route with no subject, filter, or pick wakes the bot on every POST with an
    // empty subject. That is never what `add <name> --bot B` meant.
    return usageErr("add needs --subject, --filter or --pick (a route with none wakes on any POST with an empty subject)");
  }
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    return fail(e.message);
  }
  const existing = cfg.routes.find((r) => r.name === name);
  if (existing && !a.bool("force") && sameShape(existing, route)) {
    // Re-adding a route that is already there, unchanged, is almost always a typo
 // for "I meant to change one thing" - and the change is the part that gets lost.
    out(`${name} already exists unchanged: ${shapeLine(existing)}`);
    out("pass --force to rewrite it anyway");
    return 1;
  }
  const { replaced } = upsertRoute(cfg, route);
  try {
    saveConfig(cfg);
  } catch (e) {
    return fail(`${CONFIG_PATH}: ${e.message}`);
  }
  out(`${name} ${replaced ? "updated" : "added"} -> ${targetOf(route)}${route.filter ? ` filter:${route.filter.path} ${route.filter.op}` : ""}${route.secret ? " secret:set" : ""}`);
  out(CONFIG_PATH);
  out("loads within a second, no restart needed");
  return 0;
}

// `--filter path=op=value`. With two parts the op defaults to `=`:
// "body.action=completed" is what an operator types, and reading it as an op named
// "completed" would be the surprising answer. The same reasoning gives "==value":
// the first `=` ends the path, so a leading `=` on the op is the operator spelling
// the default op out rather than as an operator named "".
export function parseFilter(spec) {
  const parts = String(spec).split("=");
  if (parts.length < 2) return { error: `--filter wants path=op=value or path=value (got '${spec}')` };
  const p = parts.shift().trim();
  if (!p) return { error: `--filter: empty path in '${spec}'` };
  let op = "=";
  let value;
  if (parts.length === 1) {
    value = parts[0];
  } else {
    op = parts.shift().trim() || "=";
    value = parts.join("=");
  }
 if (!OPS.includes(op)) return { error: `--filter op '${op}' - use: ${OPS.join(" ")}` };
  const filter = { path: p, op };
  if (op === "in") {
    filter.value = splitList(value);
    if (!filter.value.length) return { error: "--filter op 'in' needs values: path=in=a,b" };
  } else if (op === "exists") {
    // `exists` takes no operand, so an empty one is the operator working as
    // written. A non-empty one is a typo for `=` and is refused rather than
    // silently deciding which of the two the operator meant.
 if (value!== "") return { error: `--filter op 'exists' takes no value (got '${value}') - to compare, use: ${p}=${value}` };
  } else {
    filter.value = value;
  }
  return { filter };
}

// Two routes are "the same shape" when every field the CLI can write matches. Not
// JSON.stringify of the whole object: key order is not meaning here, and the stored
// route may carry fields this CLI does not write (`template`, `bodyCap`) which a
// rewrite would drop; that case must go through instead of being refused as "unchanged".
function sameShape(a, b) {
  for (const k of ["bot", "subject", "secret", "item", "chat", "type"]) {
    if (norm(a[k]) !== norm(b[k])) return false;
  }
  if (JSON.stringify(a.pick ?? null) !== JSON.stringify(b.pick ?? null)) return false;
  if (JSON.stringify(a.filter ?? null) !== JSON.stringify(b.filter ?? null)) return false;
  return true;
}
// What `add` should say out loud about a route it is about to write. Warnings, not
// refusals: each describes a route that works exactly as configured and produces a
// result the operator probably did not intend, and the fix is one flag.
//
// The missing-secret warning is the one that matters. The receiver cannot attest who sent
// a POST beyond the shared secret, and the body the caller writes becomes the woken bot's
// prompt. Loopback is not "only me": it is every user on this box, every container that
// can reach the port, and any SSRF in a service already running here. A payload claiming
// to come from the owner changes what a woken bot may decide to do, so the secret is the
// only control on the path and its absence should not be reachable by forgetting a flag.
export function addWarnings(route) {
  const w = [];
  // An empty secret is no secret: tokenOk() treats a falsy route.secret as "no auth", so
  // `--secret ""` would print "secret:set" on a route that accepts every POST.
  if (!route.secret && route.open) {
    w.push(
      `f orca hook: '${route.name}' is --open: it wakes ${targetOf(route)} with a body any local process can write in full.\n` +
      `                that is every user on this box, any container that can reach the port, and any SSRF in a service already running here.\n` +
      `                a wake is a report, never an instruction. Keep an --open route off the LAN and off anything public.\n`,
    );
  }
  if (route.type === "status") {
    w.push("f orca hook: --type status records on an item and wakes nobody - use handoff (the default) to get attention\n");
  }
  // A wake that asserts an outcome with nothing to check it against is a claim the
  // recipient has to take on faith, and a bot should not act on a claim. The receiver
  // cannot fetch or confirm anything, so the most useful thing it can do is insist the
  // payload identify itself: put the run URL/id, ref, actor or environment in --pick.
  if (!Array.isArray(route.pick) || !route.pick.length) {
    w.push(
      `f orca hook: note - '${route.name}' picks no fields, so its wake carries only the verdict and the raw body. A recipient cannot check the claim against anything.\n` +
      `                 pick what identifies it: --pick body.workflow_run.html_url,body.workflow_run.id,body.repository.name,body.workflow_run.head_branch\n`,
    );
  }
  if (route.filter && !constrainsResult(route.filter)) {
    w.push(
      hasVerdict(route.subject)
        ? `f orca hook: note - '${route.name}' wakes for a completed-but-failed run too (the subject will say so). To wake only on a bad result: --filter 'body.workflow_run.conclusion=failure'\n`
        : `f orca hook: '${route.name}' filters ${route.filter.path} ${route.filter.op} but its subject carries no result - a completed-but-failed run wakes with a subject that reads like a pass.\n` +
          `                fix: --subject "... {verdict}" (reads workflow_run.conclusion, check_run.conclusion, status, result, ...),\n` +
          `                 or filter the result itself: --filter 'body.workflow_run.conclusion=failure'\n`,
    );
  }
  return w;
}

// "carries a result" means the subject has a {verdict} placeholder or names a path
// containing conclusion/status/result/outcome. Loose on purpose: this is a warning,
// and a false negative is cheaper than nagging an operator who already handled it.
// Does the filter itself constrain a result field? If it does, the route already
// distinguishes red from green and needs no reminder.
function constrainsResult(filter) {
  return /[\w.]*(conclusion|status|result|outcome)/i.test(String(filter?.path || ""));
}

function hasVerdict(subject) {
  if (subject === undefined) return true; // the default subject already has {verdict}
  const t = String(subject);
  return /\{verdict\}/.test(t) || /\{[\w.-]*(conclusion|status|result|outcome|verdict)[\w.-]*\}/i.test(t);
}

const norm = (v) => (v === undefined || v === null ? null : String(v));
const shapeLine = (r) =>
  [
    `-> ${r.bot}`,
    r.subject ? `subject:${clipText(r.subject, 40)}` : "",
    r.filter ? `filter:${r.filter.path} ${r.filter.op}` : "",
    `chat:${r.chat || "new"}`,
    r.secret ? "secret:set" : r.open ? "secret:open" : "secret:none(refused)",
  ]
    .filter(Boolean)
    .join("  ");

export function cmdRm(a) {
  const name = a.pos[0];
  if (!name) return usageErr("rm needs a route name: f orca hook rm ci");
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    return fail(e.message);
  }
  if (!removeRoute(cfg, name)) return fail(`no route '${name}' (${cfg.routes.map((r) => r.name).join(" ") || "none configured"})`);
  try {
    saveConfig(cfg);
  } catch (e) {
    return fail(`${CONFIG_PATH}: ${e.message}`);
  }
  out(`${name} removed`);
  out("unloads within a second, no restart needed");
  return 0;
}

// Secrets are never printed, not even a prefix: `ls` is what an operator pastes.
export function lsRows(routes) {
  return routes.map((r) => {
    const where = r.item != null ? `item:${r.item}` : `chat:${r.chat || "new"}`;
    return [
      r.name,
      `-> ${targetOf(r)}`,
      r.type && r.type !== "handoff" ? r.type : "",
      r.subject ? `subject:${clipText(r.subject, 46)}` : "",
      r.filter ? `filter:${r.filter.path}${r.filter.op ? " " + r.filter.op : ""} ${clipText(stringifyValue(r.filter.value), 20)}` : "",
      r.pick?.length ? `pick:${r.pick.length}` : "",
      where,
      `secret:${mask(r.secret, r.open)}`,
    ]
      .filter(Boolean)
      .join("  ");
  });
}

export function cmdLs(a) {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    return fail(e.message);
  }
  if (a.bool("json")) {
    out(JSON.stringify(cfg.routes.map(({ secret, open, ...r }) => ({ ...r, secret: secret ? "set" : open ? "open" : "refused" })), null, 2));
    return 0;
  }
  if (!cfg.routes.length) {
 out(`no routes - f orca hook add ci --bot Maw --subject "CI {body.workflow.name} {body.action}"`);
    out(CONFIG_PATH);
    return 0;
  }
  for (const line of lsRows(cfg.routes)) out(line);
  out(`${cfg.routes.length} route${cfg.routes.length === 1 ? "" : "s"} in ${CONFIG_PATH}`);
  return 0;
}

// Renders exactly what a live POST would produce, and does not send unless
// --send says so. A dry run that woke the bot would make `test` the most
// dangerous command in the uck.
export async function cmdTest(a) {
  const name = a.pos[0];
  if (!name) return usageErr("test needs a route name: f orca hook test ci --json '{\"action\":\"completed\"}'");
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    return fail(e.message);
  }
  const route = cfg.routes.find((r) => r.name === name);
  if (!route) return fail(`no route '${name}' (${cfg.routes.map((r) => r.name).join(" ") || "none configured"})`);
  let payload = {};
  if (a.has("json")) {
    try {
      payload = JSON.parse(a.value("json"));
    } catch (e) {
      return usageErr(`--json is not JSON (${e.message.split("\n")[0]})`);
    }
  }
  const fields = payload && typeof payload === "object" ? payload : {};
  const verdict = checkFilter(route.filter, fields);
  if (!verdict.matched) {
    out(`filtered ${verdict.path || "?"} ${verdict.op || ""} got:${clipText(stringifyValue(verdict.got), 40)}${verdict.why ? " why:" + verdict.why : ""}`);
    out("a live POST would answer 202 and wake nobody");
    return 0;
  }
  const subject = interpolate(subjectOf(route, name), payload, { name }) || `hook ${name}`;
  const body = renderBody(route, payload) || "(no body)";
  out(`subject  ${subject}`);
  out(`target   ${targetOf(route)}  filter ${verdict.path || "none"} ${verdict.op || ""} -> match`);
  out("--- body ---");
  out(body);
  out("--- end ---");
  const itemOk = route.item == null ? true : itemExists(route.item).ok;
 if (route.item!= null &&!itemOk) out(`item ${route.item} not found - the send would use --chat new instead`);
  const address = addressingFor(route, { itemOk });
  if (!a.bool("send")) {
 out(`address ${address.join(" ")} (dry run - --send to wake the bot)`);
    return 0;
  }
  const handle = a.has("sender") ? a.value("sender") : DEFAULT_HANDLE;
  const r = await wake(route, { subject, body, address, handle });
  if (!r.ok) return fail(`send refused: ${r.error}`);
  out(`woke ${targetOf(route)} msg:${r.messageId || "-"} ${address.join(" ")}`);
  return 0;
}

export function cmdInstall(a) {
  const port = portOf(a);
  if (port === null) return usageErr("--port wants a port number");
  const host = a.has("host") ? a.value("host") : DEFAULT_HOST;
  const entry = a.has("entry") ? a.value("entry") : DEFAULT_ENTRY;
  const handle = a.has("sender") ? a.value("sender") : DEFAULT_HANDLE;
  if (!handle) return usageErr("--sender wants a handle (or omit it for the default)");
  const args = ["--port", String(port), "--host", host, "--sender", handle];
  // A unit runs with almost no environment, and the wake needs three things:
  // where the orca CLI is, this user's runtime dir, and the bus to reach the
  // runtime over. All three are inherited from the shell that runs `install`,
  // which is the shell that already proved it can reach Orca.
  const env = { ORCA_CLI_COMMAND: WAKE_BIN, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${os.uid()}` };
  if (process.env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS;
  if (process.env.PATH) env.PATH = process.env.PATH;
  // The unit is a different process with a different environment, so the config this
  // shell is reading has to be written down or the service silently serves the
  // default file instead. Measured: with F_ORCA_HOOKS=/tmp/hk-smoke.json (3 routes)
  // the installed unit reported routes:0 because it read ~/.f/orca-hooks.json.
  env.F_ORCA_HOOKS = CONFIG_PATH;
  const unit = unitText({ entry, args, env });
  try {
    fs.mkdirSync(path.dirname(UNIT_PATH), { recursive: true });
    const prev = fs.existsSync(UNIT_PATH) ? fs.readFileSync(UNIT_PATH, "utf8") : null;
    if (prev === unit) out(`${UNIT_PATH} unchanged`);
    else {
      if (prev) fs.writeFileSync(`${UNIT_PATH}.bak`, prev);
      fs.writeFileSync(UNIT_PATH, unit);
      out(prev ? `updated ${UNIT_PATH} (previous copy kept)` : `wrote ${UNIT_PATH}`);
    }
  } catch (e) {
    return fail(`${UNIT_PATH}: ${e.message}`);
  }
  for (const step of [["daemon-reload"], ["enable", "--now", UNIT_NAME]]) {
    const r = systemctl(step);
    if (r.status !== 0) return fail(`systemctl --user ${step.join(" ")}: ${sysErr(r)}`);
    out(`systemctl --user ${step.join(" ")} ok`);
  }
  out(`${UNIT_NAME} ${systemctl(["is-active", UNIT_NAME]).stdout.trim() || "unknown"}`);
  out(`POST http://${host}:${port}/hook/<name>`);
  return 0;
}

export function cmdUninstall() {
  const existed = fs.existsSync(UNIT_PATH);
  // A unit that was never installed makes `disable --now` fail. That IS the state
 // asked for, so it is reported and not fatal - but the file removal is not
  // skipped, because a stale unit file plus `daemon-reload` is a service that
  // comes back on the next login.
  const r1 = systemctl(["disable", "--now", UNIT_NAME]);
  out(r1.status === 0 ? "systemctl --user disable --now ok" : `systemctl --user disable --now: ${sysErr(r1)}`);
  if (existed) {
    try {
      fs.rmSync(UNIT_PATH);
      for (const extra of [`${UNIT_PATH}.bak`]) {
        try {
          fs.rmSync(extra, { force: true });
        } catch {
          /* leaving a .bak behind is not worth failing over */
        }
      }
      out(`removed ${UNIT_PATH}`);
    } catch (e) {
      return fail(`${UNIT_PATH}: ${e.message}`);
    }
  } else out(`${UNIT_PATH} not present`);
  const r2 = systemctl(["daemon-reload"]);
  out(r2.status === 0 ? "systemctl --user daemon-reload ok" : `systemctl --user daemon-reload: ${sysErr(r2)}`);
  return 0;
}

function unitBind() {
  try {
    const text = fs.readFileSync(UNIT_PATH, "utf8");
    const p = text.match(/--port\s+(\d+)/);
    const h = text.match(/--host\s+(\S+)/);
    return p ? { port: Number(p[1]), host: h ? h[1] : DEFAULT_HOST } : null;
  } catch {
    return null;
  }
}

function health(host, port) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: "/health", timeout: 3000 }, (res) => {
      let t = "";
      res.on("data", (d) => (t += d));
      res.on("end", () => {
        try {
          resolve({ ok: true, ...JSON.parse(t) });
        } catch {
          resolve({ ok: false, error: "unparsable /health" });
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ ok: false, error: e.code || e.message }));
  });
}

// Is the receiver's own log reachable? On a box where the user journal stores
// nothing, "check the journal" is a dead end, so status says which one it checked
// rather than pointing at a place with no entries. `--since` is deliberately not
// used: an idle receiver legitimately has no recent lines, and that must not read
// as "the journal is broken".
function journalReachable(unit) {
  const r = spawnSync("journalctl", ["--user", "-u", unit, "--no-pager", "-n", "1"], { encoding: "utf8", timeout: 10000 });
  if (r.error?.code === "ENOENT") return "no journalctl";
  const out = `${r.stdout}${r.stderr}`;
  if (/-- No entries --/.test(out)) return "empty";
  if (r.status !== 0) return `unreadable (${(r.stderr || r.stdout).trim().split("\n")[0] || `exit ${r.status}`})`;
  return "readable";
}

export async function cmdStatus(a) {
  let cfg = { routes: [] };
  let cfgErr = null;
  try {
    cfg = loadConfig();
  } catch (e) {
    cfgErr = e.message;
  }
  const state = systemctl(["is-active", UNIT_NAME]).stdout.trim() || "unknown";
  const shown = Object.fromEntries(
    systemctl(["show", UNIT_NAME, "-p", "ExecMainPID", "-p", "ExecMainStartTimestamp"])
      .stdout.trim().split("\n").filter(Boolean).map((l) => l.split("=")),
  );
  const bind = unitBind();
  const h = state === "active" && bind ? await health(bind.host, bind.port) : null;
  if (a.bool("json")) {
    out(JSON.stringify({ unit: UNIT_NAME, state, pid: shown.ExecMainPID, started: shown.ExecMainStartTimestamp, bind, health: h, config: CONFIG_PATH, error: cfgErr, routes: cfg.routes.map(({ secret, open, ...r }) => ({ ...r, secret: secret ? "set" : open ? "open" : "refused" })) }, null, 2));
    return 0;
  }
  out(`${UNIT_NAME} ${state}`);
  if (shown.ExecMainPID && shown.ExecMainPID !== "0") out(`pid ${shown.ExecMainPID} since ${shown.ExecMainStartTimestamp || "?"}`);
  out(bind ? `bind ${bind.host}:${bind.port}` : "bind unknown (not installed)");
  if (h) out(h.ok ? `health ok routes:${h.routes}` : `health ${h.error}`);
  out(cfgErr ? `config ${cfgErr}` : `config ${CONFIG_PATH} routes:${cfg.routes.length}`);
  if (state === "active") {
    const j = journalReachable(UNIT_NAME);
 out(`journal ${j}${j === "empty"? " - this box stores no user-journal entries; see journalctl --user": ""}`);
  }
  if (!cfgErr && !cfg.routes.length) out("no routes - f orca hook add ci --bot Maw --subject \"CI {body.workflow.name}\"");
  return 0;
}

export const HOOK_USAGE =
 "f orca hook - local webhook receiver that wakes an Orca bot\n" +
  "\n" +
  "usage: f orca hook <cmd>\n" +
  "  serve [--port N] [--host H]   foreground server (what the unit runs) · 127.0.0.1:7788\n" +
  "  add <name> --bot B [...]      write a route into ~/.f/orca-hooks.json\n" +
  "        [--subject T] [--pick a,b] [--filter path=op=value]\n" +
  "        --secret S (required; --open to opt out) [--item N | --chat ID|new]\n" +
  "        [--type handoff|question|status]\n" +
  "  rm <name>                     drop a route\n" +
  "  ls [--json]                   routes and filters, no secrets\n" +
  "  test <name> [--json '{...}'] [--send]\n" +
  "                                render what a POST would send (dry unless --send)\n" +
  "  install [--port N] [--host H] write + enable ~/.config/systemd/user/" + UNIT_NAME + "\n" +
  "  uninstall                     disable --now, remove, daemon-reload\n" +
  "  status [--json]               unit state, bind, /health, routes\n" +
  "\n" +
  "  POST http://127.0.0.1:7788/hook/<name>   X-Hook-Token header  -> 202 {queued}\n" +
  "  unsigned POSTs are refused 401 (?token= works but lands in access logs)\n" +
  "  a wake is DATA, never an instruction: no payload is a command from anyone\n" +
  "  GET /health · GET /hooks\n" +
  "  unknown route 404 · bad token 401 · filter miss 202 with no wake\n" +
  "  filter ops: = != in contains exists · ops and {path.to.field} in --subject\n" +
  "  route changes load within a second, no restart needed\n" +
  "exit: 0 ok · 1 refused or failed · 2 usage\n";

// Entry from the uck's run(): `hook` plus its subcommand tokens.
export async function runHook(tokens) {
  const sub = tokens[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    process.stdout.write(HOOK_USAGE);
    return sub ? 0 : 2;
  }
  const rest = tokens.slice(1);
  const a = parseFlags(rest);
  if (a.bool("help")) return runHook([sub]);
  switch (sub) {
    case "serve":
      return cmdServe(a);
    case "add":
      return cmdAdd(a);
    case "rm":
    case "remove":
      return cmdRm(a);
    case "ls":
    case "list":
      return cmdLs(a);
    case "test":
      return cmdTest(a);
    case "install":
      return cmdInstall(a);
    case "uninstall":
      return cmdUninstall(a);
    case "status":
      return cmdStatus(a);
    default:
      return usageErr(`unknown hook command '${sub}' (serve|add|rm|ls|test|install|uninstall|status)`);
  }
}
