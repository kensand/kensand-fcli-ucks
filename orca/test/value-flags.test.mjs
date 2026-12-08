// Regression gate for OUR_VALUE_FLAGS.
//
// THE BUG THIS EXISTS FOR. `reason` was advertised by the usage line
// (`cancel <n> --reason <t>`) and guarded on by `item cancel`, but it was missing
// from OUR_VALUE_FLAGS, so parse() never consumed the token and `a.value("reason")`
// was ALWAYS undefined. The consequence is not a wrong value, it is an
// unreachable verb: `item cancel` refuses BEFORE it reaches raw passthrough, so
// `orca bot item cancel` could not be invoked through `f orca` at all, and the
// error told the caller to supply a flag they had just supplied. Measured on the
// broken build:
//   f orca item cancel 99999 --reason 'x'   -> exit 2, "needs --reason <text>"
//   orca bot item cancel 99999 --reason 'x' -> clears that guard (fails later, on auth)
//
// WHY THIS FILE IS NOT DECORATION. orca/test/parse.test.mjs passed 13/13 with
// this defect live, because it asserts the argv of verbs whose behaviour the bug
// did not change. The two assertions below are the ones that go red on the broken
// code: (1) the real argv forwarded for `item cancel`, and (2) the invariant
// derived from this uck's own source, which makes the whole class — any value
// flag a reshape reads but the set omits, or the set lists but no reshape reads —
// fail here instead of shipping.
//
// Run: node --test orca/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(here, "..", "index.js");

// Same recorder trick as parse.test.mjs: assert the ARGV the wrapped CLI actually
// receives, never the text this uck prints. This file must live outside the uck
// dir in tmp because the uck resolves $ORCA_CLI_COMMAND at module-load time.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-orca-flags-"));
const recorder = path.join(tmp, "orca");
fs.writeFileSync(
  recorder,
  '#!/bin/sh\nprintf "%s\\n" "$@" > "$ORCA_TEST_ARGV"\nexit 0\n',
  { mode: 0o755 },
);

function argvFor(runArgs) {
  const out = path.join(tmp, "argv.txt");
  fs.rmSync(out, { force: true });
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { register } = await import(${JSON.stringify(INDEX)});
    const u = register({});
    try { await u.run(${JSON.stringify(runArgs)}, { _: ${JSON.stringify(runArgs)} }, {}); } catch (e) {}
  `], { encoding: "utf8", env: { ...process.env, ORCA_CLI_COMMAND: recorder, ORCA_TEST_ARGV: out } });
  return {
    argv: fs.existsSync(out) ? fs.readFileSync(out, "utf8").split("\n").filter((s) => s !== "") : [],
    status: r.status,
    stderr: r.stderr,
  };
}

// THE SENTINEL — this is the shipped defect, expressed as behavior. The guard is
// a usage error (exit 2) that produces NO argv at all, so "the CLI was never
// reached" is the observable signature of the bug.
test("item cancel with --reason reaches the CLI instead of refusing", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel", "99999", "--reason", "closed by owner"]);
  assert.ok(!/needs --reason/.test(stderr), `refused a correctly-supplied --reason: stderr=${stderr.trim()}`);
  assert.notEqual(status, 2, `exit 2 (usage) with argv=${JSON.stringify(argv)}`);
  assert.deepEqual(argv, ["bot", "item", "cancel", "99999", "--reason", "closed by owner"], `argv=${JSON.stringify(argv)}`);
});

// The guard must still fire when the flag is genuinely absent, and the error must
// not blame the caller for a flag they did supply. That distinction is the whole
// value of the guard, so it is pinned in both directions.
test("item cancel without --reason is still refused, and never reaches the CLI", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel", "99999"]);
  assert.equal(status, 2, `exit=${status}`);
  assert.deepEqual(argv, [], `the CLI was invoked without a reason: ${JSON.stringify(argv)}`);
  assert.match(stderr, /needs --reason/);

  // A supplied --reason must never produce the "you forgot --reason" message.
  const ok = argvFor(["item", "cancel", "99999", "--reason", "x"]);
  assert.ok(!/needs --reason/.test(ok.stderr), `blamed the caller for a supplied flag: ${ok.stderr.trim()}`);
});

// Measured: `f orca item new --title --done-means` accepts "title was provided"
// and forwards `--title --done-means` to the CLI, which answers "--title requires
// a value; it was passed with none." That is the adjacent --title defect (its fix
// is the trivial `a.has("title")`), deliberately NOT folded into this PR.
//
// Values with spaces and values that LOOK like flags are the two ways a
// value-flag set goes wrong in the other direction (eating too much, or too
// little). `--force` is upstream's own boolean sibling; it must survive as a flag
// token, not be swallowed as the reason's value.
test("--reason keeps a multi-word value and does not eat the following boolean", () => {
  const a = argvFor(["item", "cancel", "99999", "--reason", "dropped: superseded by #12"]);
  assert.deepEqual(a.argv, ["bot", "item", "cancel", "99999", "--reason", "dropped: superseded by #12"], `argv=${JSON.stringify(a.argv)}`);

  const b = argvFor(["item", "cancel", "99999", "--reason", "x", "--force"]);
  assert.deepEqual(b.argv, ["bot", "item", "cancel", "99999", "--reason", "x", "--force"], `argv=${JSON.stringify(b.argv)}`);
});

// ---- THE CLASS INVARIANT ----
// A single hand-maintained set, checked against two facts that both live in the
// same file it guards. Deriving them from source is what makes this catch the
// next omission; asserting `reason` alone would only ever re-prove this one.
const src = fs.readFileSync(INDEX, "utf8");
const declared = [...src.matchAll(/const OUR_VALUE_FLAGS = new Set\(\[([^\]]*)\]\)/g)][0][1]
  .split(",")
  .map((s) => s.replace(/["\s]/g, ""))
  .filter(Boolean);
const readByReshape = [...src.matchAll(/a\.value\(\s*"([a-z][a-z0-9-]*)"\s*\)/g)].map((m) => m[1]);
// Only the `--flag <value>` forms inside the USAGE string count as advertised.
const usageBlock = (src.match(/const USAGE =([\s\S]*?);/) || ["", ""])[1];
const advertised = [...usageBlock.matchAll(/--([a-z][a-z0-9-]*)\s*</g)].map((m) => m[1]);

// The invariant is about CONSUMABILITY. Flags this uck forwards VERBATIM (raw
// passthrough) may stay unlisted on purpose — parse() consuming their value would
// rewrite an argv this uck does not own (measured correct while unlisted: `item
// comment --text`, `item new --done-means`, `item new --description`). The
// forbidden combination is READ + UNLISTED: a.value() is then permanently
// undefined, so any guard on it is unsatisfiable. That is how --reason broke.
//
// KNOWN-PENDING LEDGER — findings NOT fixed in this PR, listed so the invariant
// can be green without hiding them. This is the opposite of a whitelist: each
// entry is a named defect, and an entry may only be removed by fixing the flag.
// An exception that merely covered the shipped defect is how parse.test.mjs came
// to pass 13/13 while `item cancel` was unreachable, so a silent whitelist here is
// the failure mode this file exists to prevent.
const READ_FORWARDED_EXCEPTIONS = new Set([
  // title: advertised by usage, forwarded verbatim by the raw `item add` path, and
  // read by a.value("title") in the `item new` guard anyway. That read is dead code:
  // an unlisted flag never gets a value, so it is undefined and only the /--title/
  // regex branch fires. Measured consequence — `f orca item new --title --done-means`
  // reports "title was provided" and forwards `--title --done-means`, which upstream
  // refuses with "--title requires a value; it was passed with none." Fix is the
  // trivial a.has("title"); a different mechanism from the `reason` fix, so the PR
  // reports it rather than folding it in.
  "title",
]);

// Second, DIFFERENT axis: flags advertised by usage that this uck forwards VERBATIM
// on a raw path. These are legitimately absent from OUR_VALUE_FLAGS — consuming
// their values would rewrite an argv this uck does not own. Measured forwarding
// correctly while unlisted: `item comment --text`, `item new --done-means`,
// `item new --description`. `title` appears in BOTH sets, which is precisely the
// finding: it is forwardable, yet a reshape reads it.
const FORWARDED_VERBATIM = new Set(["title", "done-means", "description", "text"]);

test("every value flag a reshaped verb reads is consumable", () => {
  const missing = [...new Set(readByReshape)]
    .filter((n) => !declared.includes(n))
    .filter((n) => !READ_FORWARDED_EXCEPTIONS.has(n));
  assert.deepEqual(
    missing,
    [],
    `a.value() reads flags the set does not consume, so they are ALWAYS undefined and any guard on them is unsatisfiable: ${missing.join(", ")}`,
  );
  // Sanity: the derivation is not silently matching nothing.
  assert.ok(readByReshape.length >= 8, `expected the source scan to find value-flag reads, got ${readByReshape.length}`);
});

test("OUR_VALUE_FLAGS has no member no reshaped verb reads", () => {
  const dead = declared.filter((n) => !readByReshape.includes(n));
  assert.deepEqual(dead, [], `set members nothing reads still consume a value token the caller did not offer us: ${dead.join(", ")}`);
});

// Every advertised value flag is either consumable or accounted for above; --reason
// specifically must stay visible to the scan or this file cannot catch its return.
test("every --flag <value> advertised in usage is consumable", () => {
  const missing = [...new Set(advertised)].filter((n) => !declared.includes(n) && !FORWARDED_VERBATIM.has(n));
  assert.deepEqual(missing, [], `usage advertises value flags that are not in OUR_VALUE_FLAGS: ${missing.join(", ")}`);
  assert.ok(advertised.includes("reason"), `the usage scan lost --reason, so this test cannot catch the bug: ${advertised.join(", ")}`);
});
