// The test entry point for the doctor uck (item 420).
//
// Through test/lib/run-suite.mjs (the root guard requires it, and it owns the exit status). The
// suite pins doctor's contract — flag handling, the state vocabulary and its coupling to the exit
// code, the static source gates, and "a check that did not run is a FAIL row, never a pass" —
// against fixture ucks in a scratch HOME plus the uck's own diagnostic injection seams. It cannot
// certify this machine healthy: the live `f`/`git`/`getent` calls are stubbed, and the row that
// would assert the bare `f <uck>` CLI probe says so instead of faking an answer.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "doctor",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
