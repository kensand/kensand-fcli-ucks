#!/usr/bin/env node
// Run every test suite for the `f web-access` uck.
//
//   node web-access/test/run-all.mjs
//
// Rewritten onto test/lib/run-suite.mjs so this uck reports a missing dependency
// the same way fj does. What it did before, measured on a clean checkout with no
// node_modules, was the failure mode the operator's "missing deps should be loud"
// is aimed at:
//
//   fake.test.mjs: FAILED (exit 1)      <- actually a missing SDK, but reported as
//                                          a broken TEST; the real message was
//                                          `AssertionError: 1 !== 0`
//   live.test.mjs: ok                   <- actually skipped all 7 tests
//   RESULT: FAIL — 1 of 2 suite(s) failed
//
// Both halves were wrong. The SDK gap was dressed up as a test bug, and the suite
// that genuinely ran nothing was labelled "ok". Now: a missing required dep prints
// the package, the uck and `npm install --prefix web-access` and exits 1 without
// running anything; the live suite (real server, real network, provider API keys)
// is declared optional and skips LOUDLY with its reason — and a provider-key
// failure inside it stays a failure, because a suite that ran is not "skipped".
//
// Exit status is the product of the suite exit statuses. Do not add a summary line
// that can be read as healthy while a suite failed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

main({
  uck: "web-access",
  here,
  // `@modelcontextprotocol/sdk` and `pi-web-access` are both required: the uck
  // cannot speak MCP without the SDK, and fake.test.mjs drives the uck through a
  // server it resolves from node_modules. Nothing here is optional at the
  // dependency level, so `optionalDeps` stays empty on purpose.
  optionalSuites: ["live.test.mjs"],
  optionalWhy: {
    "live.test.mjs":
      "drives the real pi-web-access MCP server against real search providers, which " +
      "needs outbound network and provider API keys that a CI box or a sandbox does " +
      "not have. Measured with deps installed and no keys: 'Auto provider search " +
      "failed' — a property of the box, not of this uck. Export the provider keys " +
      "pi-web-access documents to run it (the offline fake.test.mjs suite covers the " +
      "protocol path and is NOT skippable).",
  },
});
