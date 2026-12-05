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
    bad++;
    process.stdout.write(`SUITE REPORTED NO "# tests" COUNT: ${f}\n`);
  }
}
process.stdout.write(`\n${bad ? `${bad} of ${suites.length} suites FAILED` : `all ${suites.length} suites passed`}\n`);
process.exit(bad ? 1 : 0);
