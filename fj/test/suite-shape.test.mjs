// The suite's own acceptance, as a test: the unfiltered suite command must
// EXIT 0 and must PRINT A "# tests" COUNT.
//
// Why this file exists. `node --test test/` in fj/ already exits 0 on node 26 —
// but its default reporter is `spec`, which prints `ℹ tests 6` and no `# tests`
// line. Measured on a fresh clone of main cb20b79:
//
//   node --test test/                     exit 0, "# tests" ABSENT (`ℹ tests 6`)
//   node --test --test-reporter=tap test/ exit 0, `# tests 6`
//
// So the suite could look green in one shape and fail the same acceptance in the
// shape the fleet reads (TAP: `# tests N`), and nothing in-repo asserted the
// count for the SUITE COMMAND: run-all.mjs checks each file it spawns, which is
// one file narrower than the command a reviewer runs, and `node --test test/`
// never executes run-all.mjs itself. package.json's `test` script pins the
// reporter; this file is the gate that says so.
//
// The command it runs is the acceptance VERBATIM and UNFILTERED — `--test <the
// test dir>`, no -run, no per-file loop, against the installed bundle in
// fj/node_modules — so joblogs-e2e and joblogs-flag-values are exercised
// through the same entry point `f` uses, and a per-file pass cannot stand in for
// the suite passing.
//
// Three node-26 facts shaped this file, all measured here rather than assumed:
//
// 1. A nested `node --test` that INHERITS NODE_TEST_CONTEXT prints
//      Warning: node:test run() is being called recursively within a test file.
//               skipping running files.
//    and then reports ZERO tests while exiting 0 — the silent empty green this
//    gate exists to reject, produced by the gate's own nesting. Deleting
//    NODE_TEST_CONTEXT from the child's env lifts it (measured: with it the
//    nested run prints no summary at all; without it, `# tests 6`).
//    NODE_TEST_WORKER_ID is not the trigger. The gate still asserts the warning
//    is absent, so the nesting can never again degrade quietly.
//
// 2. A reporter cannot be selected through env on this node:
//    `NODE_TEST_REPORTER=tap node --test test/` still printed `ℹ tests 6`
//    (measured). It has to be the `--test-reporter` argument, in package.json
//    and in the spawn below.
//
// 3. The nested run must be EXCLUDED from the outer one or the outer runner
//    kills it: with the gate always spawning, the outer report carried
//      # Interrupted while running: test/suite-shape.test.mjs   →   # fail 1
//    node publishes NODE_TEST_CONTEXT in every test process, so that is the
//    exclusion signal: inside the nested child this file registers ONE witness
//    test instead of a second spawner. The nesting is exactly two deep, and the
//    nested count is a real count of the directory.
//
// What this file does NOT claim. The brief's literal command is
// `node --test test/`, and on node 26 that still means the `spec` reporter:
// measured on THIS branch it exits 0 and prints `ℹ tests 8` with no `# tests`
// line. No flag makes bare `node --test test/` emit TAP — `--test-reporter` is an
// argument with no default to override, and NODE_TEST_REPORTER is ignored (fact 2)
// — and making the default reporter print a count would mean reimplementing
// node's reporter machinery inside a uck's test dir, which is not this repo's
// business. So the acceptance is met in its reportable form,
// `node --test --test-reporter=tap test/`, which is what `npm test` runs and what
// the gate below spawns; a bare `node --test test/` stays exit-0-with-no-count on
// this node, and this file states that instead of pretending otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FJ = path.join(HERE, "..");
// Same tokens as package.json's `test`, minus `node`, with the directory
// resolved: the acceptance command, unfiltered.
const SUITE_ARGS = ["--test", "--test-reporter=tap", HERE];

if (process.env.NODE_TEST_CONTEXT) {
  // We are inside the run this file itself spawned: witness, do not spawn.
  test("this file is counted inside the nested suite run", () => {
    assert.ok(process.env.NODE_TEST_CONTEXT, "witness must only register inside a nested run");
  });
} else {
  test('the unfiltered suite command exits 0 and prints a "# tests" count', () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // else the nested run reports 0 tests, silently
    const r = spawnSync(process.execPath, SUITE_ARGS, {
      cwd: FJ,
      stdio: ["ignore", "pipe", "pipe"],
      env,
      timeout: 120000, // a hang is a failure, not a slow pass
    });
    const out = (r.stdout?.toString() ?? "") + (r.stderr?.toString() ?? "");

    assert.equal(
      r.signal,
      null,
      `the unfiltered suite was killed by ${r.signal} (timeout?) — output:\n${out}`,
    );
    assert.equal(r.status, 0, `the unfiltered suite exited ${r.status} — output:\n${out}`);
    assert.doesNotMatch(
      out,
      /recursive within a test file|Interrupted while running/,
      `the nested suite skipped or lost test files — an empty green:\n${out}`,
    );

    // The literal `# tests N` at the start of a line: the TAP summary the
    // acceptance names. `ℹ tests N` — the spec reporter's shape — does NOT
    // satisfy it, and that is the whole point: a run that reports no count is
    // not acceptance, however green its exit code looks.
    assert.match(out, /^TAP version 13$/m, `the nested suite printed no TAP stream:\n${out}`);
    const m = /^# tests (\d+)$/m.exec(out);
    assert.ok(
      m,
      'the unfiltered suite exited 0 but printed no "# tests" summary. output:\n' + out,
    );
    assert.match(out, /^# fail 0$/m, `the unfiltered suite reported failures:\n${out}`);
    // 6 tests ship on main (3 joblogs-e2e + 3 joblogs-flag-values) plus this
    // file's witness. Fewer means a test file went quiet — the swallowed-file
    // shape that cb20b79's own note and run-all.mjs exist to catch.
    assert.ok(
      Number(m[1]) >= 7,
      `expected >= 7 tests, got ${m[1]} — a test file was swallowed:\n${out}`,
    );
  });
}

test("npm test is the command this gate asserts, and it pins the reporter", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(FJ, "package.json"), "utf8"));
  const cmd = pkg?.scripts?.test;
  assert.ok(
    typeof cmd === "string" && cmd.length > 0,
    "fj/package.json declares no test script — `npm test` is not the acceptance",
  );
  assert.match(cmd, /--test-reporter=tap/, `npm test does not pin the TAP reporter: ${cmd}`);
  assert.match(cmd, /(^|\s)--test(\s|$)/, `npm test does not run node --test: ${cmd}`);
  // The tokens this gate spawns must be npm test's tokens (modulo the literal
  // directory it resolves), or the gate proves a command nobody runs.
  assert.deepEqual(
    cmd.split(/\s+/).filter((t) => t !== "node").map((t) => (t === "test/" ? HERE : t)),
    SUITE_ARGS,
    `npm test (${cmd}) drifted from the gated command`,
  );
});
