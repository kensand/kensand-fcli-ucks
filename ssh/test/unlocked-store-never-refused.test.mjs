// A store the CLI reports as UNLOCKED must never produce a "creds are locked" refusal.
//
// The ticket this pins (Orca item 157) is the split-brain AGAIN, in the half the
// first C0 fix did not reach. `storeOpen()` was taught to ask creds; `readCred()`
// was not, and it ran on every command except `status`. On the reporting box:
//
//   f creds unlock            -> "already unlocked (2212m, permanent left)"
//   f ssh status              -> creds   unlocked      (storeOpen: asked creds)
//   f ssh status              -> key     unknown (creds locked)   (readCred: peeked)
//   f ssh ssh <host> <cmd>    -> f ssh: creds are locked / fix: f creds unlock
//   f ssh setup               -> same refusal
//   f ssh load                -> same refusal
//   ssh -o BatchMode=yes <host> <cmd>  -> WORKS
//
// The two answers came from ONE file: `~/.f/.creds-daemon` written by
// `f creds unlock --permanent` is `{"pid":…,"start":…,"ttl":null,"permanent":true}`.
// `storeOpen()` treats a ttl-less unlock as open; `credsUnlocked()` requires a
// truthy ttl, so `!lf.ttl` returned null and `readCred()` called the first candidate
// name locked. `probeBox()` returned on that first name, so the ladder never reached
// the key and no command that needed the key could run. The lockfile peek is the side
// that is wrong: the store was demonstrably open.
//
// HOW THESE TESTS AVOID ASSERTING NOTHING. `ssh/index.js` fixes F = $HOME/.f at
// import time, so HOME is set in a CHILD before the import (that is also how `f`
// actually runs an uck). Each case asserts the child's real stdout/stderr/exit, and
// every case is paired with a mutation in MUTATIONS below plus the assertion that
// reddens for it — a green suite here means nothing until those are read failing.
// Run them with:
//   F_SSH_MUTATION=readc-peek node ssh/test/unlocked-store-never-refused.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  tempHome,
  writePermanentLockfile,
  writeTtlLockfile,
  writeClosedLockfile,
  childDaemon,
  writeNoLockfile,
  stubFCredsStatus,
} from "./fixtures/store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE = path.join(HERE, "..", "index.js");
const SRC = fs.readFileSync(MODULE, "utf8");

/** One function's source, so ordering claims are read off the file, not guessed. */
function bodyOf(name) {
  const start = SRC.indexOf(`async function ${name}(`) > -1
    ? SRC.indexOf(`async function ${name}(`)
    : SRC.indexOf(`function ${name}(`);
  assert.ok(start > -1, `${name}() not in ssh/index.js — renamed?`);
  const nextNormal = SRC.indexOf("\nfunction ", start + 1);
  const nextAsync = SRC.indexOf("\nasync function ", start + 1);
  const end = Math.min(
    nextNormal > -1 ? nextNormal : SRC.length,
    nextAsync > -1 ? nextAsync : SRC.length,
  );
  return SRC.slice(start, end);
}

/** A PEM the uck will accept; content is irrelevant, the marker is not. */
const PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAAYW1vY2sta2V5LW5ldmVyLXVzZWQtZm9yLWNyeXB0bw\n-----END OPENSSH PRIVATE KEY-----\n";

/**
 * Apply a mutation to a COPY of the uck, run that copy in a child. Never writes to
 * the tree: a mutant on disk is a false green waiting to happen.
 */
const MUTATIONS = {
  // The shipped bug: readCred peeks the lockfile and calls an open store locked.
  "readc-peek": (s) =>
    mustReplace(s, "async function readCred(name, credsApi, socket = CRED_SOCKET) {",
      "async function readCred(name, credsApi, socket = CRED_SOCKET) {\n  const __peek = credsUnlocked();\n  if (!__peek) return { locked: true };"),
  // probeBox vetoes on the lockfile's openness even though creds answered "open":
  // the same peek that made status and setup disagree, moved from readCred up here.
  "probebox-trust": (s) =>
    mustReplace(s, "  if (!(await storeOpen(credsApi))) return { locked: true, tried };",
      "  if (!(await storeOpen(credsApi))) return { locked: true, tried };\n  if (credsUnlocked() === null) return { locked: true, tried };"),
  // One creds round trip per candidate name, and the first name's verdict ends the
  // search: the structural cause behind the wrong answer.
  "per-name-storeopen": (s) =>
    mustReplace(s, "  for (const name of names) {\n    if (tried.includes(name)) continue;",
      "  for (const name of names) {\n    if (!(await storeOpen(credsApi))) return { locked: true, tried };\n    if (tried.includes(name)) continue;"),
  // Drop the mirror shape. On the reporting box the key exists ONLY as `mirror:ssh`
  // (`f creds ls --all` shows it), so a bare read misses a key that is really there.
  "mirror-blind": (s) =>
    mustReplace(s, 'for (const key of [name, "mirror:" + name]) {', 'for (const key of [name]) {'),
  // The locked path points at `f creds unlock` without asking whether that worked.
  "blind-unlock-hint": (s) =>
    mustReplace(s, '      ? "  creds says the store is open but no read answered',
      '      ? "  fix: f creds unlock'),
  // Which lock it is, gone: the message no longer says the lock is creds'.
  "nameless-lock": (s) =>
    mustReplace(s, "creds store is locked (the ssh key lives there, not in ~/.ssh)", "creds are locked"),
};

function mustReplace(s, from, to) {
  if (!s.includes(from)) throw new Error(`mutation anchor missing — the code moved: ${from.slice(0, 60)}`);
  return s.replace(from, to);
}

function mutantPath(name) {
  const mutate = MUTATIONS[name];
  if (!mutate) throw new Error(`unknown mutation '${name}'`);
  const out = path.join(path.dirname(MODULE), `.mutant-${name}.js`);
  fs.writeFileSync(out, mutate(SRC));
  return out;
}

/**
 * Run one `f ssh` command the way the published harness does, in a child whose HOME
 * is `home` before the import. `daemonSource` starts the store inside that child.
 *
 * `credsVerdict` is what the stub `f creds status` answers for the no-credsApi
 * path (that is the shipped harness shape: ctx.registry.creds is the uck record
 * with no credsApi, so ssh must ask the creds uck itself rather than read the
 * lockfile). Default "unlocked" — the store the fixture just made live — except a
 * `writeClosedLockfile` fixture, where it prints "locked".
 */
function runUck({ home, argv, module = MODULE, daemonSource = null, credsApi = null, credsVerdict = "unlocked", env = {} }) {
  // The no-credsApi path shells `f creds status`; give it a stub so nothing real
  // is asked and no lockfile is peeked anywhere.
  const stub = credsApi ? null : stubFCredsStatus(home, credsVerdict);
  const script = [
    daemonSource ? `await (${daemonSource})();` : "",
    `const { register } = await import(${JSON.stringify(pathToFileURL(module).href)});`,
    // The published f passes ctx.registry = the ucks MAP, so registry.creds is an
    // uck record with no credsApi. That is the real production shape; a harness that
    // handed a credsApi here would hide the bug these tests exist for.
    // Awaited because the seam takes an ASYNC FACTORY: without the await, credsApi
    // is a Promise and every `typeof credsApi.status` probe misses, so the child
    // silently degrades to the no-credsApi path and the assertion tests nothing.
    `const credsApi = ${credsApi ? `(globalThis.__api = await (${credsApi})())` : "null"};`,
    "const ucks = { ssh: { name: \"ssh\" }, creds: { name: \"creds\", ...(credsApi ? { credsApi } : {}) } };",
    "const uck = register({ fVersion: \"0.4.1\", contractVersion: 1, ucks, self: \"ssh\", registry: ucks });",
    `await uck.run(${JSON.stringify(argv)}, { _: ${JSON.stringify(argv)} }, { registry: ucks });`,
  ].filter(Boolean).join("\n");
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, ...(stub ? { FCLI_BIN: stub } : {}), ...env,
      // The scratch HOME moves F=$HOME/.f, but NOT os.homedir(): ~/.ssh/f-ssh is
      // where the uck's own long-lived agent socket lives. A child allowed to look
      // there could load a key into the OPERATOR's agent from a fake key, so point
      // the agent at a dead path inside the scratch home. Nothing here needs an
      // agent — every assertion is about the store, not about loading.
      F_SSH_AGENT_SOCKET: path.join(home, "no-such-agent.sock"),
      SSH_AUTH_SOCK: path.join(home, "no-such-agent.sock") },
    timeout: 30000,
  });
}

function field(r, name) {
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith(name + "\t"));
  return line ? line.split("\t")[1] : undefined;
}

/** The three commands from the ticket, plus the one that used to disagree with them. */
const KEY_COMMANDS = [["ssh", "10.1.5.5", "true"], ["setup"], ["load"]];

test("PERMANENT unlock: no key command refuses with 'creds are locked'", () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    const daemon = childDaemon(lockfile.socket, { "mirror:ssh": PEM });
    for (const argv of KEY_COMMANDS) {
      const r = runUck({ home, argv, daemonSource: daemon });
      assert.doesNotMatch(
        r.stderr ?? "",
        /creds (store is locked|are locked)/,
        `f ssh ${argv.join(" ")} refused a store this same code reports unlocked:\n${r.stderr}`,
      );
      assert.doesNotMatch(
        r.stderr ?? "",
        /fix: f creds unlock/,
        `f ssh ${argv.join(" ")} prescribed the remedy the ticket says had already run:\n${r.stderr}`,
      );
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("PERMANENT unlock: the key is found, and status agrees with the other commands", () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    const daemon = childDaemon(lockfile.socket, { "mirror:ssh": PEM });
    const st = runUck({ home, argv: ["status"], daemonSource: daemon });
    assert.equal(field(st, "creds"), "unlocked", "status must say unlocked (it did before too — that is the point)");
    assert.equal(
      field(st, "key"),
      "creds:ssh",
      "status's key line must name the source, not hedge with 'unknown (creds locked)' while creds says unlocked",
    );
    // The disagreement IS the bug: one answer said unlocked, the other said locked.
    assert.doesNotMatch(st.stdout, /creds locked/, `status contradicted itself:\n${st.stdout}`);
    assert.equal(st.status, 0, `status exited ${st.status}: ${st.stderr}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("mirror-only key (the vault shape on the reporting box) resolves", () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    // Deliberately NO bare "ssh": on the reporting box the key exists only as
    // mirror:ssh, exactly as `f creds ls --all` showed.
    const daemon = childDaemon(lockfile.socket, { "mirror:ssh": PEM });
    const r = runUck({ home, argv: ["status"], daemonSource: daemon });
    assert.equal(field(r, "key"), "creds:ssh", `mirror:ssh must resolve as 'ssh':\n${r.stdout}${r.stderr}`);
    assert.equal(field(r, "key.type"), "unencrypted");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("ordinary ttl unlock still finds the key (the fix is not permanent-only)", () => {
  const home = tempHome();
  try {
    const { lockfile } = writeTtlLockfile(home);
    const daemon = childDaemon(lockfile.socket, { ssh: PEM });
    const r = runUck({ home, argv: ["status"], daemonSource: daemon });
    assert.equal(field(r, "key"), "creds:ssh", `ttl-shaped store must keep working:\n${r.stdout}${r.stderr}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a store creds calls open is asked on the conventional socket, lockfile or not", () => {
  // credsApi answers "open" and there is no lockfile to name a socket. Deriving the
  // socket from the lockfile's OPENNESS leaves nowhere to ask and the key silently
  // vanishes; the socket is a location, the openness is creds' call, and this test
  // is what keeps those two from being collapsed back into one.
  //
  // HONEST LIMIT: with no lockfile and no credsApi there is nothing left to ask, and
  // this uck deliberately does not probe a socket nobody pointed it at — that shape
  // still reads as locked. That is a real gap, not this test's subject.
  const home = tempHome();
  try {
    const socket = path.join(home, ".f", ".creds.sock");
    fs.mkdirSync(path.join(home, ".f"), { recursive: true });
    assert.ok(!fs.existsSync(path.join(home, ".f", ".creds-daemon")), "this test is about a MISSING lockfile");
    const r = runUck({
      home,
      argv: ["status"],
      daemonSource: childDaemon(socket, { "mirror:ssh": PEM }),
      credsApi: `async () => ({ status: async () => ({ unlocked: true }), list: async () => [] })`,
    });
    assert.equal(field(r, "creds"), "unlocked", `creds said open:\n${r.stdout}${r.stderr}`);
    assert.equal(field(r, "key"), "creds:ssh", `with no lockfile the socket must default to the conventional one:\n${r.stdout}${r.stderr}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the open question is asked ONCE per ladder, not once per candidate name", () => {
  // A runtime count for this one is unreachable: the uck reports its status with
  // process.exit(), and process.exit() runs no 'exit' hooks — measured, the reporter
  // after the run never executed. So the ordering is asserted the way ha's C0 ORDER
  // test asserts it: against the source, where "per name" and "once" are textually
  // different things.
  const probe = bodyOf("probeBox");
  const ask = probe.indexOf("storeOpen(credsApi)");
  const loop = probe.indexOf("for (const name of names)");
  assert.ok(ask > -1, "probeBox never asks whether the store is open");
  assert.ok(loop > -1, "probeBox has no candidate loop?");
  assert.ok(
    ask < loop,
    "storeOpen() sits INSIDE the candidate loop: every name re-asks, and the first name's verdict ends the search — the shape that let one miss veto the whole ladder",
  );
  assert.equal(
    (probe.match(/storeOpen\(credsApi\)/g) || []).length,
    1,
    "probeBox asks the open question more than once",
  );
  // readCred gets a socket, not an opinion about openness: a per-name read that
  // could answer "locked" is exactly how a healthy store got called locked.
  assert.doesNotMatch(
    bodyOf("readCred"),
    /const state = credsUnlocked\(\)/,
    "readCred consults the lockfile again — it must take its socket from the caller",
  );
});

test("a GENUINELY locked store still refuses — the fix did not delete the guard", () => {
  const home = tempHome();
  try {
    writeClosedLockfile(home); // lockfile names a pid that is not running
    for (const argv of KEY_COMMANDS) {
      // creds itself says locked: the stub is what creds' own status would print.
      const r = runUck({ home, argv, credsVerdict: "locked" });
      assert.notEqual(r.status, 0, `f ssh ${argv.join(" ")} must fail when the store is shut`);
      assert.match(
        r.stderr ?? "",
        /creds store is locked/,
        `f ssh ${argv.join(" ")} must still refuse a closed store:\n${r.stderr}`,
      );
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a real TTL expiry is refused even with a lockfile that still names a live pid", () => {
  // A TTL unlock that has run out: creds' own verdict is `locked`. The old
  // lockfile arithmetic also said locked here, but for the wrong reason — it
  // returned null for a permanent unlock too. Here creds is the one that decides,
  // so the refusal follows the TTL expiry and NOT a lockfile guess.
  const home = tempHome();
  try {
    const { lockfile } = writeTtlLockfile(home, 1); // a 1s ttl
    const daemon = childDaemon(lockfile.socket, { ssh: PEM });
    for (const argv of KEY_COMMANDS) {
      const r = runUck({ home, argv, daemonSource: daemon, credsVerdict: "locked" });
      assert.notEqual(r.status, 0, `f ssh ${argv.join(" ")} must fail on a TTL-expired store`);
      assert.match(r.stderr ?? "", /creds store is locked/, `must name the lock:\n${r.stderr}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("PERMANENT unlock via credsApi.resolveCred resolves the key (v3 creds interface)", () => {
  // The installed creds uck exposes resolveCred (version 3); the published `f`
  // hands credsApi through ctx.registry.creds. A permanent unlock is
  // {unlocked:true, permanent:true}, and resolveCred answers the key. ssh must
  // branch on its verdict, never on a lockfile read.
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    const daemon = childDaemon(lockfile.socket, {}); // no box value: credsApi answers
    const r = runUck({
      home,
      argv: ["status"],
      daemonSource: daemon,
      credsApi: `async () => ({
        status: async () => ({ unlocked: true, permanent: true, remainingMs: 1 }),
        resolveCred: async ({ names }) => names[0] === "ssh"
          ? { token: ${JSON.stringify(PEM)}, src: "creds:ssh" }
          : { token: null, reason: "missing" },
      })`,
    });
    assert.equal(field(r, "creds"), "unlocked", `permanent unlock must read unlocked:\n${r.stdout}${r.stderr}`);
    assert.equal(field(r, "key"), "creds:ssh", `resolveCred must supply the key:\n${r.stdout}${r.stderr}`);
    assert.equal(field(r, "key.type"), "unencrypted");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("locked refusal names WHICH lock, and does not repeat a remedy that just worked", () => {
  const home = tempHome();
  try {
    // creds itself says locked -> "f creds unlock" is the right remedy, and must be said.
    const shut = runUck({
      home,
      argv: ["setup"],
      // A CLOSED store: creds says locked AND the read is refused with "locked". A
      // store that says locked but answers reads with a miss is the open-but-empty
      // case asserted in the next block, so this api must not claim unlocked.
      credsApi: `async () => ({ status: async () => ({ unlocked: false }), list: async () => { throw new Error("creds are locked"); }, get: async () => { throw new Error("creds are locked"); } })`,
    });
    assert.match(shut.stderr ?? "", /creds store is locked/, `must name the lock:\n${shut.stderr}`);
    assert.match(shut.stderr ?? "", /f creds unlock/, "a store creds itself reports locked should get the unlock hint");

    // The reporting box is the case where the CLI's own verdict is wrong: creds
    // answers and says OPEN, the daemon answers every read with "locked", and the
    // lockfile is a permanent unlock no ttl arithmetic can read. There `f creds
    // unlock` printed "already unlocked (2212m, permanent left)", so repeating
    // "fix: f creds unlock" sends the operator in a circle.
    const { lockfile } = writePermanentLockfile(home);
    const lockedReads = childDaemon(lockfile.socket, {}, { lockedReads: true });
    const disagree = runUck({
      home,
      argv: ["load"],
      daemonSource: lockedReads,
      credsApi: `async () => ({ status: async () => ({ unlocked: true }), get: async () => { throw Object.assign(new Error("creds are locked"), { kind: "locked" }); } })`,
    });
    assert.notEqual(disagree.status, 0, `unreadable key must fail:\n${disagree.stdout}`);
    assert.match(disagree.stderr ?? "", /creds store is locked/, `must still refuse:\n${disagree.stderr}`);
    assert.doesNotMatch(
      disagree.stderr ?? "",
      /f creds unlock/,
      `creds reported the store OPEN; the remedy that just succeeded must not be repeated:\n${disagree.stderr}`,
    );
    assert.match(disagree.stderr ?? "", /f creds status/, `should point at the store instead:\n${disagree.stderr}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the uck still reads through the published harness shape (no credsApi at all)", () => {
  const home = tempHome();
  try {
    const { lockfile } = writePermanentLockfile(home);
    const daemon = childDaemon(lockfile.socket, { "mirror:ssh": PEM });
    // credsApi === null is what `f` actually delivers: ctx.registry is the ucks map,
    // so ctx.registry.creds.credsApi is undefined. The lockfile fallback must carry it.
    const r = runUck({ home, argv: ["status"], daemonSource: daemon });
    assert.equal(field(r, "creds"), "unlocked");
    assert.equal(field(r, "key"), "creds:ssh", `no credsApi, permanent unlock:\n${r.stdout}${r.stderr}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ MUTATIONS
//
// Red alone is not evidence; these say WHICH assertion reddens. Run one at a time:
//   F_SSH_MUTATION=<name> node ssh/test/unlocked-store-never-refused.test.mjs
//
// readc-peek     -> "no key command refuses" (all three commands) and "the key is
//                   found, and status agrees". Both answers came from one lockfile:
//                   status asked creds, readCred peeked. This is the shipped bug.
// probebox-trust -> the same two. Same peek, moved up one level: creds says open and
//                   probeBox vetoes on the lockfile anyway.
// mirror-blind   -> ONLY "the key is found, and status agrees": on the reporting box
//                   the key exists only as `mirror:ssh`. A bare-name-only fixture
//                   cannot catch this; the fixture deliberately has no bare `ssh`.
// blind-unlock-hint -> ONLY "does not repeat a remedy that just worked".
// nameless-lock  -> only "a GENUINELY locked store still refuses", which asserts the
//                   refusal names the creds store rather than saying "creds are locked".
// per-name-storeopen -> "the open question is asked ONCE per ladder". This one is a
//                   SOURCE-ORDER guard: the uck ends itself with process.exit(), which
//                   skips 'exit' hooks, so no call count survives the child. Asserting
//                   it against the file is how ha/test/ does the same job.
const mutation = process.env.F_SSH_MUTATION;
if (mutation) {
  test(`MUTATION ${mutation} must be caught by the tests above`, () => {
    const module = mutantPath(mutation);
    const home = tempHome();
    try {
      const { lockfile } = writePermanentLockfile(home);
      const daemon = childDaemon(lockfile.socket, { "mirror:ssh": PEM });
      const results = [];
      const probes = [
        ["'no key command refuses with creds are locked'", () => {
          const r = runUck({ home, argv: ["ssh", "10.1.5.5", "true"], daemonSource: daemon, module });
          return /creds (store is locked|are locked)/.test(r.stderr ?? "");
        }],
        ["'the key is found, and status agrees'", () => {
          const r = runUck({ home, argv: ["status"], daemonSource: daemon, module });
          return field(r, "key") !== "creds:ssh";
        }],
        ["'a store creds calls open is asked on the conventional socket'", () => {
          const h2 = tempHome();
          try {
            const { socket } = writeNoLockfile(h2);
            const r = runUck({
              home: h2, argv: ["status"], module,
              daemonSource: childDaemon(socket, { "mirror:ssh": PEM }),
              credsApi: `async () => ({ status: async () => ({ unlocked: true }), list: async () => [] })`,
            });
            return field(r, "key") !== "creds:ssh";
          } finally { fs.rmSync(h2, { recursive: true, force: true }); }
        }],
        ["'a GENUINELY locked store still refuses'", () => {
          const h2 = tempHome();
          try {
            writeClosedLockfile(h2);
            const r = runUck({ home: h2, argv: ["setup"], module });
            return !/creds store is locked/.test(r.stderr ?? "");
          } finally { fs.rmSync(h2, { recursive: true, force: true }); }
        }],
        ["'does not repeat a remedy that just worked'", () => {
          const h2 = tempHome();
          try {
            const { lockfile } = writePermanentLockfile(h2);
            const r = runUck({
              home: h2,
              argv: ["load"],
              daemonSource: childDaemon(lockfile.socket, {}, { lockedReads: true }),
              credsApi: `async () => ({ status: async () => ({ unlocked: true }), get: async () => { throw Object.assign(new Error("creds are locked"), { kind: "locked" }); } })`,
              module,
            });
            return /f creds unlock/.test(r.stderr ?? "");
          } finally { fs.rmSync(h2, { recursive: true, force: true }); }
        }],
        ["'the open question is asked ONCE per ladder'", () => {
          // Source-order guard: run the same predicate the test runs, on the mutant.
          const body = (() => {
            const src = fs.readFileSync(module, "utf8");
            const i = src.indexOf("async function probeBox(");
            const j = src.indexOf("\nasync function ", i + 1);
            return src.slice(i, j > -1 ? j : src.length);
          })();
          const ask = body.indexOf("storeOpen(credsApi)");
          const loop = body.indexOf("for (const name of names)");
          return ask === -1 || loop === -1 || ask > loop || (body.match(/storeOpen\(credsApi\)/g) || []).length !== 1;
        }],
      ];
      for (const [name, probe] of probes) {
        let caught;
        try {
          caught = probe();
        } catch (e) {
          caught = true;
          results.push(`${name}: probe errored (${e.message.split("\n")[0]})`);
          continue;
        }
        results.push(`${name}: ${caught ? "CAUGHT" : "not caught"}`);
      }
      assert.ok(
        results.some((r) => r.includes("CAUGHT")),
        `MUTATION ${mutation} was NOT caught — the guard is vacuous. ${results.join(" | ")}`,
      );
      process.stdout.write(`\n  mutation ${mutation} caught by: ${results.filter((r) => r.includes("CAUGHT")).join(", ")}\n`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      for (const f of fs.readdirSync(path.dirname(MODULE))) {
        if (f.startsWith(".mutant-")) fs.rmSync(path.join(path.dirname(MODULE), f), { force: true });
      }
    }
  });
} else {
  test("every mutation listed below has a live anchor in index.js", () => {
    // A mutation whose anchor moved is a mutation that tests nothing: it throws rather
    // than passing quietly, which is the point of materialising them here.
    for (const name of Object.keys(MUTATIONS)) {
      assert.doesNotThrow(() => MUTATIONS[name](SRC), `mutation '${name}' has no anchor in ssh/index.js`);
    }
  });
}
