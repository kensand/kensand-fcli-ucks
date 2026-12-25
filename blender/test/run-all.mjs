// The test entry point for the blender uck (item 420).
//
// Through test/lib/run-suite.mjs (the root guard requires it; it owns the exit status). The
// one suite here is structural, not behavioural: `f blender` is a TCP client for a server that
// runs inside Blender, so offline tests cover the request frame, the {ok,data}/{ok:false,error}
// envelope, exit codes and the malformed-reply paths — not scene behaviour. It declares no
// dependencies, so there is no install gap and nothing may skip silently; the single genuinely
// un-runnable row (a genuinely free port 9876) skips with the command that would enable it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "blender",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
