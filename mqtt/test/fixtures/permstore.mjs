// A THROWAWAY creds store, for `f mqtt`'s C0, mirror and exit-property tests.
//
// This is a byte copy of `ha/test/fixtures/permstore.mjs` (read that file for the
// full rationale). It is COPIED, not imported across uck dirs, on purpose: this
// bucket has no shared runtime lib — that is stated at the top of
// .github/workflows/check.yml — and `mqtt/index.js` vendors `credsresolve.js` for
// the same reason (see its "Vendored copy, deliberately not ../lib/…" note).
// A cross-uck import would make `f mqtt` depend on `f ha` being installed.
//
// If you change one copy, change the others; they are kept identical so a `diff`
// between them is empty.
//
// If you change one copy, change the others; they are deliberately kept identical so
// a `diff` between them is empty.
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

/**
 * Write the lockfile of a store that is CLOSED, and say whether the daemon socket
 * exists. `f creds lock` removes the socket and the lockfile, so "absent store" and
 * "closed store" are the same observable state from a uck's point of view; the two
 * fixtures let a test say which one it means.
 */
export function writeClosedLockfile(home = process.env.HOME) {
  const dir = path.join(home, ".f");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, ".creds-daemon");
  // pid 0 cannot be killed -> credsUnlocked() answers null, i.e. "closed" by liveness.
  const lf = { pid: 0, start: Date.now() - 60_000, ttl: 60, socket: path.join(dir, ".creds.sock") };
  fs.writeFileSync(lockPath, JSON.stringify(lf) + "\n", { mode: 0o600 });
  return { lockPath, lockfile: lf, dir, socketExists: fs.existsSync(lf.socket) };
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
  const ready = new Promise((resolve) => server.listen(socketPath, resolve));
  return {
    server,
    ready,
    close: async () => {
      await ready; // listening() before close(), or close() never lands and the socket lingers
      for (const fn of [() => server.close(), () => fs.unlinkSync(socketPath)]) {
        try { fn(); } catch { /* gone */ }
      }
    },
  };
}

/**
 * Start a daemon that ACCEPTS the connection and then says nothing, ever.
 *
 * This is the wedge the socket bound exists to survive. A `net.connect` with no
 * timeout and no `destroy()` leaves the socket open on that path, and an open
 * socket is a handle that keeps the node event loop alive forever — so the uck
 * hangs instead of failing. The server never replies and never closes.
 *
 * `connections` counts accepted sockets, so a test can assert the client did not
 * just leak one open.
 */
export function startWedgeDaemon(socketPath) {
  try { fs.unlinkSync(socketPath); } catch { /* stale socket is normal */ }
  let connections = 0;
  const sockets = new Set();
  const server = net.createServer((c) => {
    connections++;
    sockets.add(c);
    // Deliberately: no data handler that replies, no end(), no destroy().
    c.on("error", () => {});
  });
  const ready = new Promise((resolve) => server.listen(socketPath, () => resolve(socketPath)));
  return {
    server,
    ready,
    get connections() { return connections; },
    get open() { return sockets.size; },
    close: () => {
      for (const s of sockets) { try { s.destroy(); } catch { /* gone */ } }
      sockets.clear();
      try { server.close(); } catch { /* gone */ }
      try { fs.unlinkSync(socketPath); } catch { /* gone */ }
    },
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
