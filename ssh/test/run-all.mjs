// The test entry point for the ssh uck.  Same gap as orca: one real test file
// existed (permanent-unlock.test.mjs, 5 tests) with no runner, so it was invisible
// to CI and to any root command. See orca/test/run-all.mjs for why "files exist,
// nothing runs them" is reported as UNRUNNABLE instead of being waved through.
//
// SSH has no declared dependencies, so there is nothing to precheck and nothing that
// may skip: every suite here must run or the run is red. The suite shells out to
// `git` and to a fake credentials daemon on 127.0.0.1, both offline, so it is safe
// to run anywhere this repo can be cloned.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "ssh",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
