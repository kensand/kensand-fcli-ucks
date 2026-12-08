// Single entry point for the test suites.
//   node vaultwarden/test/run-all.mjs
// Exits non-zero if any suite fails. All are fully offline EXCEPT e2e.test.mjs,
// which needs the fcli core creds uck and the `f` CLI; when that uck is absent the
// suite prints its own SKIPPING banner and exits 0. See ../README.md and
// ../../test/README.md for why the skip is declared by the suite and never guessed.
//
// The suite list below is a literal array, not a readdir: a suite added to this
// directory is invisible here until someone adds it. That is the same silent-
// omission hazard the root runner (../../test/run-all.mjs) derives its way out of;
// it is kept because these suites have an ordering this file depends on.
import { spawnSync } from "node:child_process";
import { childTestEnv } from "../../test/child-env.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
// bitwarden-wasm.test.mjs verifies this client against Bitwarden's own Rust/WASM crypto.
// It is offline but OPTIONAL (fetches nothing; needs the oracle at /tmp/bw-oracle -- see that
// file's header) and prints a loud SKIPPING banner when absent, because a cross-implementation
// check that silently registers zero tests is worse than none: for a while every fixture here
// was built from the same assumptions the client implements, so a shared misunderstanding
// looked green while the client could not read a single real vault.
const suites = ["crypto.test.mjs", "bitwarden-wasm.test.mjs", "write.test.mjs", "probe-inprocess.test.mjs", "e2e.test.mjs"];

// One skipped suite is a fact the operator decides, not something this file
// guesses and not something a caller should have to remember to declare. So no
// suite is withheld and no env marker is invented: each suite reports its own
// missing dependency (see ../README.md and e2e.test.mjs's header), this runner
// passes that verdict through unchanged, and the ROOT runner classifies it. A
// per-uck rule written here would go stale the first time the uck becomes
// installable, and a stale skip is a hole that reads as a pass.
let bad = 0;
for (const f of suites) {
  process.stdout.write(`\n── ${f} ${"─".repeat(Math.max(0, 58 - f.length))}\n`);
  const r = spawnSync(process.execPath, [path.join(here, f)], {
    stdio: "inherit",
    env: childTestEnv(process.env),
  });
  if (r.status !== 0) bad++;
}
process.stdout.write(`\n${bad ? `${bad} of ${suites.length} suites FAILED` : `all ${suites.length} suites passed`}\n`);
process.exit(bad ? 1 : 0);
