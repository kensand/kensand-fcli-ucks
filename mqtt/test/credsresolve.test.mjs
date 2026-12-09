// CONTRACT C0 for `f mqtt`, the mirror key shape, and the process-exit property.
//
// Each scenario spawns a child whose HOME is a scratch store BEFORE the module is
// imported: credsresolve.js fixes the store path at import, so setting HOME later
// cannot move it. Nothing here touches the real ~/.f.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  writePermanentLockfile,
  writeClosedLockfile,
  startFakeDaemon,
  startWedgeDaemon,
} from "./fixtures/permstore.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "..", "credsresolve.js"), "utf8");
const MODULE = path.join(HERE, "..", "credsresolve.js");

function tempHome() {
  const home = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  assert.ok(home, "mktemp -d failed — refusing to run against the real HOME");
  const real = path.resolve(process.env.HOME ?? "");
  assert.notEqual(path.resolve(home), real, "scratch HOME must not be the real HOME");
  assert.ok(!path.resolve(home).startsWith(path.join(real, ".f") + path.sep));
  return home;
}

/**
 * Run `body` against the real module in a child whose HOME is the scratch store.
 * `mode: "source"` re-reads the file so a mutation applied to the tree is what runs.
 */
function inChild(home, body, env = {}, daemonSource = null) {
  const script = [
    daemonSource ? `await (${daemonSource})();` : "",
    `const { resolveCred } = await import(${JSON.stringify(pathToFileURL(MODULE).href)});`,
    "let __out;",
    `await (async () => { __out = await (${body})({ resolveCred, HOME: process.env.HOME }); })();`,
    "process.stdout.write(JSON.stringify(__out));",
  ].filter(Boolean).join("\n");
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ...env },
    timeout: 25000,
  });
}

function resultOf(home, body, env, daemonSource) {
  const r = inChild(home, body, env, daemonSource);
  assert.equal(r.status, 0, `child failed (status ${r.status}, signal ${r.signal})\nstderr: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

/**
 * A fake creds daemon answering from `values`, as source to evaluate inside the child.
 * A daemon bound in the parent is not observable from the child's read, so the two
 * cannot share a fixture across the spawn boundary.
 */
function childDaemon(socketPath, values) {
  return `async () => {
    const net = await import("node:net");
    const fsx = await import("node:fs");
    try { fsx.unlinkSync(${JSON.stringify(socketPath)}); } catch {}
    const values = ${JSON.stringify(values)};
    const server = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => {
        buf += d;
        let req;
        try { req = JSON.parse(buf); } catch { return; }
        const key = String(req && req.name);
        const hit = Object.prototype.hasOwnProperty.call(values, key);
        c.end(hit ? JSON.stringify({ ok: true, value: values[key] }) : JSON.stringify({ ok: false, error: "no such cred" }));
      });
      c.on("error", () => {});
    });
    await new Promise((r) => server.listen(${JSON.stringify(socketPath)}, r));
    // The fixture must not be the handle that keeps the child alive: the process is
    // meant to exit on its own once the resolver returns.
    server.unref();
  }`;
}

test("C0 ORDER: creds is asked, and the lockfile is guarded by the no-credsApi flag", async () => {
  const start = SRC.indexOf("export async function resolveCred(");
  assert.ok(start > -1, "resolveCred() not found — renamed?");
  const body = SRC.slice(start, SRC.indexOf("\nfunction ", start + 1));

  // mqtt's creds verb is `resolve` and it also honours `get`/`wait`, which sit later
  // than the single guarded peek, so the gh/ha "call precedes peek" distance check
  // cannot apply. Assert the guard instead: one peek, gated on there being nobody to ask.
  const peeks = body.match(/credsUnlocked\(\)/g) ?? [];
  assert.equal(peeks.length, 1, `expected one lockfile read, found ${peeks.length}`);
  const peekAt = body.search(/credsUnlocked\(\)/);
  assert.match(
    body,
    /const peeked = !credsApi;\s*\n\s*const state = peeked \? credsUnlocked\(\) : null;\s*\n\s*if \(peeked && !state\)/,
    "the lockfile must be read only when there is no credsApi, and only behind that same flag",
  );
  assert.ok(body.search(/credsApi\.(resolveCred|resolve|get|wait)/) > -1, "resolveCred never asks the credsApi (CONTRACT C0)");
  assert.ok(peekAt > -1);
});

test("C0: a permanent unlock the lockfile cannot see is NOT reported locked", async () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    assert.equal(
      Number.isFinite(lockfile.start + lockfile.ttl * 1000 - Date.now()),
      false,
      "the fixture's ttl arithmetic must be NaN, or there is no disagreement to detect",
    );
    const r = resultOf(home, `async ({ resolveCred }) => {
      const asked = [];
      const credsApi = { resolve: async (n) => { asked.push(n); throw new Error("no such cred: " + n); } };
      const res = await resolveCred({ names: ["mqtt"], credsApi });
      return { reason: res.reason, asked: asked.length };
    }`);
    assert.ok(r.asked > 0, "creds was never asked — that is peek-first");
    assert.notEqual(r.reason, "locked", `creds answered, so the lockfile must not veto (lockfile ${JSON.stringify(lockfile)})`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("C0: with no credsApi, a permanent lockfile still reads as open, not locked", async () => {
  const home = tempHome();
  try {
    writePermanentLockfile(home);
    const r = resultOf(home, `async ({ resolveCred }) => {
      const res = await resolveCred({ names: ["mqtt"], credsApi: null });
      return { reason: res.reason };
    }`);
    assert.notEqual(r.reason, "locked", "a ttl-less permanent unlock is OPEN, not expired");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("C0: a store creds reports as locked is reported locked", async () => {
  const home = tempHome();
  try {
    // `resolve` is the only verb mqtt/index.js can hand it, so this is the real shape.
    const r = resultOf(home, `async ({ resolveCred }) => {
      const credsApi = { resolve: async (n) => { const e = new Error("creds are locked"); e.kind = "locked"; throw e; } };
      const res = await resolveCred({ names: ["mqtt"], credsApi });
      return { reason: res.reason };
    }`);
    // "unset" here sends the operator to `f creds set` for a store that is shut.
    assert.equal(r.reason, "locked", "creds said locked, so mqtt must say locked");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("mirror: a vault-backed cred stored only as mirror:<name> resolves", async () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    const r = resultOf(
      home,
      `async ({ resolveCred }) => {
        const res = await resolveCred({ names: ["mqtt"], credsApi: null });
        return { token: res.token, src: res.src, reason: res.reason };
      }`,
      {},
      childDaemon(lockfile.socket, { "mirror:mqtt": "fake-broker-pass" }),
    );
    assert.equal(r.token, "fake-broker-pass", `mirror-only cred must resolve (lockfile ${lockfile.socket})`);
    assert.match(r.src, /local only/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("mirror: the bare key still wins when both shapes exist", async () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    const r = resultOf(
      home,
      `async ({ resolveCred }) => {
        const res = await resolveCred({ names: ["mqtt"], credsApi: null });
        return { token: res.token };
      }`,
      {},
      childDaemon(lockfile.socket, { mqtt: "bare", "mirror:mqtt": "mirror" }),
    );
    assert.equal(r.token, "bare");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("no such cred anywhere is 'unset', never 'locked'", async () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    const r = resultOf(
      home,
      `async ({ resolveCred }) => {
        const res = await resolveCred({ names: ["mqtt"], credsApi: null });
        return { reason: res.reason };
      }`,
      {},
      childDaemon(lockfile.socket, {}),
    );
    assert.equal(r.reason, "unset", "'no such name' must not send the operator to f creds unlock");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("closed store: no credsApi and a dead daemon is reported locked", async () => {
  const home = tempHome();
  try {
    writeClosedLockfile(home);
    const r = resultOf(home, `async ({ resolveCred }) => {
      const res = await resolveCred({ names: ["mqtt"], credsApi: null });
      return { reason: res.reason };
    }`);
    assert.equal(r.reason, "locked");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("exit property: a wedged creds daemon does not keep the process alive", async () => {
  // Assert on the child's exit status, not a return value: rawSocketGet resolves null,
  // so return-value assertions pass while the process still cannot terminate. The
  // daemon is in another process, so the only handle here is the socket the uck opened.
  const home = tempHome();
  const socketPath = path.join(home, ".f", ".creds.sock");
  fs.mkdirSync(path.join(home, ".f"), { recursive: true });
  const wedge = startWedgeDaemon(socketPath);
  await wedge.ready;
  const script = [
    `const { rawSocketGet } = await import(${JSON.stringify(pathToFileURL(MODULE).href)});`,
    'await Promise.all([rawSocketGet("a", process.env.__SOCK, 800), rawSocketGet("b", process.env.__SOCK, 800)]);',
    'process.stdout.write("settled");',
  ].join("\n");
  try {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, __SOCK: socketPath },
      timeout: 10000,
    });
    assert.equal(r.signal, null, `child was killed by ${r.signal} — it could not exit on its own`);
    assert.equal(r.status, 0, `expected a clean exit, got status ${r.status}: ${r.stderr}`);
    assert.equal(r.stdout, "settled");
  } finally {
    wedge.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("vacuity: the exit test fails when settle() forgets to destroy the socket", async () => {
  // A green exit test proves nothing unless the harness goes red on the bug it guards.
  const mutated = SRC.replace(
    "      try { client.destroy(); } catch { /* already gone */ }\n      resolve(value);",
    "      resolve(value);",
  );
  assert.notEqual(mutated, SRC, "mutation did not apply — the guard this test exists for changed shape");
  const dir = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  const mutatedFile = path.join(dir, "credsresolve.mutated.mjs");
  fs.copyFileSync(MODULE, mutatedFile);
  fs.writeFileSync(mutatedFile, mutated);
  const home = tempHome();
  const socketPath = path.join(home, ".f", ".creds.sock");
  fs.mkdirSync(path.join(home, ".f"), { recursive: true });
  const wedge = startWedgeDaemon(socketPath);
  await wedge.ready;
  const script = [
    `const { rawSocketGet } = await import(${JSON.stringify(pathToFileURL(mutatedFile).href)});`,
    'await Promise.all([rawSocketGet("a", process.env.__SOCK, 800), rawSocketGet("b", process.env.__SOCK, 800)]);',
    'process.stdout.write("settled");',
  ].join("\n");
  try {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, __SOCK: socketPath },
      timeout: 8000,
    });
    assert.notEqual(
      r.status,
      0,
      "the harness passed over a missing destroy(): the exit assertion is vacuous. status=" + r.status + " signal=" + r.signal,
    );
  } finally {
    wedge.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
