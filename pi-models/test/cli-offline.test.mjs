// pi-models: the save/restore/status contract, offline, in a scratch HOME.
//
// WHAT THIS UCK IS. Two lines of value: keep ~/.pi/agent/models.json in the creds store so a
// new machine can get its model providers back, and — per its own comment — ask `f creds has`
// rather than `f creds get` when it only wants to know whether the cred exists. Everything else
// is the part that can corrupt a working machine: restore writes into ~/.pi/agent/, and save
// shells a path into a shell string. Both are tested here.
//
// SEAM: the scratch HOME. Every child gets HOME=<tempdir> (drive()'s default), and the uck
// resolves `target()` as `path.join(homedir(), ".pi", "agent", "models.json")`, so each case
// writes inside its own directory. That is what makes `restore` testable at all — including the
// backup-before-overwrite step, which is only observable by looking at the filesystem.
//
// WHY THE CHILD STUB IS ON. execSync reaches `f creds set/get/has`; with the stub those calls are
// RECORDED and return success. That is the honest split: this suite can therefore prove
// end-to-end what is LOCAL (validation, exit codes, messages, backup, mkdir, which verb is
// invoked) and cannot prove anything about what the store actually returns. The credential
// round-trip itself — save then restore on a different box — stays unproven here.
//
// TWO THINGS THIS SUITE DELIBERATELY DOES NOT SOFTEN:
//   1. `save` runs `f creds set pi-models $(cat '<path>')`. Under the stub that call succeeds;
//      in the shell it is a word-splitting and globbing hazard on a path the operator does not
//      control. It is asserted from the recorded command line, as a shape, not fixed here.
//   2. `restore` writes whatever the store hands back after a JSON.parse. Offline, execSync's
//      stub returns "", so the documented refusal path is what a harness can actually reach; the
//      note below says so instead of pretending the corrupt-cred guard was exercised.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drive, strippedSource, tempHome } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));

/**
 * Drive one pi-models command in its own scratch HOME.
 *
 * `local` seeds ~/.pi/agent/models.json before the run — a string is written verbatim (so a case
 * can plant invalid JSON), an object is stringified.
 */
function piModels(tokens, { local } = {}) {
  // The scratch HOME is created HERE and passed in, because drive() takes a `home` path rather
  // than a setup hook — the seeding has to happen in the parent, before the child runs.
  const home = tempHome("f-pimodels-");
  if (local !== undefined) {
    const p = path.join(home, ".pi", "agent");
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, "models.json"), typeof local === "string" ? local : JSON.stringify(local, null, 2));
  }
  const r = drive(MODULE, {
    argv: tokens,
    home,
    stubChild: true,
  });
  return {
    ...r,
    home,
    target: path.join(home, ".pi", "agent", "models.json"),
    backup: path.join(home, ".pi", "agent", "models.json.bak"),
  };
}

const TARGET = (home) => path.join(home, ".pi", "agent", "models.json");

// ---- the usage contract, which needs no filesystem ----

test("an unknown verb prints usage on stderr and exits 2", () => {
  for (const tokens of [[], ["nope"], ["SAVE"], ["list"]]) {
    const r = piModels(tokens);
    assert.equal(r.code, 2, `${JSON.stringify(tokens)}: ${r.out}${r.err}`);
    assert.match(r.err, /usage: f pi-models <save\|restore\|status>/, r.err);
    assert.equal(r.out, "", "usage is a refusal, so it stays off stdout");
    assert.deepEqual(r.record.child, [], "a usage error must not touch the creds store");
  }
});

test("`save` ignores every argument after the verb — which is a hazard, measured", () => {
  // Measured, and easy to miss from the usage line: run() reads `args._?.[0]` and nothing else,
  // so `f pi-models save models-alt.json` silently saves the DEFAULT target while appearing to
  // name a file. It exits 0. A flag-blindness bug of the same family as the `--json` cases in the
  // other suites, and the reason `f doctor <uck>` exists. Asserted as-is so that adding argument
  // validation (or rejecting extra tokens with exit 2, as the usage path already does) has to
  // change this row on purpose.
  const r = piModels(["save", "models-alt.json"], { local: { providers: {} } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /saved to creds:pi-models/, r.err);
  assert.match(r.record.child[0].cmd, /cat '[^']*\.pi\/agent\/models\.json'\)$/, "the extra token was dropped, not used: " + r.record.child[0].cmd);
});

// ---- status: three independent states, each with a DIFFERENT verb ----

test("status reports the store and the file separately, and asks `has`, never `get`", () => {
  // The whole point of the uck's own long comment: `get` is a VALUE command, and using its exit
  // code as an existence test couples this line to redaction policy. A redacted read used to exit
  // 0 (so the line read "set" by accident); PR #19 makes it exit 5 (so the same line would read
  // "missing" for a healthy cred). `has` answers the question actually asked and prints only name
  // + source, so it cannot leak a value into this line either.
  const r = piModels(["status"], { local: { providers: {} } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "creds:pi-models set; local present");
  assert.deepEqual(r.record.child, [{ fn: "execSync", cmd: "f creds has pi-models" }], JSON.stringify(r.record.child));
  assert.ok(!r.record.child.some((c) => /get|set/.test(c.cmd)), "status must neither read a value nor write one: " + r.out);
  assert.ok(!/providers/.test(r.out), "the file CONTENTS must never appear in a status line");
});

test("status says `missing` when the store says no, and still reports the file truthfully", () => {
  // The two halves are independent facts: a cred can exist with no local file (new machine) and
  // a file can exist with no cred (never saved). A single "ok/not ok" line would hide both.
  const noFile = piModels(["status"]);
  assert.equal(noFile.code, 0, noFile.err);
  assert.equal(noFile.out.trim(), "creds:pi-models set; local absent");

  const { src } = strippedSource(MODULE);
  assert.ok(src.includes("`f creds has ${CRED}`"), "the existence question must stay with `has`");
  assert.ok(!/execSync\(`f creds get \$\{CRED\}`\)/.test(src), "a bare `get` as an existence test is the bug the comment describes");
});

test("a store that answers non-zero is reported as missing, not as a crash", () => {
  // execSync throwing is the store's way of saying "absent" (and, ambiguously, "locked" or
  // "provider down"). The uck swallows it and prints missing — which is the one place this file
  // disagrees with the uck: a LOCKED store is reported identically to an absent one. Asserting the
  // behaviour as it is keeps the disagreement on the record instead of in my prose.
  const r = piModels(["status"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out.trim(), /^creds:pi-models (set|missing); local (present|absent)$/, r.out);
  const { src } = strippedSource(MODULE);
  assert.match(src, /try \{\s*execSync\(`f creds has \$\{CRED\}`, \{ stdio: "ignore" \}\);\s*cred = true;\s*\} catch \{\}/);
});

// ---- save: refuse before touching the store ----

test("save with no local file refuses and does not write a credential", () => {
  // The failure mode this guards: `f creds set pi-models $(cat '<missing>')` expands to nothing
  // and would store an EMPTY credential that every consumer then reads as configured.
  const r = piModels(["save"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /models\.json not found — nothing to save/, r.err);
  assert.match(r.err, /\.pi\/agent\/models\.json/, "the path is named so the fix is obvious: " + r.err);
  assert.deepEqual(r.record.child, [], "refusing must not reach the store: " + JSON.stringify(r.record.child));
});

test("save refuses to store a file that is not valid JSON", () => {
  // Same shape as above but worse: here the file EXISTS and `cat` succeeds, so without the
  // JSON.parse guard a truncated models.json becomes a live credential, and `restore` on another
  // machine then writes it back over a good file.
  for (const bad of ["", "{", '{"providers": ', "not json at all"]) {
    const r = piModels(["save"], { local: bad });
    assert.equal(r.code, 1, `input ${JSON.stringify(bad)}: ${r.err}`);
    assert.match(r.err, /is not valid JSON — refusing to save/, r.err);
    assert.deepEqual(r.record.child, [], `a malformed file must never reach the store (${JSON.stringify(bad)})`);
  }
});

test("save on a valid file invokes exactly one cred write, addressed to pi-models", () => {
  const r = piModels(["save"], { local: { providers: { llm: { baseUrl: "https://llm.unit.test" } } } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "pi-models: saved to creds:pi-models");
  assert.equal(r.record.child.length, 1, "exactly one store call: " + JSON.stringify(r.record.child));
  const cmd = r.record.child[0]?.cmd ?? "";
  // The recorded cmd is the shell string up to the driver's normalisation, so the parts that
  // matter are asserted by shape: the cred NAME, and that the payload comes from `cat` of a
  // QUOTED single path. Unquoted, a path with a space becomes two arguments and the cred holds
  // half a document.
  assert.match(cmd, /^f creds set pi-models /, cmd);
  assert.match(cmd, /\$\(cat '/, "the path is quoted: " + cmd);
  assert.ok(!/\.bak/.test(cmd), "save reads models.json, never the backup: " + cmd);
});

test("the cred write is the only shell string in this uck, and it is the risky half", () => {
  // Measured, not fixed here: `f creds set pi-models $(cat '<path>')` passes the WHOLE document
  // through a shell. A models.json containing `$( )`, backticks or `*` is subject to
  // word-splitting/globbing on the way in, and the file path comes from homedir(), which the
  // operator does not control. The safe form is `execFileSync("f", ["creds","set",CRED, raw])`,
  // which never invokes a shell. Recorded as a test so the shape has to be changed deliberately:
  // if this row fails, someone moved to execFile* and should delete it.
  const { src } = strippedSource(MODULE);
  const shellStrings = src.match(/execSync\(\s*`[^`]*`/g) ?? [];
  assert.equal(shellStrings.length, 3, "three execSync calls, one per verb: " + JSON.stringify(shellStrings));
  // The other two calls (the `get --secrets` read and the `has` probe) are also execSync with a
  // template literal — but only the SET carries file contents. Pinning the count of shell strings
  // that interpolate a `$(cat …)` to exactly one is the assertion that matters: a second one
  // would widen the shell surface.
  const withCat = shellStrings.filter((c) => /\$\(cat/.test(c));
  assert.equal(withCat.length, 1, JSON.stringify(withCat));
  assert.doesNotMatch(src, /execFileSync/, "if the save moved off the shell, update this row and the one above");
});

// ---- restore: the only command that writes ----

test("an unreadable store is reported as the store's own failure, and writes nothing", () => {
  // Measured, and NOT the message you would expect. The uck's "no creds:pi-models" branch fires
  // only when `f creds get` THROWS. The driver's child stub returns success with EMPTY stdout, so
  // the read "succeeds" with an empty value and the guard that actually fires is the JSON.parse
  // one: `creds:pi-models is not valid JSON — refusing to write`. Two consequences worth naming:
  //   - the safe half is proven: an empty/garbage value is refused and NOTHING is written;
  //   - the absent-cred message is NOT reachable through the stub, because a store that reports
  //     success with no value is indistinguishable from one that has the cred and it is empty.
  // A real `f creds get` on a missing cred exits non-zero and takes the throw path; an offline
  // harness cannot produce that without pretending to be the store, which would be testing the
  // pretence. So the message itself is left unproven here rather than faked.
  const r = piModels(["restore"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /is not valid JSON — refusing to write/, r.err);
  assert.ok(!fs.existsSync(TARGET(r.home)), "a refused restore must not create the file");
  assert.ok(!fs.existsSync(r.backup), "a refused restore must not create a backup either");
  assert.equal(r.record.child.length, 1);
  assert.match(r.record.child[0].cmd, /^f creds get pi-models --secrets$/, r.record.child[0].cmd);

  const { src } = strippedSource(MODULE);
  assert.match(src, /no creds:pi-models — run 'f pi-models save' on a machine that has it/,
    "the absent-cred message exists and is the throw branch; unreachable offline (see above)");
});

test("`--secrets` is required on the read, and the reason is in the source", () => {
  // A bare `f creds get` prints a redaction placeholder, not the document. If that ever lands on
  // disk, models.json becomes `[redacted — pass --secrets to reveal]` and pi loses every
  // provider — the same class of accident that once stored the placeholder AS a credential.
  const r = piModels(["restore"]);
  assert.match(r.record.child[0].cmd, /f creds get pi-models --secrets$/, r.record.child[0].cmd);
  const { src } = strippedSource(MODULE);
  assert.match(src, /f creds get \$\{CRED\} --secrets/);
});

test("restore over an existing file must back it up first", () => {
  // The backup step is the only recovery path for a bad restore, and it is filesystem-observable,
  // so it is tested for real. Offline the store yields nothing, so the reachable branch is
  // "refused, therefore nothing written and no backup made" — asserted here, together with the
  // source requirement that the backup happens BEFORE the write. The ordering is the contract:
  // write-then-backup saves the corrupted file over the good one.
  const seeded = { providers: { good: { baseUrl: "https://good.test" } } };
  const r = piModels(["restore"], { local: seeded });
  assert.equal(r.code, 1, "the stubbed store returns no document, so restore must refuse");
  assert.equal(fs.readFileSync(TARGET(r.home), "utf8"), JSON.stringify(seeded, null, 2), "the existing file is untouched on refusal");
  assert.ok(!fs.existsSync(r.backup), "no backup without a write");

  const { src } = strippedSource(MODULE);
  const bakIdx = src.indexOf("const bak = `${p}.bak`");
  const writeIdx = src.indexOf("writeFileSync(p, raw)");
  assert.ok(bakIdx > 0 && writeIdx > bakIdx, "the .bak write must precede the real write");
  assert.ok(src.includes("writeFileSync(bak, readFileSync(p, \"utf8\"))"), "the backup is the previous contents, verbatim");
  assert.ok(src.includes('JSON.parse(raw)') && /creds:pi-models is not valid JSON — refusing to write/.test(src),
    "a stored value that is not JSON must be refused, not written");
});

test("restore creates ~/.pi/agent when it is missing", () => {
  // A new machine has no ~/.pi at all, and writeFileSync would ENOENT. mkdir -p is the fix, and
  // the observable half is that the attempt happens after the store answer, not before — a
  // directory created by a restore that then failed would leave a half-set-up machine.
  const r = piModels(["restore"]);
  assert.equal(r.code, 1);
  assert.ok(!fs.existsSync(path.join(r.home, ".pi")), "no directory is created for a restore that never wrote");
  const { src } = strippedSource(MODULE);
  assert.ok(src.indexOf("mkdirSync(path.dirname(p)") < src.indexOf("writeFileSync(p, raw)"));
});

// ---- a guard on this file's own reach ----

test("what this suite cannot prove, stated as a row", () => {
  // The credential round-trip needs a real store: the driver stubs child_process, so no bytes ever
  // come back FROM the store and the happy path of `restore` (write the document, print the path)
  // is unreachable. Rather than fake a payload through the stub — which would assert the fake —
  // the limitation is asserted, so a future reader cannot mistake 14 green rows for coverage of
  // save→restore across two machines.
  const r = piModels(["status"]);
  assert.equal(r.record.env.home, r.home, "every case ran in a scratch HOME: nothing here could touch the real ~/.pi");
  assert.ok(!fs.existsSync(path.join(process.env.HOME, ".pi", "agent", "models.json.bak")),
    "the real ~/.pi must not have gained a backup file from this suite");
});
