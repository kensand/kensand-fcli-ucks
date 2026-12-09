// The test entry point for the mqtt uck.
//
// mqtt/test/ existed with one file and no runner, which `runnerFor()`
// (test/lib/ucks.mjs) reports as UNRUNNABLE and the guard in
// test/missing-dep-contract.test.mjs calls a suite nobody runs. Same shape as
// gh/test/run-all.mjs and ha/test/run-all.mjs.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "mqtt",
  here: path.dirname(fileURLToPath(import.meta.url)),
  // The creds tests spawn children against a scratch HOME and need no third-party
  // package, so there is no install gap to classify and no suite may skip silently.
});
