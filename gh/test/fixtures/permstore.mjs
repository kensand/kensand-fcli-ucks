// A THROWAWAY creds store that is permanently unlocked, for the C0 tests.
//
// Why a fixture and not the live store: on the box this was written on,
// ~/.f/.creds-daemon is `{"ttl":604800,"permanent":false}`, so the permanent-unlock
// case that breaks these resolvers does not exist there. Asserting against the live
// store would therefore prove nothing either way. The fixture MAKES the state and
// the tests read the disagreement off the answers.
//
// Shape of a permanent unlock, per `f creds unlock --permanent` (creds SKILL.md:
// "permanent file-based unlock: no expiry"). The lockfile keeps pid/socket and has
// NO usable ttl — that is the whole defect: `start + ttl*1000` is NaN.
//
// SAFETY: every caller must run under HOME=<mktemp -d>. This module never writes
// outside $HOME/.f, and the daemon it starts binds a socket inside that same dir.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";

/** Write a permanent-unlock .creds-daemon whose pid is this live test process. */
export function writePermanentLockfile(home = process.env.HOME) {
  const dir = path.join(home, ".f");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, ".creds-daemon");
  const lf = {
    pid: process.pid,           // alive, so the liveness check cannot be the veto
    start: Date.now() - 60_000, // "unlocked a minute ago"
    socket: path.join(dir, ".creds.sock"),
    permanent: true,            // <- `f creds unlock --permanent`
    // deliberately NO ttl: that is what makes the arithmetic NaN
  };
  fs.writeFileSync(lockPath, JSON.stringify(lf) + "\n", { mode: 0o600 });
  return { lockPath, lockfile: lf, dir };
}

/** The same store with a finite ttl (the shape this box happens to have). */
export function writeTtlLockfile(home = process.env.HOME, ttlSec = 604800) {
  const dir = path.join(home, ".f");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, ".creds-daemon");
  const lf = { pid: process.pid, start: Date.now() - 60_000, ttl: ttlSec, socket: path.join(dir, ".creds.sock"), permanent: false };
  fs.writeFileSync(lockPath, JSON.stringify(lf) + "\n", { mode: 0o600 });
  return { lockPath, lockfile: lf, dir };
}

/** Start a fake creds daemon on `socketPath`; answers {op:"get"} from `values`. */
export function startFakeDaemon(socketPath, values = {}) {
  try { fs.unlinkSync(socketPath); } catch { /* stale socket is normal */ }
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      let req;
      try { req = JSON.parse(buf); } catch { return; }
      const key = req && req.name;
      const hit = Object.prototype.hasOwnProperty.call(values, key);
      c.end(hit ? JSON.stringify({ ok: true, value: values[key] }) : JSON.stringify({ ok: false, error: `no such cred: ${key}` }));
    });
    c.on("error", () => {});
  });
  server.listen(socketPath);
  return {
    server,
    close: () => new Promise((res) => { try { server.close(); } catch { res(); } try { fs.unlinkSync(socketPath); } catch { /* gone */ } res(); }),
  };
}

/**
 * Start a loopback HTTP origin so `f gh`/`f ha` have something to hit.
 *
 * The port is only assigned once the socket is bound, so `address()` is null
 * synchronously after `listen()` — reading it there throws. Await `ready` (or use
 * `url`, which resolves at the same moment) before reading `port`.
 */
export function startOrigin(handler) {
  const server = http.createServer(handler);
  const ready = new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  const api = {
    server,
    port: null,
    url: null,
    ready,
    close: () => new Promise((r) => { try { server.close(() => r()); } catch { r(); } }),
  };
  ready.then((port) => { api.port = port; api.url = `http://127.0.0.1:${port}`; });
  return api;
}

/**
 * Run `fn` with HOME pointed at a throwaway dir, then restore it.
 * The module under test reads process.env.HOME at import time, so callers must
 * import AFTER this has set HOME (each test file spawns a fresh process or imports
 * at top level with HOME already fixed).
 */
export function withTempHome(fn) {
  const prev = process.env.HOME;
  const home = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  if (!home) throw new Error("mktemp -d failed — refusing to run these tests against the real HOME");
  process.env.HOME = home;
  try {
    return { home, result: fn() };
  } finally {
    process.env.HOME = prev;
  }
}
