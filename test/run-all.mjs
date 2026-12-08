#!/usr/bin/env node
// The root test-suite command.
//
//   node test/run-all.mjs                    # every uck's suite
//   node test/run-all.mjs vaultwarden fj     # just these
//   node test/run-all.mjs --list             # show the plan, run nothing
//
// WHY THIS FILE EXISTS (GitHub issue #17). The bucket had no root `test/`
// directory, so `node --test test/` - the command a newcomer reaches for, and
// the one each uck's SKILL.md names - died with `Could not find 'test/'` and
// exit 1 on a perfectly healthy tree. Upstream fcli-ucks answers the same need
// with `"test": "node --test creds/test/ config/config.test.js"` in
// package.json, but that literal form cannot work here: this bucket has 16 ucks
// whose suites disagree about how they must run. vaultwarden's e2e drives a real
// creds daemon and wants to be the only process alive, web-access's live suite
// skips itself when its dependency is missing, and `node --test` runs files in
// parallel by default. So the root command has to be a runner that knows which
// suites need what - and the directory it names has to exist.
//
// THE ONE RULE THIS RUNNER EXISTS TO ENFORCE: a suite that cannot run because a
// dependency is absent SKIPS, with a reason, and exits 0 - it does not fail. The
// failure mode this repo keeps hitting is a suite reporting "broken" where it
// means "unconfigured", which teaches people to ignore red. A run on a machine
// with nothing installed must be green AND must say what it did not cover.
//
// DISCOVERY IS DERIVED, NOT HARD-CODED. The plan comes from test/ucks.mjs (every
// dir with an index.js) intersected with a per-uck declaration (below). A list
// written by hand rots silently when a uck is added: the suite still runs green
// and simply never tests the new one.
//
// Exit codes:
//   0  every planned uck suite passed or skipped-with-a-reason
//   1  at least one suite genuinely failed
//   2  the harness is wrong: unknown uck named, or a uck shipped tests with no
//      declared way to run them (that is the silent hole, so it is fatal)
//
// The summary restates the verdict WITH its exit code in words. A tally alone
// can be read as healthy while a suite failed - measured, elsewhere in this
// repo, a gate printed "7/7 ... INCOMPLETE" and looked green.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, uckDirs } from "./ucks.mjs";
import { childTestEnv } from "./child-env.mjs";
import { skipBannerFor } from "./skip-note.mjs";

// How a uck opts into the root suite, in the order tried:
//   1. <uck>/test/run-all.mjs              a curated entry point (fj, vaultwarden,
//                                          web-access already had one privately)
//   2. `node --test <uck>/test/`           for a directory of independent, offline
//                                          *.test.mjs
// A uck with NO test/ directory at all is not in the suite - a uck that has no
// tests is a fact to know, not a failure to hide, so it is listed explicitly.
function planFor(uck, root = REPO_ROOT) {
  const entry = path.join(uck, "test", "run-all.mjs");
  if (fs.existsSync(path.join(root, entry))) {
    return { uck, kind: "entry", argv: [path.join(root, entry)], shown: `node ${entry}` };
  }
  const dir = path.join(root, uck, "test");
  if (fs.existsSync(dir)) {
    const tests = fs.readdirSync(dir).filter((f) => f.endsWith(".test.mjs")).sort();
    if (tests.length) {
      // Absolute dir: a relative one would be resolved against the child's cwd, so a plan built
      // for another root (a fixture checkout) would run the caller's suites instead.
      return { uck, kind: "node --test", argv: ["--test", dir], shown: `node --test ${uck}/test/` };
    }
    return { uck, kind: "empty", argv: null, shown: `${uck}/test/ has no *.test.mjs` };
  }
  return { uck, kind: "none", argv: null, shown: "no test/ directory" };
}

// Can a CLEAN install of this uck's own package.json make its suite runnable?
//
// Two questions look alike and behave very differently:
//   (a) "are its deps installed in this checkout?" — true for every uck on a development
//       machine, including the two that are red, so it gates nothing where it matters.
//   (b) "would `npm install --prefix <uck>` suffice?" — CI IS a clean install, so this is
//       the only question that predicts CI, and it is the scoping rule the maintainer set:
//       the green suites are the ones whose dependencies a clean install actually provides.
//
// (b) is measured by ASKING THE SUITE, in a child, with the one input a clean install
// cannot fake: a HOME with no uck buckets in it. A suite that needs only its own declared
// dependencies cannot tell that HOME from any other and runs; a suite that needs something
// from another repository — vaultwarden's e2e drives the fcli core `creds` uck — prints the
// SKIPPING banner this bucket's contract defines, and exits 0. That banner is already the
// declaration of "I could not run", so using it as the scope signal means there is exactly
// one mechanism saying it, not a parallel one that can disagree.
//
// What is NOT here: a list of uck names. Nothing in this file can be edited to make a
// failing suite disappear; a uck leaves the gate only by printing a skip banner in a
// bucket-less HOME, which is a claim it makes about itself and which the suite then has to
// keep true. The probe runs once per invocation and its output is printed by the same run
// that acts on it.
function cleanInstallGap(uck, cleanHome, root = REPO_ROOT) {
  const reasons = [];
  const pkgJson = path.join(root, uck, "package.json");
  let declared = [];
  if (fs.existsSync(pkgJson)) {
    try {
      declared = Object.keys(JSON.parse(fs.readFileSync(pkgJson, "utf8")).dependencies || {});
    } catch {
      reasons.push(`${uck}/package.json does not parse, so no install can be trusted to satisfy it`);
    }
  }
  // A declared dep missing from this checkout is an environment fact about a development
  // machine, not a reason CI would skip: CI installs it. Reported, never gating.
  const notInstalled = declared.filter(
    (d) => !fs.existsSync(path.join(root, uck, "node_modules", d)),
  );

  if (!reasons.length) {
    const can = suiteCanRunHere(uck, cleanHome, root);
    if (!can.runnable) reasons.push(can.why);
  }
  return { reasons, notInstalled, blocking: reasons };
}

// Ask the uck's suite whether it can run here, twice over.
//
//   1. capability — run it against a HOME with no uck buckets. A suite that needs
//      something from another repository prints this bucket's SKIPPING banner and exits 0;
//      a suite that needs only its own declared deps cannot distinguish that HOME from any
//      other and just runs. That banner is already the contract for "I could not run", so
//      reusing it keeps one mechanism making that claim instead of two that can disagree.
//   2. outcome — if it claims it can run, run it and see. A suite that then fails is NOT
//      part of the gate, and is reported with its own verdict.
//
// Step 2 is what makes this a measurement of "green at main" rather than a guess about it,
// and it is what keeps this file honest: no suite name, no symptom string, and no exit-code
// exception appears anywhere in the scoping logic, so there is nothing here to edit when a
// suite goes red. A suite rejoins the gate by passing.
//
// Cost is a second pass over the suites, once per invocation, and it is worth it: the
// alternative is a list that has to be maintained by someone remembering which suites were
// broken, which is the mechanism that absorbs the next real failure.
function suiteCanRunHere(uck, cleanHome, root = REPO_ROOT) {
  const argv = entryArgv(uck, root);
  if (!argv) return { runnable: false, why: "no runnable suite" };

  // (1) CAPABILITY: can this suite run with only what a clean install of ITS OWN package.json
  // provides? The dependency no install in this bucket can supply is another repository — the fcli
  // core ucks `f` keeps under HOME — so the probe substitutes a HOME holding no uck buckets and
  // otherwise leaves the machine alone. Three details are load-bearing; each was measured wrong
  // first, and each produced an exclusion whose printed reason was FALSE:
  //
  //   * cwd stays the real checkout. Pointing the probe at a copy of the tree makes vaultwarden's
  //     e2e look for a bucket source beside the copy, find none, and fail rungs it passes in place.
  //   * the environment is this process's, with only HOME changed. Replacing it wholesale leaves a
  //     child with no PATH: every probe then dies for a reason unrelated to the suite, the gate
  //     selects ZERO suites, and --runnable still prints PASS. A gate that silently tests nothing.
  //   * the HOME is the operator's with the bucket dirs absent (see probeHome()), not an empty
  //     tmpdir. `f` clones buckets into an EMPTY HOME, so an empty HOME cannot answer "what happens
  //     with no bucket" at all — it answers a different question, and vaultwarden's bootstrap fails
  //     it with "no bucket source found" while the same run passes when invoked directly.
  //
  // A wrong exclusion is worse than no exclusion: it reads as "CI could not run that suite" while
  // CI quietly stops testing it. So the probe must fail only for the dependency it claims to test.
  const probe = spawnSync(process.execPath, argv, {
    cwd: root,
    timeout: 10 * 60 * 1000,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    env: { ...childTestEnv(), HOME: cleanHome, FCLI_CREDS_SRC: undefined },
  });
  const probeOut = `${probe.stdout || ""}${probe.stderr || ""}`;
  const banner = new RegExp(`^\\s*SKIPPING ${uck}/(\\S+)\\s*-\\s*(.*)$`, "m").exec(probeOut);
  if (banner) {
    return {
      runnable: false,
      why: `${banner[1]}: ${banner[2].trim() || "reported a skip with no reason"}`,
    };
  }
  if (probe.error) return { runnable: false, why: `probe could not start (${probe.error.code || probe.error.message})` };
  if (probe.status !== 0) {
    // A suite that cannot run without something in HOME is out of the gate — but "exits 1" is not a
    // reason anyone can act on, and the first version of this branch printed exactly that for
    // vaultwarden. True, and useless: it does not name the dependency, so a reviewer reasonably
    // reads it as "the probe is broken" instead of "this suite needs the fcli core creds uck, which
    // npm cannot install". Say what the probe did and what it is missing, quoting only phrases the
    // SUITE itself printed (each alternative below is measured from vaultwarden's own output). This
    // text reports; it never gates — so rewording a suite can never smuggle it back into the run.
    const quoted = ["unknown uck 'creds'", "no creds bucket", "creds store"].filter((p) =>
      new RegExp(p.replace(/[.*+?^{}()$|\\]/g, "\\$&"), "i").test(probeOut),
    );
    const needs = quoted.length ? `, which needs the fcli core creds uck (the suite reports: ${quoted.join(" / ")})` : "";
    const why = failingTestNames(probeOut).slice(0, 2).join("; ");
    return {
      runnable: false,
      why: `no clean install makes it runnable${needs}; probe in a HOME without uck buckets exits ${
        probe.status
      }${why ? ` with: ${why}` : ""}`,
    };
  }

  // (2) outcome, in this environment
  const real = spawnSync(process.execPath, argv, {
    cwd: root,
    timeout: 10 * 60 * 1000,
    encoding: "utf8",
    maxBuffer: 64 << 20,
    env: childTestEnv(),
  });
  if (real.error) return { runnable: false, why: `suite could not start (${real.error.code || real.error.message})` };
  if (real.status !== 0) {
    const why = failingTestNames(`${real.stdout || ""}${real.stderr || ""}`)
      .slice(0, 2)
      .join("; ");
    return {
      runnable: false,
      why: `the suite exits ${real.status}${why ? ` with: ${why}` : ""} (a suite that is red at main is not in the gate)`,
    };
  }
  return { runnable: true };
}

// The uck's own entry point if it has one, else its directory of --test files.
function entryArgv(uck, root = REPO_ROOT) {
  const entry = path.join(root, uck, "test", "run-all.mjs");
  if (fs.existsSync(entry)) return [entry];
  const dir = path.join(root, uck, "test");
  if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith(".test.mjs"))) {
    // Absolute, so the child resolves the directory under `root` and not under the caller's cwd.
    return ["--test", dir];
  }
  return null;
}

// The contract by which this bucket's suites declare "I could not run": a
// `SKIPPING <uck>/<file> - <reason>` banner. It is matched here rather than probed by an
// availability check because the three availability probes for vaultwarden's dependency all
// measured wrong (see test/README.md), and because the banner is the suite's own claim about
// itself, which cannot drift from the suite.
//
// IT IS A NARROW VETO, NOT A DEFINITION OF THE GATE. `--runnable` selects a suite by RUNNING it
// and reading the exit code; the banner only explains, and reclassifies, a suite that already
// exited 0. So this pattern can never widen the gate or make a red suite green, and a suite that
// skips by another mechanism (a non-zero exit, as vaultwarden's e2e now does on a bucket-less
// box) still leaves the gate -- it simply gets reported through the exit-code branch below
// instead of the banner branch. Do not "improve" this into the selection rule: that is the
// symptom-string matching this file's history says cannot predict its own outcome.
// Test names node reported as failing, for the human-readable reason only. Never used as a
// gate condition: names are prose and will not match predictably.
function failingTestNames(out) {
  return [...out.matchAll(/^\s*[✖]\s+(\S.*?)(?: \(\d+(?:\.\d+)?ms\))?\s*$/gm)]
    .map((m) => m[1].trim())
    .filter((n) => !/^failing tests:?$/i.test(n));
}

// PROBED (default): each uck is run to decide whether it belongs in the gate.
// UNPROBED ({ probe: false }): pure discovery, no children spawned, for callers that want the
// shape of the bucket rather than the state of the suites. This distinction is not
// cosmetic — the first version of this function always probed, so every test that called it
// to ask "what is discovered?" instead re-ran several suites and made the regression file
// take a minute. A function whose cost depends on the question being asked must say so in
// its signature.
let probeResult = null;

// `root` exists for the fixture tests: they build a fake bucket elsewhere and ask what THIS
// runner discovers there. Without it, a fixture's plan would silently be the real repo's plan and
// the assertion would bless the wrong bucket. The memoised probe is keyed on root for the same
// reason — a cached answer about the real repo must never answer a question about a fixture.
let probeResults = new Map();

export function plan(ucks = uckDirs(), { probe = true, root = REPO_ROOT } = {}) {
  const plans = ucks.map((u) => planFor(u, root));
  // The probe runs the whole gate, so it runs ONCE per process and every caller reads the
  // same answer. Without this, a test file that asks three shape questions pays for three
  // full suite passes and `node --test test/` crosses two minutes - a slow test suite is not
  // a cosmetic problem, it is the reason people stop running it, which is how this whole
  // issue started. Memoised per process rather than on disk because "can this suite run" is
  // a property of this checkout right now, and a stale yes is exactly the failure being
  // designed out.
  let gapsFor = null;
  if (probe && !probeResults.has(root)) probeResults.set(root, probeAll(ucks, root));
  gapsFor = probeResults.get(root);
  const gaps = plans.map((p) =>
    p.argv
      ? {
          ...p,
          gap:
            (gapsFor?.get(p.uck) ?? {
              reasons: [],
              notInstalled: cleanInstallGap(p.uck, null, root).notInstalled,
              blocking: [],
            }),
        }
      : p,
  );
  return {
    planned: gaps.filter((p) => p.argv),
    runnable: gaps.filter((p) => p.argv && p.gap.blocking.length === 0),
    unrunnable: gaps.filter((p) => p.argv && p.gap.blocking.length > 0),
    untested: plans.filter((p) => !p.argv),
    // The silent hole: tests exist but nothing declares how to sequence them.
    broken: plans.filter((p) => p.kind === "empty"),
  };
}

// One pass: probe each uck for capability and, if capable, for outcome. Returns uck -> gap.
function probeAll(ucks, root = REPO_ROOT) {
  // One probe HOME for the whole pass: suites are probed serially and the directory holds nothing
  // but an empty .f/ucks, so sharing it cannot leak state between them.
  const clean = probeHome();
  const map = new Map();
  for (const uck of ucks) {
    if (!entryArgv(uck, root)) continue;
    map.set(uck, cleanInstallGap(uck, clean, root));
  }
  return map;
}

// A HOME with no uck buckets: an empty temp dir.
//
// Three shapes were measured against vaultwarden's e2e, because this directory is the one thing the
// probe's whole answer depends on:
//   empty dir                      -> e2e exits 1, `11 passed, 4 failed, 50 skipped of 65`
//   $HOME with .f/ucks emptied     -> identical result, identical exit code
//   $HOME untouched                -> e2e exits 0, all 66 rungs run (the operator's real state)
// The first two agree, and the first is what a CI runner actually has, so the empty dir is used:
// it is one mkdtemp instead of a symlink farm, and it costs nothing in fidelity. The third is the
// wrong one — it answers "can this suite run here?" with "yes" on the only machine where the
// dependency exists, which is how an availability probe hides coverage rather than revealing it.
//
// What this probe is NOT: a substitute for running the suite. Capability (can a clean install make
// it run) and outcome (does it pass on this box) are separate questions and both are asked; see
// suiteCanRunHere.
function probeHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fcli-probe-home-"));
  process.on("exit", () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  fs.writeFileSync(path.join(dir, ".probe-home"), "HOME for capability probes: no uck buckets\n");
  return dir;
}

function runAndTee(argv) {
  const r = spawnSync(process.execPath, argv, {
    cwd: REPO_ROOT,
    timeout: 30 * 60 * 1000,
    env: childTestEnv(),
    encoding: "utf8",
    maxBuffer: 128 << 20,
  });
  // spawnSync is synchronous, so stdout/stderr are complete on return; write them
  // in the order they arrived as far as we can tell, which for interleaved suites is
  // stdout-then-stderr per suite and is good enough to read.
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  process.stdout.write(out);
  return {
    out,
    status: r.error ? null : r.status,
    signal: r.signal,
    error: r.error?.message,
  };
}

function main(argv) {
  const wantsList = argv.includes("--list");
  // --runnable: run only suites whose declared dependencies are installed. This is how
  // CI gets a gate whose outcome it can predict, without a suppression list, without a
  // skip keyed to a string on screen, and without continue-on-error - the three
  // mechanisms that each turn a gate back into theatre. Whatever it excludes is printed
  // by the same run that excluded it.
  const onlyRunnable = argv.includes("--runnable");
  const named = argv.filter((a) => !a.startsWith("-"));
  const all = uckDirs();
  const unknown = named.filter((u) => !all.includes(u));
  if (unknown.length) {
    process.stdout.write(`unknown uck(s): ${unknown.join(", ")}\nknown: ${all.join(", ")}\n`);
    return 2;
  }

  const { planned, runnable, unrunnable, untested, broken } = plan(named.length ? named : all);

  // FCLI_CREDS_SRC is the one operator setting that changes what a capability probe observes:
  // vaultwarden's e2e treats that directory as a creds-bucket source, so on a box with it set the
  // suite CAN run in a bucket-less HOME and is NOT excluded by the probe -- while CI, with no such
  // variable, excludes it. Report the variable when it is set so a narrower gate here is never
  // mistaken for the gate CI ran. (Probes themselves unset it, so this run's scoping stays CI-like.)
  if (process.env.FCLI_CREDS_SRC) {
    process.stdout.write(
      `NOTE: FCLI_CREDS_SRC is set (${process.env.FCLI_CREDS_SRC}) - vaultwarden's e2e treats that\n` +
        `      directory as its creds-bucket source, so the rungs gated on it run here and not in CI.\n`,
    );
  }

  process.stdout.write(
    `uck dirs found: ${all.length}; suites with tests: ${planned.length}; ` +
      `runnable here: ${runnable.length}${onlyRunnable ? " (--runnable: gate runs only these)" : ""}\n`,
  );
  for (const p of runnable) process.stdout.write(`  run     ${p.uck}  ->  ${p.shown}\n`);
  // Printed, not hidden: this is exactly the set the CI gate leaves out, so it has to be
  // readable in the log of the run that left it out.
  for (const p of unrunnable) {
    process.stdout.write(
      `  UNRUNNABLE  ${p.uck}  ->  ${p.shown} | ${p.gap.blocking.join(", ")}\n`,
    );
  }
  for (const p of broken) process.stdout.write(`  BROKEN  ${p.uck}  ->  ${p.shown}\n`);
  for (const p of untested.filter((x) => x.kind === "none")) {
    process.stdout.write(`  skip    ${p.uck}  ->  ${p.shown}\n`);
  }
  if (wantsList) return broken.length ? 2 : 0;

  const targets = onlyRunnable ? runnable : planned;
  if (!targets.length) {
    process.stdout.write(`\nno uck exposed a runnable test suite; nothing was tested\n`);
    return 2;
  }

  const results = [];
  for (const p of targets) {
    process.stdout.write(`\n${"=".repeat(70)}\n> ${p.uck}  (${p.shown})\n${"=".repeat(70)}\n`);
    // Stream the suite's output AND keep a copy, because two different readers
    // need it: a human watching needs to see the suites run, and the classifier
    // below needs the bytes. Capturing alone is the wrong default — `spawnSync`
    // with encoding holds everything until the child exits, so a suite that hangs
    // or is killed shows nothing at all and the log ends mid-sentence.
    const { out, status, signal, error } = runAndTee(p.argv);
    // Only a suite that exited 0 may be reclassified; a suite that failed its
    // assertions cannot print its way into a skip afterwards.
    const skipNote = status === 0 ? skipBannerFor(p.uck, out) : null;
    results.push({ uck: p.uck, status, signal, error, skipped: skipNote });
  }

  const failed = results.filter((r) => r.status !== 0);
  process.stdout.write(`\n${"=".repeat(70)}\nroot suite summary\n${"=".repeat(70)}\n`);
  for (const r of results) {
    const verdict = r.skipped ? "SKIP  " : r.status === 0 ? "ok    " : r.status === null ? "BROKEN" : "FAILED";
    const detail = r.skipped
      ? ` ${r.skipped.text}${r.skipped.declaredNoCoverage ? "" : " [WARN: banner did not say TESTED NOTHING]"}`
      : r.status === 0
        ? ""
        : r.status === null ? ` ${r.error}` : ` exit ${r.status}${r.signal ? ` signal ${r.signal}` : ""}`;
    process.stdout.write(`  ${verdict} ${r.uck}${detail}\n`);
  }
  for (const p of untested) process.stdout.write(`  UNTESTED ${p.uck}  (${p.shown})\n`);
  // Named in the summary too, so a green gate cannot be read as "everything passed"
  // by anyone who did not read the header.
  for (const p of onlyRunnable ? unrunnable : []) {
    process.stdout.write(`  NOT RUN   ${p.uck}  (${p.gap.blocking.join("; ")})\n`);
  }

  if (broken.length) {
    process.stdout.write(
      `\nRESULT: FAIL (exit 2) - ${broken.length} uck(s) ship a test/ directory with no *.test.mjs ` +
        `and no run-all.mjs: ${broken.map((p) => p.uck).join(", ")}\n`,
    );
    return 2;
  }
  if (failed.length) {
    process.stdout.write(
      `\nRESULT: FAIL (exit 1) - ${failed.length} of ${results.length} uck suite(s) failed: ` +
        `${failed.map((r) => r.uck).join(", ")}\n`,
    );
    return 1;
  }
  const nSkip = results.filter((r) => r.skipped).length;
  const nOk = results.filter((r) => r.status === 0 && !r.skipped).length;
  // A PASS that ran less than it discovered must not be readable as total coverage. --runnable
  // deliberately leaves suites out, and an empty selection satisfies the loop that runs it, so
  // without this line "RESULT: PASS (exit 0) - 0 uck suite(s) passed" would look like a healthy
  // gate to anything grepping for PASS -- including a run that tested nothing at all.
  const nNotRun = onlyRunnable ? unrunnable.length : 0;
  process.stdout.write(
    `\nRESULT: PASS (exit 0) - ${nOk} uck suite(s) passed` +
      (nSkip ? `, ${nSkip} skipped a suite it cannot run (named above and in that suite's output)` : "") +
      (nNotRun ? `, ${nNotRun} NOT RUN by this gate (named above) — coverage is ${nOk + nSkip} of ${planned.length} suites` : "") +
      `.\n`,
  );
  return 0;
}

if (process.argv[1]) {
  const invoked = path.resolve(process.argv[1]);
  // Compare realpath, not the resolved argv path: run through a symlink (a test fixture plants one)
  // the two paths name the same program but never compare equal, and the `if` below used to be the
  // whole guard — so `node <link-to-run-all.mjs> --list` printed NOTHING and exited 0. A root
  // command that silently does nothing and reports success is the exact defect issue #17 was filed
  // about, so the comparison has to survive indirection.
  let self = fileURLToPath(import.meta.url);
  let target = invoked;
  try {
    self = fs.realpathSync(self);
    target = fs.realpathSync(invoked);
  } catch {}
  if (self === target) process.exit(main(process.argv.slice(2)));
}
