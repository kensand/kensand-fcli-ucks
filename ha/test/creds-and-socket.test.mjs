// CONTRACT C0 for `f ha`, plus the bound on its creds-daemon socket.
//
// `f ha` had no tests at all before this file: it was covered by CI's `register()`
// import, a syntax check and reading. Both properties below were changed by the C0
// resolver fix and neither was proven.
//
// PROPERTY 1 — C0, ask don't peek. `resolveHa()` must ASK creds whether the store is
// open. The pre-fix shape read `~/.f/.creds-daemon` first and let `!state` decide
// "locked", which disagreed with `f creds status` whenever the store was unlocked
// with `f creds unlock --permanent` (that form writes no usable `ttl`, so
// `start + ttl*1000 - now` is NaN and the peek answers null). Two directions are
// asserted, because a test in only one direction cannot tell a resolver from a
// stub: creds must be consulted, and the lockfile must NOT be what answers the
// open/closed question when there is somebody to ask.
//
// PROPERTY 2 — the socket bound. `daemonCall()` used to have no timeout and no
// `destroy()`. Against a daemon that accepts the connection and never replies, that
// is not a slow command, it is a process that never exits: an open socket is a
// handle that keeps the event loop alive forever. The bound is asserted in a
// PARENT-OWNED timeout so a regression is a red test rather than a hung suite.
//
// WHY ONE SCENARIO PER CHILD PROCESS. `ha/index.js` fixes the store path at import
// time (`const F = path.join(process.env.HOME ?? "", ".f")`, line 47). Mutating
// `process.env.HOME` after an import therefore does NOT move the resolver — the
// first import pins the path for the whole process and every later "throwaway HOME"
// is silently ignored. Each scenario that needs a store spawns a child with HOME set
// BEFORE the import, which is also what `f` itself does: every uck runs as a fresh
// process. Same lesson `gh/test/creds-permanent-unlock.test.mjs` carries.
//
// SAFETY: every child runs under HOME=$(mktemp -d). Nothing here reads or writes the
// real ~/.f, and no real credential store is opened.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  writePermanentLockfile,
  writeClosedLockfile,
  startWedgeDaemon,
} from "./fixtures/permstore.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");
const MODULE = path.join(HERE, "..", "index.js");

/** Scratch HOME, refusing to run against the real one. */
function tempHome() {
  const home = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  assert.ok(home, "mktemp -d failed — refusing to run these tests against the real HOME");
  assert.notEqual(
    path.resolve(home),
    path.resolve(process.env.HOME ?? ""),
    "scratch HOME must not be the real HOME",
  );
  assert.ok(!path.resolve(home).startsWith(path.join(path.resolve(process.env.HOME ?? ""), ".f") + path.sep));
  return home;
}

/**
 * Run `body` (an async expression, `resolveHa` and `HOME` in scope) in a child whose
 * HOME is the scratch store BEFORE the module is imported, and return its JSON
 * stdout. `lockfile` is included so a failure prints the state beside the verdict.
 */
function inChildStore(home, body, extraEnv = {}) {
  const script = [
    `const { resolveHa } = await import(${JSON.stringify(MODULE)});`,
    "let __out;",
    `await (async () => { __out = await (${body})({ resolveHa, HOME: process.env.HOME }); })();`,
    "process.stdout.write(JSON.stringify(__out));",
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ...extraEnv },
    timeout: 25000,
  });
  const context = `stderr: ${r.stderr}\nstdout: ${r.stdout}\nsignal: ${r.signal} status: ${r.status}`;
  assert.equal(r.status, 0, `child failed (status ${r.status}, signal ${r.signal})\n${context}`);
  return { result: JSON.parse(r.stdout), context };
}

// ---------------------------------------------------------------------------
// PROPERTY 1 — C0: a locked or absent store produces an ask, not a silent peek
// ---------------------------------------------------------------------------

test("C0 ORDER: resolveHa asks credsApi before it is allowed to consult the lockfile", () => {
  // Static ordering check, the same shape gh's test uses. A peek-first
  // implementation can still pass a naive "does it return the token" test, because
  // on a box whose lockfile has a finite ttl the peek succeeds — the ORDERING is the
  // contract, not the happy-path value.
  const start = SRC.indexOf("async function resolveHa(");
  assert.ok(start > -1, "resolveHa() not found — renamed?");
  const body = SRC.slice(start, SRC.indexOf("\nfunction ", start + 1));
  assert.ok(body.length > 200, `resolveHa() body slice is ${body.length} chars — the terminator moved?`);
  const apiAt = body.search(/credsApi\.resolveCred/);
  const peekAt = body.search(/credsUnlocked\(\)/);
  assert.ok(apiAt > -1, "resolveHa never asks credsApi.resolveCred (CONTRACT C0)");
  if (peekAt > -1) {
    assert.ok(
      apiAt < peekAt,
      "resolveHa consults the lockfile before credsApi — peek-first is the C0 split-brain",
    );
  }
});

test("C0 DIRECTION A: a locked store is reported because creds was ASKED, not peeked", () => {
  // The scratch store has NO .creds-daemon at all. A peek-first resolver would have
  // nothing to read and still say "locked" for the right wrong reason, so the load
  // assertion here is `asked > 0`: creds was actually consulted.
  const home = tempHome();
  try {
    assert.equal(
      fs.existsSync(path.join(home, ".f", ".creds-daemon")),
      false,
      "fixture must have no lockfile, or 'asked vs peeked' is not what this test measures",
    );
    const { result } = inChildStore(home, `async ({ resolveHa }) => {
      const asked = [];
      const credsApi = { resolveCred: async ({ names }) => { asked.push(...names); return { token: null, reason: "locked" }; } };
      const ha = await resolveHa("http://home.local:8123", null, credsApi);
      return { reason: ha.reason, locked: ha.locked, asked: asked.length, askedNames: asked };
    }`);
    assert.ok(result.asked > 0, `creds was never asked (asked=${result.asked}) — that is peek-first`);
    assert.equal(result.locked, true, "creds said locked, so ha must say locked");
    assert.equal(result.reason, "locked", `reason must come from creds, got ${JSON.stringify(result)}`);
    assert.ok(
      result.askedNames.includes("ha"),
      `must look up the combined 'ha' cred; asked ${JSON.stringify(result.askedNames)}`,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("C0 DIRECTION B: a permanent unlock the lockfile cannot see is NOT reported locked", () => {
  // The split-brain made executable. `f creds unlock --permanent` writes the
  // lockfile with no usable ttl, so the old ttl arithmetic is NaN and a peeking
  // resolver reports "locked" beside a `f creds status` that says "unlocked".
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    assert.equal(
      Number.isFinite(lockfile.start + lockfile.ttl * 1000 - Date.now()),
      false,
      "the fixture's ttl arithmetic must be NaN, or there is no disagreement to detect",
    );
    const { result } = inChildStore(home, `async ({ resolveHa }) => {
      const asked = [];
      const credsApi = { resolveCred: async ({ names }) => { asked.push(...names); return { token: "ha_token_from_creds", src: \`creds:\${names[0]}\` }; } };
      const ha = await resolveHa("http://home.local:8123", null, credsApi);
      return { reason: ha.reason, locked: ha.locked, src: ha.src, asked: asked.length };
    }`);
    assert.notEqual(result.locked, true, "a permanently unlocked store must not read as locked");
    assert.equal(result.src, "creds:ha", `creds answered, so provenance must be creds, got ${result.src}`);
    assert.ok(result.asked > 0, "creds was never asked — that is peek-first");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("C0 SANITY: the OLD peek-first predicate still goes wrong on the same fixture", () => {
  // The test that stops the suite being satisfied by prose. It re-runs the pre-fix
  // predicate VERBATIM against the fixture above and requires the disagreement to
  // still be reproducible: if this passes, the fixture is genuinely the broken state
  // and the three tests above are genuinely about something.
  const home = tempHome();
  try {
    writePermanentLockfile(home);
    const child = [
      'const fs = require("fs"), path = require("path");',
      'const lf = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".f", ".creds-daemon"), "utf8"));',
      "// The pre-fix predicate, as it stood in the old credsUnlocked():",
      'const peek = (!lf || !lf.pid || !lf.start || !lf.ttl) ? null',
      "  : (lf.start + lf.ttl * 1000 - Date.now() > 0 ? { socket: lf.socket } : null);",
      '// A null peek is what a peek-first resolveHa turned into reason "locked":',
      'const reported = peek ? "unlocked" : "creds are locked";',
      "// What the store itself says when asked (f creds status / resolveCred):",
      'const actual = (lf.permanent === true || lf.ttl == null) ? "unlocked" : "locked";',
      "console.log(JSON.stringify({ reported, actual }));",
    ].join("\n");
    const r = spawnSync(process.execPath, ["-e", child], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
      timeout: 20000,
    });
    assert.equal(r.status, 0, `child failed: ${r.stderr}`);
    const { reported, actual } = JSON.parse(r.stdout.trim());
    assert.equal(reported, "creds are locked", "the peek-first predicate must still be the thing that goes wrong");
    assert.equal(actual, "unlocked", "and the store itself must be open — otherwise there is no disagreement");
    assert.notEqual(reported, actual, "C0 exists to prevent exactly this disagreement");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// PROPERTY 2 — the daemon socket is bounded: it times out and names the dependency
// ---------------------------------------------------------------------------

/**
 * Call the module-internal `daemonCall` without exporting it: lift the REAL function
 * text out of `ha/index.js` and evaluate it in a child. Keeps the public surface
 * unchanged and still exercises the shipped code, not a re-typed copy of it — a
 * re-typed copy is how a guard ends up satisfied by prose.
 *
 * The child is CommonJS (`-e`, no `--input-type=module`): node refuses to run a
 * module body that mixes top-level `await` with `require()`, which is exactly the
 * `ERR_AMBIGUOUS_MODULE_SYNTAX` the first draft of this test hit.
 */
function childCallsDaemonCall(home, body, extraEnv = {}) {
  const script = [
    'const net = require("net"), path = require("path");',
    `const text = ${JSON.stringify(SRC)};`,
    'const start = text.indexOf("function daemonCall(");',
    'if (start < 0) { console.error("daemonCall() not found in ha/index.js"); process.exit(2); }',
    'let depth = 0, end = -1, seen = false;',
    "for (let i = text.indexOf(\"{\", start); i < text.length; i++) {",
    "  if (text[i] === \"{\") { depth++; seen = true; }",
    "  else if (text[i] === \"}\") { depth--; if (seen && depth === 0) { end = i + 1; break; } }",
    "}",
    'if (end < 0) { console.error("could not find the end of daemonCall()"); process.exit(2); }',
    'const fn = new Function("net", "path", "DAEMON_TIMEOUT_MS",',
    '  text.slice(start, end) + "; return daemonCall;")',
    '  (net, path, Number(process.env.F_CREDS_TIMEOUT_MS || 5000));',
    // `body` is an async arrow; it may close over require/net/path, so hand it in
    // through a promise chain rather than a top-level await.
    `Promise.resolve()`,
    `  .then(() => (${body})({ daemonCall: fn, HOME: process.env.HOME, require }))`,
    "  .then((out) => { process.stdout.write(JSON.stringify(out)); })",
    "  .catch((e) => { console.error(String(e && e.stack || e)); process.exit(3); });",
  ].join("\n");
  return spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ...extraEnv },
    timeout: 30000,
  });
}

test("socket bound: an unresponsive creds daemon times out instead of hanging", async () => {
  // A parent-owned hard deadline: a regression here must report FAIL, not hang the
  // runner until CI's 120s suite timeout turns three properties into one opaque
  // "SUITE TIMEOUT".
  const home = tempHome();
  const socketPath = path.join(home, ".f", ".creds.sock");
  fs.mkdirSync(path.join(home, ".f"), { recursive: true });
  const wedge = startWedgeDaemon(socketPath);
  await wedge.ready;
  const t0 = Date.now();
  try {
    const r = childCallsDaemonCall(
      home,
      `async ({ daemonCall }) => {
        try {
          const v = await daemonCall({ op: "get", name: "ha-token" }, process.env.__SOCK, 1500);
          return { settled: "resolve", value: v };
        } catch (e) {
          return { settled: "reject", message: e.message };
        }
      }`,
      { __SOCK: socketPath, F_CREDS_TIMEOUT_MS: "1500" },
    );
    const elapsed = Date.now() - t0;
    assert.equal(
      r.status,
      0,
      `child failed (status ${r.status}, signal ${r.signal})\nstderr: ${r.stderr}\nstdout: ${r.stdout}`,
    );
    const out = JSON.parse(r.stdout);
    assert.equal(
      out.settled,
      "reject",
      `a daemon that never replies must reject, not resolve — got ${JSON.stringify(out)}`,
    );
    // The message must name the dependency that was unreachable, not just "error".
    assert.match(out.message, /creds daemon/, `failure must name the dependency: ${out.message}`);
    assert.match(out.message, /did not answer in 1500ms/, `failure must name the bound: ${out.message}`);
    assert.ok(
      out.message.includes(socketPath),
      `failure must name the socket it could not reach (${socketPath}): ${out.message}`,
    );
    // Hard bound: well under both the 25s child ceiling and the 120s suite ceiling.
    assert.ok(elapsed < 15000, `took ${elapsed}ms — the bound is not enforced, a hang is a failure`);
  } finally {
    wedge.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("socket bound: the timeout must not be what keeps the event loop alive", async () => {
  // The other half of the fix. `timer.unref()` matters because an un-unref'd timer
  // holds the loop open: the command would print its answer and then never exit, so
  // a wrapper script waiting on it waits forever. Exit status 0 with no wall-clock
  // budget burned is what "the process can end on its own" looks like here.
  const home = tempHome();
  const socketPath = path.join(home, ".f", ".creds.sock");
  fs.mkdirSync(path.join(home, ".f"), { recursive: true });
  const wedge = startWedgeDaemon(socketPath);
  await wedge.ready;
  const t0 = Date.now();
  try {
    const script = [
      'const net = require("net"), path = require("path");',
      `const text = ${JSON.stringify(SRC)};`,
      'const start = text.indexOf("function daemonCall(");',
      'let depth = 0, end = -1, seen = false;',
      "for (let i = text.indexOf(\"{\", start); i < text.length; i++) {",
      "  if (text[i] === \"{\") { depth++; seen = true; }",
      "  else if (text[i] === \"}\") { depth--; if (seen && depth === 0) { end = i + 1; break; } }",
      "}",
      "const fn = new Function(\"net\", \"path\", \"DAEMON_TIMEOUT_MS\",",
      "  text.slice(start, end) + \"; return daemonCall;\")(net, path, 800);",
      '// After the bound fires, NOTHING may be left holding the loop open.',
      "fn({ op: \"get\", name: \"ha-token\" }, process.env.__SOCK, 800)",
      '  .then(() => process.exit(9))',
      '  .catch(() => { process.stdout.write("rejected"); });',
    ].join("\n");
    const r = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, __SOCK: socketPath },
      // No 8s of extra waiting is allowed: if a handle or a timer were still live,
      // this is the assertion that goes red rather than the suite going quiet.
      timeout: 8000,
    });
    const elapsed = Date.now() - t0;
    assert.equal(r.signal, null, `child was killed by ${r.signal} after ${elapsed}ms — it never exited on its own: ${r.stderr}`);
    assert.equal(r.status, 0, `expected a clean exit 0 after the bound fired, got status ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, "rejected");
    assert.ok(elapsed < 6000, `exit took ${elapsed}ms — something outlived the timeout`);
  } finally {
    wedge.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("socket bound: a closed store is not silently peeked at over the socket", () => {
  // The peek path itself, made explicit. With no credsApi the lockfile is the only
  // interface there is — that is the ONE sanctioned peek. This pins that when the
  // store is closed (dead pid, no socket) resolveHa does not wander into a socket
  // read that would hang or silently succeed.
  const home = tempHome();
  try {
    const closed = writeClosedLockfile(home);
    assert.equal(closed.socketExists, false, "fixture must have no daemon socket, or this is not a closed store");
    const { result } = inChildStore(home, `async ({ resolveHa }) => {
      const t0 = Date.now();
      const ha = await resolveHa("http://home.local:8123", null, null);
      return { reason: ha.reason, locked: ha.locked, ms: Date.now() - t0 };
    }`);
    // Bounded and explicit: it answered, and it did not hang on a socket that
    // does not exist.
    assert.ok(result.ms < 5000, `closed-store resolution took ${result.ms}ms — a socket read is being attempted`);
    assert.notEqual(result.reason, undefined, "must report a reason rather than silently proceeding");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
