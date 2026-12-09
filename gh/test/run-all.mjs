// The test entry point for the gh uck.
//
// It exists because the runner that wrote this file forgot it: gh/test/ was created
// with one test file and no entry point, and the root runner reported
//
//   UNRUNNABLE  gh   1 test file(s) exist but no test/run-all.mjs invokes them
//
// on the next run. That is the orca/ssh situation this repo shipped for months, and
// the guard is test/missing-dep-contract.test.mjs ("no uck has test files with no
// entry point"). The fix is eight lines; the silent version is a test suite nobody runs.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "gh",
  here: path.dirname(fileURLToPath(import.meta.url)),
  // @octokit/rest is REQUIRED (missing-deps.test.mjs asserts the refusal it produces),
  // so nothing here is optional: no deps installed means MISSING, exit 1, and a printed
  // `npm install --prefix gh`. CI's dep step runs before the suites, so CI gets the real
  // run; a contributor who clones and runs `npm test` gets the command to type.
});
