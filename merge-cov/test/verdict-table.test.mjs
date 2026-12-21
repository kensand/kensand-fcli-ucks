// The verdict contract: every verdict maps to a documented exit code, every REFUSE reason is
// declared in one place AND documented in SKILL.md, and the wrapper forwards rather than re-derives.
//
// Why these are asserted rather than eyeballed: this uck's failure mode is a clean-looking answer to
// the wrong question. A refusal silently converted to NOT-COVERED, a new reason that no caller
// recognises, or an exit code that makes a broken run look green are all invisible in a demo and
// expensive in a gate.
//
// Each assertion reads the SHIPPED artefacts (check.py's tables, index.js's source, SKILL.md's text)
// rather than a copy of the expectations, because an oracle that re-states the design in the test is
// the compliant-oracle defect: it agrees with whatever the code says.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const uck = path.join(here, "..");
const check = path.join(uck, "check.py");
const skill = path.join(uck, "SKILL.md");

function py(expr) {
  const r = spawnSync("python3", ["-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(check)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(${expr}))
`], { encoding: "utf8" });
  assert.equal(r.status, 0, `python3 -c failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

test("every verdict has an exit code, and the two COVERED shapes share 0", () => {
  const exit = py("m.EXIT");
  assert.deepEqual(exit, {
    COVERED: 0,
    "COVERED-WITH-RIDE-IN": 0,
    "NOT-COVERED": 1,
    "NEEDS-HUMAN": 1,
    REFUSE: 2,
  });
  // NEEDS-HUMAN must not be 0: "could not decide" exiting green is the wolf problem inverted.
  assert.equal(exit["NEEDS-HUMAN"], 1, "NEEDS-HUMAN must exit non-zero");
});

test("self-test red and SETUP-FAILED are distinct exit codes", () => {
  const [red, setup] = py("[m.SELF_TEST_RED, m.SETUP_FAILED_EXIT]");
  assert.equal(red, 3);
  assert.equal(setup, 4);
  assert.notEqual(red, setup, "a broken fixture must not read as a red verdict about git");
});

test("REASONS is exhaustive in both directions", () => {
  const declared = py("list(m.REASONS)");
  const src = fs.readFileSync(check, "utf8");
  const raised = new Set();
  for (const re of [/Refuse\(\s*\n?\s*"([a-z0-9- ]+)"/g, /NotAncestral\(\s*\n?\s*"([^"]+)"/g]) {
    for (const m of src.matchAll(re)) raised.add(m[1]);
  }
  // index.js emits its own reason when python3 cannot run; check.py cannot report that itself.
  raised.add("python-runtime-missing");
  const undeclared = [...raised].filter((r) => !declared.includes(r)).sort();
  const never = declared.filter((r) => !raised.has(r)).sort();
  assert.deepEqual(undeclared, [], `refused with an undeclared reason: ${undeclared.join(", ")}`);
  assert.deepEqual(never, [], `declared a reason the code never raises: ${never.join(", ")}`);
});

test("every declared reason is documented in SKILL.md", () => {
  const declared = [...new Set(py("list(m.REASONS)"))];
  const doc = fs.readFileSync(skill, "utf8");
  const missing = declared.filter((r) => !doc.includes(r));
  assert.deepEqual(missing, [], `undocumented REFUSE reasons: ${missing.join(", ")}`);
});

test("the rung vocabulary matches the documented ladder", () => {
  const rungs = py("[m.PRESENT, m.PRESENT_OVERLAP, m.NOT_COVERED_PATH, m.NEEDS_HUMAN]");
  assert.deepEqual(rungs, ["PRESENT", "PRESENT-WITH-OVERLAP", "NOT-COVERED", "NEEDS-HUMAN"]);
  const doc = fs.readFileSync(skill, "utf8");
  for (const r of rungs) assert.ok(doc.includes(r), `SKILL.md does not document rung value ${r}`);
});

test("the wrapper forwards argv and the exit code instead of re-deriving", () => {
  // Asserted on the SHIPPED wrapper's behaviour, not on its prose: an earlier version of this row
  // matched the source for the literal string `spawnSync(` and failed on the perfectly correct
  // `import { spawnSync } ...` — a guard that fails on its own subject proves nothing either way.
  const mod = path.join(uck, "index.js");
  const js = fs.readFileSync(mod, "utf8");
  const has = (re, why) => assert.ok(re.test(js), `${why}: ${re}`);
  has(/from "node:child_process"/, "the wrapper must run the checker as a child process");
  has(/CHECK_PY|\bCHECK\b/, "the wrapper must invoke check.py, not reimplement it");
  // Behaviour: an unreadable repo must yield check.py's own exit 2, unchanged. A wrapper that
  // flattened refusals to 0 or 1 is the thing this uck exists to remove.
  const r = spawnSync("node", ["--input-type=module", "-e", `
    import(${JSON.stringify("file://" + mod)}).then(async (m) => {
      const u = m.register({});
      process.exit(await u.run(["/nonexistent-repo-dir", "a".repeat(40), "b".repeat(40)], {_:[]}));
    });
  `], { encoding: "utf8" });
  assert.equal(r.status, 2, `a REFUSE must exit 2 unchanged, got ${r.status}: ${r.stderr.slice(0, 200)}`);
  // And a wrapper that could not spawn python must refuse (2) rather than report a verdict (0/1).
  assert.ok(js.includes("python-runtime-missing"), "a missing python3 must be a refusal, not a verdict");
});

test("--help renders without a repository (a refusal-free path)", () => {
  const r = spawnSync("python3", [check, "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  for (const needle of ["NEEDS-HUMAN", "self-test", "--base", "SETUP-FAILED"]) {
    assert.ok(r.stdout.includes(needle), `--help omits ${needle}`);
  }
});
