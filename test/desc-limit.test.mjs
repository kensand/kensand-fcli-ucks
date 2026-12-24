// Every uck's `desc` must fit the 120-char ceiling core enforces.
//
// WHY THIS FILE IS HERE RATHER THAN IN A PER-UCK SUITE. The limit lives in the
// `uck` uck (`DESC_MAX = 120` in the uck-authoring bucket, checked as N10 by
// `f uck check`), which is not in this bucket, so nothing in this repo measured
// the operand. `f uck check --all` on kenny's store printed
//
//   BAD kensand-fcli-ucks/ha
//       N10 ha: desc 155 > 120 chars
//
// for a desc that had been over the limit long enough to survive every CI run of
// this repo, because CI's register() step asserts the keys `name`/`desc`/`run`
// exist and never their width. A one-line width check in the root guards turns a
// store-only warning into a red build.
//
// THE OPERAND IS `register()`, NOT THE SOURCE TEXT. A regex over index.js finds
// whatever the nearest `desc:` literal happens to be - including a flag's help
// string - and would have reported ha's package.json `description` (75 chars,
// always legal) as the answer. So this imports each uck and measures the string
// core actually prints in `f help`, which is the same value `f uck check`
// measures.
//
// LIMIT IS A LITERAL HERE, ON PURPOSE. Sharing a constant with another bucket is
// not possible (no shared lib in this repo by design), and reading it from
// whatever `uck` build is installed would let a loosened checker silently widen
// the guard. 120 is core's published DESC_MAX; if core moves, this line goes red
// and somebody decides the number in review.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverUcks } from "./lib/ucks.mjs";

const LIMIT = 120;
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test(`every uck's desc is one line and <= ${LIMIT} chars`, async () => {
  const ucks = discoverUcks(ROOT);
  assert.ok(ucks.length >= 1, "no ucks discovered -- this guard would pass vacuously");

  const over = [];
  const uninstalled = [];
  for (const name of ucks) {
    const dir = path.join(ROOT, name);
    let mod;
    try {
      mod = await import(path.join(dir, "index.js"));
    } catch (e) {
      // The same exemption `f uck check` makes: a uck that declares deps and has
      // no node_modules is un-installed, not invalid, and importing it reports a
      // module path instead of a contract violation. The guard refuses to call
      // that a pass: the census names every skipped uck and asserts none of them
      // carries a literal desc wider than the limit, so the skip cannot hide the
      // very defect this file exists to catch.
      if (depsDeclared(dir) && !hasNodeModules(dir)) {
        uninstalled.push(name);
        checkLiteralDesc(dir, name, over);
        continue;
      }
      over.push(`${name}: import failed: ${String(e?.message ?? e).split("\n")[0]}`);
      continue;
    }
    const register = mod.default?.register ?? mod.register;
    assert.equal(typeof register, "function", `${name}: register() is not exported`);
    const u = register({ fVersion: "0.0.0-test", self: name });
    // A uck may register a list; measure each entry, as the checker does.
    for (const one of Array.isArray(u) ? u : [u]) {
      assert.ok(one && typeof one.desc === "string" && one.desc, `${name}: missing desc`);
      if (one.desc.includes("\n")) over.push(`${name}: desc contains a newline`);
      if (one.desc.length > LIMIT) {
        over.push(`${name}: desc ${one.desc.length} > ${LIMIT} chars`);
      }
    }
  }

  if (uninstalled.length) {
    process.stderr.write(
      `desc-limit: ${uninstalled.length} uck(s) measured from source, not register(), ` +
        `deps not installed (npm install --prefix <uck>): ${uninstalled.join(", ")}\n`
    );
  }

  assert.deepEqual(over, [], `descs over the limit:\n  ${over.join("\n  ")}`);
});

function depsDeclared(dir) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    return Object.keys(pkg.dependencies ?? {}).length > 0;
  } catch {
    return false;
  }
}

function hasNodeModules(dir) {
  try {
    return readdirSync(path.join(dir, "node_modules")).length > 0;
  } catch {
    return false;
  }
}

/** The fallback measure for an uck that cannot be imported: its desc literal. */
function checkLiteralDesc(dir, name, over) {
  const src = readFileSync(path.join(dir, "index.js"), "utf8");
  for (const m of src.matchAll(/desc:\s*"((?:[^"\\]|\\.)*)"/g)) {
    if (m[1].length > LIMIT) over.push(`${name}: desc ${m[1].length} > ${LIMIT} chars (source)`);
  }
}

test("ha's desc still names what the uck does", () => {
  // Shortening to fit the limit must not cost the reader the command's identity.
  // A desc trimmed to "Home Assistant helper" would pass the width guard while
  // telling nobody that states, service calls and history live here.
  const src = readFileSync(path.join(ROOT, "ha", "index.js"), "utf8");
  const m = src.match(/desc:\s*"((?:[^"\\]|\\.)*)"/);
  assert.ok(m, "ha: no desc literal found -- if the shape moved, fix this guard, do not delete it");
  const desc = m[1];
  assert.ok(desc.length <= LIMIT, `ha desc ${desc.length} > ${LIMIT}`);
  for (const term of ["Home Assistant", "states", "service", "automations", "creds"]) {
    assert.ok(desc.toLowerCase().includes(term.toLowerCase()), `ha desc dropped '${term}'`);
  }
});
