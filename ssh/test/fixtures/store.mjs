// A THROWAWAY creds store for the ssh uck's lock-state tests.
//
// Same shape as ha/test/fixtures/permstore.mjs, copied rather than imported across
// uck dirs: this bucket has no shared runtime lib (stated at the top of
// .github/workflows/check.yml) and a cross-uck import would make `f ssh` depend on
// `f ha` being installed.
//
// It differs from the ha copy in one way that matters here: `f ssh` reads keys with
// `b64: true` so a stored key keeps its exact bytes, so this daemon answers BOTH
// value forms. A daemon that ignored `b64` would make every ssh read look like a
// miss and the tests would be asserting the fixture, not the uck.
//
// SAFETY: every caller must run under HOME=<mktemp -d>. Nothing here writes
// outside $HOME/.f, and the daemon binds a socket inside that same directory.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * A scratch HOME that refuses to be the real one.
 *
 * ssh/index.js fixes F = $HOME/.f at import time, so HOME must be set BEFORE the
 * module is imported — every caller spawns a child rather than mutating process.env.
 */
export function tempHome() {
  const home = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  assertHome(home);
  return home;
}

export function assertHome(home) {
  if (!home) throw new Error("mktemp -d failed — refusing to run against the real HOME");
  const real = path.resolve(process.env.HOME ?? "");
  if (path.resolve(home) === real) throw new Error("scratch HOME must not be the real HOME");
  if (path.resolve(home).startsWith(path.join(real, ".f") + path.sep)) {
    throw new Error("scratch HOME must not sit inside the real store");
  }
}

/** `f creds unlock --permanent`: pid alive, socket present, NO usable ttl. */
export function writePermanentLockfile(home = process.env.HOME) {
  return writeLockfile(home, { permanent: true });
}

/** The ordinary `f creds unlock --ttl` shape. */
export function writeTtlLockfile(home = process.env.HOME, ttlSec = 604800) {
  return writeLockfile(home, { ttl: ttlSec, permanent: false });
}

/** A store that is genuinely shut: the lockfile names a daemon that is not running. */
export function writeClosedLockfile(home = process.env.HOME) {
  const dir = path.join(home, ".f");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, ".creds-daemon");
  const dead = deadPid();
  const lf = { pid: dead, start: Date.now() - 60_000, ttl: 600, socket: path.join(dir, ".creds.sock") };
  fs.writeFileSync(lockPath, JSON.stringify(lf) + "\n", { mode: 0o600 });
  return { lockPath, lockfile: lf, dir, socket: lf.socket };
}

function writeLockfile(home, extra) {
  const dir = path.join(home, ".f");
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, ".creds-daemon");
  const lf = {
    pid: process.pid, // alive: liveness must never be the thing that vetoes an open store
    start: Date.now() - 60_000,
    socket: path.join(dir, ".creds.sock"),
    ...extra,
  };
  fs.writeFileSync(lockPath, JSON.stringify(lf) + "\n", { mode: 0o600 });
  return { lockPath, lockfile: lf, dir, socket: lf.socket };
}

/** A pid no process owns. */
function deadPid() {
  for (let pid = 999_999; pid > 300_000; pid -= 7919) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === "ESRCH") return pid;
    }
  }
  throw new Error("no unused pid found");
}

/**
 * A fake creds daemon answering {op:"get"} from `values`, as SOURCE to evaluate in
 * the child. A daemon bound in the parent is not reachable from a child whose HOME
 * points elsewhere, so the two cannot share one fixture across the spawn boundary.
 *
 * Answers `b64` as well as `value` because `f ssh` asks for b64 (see readCred).
 */
export function childDaemon(socketPath, values, opts = {}) {
  const missBody = opts.lockedReads
    ? 'JSON.stringify({ ok: false, error: "creds are locked" })'
    : 'JSON.stringify({ ok: false, error: "no such cred: " + key })';
  return `async () => {
    const net = await import("node:net");
    const fsx = await import("node:fs");
    try { fsx.unlinkSync(${JSON.stringify(socketPath)}); } catch {}
    const values = ${JSON.stringify(values)};
    const missBody = ${JSON.stringify(missBody)};
    const server = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d;
        let req;
        try { req = JSON.parse(buf); } catch { return; }
        const key = String(req && req.name);
        const hit = Object.prototype.hasOwnProperty.call(values, key);
        // The miss branch is a STRING EVALUATED HERE, not inlined as an expression:
        // "locked" and "no such cred" are different daemon states and the uck has to
        // tell them apart, so the fixture must be able to produce each on its own.
        if (!hit) { c.end(eval(missBody)); return; }
        const v = values[key];
        c.end(req && req.b64
          ? JSON.stringify({ ok: true, b64: Buffer.from(v, "utf8").toString("base64") })
          : JSON.stringify({ ok: true, value: v }));
      });
      c.on("error", () => {});
    });
    await new Promise((r) => server.listen(${JSON.stringify(socketPath)}, r));
    globalThis.__daemon = server;
  }`;
}

/**
 * A stub `f` that answers `creds status` the way the real creds uck does (the
 * literal word `unlocked` / `locked` first on stdout). This is the ONLY thing the
 * no-credsApi path (`f` hands ctx.registry = the ucks map, no credsApi) should be
 * asked: ssh asks creds, never the lockfile.
 *
 * Returns the path to the stub; callers pass it as FCLI_BIN so nothing real is run.
 */
export function stubFCredsStatus(home, statusLine) {
  const dir = path.join(home, "bin");
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "f");
  fs.writeFileSync(
    bin,
    [
      "#!/bin/sh",
      // `creds status` -> the stubbed verdict; anything else -> the real failure.
      'if [ "$1" = creds ] && [ "$2" = status ]; then',
      `  printf '%s\\n' ${JSON.stringify(statusLine)}; exit 0`,
      "fi",
      "exit 1",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
}

/**
 * Remove the lockfile, leaving the store's conventional socket path.
 *
 * With a lockfile present, "socket from creds' answer" and "socket from the
 * lockfile's openness" behave identically — so a test set that only ever writes one
 * cannot tell the two apart. This is the state that separates them.
 */
export function writeNoLockfile(home = process.env.HOME) {
  const dir = path.join(home, ".f");
  fs.mkdirSync(dir, { recursive: true });
  try { fs.unlinkSync(path.join(dir, ".creds-daemon")); } catch { /* already absent */ }
  return { dir, socket: path.join(dir, ".creds.sock") };
}
