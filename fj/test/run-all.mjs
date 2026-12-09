// Single entry point for the fj uck's test suites.
//   node fj/test/run-all.mjs
//
// Migrated onto test/lib/run-suite.mjs so fj reports the same four things as every
// other uck (missing package / fix command / "install gap, not a test failure" /
// exit non-zero) and so its summary carries real numbers.
//
// WHY IT MOVED, and the bug this fixed rather than merely re-hosted. The previous
// version of this file guarded against a silently-swallowed suite with:
//
//     } else if (!/^# tests \d+/m.test(o)) { bad++; }
//
// Measured against its own output, that guard never did what it was written to do:
// Node's spec reporter prints `# tests 3` — with a SPACE — while the comment in
// this file describes hunting down a `# tests 1` shape, and `/^# tests \d+/` matches
// `# tests 3` and `# tests 300` alike. So the check passed for the right-looking
// reason and would also have passed for shapes it never intended, while the runner
// itself never extracted a single number: its green line was the words
// "all 4 suites passed" with no test count anywhere, which is the same claim-in-
// prose problem issue #17 is about. parseTap() now requires exactly one
// "# tests N" plus "# pass N" and "# fail N", and refuses a suite reporting
// "# tests 0" — so a suite that accounted for nothing is a failure, not a pass.
//
// fj's suites are all offline (a local HTTP server at most, no network, no creds),
// so nothing here is optional and every suite must run.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "fj",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
