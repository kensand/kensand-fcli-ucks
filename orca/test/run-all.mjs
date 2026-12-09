// The test entry point for the orca uck.  Before this file existed, orca/test/
// held three real test files (parse, value-flags, item-new-title — 28 tests) and
// NOTHING invoked them: there was no run-all.mjs, no root test/ directory (issue
// #17), and CI ran no suites at all. `node --test orca/test/` worked only because
// someone guessed the path. The root runner therefore reported this uck as
// UNRUNNABLE rather than silently skipping it, which is the correct reading of
// "tests exist that nothing runs".
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "orca",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
