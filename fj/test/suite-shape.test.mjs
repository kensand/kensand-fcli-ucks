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
// fj/node_modules — so joblogs-e2e and joblogs-flag-values are exercised through
// the same register().run() entry point `f` uses, and the TAP line count is what
// is compared, not an exit code alone.
//
// SCOPE, stated so nobody over-reads this gate: what is pinned is the COMMAND
// `node --test --test-reporter=tap test/`, i.e. `npm test`. A bare
// `node --test test/` with NO flag still prints `ℹ tests` and no `# tests`,
// because node picks `spec` when nothing names a reporter, and on node v26.14.0
// there is no supported way to change that default without a flag. Measured, all
// dead: NODE_TEST_REPORTER is ignored; package.json's `test.reporter` /
// `test.reporterDestination` are parsed but not applied (four shapes in a scratch
// package: `["tap"]`, `["tap"]` + destinations, two strings, the `{tap:"stdout"}`
// map); the paired form `--test-reporter=a,b --test-reporter-destination=x,y`
// makes node resolve the literal string "tap,<path>" as a module
// (ERR_MODULE_NOT_FOUND, exit 7); node's built-in reporters are not importable
// (`node:internal/test_runner/reporter/tap` → ERR_UNKNOWN_BUILTIN_MODULE), so a
// custom reporter cannot wrap `tap`; `test/index.js` is never loaded for a
// directory run (a debug reporter listed the executed files — three `.test.mjs` —
// and an `index.js` marker in the same directory never appeared), so nothing runs
// early enough to change the default; and `dot`/`junit` emit no `# tests` line.
// `--test-reporter=<path>` DOES work — it is a flag, which is exactly why the
// script carries it. The second test below keeps the bare command honest anyway:
// it must exit 0, must run every file, and must REPORT a count in some shape, so
// a runner that goes quiet is still caught.
//
// Recursion: node publishes NODE_TEST_CONTEXT in every test process, and a
// nested `node --test` that inherits it prints
//   Warning: node:test run() is being called recursively within a test file.
//            skipping running files.
// and then exits 0 WITHOUT running anything — the silent empty green. The gate
// deletes NODE_TEST_CONTEXT so its child actually runs, and this file registers a
// single witness test instead of a second spawner when it sees that variable, so
// the nesting is exactly two deep. Without the exclusion the outer runner kills
// this file (`# Interrupted while running: test/suite-shape.test.mjs`, `# fail 1`)
// — measured, and reproducible by forcing the branch to `if (false)`.
//
// Also measured, and the reason the summary comes from the reporter rather than
// from counting events: a nested run that skips its files still emits
// `test:summary` with all-zero counts, and summing per-test events UNDER-counts
// (6 where the runner said 8) because a swallowed file emits no end events. So
// the gate reads the runner's own TAP totals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FJ = path.join(HERE, "..");
// The acceptance, verbatim and unfiltered: the test DIR, never a file list,
// never a -run filter. `--test-reporter=tap` names the REPORTER only — it is what
// `npm test` runs, and a command-line reporter overrides whatever node's default
// would be.
const SUITE_ARGS = ["--test", "--test-reporter=tap", "test/"];
// The same run with nothing but the directory, to keep the bare command honest.
const BARE_ARGS = ["--test", "test/"];

const childEnv = () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // else the nested run reports nothing, silently
  return env;
};

const run = (args) =>
  spawnSync(process.execPath, args, {
    cwd: FJ,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv(),
    timeout: 120000, // a hang is a failure, not a slow pass
  });

const outOf = (r) => (r.stdout?.toString() ?? "") + (r.stderr?.toString() ?? "");
const summarise = (r) =>
  `exit=${r.status} signal=${r.signal}\n--- output ---\n${outOf(r)}`;
const count = (text, re) => (text.match(re) || []).length;

if (process.env.NODE_TEST_CONTEXT) {
  // Inside the run this file itself spawned: witness, do not spawn.
  test("this file is counted inside the nested suite run", () => {
    assert.ok(process.env.NODE_TEST_CONTEXT, "the witness must only register inside a nested run");
  });
} else {
  test('the unfiltered suite command exits 0 and prints a "# tests" count', () => {
    const r = run(SUITE_ARGS);
    const out = outOf(r);

    assert.equal(r.signal, null, `the suite command was killed by ${r.signal}:\n${summarise(r)}`);
    assert.equal(r.status, 0, `the suite command did not exit 0:\n${summarise(r)}`);
    assert.doesNotMatch(
      out,
      /recursive within a test file|Interrupted while running/,
      `the run skipped or lost test files — an empty green:\n${summarise(r)}`,
    );
    // The literal `# tests N` at the start of a line, the way TAP prints it and
    // the way run-all.mjs greps for it. `ℹ tests N` does NOT satisfy this, which
    // is the exact gap this gate was written for.
    const tests = /^# tests (\d+)$/m.exec(out);
    assert.ok(
      tests,
      `no "# tests" summary line — the suite ran in the spec reporter's shape:\n${summarise(r)}`,
    );
    assert.equal(
      count(out, /^ℹ tests \d+$/m),
      0,
      `the run mixed reporters (TAP expected, spec lines present):\n${summarise(r)}`,
    );
    const fail = /^# fail (\d+)$/m.exec(out);
    assert.ok(fail, `"# tests" came without a "# fail" line:\n${summarise(r)}`);
    assert.equal(Number(fail[1]), 0, `the suite reported failures:\n${summarise(r)}`);
    // 6 tests ship on main (3 joblogs-e2e + 3 joblogs-flag-values). This file
    // adds two inside the nested run — the witness above, and the `npm test is
    // the command this gate asserts` test, which registers unconditionally — so
    // a whole-directory run counts >= 8. Fewer means a test file went quiet: the
    // swallowed-file shape this repo's note and run-all.mjs exist to catch.
    assert.ok(
      Number(tests[1]) >= 8,
      `expected >= 8 tests, got ${tests[1]}:\n${summarise(r)}`,
    );
  });

  test("the bare command (no reporter flag) still exits 0 and reports a count", () => {
    const r = run(BARE_ARGS);
    const out = outOf(r);
    assert.equal(
      r.signal,
      null,
      `the bare command was killed by ${r.signal}:\n${summarise(r)}`,
    );
    assert.equal(r.status, 0, `the bare command did not exit 0:\n${summarise(r)}`);
    assert.doesNotMatch(
      out,
      /recursive within a test file|Interrupted while running/,
      `the bare command skipped or lost test files — an empty green:\n${summarise(r)}`,
    );
    // The bare command must at least REPORT its tests, in either shape. Neither
    // line present means the runner went quiet, which is what this suite is for.
    assert.ok(
      count(out, /^# tests \d+$/m) + count(out, /^ℹ tests \d+$/m) > 0,
      `the bare command reported no test count at all:\n${summarise(r)}`,
    );
  });
}

test("npm test is the command this gate asserts, and it pins the reporter", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(FJ, "package.json"), "utf8"));
  assert.equal(
    pkg?.scripts?.test,
    `node ${SUITE_ARGS.join(" ")}`,
    "npm test must stay the unfiltered, whole-directory TAP run this gate spawns",
  );
  assert.ok(
    SUITE_ARGS.includes("test/"),
    "the gate must target the directory, not a curated file list",
  );
});
