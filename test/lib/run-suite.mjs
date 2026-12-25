// The per-uck half of the loud-missing-dependency contract.
//
// Every uck's test/run-all.mjs is a thin file that calls runSuiteMain() here, so
// the four properties — name the package, name the fix command, tell "not
// installed" apart from "test is broken", exit non-zero — are implemented and
// tested once instead of drifting per uck. fj already had its own version of this
// logic; it is what this code generalises, and the wording here is fj's because
// 823c66e is the one good precedent in the repo.
//
// The state machine is the point. Four outcomes, never collapsed into each other:
//
//   missing   a declared REQUIRED dependency does not resolve  -> print the fix
//                                                               command, run
//                                                               NOTHING, exit 1
//   unrunnable test/*.test.mjs exist with no entry point       -> exit 1 (new;
//                                                               orca and ssh were
//                                                               in this state)
//   skipped   an OPTIONAL capability is absent                 -> loud reason +
//                                                               fix, exit 0
//   fail      the suite ran and assertions failed              -> exit 1
//
// "missing" must be checked BEFORE any suite spawns, and "unrunnable" must be
// loud, because both states otherwise look like success from a distance.

import path from "node:path";
import { spawnSync as spawnSyncDefault } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RECURSION_WARNING, STATE, childTestEnv, formatPrecheck, formatSkip, parseRungTally, parseTap, precheckDeps } from "./missing-deps.mjs";
import { testFilesFor } from "./ucks.mjs";

/**
 * Test seam. A guard that asserts a runner's SOURCE contains the words
 * "npm install --prefix" is vacuous: measured here, fj's own missing-deps.test.mjs
 * was satisfied by prose in run-all.mjs's header comment while the code below it
 * could have printed nothing at all. Callers and tests instead observe real
 * behaviour through this hook (see fj/test/missing-deps.test.mjs, which drives
 * runSuiteMain with a spawnSync that records its own call order).
 */
export const hooks = { spawnSync: spawnSyncDefault };

/**
 * @param {object} cfg
 * @param {string} cfg.uck                 uck name, used verbatim in every message
 * @param {string[]} [cfg.suites]          explicit suite files; default = every *.test.mjs
 * @param {string[]} [cfg.optionalSuites]  suites allowed to skip; must pair with optionalWhy
 * @param {object} [cfg.optionalWhy]       suite file -> loud reason, printed with the skip
 * @param {string[]} [cfg.optionalDeps]    declared deps that may skip rather than fail
 * @param {object} [cfg.optionalDepWhy]    dep name -> reason
 * @param {(suiteFile: string) => boolean} [cfg.shouldRun]  return false to skip a suite
 * @param {(suiteFile: string) => string} [cfg.skipReason]  reason for that skip (required if shouldRun used)
 * @param {(suiteFile: string) => string[]} [cfg.argsFor]   extra argv for a suite
 * @param {boolean} [cfg.tap]              run with node --test and parse TAP (default true)
 * @param {number} [cfg.timeout]           per-suite timeout, default 120s
 */
export function runSuiteMain(cfg) {
  // import.meta.url is THIS file, not the caller's, so the caller hands over its
  // own directory. Deriving it from here would make every uck precheck the repo
  // root's (non-existent) node_modules and report a healthy tree as broken.
  if (!cfg.here) {
    throw new Error(`${cfg.uck}: runSuiteMain requires { here } — pass the caller's own directory`);
  }
  const here = cfg.here;
  // The repo-root suite is the one case where the "uck" IS the parent of its test
  // dir: test/run-tests.mjs tests test/*.test.mjs. Deriving uckDir as here/.. there
  // pointed at the repo root, so testFilesFor looked in test/test/ (which does not
  // exist) and the runner failed with "no test files found" while four guard files
  // sat right beside it — a loud failure, but naming the wrong remedy. Measured.
  const uckDir = cfg.uckDir ? path.resolve(cfg.uckDir) : path.resolve(here, "..");
  const repoRoot = cfg.repoRoot ? path.resolve(cfg.repoRoot) : path.resolve(here, "..", "..");
  const { uck } = cfg;
  const timeout = cfg.timeout ?? 120000;
  const useTap = cfg.tap !== false;
  // A uck that runs raw scripts (tap:false) must declare rawSuites, so "tap:false"
  // cannot be typed by accident and silently stop the runner accounting for tests —
  // the false-green this file exists to prevent.
  if (!useTap && !cfg.rawSuites) {
    throw new Error(`${uck}: tap:false requires rawSuites — a runner that parses no TAP cannot account for the tests it ran`);
  }

  const suites = cfg.suites ?? testFilesFor(repoRoot, uck);
  const optionalSuites = new Set(cfg.optionalSuites ?? []);
  if (cfg.optionalSuites && !cfg.optionalWhy) {
    throw new Error(`${uck}: optionalSuites requires optionalWhy — a skip without a printed reason is the silent skip this contract forbids`);
  }

  // 1. Dependency precheck, before anything spawns. Ordering is the whole point:
  //    a precheck that runs after eleven tests have already failed with the same
  //    ERR_MODULE_NOT_FOUND is a footnote nobody reads (this is precisely what fj
  //    measured: 21 tests, 10 pass, 11 failures all naming one module path).
  const pre = precheckDeps({
    uck,
    uckDir,
    // Pass undefined (not []) when the caller did not specify, so precheckDeps
    // reads package.json. Passing [] here meant "this uck declares nothing",
    // which made every REQUIRED dependency look absent — measured: web-access
    // reported 'is not installed' with 213 packages sitting in its node_modules.
    declared: cfg.deps,
    optional: cfg.optionalDeps ?? [],
    optionalReasons: cfg.optionalDepWhy ?? {},
    // Test-only: exercise the missing-dep branch on a machine that HAS the
    // package, so the guard is asserted in both worlds rather than silently
    // asserting nothing when the box happens to be fully installed.
    forceMissing: cfg.forceMissingForTest === true,
  });
  if (pre.state === STATE.MISSING) {
    process.stderr.write(formatPrecheck(pre));
    return 1;
  }

  // 2. Loudly unrunnable. If the caller passed no explicit suites and none exist,
  //    that is not "zero tests, all green" — it is a suite that vanished.
  if (!suites.length) {
    process.stderr.write(
      `${uck}: test/*.test.mjs were expected but none were found, so this runner can\n` +
        `      report success while testing nothing. This is a harness gap, not a pass.\n\n` +
        `  fix: add ${path.join(uck, "test", "<name>.test.mjs")}, or point the runner at\n` +
        `       the files it should run (see test/lib/ucks.mjs).\n\n` +
        `  ran no suites; exit 1\n`,
    );
    return 1;
  }

  let failed = 0;
  let ran = 0;
  const skippedSuites = [];
  // Suites that RAN but could not check part of themselves (a tool or credential this box
  // does not have). Tracked apart from `failed` on purpose: "a real assertion broke" and
  // "this box cannot verify that" are different truths and must never share one word.
  let incompleteSuites = 0;
  // `offered` = tests the suite said it ran; `passed` = tests that actually passed.
  const counts = { offered: 0, passed: 0, skipped: 0, broken: 0 };

  for (const f of suites) {
    const optional = optionalSuites.has(f);
    if (optional) {
      const why = cfg.optionalWhy[f] ?? "declared optional";
      process.stdout.write(`\n── ${f} ${"─".repeat(Math.max(0, 58 - f.length))}\n`);
      process.stdout.write(
        formatSkip({ uck, label: `${f} is optional`, reason: why, fix: `see the header of ${path.join(uck, "test", f)}` }),
      );
      skippedSuites.push({ file: f, reason: why });
      continue;
    }
    if (cfg.shouldRun && !cfg.shouldRun(f)) {
      const why = cfg.skipReason?.(f);
      if (!why) {
        process.stderr.write(`${uck}: suite ${f} was skipped with no reason. skipReason() must return one; exit 1\n`);
        return 1;
      }
      process.stdout.write(`\n── ${f} ${"─".repeat(Math.max(0, 58 - f.length))}\n`);
      process.stdout.write(formatSkip({ uck, label: `${f} skipped on this box`, reason: why, fix: cfg.skipFix?.(f) ?? null }));
      skippedSuites.push({ file: f, reason: why });
      continue;
    }

    process.stdout.write(`\n── ${f} ${"─".repeat(Math.max(0, 58 - f.length))}\n`);
    const file = path.join(here, f);
    const argv = useTap
      ? ["--test-reporter=tap", "--test", file, ...(cfg.argsFor?.(f) ?? [])]
      : [file, ...(cfg.argsFor?.(f) ?? [])];
    const r = hooks.spawnSync(process.execPath, argv, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      cwd: process.cwd(),
      // Without this, a nested runner executes zero tests and exits 0 — see
      // childTestEnv(). Also caught below by RECURSION_WARNING, belt and braces.
      env: childTestEnv(cfg.envFor?.(f)),
    });
    const out = (r.stdout?.toString() ?? "") + (r.stderr?.toString() ?? "");
    process.stdout.write(out);
    ran++;

    if (RECURSION_WARNING.test(out)) {
      failed++;
      process.stdout.write(
        `SUITE RAN NO TESTS (nested test-runner recursion): ${f}\n` +
          `      the child inherited NODE_TEST_CONTEXT and skipped every file; exit code is not trustworthy\n`,
      );
      continue;
    }

    if (r.signal || r.status !== 0) {
      failed++;
      // Still parse the summary before bailing: the TAP block says WHICH test broke,
      // and the exit code alone can mean a crash, a timeout, or a test failure. The
      // counts must not silently exclude a suite merely because it exited non-zero —
      // measured output was "1 of 2 suites FAILED, 5/5 tests passed" with the failing
      // suite contributing nothing to the tally, which reads as a false claim.
      const tap = useTap ? parseTap(out) : null;
      if (tap) {
        counts.offered += tap.tests;
        counts.passed += tap.pass;
        counts.skipped += tap.skipped;
        counts.broken += tap.fail + tap.cancelled + tap.todo;
      }
      process.stdout.write(
        `SUITE FAILED: ${f} (status ${r.status}, signal ${r.signal}${r.error ? `, ${r.error.code ?? r.error.message}` : ""}${tap && tap.fail ? `, ${tap.fail} failing test(s)` : ""})\n`,
      );
      continue;
    }
    if (useTap) {
      const tap = parseTap(out);
      if (!tap) {
        // The shape of a swallowed test file: exit 0, no usable count. Extended from
        // fj's original /^# tests \d+/ check, which Node's real `# tests 3` output
        // satisfied without the runner ever extracting a number — so a suite printing
        // NO summary passed it. Now a summary must exist, be single, and carry pass
        // and fail, or the suite is a failure.
        failed++;
        process.stdout.write(
          `SUITE REPORTED NO USABLE TEST SUMMARY: ${f}\n` +
            `      expected one line each of "# tests N", "# pass N", "# fail N"; refusing to call this a pass\n`,
        );
        continue;
      }
      if (tap.tests === 0) {
        // Zero tests that ran is not a pass, whatever the exit code says.
        failed++;
        process.stdout.write(`SUITE RAN ZERO TESTS: ${f} — "# tests 0" is not acceptance\n`);
        continue;
      }
      // THE MOST IMPORTANT LINE IN THIS FILE.
      //
      // Node does not reliably exit non-zero for its own test failures: measured with
      // an injected `assert.equal(1, 2)` inside ssh's suite, `node --test` reported
      // `# fail 1` and the SUITE PROCESS STILL EXITED 0. The first version of this
      // runner trusted r.status, so it printed "all suites passed" and returned 0 over
      // a failing test. That is the exact inversion the operator asked to be fixed —
      // a missing dependency reported as a test failure is bad, but a test FAILURE
      // reported as a pass is the one that ships. Hence: the TAP summary, not the exit
      // code, is the primary verdict for a TAP suite. The exit code remains a
      // secondary check (it still catches crashes and timeouts above).
      const broken = tap.fail + tap.cancelled + tap.todo;
      if (tap.pass !== tap.tests - tap.fail - tap.cancelled - tap.skipped - tap.todo) {
        // The summary does not add up, so nothing it claims is trustworthy.
        failed++;
        process.stdout.write(
          `SUITE REPORTED AN INCONSISTENT SUMMARY: ${f}\n` +
            `      tests ${tap.tests} = pass ${tap.pass} + fail ${tap.fail} + skipped ${tap.skipped} + todo ${tap.todo} + cancelled ${tap.cancelled}\n`,
        );
        continue;
      }
      counts.offered += tap.tests;
      counts.passed += tap.pass;
      counts.broken += broken;
      counts.skipped += tap.skipped;
      if (broken) {
        failed++;
        process.stdout.write(`SUITE HAS FAILING TESTS: ${f} (${tap.fail} failed, ${tap.cancelled} cancelled)\n`);
      }
      // A suite that ran real tests but could not check part of itself is NOT a pass.
      // Two shapes mean that, and both are checked because the first is invisible to the
      // outer TAP: (a) Node itself reported skipped tests, and (b) the file counted its
      // own skipped "rungs" while Node reported one passing test with `# skipped 0`
      // (measured for vaultwarden/e2e.test.mjs: 54 rungs skipped, outer TAP said 0).
      // A real failure is `broken` above and stays RED; this path exits 0 so a red step
      // upstream cannot silence every later step (the vacuity-guard lesson).
      const rungs = parseRungTally(out);
      if (rungs?.invalid) {
        failed++;
        process.stdout.write(`SUITE REPORTED A BAD RUNG TALLY: ${f} — ${rungs.invalid}\n`);
      } else if (!broken && (tap.skipped || rungs?.incomplete)) {
        incompleteSuites++;
        const inner = rungs ? `, ${rungs.passed}/${rungs.passed + rungs.failed + rungs.skipped} rung(s) verified` : "";
        process.stdout.write(
          `SUITE INCOMPLETE: ${f} — ran its tests but skipped checks (tap skipped ${tap.skipped}${inner});\n` +
            `      skip reasons are printed above. This is NOT a clean pass.\n`,
        );
      }
    }
  }

  // 3. The verdict line. It names the skipped suites by count and states that they
  //    contributed nothing, so exit 0 here can never be read as "everything was
  //    checked" — the distinction kenny asked for.
  const bits = [`${ran} of ${suites.length} suites ran`];
  if (skippedSuites.length) bits.push(`${skippedSuites.length} SKIPPED (see reasons above; they ran zero tests)`);
  if (incompleteSuites) bits.push(`${incompleteSuites} suite(s) INCOMPLETE (skipped rungs, reasons above)`);
  if (useTap && counts.offered) {
    // State the failures INLINE. "1 of 2 suites FAILED — 2 of 2 suites ran, 5/5 tests
    // passed" was measured output and reads as a false claim: the 5 that passed belong
    // to the OTHER suite, and the one that failed was counted nowhere. A summary line
    // that can be skimmed as healthy is the bug this repo has hit repeatedly, so the
    // failing count is always present and never implied by a passing one.
    bits.push(
      `${counts.passed}/${counts.offered} tests passed` +
        (counts.broken ? `, ${counts.broken} test(s) FAILED` : "") +
        (counts.skipped ? `, ${counts.skipped} test(s) skipped` : ""),
    );
  }
  const summary = failed
    ? `${failed} of ${suites.length} suites FAILED — ${bits.join(", ")}`
    : incompleteSuites
      ? `ran suites had no failures, but ${incompleteSuites} did not check everything — ${bits.join(", ")}`
      : `all ran suites passed — ${bits.join(", ")}`;
  process.stdout.write(`\n${summary}\n`);
  if (failed) return 1;
  return 0;
}

/** Small wrapper so a uck's run-all.mjs is three lines and cannot get exit wrong. */
export function main(cfg) {
  process.exitCode = runSuiteMain(cfg);
}

export { path };
