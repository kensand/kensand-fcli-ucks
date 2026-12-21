#!/usr/bin/env node
// f merge-cov — at the merge instant: is the content I approved the content that
// landed, and what else came with it?
//
// This module is a thin, honest wrapper around check.py. Two deliberate choices:
//
// 1. THE LOGIC IS NOT IN JAVASCRIPT. Parent arity, patch parsing and the
//    content-line comparison are the whole product, and the shapes that broke my
//    merge gate (`grep -c '^parent '` printing 0 with exit 1 on a root commit,
//    `awk '/^parent/{p=$2} END{print p}'` returning old main on a squash, raw patch
//    bytes false-matching across two bases) are all shell string surgery. Rewriting
//    them in a second language would keep the same class of bug in a second place.
//    `git` plus the python3 standard library is the only runtime this uck uses, and
//    merge-cov/test/dep-free-contract.test.mjs asserts that no third-party module is
//    imported and that node adds no dependency of its own.
//
// 2. THE VERDICT AND THE EXIT CODE ARE check.py's, forwarded verbatim. This wrapper
//    does not re-derive anything, does not add defaults, and never converts a
//    REFUSE into a verdict. A wrapper that "helpfully" turned a refusal into
//    NOT-COVERED would be the thing this uck exists to remove.
//
// f's dispatcher (`uck.run(rest, uck.argv?.(rest) ?? {_:rest}, ctx)`) hands `run` the
// raw argv array, so every token — including `--self-test` — reaches check.py. One
// trap that is NOT mine but is inherited by every uck here: f intercepts a bare
// `--help`/`-h` and prints its own text unless the uck declares `help`. So `help` is
// declared and `--help` is also handled inside check.py, which is what a caller
// driving check.py directly gets.

import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.join(here, "check.py");

const USAGE =
  "f merge-cov — did the content I approve land, and what else came with it?\n" +
  "  f merge-cov <repo> <approved-head> <merge-commit> [--base <sha>] [--json]\n" +
  "  f merge-cov <repo> --pr <n>     resolve head+merge shas from the git host, then grade\n" +
  "  f merge-cov --self-test [--keep-fixtures]\n" +
  "  exit: 0 COVERED/COVERED-WITH-RIDE-IN · 1 NOT-COVERED · 2 REFUSE/usage (a named reason always" +
  " accompanies REFUSE)\n" +
  "        3 self-test red · 4 SETUP-FAILED (a fixture step failed: no case rows were printed)\n" +
  "  verdicts: COVERED | COVERED-WITH-RIDE-IN | NOT-COVERED | NEEDS-HUMAN | REFUSE\n" +
  "  coverage is PR-scoped: base -> approved-head defines the paths, and each path walks the ladder\n" +
  "    1 blob identical -> PRESENT          2 every added line present -> PRESENT-WITH-OVERLAP\n" +
  "    3 restored deletion -> NOT-COVERED   4 any other difference -> NOT-COVERED (blob ids printed)\n" +
  "    5 containment undecidable -> NEEDS-HUMAN (a refusal to claim, never a silent pass)\n" +
  "  the base is DERIVED from the merge graph and its route is printed; a recorded PR base is compared\n" +
  "  and reported, never trusted (one PR row recorded base.sha == merge_commit_sha)\n";

// python3, resolved once, never silently defaulted to `python`. On the Debian/Ubuntu
// boxes in scope `python` does not exist at all, and a wrapper that fell back to it
// would report "python not found" as a verdict about the merge.
function pythonVersion(spawn) {
  const r = spawn("python3", ["-c", "import sys;print(sys.version_info[0]*100+sys.version_info[1])"], {
    encoding: "utf8",
  });
  if (r.error || r.status !== 0) return null;
  return Number((r.stdout || "").trim());
}

export function register(_ctx) {
  return {
    name: "merge-cov",
    desc: "did the content approved in a PR land in the merge, path by path, and what else came with it",
    skills: [{ name: "f-merge-cov", path: path.join(here, "SKILL.md") }],
    help: USAGE,
    run: (argv, _args) => {
      const args = Array.isArray(argv) ? argv : (argv && argv._) || [];
      const spawn = spawnSync;

      const pyver = pythonVersion(spawn);
      if (pyver === null) {
        process.stderr.write(
          "f merge-cov: REFUSE  python-runtime-missing\n" +
            "  `python3` is not runnable, so no verdict about the merge is possible and none is being\n" +
            "  printed. 'could not look' is never 'is not': this is a refusal, not a clean result.\n" +
            "  fix: install python3 (the uck needs git and the python3 standard library, nothing else)\n",
        );
        return 2;
      }
      // 3.8 is the floor for the f-strings and the dict ordering this file relies on;
      // 3.7 and older also lack `subprocess.run(capture_output=...)`.
      if (pyver < 308) {
        process.stderr.write(
          "f merge-cov: REFUSE  python-runtime-too-old\n" +
            "  found python3.%s, need 3.8 or newer (capture_output, f-strings).\n" % (Math.floor((pyver % 300) / 10)) +
            "  refusing rather than running a checker whose parser cannot start.\n",
        );
        return 2;
      }

      const r = spawn("python3", [CHECK, ...args], { stdio: "inherit" });
      if (r.error) {
        process.stderr.write("f merge-cov: REFUSE  checker-unrunnable\n  %s\n" % r.error.message);
        return 2;
      }
      if (r.signal) {
        // A killed checker has no verdict. Do not let the absence of output read as
        // either a pass or a refusal-with-a-reason.
        process.stderr.write(
          "f merge-cov: REFUSE  checker-killed\n" +
            "  check.py was killed by %s before it printed a verdict. No coverage claim exists for\n" +
            "  this merge; re-run it (a large repo's `git diff` can be slow) or grade by hand.\n" % r.signal,
        );
        return 2;
      }
      // Forwarded verbatim: 0 COVERED, 1 NOT-COVERED, 2 REFUSE, 3 self-test red, 4 SETUP-FAILED.
      // 4 is deliberately NOT folded into 3 by this wrapper: "the checker's own fixtures did not
      // build" and "the checker found a red" are different truths, and the first one means nothing
      // about git was measured at all. A wrapper that flattened both to 1 would make a broken suite
      // indistinguishable from a real finding.
      return r.status === null ? 2 : r.status;
    },
  };
}

// Test seams: the same things the suites assert, observable without importing python.
export const CHECK_PY = CHECK;
// What this wrapper guarantees about exit codes, expressed as a forwarding rule rather than a copy of
// check.py's table. A duplicated table here drifted the moment check.py gained NEEDS-HUMAN: it omitted
// that verdict while still claiming to mirror the classifier, which is worse than no table because it
// reads as authoritative. The only claim the wrapper can honestly make is the one it enforces:
// check.py's status is returned unchanged, and `null` (no status, e.g. an unspawnable child) is a
// refusal rather than a silent 0.
export const EXIT = {
  FORWARDED_VERBATIM: true,
  NO_STATUS: 2,
  SELF_TEST_RED: 3,
  SETUP_FAILED: 4,
};

export default { register };
