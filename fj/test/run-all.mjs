// Single entry point for the fj uck suites.
//   node fj/test/run-all.mjs
// Exits non-zero if any suite fails. Every suite here is offline (a local HTTP
// server at most, no network, no credentials). Two failure modes are treated as
// failures, because a per-file "pass" line is not acceptance for a runner that
// can also go quiet:
//   - a suite that exits non-zero, or that hits the timeout (a hang is a
//     failure, not a slow pass);
//   - a suite that exits 0 without printing a "# tests" count at all -- the
//     shape a swallowed test file has, which is how the first version of
//     joblogs-e2e.test.mjs reported 1 test of 3 and still looked green.
//
// The dependency precheck below exists because a missing dep is NOT 11 test
// failures, it is 1 setup failure wearing their clothes. Measured on a bare
// clone of main: `node --test fj/test/` exited 1 with 21 tests, 10 passing, 11
// failing, and every one of the 11 carried the same
//   ERR_MODULE_NOT_FOUND: .../fj/node_modules/@llamaduck/forgejo-ts/dist/index.mjs
// 22 times over. fj loads the SDK lazily, so the error surfaces per call rather
// than once at load, and a reader sees a broken uck instead of an uninstalled
// one. The convention (web-access/test/run-all.mjs, fake.test.mjs "a missing
// dependency says how to install it") is to name the remedy and stop.
import { spawnSync } from "node:child_process";
import { childTestEnv } from "../../test/child-env.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const uckDir = path.join(here, "..");
const suites = fs
  .readdirSync(here)
  .filter((f) => f.endsWith(".test.mjs"))
  .sort();

// Precheck, not a gate that assumes. 3 of these 4 files never import the SDK
// (one reads index.js as TEXT, two drive `joblogs` against a local server), so
// they can pass without it. That is why the precheck does not test for the
// package dir: core's own hook (store.ts installDepsInTree) decides whether to
// install from `existsSync(<uck>/node_modules)`, so a present-but-incomplete
// node_modules is left exactly that way, and "package dir missing" would blame
// npm install for a tree npm has already been asked about. `node -e import(...)`
// measures the real thing the SDK loader depends on: resolution.
function sdkResolves() {
  const r = spawnSync(
    process.execPath,
    [
      "-e",
      "import(process.argv[1]).then(()=>process.exit(0),()=>process.exit(3))",
      "--",
      path.join(uckDir, "node_modules", "@llamaduck", "forgejo-ts", "dist", "index.mjs"),
    ],
    { stdio: ["ignore", "ignore", "pipe"], timeout: 30000 },
  );
  return r.status === 0;
}

if (!sdkResolves()) {
  // Prefer the caller-relative path, but never print one that climbs out of the
  // tree (cwd /tmp would give `../../home/…/fj`); the uck's absolute dir reads
  // cleaner and is equally runnable. Same rule fj/index.js's installHint follows.
  const rel = path.relative(process.cwd(), uckDir);
  const shown = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : uckDir;
  process.stderr.write(
    `fj: the Forgejo SDK is not resolvable in ${path.join(shown, "node_modules")}, so the suites\n` +
      `      that call it cannot run. This is an install gap, not a test failure.\n\n` +
      `  fix: npm install --prefix ${shown}\n` +
      `       (or: cd ${shown} && npm install)\n\n` +
      `  deps are per-uck and gitignored, so a bare \`git clone\` never has them;\n` +
      `  f installs them itself when it populates a store bucket (core's\n` +
      `  installDepsInTree), which is why \`f fj\` works where this suite does not.\n` +
      `  ran no suites; exit 1\n`,
  );
  process.exit(1);
}

let bad = 0;
for (const f of suites) {
  process.stdout.write(`\n── ${f} ${"─".repeat(Math.max(0, 58 - f.length))}\n`);
  const r = spawnSync(process.execPath, ["--test-reporter=tap", "--test", path.join(here, f)], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120000,
    // See test/child-env.mjs: without this the "# tests" count below never
    // reaches stdout and every suite is reported as failed while having passed.
    env: childTestEnv(),
  });
  const o = (r.stdout?.toString() ?? "") + (r.stderr?.toString() ?? "");
  process.stdout.write(o);
  if (r.signal || r.status !== 0) {
    bad++;
    process.stdout.write(`SUITE TIMEOUT/FAIL: ${f} (status ${r.status}, signal ${r.signal})\n`);
  } else if (!/^# tests \d+/m.test(o)) {
    bad++;
    process.stdout.write(`SUITE REPORTED NO "# tests" COUNT: ${f}\n`);
  }
}
process.stdout.write(`\n${bad ? `${bad} of ${suites.length} suites FAILED` : `all ${suites.length} suites passed`}\n`);
process.exit(bad ? 1 : 0);
