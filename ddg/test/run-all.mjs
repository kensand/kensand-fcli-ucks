// The test entry point for the ddg uck (item 420).
//
// Through test/lib/run-suite.mjs (the root guard requires it, and it owns the exit status).
// ddg declares no dependencies, so there is no install gap and no suite may skip. Everything
// runs offline: fetch is replaced in the child and child_process is stubbed, so a search is
// answered from a fixture and a --no-block browser open is observed rather than launched.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "ddg",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
