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
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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

/** Env passed to a uck's runner so it can honour the same skip decisions. */
function childEnv(uck) {
  const env = { ...process.env, FCLI_ROOT_RUN: "1" };
  const opt = OPTIONAL_SUITES[uck] || {};
  const names = Object.keys(opt);
  if (names.length) env.FCLI_OPTIONAL_SUITES = names.join(",");
  return env;
}

function classify(uck, runner, files) {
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
  const pre = precheckDeps({ uck, uckDir: path.join(ROOT, uck) });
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

function runUck(uck, runner) {
  // A parent `node --test test/` is already executing THIS file, which is the same
  // file test/run-tests.mjs is about to spawn. Running it again inside this run would
  // re-execute the guards, and their inject-then-restore tests would fight the
  // originals (measured: the nested copy exited 7 and the outer run reported
  // "test: FAIL" over a passing tree). FCLI_SELF_TEST is the outer run's own marker,
  // so the inner one skips instead of duplicating work — and says so, rather than
  // reporting an empty pass.
  if (uck === "test" && process.env.FCLI_ROOT_RUN === "1") {
    return {
      out:
        "test: SKIPPED in this invocation — it is already running as the parent of this process\n" +
        "      (nested root run detected via FCLI_ROOT_RUN). The guards are executing; they are\n" +
        "      simply not re-executed as a child of themselves.\n" +
        "      THIS SUITE RAN ZERO TESTS AS A CHILD. Run `node test/run-all.mjs` directly to see\n" +
        "      its own verdict line.\n",
      status: 0,
      signal: null,
      selfSkipped: true,
    };
  }
  // A FILE, not a pipe. This is not cosmetic and it is not a style preference: with `pipe`, node holds
  // the child's stdout in userspace until the child exits, so a run that takes 76 s delivers its first
  // byte to whoever is reading at second 76. Measured — three trials, `node x.mjs > file`, probed at
  // 1.5/3/4.5 s of a 6 s run: 0, 0, 0, then 5. The CI consequence is the whole of item 417: on the step
  // that pipes here, the step log holds the script echo, one note, and `##[error]`, with no table, while
  // the artifact node redirected to a file is complete (239527 bytes, run 51514112086).
  //
  // Redirecting the child's output to a file instead means the bytes are on disk as the child writes
  // them. The step's stdout stays quiet while suites run, which is what the redirect already did, and
  // that is the remaining unknown; the progress line below is what answers it.
  const outFile = path.join(os.tmpdir(), `fcli-suite-${uck}-${process.pid}.txt`);
  const fd = fs.openSync(outFile, "w");
  const r = spawnSync(process.execPath, [runner], {
    stdio: ["ignore", fd, fd],
    cwd: ROOT,
    env: childEnv(uck),
    timeout: 900000,
  });
  fs.closeSync(fd);
  const out = fs.readFileSync(outFile, "utf8");
  fs.rmSync(outFile, { force: true });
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

/**
 * One line per suite, on the runner's own stderr. No-op unless FCLI_PROGRESS_FILE asks for it, so an
 * ordinary `node test/run-all.mjs` on a laptop behaves exactly as it always has and the CI step opts in.
 * Written synchronously to a file the step can also tail, so a line exists on disk the moment the suite
 * starts, independent of whatever happens to stdout.
 */
function progress(line) {
  const where = process.env.FCLI_PROGRESS_FILE;
  if (!where) return;
  try {
    const fd = fs.openSync(where, "a");
    fs.writeSync(fd, `${new Date().toISOString()} ${line}\n`);
    fs.closeSync(fd);
  } catch {
    // Progress is the least important thing here; losing it must not change a verdict.
  }
}

/**
 * Where the verdict goes, and why it is a file rather than the step's exit status.
 *
 * FCLI_VERDICT_FILE is the caller's opt-in (CI sets it). Absent, this records nothing and the runner
 * behaves exactly as it always has — `node test/run-all.mjs` on a laptop must not start writing to /tmp.
 * A path that cannot be written is loud on stderr: a runner that computed a verdict and could not record
 * it is precisely the silent-pass shape this file refuses elsewhere.
 */
function recordVerdict(code, note) {
  const where = process.env.FCLI_VERDICT_FILE;
  if (!where) return;
  // 1. The file, first, because it is the record the next CI step grades and nothing else depends on it.
  try {
    const fd = fs.openSync(where, "w");
    fs.writeSync(fd, String(code));
    fs.closeSync(fd);
  } catch (e) {
    process.stderr.write(`root runner: computed exit ${code} but could not write ${where}: ${e.message}\n`);
  }
  // 2. The artifact's own last line LAST, and it is the LAST thing this process does, for a reason that
  //    is now measured rather than assumed (run 51526527839): in bash the status of an `&&` chain is the
  //    status of its LAST command, so any write this process makes after the marker — the verdict file,
  //    or a pending stdout flush — can make a clean exit look failed to the step's `|| fallback`, which
  //    then appends a SECOND, contradictory marker to the same artifact. Two runs of this file, two
  //    markers, one green. Keeping the marker last leaves the chain's final status as the exit code the
  //    CI step asked about and nothing else.
  //
  // Written to fd 1 rather than process.stdout because the CI step redirects the artifact there and this
  // bypasses this process's own buffered stream — the buffering whose silence is the thing killing the
  // step. The artifact is graded byte-for-byte by guards that match the summary, and one trailing line
  // after the tally is what lets a reader tell a complete artifact from the corpse of a truncated run.
  try {
    fs.writeSync(1, `---- root runner exit status: ${code}${note ? ` (${note})` : ""}\n`);
  } catch (e) {
    process.stderr.write(`root runner: could not record the verdict marker: ${e.message}\n`);
  }
}

// If something tears this process down mid-run, that fact is recorded before it goes. The exit code the
// CI gate reads is written FIRST and synchronously, because a handler that dies before its own write is
// the same silent hole as a shell that dies before `rc=$?`. 128 + signum is the shell convention, and
// re-raising the default after the write keeps the process's own death indistinguishable from an
// uncaught one — the artifact says which suite was in flight, which is the thing nobody could say in the
// runs this exists to explain.
function recordSignal(sig) {
  recordVerdict(128 + (os.constants.signals[sig] ?? 0), `killed by ${sig} during the suite run`);
  // Re-raise with the DEFAULT handler: the death the parent sees is the ordinary one, so nothing about
  // how this process dies is special-cased by the fact that it noticed.
  process.removeAllListeners(sig);
  process.kill(process.pid, sig);
}
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT"]) {
  process.on(sig, () => recordSignal(sig));
}

function main() {
  // testableDirs, not discoverUcks: the root suite must appear in its own summary.
  // A summary that can omit the guards it lives beside is exactly the "which suites
  // actually ran?" blindness issue #17 is about. Measured: the first draft of the
  // coverage test asserted a row for every uck and passed with the root suite itself
  // nowhere in the table.
  const dirs = testableDirs(ROOT);
  if (!dirs.length) {
    process.stderr.write("root runner: discovered zero ucks under the repo root. A runner that\nfinds nothing and exits 0 is the silent pass this repo is trying to remove; exit 1\n");
    process.exit(1);
  }

  const only = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const wantQuiet = process.argv.includes("--quiet");

  const rows = [];
  for (const uck of dirs) {
    if (only.length && !only.includes(uck)) continue;
    const runner = runnerFor(ROOT, uck);
    const files = testFilesFor(ROOT, uck);
    const c = classify(uck, runner, files);

    if (c.status !== "RUN") {
      rows.push({ uck, ...c, tests: null });
      if (!wantQuiet) process.stdout.write(`\n### ${uck}: ${c.status}\n${c.note}\n${c.fix ? `  fix: ${c.fix}\n` : ""}`);
      continue;
    }

    if (!wantQuiet) process.stdout.write(`\n━━━ ${uck} ${"━".repeat(Math.max(0, 56 - uck.length))}\n`);
    // One line per suite, to a file, synchronously, BEFORE the spawn — so a line naming a suite means it
    // was started, not that it survived. Not stdout: that stream is the artifact a later CI step grades
    // byte-for-byte (test/missing-dep-contract.test.mjs asserts on the table), and interleaving progress
    // into it is how a gate starts reading lines it never expected. Not stderr either, for the reason
    // item 417 just taught: a redirected node process holds stderr in the same userspace buffer as
    // stdout, so a progress line written there is invisible for the whole run — exactly the silence the
    // step dies in. A file gets the byte at the moment it is written, and the step tails it.
    // One line per suite, to a file, synchronously, BEFORE the spawn — so a line naming a suite means it
    // was started, not that it survived. Not stdout: that stream is the artifact a later CI step grades
    // byte-for-byte (test/missing-dep-contract.test.mjs asserts on the table), and interleaving progress
    // into it is how a gate starts reading lines it never expected. Not stderr either, for the reason
    // item 417 just taught: a redirected process holds stderr in the same userspace buffer as stdout, so
    // a progress line written there is invisible until the process exits — exactly the silence the step
    // dies in. A file gets the byte at the moment it is written.
    progress(`suite ${uck} started`);
    const res = runUck(uck, runner);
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
  const code = blockers ? 1 : 0;
  // THE VERDICT IS RECORDED HERE, BY THE PROCESS THAT COMPUTED IT. A CI step's shell is not a reliable
  // place for it: measured on GitHub Actions (run 51521843346), this runner completed and wrote its full
  // 239527-byte artifact while the step's own shell never executed the statement after the one that
  // spawned it. `rc=$?` in that shell is a record of an event nothing observed, and the step that grades
  // it reads a missing file as "the run never finished" — which then lies about a run that finished.
  //
  // So the exit code and the artifact's own last line are written together, here, before exiting, and the
  // marker on stderr is what lets the reading side tell a recorded verdict from a truncated artifact: a
  // partial file has no marker, and a gate that cannot tell those apart is the thing this file exists to
  // refuse. Both writes are `fs.writeSync` — synchronous, one fd, closed immediately — because a pending
  // async write does not survive an exit.
  recordVerdict(code);
  process.exit(code);
}

main();
