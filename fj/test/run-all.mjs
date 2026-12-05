// Single entry point for the fj uck suites.
//   node test/run-all.mjs
// Exits non-zero if any suite fails. The suites are offline (source-shape
// assertions only, no network) and MUST print a `# tests` summary: this suite
// used to hang, and a per-file pass line is not acceptance for a runner that
// can go quiet without ever reporting a count. A suite that times out is a
// FAILURE, not a slow pass.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const suites = fs
  .readdirSync(here)
  .filter((f) => f.endsWith(".test.mjs"))
  .sort();
let bad = 0;
for (const f of suites) {
  process.stdout.write(`\n── ${f} ${"─".repeat(Math.max(0, 58 - f.length))}\n`);
  const r = spawnSync(process.execPath, ["--test-reporter=tap", "--test", path.join(here, f)], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120000,
  });
  const o = (r.stdout?.toString() ?? "") + (r.stderr?.toString() ?? "");
  process.stdout.write(o);
  if (r.signal || r.status !== 0) {
    bad++;
    process.stdout.write(`SUITE TIMEOUT/FAIL: ${f} (status ${r.status}, signal ${r.signal})\n`);
  } else if (!/^# tests \d+/m.test(o)) {
    // A run that exits 0 without ever counting tests is the hang-shaped failure
    // this harness exists to catch.
    bad++;
    process.stdout.write(`SUITE REPORTED NO "# tests" COUNT: ${f}\n`);
  }
}
process.stdout.write(`\n${bad ? `${bad} of ${suites.length} suites FAILED` : `all ${suites.length} suites passed`}\n`);
process.exit(bad ? 1 : 0);
