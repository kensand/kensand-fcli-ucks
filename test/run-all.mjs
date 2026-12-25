// The repo-root test entry point.  Issue #17: `node --test test/` at the root of
// this repository died with `Could not find 'test/'`, because there was no root
// test directory — the command contributors and CI reach for simply did not
// exist, and the suites that DID exist (five ucks, fifteen files) ran only when
// someone remembered their individual paths. orca/ and ssh/ had four test files
// between them that nothing invoked at all.
//
// Two jobs, and the second is the one kenny asked for:
//
//   1. make the root command satisfiable — `node --test test/` must run and mean
//      something at main;
//   2. print a per-uck PASS / FAIL / MISSING / UNRUNNABLE / NO-TESTS summary, so
//      you can always tell which suites actually ran. Exit 0 is only ever
//      reachable when every uck with tests either passed or skipped an explicitly
//      optional capability with a printed reason.
//
// The summary is the product. A runner that prints "all tests passed" over a tree
// where half the suites were never invoked is the thing being replaced, so this
// file enumerates ucks from the filesystem (test/lib/ucks.mjs) and refuses to
// treat "I found no entry point" as a pass.
//
// Missing dependencies follow the four-property contract in
// test/lib/missing-deps.mjs: name the package, name `npm install --prefix <uck>`,
// say plainly that this is an install gap rather than a test failure, exit
// non-zero.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverUcks, runnerFor, testFilesFor, testableDirs, uckOf } from "./lib/ucks.mjs";
import { STATE, formatPrecheck, installHint, parseTap, precheckDeps } from "./lib/missing-deps.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");

// Which ucks may skip, and why. The list is deliberately explicit: an optional
// capability is a claim about the world ("this box may have no vault"), so it has
// to be written down and reviewable. Anything absent from here that cannot run is
// a FAIL — that is what stops an uninstalled package from hiding inside a skip.
//
// web-access/live.test.mjs is the one suite here that is genuinely optional in
// kenny's sense: it drives the REAL pi-web-access server, whose search providers
// need API keys and network. Measured with deps installed and no keys, two tests
// fail with "Auto provider search failed" — a box property, not a code property.
// The uck itself is still required (fake.test.mjs imports the SDK), so the uck
// reports MISSING without it; only the live suite is skippable, and only loudly.
const OPTIONAL_SUITES = {
  "web-access": {
    "live.test.mjs":
      "the live suite drives the real pi-web-access MCP server and its search " +
      "providers need network access and provider API keys, which a CI box or a " +
      "sandbox does not have. Set the provider keys the server documents to run it.",
  },
};

/**
 * Budgets, in ONE place, because they used to be three unrelated numbers and the
 * ladder they form is what kills a run.
 *
 * Nesting is the reason these must be read together and not per call site. The root
 * suite's guards spawn THIS file again (test/missing-dep-contract.test.mjs's census),
 * so one execution of `node test/run-all.mjs` contains: the `test` row (UCK_FILE_BUDGET,
 * because test/run-tests.mjs is just a runner like any other uck's) which inside it
 * contains a nested root run (NESTED_ROOT_BUDGET) which inside IT contains the uck
 * suites again. `outer >= inner` is therefore not a style rule, it is arithmetic: if the
 * guard file gets more than the row that contains it, the row is killed while the file is
 * still running, and the parent reports `TIMEOUT test killed by SIGTERM` with no TAP at
 * all — which is the exact CI shape item 424 is about.
 *
 * Measured on node 26.12.1, 32 cores, deps installed, ONE run at a time, wall clock:
 * every uck suite summed = ~78 s (mail 27.9, merge-cov 24.1, mqtt 9.0, web-access 3.2,
 * fj 3.1, ha 2.5, vaultwarden 2.2, gh 1.4, slop 1.7, ssh 0.9, orca 0.9, 7 ucks 0 s);
 * `node test/run-all.mjs --quiet test` = 52.6 s. So 300 s is ~4x the nested root run and
 * 600 s is ~11x the guard file, against a CI runner measured (workflow header, node 22)
 * at roughly 2x slower than this box on spawn-heavy work. The 900 s these numbers replace
 * was not a budget, it was the absence of one: a value large enough that nothing could
 * exceed it, so nothing could be blamed, so the recursion below stayed invisible.
 */
export const BUDGET = {
  /** One uck's `test/run-all.mjs`. Largest: it may contain the root suite. */
  UCK_FILE_BUDGET: 600000,
  /** One *.test.mjs inside a uck (test/lib/run-suite.mjs's per-file default). */
  SUITE_FILE_BUDGET: 120000,
  /** A root run spawned BY a guard. Smallest: it is the innermost, and it must fit. */
  NESTED_ROOT_BUDGET: 300000,
};

/**
 * Capture ceiling for a spawn that pipes a runner's stdout.
 *
 * Node's default is 1 MiB, and the unfiltered root run prints ~200 KB per uck —
 * TAP from the suite, re-emitted through the uck's runner, re-emitted through the root
 * runner, re-emitted through a guard — so two or three copies of one uck's output
 * approach the default. Past it, spawnSync reports `error: E2BIG` with status null and
 * signal null, which runUck maps to UNRUNNABLE and a guard maps to a thrown error: a RED
 * naming the wrong thing. Vaultwarden's own suite already passes 1 << 24 for this reason.
 */
const MAX_CAPTURE = 1 << 26;

/** Env passed to a uck's runner so it can honour the same skip decisions. */
function childEnv(uck) {
  // FCLI_NESTED_ROOT says "a root runner is above me, whatever it says about itself".
  // FCLI_ROOT_RUN cannot carry that on its own: the guards deliberately STRIP
  // FCLI_ROOT_RUN from their children (a child of the root runner would otherwise report
  // the `test` row as SKIPPED and the census would be made over `suites that ACTUALLY
  // RAN: 0`), and the strip is correct. What was missing is a marker the strip does not
  // remove, so a nested run still knows it is nested. See the recursion note in runUck.
  const env = { ...process.env, FCLI_ROOT_RUN: "1", FCLI_NESTED_ROOT: "1" };
  const opt = OPTIONAL_SUITES[uck] || {};
  const names = Object.keys(opt);
  if (names.length) env.FCLI_OPTIONAL_SUITES = names.join(",");
  return env;
}

function classify(tree, uck, runner, files) {
  const uckName = uckOf(uck);
  if (!runner) {
    if (files.length || uckName === null) {
      return {
        status: "UNRUNNABLE",
        note: `${files.length} test file(s) exist but no test/run-all.mjs invokes them`,
        fix: `add ${path.join(uck, "test", "run-all.mjs")} (test/lib/run-suite.mjs makes it ~10 lines)`,
      };
    }
    return { status: "NO-TESTS", note: "no test/ directory", fix: `add ${path.join(uck, "test", "<name>.test.mjs")}` };
  }
  const pre = precheckDeps({ uck, uckDir: path.join(tree, uck) });
  if (pre.state === STATE.MISSING) {
    return {
      status: "MISSING",
      note: pre.missing.join(", "),
      fix: pre.hint.command,
      blocks: pre.missing.length,
    };
  }
  return { status: "RUN", pre };
}

function runUck(tree, uck, runner) {
  // A parent `node --test test/` is already executing THIS file, which is the same
  // file test/run-tests.mjs is about to spawn. Running it again inside this run would
  // re-execute the guards, and their inject-then-restore tests would fight the
  // originals (measured: the nested copy exited 7 and the outer run reported
  // "test: FAIL" over a passing tree), so the inner one skips instead of duplicating
  // work — and says so, rather than reporting an empty pass.
  //
  // THE GATE READS BOTH MARKERS, AND THAT IS THE FIX FOR A RUN THAT NEVER ENDED.
  // With FCLI_ROOT_RUN alone as the condition, the guard suite's own nested root run —
  // which strips that variable on purpose, so the census can see every row — took the
  // `test` row as a real suite, spawned test/run-tests.mjs, which re-ran the census
  // guard, which spawned another unfiltered root run. Unbounded recursion, one nesting
  // level per ~60-100 s, nothing terminating it but the outer kill. Read out of a live
  // process tree of one local run of `node test/run-tests.mjs`:
  //
  //   run-all.mjs <- run-tests.mjs <- run-all.mjs <- run-tests.mjs <- run-all.mjs --quiet
  //     <- missing-dep-contract.test.mjs <- missing-dep-contract.test.mjs <- run-tests.mjs
  //
  // (8 concurrent `run-all.mjs --quiet`, coordinator-counted at 98 node processes.) That
  // is CI run 51691904587's `TIMEOUT test killed by SIGTERM` with no TAP printed, and its
  // 17-minute step 7 — not a slow suite. FCLI_NESTED_ROOT is set by childEnv above and is
  // NOT in the guards' strip list, so depth >= 1 always sees it. Depth is therefore 1 by
  // construction, and the census still sees all 20 rows because only the `test` ROW is
  // skipped in a nested run, never any other row.
  if (uck === "test" && (process.env.FCLI_ROOT_RUN === "1" || process.env.FCLI_NESTED_ROOT === "1")) {
    return {
      out:
        "test: SKIPPED in this invocation — it is already running as the parent of this process\n" +
        "      (nested root run detected via FCLI_ROOT_RUN/FCLI_NESTED_ROOT). The guards are executing; they are\n" +
        "      simply not re-executed as a child of themselves.\n" +
        "      THIS SUITE RAN ZERO TESTS AS A CHILD. Run `node test/run-all.mjs` directly to see\n" +
        "      its own verdict line.\n",
      status: 0,
      signal: null,
      selfSkipped: true,
    };
  }
  const r = spawnSync(process.execPath, [runner], {
    stdio: ["ignore", "pipe", "pipe"],
    // NOT `cwd: tree`. A uck's runner reaches its shared harness by RELATIVE path
    // (`import … from "../../test/lib/run-suite.mjs"`), so the spawn must stay in the
    // real repo or a scratch tree's copy resolves ../../test/lib inside /tmp and dies
    // with ERR_MODULE_NOT_FOUND — a FAIL naming nothing but a module path, which is the
    // exact shape this repo's contract forbids. --root re-roots DISCOVERY only; the
    // copied runner still imports the real test/lib.
    cwd: ROOT,
    env: childEnv(uck),
    timeout: BUDGET.UCK_FILE_BUDGET,
    maxBuffer: MAX_CAPTURE,
  });
  const out = (r.stdout?.toString() ?? "") + (r.stderr?.toString() ?? "");
  return { out, status: r.status, signal: r.signal };
}

/**
 * Derive the uck verdict from its captured output rather than trusting its exit
 * code alone.
 *
 * The exit code is still the primary signal — this is not a gate that overrides
 * a child. What it adds is the ability to tell a MISSING-deps exit 1 apart from a
 * real test-failure exit 1, which is property (c) of the contract: "install gap"
 * and "broken test" must not print the same word. If a runner exits 1 while
 * printing no install-gap banner, it is reported as FAILED, which is the honest
 * default.
 */
function verdictFrom(uck, res) {
  const installGap = /is an install gap, not a test failure|not installed for this uck/.test(res.out);
  if (installGap && res.status !== 0) {
    const pkg = res.out.match(/'([^']+)' (?:is|are) not installed for this uck/)?.[1] ?? "(see banner)";
    const fix = res.out.match(/fix:\s*(npm install --prefix \S+)/)?.[1] ?? "(see banner)";
    return { status: "MISSING", note: pkg, fix };
  }
  if (res.signal) return { status: "TIMEOUT", note: `killed by ${res.signal}`, fix: `raise the timeout or bisect ${uck}/test/` };
  if (res.status !== 0) {
    // Name WHICH suite broke, not just "exit 1". "(no failure line found)" was the
    // actual output while debugging this change, and an operator cannot act on it —
    // the same complaint as a missing dependency that prints a bare module path.
    const failedNames = [...res.out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());
    const firstFail =
      res.out.split("\n").find((l) => /SUITE FAILED|HAS FAILING TESTS|NO USABLE TEST SUMMARY|RAN ZERO TESTS|^# fail [1-9]/.test(l)) ??
      "(no failure line in output)";
    const which = failedNames.length ? `${failedNames.length} failing test(s): ${failedNames.slice(0, 3).join(" | ")}` : firstFail.trim().slice(0, 120);
    return { status: "FAIL", note: `exit ${res.status}: ${which.slice(0, 200)}`, fix: `node --test ${path.join(uck, "test", "run-all.mjs")}` };
  }
  // A green runner must still account for its tests. Exit 0 with no count is the
  // silent-pass shape this whole change exists to kill, so numbers are required,
  // not preferred: "all suites passed" with no denominator is exactly the claim
  // issue #17 says nobody could verify.
  const ranSuites = res.out.match(/(\d+) of (\d+) suites ran/);
  const skipped = res.out.match(/(\d+) SKIPPED/g)?.length ?? 0;
  const counts = res.out.match(/(\d+)\/(\d+) tests passed/);
  if (!ranSuites || !counts) {
    return {
      status: "UNRUNNABLE",
      note: "runner exited 0 without reporting suite and test counts",
      fix: `make ${uck}/test/run-all.mjs print "N of M suites ran" and "P/T tests passed" (test/lib/run-suite.mjs does)`,
    };
  }
  // Exit 0 with skipped rungs is "loudly not everything ran", not a pass. It gets its own
  // status so PASS= cannot be read as "fully verified" while it still does not fail the run:
  // a genuine red is FAIL above, and a box that merely lacks a tool is reported, not hidden.
  const incomplete = res.out.match(/(\d+) suite\(s\) INCOMPLETE/)?.[1];
  if (incomplete) {
    return {
      status: "INCOMPLETE",
      note: `${incomplete} suite(s) ran but skipped rungs (reason printed above); ${counts[1]}/${counts[2]} tests passed`,
      summary: res.out.match(/^(?:ran suites had no failures|.*suites FAILED).*$/m)?.[0] ?? "",
      fix: `give this box the missing tool/credential, then re-run: node --test ${path.join(uck, "test", "run-all.mjs")}`,
    };
  }
  const note = [
    `${ranSuites[1]}/${ranSuites[2]} suites`,
    `${counts[1]}/${counts[2]} tests`,
    skipped ? `${skipped} suite(s) SKIPPED` : null,
  ]
    .filter(Boolean)
    .join(", ");
  // The wording widened when INCOMPLETE landed: a suite with no failures but skipped
  // rungs no longer says "all ran suites passed", and a summary line that silently came
  // back empty made the row unreadable (this repo has already been bitten by a regex that
  // quietly matched nothing, so match both verdict phrasings explicitly).
  const summary = res.out.match(/^(?:all ran suites passed|ran suites had no failures|.*suites FAILED).*$/m)?.[0] ?? "";
  return { status: "PASS", note, summary };
}

function main() {
  // `--root <dir>` exists for test/missing-dep-contract.test.mjs, which has to prove the
  // root runner goes RED by deleting and replacing a uck's runner. It does that on a
  // COPY of the uck, and a copy is only observable if discovery can be pointed at it.
  //
  // The default is the real ROOT and nothing else reads this flag, so CI and every
  // documented invocation are unchanged. It is an option rather than an environment
  // variable on purpose: the guards strip inherited runner identity from their children
  // (see the env block in runRoot) precisely because env markers leak too far, and a
  // marker that says "the repo is over there" leaking into a child would relocate the
  // runner's whole view of the tree.
  //
  // What follows `tree`, and what deliberately does not. Discovery, the dependency
  // precheck and the test-file listing all re-root, because a flag that left any of them
  // pointing at ROOT would report about the repo while claiming to report about the
  // fixture. Measured before discovery was re-rooted: --root at a scratch copy whose
  // ssh/test/run-all.mjs had been replaced by the "all suites passed" stub still printed
  // `PASS ssh 3/3 suites, 21/21 tests` — runnerFor(ROOT, …) found the REAL runner by
  // absolute path, so the mutation was invisible and the guard built on it would have
  // asserted nothing at all.
  //
  // The spawn cwd does NOT follow the tree (see runUck): a uck's runner imports the
  // shared harness by relative path, so it must keep resolving against the real repo.
  // The `test` row is likewise never re-rooted, so a scratch tree cannot invent a green
  // row for the repo's own guards. Both limits are why a scratch tree is always filtered
  // to the single uck being mutated.
  const argv = process.argv.slice(2);
  let tree = ROOT;
  const ri = argv.indexOf("--root");
  if (ri !== -1) {
    const arg = argv[ri + 1];
    if (!arg) {
      process.stderr.write("--root needs a directory. A runner that silently ignored a half-written flag would report on the repo while claiming to report on a fixture.\n");
      process.exit(2);
    }
    tree = path.resolve(arg);
    if (!fs.existsSync(tree)) {
      process.stderr.write(`--root ${tree} does not exist. Refusing to scan a directory that is not there.\n`);
      process.exit(2);
    }
    argv.splice(ri, 2);
  }

  // testableDirs, not discoverUcks: the root suite must appear in its own summary.
  // A summary that can omit the guards it lives beside is exactly the "which suites
  // actually ran?" blindness issue #17 is about. Measured: the first draft of the
  // coverage test asserted a row for every uck and passed with the root suite itself
  // nowhere in the table.
  const dirs = testableDirs(tree);
  if (!dirs.length) {
    process.stderr.write("root runner: discovered zero ucks under the repo root. A runner that\nfinds nothing and exits 0 is the silent pass this repo is trying to remove; exit 1\n");
    process.exit(1);
  }

  const only = argv.filter((a) => !a.startsWith("-"));
  const wantQuiet = argv.includes("--quiet");

  const rows = [];
  for (const uck of dirs) {
    if (only.length && !only.includes(uck)) continue;
    const runner = runnerFor(tree, uck);
    const files = testFilesFor(tree, uck);
    const c = classify(tree, uck, runner, files);

    if (c.status !== "RUN") {
      rows.push({ uck, ...c, tests: null });
      if (!wantQuiet) process.stdout.write(`\n### ${uck}: ${c.status}\n${c.note}\n${c.fix ? `  fix: ${c.fix}\n` : ""}`);
      continue;
    }

    if (!wantQuiet) process.stdout.write(`\n━━━ ${uck} ${"━".repeat(Math.max(0, 56 - uck.length))}\n`);
    const res = runUck(tree, uck, runner);
    if (!wantQuiet) process.stdout.write(res.out);
    // A suite skipped by the harness itself must never be tallied PASS: it ran zero
    // tests, and "PASS" here is exactly the claim this contract exists to protect.
    const v = res.selfSkipped
      ? { status: "SKIPPED", note: "already running as this run's parent (see banner above)" }
      : verdictFrom(uck, res);
    rows.push({ uck, ...v });
  }

  // The summary kenny asked for: which suites ACTUALLY ran, in one table, last
  // thing on screen. Counts are printed even when zero, because "0" is the
  // answer to "did anything run?" and an omitted row is how that gets missed.
  const order = ["PASS", "SKIPPED", "INCOMPLETE", "MISSING", "FAIL", "UNRUNNABLE", "TIMEOUT", "NO-TESTS"];
  // NOT gated on wantQuiet, unlike the per-suite noise above it. `--quiet` exists to
  // drop child TAP, and this summary is the part of this file some caller grades
  // rather than reads: the workflow's next step parses counts out of it, so
  // suppressing it under --quiet makes a quiet run ungradeable and a gate that reads
  // it silently reads nothing.
  process.stdout.write(`\n${"=".repeat(72)}\nPER-UCK SUMMARY  (${rows.length} uck(s) considered)\n${"=".repeat(72)}\n`);
  for (const r of rows) {
    process.stdout.write(`  ${r.status.padEnd(11)} ${String(r.uck).padEnd(12)} ${r.note ?? ""}\n`);
    if (r.fix) process.stdout.write(`  ${" ".repeat(11)} -> ${r.fix}\n`);
  }
  const tally = {};
  for (const r of rows) tally[r.status] = (tally[r.status] || 0) + 1;
  process.stdout.write(`${"-".repeat(72)}\n`);
  process.stdout.write(
    order
      .filter((s) => tally[s])
      .map((s) => `${s}=${tally[s]}`)
      .join("  ") + "\n",
  );

  // BEFORE the tally, because `blocking: 0` is a claim about a run that did happen, and
  // a nested root run that skipped its own guards made that claim about 19 of 20 rows.
  //
  // What this refuses, and why a comment was not enough. The census guard needs a root
  // run whose `test` row is skipped (else the guards re-execute inside themselves) and
  // whose every other row is present. Stripping FCLI_ROOT_RUN gave it both — and also
  // removed the only knowledge a child had that it was a child, which is the recursion
  // documented in runUck. The depth marker fixes the recursion; this line refuses the
  // other failure mode, a nested root run that silently ran 19 rows and tallied them like
  // a full one. Without it, a guard that asserts "the tally accounts for all 20 dirs"
  // would pass over a run that never looked at the root suite, and a CI box could ship a
  // summary whose `suites that ACTUALLY RAN` denominator quietly meant something else.
  //
  // The guards that need a nested run pass the `test` dir explicitly and import this file
  // as a module (see the header of test/missing-dep-contract.test.mjs), so a nested run is
  // always a deliberate, filtered invocation — never an accidental full one.
  if (process.env.FCLI_NESTED_ROOT === "1" && only.length === 0) {
    process.stderr.write(
      "root runner: refusing an UNFILTERED nested root run.\n" +
        "      A root run inside a root run has no `test` row (the guards are already running\n" +
        "      above it), so its tally describes 19 directories while claiming to describe 20,\n" +
        "      and a guard graded on it would certify a run that skipped the repo's own suite.\n" +
        "      fix: pass the directories the assertion is about, e.g. `run-all.mjs --quiet test`,\n" +
        "           or run the full census from the top level: node test/run-all.mjs\n",
    );
    process.exit(2);
  }

  const ran = tally.PASS ?? 0;
  const skipped = tally.SKIPPED ?? 0;
  const incomplete = tally.INCOMPLETE ?? 0;
  const blockers = order
    .filter((s) => !["PASS", "SKIPPED", "NO-TESTS", "INCOMPLETE"].includes(s))
    .reduce((n, s) => n + (tally[s] ?? 0), 0);

  // `considered:` belongs in this sentence and nowhere else. `blocking: 0` is a
  // satisfied assertion; "8 suites ran" is a satisfied assertion of the same kind,
  // and neither says how many there were to run. A gate that reads only the number
  // that passed cannot tell "8 ran" from "8 ran and 7 stopped being discovered", so
  // a uck whose test/ directory vanished — renamed, moved, or deleted — would raise
  // the green it already prints. Denominator printed next to numerator is the whole
  // fix; nothing here decides what the number should be, because that number is a
  // policy claim about the repo and this file's job is to make the question answerable.
  process.stdout.write(
    `\nsuites that ACTUALLY RAN: ${ran} of ${rows.length} considered${skipped ? `; skipped with a printed reason: ${skipped}` : ""}${incomplete ? `; ran but INCOMPLETE (skipped rungs): ${incomplete}` : ""}; blocking: ${blockers}\n`,
  );

  // NO-TESTS is reported but does not fail the run: ten of these ucks are
  // zero-dependency CLIs whose behaviour CI already proves loads (the register()
  // step). Making that RED would turn the run red for a state that predates this
  // change and is not a missing dependency. UNRUNNABLE is different — those files
  // exist and are silently ignored, which is a lie, so it blocks.
  //
  // INCOMPLETE sits with NO-TESTS/SKIPPED (reported, not blocking) and NOT with FAIL:
  // it means real tests ran and passed and the rest needs a tool this box does not
  // have. It is spelled out in the table and in the line above so a green run can never
  // be read as "everything was verified". A real assertion failure is FAIL, which does
  // block — test/incomplete-suite.test.mjs asserts both halves of that distinction.
  // Being non-blocking is NOT the same as being quiet, and it is the non-blocking-but-
  // loud property that matters here: making it block would put it back in the exit code,
  // which is what made GitHub skip the vacuity guard that this whole PR exists to run.
  process.exit(blockers ? 1 : 0);
}

// `import.meta.url === pathToFileURL(process.argv[1]).href` is the standard "run, don't
// just import" test, and the guard here exists for one reason: the census in
// test/missing-dep-contract.test.mjs must produce EXACTLY the TAP that `node
// --test test/missing-dep-contract.test.mjs` produces, including the reporter's `# ` escapes.
// Spawning this file by path re-entered main(), so the nested run was a second ROOT table
// rather than the guard's own TAP; stripping the runner env then removed the escapes, and
// the guard's regexes (written against `/^(?:ok|not ok) \d+ - test: (PASS|FAIL)/m`, which
// is the escaped `# ok 1 - test: PASS` shape) could not match. A guard whose regex cannot
// match is a guard that proves nothing, so the nested root run is imported instead: the
// marker is set by the importing process's env, the depth limit holds, and main() still
// runs at the top level exactly as it does when a human types the command.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
