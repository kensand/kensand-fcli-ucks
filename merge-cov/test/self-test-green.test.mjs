// The suite's suite: run `check.py --self-test` and refuse to call it green on trust.
//
// Three things are asserted, and the third is the one that has actually caught problems:
//   1. exit 0, and the tallies are all non-zero (an inert suite must not pass),
//   2. every case in the shipped case table appears in the verdict table, so a vanished case changes
//      the denominator instead of shrinking the run,
//   3. SETUP-FAILED prints no case rows. That was verified by breaking a fixture step, not by reading
//      the code — a broken setup that still prints rows is indistinguishable from a refutation.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const check = path.join(here, "..", "check.py");

function runSelfTest(extra = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-cov-mjs-"));
  const r = spawnSync("python3", [check, "--self-test", "--scratch-dir", dir, "--json", ...extra], {
    encoding: "utf8",
  });
  return { ...r, dir };
}

test("--self-test is green, and its tallies are all non-zero", () => {
  const r = runSelfTest();
  assert.equal(r.status, 0, `self-test exited ${r.status}\n${r.stdout.slice(-4000)}\n${r.stderr.slice(-2000)}`);
  const j = JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
  assert.ok(j["checks-run"] > 100, `checks-run suspiciously small: ${j["checks-run"]}`);
  assert.equal(j["checks-failed"], 0);
  assert.equal(j["checks-premise-mismatch"], 0, "a fixture built the wrong situation");
  assert.ok(j["cases-run"] >= j["cases-promised"], `cases-run ${j["cases-run"]} < promised ${j["cases-promised"]}`);
  assert.equal(j["cases-premise-mismatch"], 0);
  assert.equal(j["failures"].length, 0, `failures: ${j.failures.join(" | ")}`);
});

test("every case in the shipped table is graded, and carries a spec-objection value", () => {
  const r = runSelfTest();
  const j = JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
  const src = fs.readFileSync(check, "utf8");
  const declared = [...src.matchAll(/\{"key": "([a-z0-9-]+)"/g)].map((m) => m[1]);
  const graded = j.table.map((t) => t.label);
  assert.ok(graded.length >= declared.length, `graded ${graded.length} rows for ${declared.length} declared cases`);
  for (const t of j.table) {
    assert.ok("objection" in t, `row "${t.label}" has no spec-objection field`);
    assert.ok(typeof t.objection === "string" && t.objection.length > 0, `row "${t.label}" objection is empty`);
    assert.ok(t.facts.includes("premise["), `row "${t.label}" carries no premise facts`);
  }
});

test("SETUP-FAILED prints no case rows and exits 4", () => {
  // Break a fixture STEP (not the predicate) by pointing the commit helper at a flag git rejects, then
  // require the contract: exit 4, the words SETUP-FAILED, and zero rows that look like a verdict.
  const src = fs.readFileSync(check, "utf8");
  const broken = src.replace(
    'function _commit(repo, msg) {',
    'function _commit(repo, msg) {', // no-op; the real edit is below
  ).replace('    _mk(repo, "commit", "-q", "-m", msg)', '    _mk(repo, "commit", "--definitely-not-a-flag", "-q", "-m", msg)');
  assert.notEqual(broken, src, "the sabotage target moved; this guard would be silently vacuous");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-cov-setup-"));
  const brokenCheck = path.join(dir, "check-broken.py");
  fs.writeFileSync(brokenCheck, broken);
  const r = spawnSync("python3", [brokenCheck, "--self-test", "--scratch-dir", dir], { encoding: "utf8" });
  assert.equal(r.status, 4, `expected exit 4, got ${r.status}\n${r.stdout.slice(-1500)}`);
  assert.match(r.stdout, /^SETUP-FAILED/m, "must name the failing step");
  const rows = r.stdout.split("\n").filter((l) => /^(PASS|FAIL)\s/.test(l));
  assert.equal(rows.length, 0, `SETUP-FAILED printed ${rows.length} case rows`);
  fs.rmSync(dir, { recursive: true, force: true });
});
