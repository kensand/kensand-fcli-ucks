// The test entry point for the kitchenowl uck (item 420).
//
// Three lines of substance, and the reason they are here rather than a bespoke runner:
// test/lib/run-suite.mjs owns the missing-dependency contract and the exit status, and the
// root guard (test/missing-dep-contract.test.mjs) rejects a runner that does not go through
// it. kitchenowl declares no dependencies, so there is no install gap to classify and no
// suite here may skip silently — every one of them runs offline against a fake creds API.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "kitchenowl",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
