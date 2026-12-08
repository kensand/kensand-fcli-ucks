// Regression gate for the `item new` / `item add` --title guard.
//
// THE BUG THIS EXISTS FOR. The guard read `a.value("title")`, but `title` is NOT a
// member of OUR_VALUE_FLAGS — it is forwarded verbatim on the raw path — so parse()
// never gives it a value and that read was dead code. Only the /--title(\s|$)/
// regex branch could ever fire, which meant the guard checked PRESENCE of the token
// while pretending to check that a value was supplied. Two observable consequences,
// both measured on the broken build:
//
//   1. `f orca item new --title --done-means x`  -> the uck waves it through and
//      forwards `--title --done-means x`; the error the operator reads is upstream
//      orca's "--title requires a value; it was passed with none." (exit 1). The uck
//      advertises a flag it cannot validate, so the failure arrives from the wrong
//      layer, with the wrong exit code (1, not the uck's 2 for a usage error).
//   2. `f orca item new --done-means x` (no title at all) -> also waved through, and
//      upstream answers "Missing required --title" (exit 1). Same wrong-layer class.
//
// WHY ASSERT ARGV AND EXIT CODE, NOT PRINTED TEXT. The signature of this bug is
// WHICH LAYER REFUSED. A usage error from this uck exits 2 and produces NO argv at
// all; a refusal from upstream exits 1 after the CLI was invoked. So "was the CLI
// reached, and with what argv" is the only assertion that distinguishes a working
// guard from a dead one — asserting this uck's own message text would pass on code
// that never prints it. Same recorder trick as parse.test.mjs / value-flags.test.mjs:
// the file lives outside the uck dir in tmp because the uck resolves
// $ORCA_CLI_COMMAND at module-load time.
//
// Run: node --test orca/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(here, "..", "index.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-orca-item-new-"));
const recorder = path.join(tmp, "orca");
fs.writeFileSync(
  recorder,
  '#!/bin/sh\nprintf "%s\\n" "$@" > "$ORCA_TEST_ARGV"\nexit 0\n',
  { mode: 0o755 },
);

function argvFor(runArgs) {
  const out = path.join(tmp, "argv.txt");
  fs.rmSync(out, { force: true });
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { register } = await import(${JSON.stringify(INDEX)});
    const u = register({});
    const args = ${JSON.stringify(runArgs)};
    // Same call shape as parse.test.mjs and value-flags.test.mjs: the raw array is
    // authoritative (run() reads rawArgv first), { _: args } is only the fallback.
    try { await u.run(args, { _: args }, {}); } catch (e) {}
  `], { encoding: "utf8", env: { ...process.env, ORCA_CLI_COMMAND: recorder, ORCA_TEST_ARGV: out } });
  return {
    argv: fs.existsSync(out) ? fs.readFileSync(out, "utf8").split("\n").filter((s) => s !== "") : [],
    status: r.status,
    stderr: r.stderr,
  };
}

// ---- RED ON THE BROKEN BUILD ----
// A bare `--title` with no value token is NOT a title. The uck must refuse it as a
// usage error (exit 2, no argv) instead of forwarding a flag upstream will reject.
test("item new refuses a valueless --title instead of forwarding it", () => {
  const { argv, status, stderr } = argvFor(["item", "new", "--title", "--done-means", "x"]);
  assert.equal(status, 2, `exit=${status} (1 means the refusal came from upstream, not this uck); argv=${JSON.stringify(argv)}`);
  assert.deepEqual(argv, [], `a valueless --title reached the CLI: ${JSON.stringify(argv)}`);
  assert.match(stderr, /needs --title/);
});

// Same refusal must hold when --title is the final token, where there is no
// following flag to make the mistake obvious.
test("item new refuses --title as the last token", () => {
  const { argv, status, stderr } = argvFor(["item", "new", "--title"]);
  assert.equal(status, 2, `exit=${status}; argv=${JSON.stringify(argv)}`);
  assert.deepEqual(argv, [], `a valueless --title reached the CLI: ${JSON.stringify(argv)}`);
  assert.match(stderr, /needs --title/);
});

// No --title at all must be refused by this uck, not discovered by upstream.
test("item new with no --title is refused before the CLI is reached", () => {
  const { argv, status, stderr } = argvFor(["item", "new", "--done-means", "x"]);
  assert.equal(status, 2, `exit=${status}; argv=${JSON.stringify(argv)}`);
  assert.deepEqual(argv, [], `an item add with no title reached the CLI: ${JSON.stringify(argv)}`);
  assert.match(stderr, /needs --title/);
});

// ---- GREEN MUST STAY GREEN (the guard must not become a straitjacket) ----
// `title` must NOT be added to OUR_VALUE_FLAGS: `item add` is a raw passthrough and
// consuming --title's value would rewrite an argv this uck does not own. These tests
// pin the forwarding contract the fix must preserve. Each "accepted" shape here was
// confirmed against the real CLI, not assumed: `--title=x` and `--title -file` are
// both accepted upstream, so a guard keyed on a space-separated value only (which is
// what a.has/a.value would force) would newly reject them.
test("item new still forwards a well-formed --title untouched", () => {
  const a = argvFor(["item", "new", "--title", "Fix the widget", "--done-means", "tests pass"]);
  assert.equal(a.status, 0, `exit=${a.status}; stderr=${a.stderr.trim()}`);
  assert.deepEqual(
    a.argv,
    ["bot", "item", "add", "--title", "Fix the widget", "--done-means", "tests pass"],
    `argv=${JSON.stringify(a.argv)}`,
  );

  // Upstream accepts the inline `--title=x` form (measured: it clears flag parsing and
  // stops at the auth wall). A guard that only understands `--title <space> value`
  // would refuse a legal call.
  const b = argvFor(["item", "new", "--title=Inline form"]);
  assert.equal(b.status, 0, `exit=${b.status} (inline --title= is valid upstream); stderr=${b.stderr.trim()}`);
  assert.deepEqual(b.argv, ["bot", "item", "add", "--title=Inline form"], `argv=${JSON.stringify(b.argv)}`);

  // A single short-dash token IS a value upstream (`--title -file`, `--title -`).
  const c = argvFor(["item", "new", "--title", "-file"]);
  assert.equal(c.status, 0, `exit=${c.status}; stderr=${c.stderr.trim()}`);
  assert.deepEqual(c.argv, ["bot", "item", "add", "--title", "-file"], `argv=${JSON.stringify(c.argv)}`);
});

// The one shape that must be refused is --title followed by ANOTHER long flag: that
// is upstream's own "--title requires a value" case, and the bug this PR exists for.
// Distinguishing it from the short-dash case above is the whole job of the predicate.
test("item new refuses --title followed by another long flag", () => {
  const { argv, status, stderr } = argvFor(["item", "new", "--title", "--weird-but-looks-like-a-value"]);
  assert.equal(status, 2, `exit=${status}; argv=${JSON.stringify(argv)}`);
  assert.deepEqual(argv, [], `--title with no value reached the CLI: ${JSON.stringify(argv)}`);
  assert.match(stderr, /needs --title/);
});

// `item add` is the same branch; pin that the guard applies there too.
test("item add shares the guard", () => {
  const bad = argvFor(["item", "add", "--title", "--description", "md"]);
  assert.equal(bad.status, 2, `exit=${bad.status}; argv=${JSON.stringify(bad.argv)}`);
  assert.deepEqual(bad.argv, [], `valueless --title forwarded on the add path: ${JSON.stringify(bad.argv)}`);

  const good = argvFor(["item", "add", "--title", "ok"]);
  assert.deepEqual(good.argv, ["bot", "item", "add", "--title", "ok"], `argv=${JSON.stringify(good.argv)}`);
});

// ---- THE STRUCTURAL INVARIANT ----
// Behaviour tests above can be satisfied by a guard that happens to work; this one
// keeps the DEAD READ from coming back. `title` is a raw-path flag, so `a.value
// ("title")` is undefined by construction — any future guard that reads it this way
// is unsatisfiable. Assert the absence of the dead pattern, and assert `title` stays
// OUT of the consumable set so nobody "fixes" the guard by widening what we eat.
const src = fs.readFileSync(INDEX, "utf8");
const declared = [...src.matchAll(/const OUR_VALUE_FLAGS = new Set\(\[([^\]]*)\]\)/g)][0][1]
  .split(",")
  .map((s) => s.replace(/["\s]/g, ""))
  .filter(Boolean);

// Assertions about SOURCE SHAPE must not read prose. This guard's comment quotes the
// very patterns it forbids (`a.value("title")`, `/--title(\s|$)/`) as evidence, so
// matching the raw file can never distinguish a live defect from a paragraph
// describing one. Assert against code with comments removed.
const code = src
  .split("\n")
  .filter((l) => !/^\s*\/\//.test(l))
  .join("\n");

test("the item new guard tests title presence on the token stream, not via a dead read", () => {
  // One guard site; it must decide from the tokens it forwards.
  const guard = code.match(/if \(!flagHasValue\(body, "title"\)\)/g) || [];
  assert.equal(guard.length, 1, `expected exactly one title guard using flagHasValue, found ${guard.length}`);
  // The dead read must not come back, in either spelling. `has` is included because it
  // is defined as `vals[n] !== undefined` — for a raw-path flag it is exactly as dead
  // as `value`, so "use has() instead" is not a fix and must not be re-applied as one.
  assert.ok(
    !/a\.(?:value|has)\(\s*"title"\s*\)/.test(code),
    'a.value("title") and a.has("title") are both dead in code: title is a raw-path flag, so parse() never assigns it a value',
  );
  // The old regex validated the TOKEN, not the value, and so matched a bare `--title`.
  assert.ok(
    !code.includes("/--title("),
    "a /--title... token regex is back: it matches a valueless --title, which is the shipped bug",
  );
});

// Pin the helper's acceptance set as DATA, against shapes measured from the real CLI,
// so a future "simplification" that breaks a legal form fails here instead of in an
// operator's hand. Auth errors are proof a value was accepted: upstream validates
// flags before it checks who is calling.
const cases = [
  [["--title", "Fix the widget"], true],
  [["--title", "Real", "multi", "word"], true],
  [["--title=x"], true], // upstream: accepted
  [["--title=", "x"], false], // upstream: "Missing required --title"
  [["--title", "-file"], true], // upstream: accepted as a value
  [["--title", "-"], true], // upstream: consumed as a value (the next flag then errors)
  [["--title", "-x"], true],
  [["--title", "--done-means", "x"], false], // upstream: "--title requires a value"
  [["--title", "--weird-but-looks-like-a-value"], false],
  [["--title"], false],
  [["--done-means", "x"], false],
  [[], false],
  [["--description", "md=x", "--title", "T"], true], // `=` inside an unrelated value
  [["--description", "md", "--title=Inline"], true],
];
test("title guard accepts exactly the shapes upstream accepts", () => {
  for (const [tokens, want] of cases) {
    const { argv, status } = argvFor(["item", "new", ...tokens]);
    if (want) {
      assert.equal(status, 0, `exit=${status} for a valid title form ${JSON.stringify(tokens)}; argv=${JSON.stringify(argv)}`);
      assert.deepEqual(argv, ["bot", "item", "add", ...tokens], `argv=${JSON.stringify(argv)}`);
    } else {
      assert.equal(status, 2, `exit=${status} for an invalid title form ${JSON.stringify(tokens)}; argv=${JSON.stringify(argv)}`);
      assert.deepEqual(argv, [], `an unsatisfied --title reached the CLI: ${JSON.stringify(argv)}`);
    }
  }
});

test("title stays out of OUR_VALUE_FLAGS", () => {
  assert.ok(
    !declared.includes("title"),
    `title is in OUR_VALUE_FLAGS (${declared.join(", ")}): consuming it on the raw item add path rewrites an argv this uck does not own`,
  );
});
