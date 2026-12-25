// The repo-root guards for the loud-missing-dependency contract.
//
// These checks span ucks, so they cannot live in one uck's suite. The contract
// being enforced (from the operator: "wtf. missing deps should be loud"): a missing
// dependency must (a) name the package and which uck needs it, (b) name the exact
// fix command, (c) be told apart from a broken test, and (d) exit non-zero. A silent
// pass, a silent skip, or exit 0 with a dependency absent violates it.
//
// Every check here was mutation-tested; where one could NOT be made to fail, that is
// written into the check rather than left implied.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatPrecheck, importCatchBoundaries, installHint, isResolved, parseTap, precheckDeps } from "./lib/missing-deps.mjs";
import { discoverUcks, runnerFor, testFilesFor, testableDirs, ucksWithLooseTests } from "./lib/ucks.mjs";
import { BUDGET } from "./run-all.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");
const UCKS = discoverUcks(ROOT);

/**
 * Run the root runner and assert it finished.
 *
 * `status` is checked, not just the text: a child killed by a timeout reports status
 * null, and a test that greps the truncated output for "PASS" would then report
 * "no PASS row" — a RED that blames the summary for the harness's own truncation.
 * Several guards in this file got exactly that misleading failure while they raced
 * each other over ssh/test/, which is what the serial `describe` below is for.
 *
 * The env is stripped (and `env` takes no arguments for this guard's own children) for
 * the reason test/incomplete-suite.test.mjs's runRoot records: `run-all.mjs` reads
 * `FCLI_ROOT_RUN` to decide whether the `test` row is a re-execution of itself. This
 * guard is a CHILD of the root runner that set `FCLI_ROOT_RUN=1` and it spawns the root
 * runner again, so without the strip every nested run took the duplicate-detector path:
 * the `test` row was skipped and `slop`'s row came back INCOMPLETE.
 *
 * Measured with node 22.24.0, HOME pinned, deps installed, in a CI-shaped container (see
 * the commit this edit is in): a child `run-all.mjs --quiet slop` with the inherited
 * marker printed
 *
 *   INCOMPLETE  slop         1 suite(s) ran but skipped rungs...
 *   suites that ACTUALLY RAN: 0 of 1 considered
 *
 * while every suite file itself was green, and the `a green root run reports TEST
 * COUNTS` guard (which requires at least one PASS row) then failed with "expected at
 * least one PASS row". That is the CI-red the parent SUITE row printed as only
 * `status 1, signal null`.
 */
const runRoot = (args = []) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "test", "run-all.mjs"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    // From the ladder in run-all.mjs, NOT a number local to this file: this spawn is the
    // nested root run, and it has to finish INSIDE the row that contains it. A 900000
    // here was 1.5x the 600 s `test` row, so the parent killed the guard file first and
    // reported `TIMEOUT test killed by SIGTERM` with no TAP — the exact CI shape item 424
    // is about. NESTED_ROOT_BUDGET (300 s) is the innermost rung and fits.
    timeout: BUDGET.NESTED_ROOT_BUDGET,
    maxBuffer: 1 << 26,
    env: (() => {
      const e = { ...process.env };
      for (const k of ["NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID", "NODE_TEST_REPORTER", "FCLI_ROOT_RUN", "FCLI_SELF_TEST"]) delete e[k];
      return e;
    })(),
  });
  if (r.error) throw r.error;
  if (r.signal) throw new Error(`the root runner was killed by ${r.signal}; output:\n${(r.stdout + r.stderr).slice(-2000)}`);
  return r;
};

/* ---------------------------- the summary exists ---------------------------- */

/**
 * The one directory these guards are allowed to mutate: a copy, never the working tree.
 *
 * The guard below has to make a real uck go RED, which means replacing and deleting
 * ssh/test/run-all.mjs. Doing that IN THE WORKING TREE is unsafe for a reason the file
 * records and did not resolve: Node runs top-level tests CONCURRENTLY, `describe
 * ({concurrency:false})` only serialises a suite's subtests, and Node 26 rejects
 * `--no-file-parallelism`, so the file itself says the mutation window cannot be closed
 * by ordering. Measured on d378116ce (node 26.12.1, deps installed,
 * HOME=/tmp/f-ci-home422, this mutation running while its siblings ran): the sibling
 * "every uck runner sets an exit status" read
 *
 *   AssertionError: ssh/test/run-all.mjs must go through test/lib/run-suite.mjs
 *   actual: process.stdout.write("all suites passed\n"); process.exitCode = 0;
 *
 * which is this file's own stub, not repo content — so a RED was blaming the code for a
 * race inside the harness, precisely what the header says it wanted to avoid. Worse, the
 * window is destructive: `git checkout -- <path>` (mine, or a parallel worker's in a
 * shared workspace) restores the file inside the mutation window, and the guard's
 * `finally` then writes its now-STALE `original` back over the tree. Copying the uck
 * costs ~2 MB, makes the mutation invisible to every sibling, and removes the stale
 * restore from the tree entirely.
 */
function scratchCopyOf(uck) {
  const root = mkdtempSync(path.join(os.tmpdir(), `fcli-mut-${uck}-`));
  const dst = path.join(root, uck);
  mkdirSync(dst, { recursive: true });
  // package.json + index.js are what discoverUcks() requires; test/ is what it runs.
  // node_modules is deliberately NOT copied: it is gitignored, and a copy of fj's would
  // put a multi-hundred-MB tree in /tmp for every run of this file.
  for (const f of ["package.json", "index.js"]) {
    const src = path.join(ROOT, uck, f);
    if (fsSync.existsSync(src)) copyFileSync(src, path.join(dst, f));
  }
  cpSync(path.join(ROOT, uck, "test"), path.join(dst, "test"), {
    recursive: true,
    filter: (s) => !s.split(path.sep).includes("node_modules"),
  });
  // The copied runner loads its harness by RELATIVE path — `import … from
  // "../../test/lib/run-suite.mjs"` — and the root runner spawns it with the real repo as
  // cwd (see runUck), so the copy is only runnable if that relative path exists inside
  // it too. Measured without this: ERR_MODULE_NOT_FOUND for
  // /tmp/fcli-mut-ssh-*/test/lib/run-suite.mjs, reported as `FAIL ssh exit 1: (no failure
  // line in output)`. The copy is a link, not a second copy of the harness: one lib, and
  // the guard mutates a runner, never the lib beside it.
  mkdirSync(path.join(root, "test"), { recursive: true });
  fsSync.symlinkSync(path.join(ROOT, "test", "lib"), path.join(root, "test", "lib"), "dir");
  return root;
}

test("the root command is satisfiable and prints a verdict for every uck", () => {
  // Issue #17 was: `node --test test/` at the root died with "Could not find
  // 'test/'". The minimum bar is that the command runs — but what kenny asked for is
  // "I can always tell which suites actually ran", so the assertion is about
  // COVERAGE of the summary, not about its exit code: every discovered uck must be a
  // row, because an absent row is indistinguishable from a suite silently skipped.
  //
  // The dirs are named EXPLICITLY, and that is what makes this a legal nested run.
  // run-all.mjs refuses an UNFILTERED nested root run (exit 2, before the
  // `suites that ACTUALLY RAN` line this guard asserts on): a nested root run has no
  // `test` row — the guards are already running above it — and an unfiltered tally
  // that swept 19 of 20 dirs while calling itself a census is what it forbids. CI
  // run 51700521380 proved the refusal is a real exit-2: this guard's `--quiet` came
  // back with the whole 20-row summary, then the refusal, and the `must state how
  // many suites really ran` assertion failed on the missing line.
  //
  // Naming the dirs is not a bypass. `only` is the argv's non-dash tokens, and the
  // loop over `testableDirs(tree)` keeps a row only when `only.includes(uck)`, so
  // passing exactly `expectedDirs` (computed below, and read from the same
  // testableDirs) yields the SAME 20 rows in the SAME order — the census is no less
  // complete than the unfiltered run it replaces. `test` is one of them, and it is
  // still emitted as a row: runUck() takes the self-skip branch (FCLI_NESTED_ROOT is
  // inherited; the strip list drops runner identity, not nesting), returns
  // selfSkipped, and run-all.mjs tallies that SKIPPED rather than PASS. Note the
  // refusal counts only non-dash tokens, so even `--quiet test` would satisfy it; the
  // full list is passed instead because the assertion below is about ALL twenty.
  const expectedDirs = testableDirs(ROOT);
  const r = runRoot(["--quiet", ...expectedDirs]);
  const out = r.stdout + r.stderr;
  assert.match(out, /PER-UCK SUMMARY/, "must print a per-uck summary");
  assert.match(out, /suites that ACTUALLY RAN: \d+/, "must state how many suites really ran");

  for (const uck of UCKS) {
    assert.match(
      out,
      new RegExp(`^ {2}[A-Z-]+ +${uck}( +|$)`, "m"),
      `${uck} must appear as a row; an omitted row is the blindness issue #17 is about:\n${out}`,
    );
  }

  // The tally must account for every row, so "PASS=5" can never be misread as "the
  // repo is fine" while eleven ucks have no tests at all.
  const tally = out.match(/^([A-Z-]+=\d+)(?:\s+[A-Z-]+=\d+)+$/m);
  assert.ok(tally, `must print a status tally:\n${out}`);
  // The census counts TESTABLE DIRECTORIES: the 16 ucks plus this root suite. Using
  // discoverUcks() here demanded 16 and got 17, because test/ holds tests and is
  // legitimately not a uck — the same uck-vs-directory confusion that made the first
  // draft assert a NO-TESTS row for test/ and hunt its guards in test/test/.
  // `expectedDirs` is the same list handed to the runner above, so the census
  // denominator and the args the runner was given can never drift apart.
  const total = [...tally[0].matchAll(/=(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
  assert.equal(total, expectedDirs.length, `tally must account for all ${expectedDirs.length} testable dirs, counted ${total}`);
});

test("a green root run reports TEST COUNTS, not just the word 'PASS'", () => {
  // Exit 0 over a summary of adjectives is the claim issue #17 says nobody could
  // verify. Measured before this change: fj printed "all 4 suites passed" while its
  // own guard had been satisfied by a `# tests 3` line it never actually parsed, so
  // nothing anywhere reported what had run. Every PASS row must carry numbers.
  //
  // Filtered to one uck, and filtered for a reason. What this loop asserts is a
  // PROPERTY OF EVERY PASS ROW (it carries suite and test counts), and a property of
  // every row is established by any row — it is not bought by running all twenty.
  // Unfiltered, this one guard spawns a complete root run (~10 uck suites + the root
  // guards) and contributes ~200 s to the file's wall time, which is the resource the
  // next comment says is short.
  //
  // The filter is `ssh`: dependency-free, so it cannot be MISSING on a box that skipped
  // an install, and — the case that actually broke CI — green on a SHALLOW clone.
  // `slop` was the earlier filter and is NOT safe here: four of its frontmatter tests
  // stage a "witness" from a COMMIT-PINNED blob (`git show 7d4da04b...:slop/index.js`),
  // and actions/checkout@v5 fetches with `fetch-depth: 1` (verified in CI job log
  // 51623679022: `fetch-depth: 1`, `git fetch --depth=1 origin ...`), so those blobs are
  // unreachable on the runner. `git show` exits 128, the witness is null, the tests skip,
  // the runner totals the uck as INCOMPLETE, and `PASS row` is absent — so the guard
  // below failed on `assert.ok(passRows > 0)` with its message `expected at least one
  // PASS row`, which the parent reported only as `SUITE FAILED ... (status 1, signal
  // null)`. Reproduced on a `--depth=1` clone: `node test/run-all.mjs --quiet slop` ->
  // `INCOMPLETE slop ... 52/59 tests passed`. `ssh` has no commit-pinned fixture, and
  // `node test/run-all.mjs --quiet ssh` prints `PASS ssh 3/3 suites, 21/21 tests` on the
  // same shallow clone.
  //
  // The census half of the claim ("every discovered uck has a ROW") lives in the guard
  // above, which runs every testable dir once — named explicitly, because an
  // unfiltered nested root run is refused — where that cost is what the assertion
  // actually needs.
  const r = runRoot(["--quiet", "ssh"]);
  const out = r.stdout + r.stderr;
  let passRows = 0;
  // Match on the trimmed FIELDS, not on a leading-space count. The first version
  // wrote /^ {2}PASS/ while the runner pads with two spaces and a tab-free
  // padEnd(11) — an off-by-two here silently zeroed passRows and the guard then
  // claimed "no PASS row" while the summary above it printed five of them. A check
  // that reports the absence of something it cannot parse is the worst kind of RED.
  for (const line of out.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f[0] !== "PASS") continue;
    passRows++;
    const uck = f[1];
    assert.match(line, /\d+\/\d+ suites/, `PASS row for ${uck} must report suites run: ${line.trim()}`);
    assert.match(line, /\d+\/\d+ tests/, `PASS row for ${uck} must report tests passed: ${line.trim()}`);
  }
  // Guard the guard: if no suite ran, the loop above proved nothing.
  assert.ok(passRows > 0, "expected at least one PASS row; a run with none cannot prove the counts work");
});

/* ---------------------- no suite exists that nothing runs -------------------- */

test("no uck has test files with no entry point (the orca/ssh blind spot)", () => {
  // orca/ and ssh/ held real tests that NOTHING invoked: no runner, no root entry
  // point, and CI ran no suites at all. `node --test <uck>/test/` worked only when
  // someone guessed the path, so the files were unrun while looking present.
  const loose = ucksWithLooseTests(ROOT, UCKS);
  assert.deepEqual(
    loose.map((l) => `${l.uck}: ${l.files.length} file(s), no runner`),
    [],
    "test files that no runner invokes are silently untested",
  );

  // Positive control, and the more important half. With the tree clean, the assertion
  // above passes for ANY detector: mutating ucksWithLooseTests to `filter(() => false)`
  // left all 15 tests green, which is a guard that reports "no orphans" by never looking.
  // So create a genuine orphan and require the detector to name it.
  const dir = mkdtempSync(path.join(os.tmpdir(), "fcli-orphan-"));
  try {
    const fake = path.join(dir, "ghostuck");
    mkdirSync(path.join(fake, "test"), { recursive: true });
    writeFileSync(path.join(fake, "package.json"), JSON.stringify({ name: "ghostuck", type: "module" }));
    writeFileSync(path.join(fake, "index.js"), "export function register(){return{name:'ghostuck'}}\n");
    writeFileSync(path.join(fake, "test", "orphan.test.mjs"), "import { test } from 'node:test';\ntest('x',()=>{});\n");

    // Preconditions, so this can never silently test nothing again.
    assert.deepEqual(discoverUcks(dir), ["ghostuck"], "the fixture must be discovered as a uck");
    assert.equal(runnerFor(dir, "ghostuck"), null, "the fixture must have NO runner");
    assert.equal(testFilesFor(dir, "ghostuck").length, 1, "the fixture must have exactly one orphan file");

    const found = ucksWithLooseTests(dir, discoverUcks(dir));
    assert.deepEqual(found.map((f) => f.uck), ["ghostuck"], "an orphan must be reported by name");
    assert.deepEqual(found[0].files, ["orphan.test.mjs"], "and its files listed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every uck runner sets an exit status", () => {
  // The exit code is the signal, so assert it per uck instead of trusting the shared
  // helper: a runner that forgets to exit reports success over failing suites.
  for (const uck of UCKS) {
    const runner = runnerFor(ROOT, uck);
    if (!runner) continue;
    const src = readFileSync(runner, "utf8");
    assert.match(
      src,
      /run-suite\.mjs/,
      `${uck}/test/run-all.mjs must go through test/lib/run-suite.mjs, which owns the exit status and the missing-dep contract`,
    );
  }
});

/* --------------- the precheck cannot be fooled in either direction ----------- */

test("the resolver agrees with reality in BOTH directions", () => {
  // One-sided is worthless: a probe that always returns false reports every uck
  // MISSING (loud and completely wrong), one that always returns true hides the gap.
  // Neither is hypothetical — the first version used createRequire alone and called
  // web-access's installed packages missing; the second used `await import()` alone
  // and called pi-web-access missing, which is correct as module resolution and wrong
  // as a verdict, since that dependency is a spawned binary
  // (node_modules/.bin/pi-web-access-mcp), not an importable module.
  const declared = ["fj", "gh", "mqtt", "web-access"]
    .map((uck) => ({ uck, pre: precheckDeps({ uck, uckDir: path.join(ROOT, uck) }) }))
    .filter((e) => e.pre.declared.length > 0);
  assert.ok(declared.length >= 2, "expected at least two ucks declaring dependencies");

  // Deps are gitignored in this bucket, so whether they are present HERE is a property
  // of the machine, not of the code. An unconditional `deepEqual(pre.missing, [])`
  // therefore made this suite red on a clean checkout and green on a provisioned one —
  // the same class of bug as "the CI runner must have jinja2". Assert what is true in
  // each state, and PRINT which state was taken so nobody reads a green run as having
  // checked both. The bare direction is always asserted below, in a fixture, so it does
  // not depend on the box; the installed direction is what CI's dep step enables.
  let installedArmRan = false;
  for (const { uck, pre } of declared) {
    if (pre.missing.length === 0) {
      installedArmRan = true;
      continue; // resolvable: the resolver must not blame an install that happened
    }
    // Absent here: the resolver must call it missing, in this real tree too.
    assert.ok(pre.missing.length > 0, `${uck} has no install in this tree and must report MISSING`);
    for (const pkg of pre.missing) assert.ok(!isResolved(path.join(ROOT, uck), pkg), `${pkg} must not resolve without an install`);
  }
  if (!installedArmRan) {
    console.log(
      "NOTE: no uck's dependencies are installed in this tree, so \"the resolver does not\n" +
      "      falsely blame an install that happened\" is NOT asserted by this run.\n" +
      "      fix: npm install --prefix fj --prefix web-access   (CI's dep step does this)\n",
    );
  }

  // Bare-clone direction: same package.json and index.js, no node_modules anywhere.
  const dir = mkdtempSync(path.join(os.tmpdir(), "fcli-root-bare-"));
  try {
    for (const uck of ["fj", "web-access"]) {
      const dst = path.join(dir, uck);
      mkdirSync(dst, { recursive: true });
      copyFileSync(path.join(ROOT, uck, "package.json"), path.join(dst, "package.json"));
      copyFileSync(path.join(ROOT, uck, "index.js"), path.join(dst, "index.js"));
      assert.ok(!existsSync(path.join(dst, "node_modules")), "the fixture must have no node_modules");

      const pre = precheckDeps({ uck, uckDir: dst });
      assert.ok(pre.missing.length > 0, `${uck} with no node_modules must report MISSING, got state=${pre.state}`);
      for (const pkg of pre.missing) assert.ok(!isResolved(dst, pkg), `${pkg} must not resolve outside an install`);

      // (a) names the package, (b) names the command, (c) separates it from a test bug.
      const text = formatPrecheck(pre);
      assert.match(text, /npm install --prefix \S/, "must name the fix command");
      assert.match(text, new RegExp(`(npm install --prefix \\S*${uck})`), `the command must point at ${uck}:\n${text}`);
      assert.match(text, /install gap, not a test failure/, "must distinguish install gap from test failure");
      for (const pkg of pre.missing) {
        assert.ok(text.includes(`'${pkg}'`), `must name '${pkg}' as the missing thing:\n${text}`);
      }
      assert.match(text, /ran no suites; exit 1/, "must state that nothing ran");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installHint never prints a path that climbs out of the tree", () => {
  // Running the root suite from /tmp would otherwise emit
  // `npm install --prefix ../../home/kenny/…/fj` — correct, and reads like a bug.
  const target = "/repo/web-access";
  assert.equal(installHint(target, "/repo").command, "npm install --prefix web-access");
  assert.equal(installHint(target, "/tmp").command, `npm install --prefix ${target}`, "must fall back to absolute, not ..");
  assert.equal(installHint(target, "/repo/web-access").command, `npm install --prefix ${target}`, "cwd == uck dir must not print '.'");
});

test("parseTap demands a real summary, and refuses a hollow one", () => {
  // These are the shapes a suite can print while exiting 0. Each must be rejected,
  // including the near-miss that fooled fj's original /^# tests \d+/ guard.
  assert.equal(parseTap("ok 1 - fine\n"), null, "no summary at all");
  assert.equal(parseTap("# tests 3\n"), null, "a count with no pass/fail accounting");
  assert.equal(parseTap("# tests 3\n# pass 3\n# fail 0\n# tests 4\n# pass 4\n# fail 0\n"), null, "two summaries: cannot tell what ran");
  const good = parseTap("# tests 3\n# pass 2\n# fail 1\n# skipped 0\n");
  assert.deepEqual({ tests: good.tests, pass: good.pass, fail: good.fail }, { tests: 3, pass: 2, fail: 1 });
});

/* ------------- a swallowed import is a false green, so forbid it ------------- */

test("no suite swallows an import failure in the statement that imports it", () => {
  // The strongest guard here, and one no dependency precheck can replace. Measured
  // on Node 26, a file containing:
  //
  //   let DEP = null; try { DEP = await import("nope"); } catch {}
  //   test("sanity", () => assert.equal(1, 1));
  //
  // reports `pass 1, fail 0` and exits 0. So a suite that conditionally imports a
  // dependency and quietly degrades prints GREEN WITH THE DEPENDENCY ABSENT, which is
  // property (c) destroyed: "not installed" and "all tests passed" become the same
  // observable. vaultwarden/test/crypto.test.mjs was exactly this shape
  // ("these tests skip silently when it is not installed" beside
  // `catch { /* reference impl absent */ }`), and it is why that uck exited 0 on a
  // clean checkout while its cross-implementation crypto check registered zero tests.
  const offenders = [];
  for (const uck of UCKS) {
    for (const f of testFilesFor(ROOT, uck)) {
      for (const h of importCatchBoundaries(path.join(ROOT, uck, "test", f))) {
        offenders.push(`${uck}/test/${f}:${h.line} (catch at ${h.catchLine}) ${h.text}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "an import caught by an empty catch makes 'dependency missing' and 'suite passed' the same output",
  );
});

test("the swallow-detector itself detects a swallow and ignores strings", () => {
  // A lint that has only ever returned "clean" is indistinguishable from a lint that
  // is broken, so the positive and negative controls are both asserted — with the
  // exact two shapes this repo actually contains.
  const swallows = `
let DEP = null;
try {
  const m = await import("/tmp/nope/thing.js");
  DEP = m;
} catch { /* reference impl absent */ }
`;
  assert.equal(importCatchBoundaries("x.mjs", swallows).length, 1, "must detect the vaultwarden shape");

  // orca/test builds a `node -e` script inside a template literal containing BOTH an
  // import and an empty catch. Those are data, not code, and an earlier line-window
  // version of the detector flagged all three orca files because of them.
  const stringData = [
    "const script = `",
    '  const { register } = await import("/some/index.js");',
    "  try { await u.run(); } catch (e) {}",
    "`;",
  ].join("\n");
  assert.deepEqual(importCatchBoundaries("y.mjs", stringData), [], "must not read a template literal as code");

  // A catch that acts on the error is a real handler, not a swallow.
  const handled = `let D=null; try { D = await import("nope"); } catch (e) { if (e.code !== "ERR_MODULE_NOT_FOUND") throw e; }`;
  assert.deepEqual(importCatchBoundaries("z.mjs", handled), [], "a real handler is not a swallow");
});


/* ---------------------------------------------------------------------------
 * THE MUTATING GUARD — ONE TEST, ON A COPY, ON PURPOSE.
 *
 * These three checks temporarily replace or delete a runner to prove the root runner
 * can go RED. Node runs TOP-LEVEL tests concurrently by default, so while one of them
 * held ssh's runner replaced by a stub, two other guards (this file's "every uck runner
 * sets an exit status", and the summary guards that spawn the root runner over all
 * ucks) read the stub and failed — a RED blaming the code for a race inside the test
 * file. Wrapping them in `describe(..., { concurrency: false })` did NOT fix it: that
 * option serialises a suite's SUBTESTS, not sibling top-level tests, and the guard still
 * read the stub mid-mutation. Node 26 also rejects `--no-file-parallelism`, so it cannot
 * be fixed by a flag either.
 *
 * Two things were therefore needed, and both are here now. All three mutations stay in a
 * single test (sequential by construction, each restoring before the next begins), AND
 * they happen in a scratch copy of the uck (scratchCopyOf) rather than in the working
 * tree — because ordering could not close the window, and a window that cannot be closed
 * must not contain anyone else's files. See scratchCopyOf for the stale-`original`
 * overwrite this also removes.
 * ------------------------------------------------------------------------- */
test("the root runner goes RED for each way a suite can hide: failing, unrunnable, uncounted", () => {
  const uck = "ssh";
  const tree = scratchCopyOf(uck);
  const runner = path.join(tree, uck, "test", "run-all.mjs");
  const injected = path.join(tree, uck, "test", "zz-injected-must-fail.test.mjs");
  // Preconditions BEFORE the try, and they clean up on failure: an assert inside the try
  // would leave scratchCopyOf's directory in /tmp forever. Measured: this box's /tmp
  // filled its inode table today, so leaked fixture directories are not free.
  let preok = false;
  try {
    assert.ok(existsSync(runner), `the copy must contain ${uck}/test/run-all.mjs, or this guard would prove nothing`);
    assert.ok(!existsSync(injected), "the injected filename must not already exist");
    preok = true;
  } finally {
    if (!preok) rmSync(tree, { recursive: true, force: true });
  }
  const original = readFileSync(runner, "utf8");

  const summaryOf = (label) => {
    // --root points the nested runner at the scratch tree; see the --root note in
    // test/run-all.mjs. Without it the copy would be undiscovered and every assertion
    // below would be made over a run that never saw the mutation.
    const r = runRoot(["--quiet", "--root", tree, uck]);
    const out = r.stdout + r.stderr;
    assert.ok(new RegExp(`PASS +${uck}`).test(out) === false, `${label}: ${uck} must not be reported PASS\n${out.slice(-1500)}`);
    return { status: r.status, out };
  };

  try {
    // Preconditions: the copy must be a real uck with a real runner, or "it went RED"
    // would be reachable from an empty fixture — the vacuity this repo keeps hitting.
    assert.deepEqual(discoverUcks(tree), [uck], `the scratch tree must discover exactly ${uck}`);
    assert.ok(runnerFor(tree, uck), "the copy must start with a runner, so its removal is the thing being tested");
    assert.equal(runRoot(["--quiet", "--root", tree, uck]).status, 0, "the pristine copy must be green before any mutation");

    // (1) A real failing test must reach the summary as FAIL, with a non-zero exit.
    //     This is the case every CI has and every green-run claim depends on.
    writeFileSync(
      injected,
      'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("injected failure", () => { assert.equal(1, 2); });\n',
    );
    let { status, out } = summaryOf("failing suite");
    assert.equal(status, 1, `a failing suite must make the root runner exit 1, got ${status}\n${out.slice(-1500)}`);
    assert.match(out, new RegExp(`FAIL +${uck}`), "the summary must name the failing uck");
    assert.match(out, /injected failure/, "the summary must name the FAILING TEST, not just 'exit 1'");
    assert.match(out, /blocking: [1-9]/, "the blocking count must be non-zero");
    rmSync(injected, { force: true });
    assert.equal(runRoot(["--quiet", "--root", tree, uck]).status, 0, "removing the injected file must return the uck to green");

    // (2) Tests that exist with no entry point — the orca/ssh situation before this
    //     change. Silent, because `node --test <uck>/test/` only works if guessed.
    rmSync(runner);
    ({ status, out } = summaryOf("missing runner"));
    assert.equal(status, 1, `unrunnable tests must fail the root runner, got ${status}\n${out.slice(-1500)}`);
    assert.match(out, new RegExp(`UNRUNNABLE +${uck}`), "must report UNRUNNABLE, not PASS and not an absent row");
    assert.match(out, /-> add ssh\/test\/run-all\.mjs/, "must name the remedy for the missing runner");
    writeFileSync(runner, original);

    // (3) A runner that exits 0 while describing itself only in adjectives. Without
    //     this, "PASS" would still be reachable with zero test counts anywhere —
    //     which is precisely fj's pre-change output ("all 4 suites passed").
    writeFileSync(runner, 'process.stdout.write("all suites passed\\n");\nprocess.exitCode = 0;\n');
    ({ status, out } = summaryOf("uncounted green"));
    assert.equal(status, 1, `an uncounted green must fail the root runner, got ${status}\n${out.slice(-1500)}`);
    assert.match(out, new RegExp(`UNRUNNABLE +${uck}`), "must refuse to label an uncounted run PASS");
    assert.match(out, /without reporting suite and test counts/, "must say WHAT was missing");
  } finally {
    writeFileSync(runner, original);
    rmSync(injected, { force: true });
    rmSync(tree, { recursive: true, force: true });
  }
  // The tree it mutated is a copy, so the working tree was never at risk. Assert that
  // rather than trust it: this is the assertion that would have caught the version of
  // this guard that wrote a stub into ssh/test/run-all.mjs for a sibling to read.
  assert.equal(readFileSync(path.join(ROOT, uck, "test", "run-all.mjs"), "utf8").includes("run-suite.mjs"), true, "the working tree's ssh runner must be untouched by this guard");
  assert.ok(!existsSync(path.join(ROOT, uck, "test", "zz-injected-must-fail.test.mjs")), "no injected file may reach the working tree");
});

/* ---------------- a nested runner must not silently run nothing ------------- */

test("a nested runner still executes its tests under a parent test runner", () => {
  // THE SCARIEST BUG FOUND WHILE WRITING THIS FILE, and the one most likely to come
  // back. Node's test runner sets NODE_TEST_CONTEXT / NODE_TEST_WORKER_ID on its
  // children. When a suite spawns another `node --test` — which is what every
  // run-all.mjs here does, and what the root entry point added for issue #17 makes the
  // normal case — the grandchild inherits those variables, decides it is already inside
  // a test file, prints
  //   Warning: node:test run() is being called recursively within a test file. skipping
  //   running files.
  // and executes NOTHING. Measured with the variables set: "# tests" lines emitted = 0,
  // exit code = 0. So under a parent runner (CI, or this very file) every uck would
  // have reported a clean pass having run zero tests, with the only evidence a stderr
  // warning. That is a false green at the scale of the whole repository.
  //
  // childTestEnv() strips the variables; runSuiteMain() additionally fails a suite that
  // emits the warning anyway. Both halves are asserted here, because stripping alone is
  // a fix nobody can see is load-bearing until the day Node changes the variable name.
  const r = spawnSync(
    process.execPath,
    ["-e", `
      import(${JSON.stringify(pathToFileURL(path.join(ROOT, "test", "lib", "run-suite.mjs")).href)}).then(async (m) => {
        const code = m.runSuiteMain({
          uck: "nested",
          here: ${JSON.stringify(path.join(ROOT, "orca", "test"))},
          uckDir: ${JSON.stringify(path.join(ROOT, "orca"))},
          repoRoot: ${JSON.stringify(ROOT)},
          deps: [],
          suites: ["parse.test.mjs"],
        });
        process.exit(code);
      });
    `],
    {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 300000,
      // Poison it on purpose: this is exactly the environment a parent runner creates.
      env: { ...process.env, NODE_TEST_CONTEXT: "child-v8", NODE_TEST_WORKER_ID: "1" },
    },
  );
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, `the nested run must pass, got ${r.status}:\n${out.slice(-1500)}`);
  assert.match(out, /tests passed/, "must report a test count");
  assert.match(out, /(\d+)\/(\d+) tests passed/, "the count must be real");
  const m = out.match(/(\d+)\/(\d+) tests passed/);
  assert.ok(m && Number(m[2]) > 0, `expected >0 tests offered, got ${m && m[0]} — zero means it ran nothing`);
  assert.doesNotMatch(out, /recursively within a test file/, "the recursion warning must not appear at all");
});

test("the exit code alone is NOT trusted to detect a failing suite", () => {
  // `node --test` can report `# fail 1` and still exit 0 (measured: an injected
  // assert.equal(1,2) inside ssh's suite produced `# fail 1` with status 0). A runner
  // that gates on r.status therefore prints "all suites passed" over a red test.
  // runSuiteMain() treats the TAP summary as the verdict; this asserts that directly,
  // with a fake spawn that exits 0 while reporting one failure.
  const runSuitePromise = import(pathToFileURL(path.join(ROOT, "test", "lib", "run-suite.mjs")).href);
  return runSuitePromise.then(({ runSuiteMain, hooks }) => {
    const realSpawn = hooks.spawnSync;
    const realWrite = process.stdout.write.bind(process.stdout);
    const chunks = [];
    try {
      hooks.spawnSync = () => ({
        status: 0, // the lie
        signal: null,
        stdout: "# tests 3\n# pass 2\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n",
        stderr: "",
      });
      process.stdout.write = (c) => {
        chunks.push(String(c));
        return true;
      };
      const code = runSuiteMain({ uck: "x", here: here, deps: [], suites: ["fake.test.mjs"] });
      const out = chunks.join("");
      assert.equal(code, 1, `exit 0 from the suite must not be believed, got run exit ${code}`);
      assert.match(out, /HAS FAILING TESTS/, "must name the failing suite");
      assert.match(out, /1 test\(s\) FAILED/, "the summary must count the failure, not just the passes");
    } finally {
      hooks.spawnSync = realSpawn;
      process.stdout.write = realWrite;
    }
  });
});

/* ------------------- optional skips: loud, and only for optional ------------- */

test("a declared-optional suite skips LOUDLY through the shared runner", async () => {
  // Drives runSuiteMain with an optional suite and asserts the printed block carries
  // a reason, a remedy, and the "ran zero tests" admission — plus exit 0, which is
  // the ONLY case where exit 0 is allowed with something absent.
  const { runSuiteMain, hooks } = await import(pathToFileURL(path.join(ROOT, "test", "lib", "run-suite.mjs")).href);
  const dir = mkdtempSync(path.join(os.tmpdir(), "fcli-opt-"));
  const realSpawn = hooks.spawnSync;
  const chunks = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  try {
    const uckDir = path.join(dir, "dummy");
    const t = path.join(uckDir, "test");
    mkdirSync(t, { recursive: true });
    // A package.json with no dependencies: the optional-capability question here is
    // about an oracle/creds, not an uninstalled package.
    writeFileSync(path.join(uckDir, "package.json"), JSON.stringify({ name: "dummy", type: "module" }));
    writeFileSync(path.join(t, "opt.test.mjs"), "import { test } from 'node:test';\ntest('x', () => {});\n");
    // testFilesFor(repoRoot, uck) reads repoRoot/<uck>/test. Without repoRoot:dir the
    // runner looked up "dummy" under the REAL repo root, found nothing, and this test
    // exercised the "suite ran" path while claiming to exercise the skip path — which is
    // how a mutation blanking the entire skip banner survived 15 green tests. Point it at
    // the fixture so `suites: ["opt.test.mjs"]` and `optionalSuites` describe the same
    // file that actually exists.
    void 0;

    hooks.spawnSync = () => ({ status: 0, signal: null, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" });
    process.stdout.write = (c) => {
      chunks.push(String(c));
      return true;
    };
    const code = runSuiteMain({
      uck: "dummy",
      here: t,
      uckDir,
      repoRoot: dir,
      suites: ["opt.test.mjs"],
      optionalSuites: ["opt.test.mjs"],
      optionalWhy: { "opt.test.mjs": "the oracle is not on this box" },
    });
    const out = chunks.join("");
    assert.equal(code, 0, `an optional skip must not fail the run, got ${code}`);

    // Assert the per-SUITE banner and the summary as SEPARATE things, with the banner
    // matched before the verdict line. A first version of this test asserted /SKIPPED/
    // anywhere in the output and then survived a mutation that replaced the banner's
    // "SKIPPED" with "ok": the word still appeared in the trailing summary, so the
    // reader saw "── opt.test.mjs ── ok" mid-stream and only the last line told the
    // truth. A skip loud only at the bottom is a skip a scrolled-out reader misses.
    const banner = out.slice(0, out.indexOf("all ran suites passed"));
    assert.match(banner, /SKIPPED/, "the block beside the suite must say SKIPPED in words");
    assert.match(banner, /reason: the oracle is not on this box/, "and must print the reason there, not only in the summary");
    assert.match(banner, /RAN ZERO TESTS/, "and must admit it contributed no tests, there");
    assert.match(out, /0 of 1 suites ran/, "the summary must count it as NOT run");
    assert.match(out, /1 SKIPPED/, "the summary must name the skip too");
  } finally {
    hooks.spawnSync = realSpawn;
    process.stdout.write = realWrite;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("declaring a suite optional WITHOUT a reason is an error, not a silent skip", async () => {
  const { runSuiteMain } = await import(pathToFileURL(path.join(ROOT, "test", "lib", "run-suite.mjs")).href);
  assert.throws(
    () => runSuiteMain({ uck: "dummy", here, uckDir: here, repoRoot: path.join(here, ".."), suites: ["a.test.mjs"], optionalSuites: ["a.test.mjs"] }),
    /requires optionalWhy/,
    "an optional suite with no printed reason is the silent skip this contract forbids",
  );
});

test("an uninstalled REQUIRED dependency is never downgraded to a skip", () => {
  // The one place a silent skip could creep back in: someone marks a real dependency
  // "optional" to make CI green. optionalSuites covers suites; this covers deps.
  const dir = mkdtempSync(path.join(os.tmpdir(), "fcli-optdep-"));
  try {
    const uckDir = path.join(dir, "dummy");
    mkdirSync(uckDir, { recursive: true });
    writeFileSync(path.join(uckDir, "package.json"), JSON.stringify({ name: "dummy", dependencies: { "not-installed-pkg": "^1.0.0" } }));
    writeFileSync(path.join(uckDir, "index.js"), "export function register(){return{name:'dummy'}}\n");

    const required = precheckDeps({ uck: "dummy", uckDir });
    assert.equal(required.state, "missing", "an undeclared-optional missing dep must be MISSING");

    const claimed = precheckDeps({
      uck: "dummy",
      uckDir,
      optional: ["not-installed-pkg"],
      optionalReasons: { "not-installed-pkg": "the oracle lives here" },
    });
    assert.equal(claimed.state, "skip", "an explicitly optional dep may skip");
    // …but the skip must be explainable, which is what the runner enforces.
    assert.match(claimed.skipped[0].reason, /oracle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
