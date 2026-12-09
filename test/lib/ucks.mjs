// One place to answer "which ucks exist, and how do I run their tests?"
//
// The root runner, CI and the guards in test/*.test.mjs all need this question
// answered the same way. They did not: CI enumerated ucks from `*/index.js` while
// a root `node --test test/` simply died with "Could not find 'test/'" (issue #17),
// and nothing anywhere knew that orca/test and ssh/test had three files between
// them and no entry point. A single source removes the class of bug where the
// summary and reality disagree — which is the whole complaint behind #17: you
// could not tell which suites actually ran.
//
// Discovery is derived from the filesystem, not from a list someone maintains.
// A hardcoded roster goes stale silently in the worst direction: a new uck that
// nobody added is simply never tested, and a green run says nothing about it.

import fs from "node:fs";
import path from "node:path";

/**
 * Every uck directory in the repo: a direct child of `root` holding both a
 * package.json and an index.js.
 *
 * index.js is the real signal — it is what core loads and what CI's register()
 * step asserts. Requiring package.json too excludes stray directories without
 * excluding any uck: all 16 carry one, and a uck that lost its package.json has
 * bigger problems than missing tests.
 */
export function discoverUcks(root) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "test")
    .map((e) => e.name)
    .filter((name) => {
      const dir = path.join(root, name);
      return fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "index.js"));
    })
    .sort();
}

/**
 * discoverUcks plus the repo-root test harness itself, for anything that walks
 * *testable* directories rather than *ucks*.
 *
 * This distinction is not pedantry, it was a real bug in this file's first draft:
 * `discoverUcks(ROOT)` excludes "test" (there is no test/index.js) but a
 * "does every uck have a verdict row?" loop then had no row for test/, and a
 * summary that never mentions the root suite cannot prove the root suite ran.
 * The root test directory is now a first-class row, so `node --test test/` can
 * never be green while the guards it contains are unaccounted for.
 */
export function testableDirs(root) {
  return [...discoverUcks(root), ...(fs.existsSync(path.join(root, "test")) ? ["test"] : [])].sort();
}

/**
 * The test entry point for one uck, or null.
 *
 * Priority is run-all.mjs, then index.mjs. A uck with neither but a populated
 * test/ directory is reported by `ucksWithLooseTests` and the root runner says so
 * LOUDLY instead of quietly testing nothing — that was the measured state of orca
 * (3 files) and ssh (1 file) before this file existed.
 */
export function runnerFor(root, uck) {
  if (uck === "test") {
    const rootRunner = path.join(root, "test", "run-tests.mjs");
    if (fs.existsSync(rootRunner)) return rootRunner;
  }
  for (const name of ["run-all.mjs", "index.mjs"]) {
    const p = path.join(root, uck, "test", name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Test files under one directory's test/ dir.
 *
 * The repo-root suite is the exception: for it, `uck === "test"` and the files are
 * IN `root/test` rather than `root/test/test`. Hardcoding "test" here made the root
 * runner report "no test files found" beside four guard files that existed, and the
 * message told the reader to create `test/test/`.
 */
export function testFilesFor(root, uck) {
  const dir = uck === "test" ? path.join(root) : path.join(root, uck, "test");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".test.mjs"))
    .sort();
}

/**
 * ucks with *.test.mjs files and no entry point. This is a finding, not a state
 * to be tolerated: the files exist, nothing runs them, and a root summary that
 * omitted them would be exactly the "which suites actually ran?" blindness that
 * issue #17 is about.
 */
export function ucksWithLooseTests(root, ucks = discoverUcks(root)) {
  return ucks
    .map((uck) => ({ uck, files: testFilesFor(root, uck), runner: runnerFor(root, uck) }))
    .filter((e) => e.files.length > 0 && !e.runner);
}

/** ucks with a package.json, an index.js, and no test/ directory at all. */
export function ucksWithoutTests(root, ucks = discoverUcks(root)) {
  return ucks.filter((uck) => !fs.existsSync(path.join(root, uck, "test")));
}

/**
 * The uck whose tests live in `dir`, or null for the repo-root guards.
 *
 * Needed because the summary answers two different questions and only one of them is
 * per-uck: "which ucks have no tests at all?" is a per-UCK census (so `test/` is not a
 * row — it is not a uck, and inventing a NO-TESTS row for it would corrupt the count),
 * while "which test files exist and did they run?" is per-directory (so `test/` IS a
 * row, because the root guards must be visible in the run they guard).
 *
 * Scattering `uck === "test"` checks through the runner is how the first draft ended up
 * both asserting a PASS row for `test` and looking for guards in `test/test/`. This is
 * the single place that knows.
 */
export function uckOf(dirName) {
  return dirName === "test" ? null : dirName;
}
