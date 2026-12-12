// Nobody may ask "does this credential exist?" with a bare `f creds get`.
//
// WHY THIS FILE EXISTS. A redacted `f creds get` used to print a fixed placeholder on
// stdout and exit 0. It now prints NOTHING and exits non-zero (5 redacted; 1 absent,
// locked, 4 degraded already). Both properties were load-bearing for two callers in
// this bucket, and BOTH read the exit code as an existence verdict:
//
//   pi-models/index.js   status:  execSync(`f creds get $CRED`) inside try/catch,
//                                  catch => "missing"
//   doctor/index.js      creds-redaction gate: probed bare `get` and asserted
//                                  "prints the placeholder ... and exit 0"
//
// On a box with the new creds contract, a PRESENT and healthy credential exits 5, so
// the pi-models status line reads "missing" for a credential that is there. Measured,
// not theorised, by running the probe both ways against the two builds:
//
//   pristine creds (placeholder, exit 0): get rc=0 -> probe "set"   has rc=0 -> "set"
//   PR #19 creds   (silent,    exit 5):  get rc=5 -> probe "missing"  has rc=0 -> "set"
//
// `f creds has` answers the question actually being asked: 0 exists, 1 absent, and it
// prints only name + source, so it cannot leak a value either.
//
// These guards are STATIC on purpose. The bucket cannot depend on the exit-code
// contract of whichever creds build happens to be installed (0.4.x still redacts with
// exit 0, PR #19 exits 5), so the check is "does this source still use a value command
// as an existence test" -- which holds regardless of which creds build is live. That
// is also why nothing here shells out to `f creds` at all.
//
// MUTATION: deleting the `has` call in pi-models, or reintroducing a bare
// `["creds","get",n]` existence probe in doctor, turns the matching assertion RED. A
// mutant that only changes a comment stays GREEN -- correct, comments are not behaviour.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");

const read = (rel) => {
  const p = path.join(ROOT, rel);
  assert.ok(existsSync(p), `${rel} is gone -- if this uck moved, update this guard rather than deleting it`);
  return readFileSync(p, "utf8");
};

/** Strip // line comments so a guard documents behaviour, never prose. */
const code = (src) => src.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

test("pi-models asks existence with `creds has`, never a bare `creds get`", () => {
  const src = code(read("pi-models/index.js"));

  // The existence probe must be `has`.
  assert.match(
    src,
    /f creds has /,
    "pi-models status must ask existence with `f creds has <name>` (rc 0 exists / 1 absent)",
  );
  assert.doesNotMatch(
    src,
    /f creds get \$\{CRED\}`,\s*\{\s*stdio/,
    "pi-models must NOT probe existence with a bare `f creds get`: a redacted read exits " +
      "non-zero (5), which the try/catch reads as MISSING for a credential that exists",
  );

  // The one legitimate `get` is the value read, and it must stay explicit.
  const gets = src.match(/f creds get [^\n]*/g) || [];
  for (const g of gets) {
    assert.match(g, /--secrets/, `bare value read without --secrets: "${g}"`);
  }
});

test("doctor's creds-redaction gate does not assume a bare get exits 0", () => {
  const src = code(read("doctor/index.js"));

  // The gate must consult the existence verb, not infer existence from `get`.
  assert.match(
    src,
    /\[\s*"creds",\s*"has"\s*(,|\])/,
    "doctor's creds-redaction gate must cross-check with `f creds has <name>`; a bare " +
      "`get` is a value command and its exit code is not an existence verdict",
  );

  // It must still DETECT a leak, and this is asserted TWICE because the first form is
  // not enough. A mutant that replaced the leak detector's placeholder predicate with
  // `false` left the suite GREEN against a single /\\[redacted/ assertion: the string
  // still occurs in the `contradicted` filter and in prose, so "the literal appears in
  // the file" does not mean "the detector can fire". Pinning the NEGATIVE form
  // `!/^\\[redacted/.test(` counts alone proved too weak for the same reason -- the
  // remaining two are `!`-negated and catch the opposite case. So: require the exact
  // un-negated predicate AND require it inside a filter that feeds a row.
  const NEEDLE = "/^\\[redacted/.test(g.out)"; // the exact source text of the predicate
  const unNegated = src.split("\n").filter(
    (l) => l.includes(NEEDLE) && !l.trim().startsWith("//") && !l.includes(`!${NEEDLE}`),
  );
  assert.ok(
    unNegated.length >= 1,
    "doctor lost the UN-NEGATED placeholder predicate: a regression to the old exit-0 " +
      "contract prints `[redacted ...]` on stdout and nothing would catch it. (A lone " +
      "`/\\[redacted/` substring check is NOT enough -- the same literal appears inside " +
      "`contradicted` and in prose, so a neutered detector still satisfied it.)",
  );
  // And the detector must be WIRED to a row, not just present as dead code: the `leaked`
  // filter has to exist and its row has to be non-INFO (a silent INFO is how the old
  // gate stopped being an alarm).
  assert.match(
    src,
    /const leaked = got\.filter\(\s*\(g\) =>/,
    "doctor's `leaked` filter is gone or reshaped -- the placeholder predicate must feed " +
      "a RISK row, not sit unused",
  );
  assert.match(
    src,
    /if \(leaked\.length\)/,
    "doctor's leaked row is no longer conditional on `leaked.length`",
  );

  // The gate must still be REACHABILITY-ASSERTED: an empty probe set is a FAIL row,
  // never a silent pass (this rule predates the redaction change and must survive it).
  assert.match(
    src,
    /found no local cred names to probe/,
    "doctor's redaction gate lost its empty-target-list FAIL row; an empty probe set " +
      "prints byte-identical output to a gate that checked everything and found nothing",
  );
});

test("no caller in this bucket treats a bare `creds get` exit code as existence", () => {
  // Sweep every uck, not just the two that were found by hand. A guard that only
  // covers the defects already known is a guard that cannot find the next one.
  const offenders = [];
  for (const dir of ["creds", "doctor", "fj", "gh", "grafana", "grocy", "ha", "kuma",
    "mqtt", "orca", "pi-models", "pi-models", "search", "skills", "slop", "ssh",
    "vaultwarden", "web-access"]) {
    const rel = path.join(dir, "index.js");
    if (!existsSync(path.join(ROOT, rel))) continue;
    const src = code(read(rel));
    // `execSync(`f creds get X`)` / `run("f", ["creds","get",n])` whose result is
    // discarded (stdio ignore / no stdout read) is an existence probe by exit code.
    for (const m of src.matchAll(/f creds get \$\{[^}]+\}`,\s*\{\s*stdio:\s*"ignore"/g)) {
      offenders.push(`${rel}: ${m[0]}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "existence probed with a bare `f creds get` (exit-code-only). Ask with " +
      "`f creds has <name>` instead:\n" + offenders.join("\n"),
  );
});
