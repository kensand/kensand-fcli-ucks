// The line between "this box could not check that" and "a check failed".
//
// Why this file exists. PR #29's CI run had a suite that skipped 54 of 65 rungs and
// exited 1, and the root runner could only describe it as `FAIL`. With one word for
// both truths, the only ways to make CI green were to delete the assertions or to
// make the skip silent — both forbidden. So INCOMPLETE was added: a suite may exit 0
// while loudly reporting rungs it could not run, and the summary says so in its own
// row instead of calling it PASS.
//
// That is a loosening, and a loosening without a guard is how a green CI stops
// meaning anything. Three properties are pinned here:
//   (1) skipping loudly does NOT block — that is the point, and it is what lets the
//       vacuity-guard step run instead of being skipped by GitHub;
//   (2) skipping loudly is NOT reported as PASS — the run states what it verified;
//   (3) a REAL failure still blocks, and a suite cannot buy exit 0 by claiming to be
//       incomplete while a test actually failed.
//
// (3) is the dangerous direction: it is the escape hatch. It is tested, not asserted
// in a comment.
//
// Concurrency: this file mutates another uck's test dir, exactly as
// missing-dep-contract.test.mjs does, for the reason documented there — Node runs
// top-level tests concurrently, so a stub left in ssh/test/ is read by sibling
// guards. All mutations therefore live inside ONE test, sequential by construction,
// each restoring ssh before the next.
//
// The marker contract (FCLI_RUNGS) is exercised here too, including the shape that
// motivated it: a test FILE's own stdout is re-emitted through Node's TAP reporter,
// which escapes a leading "#", so the token deliberately contains no leading hash.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNG_TALLY_TOKEN, formatRungTally, parseRungTally } from "./lib/missing-deps.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");

const runRoot = (args) => spawnSync(process.execPath, [path.join(ROOT, "test", "run-all.mjs"), ...args], {
  encoding: "utf8",
  timeout: 900000,
  // Strip the parent's runner identity, or the child refuses to run files and this
  // guard would assert over an empty run. FCLI_SELF_TEST goes with FCLI_ROOT_RUN: the
  // pair describes one runner's relationship to its parent, and a stale FCLI_SELF_TEST
  // would make a nested harness believe a guard suite is already running above it.
  env: (() => {
    const e = { ...process.env };
    // FCLI_SELF_TEST goes with FCLI_ROOT_RUN: the pair describes ONE runner's relation
    // to ITS parent, and run-all.mjs reads it to decide whether the `test` row is a
    // duplicate of the process above it. A stale FCLI_SELF_TEST inherited across a
    // grandchild would make a nested root run skip its own guards and report
    // `suites that ACTUALLY RAN: 0`, which is the failure these guards then blame on
    // the runner. Same reason NODE_TEST_CONTEXT is stripped two lines above.
    for (const k of ["NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID", "NODE_TEST_REPORTER", "FCLI_ROOT_RUN", "FCLI_SELF_TEST"]) delete e[k];
    return e;
  })(),
});

test("the rung-tally marker is parsed from real TAP-escaped output, and survives without a leading hash", () => {
  // Unit side of the contract: one line, exact fields, nothing else accepted.
  assert.equal(parseRungTally("nothing here"), null, "a suite with no marker must read as null, not zero");
  const t = parseRungTally(formatRungTally({ pass: 11, fail: 0, skipped: 54 }));
  assert.deepEqual(t, { passed: 11, failed: 0, skipped: 54, incomplete: true, ok: false });
  assert.equal(parseRungTally(formatRungTally({ pass: 66, fail: 0, skipped: 0 })).incomplete, false);
  assert.equal(parseRungTally(formatRungTally({ pass: 5, fail: 1, skipped: 0 })).ok, false);

  // Malformed and duplicated markers must be REJECTED, not treated as absent: a suite
  // that prints the line twice, or prints half of it, is not allowed to look complete.
  assert.ok(parseRungTally(`x ${RUNG_TALLY_TOKEN} passed=1 failed=0 skipped=0\ny ${RUNG_TALLY_TOKEN} passed=1 failed=0 skipped=0`).invalid);
  assert.ok(parseRungTally(`${RUNG_TALLY_TOKEN} passed=1 failed=oops skipped=0`).invalid);

  // The measured reason for the token's spelling: inside a `node --test` file the
  // reporter escapes a leading hash. `# ##FCLI_RUNGS …` therefore had to be abandoned
  // for a hash-free token, and this asserts the escaped form is still read.
  const escaped = `# \\#\\#${RUNG_TALLY_TOKEN} passed=2 failed=0 skipped=9`;
  assert.equal(parseRungTally(escaped).skipped, 9, "the escaped shape a TAP suite actually emits must parse");

  // parseTap() demands exactly one "# tests N" line, so the marker line must never
  // carry one — otherwise emitting it would turn a suite UNRUNNABLE.
  assert.ok(!/^#/.test(formatRungTally({ pass: 1, fail: 0, skipped: 1 }).trim()), "marker must not start with #");
  assert.ok(!/#\s*tests\s/.test(formatRungTally({ pass: 1, fail: 0, skipped: 1 })), "marker must not contain a '# tests' shape");
});

test("a loudly-incomplete suite does not block, is not called PASS, and cannot disguise a real failure", () => {
  const uck = "ssh";
  const runner = path.join(ROOT, uck, "test", "run-all.mjs");
  const injected = path.join(ROOT, uck, "test", "zz-injected-incomplete.test.mjs");
  // existsSync BEFORE readFileSync. As written, a missing runner threw ENOENT out of the
  // read, so the next line — the precondition that would name the real problem — could
  // never run, and the RED named a file path instead of the missing entry point. Same
  // ordering the sibling guard in missing-dep-contract.test.mjs now uses.
  assert.ok(existsSync(runner), `${runner} must exist: this guard mutates it to prove the runner distinguishes INCOMPLETE from FAIL`);
  const original = readFileSync(runner, "utf8");
  assert.ok(!existsSync(injected), "the injected filename must not already exist");
  assert.ok(!existsSync(path.join(ROOT, uck, "test", "zz-injected-must-fail.test.mjs")), "a sibling guard left debris behind");

  const summary = () => {
    const r = runRoot(["--quiet", uck]);
    return { status: r.status, out: r.stdout + r.stderr };
  };

  try {
    // (1) + (2) The suite ran tests, skipped one, exited 0. It must NOT block (that is
    //     the whole point: a red exit would make GitHub skip every later step, which is
    //     how the "test step proved something" guard never ran) and it must NOT be
    //     reported PASS (a run that skipped checks verified less than it claims).
    writeFileSync(
      injected,
      'import { test } from "node:test";\n' +
        'import assert from "node:assert/strict";\n' +
        `test("injected: a check this box cannot make", { skip: "injected precondition absent" }, () => { assert.equal(1, 2); });\n` +
        'test("injected: the check that did run", () => { assert.equal(1, 1); });\n',
    );
    let { status, out } = summary();
    assert.equal(status, 0, `a skipped rung must not block the run, got ${status}\n${out.slice(-2000)}`);
    assert.match(out, /INCOMPLETE/, `the summary must say INCOMPLETE:\n${out.slice(-2000)}`);
    assert.ok(!/PASS +ssh/.test(out), `an incomplete uck must not be reported PASS:\n${out.slice(-2000)}`);
    assert.match(out, /blocking: 0/, "the blocking count must stay zero");
    rmSync(injected, { force: true });

    // (3a) The escape hatch: a suite that skipped things AND had a test actually fail.
    //      "I also skipped some rungs" must not purchase a green.
    writeFileSync(
      injected,
      'import { test } from "node:test";\n' +
        'import assert from "node:assert/strict";\n' +
        `test("injected: skippable", { skip: "injected" }, () => {});\n` +
        'test("injected: real failure", () => { assert.equal(1, 2); });\n',
    );
    ;({ status, out } = summary());
    assert.equal(status, 1, `a real failure must block even alongside skips, got ${status}\n${out.slice(-2000)}`);
    assert.match(out, /FAIL +ssh/, "the summary must name the failing uck, not an incomplete one");
    assert.match(out, /injected: real failure/, "the failing test must be named");
    assert.match(out, /blocking: [1-9]/, "the blocking count must be non-zero");
    rmSync(injected, { force: true });
    assert.equal(summary().status, 0, "removing the injected file must return ssh to green");

    // (3b) The other half of the hatch, and the one the exit-code change opened: a file
    //      that claims skipped rungs in its own tally while exiting 0 with no real test
    //      failure is incomplete; a file that exits NON-ZERO is still FAIL, whatever it
    //      claims about skips. Loud-incomplete is exit 0, never "exit 1 but please
    //      read it as a skip" — that ambiguity is what this change removed.
    writeFileSync(injected, 'process.stdout.write("injected: claiming skips\\n");\nprocess.exit(1);\n');
    ;({ status, out } = summary());
    assert.equal(status, 1, `a non-zero suite must block whatever it claims, got ${status}\n${out.slice(-2000)}`);
    assert.match(out, /FAIL +ssh/, "a non-zero exit must be FAIL, never INCOMPLETE");
    rmSync(injected, { force: true });
  } finally {
    rmSync(injected, { force: true });
    if (readFileSync(runner, "utf8") !== original) writeFileSync(runner, original);
  }
});
