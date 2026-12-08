#!/usr/bin/env node
// Run every test suite for the `f web-access` uck.
//
//   node web-access/test/run-all.mjs
//
// Why a runner instead of `node --test test/`: two suites, and the live one needs
// the dependency installed. A glob run would either report the live suite as
// broken in a fresh clone or quietly pass on nothing, so this script states which
// suites it ran and which it skipped, and fails on a real failure only.
//
// Exit status is the product of the suite exit statuses. Do not add a summary line
// that can be read as healthy while a suite failed: the summary repeats the exit
// status explicitly because a tally alone (measured, elsewhere in this repo: a
// gate printed "7/7 … INCOMPLETE" and looked green) is the first thing a skimming
// reader trusts.

import { spawnSync } from "node:child_process";
import { childTestEnv } from "../../test/child-env.mjs";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, "..", "node_modules", ".bin", "pi-web-access-mcp");

const suites = [
  { file: "fake.test.mjs", needsDeps: false },
  // The live suite skips its own tests when the server is absent, but running it
  // anyway is the point: a skip is visible, an omission is not.
  { file: "live.test.mjs", needsDeps: false },
];

let failed = 0;
const ran = [];
for (const s of suites) {
  const file = path.join(here, s.file);
  // childTestEnv: see test/child-env.mjs — a nested runner that inherits the
  // harness's NODE_TEST_CONTEXT reports to a socket instead of this stdout.
  const r = spawnSync(process.execPath, ["--test", file], { stdio: "inherit", env: childTestEnv() });
  const ok = r.status === 0;
  if (!ok) failed++;
  ran.push(`${s.file}: ${ok ? "ok" : `FAILED (exit ${r.status})`}`);
}

if (!existsSync(SERVER)) {
  process.stdout.write(
    "\nnote: pi-web-access is not installed, so the live suite skipped every test.\n" +
      "      install it with: npm install --prefix web-access\n",
  );
}

process.stdout.write(`\nsuites: ${ran.join(", ")}\n`);
if (failed) {
  process.stdout.write(`RESULT: FAIL — ${failed} of ${suites.length} suite(s) failed (exit 1)\n`);
  process.exit(1);
}
process.stdout.write(`RESULT: PASS — all ${suites.length} suites exited 0\n`);
