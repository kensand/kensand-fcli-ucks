// The suite's own acceptance, as a test: the unfiltered suite command must
// EXIT 0 and must PRINT A "# tests" COUNT.
//
// Why this file exists. `node --test test/` in fj/ exits 0 on node 26 while
// printing `ℹ tests 6` — the default reporter is `spec`, which emits no
// `# tests` line. So the suite could look green in one shape (exit 0, no count)
// and fail the same acceptance in the shape the fleet reads (TAP: `# tests N`).
// Nothing in-repo asserted the count for the SUITE COMMAND: run-all.mjs checks
// each file it spawns, which is one file narrower than the command a reviewer
// runs, and it lives outside the reach of `node --test test/`'s own report.
// `npm test` pins the reporter; this file is the gate that says so.
//
// What it runs is the acceptance VERBATIM and UNFILTERED, not a re-creation of
// it: `--test <the test dir>` with no -run, no per-file loop, against the
// installed bundle in fj/node_modules — so the e2e and repo-arg tests are
// exercised through the same entry point `f` uses, and a per-file pass cannot
// stand in for the suite passing.
//
// Three node-26 facts shaped this file. All three were measured here, not read:
//
// 1. A nested `node --test` that INHERITS NODE_TEST_CONTEXT prints
//      Warning: node:test run() is being called recursively within a test file.
//               skipping running files.
//    and then reports ZERO tests while exiting 0 — the exact silent-empty-green
//    shape this gate exists to reject, produced by the gate's own nesting.
//    Deleting NODE_TEST_CONTEXT from the child's env lifts it (measured: with it
//    the nested run prints nothing at all; without it, `# tests 6`).
//    NODE_TEST_WORKER_ID is not the trigger. The gate still asserts the warning
//    is absent, so the nesting can never again degrade quietly.
//
// 2. A reporter selected through env does not work on this node:
//    `NODE_TEST_REPORTER=tap node --test test/` still printed `ℹ tests 6`
//    (measured). The reporter must be the --test-reporter ARGUMENT.
//
// 3. The nested run must be EXCLUDED from the outer one, or the outer runner
//    kills it. node's test runner publishes NODE_TEST_CONTEXT; `--test` refuses
//    to run a test file recursively, and the outer run reported
//      # Interrupted while running: test/suite-shape.test.mjs
//    with `# fail 1` when its own nested child kept executing. The env check
//    below is what keeps the two runs from overlapping: in the nested child this
//    file registers ONE witness test instead of a second spawner, so the nested
//    count is a real count of the directory and the nesting is exactly two deep.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FJ = path.join(HERE, "..");
const SUITE_ARGS = ["--test-reporter=tap", "--test", HERE];

if (process.env.NODE_TEST_CONTEXT) {
  // We are inside a run that this file itself spawned: witness, do not spawn.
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
    // satisfy it, and that is the point: a reporter with no count is not
    // acceptance. A real TAP report starts with `TAP version 13`.
    assert.match(out, /^TAP version 13$/m, `the nested suite printed no TAP stream:\n${out}`);
    const m = /^# tests (\d+)$/m.exec(out);
    assert.ok(
      m,
      'the unfiltered suite exited 0 but printed no "# tests" summary. output:\n' + out,
    );
    assert.match(out, /^# fail 0$/m, `the unfiltered suite reported failures:\n${out}`);
    // 6 tests ship on main (3 joblogs-e2e + 3 joblogs-flag-values) plus this
    // file's witness. Fewer means a test file went quiet — the swallowed-file
    // shape cb20b79's own note and run-all.mjs exist to catch.
    assert.ok(
      Number(m[1]) >= 7,
      `expected >= 7 tests, got ${m[1]} — a test file was swallowed:\n${out}`,
    );
  });
}

test("npm test runs the same command this gate asserts", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(FJ, "package.json"), "utf8"));
  const cmd = pkg?.scripts?.test;
  assert.ok(
    typeof cmd === "string" && cmd.length > 0,
    "fj/package.json declares no test script — `npm test` is not the acceptance",
  );
  assert.match(cmd, /--test-reporter=tap/, `npm test does not pin the TAP reporter: ${cmd}`);
  assert.match(cmd, /--test\b/, `npm test does not run node --test: ${cmd}`);
  // The command this gate spawns and the command npm runs must be the same
  // unfiltered suite, or the gate proves a command nobody runs.
  const tokens = cmd.split(/\s+/).filter((t) => t !== "node");
  assert.deepEqual(tokens, SUITE_ARGS.slice(0, 2).concat(["test/"]), `npm test (${cmd}) drifted from the gated command`);
});
