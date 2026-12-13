// A redacted credential read must not be usable as a value.
//
// WHAT HAPPENED, measured on this box at base 64bc803:
//
//   f gh --token "$(f creds get gh-fcli)" …   -> 401 Bad credentials
//   f creds get gh-fcli                       -> exit 0, "[redacted — pass --secrets to reveal]"
//
// The stub is 37 characters — a plausible token length — carries no marker that a
// shell substitution can pass through, and it arrives on stdout, the answer channel.
// The only inference a caller can make is that the credential itself is broken. That
// is how a worker came to report a healthy store as a revoked PAT. The same string
// survives `f creds get X | f creds set X` and becomes a live credential whose every
// consumer then dies on an em-dash (char code 8212).
//
// SCOPE, stated because the honest boundary matters. The producer of that stub is
// core's `f creds` — @fcli.dev/ucks 0.4.3, confirmed here by diffing the installed
// ~/.f/ucks/ucks/creds/index.js against fclidev/fcli-ucks at 186a4d1: byte-identical.
// Its fix is upstream (fclidev/fcli-ucks#19) and nothing in this repo can change it.
// A guard in THIS repo that asserted core's exit code would be RED on every box still
// running a released core, which is a guard inverted. What this bucket owns:
//
//   1. CONSUMERS. Every value read declares itself. A bare `f creds get` is what a
//      script reaches for when it wants a token, and upstream cannot fix a caller
//      here that pipes the resulting EMPTY string into a default and reports a healthy
//      credential as absent — same wrong verdict, different channel.
//   2. DOCS. Docs are what an agent reads before typing a command line. Describing
//      redaction is fine; modelling `--token "$(f creds get X)"` is the exact line
//      that produced the 401 above.
//   3. TERMINOLOGY, and this is the check that bites. `f doctor`'s creds-redaction
//      gate reports a risk when a cred RESOLVES on the store socket while the CLI hands
//      back something that is neither a secret nor the known placeholder. "resolves"
//      is therefore a matching token, not prose: a vault verdict worded "found" or
//      "exists" is invisible to the one tool a worker runs when a credential
//      misbehaves. Mutation-tested below — change the word and the guard goes RED.
//
// WHAT IS NOT HERE, and why, because an omission you cannot see is the same blindness
// this file is about. There is no test that RUNS `f vaultwarden get` and asserts an empty
// stdout with exit 5. Four harnesses for that were built and run here, and each fails for
// an environment reason a committed guard must not depend on:
//
//   (a) fake creds daemon on a unix socket, driven through the uck's own register().run():
//       works, reaches the branch, proves nothing about the CLI. It is an in-process unit
//       test of a function the real command does not call that way.
//   (b) the same through core's real CLI in a staged-bucket HOME: `f` clones a uck store
//       into a HOME that lacks one and, in this sandbox, times out past 240s doing it.
//   (c) the provider's own e2e pattern (mock Vaultwarden over 127.0.0.1): a `spawnSync`
//       child cannot complete an outbound fetch in this sandbox — AbortError after the
//       full timeout, zero hits on the server, reproduced 3/3, while the same child under
//       `spawn` gets HTTP 200. The repo's own runner uses `spawnSync`.
//   (d) core's test-only provider seam (F_CREDS_FAKE_PROVIDER): a redaction can only be
//       reached through the daemon socket, so it needs a daemon, so it is (b) again.
//
// The store is not reachable without a daemon, and the daemon is not reachable without
// `f` working in an isolated HOME, and `f` does not work in an isolated HOME here. That is
// the same wall vaultwarden/test/e2e.test.mjs documents with its CORE_F gate, which skips
// these rungs on a box without core's binary and prints the remedy.
//
// What replaces the missing run is structural, not a skip: the redaction branch is read as
// code and pinned on the four things that make it safe — empty stdout on that path, a
// non-zero exit, the word doctor matches, and the documented code 5. Check "a redacted read
// must not exit 0" goes RED under exactly the mutation that would resurrect the incident,
// and the other three go RED under theirs (the matrix is in the body). That is weaker than
// running the command, and it is stated as weaker rather than presented as equivalent.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverUcks } from "./lib/ucks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, "..");

const read = (rel) => {
  const p = path.join(ROOT, rel);
  assert.ok(existsSync(p), `${rel} is gone — if this moved, update this guard, do not delete it`);
  return readFileSync(p, "utf8");
};
/** Strip // line comments: a guard reads behaviour and call sites, never prose. */
const code = (src) => src.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

/* ------------------------------------------------------------------ 1: consumers */

test("no consumer reads a credential VALUE without saying so", () => {
  // The rule is about the CALLER'S INTENT, which is the only part upstream cannot fix.
  //   wanted a VALUE   -> must pass --secrets (a bare read now yields EMPTY stdout)
  //   wanted EXISTENCE -> must use `f creds has`, never the exit code of a `get`
  //
  // The existence half is not style, and it is not hypothetical. `f creds has` prints
  // `exists\t<name>` / `absent\t<name>` and its exit code means existence; `get`'s exit
  // code was changed once already (redaction 0 -> 5, fclidev/fcli-ucks#19) for reasons that
  // have nothing to do with whether a cred exists. A caller that read a `get` into a token
  // and then checked whether it was non-empty used to get the 37-character placeholder, and
  // a non-empty placeholder is a TRUTHY value — so every name in a store looked present.
  // That is the same wrong verdict as the 401 above, arriving from the other direction:
  // a healthy store read as broken, a broken read read as healthy.
  //
  // Only executable call sites are scanned: `code()` drops line comments, block-comment
  // lines are filtered out, and a backtick form must be a call rather than a quoted
  // description. That is not decoration — the first draft flagged eight sites, seven of
  // which were doc comments and error strings that merely quote the command.
  const offenders = [];
  const checked = [];
  for (const uck of discoverUcks(ROOT)) {
    const rel = `${uck}/index.js`;
    if (!existsSync(path.join(ROOT, rel))) continue;
    const src = code(read(rel));
    const lines = src
      .split("\n")
      // Block-comment prose is not a call site. Without this the scan flags a doc
      // comment that quotes `execFileSync("f", ["creds","get",…])` as if it were the
      // call — which is the same class of error as the prose matches this guard's first
      // draft made, one line further along.
      .filter((l) => !/^\s*(\*|\/\*)/.test(l));
    lines.forEach((line, i) => {
      const at = (what) => `${uck}:${i + 1}: ${line.trim().slice(0, 100)} -> ${what}`;

      // Backtick command form: only a real call counts.
      const call = /(?:execSync|execFileSync|spawnSync|spawn|exec)\s*\(\s*(`[^`]*\bf creds get[^`]*`)/;
      const hit = line.match(call);
      if (hit) {
        checked.push(at("shell call"));
        if (!/--secrets/.test(hit[1])) {
          offenders.push(
            /stdio:\s*["']ignore["']/.test(line)
              ? at("discards the value, so ask existence with `f creds has`")
              : at("value read without --secrets"),
          );
        }
        return;
      }

      // argv-array form. `get` is a value read by definition; `has`/`lookup` are not.
      const argv = line.match(/\[\s*"creds",\s*"(get|has|lookup)"([^\]]*)\]/);
      if (argv) {
        checked.push(at(`argv ${argv[1]}`));
        if (argv[1] === "get" && !argv[2].includes('"--secrets"')) {
          // The one legitimate bare `get` in this bucket is doctor's own redaction
          // probe: its whole job is to observe what a bare read prints and report it, so
          // --secrets would delete the thing measured. "bare" is therefore the marker
          // that the caller *wants* the un-secrets'd shape; every other argv `get` in
          // the bucket does carry --secrets (grafana's base-URL read is the counterexample
          // in this same file). The gate below requires that marker to appear inside a
          // redaction probe, so a bare `get` somewhere else stays RED.
          const isRedactionProbe =
            /redact/i.test(lines.slice(Math.max(0, i - 30), i + 1).join("\n")) &&
            /cmd:\s*"creds-redaction"/.test(src);
          if (!isRedactionProbe) offenders.push(at("value read without --secrets"));
          else checked.push(at("bare get inside the redaction probe (intended)"));
        }
        return;
      }

      // A line that BOTH reads a value and asks whether it exists. `f vaultwarden get`
      // deliberately carries the word "existence" in its own help text, so a plain regex
      // over all files flags correct code; restricting to `creds get` keeps the rule aimed
      // at the call it describes.
      if (/\bf creds get\b/.test(line) && /\b(exists|isset)\b/i.test(line)) {
        checked.push(at("existence from a read"));
        offenders.push(at("use `f creds has` — a read's exit code is not an existence answer"));
      }
    });
  }

  // GUARD THE GUARD. A scan that classifies no call sites is indistinguishable from a
  // clean repo, and a clean repo is exactly what this guard is supposed to be able to say
  // something ABOUT. The floor is what caught the sibling doc guard globbing a directory
  // above the repo; six sites are classified today (grafana's read, pi-models' read and its
  // existence verb, doctor's probe plus its redaction-probe exemption, vaultwarden's
  // --secrets read, ha's documented refusal).
  assert.ok(
    checked.length >= 5,
    `this guard classified only ${checked.length} credential call site(s). This bucket has ` +
      `real ones, so the scan patterns are stale and the verdict below proves nothing:\n${checked.join("\n")}`,
  );

  assert.deepEqual(
    offenders,
    [],
    "credential reads that do not declare what they want (value -> --secrets; " +
      "existence -> `f creds has`):\n" + offenders.join("\n"),
  );
});

/* --------------------------------------------------------------------- 2: docs */

test("no doc models a bare `get` being captured into a token position", () => {
  // The line an agent copies. `f gh --token "$(f creds get gh-fcli)"` is exactly what a
  // worker ran, and the placeholder landed in the Authorization header.
  const offenders = [];
  for (const file of markdownFiles(ROOT, 2)) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (!/\$\(\s*f (creds|vaultwarden) get[^)]*\)/.test(line)) return;
        if (/--secrets/.test(line)) return;
        // Safe-by-meaning, not by keyword-matching: a substitution is only dangerous if the
        // text around it does not say the result is EMPTY. Say that and the reader cannot
        // pipe it into a token position; this is the sentence this whole file is about.
        if (/\bempty\b|is nothing|prints? nothing|stays empty/i.test(line)) return;
        offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
  }
  assert.deepEqual(offenders, [], "a doc captures a bare `get` into a command substitution:\n" + offenders.join("\n"));
});

test("docs that describe redaction tell the reader what replaced it", () => {
  // MUTATION EVIDENCE: every doc assertion in this file started out dead. The first draft
  // globbed a directory derived from here/../.., which is the PARENT of the repo, so it
  // scanned no docs at all and passed on a repo full of stale ones. The checked.length
  // floor below is what caught it: it demanded evidence that the scan had reached real
  // files, and reported two where four had been expected. A doc guard that cannot see the
  // docs is the most dangerous kind: it is green by construction, and it argues to the next
  // reader that the real redaction warnings can be deleted as "out of date".
  //
  // Two SKILL.md pages told the reader that a bare `f creds get` prints a 37-character
  // placeholder and exits 0. That is what a released core (0.4.3, still what most boxes
  // run) does, but it is not what the fix upstream does: a redacted read prints NOTHING and
  // exits 5. Left alone they teach a reader to grep for a string that stops appearing the
  // moment core updates, and — worse — to pipe a `get` onward, which then yields "".
  // So the docs are the documentation half of this contract and move in the same commit as
  // the code that stops printing the placeholder.
  // The retired contract, however phrased: the old shape was a *string* on stdout, so any
  // doc that says redaction yields text, or exits 0, is describing it.
  const STALE = /\[redacted|prints?[^.\n]{0,30}placeholder|placeholder[^.\n]{0,30}print|exits? 0[^.\n]{0,40}(secret|cred|token)|redacts by default/i;
  const offenders = [];
  const checked = [];
  for (const file of markdownFiles(ROOT, 2)) {
    const rel = path.relative(ROOT, file);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/f (creds|vaultwarden) get/.test(line)) return;
      if (!STALE.test(line)) return;
      // The remedy must be within a few lines: a warning three screens away is not a warning.
      const near = lines.slice(Math.max(0, i - 6), i + 8).join("\n");
      checked.push(`${rel}:${i + 1}`);
      const tellsExitCode = /exit(s|ed| code)? 5|\*\*exits? 5\*\*|exits? non-zero|not zero/.test(near);
      const tellsEmpty = /(nothing|empty|not printed|no output)[^.\n]{0,40}stdout|stdout[^.\n]{0,40}(empty|nothing|stays empty|is empty)/i.test(near);
      const pointsAtHas = /f creds has/.test(near);
      if (!(tellsExitCode && tellsEmpty && pointsAtHas)) {
        offenders.push(
          `${rel}:${i + 1} says redaction prints a placeholder, but the nearby text does not ` +
            `say all of: exit 5 (${tellsExitCode ? "yes" : "NO"}), stdout is empty ` +
            `(${tellsEmpty ? "yes" : "NO"}), use \`f creds has\` for existence (${pointsAtHas ? "yes" : "NO"}):\n    ${line.trim().slice(0, 140)}`,
        );
      }
    });
  }
  // Floor measured against the tree at base 64bc803: two SKILL.md lines described the
  // retired shape. If the scan drops below that, it stopped reaching the docs — which is
  // how the first draft of this guard passed while globbing a directory ABOVE the repo.
  assert.ok(
    checked.length >= 2,
    `only ${checked.length} redaction-shaped doc line(s) found (${checked.join(", ")}). Two did at base, so a ` +
      "lower count means this scan is not reaching the docs — which is how the first draft of " +
      "this guard passed while scanning a directory above the repo.",
  );
  assert.deepEqual(
    offenders,
    [],
    "docs still describe the retired placeholder contract. Rewrite each to: a redacted `get` " +
      "prints NOTHING on stdout and exits 5; `--secrets` prints the value; `f creds has` tests " +
      "existence.\n" + offenders.join("\n"),
  );
});

function markdownFiles(root, depth, acc = []) {
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "test" || e.name.startsWith(".")) continue;
    const p = path.join(root, e.name);
    if (e.isDirectory()) {
      if (depth > 0) markdownFiles(p, depth - 1, acc);
    } else if (e.name.endsWith(".md")) acc.push(p);
  }
  return acc;
}

/* ---------------------------------------------------------- 3: the vocabulary */

test("a redacted vault verdict speaks doctor's language", () => {
  // `f doctor`'s creds-redaction gate (doctor/index.js) collects, per local cred name,
  // the CLI's stdout plus a socket verdict, and reports a RISK for any cred where
  // `sock === "resolves"` and stdout is neither the placeholder nor plausibly a secret.
  // A redacted read prints nothing, so that condition — and the row it produces —
  // depends entirely on the word "resolves" appearing where the gate looks for it.
  //
  // That makes this a load-bearing string, not style. Before this check, the vault's
  // verdict could be reworded to "found" or "exists" in one line and doctor would print
  // no row at all, which is indistinguishable from "checked, healthy". This is the only
  // direction of the redaction contract that this repo can actually verify: the core
  // side of it is fixed upstream, and a guard on core's exit code would be red on every
  // box running a released core (see the header).
  // MUTATION EVIDENCE for this test, measured here: rewording the verdict from
  // "'<name>' resolves" to "'<name>' found" makes it RED. Getting to that took two
  // failed drafts, both of which stayed GREEN under the same mutation and are worth
  // recording because they are how this kind of check usually goes quietly vacuous.
  //   (a) slicing the source region and grepping it: the comment block sitting inside
  //       the redaction arm contains the word "resolves", so the region always matched.
  //   (b) anchoring on the next `case`, which is not the next case in this switch — that
  //       slice spanned ~420 lines and reported 36 bogus stdout writes on correct code.
  // So this test reads the RUNTIME STRING and nothing else, and reads the code with
  // comments stripped.
  // MUTATION EVIDENCE for this test, measured here: rewording the verdict from
  // "'<name>' resolves" to "'<name>' found" makes it RED. Getting to that took two
  // failed drafts, both of which stayed GREEN under the same mutation and are worth
  // recording because they are how this kind of check usually goes quietly vacuous.
  //   (a) slicing the source region and grepping it: the comment block sitting inside
  //       the redaction arm contains the word "resolves", so the region always matched.
  //   (b) anchoring on the next `case`, which is not the next case in this switch — that
  //       slice spanned ~420 lines and reported 36 bogus stdout writes on correct code.
  // So this test reads the RUNTIME STRING and nothing else, and reads the code with
  // comments stripped.
  const src = read(path.join("vaultwarden", "index.js"));

  // The arm is extracted from a COMMENT-STRIPPED copy, and that single choice is what
  // makes the word check below mean anything. Three drafts stayed green while the verdict
  // was reworded from "resolves" to "found", because the comment block sitting *inside*
  // this arm explains that doctor matches on "resolves" — so anything that reads the
  // region, or its literals, with comments still in it finds the word and reports a
  // healthy file. Prose must never be able to satisfy a behavioural assertion.
  const LINES = code(src).split("\n");
  const at = (needle, from = 0) => {
    const n = LINES.findIndex((l, i) => i >= from && l.includes(needle));
    assert.ok(n >= 0, `executable code no longer contains ${JSON.stringify(needle)} — this guard's anchor is gone`);
    return n;
  };

  // BOUNDARY. The verdict is one `process.stderr.write(…)` over four concatenated template
  // literals, so the region is walked from the opening token to the closing `);`, and the
  // arm ends at the `break;` that leaves the case. Two other boundaries were tried and both
  // silently bounded the WRONG code — a `}` search and a "next `else {`" search each landed
  // on an unrelated stdin prompt ~100 lines earlier, and every assertion under them still
  // printed "healthy". A boundary that is quietly wrong is worse than no assertion.
  const getAt = at('case "get": {');
  const secretsAt = at('has("secrets")', getAt);
  assert.match(LINES[secretsAt], /process\.stdout\.write/, "the --secrets path is expected to be the one line that prints the value");
  const writeAt = at("process.stderr.write(", secretsAt);
  const arm = [];
  let after = writeAt;
  let closed = false;
  for (let n = writeAt; n < LINES.length; n++) {
    arm.push(LINES[n]);
    after = n;
    if (/^\s*\);\s*$/.test(LINES[n])) { closed = true; break; }
  }
  assert.ok(closed, "the verdict is no longer a write statement ending in `);` on its own line — the arm cannot be bounded");
  const tail = [];
  let broke = false;
  for (let n = after + 1; n < LINES.length; n++) {
    tail.push(LINES[n]);
    if (/^\s+break;\s*$/.test(LINES[n])) { broke = true; break; }
  }
  assert.ok(broke, "nothing ends the redaction path with `break;` — the arm cannot be bounded");
  assert.ok(
    arm.length >= 3 && arm.length <= 20,
    `bounded the verdict to ${arm.length} lines:\n${arm.map((l) => l.trim().slice(0, 90)).join("\n")}\nthat is not one write statement, so everything below reads an arbitrary region`,
  );

  // THE VERDICT TEXT: the string literals of the write, joined as the runtime joins them.
  const verdict = [...arm.join("\n").matchAll(/`((?:[^`\\]|\\.)*)`|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)]
    .map((m) => m[1] ?? m[2] ?? m[3])
    .join("");
  assert.ok(
    verdict.length > 60 && verdict.length < 1200,
    `collected ${verdict.length} bytes of string literal from the verdict — not a readable message, so the word checks below are reading nothing`,
  );

  // THE LOAD-BEARING WORD. `f doctor`'s creds-redaction gate keys its risk row on
  // "resolves" (doctor/index.js, `g.sock === "resolves"`), so removing it here makes
  // doctor report a healthy store while a redaction is in progress. MUTATED AND CHECKED:
  // rewording the verdict to "'<name>' found" turns this RED.
  assert.match(
    verdict,
    /\bresolves\b/,
    "the redacted verdict must say the credential RESOLVES: `f doctor`'s creds-redaction " +
      'gate keys its risk row on that word. Reword it and doctor goes silent on a redaction.',
  );
  assert.match(verdict, /--secrets/, "the verdict must name the flag that reveals the value");
  assert.match(verdict, /NOT revoked/i, "the verdict must say a redaction is not a revoked credential");

  // THE CHANNEL. Nothing between the --secrets line and the end of the arm may touch
  // stdout: that window IS the redaction path, and stdout is the channel `$(…)` consumes.
  const gap = LINES.slice(secretsAt + 1, after).filter((l) => /process\.stdout\.write/.test(l));
  assert.equal(
    gap.length,
    0,
    "stdout is written on the redaction path — a redacted read must leave stdout empty:\n" + gap.map((l) => l.trim().slice(0, 100)).join("\n"),
  );
  // Exactly one stdout write in the window (the --secrets line). A second one is the
  // placeholder coming back, and the check above cannot see it because it starts after it.
  const writes = LINES.slice(secretsAt, after).filter((l) => /process\.stdout\.write/.test(l));
  assert.equal(
    writes.length,
    1,
    `expected one stdout write in the get/redaction window (the --secrets path), found ${writes.length}:\n${writes.map((l) => l.trim().slice(0, 90)).join("\n")}`,
  );

  // THE CODE. Asserted inside this window, not somewhere in the file.
  const exitLine = tail.find((l) => /process\.exitCode|process\.exit\(/.test(l));
  assert.ok(exitLine, "nothing sets an exit code after the redaction verdict — a redacted read would exit 0");
  assert.match(exitLine, /REDACTED_EXIT/, `a redacted read must exit REDACTED_EXIT, not \`${exitLine.trim().slice(0, 80)}\``);

  // The number itself, and the fact that it is documented. 5 is what fclidev/fcli-ucks#19
  // chose for the same verdict in core, so one `if [ $? -eq 5 ]` means "redacted" at both
  // layers; 1 already means "no such cred" and 3 "locked". Mutating the constant to 7 turns
  // this RED while the checks above stay green — the only way to learn they are separate.
  assert.match(src, /const REDACTED_EXIT = 5;/, "REDACTED_EXIT must stay 5 — core uses 5 for the same verdict");
  assert.ok(
    src.split("\n").some((l) => /exit 5, EMPTY stdout/.test(l)),
    "the usage text no longer documents 'exit 5, EMPTY stdout'. A caller reads the help, not " +
      "the source, so an undocumented exit code is an undocumented exit code.",
  );

  // GUARD THE GUARD: doctor must still read the word asserted above. If its gate is
  // deleted or reworded, that assertion pins a token nobody looks at, and the honest fix
  // is to change BOTH sides in one commit — never to keep one and quietly drop the other.
  const doctor = read(path.join("doctor", "index.js"));
  assert.match(
    doctor,
    /g\.sock === "resolves"/,
    "doctor/index.js no longer compares the socket verdict to \"resolves\", so the word " +
      "pinned above is a dead string: either the gate moved (update both sides together) " +
      "or it was removed (then delete this check with it, do not leave it green).",
  );
  assert.match(doctor, /cmd:\s*"creds-redaction"/, "doctor/index.js has no creds-redaction gate any more");
});
