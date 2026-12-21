// The zero-dependency contract, asserted on behaviour and source rather than on a claim.
//
// WHY THE LOGIC IS NOT IN JAVASCRIPT, and why this file exists to keep it that way: the defects this
// uck encodes are all shell/python string-surgery hazards — `grep -c '^parent '` printing 0 with exit
// 1 on a root commit, `awk '/^parent/{p=$2} END{print p}'` returning old main on a squash, raw patch
// bytes matching across two different bases. Rewriting them in a second language would keep the same
// class of bug in a second place and double the surface that needs a proof.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const uck = path.join(here, "..");

test("index.js imports nothing outside node builtins and local files", () => {
  const js = fs.readFileSync(path.join(uck, "index.js"), "utf8");
  const imports = [...js.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
  const external = imports.filter((s) => !s.startsWith("node:") && !s.startsWith("."));
  assert.deepEqual(external, [], `unexpected third-party import: ${external.join(", ")}`);
});

test("package.json declares no dependencies at all", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(uck, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined, "dependencies must be absent, not empty");
  assert.equal(pkg.devDependencies, undefined, "devDependencies must be absent, not empty");
});

// Derived from the interpreter's own module list, NOT a hand-written allow-list: an allow-list
// "passes" by growing, which is how a real dependency gets waved through with a comment.
function stdlibModules() {
  const r = spawnSync("python3", ["-c", `
import json, sys
names = set(getattr(sys, "stdlib_module_names", ()))
print(json.dumps(sorted(names)))
`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return new Set(JSON.parse(r.stdout));
}

test("check.py imports only the standard library", () => {
  const r = spawnSync("python3", ["-c", `
import ast, sys, json
t = ast.parse(open(${JSON.stringify(path.join(uck, "check.py"))}).read())
mods = set()
for n in ast.walk(t):
    if isinstance(n, ast.Import):
        mods |= {a.name.split(".")[0] for a in n.names}
    elif isinstance(n, ast.ImportFrom) and n.module and n.level == 0:
        mods.add(n.module.split(".")[0])
print(json.dumps(sorted(mods)))
`], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const mods = JSON.parse(r.stdout);
  const std = stdlibModules();
  assert.ok(std.size > 100, "sys.stdlib_module_names came back empty; the contract would be vacuous");
  const foreign = mods.filter((m) => !std.has(m));
  assert.deepEqual(foreign, [], `non-stdlib import in check.py: ${foreign.join(", ")}`);
});

test("the rung-2 matcher never shells out to grep (the pinned-flag rule)", () => {
  // If a grep is ever reintroduced for containment, the flags must be `-qxF` with needles passed by
  // `-f`, and this row is where that would be caught: `-qF` substring-matches and `-qx` treats the
  // needle as a pattern, and both produce a confident named verdict on a merge that dropped the change.
  const src = fs.readFileSync(path.join(uck, "check.py"), "utf8");
  const span = (start, stop) => src.slice(src.indexOf(start), src.indexOf(stop));
  // The matcher's CODE, not its comments: prose explaining why grep is wrong necessarily mentions
  // grep, and an earlier version of this row failed on that explanation. The predicate is therefore
  // scoped to the call sites that would actually shell out.
  const calls = span("def _added_lines", "def ladder(") + span("def path_rung", "def ladder(");
  const code = calls.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.ok(!/\bgrep\b/.test(code), "grep reappeared in the matcher's code; use Counter, or pin -qxF with needles via -f");
  assert.match(code, /Counter\(/, "the matcher must compare Counters");
  assert.match(src, /-qxF/, "the pinned grep form must be documented next to the code that replaced it");
});
