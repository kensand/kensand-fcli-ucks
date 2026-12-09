// Single entry point for the vaultwarden uck's test suites.
//   node vaultwarden/test/run-all.mjs
//
// Rewritten onto test/lib/run-suite.mjs. What this runner did BEFORE, measured on
// a clean checkout of main with `node vaultwarden/test/run-all.mjs`:
//
//   SKIPPING the Bitwarden cross-check — oracle did not load:
//     @bitwarden/sdk-internal: Cannot find package ...
//   ...
//   all 5 suites passed                       <- exit 0
//
// and crypto.test.mjs separately printed, in a comment, "these tests skip silently
// when it is not installed" next to `catch { /* reference impl absent */ }`. That is
// the exact thing the operator's "wtf. missing deps should be loud" is about: the
// suite that cross-checks this client against Bitwarden's own Rust/WASM crypto ran
// ZERO tests, two HKDF cross-checks silently degraded to self-consistency only, and
// the command exited 0. A cross-implementation check that registers no tests is
// worse than no check, because it looks like it ran.
//
// The file-level SKIPs below are legitimate under the contract — each prints its
// reason and each is a genuinely optional capability that `npm install` in this
// repo cannot restore (an oracle fetched from Bitwarden, not a declared dep) — but
// they are now LOUD, and the root runner surfaces the count so exit 0 can never be
// read as "everything was checked".
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../test/lib/run-suite.mjs";

main({
  uck: "vaultwarden",
  here: path.dirname(fileURLToPath(import.meta.url)),
  // The uck declares no dependencies, so there is nothing to precheck and — unlike
  // web-access — nothing that becomes MISSING. bitwarden-wasm.test.mjs stays in the
  // list so its own loud "THIS SUITE RAN ZERO TESTS" banner is printed every run;
  // e2e.test.mjs runs offline against a 127.0.0.1 mock (measured: 66 tests) and
  // skips its creds-dependent rungs by itself, with reasons, which is why it is not
  // declared optional here.
  optionalSuites: ["bitwarden-wasm.test.mjs"],
  optionalWhy: {
    "bitwarden-wasm.test.mjs":
      "the Bitwarden Rust/WASM crypto oracle is not present. It is not an npm " +
      "dependency of this uck — it is a copy of @bitwarden/sdk-internal that must be " +
      "fetched once (see the header of this file for the exact command) and lands at " +
      "/tmp/bw-oracle. Until then every fixture here is built from the same " +
      "assumptions the client implements, so a green run proves self-consistency and " +
      "NOT that this client can read a real vault.",
  },
});
