// Single entry point for the merge-cov uck's suites.
//
// merge-cov needs no npm packages: the checker is python plus git, and the wrapper is node
// builtins. That is asserted in dep-free-contract.test.mjs rather than trusted, because a uck that
// claims "zero deps" and quietly imports something is exactly the drift the repo-wide missing-dep
// contract is there to catch.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "merge-cov",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
