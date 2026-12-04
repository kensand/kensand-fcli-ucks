// f ssh must ASK creds whether the store is open, not infer it from the lockfile.
//
// Bug (fleet ticket t-fssh-unlock-bug): cmdStatus() did `const locked =
// !credsUnlocked()`, and credsUnlocked() read ~/.f/.creds-daemon requiring
// `lf.start + lf.ttl*1000 > now`. Under `f creds unlock --permanent` — the key-file
// path, and the only path a headless guest has, since there is no TTY for an
// interactive unlock — the store is genuinely open but the lockfile carries no
// usable ttl, so the arithmetic is NaN and the comparison is false. `f ssh status`
// printed "creds locked" while every other `f` command worked and `f creds status`
// said "unlocked (permanent, key file)". Host access failed with creds perfectly
// healthy, and the remedy it named ("f creds unlock") was already done.
//
// The tests pin the CONTRACT shape (ask creds first; the lockfile is only a
// fallback) rather than an implementation detail, because a probe-first
// implementation can pass a naive "is it unlocked" test and still re-create this
// ticket: probing the socket never triggers creds' key-file revival.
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

test("storeOpen asks creds first and keeps the lockfile only as a fallback", () => {
  const probe = bodyOf("storeOpen");
  const credsAt = probe.search(/credsApi/);
  const lockAt = probe.search(/credsUnlocked\(\)/);
  assert.ok(credsAt > -1, "storeOpen never consults credsApi");
  assert.ok(lockAt > -1, "storeOpen should keep the lockfile as a fallback");
  assert.ok(
    credsAt < lockAt,
    "storeOpen consults the lockfile BEFORE creds; a peek-first check answers from its own guess and never triggers creds' key-file revival",
  );
});

test("storeOpen treats a permanent (ttl-less) unlock as open, not NaN-locked", () => {
  const probe = bodyOf("storeOpen");
  assert.match(
    probe,
    /ttl == null|!Number\.isFinite/,
    "storeOpen must distinguish 'no ttl because the unlock is permanent' from 'expired'",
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
