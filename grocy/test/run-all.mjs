// The test entry point for the grocy uck (item 420).
//
// Through test/lib/run-suite.mjs, which owns the exit status and the missing-dependency
// contract (the root guard rejects a runner that does). grocy declares no dependencies, so
// there is no install gap to classify and no suite here may skip: both run offline against a
// fake creds API and a fetch stub, so a request that would have hit a live grocy is recorded
// and asserted instead of sent.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "grocy",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
