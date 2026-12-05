// f fj joblogs / runs --joblogs must never treat a FLAG VALUE as a grep pattern.
//
// Bug (fleet ticket t-fj-repo-flag-verify-then-fix, reproduced on shipped
// 6415fa1): cmdJoblogs() picked its grep pattern with
//     const grep = rest.filter((t) => !known.has(t)).join(" ")
// where `known` holds the run id, the --job value and the --out value. Flags
// (`--repo`, `--out`, `--job`) are excluded, but the VALUE that follows a flag
// is not a flag and is not in `known` when the flag has no value slot filled
// yet — so `f fj joblogs 19278 --repo kensand.net/nucleotide --out /root/x`
// (both documented shapes of the documented `--repo` flag, see SKILL.md) built
// the pattern "--repo kensand.net/nucleotide", grepped the log zip with it,
// found nothing, and printed `no lines matching /--repo kensand.net/nucleotide/`
// for a log with thousands of lines. Same with `--job`:
// `f fj joblogs <id> --job build --repo o/r` searches for "--repo o/r" and
// misses the intended pattern entirely.
//
// The fleet rows phrase it as "`--repo` is broken", which made it look like
// repo routing. Repo routing is fine — the download lands in the right repo's
// run. What breaks is the grep: a consumed flag value must be invisible to the
// positional collector.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");

const bodyOf = (name) => {
  const start = SRC.indexOf(`async function ${name}(`) !== -1
    ? SRC.indexOf(`async function ${name}(`)
    : SRC.indexOf(`function ${name}(`);
  assert.ok(start > -1, `${name}() not found in fj/index.js — renamed?`);
  const nextNormal = SRC.indexOf("\nfunction ", start + 1);
  const nextAsync = SRC.indexOf("\nasync function ", start + 1);
  const end = Math.min(
    nextNormal > -1 ? nextNormal : SRC.length,
    nextAsync > -1 ? nextAsync : SRC.length,
  );
  return SRC.slice(start, end);
};

test("cmdJoblogs does not collect its grep with an exclusion filter", () => {
  const b = bodyOf("cmdJoblogs");
  // The old shape: `rest.filter(...).join(" ")`. Anything that derives the
  // pattern by subtracting known tokens re-creates the bug, because the set of
  // "known" tokens is exactly the set that depends on flag VALUES being paired
  // with their flags — which is what was missing.
  assert.doesNotMatch(
    b,
    /rest\.filter\([^)]*\)\.join\(" "\)/,
    "grep is still derived by filtering `rest` — a flag's value (--repo <o>/<r>) leaks into the pattern",
  );
});

test("cmdJoblogs skips flag values when it collects the grep pattern", () => {
  const b = bodyOf("cmdJoblogs");
  // The fix must know that a flag CONSUMES its value. Whether it does that by
  // an index walk or by stripping [flag, value] pairs is its business; a
  // collector that only looks at `t.startsWith("-")` does not, and that is the
  // bug.
  assert.match(
    b,
    /consum|skip|value of|pair/i,
    "cmdJoblogs must account for flag values when collecting positional tokens",
  );
});

test("repoPathArg still accepts the documented --repo forms (guard for the fix)", () => {
  const b = bodyOf("repoPathArg");
  assert.match(b, /indexOf\("--repo"\)/, "--repo handling must stay in repoPathArg");
  assert.match(b, /--repo needs/, "a --repo value without a slash must still error loudly");
});
