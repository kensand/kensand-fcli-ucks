// One source of truth for "what is a uck in this bucket".
//
//   import { uckDirs } from "./ucks.mjs";   // -> ["blender", "ddg", ...] sorted
//
// The definition is the one `.github/workflows/check.yml` already uses: a
// directory holding an index.js. That predicate has to be shared and not
// hard-coded, because a hard-coded list rots the moment a uck is added — and it
// rots silently: the list still runs, the new uck is simply never tested, and
// the run is green. test/test-suite.test.mjs asserts against the same workflow
// text so the three consumers (this file, check.yml, the root runner) cannot
// drift apart unnoticed.
//
// Skipped names are deliberate, not an oversight:
//   test/  — this directory: the root harness, not a uck.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// `preserveSymlinks: false` (node's default) resolves import.meta.url through symlinks, which is
// what we want: a test may run this runner THROUGH a symlink planted in a fixture checkout so the
// child sees the fixture's cwd, while REPO_ROOT — the directory discovery enumerates — stays the
// real repo unless a caller passes `root` explicitly. If that default ever changes, this resolves
// to the fixture instead, and test-suite.test.mjs's "the literal command in the issue works" plus
// the plan-shape assertions go red on a tree that is fine, which is the loud way to find out.
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The root harness lives here; it is not a uck.
export const NON_UCK_DIRS = new Set(["test"]);

export function uckDirs(root = REPO_ROOT) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !NON_UCK_DIRS.has(e.name))
    .filter((e) => fs.existsSync(path.join(root, e.name, "index.js")))
    .map((e) => e.name)
    .sort();
}
