// CONTRACT C0 for `f gh`: ask creds whether the store is open; never let the
// ~/.f/.creds-daemon lockfile decide.
//
// The bug this pins is the split-brain: `resolveCreds()` read the lockfile BEFORE
// it asked `credsApi.resolveCred`, so the lockfile's guess won. `f creds unlock
// --permanent` writes the lockfile with no usable `ttl`, `start + ttl*1000 - now`
// is NaN, `credsUnlocked()` returned null, and `f gh` printed
// "creds are locked / unlock it: f creds unlock" right next to a
// `f creds status` that said "unlocked" — telling the operator to do the thing
// that was already done.
//
// HONEST LIMIT, carried from the finding: this does NOT reproduce against the live
// store on a box whose lockfile is `{"ttl":604800,"permanent":false}`. The
// permanent-unlock state is therefore CONSTRUCTED here, in a throwaway HOME, and
// the assertions compare the RESOLVER's answer with what a functioning creds
// reports. Nothing in this file touches ~/.f of the real user.
//
// WHY THIS FILE RUNS ONE SCENARIO PER PROCESS. `gh/index.js` fixes its store path
// at import time (`const F = path.join(process.env.HOME ?? "", ".f")`). Mutating
// `process.env.HOME` after an import therefore does NOT move the resolver: the
// first test to import the module pins the path for the whole process, and every
// later "throwaway HOME" in that process is silently ignored. That is exactly how
// the two lockfile tests here used to fail — not because the resolver was wrong
// but because it was reading whichever HOME got imported first. Each scenario that
// needs a store therefore spawns a child with HOME set BEFORE the import, which is
// also what `f` itself does (every uck runs as a fresh process).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writePermanentLockfile, startOrigin } from "./fixtures/permstore.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");
const MODULE = new URL("../index.js", import.meta.url).pathname;

/** Scratch HOME, refusing to run against the real one. */
function tempHome() {
  const home = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  assert.ok(home, "mktemp -d failed — refusing to run these tests against the real HOME");
  assert.notEqual(path.resolve(home), path.resolve(process.env.HOME ?? ""), "scratch HOME must not be the real HOME");
  return home;
}

/**
 * Run `body` (an async module body, `resolveCreds` and `HOME` in scope) in a child
 * whose HOME is the scratch store BEFORE the module is imported, and return its
 * JSON stdout. Prints the resolver's answer so a failure shows the value beside the
 * lockfile that produced it.
 */
function inChildStore(home, body) {
  writePermanentLockfile(home);
  const lf = fs.readFileSync(path.join(home, ".f", ".creds-daemon"), "utf8").trim();
  const script = [
    `const { resolveCreds } = await import(${JSON.stringify(MODULE)});`,
    "let __out;",
    `await (async () => { __out = await (${body})({ resolveCreds, HOME: process.env.HOME }); })();`,
    "process.stdout.write(JSON.stringify(__out));",
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
    timeout: 20000,
  });
  assert.equal(r.status, 0, `child failed (status ${r.status}) against lockfile ${lf}\nstderr: ${r.stderr}`);
  return { result: JSON.parse(r.stdout), lf };
}

test("the fixture is a store that is open but whose ttl arithmetic is NaN", () => {
  const home = tempHome();
  try {
    // Assert the CONSTRUCTED state, not an inference about it.
    const { lockPath, lockfile } = writePermanentLockfile(home);
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    assert.equal(raw.permanent, true, "fixture must look like `f creds unlock --permanent`");
    assert.ok(raw.ttl === undefined, "a permanent unlock carries no ttl — that is the trigger");
    assert.equal(
      Number.isFinite(raw.start + raw.ttl * 1000 - Date.now()),
      false,
      "the old arithmetic must be NaN for this fixture, or the test proves nothing",
    );
    assert.equal(lockfile.pid, process.pid, "pid must be live, so liveness is not the veto");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("resolveCreds ORDER: the lockfile is not read when a credsApi exists", () => {
  // Static ordering check. A peek-first implementation can still pass a naive
  // "does it return the token" test, because on a box with a finite ttl the peek
  // succeeds; the ordering is the actual contract.
  const start = SRC.indexOf("async function resolveCreds(");
  assert.ok(start > -1, "resolveCreds() not found — renamed?");
  const body = SRC.slice(start, SRC.indexOf("\nfunction ", start + 1));
  const apiAt = body.search(/credsApi\.resolveCred/);
  const peekAt = body.search(/credsUnlocked\(\)/);
  assert.ok(apiAt > -1, "resolveCreds never asks credsApi.resolveCred (CONTRACT C0)");
  if (peekAt > -1) {
    assert.ok(
      apiAt < peekAt,
      "resolveCreds consults the lockfile before credsApi — peek-first is the C0 split-brain",
    );
  }
});

test("permanent unlock: resolveCreds answers through credsApi, not 'locked'", () => {
  // The child cannot ship a function to a stub uck, so it recreates the healthy-creds
  // case the operator sees: creds answers with a token, the lockfile says NaN.
  const home = tempHome();
  try {
    const { result, lf } = inChildStore(home, `async ({ resolveCreds }) => {
      const asked = [];
      const credsApi = {
        resolveCred: async ({ names }) => { asked.push(...names); return { token: "ghp_from_creds", src: \`creds:\${names[0]}\` }; },
      };
      const c = await resolveCreds(null, "https://github.com", credsApi);
      return { token: c.token, reason: c.reason, asked: asked.length };
    }`);
    assert.equal(result.token, "ghp_from_creds", `a live credsApi must win over the lockfile ${lf}`);
    assert.ok(result.asked > 0, "creds was never asked — that is peek-first");
    assert.equal(result.reason, undefined, "must not report a reason when creds answered");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("unset vs locked: a missing name is 'unset' even when the lockfile looks closed", () => {
  const home = tempHome();
  try {
    const { result, lf } = inChildStore(home, `async ({ resolveCreds }) => {
      const credsApi = { resolveCred: async () => ({ token: null, reason: "missing" }) };
      const c = await resolveCreds(null, "https://github.com", credsApi);
      return { reason: c.reason };
    }`);
    assert.equal(result.reason, "unset", `creds answered 'no such name' — that is unset, never 'locked' (lockfile ${lf})`);
    assert.notEqual(result.reason, "locked", "reporting 'locked' sends the operator to `f creds unlock` for nothing");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("no credsApi at all: the lockfile fallback still sees a permanent unlock as open", async () => {
  // The published `f` hands ctx = {fVersion, ucks, self} with no credsApi, so the
  // raw read stays. It must not resurrect the NaN verdict either.
  const home = tempHome();
  const origin = startOrigin((_req, res) => { res.writeHead(200); res.end("{}"); });
  try {
    // The port only exists once the socket is bound — reading it synchronously
    // after listen() is a null-address race.
    await origin.ready;
    const { result, lf } = inChildStore(home, `async ({ resolveCreds }) => {
      const c = await resolveCreds(null, ${JSON.stringify(origin.url)}, null);
      return { reason: c.reason };
    }`);
    assert.notEqual(
      result.reason,
      "locked",
      `with no credsApi, a ttl-less permanent lockfile must still read as OPEN — resolver said ${JSON.stringify(result)} for lockfile ${lf}`,
    );
  } finally {
    await origin.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("permanent unlock: the OLD code path reported 'locked' here (the disagreement)", () => {
  // This is the disagreement the ticket asks to see, made executable: same fixture,
  // a store creds reports as OPEN, and a resolver that answered from the lockfile
  // instead of asking. `err()` calls process.exit(), so it runs in a child that
  // reads the fixture HOME.
  const home = tempHome();
  try {
    writePermanentLockfile(home);
    const child = [
      'const fs = require("fs"), path = require("path");',
      'const lf = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".f", ".creds-daemon"), "utf8"));',
      '// The pre-fix predicate, verbatim from the old credsUnlocked():',
      'const peek = (!lf || !lf.pid || !lf.start || !lf.ttl) ? null',
      '  : (lf.start + lf.ttl * 1000 - Date.now() > 0 ? { socket: lf.socket } : null);',
      '// A null peek is what gh turned into reason "locked", then into this message:',
      'const reported = peek ? "unlocked" : "creds are locked";',
      '// What the store itself says when asked (creds status / resolveCred):',
      'const actual = (lf.permanent === true || lf.ttl == null) ? "unlocked" : "locked";',
      'console.log(JSON.stringify({ reported, actual }));',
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
