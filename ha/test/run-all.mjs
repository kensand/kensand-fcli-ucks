// The test entry point for the ha uck.
//
// `runnerFor()` (test/lib/ucks.mjs) recognises only test/run-all.mjs or test/index.mjs.
// ha/test/ was added with creds-and-socket.test.mjs and no entry point, which trips the
// guard in test/missing-dep-contract.test.mjs
// ("no uck has test files with no entry point") and makes the root runner report
//
//   ha: 1 file(s), no runner
//
// instead of running the suite. That guard exists because a test file nothing invokes is
// a test suite nobody runs — see gh/test/run-all.mjs for the same fix in the same shape.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "ha",
  here: path.dirname(fileURLToPath(import.meta.url)),
  // Nothing here is an optional capability: the C0 ordering and socket-bound tests need
  // no third-party package at all (they spawn children against a scratch HOME), so there
  // is no install gap to classify and no suite may skip silently.
});
