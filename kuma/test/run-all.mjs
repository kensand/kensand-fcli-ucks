// The test entry point for the kuma uck (item 420).
//
// Through test/lib/run-suite.mjs (the root guard requires it, and it owns the exit status).
// One suite is optional in the real sense: kuma parses with the system `jq`, so the
// heartbeat/name join rows skip loudly on a box without it and the runner reports INCOMPLETE
// rather than PASS. Everything else — exit codes, endpoint selection, error wording — runs
// offline against a fetch stub, so no request reaches a live uptime-kuma.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "kuma",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
