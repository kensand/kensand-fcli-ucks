// The test entry point for the mail uck.
//
// Same shape as ha/test/run-all.mjs and gh/test/run-all.mjs: the entry point is what
// makes the root runner count the suite instead of reporting "N files, no runner".
//
// Nothing here is optional. Both suites are offline by construction - one drives the
// uck through a fake creds API and local listeners, the other parses MIME from a
// string - so the three declared deps are REQUIRED (the uck cannot do anything without
// them) and an uninstalled one is a MISSING verdict with `npm install --prefix mail`,
// never a skip. No suite reads the real ~/.f or reaches mail.kensand.net, which is why
// CI can run this with no credentials.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "mail",
  here: path.dirname(fileURLToPath(import.meta.url)),
});
