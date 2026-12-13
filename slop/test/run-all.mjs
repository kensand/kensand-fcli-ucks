#!/usr/bin/env node
// Test entry point for the slop uck.
//
// WHY A RUNNER AND NOT JUST `node --test test/`: the root harness (test/lib/
// run-suite.mjs) requires a uck to expose one command that reports a real test
// count, and every other uck in this bucket reaches it through a run-all.mjs of
// its own. slop/ had no test directory at all before the narration rules landed,
// so this file is also the reason the uck stops being a NO-TESTS row in the root
// summary.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "slop",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
