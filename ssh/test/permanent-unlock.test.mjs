// f ssh must ASK creds whether the store is open, not infer it from the lockfile.
//
// Bug (fleet ticket t-fssh-unlock-bug): cmdStatus() did `const locked =
// !credsUnlocked()`, and credsUnlocked() read ~/.f/.creds-daemon requiring
// `lf.start + lf.ttl*1000 > now`. Under `f creds unlock --permanent` — the key-file
// path, and the only path a headless guest has, since there is no TTY for an
// interactive unlock — the store is genuinely open but the lockfile carries no
// usable ttl, so the arithmetic is NaN and the comparison is false (and an
// `!lf.ttl` guard rejects `ttl:null` outright): "expired at t=0". `f ssh status`
// printed "creds locked" while every other `f` command worked and `f creds status`
// said "unlocked (permanent, key file)". Host access failed with creds perfectly
// healthy, and the remedy it named ("f creds unlock") was already done.
//
// The tests pin the CONTRACT shape (ask creds — credsApi, or `f creds status`
// when no credsApi is handed in — and never read the lockfile) rather than an
// implementation detail, because a probe-first implementation can pass a naive
// "is it unlocked" test and still re-create this ticket: probing the socket never
// triggers creds' key-file revival. There is no lockfile fallback at all now:
// grep for `.creds-daemon` in the runtime source and it must not appear.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");

const bodyOf = (name) => {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start > -1, `${name}() not found in ssh/index.js — renamed?`);
  const nextNormal = SRC.indexOf("\nfunction ", start + 1);
  const nextAsync = SRC.indexOf("\nasync function ", start + 1);
  const end = Math.min(
    nextNormal > -1 ? nextNormal : SRC.length,
    nextAsync > -1 ? nextAsync : SRC.length,
  );
  return SRC.slice(start, end);
};

test("f ssh status no longer derives 'locked' from the .creds-daemon lockfile", () => {
  const status = bodyOf("cmdStatus");
  assert.doesNotMatch(
    status,
    /const locked = !credsUnlocked\(\)/,
    "status still derives 'locked' from the lockfile — blind to a permanent key-file unlock",
  );
  assert.match(
    status,
    /storeOpen/,
    "status must ask creds whether the store is open (CONTRACT C0: ask, don't peek)",
  );
});

test("storeOpen asks credsApi and NEVER re-implements creds' lockfile check", () => {
  const probe = bodyOf("storeOpen");
  assert.match(probe, /credsApi/, "storeOpen never consults credsApi");
  // The fix is "no second reader": there is no lockfile read anywhere in the uck.
  assert.doesNotMatch(
    probe,
    /credsUnlocked\(|\.creds-daemon/,
    "storeOpen reads the lockfile again — that is the split-brain this uck exists to stop",
  );
  assert.ok(
    !/function credsUnlocked\b/.test(SRC),
    "credsUnlocked() is back: the lockfile reader must be deleted, not patched",
  );
});

test("no ssh source reads ~/.f/.creds-daemon (grep-style: one interface, one state machine)", () => {
  // CONTRACT C0: "unlocked" is creds' decision, not something a consumer computes.
  // The fix for `f creds unlock --permanent` reading as "expired at t=0" was, in
  // fj's words, "grep for .creds-daemon and delete it, do not add a second reader".
  // Read the runtime source (comments stripped) so prose explaining the bug cannot
  // satisfy this: no ssh code may open the lockfile.
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  assert.doesNotMatch(
    code,
    /\.creds-daemon/,
    "ssh source reads the creds lockfile — ask credsApi instead (no second reader)",
  );
});

test("storeOpen accepts a permanent unlock (ttl null, permanent true) as OPEN", async () => {
  const { storeOpen } = await import("../index.js");
  // creds' own status for `f creds unlock --permanent` is {unlocked:true,
  // permanent:true, remainingMs:…}; no arithmetic on ttl happens here at all.
  assert.equal(
    await storeOpen({ status: async () => ({ unlocked: true, permanent: true, remainingMs: 1 }) }),
    true,
    "a permanent unlock must be accepted as open",
  );
  assert.equal(await storeOpen({ list: async () => [] }), true, "a store that answers a read is open");
});

test("a real TTL expiry is still refused (locked verdict is honoured)", async () => {
  const { storeOpen } = await import("../index.js");
  assert.equal(
    await storeOpen({ status: async () => ({ unlocked: false }) }),
    false,
    "creds says locked (ttl expired) — storeOpen must return false, not guess open",
  );
  assert.equal(
    await storeOpen({ list: async () => { throw Object.assign(new Error("creds are locked"), { kind: "locked" }); } }),
    false,
    "a locked read is a locked store",
  );
});

test("storeOpen returns true for a permanent unlock the lockfile cannot see", async () => {
  const { storeOpen } = await import("../index.js");
  // The real situation on every headless guest: credsApi answers, lockfile does not.
  const open = await storeOpen({ status: async () => ({ unlocked: true }) });
  assert.equal(open, true, "a credsApi that reports unlocked must win over the lockfile");
  // And a store that merely answers a read is open.
  const open2 = await storeOpen({ list: async () => [] });
  assert.equal(open2, true, "a store that answers a read is open by definition");
});

test("cmdStatus reports unlocked where the old code reported locked", async () => {
  const { cmdStatus } = await import("../index.js");
  const lines = [];
  const realLog = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    await cmdStatus({ list: async () => [], get: async () => { throw new Error("no key"); } }, {});
  } finally {
    console.log = realLog;
  }
  const credsLine = lines.find((l) => l.startsWith("creds\t"));
  assert.ok(credsLine, "status printed no creds line");
  // Compare the FIELD VALUE. "unlocked" contains the substring "locked", so a
  // regex like /locked/ passes on a correct answer — a test that cannot fail is
  // worse than no test at all.
  assert.equal(
    credsLine.split("\t")[1],
    "unlocked",
    "status must say unlocked under a live credsApi (permanent key-file unlock)",
  );
});
