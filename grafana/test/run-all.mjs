// The test entry point for the grafana uck (item 420).
//
// Goes through test/lib/run-suite.mjs because the root guard (test/missing-dep-contract)
// rejects a runner that owns its own exit status, and because grafana declares no
// dependencies: there is no install gap to classify, so no suite here may skip silently.
// Both suites run offline — fetch is replaced in the child, so a request that would have
// gone to a live Grafana is recorded and asserted instead of sent.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "grafana",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
