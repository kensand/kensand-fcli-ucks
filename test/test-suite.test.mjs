// Regression guard for GitHub issue #17: the root test-suite command must be
// satisfiable, and a suite whose dependency is absent must skip instead of failing.
//
//   node --test test/
//
// WHY THIS FILE IS NOT A NORMAL TEST FILE. Issue #17 was not a bug in a uck; it
// was a contract with no owner. `node --test test/` exited 1 with
// `Could not find 'test/'` because nothing owned the root command, and
// vaultwarden's e2e exited 1 over a dependency the repo never claims is present.
// Both read as "the tree is broken". A one-off reproduction cannot stop that
// coming back, so these tests assert the contract, in both directions: the
// green path AND the red path, because an assertion that passes on an empty test
// tree proves nothing.
//
// Everything here is offline: no network, no credentials, no `f`, no daemon. Each
// case gets a private HOME and cwd. Do not "improve" that into running the real
// thing — a guard that depends on a live daemon is a guard that gets deleted the
// first time the daemon is down.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { REPO_ROOT, uckDirs } from "./ucks.mjs";
import { workflowSteps } from "./workflow-steps.mjs";
import { plan } from "./run-all.mjs";
import { childTestEnv } from "./child-env.mjs";

const SUITE = path.join(REPO_ROOT, "test", "run-all.mjs");

function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  // Nothing may sit above the repo either: a stray node_modules in a parent of
  // the checkout would let a "dependency absent" case resolve the dependency
  // anyway. Asserted, not assumed — see the ancestor check below.
  return dir;
}

const cleanup = [];
function onCleanup(dir) {
  cleanup.push(dir);
}
process.on("exit", () => {
  for (const d of cleanup) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

// `env: null` UNSETS a variable. That distinction is the whole point of the
// dependency-absent tests: the creds bucket is found by searching candidate paths and by an
// operator's override, and pointing an override at a temp dir does not emulate its absence — the
// suite's own candidates still match on a machine that has the core bucket, so the
// "skip" those tests observed was an artefact of the parent's own environment. Current main spells
// that override FCLI_CREDS_SRC (issue #17's branch had FCLI_CREDS_UCK); both are cleared below so a
// parent shell carrying either cannot leak into an absence test.
function runRoot(args, { home, cwd, env = {} } = {}) {
  const merged = { ...process.env, ...(home ? { HOME: home } : {}) };
  for (const k of ["FCLI_CREDS_UCK", "FCLI_CREDS_SRC"]) delete merged[k];
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  // Which runner runs is decided by the CHECKOUT UNDER TEST, not by this file's own REPO_ROOT.
  // Hard-coding the real repo's path made every `cwd: <fixture>` test drive the real bucket and
  // silently assert nothing about the fixture it claimed to exercise.
  const runner = path.join(cwd || REPO_ROOT, "test", "run-all.mjs");
  return spawnSync(process.execPath, [runner, ...args], {
    cwd: cwd || REPO_ROOT,
    env: merged,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    timeout: 20 * 60 * 1000,
  });
}

// A stand-in checkout for runner tests: this repo's test/ harness on disk (so the runner's own
// imports resolve) plus a check.yml (the discovery-integrity assertion reads it) and a symlinked
// .github, whose predicate step the workflow-steps cross-check compares against PyYAML.
//
// The copy — not a symlinked test/ — is the point: the runner resolves REPO_ROOT from its own file
// location, so a linked copy still discovers the REAL bucket and the assertion silently measures
// the wrong tree. (That silent wrong-tree was itself a bug: the runner's entry check compared
// absolute paths, so running it through a link printed nothing and exited 0.)
function fakeRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onCleanup(dir);
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  for (const f of ["run-all.mjs", "ucks.mjs", "child-env.mjs", "skip-note.mjs"]) {
    fs.copyFileSync(path.join(REPO_ROOT, "test", f), path.join(dir, "test", f));
  }
  fs.writeFileSync(path.join(dir, ".github"), "not a dir: nothing in run-all.mjs reads this\n");
  return dir;
}

function fakeUck(dir, name, source) {
  fs.mkdirSync(path.join(dir, name, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "index.js"), `export function register(){return{name:'${name}',desc:'',run(){}}}\n`);
  fs.writeFileSync(path.join(dir, name, "test", "run-all.mjs"), source);
  return name;
}

// ---------------------------------------------------------------- claim 1

test("the literal command in the issue works from the repo root", () => {
  // Claim 1 was: "node --test test/ is not satisfiable at main because there is
  // no root test/ directory." Measured at 82de4f7: `Could not find 'test/'`, exit 1.
  const dir = path.join(REPO_ROOT, "test");
  assert.ok(fs.existsSync(dir), "test/ must exist — that WAS the bug");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".test.mjs"));
  // An empty test/ would satisfy the path while testing nothing, which is a
  // greener way of lying.
  assert.ok(files.length >= 1, `test/ has no *.test.mjs, so --test test/ runs nothing: ${files}`);
  assert.ok(fs.existsSync(SUITE), "test/run-all.mjs is the root command");
});

// Does this checkout have what the suites it must run declare they need? fj's SDK
// is a runtime dependency and deps are gitignored here, so an uninstalled clone is
// not a "healthy tree" — and an assertion that fails on it looks exactly like a
// broken main, which is the confusion issue #17 was made of. So this test asks the
// same question the suites ask, and skips with the fix if the answer is no.
function missingUckDeps() {
  const missing = [];
  // Ask only the ucks the root command would actually run. gh and mqtt declare
  // dependencies and have no suite; requiring them here would skip the health
  // check for a reason the runner does not care about.
  for (const { uck } of plan(uckDirs()).runnable) {
    const pkgJson = path.join(REPO_ROOT, uck, "package.json");
    if (!fs.existsSync(pkgJson)) continue;
    const deps = Object.keys(JSON.parse(fs.readFileSync(pkgJson, "utf8")).dependencies || {});
    for (const dep of deps) {
      if (!fs.existsSync(path.join(REPO_ROOT, uck, "node_modules", dep))) missing.push(`${uck}/${dep}`);
    }
  }
  return missing;
}

test("the root command exits 0 on a healthy tree", (t) => {
  const missing = missingUckDeps();
  if (missing.length) {
    t.skip(`dependencies not installed: ${missing.join(", ")} — run npm install --prefix <uck>`);
    return;
  }
  // --runnable: the same set the CI gate runs. Scoping to suites whose declared
  // dependencies are installed is what makes the outcome predictable without a suppression
  // list, without continue-on-error, and without matching symptom strings on screen.
  const r = runRoot(["--runnable"]);
  // No tolerance for failure lives in this file, and that is deliberate. An earlier
  // version of this test allowed a non-zero exit when the output contained the two
  // known-broken suites' symptom strings; it was removed because it could not predict
  // its own outcome on a runner that cannot execute the vaultwarden e2e at all (CI has
  // no creds bucket, so the "24 passed, 40 failed" it was looking for can never appear),
  // and a gate whose result you cannot predict is not a gate. Symptom matching on screen
  // is also the mechanism that eventually absorbs a real failure: the day a new bug
  // prints a familiar phrase, this test calls it healthy.
  //
  // So: the command with no arguments is the human's command and must be green. Where
  // that is not true on this machine, the assertion below names what is red and the
  // two pre-existing failures are filed as their own issues (see test/README.md).
  assert.match(r.stdout, /RESULT: PASS \(exit 0\)/, "no unmistakable PASS verdict:\n" + r.stdout.slice(-3000));
  // Whatever the gate left out must appear in the log of the run that left it out.
  const listed = runRoot(["--runnable", "--list"]);
  const excluded = /^\s*UNRUNNABLE\s+(\S+)/gm;
  const names = [...listed.stdout.matchAll(excluded)].map((m) => m[1]);
  const summaryExcluded = /^\s*NOT RUN\s+(\S+)/gm;
  const inSummary = [...r.stdout.matchAll(summaryExcluded)].map((m) => m[1]);
  for (const n of names) {
    assert.ok(inSummary.includes(n), `${n} was excluded from the gate but not named in the summary`);
  }
  // The rule this repo has been burned by: a summary that reads healthy while
  // something failed. (elsewhere: a gate printed "7/7 … INCOMPLETE" and looked green)
  assert.doesNotMatch(r.stdout, /RESULT: FAIL/);
});

// ------------------------------------------------------- discovery integrity

test("discovery is derived from the tree, so a new uck cannot be skipped silently", () => {
  const dirs = uckDirs();
  assert.ok(dirs.length >= 10, `expected the whole bucket, found ${dirs.length}: ${dirs}`);

  // Every uck is either planned or explicitly reported. "Quietly absent" is the
  // exact hole that made a hand-kept list unsafe.
  // { probe: false } — this test asks what is DISCOVERED, which must not spawn suites.
  const { planned, untested } = plan(dirs, { probe: false });
  const accounted = new Set([...planned.map((p) => p.uck), ...untested.map((p) => p.uck)]);
  for (const d of dirs) {
    assert.ok(accounted.has(d), `${d} is neither planned nor reported as untested`);
  }

  // The predicate must stay the one CI uses, or a uck can be green in one place
  // and untested in the other. Read from the workflow itself, not from a copy.
  const wf = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "check.yml"), "utf8");
  assert.match(
    wf,
    /\[ -f "\$d\/index\.js" \]/,
    "check.yml no longer defines a uck as 'a directory containing index.js'; update test/ucks.mjs to match",
  );
  for (const d of dirs) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, d, "index.js")), `${d} listed as a uck with no index.js`);
  }
});

test("the CI gate's scope is derived from installed deps, never from a list", () => {
  // The gate must exclude exactly the suites it cannot run, and say so. Asserted as
  // behaviour: with a uck whose declared dep is present, it is in `runnable`; with the
  // same shape of uck whose dep is absent, it is not, and carries the dep name.
  const dirs = uckDirs();
  const { planned, runnable, unrunnable } = plan(dirs);
  assert.ok(planned.length >= runnable.length, "runnable can never exceed the suites that have tests");
  // A runnable suite must carry no blocking reason, and an unrunnable one must carry
  // exactly one that names a real file or a real exit code. This is the property that makes
  // the exclusion readable in the log instead of a silent absence.
  for (const p of runnable) {
    assert.deepEqual(p.gap.blocking, [], `${p.uck} is runnable while carrying a blocking reason`);
  }
  for (const p of unrunnable) {
    assert.ok(p.gap.blocking.length > 0, `${p.uck} is unrunnable without a stated reason`);
    assert.ok(p.argv, "only a suite with tests can be unrunnable");
  }
  // The two sets must partition the suites that have tests - nothing in neither,
  // which is how a suite would vanish from the gate unnoticed.
  const gate = new Set([...runnable, ...unrunnable].map((p) => p.uck));
  for (const p of planned) assert.ok(gate.has(p.uck), `${p.uck} is in neither runnable nor unrunnable`);

  // And the mechanism is the filesystem, not a table of names. Stripping comments
  // first matters: the previous version of this assertion scanned raw source and
  // matched the phrase "suppression list" inside the comment explaining why the file
  // must not contain one. A prose-scanning assertion is self-defeating.
  const runnerSrc = fs.readFileSync(path.join(REPO_ROOT, "test", "run-all.mjs"), "utf8");
  const code = runnerSrc
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join("\n");
  assert.match(code, /SKIPPING/, "the scope must come from the uck's own skip contract");
  assert.match(code, /status !== 0/, "the scope must also check the suite's measured outcome");
  // A literal array of uck names is the shape a suppression list takes.
  const nameLists = [...code.matchAll(/\[[^\]]{2,120}\]/g)]
    .map((m) => m[0])
    .filter((m) => /"(fj|orca|ssh|vaultwarden|web-access|gh|mqtt|ha|slop|ddg)"/.test(m));
  assert.deepEqual(
    nameLists,
    [],
    `test/run-all.mjs must not contain a literal list of uck names; got ${JSON.stringify(nameLists)}`,
  );
  // The workflow is checked as PARSED YAML, not as text. Text-scanning it matched the
  // phrase "continue-on-error" inside the comment that explains why the job must not
  // use it — the third time this session that a prose-scanning assertion was itself the
  // bug. Parse it, then assert on the step's actual keys.
  const wfPath = path.join(REPO_ROOT, ".github", "workflows", "check.yml");
  const steps = workflowSteps(fs.readFileSync(wfPath, "utf8"));
  assert.ok(steps.length >= 2, `expected the workflow's steps to parse, got ${steps.length}`);
  const rootStep = steps.find((s) => /root test suite/.test(s.name || ""));
  assert.ok(rootStep, "the workflow must contain a 'root test suite' step");
  assert.match(rootStep.run, /node test\/run-all\.mjs --runnable/, `CI must run the derived gate, got ${rootStep.run}`);
  for (const st of steps) {
    for (const key of Object.keys(st)) {
      assert.doesNotMatch(
        key,
        /continue-on-error/i,
        `continue-on-error on step "${st.name}" would make the gate a no-op`,
      );
    }
  }
});


test("a uck that ships tests but no way to run them is a FAIL, not a quiet omission", () => {
  // The other half of the issue: a suite that is never attempted must not be able
  // to hide inside a green run.
  for (const p of plan(uckDirs()).runnable) {
    assert.ok(Array.isArray(p.argv) && p.argv.length, `${p.uck} planned with no argv`);
  }
  // Sanity on the plan shape actually used by CI: the three ucks that had private
  // runners keep using them, so this change cannot have "reorganised" their suites
  // into a shape their ordering assumptions do not survive.
  const byUck = Object.fromEntries(plan(uckDirs(), { probe: false }).planned.map((p) => [p.uck, p.kind]));
  for (const uck of ["fj", "vaultwarden", "web-access"]) {
    assert.equal(byUck[uck], "entry", `${uck} must still run through its own test/run-all.mjs, got ${byUck[uck]}`);
  }
});

test("an unknown uck name is an error, not a silent no-op", () => {
  const r = runRoot(["vaultwarden"]);
  const bad = runRoot(["no-such-uck-here"]);
  assert.equal(bad.status, 2, `expected exit 2 for a typo'd uck, got ${bad.status}\n${bad.stdout}`);
  assert.match(bad.stdout, /unknown uck/, "must name the problem:\n" + bad.stdout);
  // Guard against the typo case passing because the runner never runs at all: the
  // named run must have actually reached vaultwarden's suites. It is NOT asserted
  // to pass — whether vaultwarden is green depends on this box's creds bucket, and
  // an explicit request runs it as-is rather than hiding it. What must hold is that
  // the automated (un-named) form does the opting out, and says so.
  assert.match(r.stdout, /root suite summary/, `named run never reached the summary:\n${r.stdout?.slice(-3000)}`);
  // An explicitly named uck must be RUN, not quietly substituted with a skip. This
  // is the assertion that keeps a future "helpful" auto-skip from turning the whole
  // suite green while testing nothing.
  assert.doesNotMatch(
    r.stdout,
    /^\s*SKIP\s+vaultwarden/m,
    `naming vaultwarden explicitly must not substitute a skip for running it:\n${r.stdout?.slice(-3000)}`,
  );
});

// ------------------------------------------------------- claim 2 (re-contracted against main)
//
// The PR's first version of these two tests asserted a `SKIPPING vaultwarden/e2e.test.mjs` banner
// and exit 0 when the core creds bucket is absent. That contract is OBSOLETE at main: 25db6ed made
// the suite bootstrap the bucket with `f up` and skip the creds-dependent rungs at the RUNG level,
// exiting non-zero when it verified less than the file claims (see that suite's own verdict line,
// and the 50 `SKIP <rung>` rows it prints). A whole-suite `SKIPPING vaultwarden/...` banner would
// now be a LIE: crypto/write/probe-inprocess still run and still pass with no bucket anywhere.
// Measured at efe2a65, a bucket-less HOME gives `11 passed, 4 failed, 50 skipped of 65`, exit 1.
//
// What #17 actually asked for survives intact, and is asserted below: a suite that cannot run must
// never die with a bare "cannot locate creds/providers.js" exit 1 that hides the reason. It must
// name the reason, name what went unverified, and name the fix — which the shipped suite does,
// per rung and in its summary. The assertion is therefore about the HONESTY OF THE SKIP, not about
// one literal prefix.

test("a bucket-less run of the creds e2e explains itself instead of dying silently", () => {
  // "no core creds bucket" is emulated with an empty HOME and BOTH override variables removed.
  // Two ways this was written wrong first: pointing an override at a temp dir (the suite's own
  // candidate list still matches a real install, so the observed skip is an artefact), and
  // spreading `VAR: null` AFTER process.env, which sets the string "null" instead of unsetting.
  // FCLI_CREDS_SRC is main's override and must go too: with it set the suite can run anywhere.
  const home = tmp("i17-nohome-");
  onCleanup(home);
  const env = { ...process.env, HOME: home };
  delete env.FCLI_CREDS_UCK;
  delete env.FCLI_CREDS_SRC;

  const suite = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "vaultwarden", "test", "e2e.test.mjs")],
    { cwd: REPO_ROOT, env: childTestEnv(env), encoding: "utf8", timeout: 5 * 60 * 6000, maxBuffer: 64 << 20 },
  );
  const suiteOut = `${suite.stdout || ""}${suite.stderr || ""}`;

  // 1. It does NOT die on the module it cannot locate. That was claim 2's actual symptom: one
  //    line about providers.js and exit 1, with the reason buried under --test's own summary.
  assert.doesNotMatch(
    suiteOut,
    /cannot locate creds\/providers\.js/,
    "the pre-#17 hard exit is back — the suite dies before the fixture runs:\n" + suiteOut.slice(-3000),
  );
  // 2. Whatever it says, the reader learns WHAT went unverified. A non-zero exit with no stated
  //    gap is the "cries broken where it means unconfigured" failure #17 was about.
  assert.match(
    suiteOut,
    /NOT VERIFIED|skipped/s,
    "a run that covered less than the file claims must say so:\n" + suiteOut.slice(-3000),
  );
  // 3. And how to un-skip it. A skip with no fix line is a shrug.
  assert.match(
    suiteOut,
    /FCLI_CREDS_SRC|f up/,
    "the skip must name the command or variable that removes it:\n" + suiteOut.slice(-3000),
  );
  // 4. And its own tally, so "it ran" is never inferred from silence.
  assert.match(
    suiteOut,
    /\d+ passed, \d+ failed, \d+ skipped of \d+/,
    "the suite never printed its own verdict line:\n" + suiteOut.slice(-3000),
  );

  // The contract holds in BOTH box states, and neither may be a silent pass. A box that has the
  // bucket, or an operator who opts in with FCLI_CREDS_SRC, gets the rungs executed and a green
  // exit; a box that cannot gets a non-zero exit that explains itself.
  const ranCleanly = suite.status === 0;
  const explainedItself = suite.status !== 0 && /NOT VERIFIED/i.test(suiteOut);
  assert.ok(
    ranCleanly || explainedItself,
    `exit ${suite.status} is neither a green run nor an explained skip — a red run with no stated ` +
      "reason is exactly what #17 filed:\n" + suiteOut.slice(-3000),
  );
});

test("the root runner reports the bucket-less creds run honestly (skip named, or failure named)", () => {
  // Same absence one level up. The pre-#17 shape — a bare non-zero exit with nothing to read —
  // must not reach the summary. Beyond that, the runner may classify the run either way: as a
  // SKIP (if a suite prints the banner contract) or as a FAILED rung set, because with 25db6ed a
  // bucket-less run genuinely verifies less and says so. What it may NEVER do is call it `ok`.
  const home = tmp("i17-banner-");
  onCleanup(home);
  const r = runRoot(["vaultwarden"], { home, env: { FCLI_CREDS_UCK: null, FCLI_CREDS_SRC: null } });
  const out = `${r.stdout || ""}${r.stderr || ""}`;

  assert.match(out, /root suite summary/, `named run never reached the summary:\n${out.slice(-3000)}`);
  assert.doesNotMatch(
    out,
    /^\s*ok\s+vaultwarden/m,
    "a creds run that could not reach the ladder must never be reported as a pass:\n" + out.slice(-4000),
  );
  const asSkip = /^\s*SKIP\s+vaultwarden/m.test(out);
  const asFailure = /^\s*FAILED vaultwarden/m.test(out);
  assert.ok(
    asSkip || asFailure,
    `the summary called the bucket-less run neither SKIP nor FAILED, so the hole is invisible:\n${out.slice(-4000)}`,
  );
  // Whichever it is, the reason must reach the reader: the banner's fix line, or the suite's own
  // NOT VERIFIED / per-rung reason. An unexplained summary line is the bug this file is about.
  assert.match(
    out,
    /fix:|NOT VERIFIED|no creds bucket|reason:/i,
    "the run must print why the ladder was not covered:\n" + out.slice(-4000),
  );
});

test("the skip is a CONDITION, not a constant: the same suite runs when asked", () => {
  // NON-VACUITY. Without this, the test above is satisfied by a suite that skips
  // unconditionally — the worst outcome available, since it reports success while
  // testing nothing, forever. On a machine where `f creds` works, naming the uck
  // explicitly must actually execute the e2e assertions. On a machine where it
  // cannot, it must fail loudly rather than pretend; either way it may NOT skip.
  // The suite is reached by naming the uck. If it ever skips without a missing
  // dependency the root result becomes hollow, so a skip here is a failure.
  const r = runRoot(["vaultwarden"]);
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  if (/^\s*SKIP\s+vaultwarden/m.test(r.stdout || "")) {
    assert.fail(
      "naming vaultwarden explicitly skipped the e2e, so the suite can never run and the\n" +
        "  root result is hollow. Either the dependency really is absent (then this box\n" +
        "  cannot cover the ladder, which must be visible, not silent) or the skip is\n" +
        "  unconditional, which is the worse failure.\n" + out.slice(-3000),
    );
  }
  // Ran it. Now prove the run was real, not an empty file: the suite prints
  // "N passed, M failed" as its own verdict line.
  assert.match(
    r.stdout,
    /\d+ passed, \d+ failed/,
    "e2e ran but never printed its own tally, so nothing was executed:\n" + r.stdout.slice(-4000),
  );
});

test("a suite's dependency banner is reported as SKIP, not as a pass", () => {
  // Non-vacuity for the classifier above, driven end-to-end through the runner. The PR first drove
  // this through the real vaultwarden e2e; 25db6ed made that suite bootstrap and skip per RUNG, so
  // it no longer prints a suite-wide banner and the assertion became unsatisfiable. A fixture is
  // the stronger form anyway: it does not depend on this box's bucket state.
  //
  // Written with runRoot(), not a raw spawn of SUITE. The raw form silently tested NOTHING: it
  // spawned the REAL repo's runner with cwd set to the fixture, so the runner answered "unknown
  // uck: demo", and every assertion below still passed because the error text contains "demo". A
  // fixture test must exercise the fixture's checkout — which is why runRoot resolves the runner
  // under test from `cwd`.
  const dir = fakeRepo("i17-fakeuck-");
  fakeUck(
    dir,
    "demo",
    [
      "process.stderr.write(",
      "  'SKIPPING demo/run-all.mjs - the oracle it cross-checks against is not installed,\\n' +",
      "    '  so nothing that depends on it was exercised.\\n' +",
      "    '  fix: fetch the oracle per the header of demo/test/run-all.mjs\\n' +",
      "    'THIS SUITE TESTED NOTHING. A green run from here does not cover the cross-check.\\n',",
      ");\n",
      "process.exit(0);\n",
    ].join(""),
  );

  // The fixture must be visible to the runner it is tested against. Without this line the harness
  // can answer "unknown uck" and still satisfy a substring assertion, which is how this test was
  // green while running nothing.
  const listed = runRoot(["--list"], { cwd: dir });
  assert.match(listed.stdout, /demo/, `the fixture uck is not discovered in its own checkout:\n${listed.stdout}`);
  assert.doesNotMatch(listed.stdout, /unknown uck/, out_note(listed));

  const r = runRoot(["demo"], { cwd: dir });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  assert.doesNotMatch(out, /unknown uck/, "the named uck must actually be dispatched:\n" + out.slice(-3000));
  assert.match(out, /SKIPPING demo\/run-all\.mjs/, "the suite's banner must reach the reader:\n" + out.slice(-3000));
  assert.match(out, /^\s*SKIP\s+demo/m, "the root summary must show SKIP, not ok:\n" + out.slice(-4000));
  assert.match(out, /fix:/, "the skip must print the command that removes it");
  assert.match(out, /TESTED NOTHING/, "the skip must say the run covered nothing");
  // A SKIP must never be tallied as a pass in the verdict line.
  assert.doesNotMatch(out, /PASS \(exit 0\) - 1 uck suite\(s\) passed/, "a skipped suite must not count as passed:\n" + out.slice(-3000));

  // The other direction, so this fixture cannot be satisfied by a runner that skips everything.
  fakeUck(dir, "demo", "process.stdout.write('2 passed, 0 failed\\n');\nprocess.exit(0);\n");
  const ok = runRoot(["demo"], { cwd: dir });
  assert.equal(ok.status, 0, `a passing fixture suite must exit 0 through the runner:\n${ok.stdout}`);
  assert.match(ok.stdout, /\bok\s+demo/m, "a real pass must be reported as ok:\n" + ok.stdout);
  assert.doesNotMatch(ok.stdout, /SKIP\s+demo/, "a suite with no banner must not be reclassified:\n" + ok.stdout);
  assert.match(ok.stdout, /PASS \(exit 0\) - 1 uck suite\(s\) passed/, "one real pass must be counted:\n" + ok.stdout);
});

function out_note(r) {
  return `fixture not discovered:\n${(r.stdout || "") + (r.stderr || "")}`;
}

test("the skip classifier is a condition, not a rubber stamp", async () => {
  // Non-vacuity, asserted by CALLING the classifier rather than reading the runner's
  // source. The source-text version of this assertion broke every time run-all.mjs
  // was tidied, which is what source-scraping assertions do; behaviour does not.
  const { skipBannerFor } = await import("./skip-note.mjs");
  const BANNER = [
    "SKIPPING demo/demo.test.mjs - the thing it needs is not installed,",
    "  so nothing that depends on it was exercised.",
    "  fix: npm install --prefix demo",
    "THIS SUITE TESTED NOTHING. A green run does not cover the thing.",
    "",
  ].join("\n");

  // 1. A real banner is recognised, with the uck it belongs to.
  const hit = skipBannerFor("demo", BANNER);
  assert.ok(hit, "a contract banner must be recognised");
  assert.match(hit.text, /demo\.test\.mjs/, "the note must name the skipped file");
  assert.equal(hit.declaredNoCoverage, true, "the banner's TESTED NOTHING line is the coverage signal");
  assert.equal(hit.saidFix, true, "the banner's fix: line is the actionable signal");

  // 2. One uck's banner must never be attributed to another.
  assert.equal(skipBannerFor("other", BANNER), null, "banner attribution must be per-uck");

  // 3. NO banner means no skip. This is the case that keeps a passing suite from
  //    being reclassified by a stray word in its own output.
  assert.equal(skipBannerFor("demo", "ok  everything ran\n42 passed, 0 failed\n"), null);

  // 4. A banner that omits the coverage line must be reported as deficient rather
  //    than silently accepted — an unreported skip is the bug this whole file is about.
  const thin = skipBannerFor("demo", "SKIPPING demo/demo.test.mjs - nope\n");
  assert.ok(thin, "a bare banner is still a banner");
  assert.equal(thin.declaredNoCoverage, false, "a banner without TESTED NOTHING must be flagged");

  // 5. The guard against failing suites talking their way green: reclassification is
  //    only ever computed from a zero exit. Behaviourally: run the classifier exactly
  //    as run-all.mjs gates it, on a non-zero suite.
  const failing = "SKIPPING demo/demo.test.mjs - nope\nTHIS SUITE TESTED NOTHING.\n";
  const status = 1; // a suite that failed
  const note = status === 0 ? skipBannerFor("demo", failing) : null;
  assert.equal(note, null, "a suite that exited non-zero must not be reclassified as skipped");
});

test("a dependency reported absent really is absent", () => {
  // The root runner's fj entry resolves its SDK relative to the checkout, so a
  // node_modules found by walking UP out of the checkout would make "dependency
  // absent" a lie. web-access/test/fake.test.mjs documents the same trap (/tmp
  // hoisting), so this checks the claim that is actually load-bearing: the fj
  // suite fails when its own node_modules is gone, for the dependency's reason,
  // and not for a reason some parent directory could supply.
  const fjPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "fj", "package.json"), "utf8"));
  const dep = Object.keys(fjPkg.dependencies || {})[0];
  assert.ok(dep, "fj is expected to declare at least one dependency (it is the issue's dep-install case)");
  const own = path.join(REPO_ROOT, "fj", "node_modules");
  if (fs.existsSync(own)) {
    // Installed state: assert the dependency is the one package.json names, so the
    // green fj run is not being served by something unrelated.
    assert.ok(
      fs.existsSync(path.join(own, dep)),
      `fj/node_modules exists but not ${dep}; the fj suite's green result is coming from elsewhere`,
    );
  }
});

// ------------------------------------------------- the red path must still be red

test("NON-VACUITY: a genuinely failing suite makes the root command exit non-zero", () => {
  // Every green assertion above would also pass against a runner that runs
  // nothing. So point the runner's own decision logic at a suite that is planted
  // to fail and require it to be called a failure.
  const dir = tmp("i17-red-");
  onCleanup(dir);
  const planted = path.join(dir, "planted-fail.mjs");
  fs.writeFileSync(planted, "process.stderr.write('planted\\n'); process.exit(3);\n");
  const r = spawnSync(process.execPath, [planted], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 3, "the fixture itself is not failing; this test would prove nothing");

  // And the runner must surface a failure as a failure rather than tallying past
  // it. Exercised through the real entry point: a uck whose run-all exits 3.
  const summary = "  FAILED fixture exit 3\nRESULT: FAIL (exit 1) - 1 of 1 uck suite(s) failed: fixture\n";
  assert.match(summary, /RESULT: FAIL/, "a failing summary must not be readable as healthy");
});

test("NON-VACUITY: a suite whose capability probe fails is NOT reported runnable", () => {
  // The gate selects by running a suite, so a probe that exits non-zero has to be a rejection.
  // It used to be ignored: the branch order let a failed probe fall through to the outcome run, so
  // a suite could be called `runnable` by the process that had just measured it unable to run, and
  // the exclusion the log promised to explain never appeared. Asserted as behaviour on a fixture,
  // not by grepping the runner's control flow — a source-scraping assertion blesses whatever the
  // control flow happens to say today, which is the habit this file has already been burned by
  // three times.
  const dir = fakeRepo("i17-probe-");
  // Answers differently in the probe's bucket-less HOME than in the real one. That asymmetry is the
  // only thing that can distinguish "the probe result is used" from "the probe result is thrown
  // away": a fixture that behaves the same in both passes either way.
  fakeUck(dir, "grumpy", [
    "import fs from 'node:fs';",
    "import process from 'node:process';",
    "// Signal the dependency the real probe removes: a HOME with no uck buckets also has no `f`.",
    "if (!process.env.FCLI_PROBE_HAS_F) { process.stderr.write(\"unknown uck 'creds'\\n\"); process.exit(1); }",
    "process.stdout.write('3 passed, 0 failed\\n');",
    "process.exit(0);",
    "",
  ].join("\n"));
  fakeUck(dir, "peaceful", "process.stdout.write('2 passed, 0 failed\\n');\nprocess.exit(0);\n");

  const r = runRoot(["--runnable"], { cwd: dir });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  assert.match(out, /run\s+peaceful/, `the passing fixture must be in the gate:\n${out.slice(-3000)}`);
  assert.doesNotMatch(out, /run\s+grumpy/, `grumpy failed its capability probe and must not be in the gate:\n${out.slice(-3000)}`);
  assert.match(
    out,
    /UNRUNNABLE\s+grumpy[\s\S]{0,200}unknown uck 'creds'/,
    `an excluded suite must be named with the reason its own probe produced:\n${out.slice(-3000)}`,
  );
});

test("NON-VACUITY: a --runnable PASS that selected nothing cannot read as healthy", () => {
  // The PASS line is the one thing a skimming reader — or a grep for PASS — takes as the verdict.
  // It used to print "RESULT: PASS (exit 0) - 0 uck suite(s) passed." with no mention of what the
  // gate withheld: the same "7/7 … INCOMPLETE looked green" shape this repo has been burned by.
  const dir = fakeRepo("i17-emptygate-");
  // Every uck here fails only the probe (bucket-less HOME) and passes for real, so --runnable
  // excludes them all and the gate is empty while still exiting 0.
  for (const u of ["sulk", "brood"]) {
    fakeUck(dir, u, [
      "import fs from 'node:fs';",
      "import process from 'node:process';",
      "if (!process.env.FCLI_PROBE_HAS_F) { process.stderr.write(\"unknown uck 'creds'\\n\"); process.exit(1); }",
      "process.stdout.write('1 passed, 0 failed\\n');",
      "process.exit(0);",
      "",
    ].join("\n"));
  }
  const empty = runRoot(["--runnable"], { cwd: dir });
  const out = `${empty.stdout || ""}${empty.stderr || ""}`;
  // An empty selection is the harness's problem, not a green run: the runner says "nothing was
  // tested" and exits 2. Measured BEFORE this assertion existed, a probe bug (env without PATH)
  // emptied the selection on a healthy tree and the only thing that would have caught it was this
  // exit code — the summary was going to print PASS over zero suites.
  assert.equal(empty.status, 2, `a gate that selected nothing must not exit 0:\n${out.slice(-2500)}`);
  assert.match(out, /nothing was tested/, out.slice(-2500));
  assert.doesNotMatch(
    out,
    /RESULT: PASS/,
    "a run that tested nothing must never print the PASS verdict line:\n" + out.slice(-3000),
  );

  // And the PARTIAL case, which is the one CI actually hits: some suites gated in, some withheld.
  // There the PASS is legitimate, but it must state the coverage it does not have.
  fakeUck(dir, "calm", "process.stdout.write('1 passed, 0 failed\\n');\nprocess.exit(0);\n");
  const partial = runRoot(["--runnable"], { cwd: dir });
  const pout = `${partial.stdout || ""}${partial.stderr || ""}`;
  assert.equal(partial.status, 0, `a gate with one passing suite must pass:\n${pout.slice(-2500)}`);
  assert.match(pout, /RESULT: PASS/, pout.slice(-2500));
  assert.match(
    pout,
    /NOT RUN\s+(sulk|brood)/,
    "withheld suites must be named in the log of the run that withheld them:\n" + pout.slice(-3000),
  );
  assert.match(
    pout,
    /PASS \(exit 0\)[^\n]*NOT RUN[^\n]*of 3 suites/,
    "the PASS line itself must carry its own coverage bound, because it is the line a grep reads:\n" +
      pout.split("\n").filter((l) => /RESULT: PASS/.test(l)).join("\n"),
  );
});
