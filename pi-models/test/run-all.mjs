// The test entry point for the pi-models uck (item 420).
//
// Through test/lib/run-suite.mjs (the root guard requires it, and it owns the exit status).
// pi-models declares no dependencies, so there is no install gap and no suite may skip: every
// row runs in its own scratch HOME with child_process stubbed, so nothing touches the real
// ~/.pi or the real creds store. What the stub makes unreachable is asserted as its own row.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "pi-models",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
