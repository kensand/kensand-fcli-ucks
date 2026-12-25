// Regression gate for the `item cancel` REASON boundary (issue #19).
//
// THE DEFECT THIS EXISTS FOR, IN BOTH DIRECTIONS. The old guard was
//   if (!a.value("reason")) usageErr("item cancel needs --reason <text> ...")
// Measured on the old build (recorder argv + exit code):
//
//   f orca item cancel 5 --reason ''                 -> exit 2, "needs --reason <text>"
//       The caller HAD passed --reason; the message blamed the flag they passed.
//       On orca 1.4.299 the CLI itself ships `reason: ""` and the SERVER rejects it
//       two layers later with "Canceling needs a reason: --reason '...'" — again
//       naming the flag they just passed. Exit 1 + wrong message is the wrong layer.
//   f orca item cancel 5 --reason=                   -> exit 2, same misleading message.
//   f orca item cancel 5 --reason-file /tmp/reason.txt -> exit 2, "needs --reason <text>"
//       A CORRECTLY-supplied --reason-file was REFUSED by this uck: the guard knew
//       only --reason, so no --reason-file call could ever reach the CLI.
//   f orca item cancel 5 --reason-file /dev/null     -> exit 2, same.
//   f orca item cancel 5 --reason-file               -> exit 2, same.
//   f orca item cancel 5 --reason x --reason-file f  -> exit 0 (both forwarded; the
//       CLI answers "Use either --reason or --reason-file, not both" at exit 1).
//   f orca item cancel 5 --reason ' '                -> exit 0 (whitespace is a value).
//
// Measured on the real CLI 1.4.299 (auth wall is downstream of flag parsing, so
// reaching it proves the value was accepted):
//   --reason 'x' / ' '            accepted (reaches "Only a bot writes items")
//   --reason ''                   SERVER: "Canceling needs a reason: --reason '...'"
//   --reason=                     SERVER: same
//   --reason (no value token)     "--reason requires a value; it was passed with none."
//   --reason-file <non-empty>     accepted
//   --reason-file <empty>         SERVER: "Canceling needs a reason: --reason '...'"
//   --reason-file (no value token) "--reason-file requires a value; it was passed with none."
//   --reason x --reason-file f    "Use either --reason or --reason-file, not both"
//
// So the boundary this uck owns (usage error, exit 2, NO argv):
//   * --reason present with an EMPTY value (`''`, `--reason=`) -> exit 2 naming
//     --reason and the empty value, so the server's misleading text is unreachable.
//   * neither --reason nor --reason-file -> exit 2 naming both accepted sources.
//   * either source present -> forwarded VERBATIM (back-compat). --reason-file is
//     forwarded whether or not the file is empty: its content is the CLI/server's
//     call (measured above: an empty file is already rejected there, with the same
//     server message). Both together are forwarded so upstream's "not both" survives.
//
// The recorder trick: assert the ARGV the wrapped CLI actually receives, never the
// text this uck prints, plus the exit code (2 = this uck's usage error; 0 = the
// recorder ran, i.e. the call was forwarded). Same pattern as value-flags.test.mjs.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-orca-cancel-reason-"));
const recorder = path.join(tmp, "orca");
fs.writeFileSync(
  recorder,
  '#!/bin/sh\nprintf "%s\\n" "$@" > "$ORCA_TEST_ARGV"\nexit 0\n',
  { mode: 0o755 },
);
const emptyFile = path.join(tmp, "empty.txt");
fs.writeFileSync(emptyFile, "");
const reasonFile = path.join(tmp, "reason.txt");
fs.writeFileSync(reasonFile, "closed by owner\n");

function argvFor(runArgs) {
  const out = path.join(tmp, "argv.txt");
  fs.rmSync(out, { force: true });
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { register } = await import(${JSON.stringify(INDEX)});
    const u = register({});
    const args = ${JSON.stringify(runArgs)};
    try { await u.run(args, { _: args }, {}); } catch (e) {}
  `], { encoding: "utf8", env: { ...process.env, ORCA_CLI_COMMAND: recorder, ORCA_TEST_ARGV: out } });
  return {
    argv: fs.existsSync(out) ? fs.readFileSync(out, "utf8").split("\n").filter((s) => s !== "") : [],
    status: r.status,
    stderr: r.stderr,
  };
}

// ---- RED ON THE OLD BUILD: the empty --reason boundary ----
// `--reason ''` is a value token carrying the EMPTY string. The old guard read
// a.value("reason") === "" -> falsy -> usageErr("needs --reason"). It DID refuse
// (exit 2), but told the caller to supply the flag they had just passed. The fix
// keeps exit 2 and replaces the message: the reason the call is refused is that the
// VALUE IS EMPTY, not that the flag is missing.
test("item cancel refuses an EMPTY --reason, naming the empty value (exit 2, no argv)", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel", "5", "--reason", ""]);
  assert.equal(status, 2, `exit=${status}; argv=${JSON.stringify(argv)}`);
  assert.deepEqual(argv, [], `an empty --reason reached the CLI: ${JSON.stringify(argv)}`);
  assert.match(stderr, /non-empty/);
  assert.match(stderr, /--reason/);
  // The old misleading text must not come back: it told the caller to pass
  // --reason after they had already passed it.
  assert.ok(!/needs --reason <text>/.test(stderr), `still blames a supplied flag: ${stderr.trim()}`);
});

// The inline empty form `--reason=` is the same boundary: a.value() cannot even see
// it (parse() only records the space-separated form), so the old guard let it through
// to the server's "Canceling needs a reason: --reason '...'". Now it is ours.
test("item cancel refuses the inline empty --reason= form (exit 2, no argv)", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel", "5", "--reason="]);
  assert.equal(status, 2, `exit=${status}; argv=${JSON.stringify(argv)}`);
  assert.deepEqual(argv, [], `--reason= reached the CLI: ${JSON.stringify(argv)}`);
  assert.match(stderr, /non-empty/);
});

// ---- RED ON THE OLD BUILD: --reason-file was refused outright ----
// The old guard knew only --reason, so EVERY --reason-file call was a usage error
// (exit 2, no argv) — even a perfectly good one. That is the back-compat half.
test("item cancel forwards --reason-file with a real file untouched", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel", "5", "--reason-file", reasonFile]);
  assert.equal(status, 0, `exit=${status}; stderr=${stderr.trim()}`);
  assert.deepEqual(
    argv,
    ["bot", "item", "cancel", "5", "--reason-file", reasonFile],
    `argv=${JSON.stringify(argv)}`,
  );
});

// An empty --reason-file is forwarded: the CONTENT is the CLI/server's call (measured:
// orca 1.4.299 rejects an empty file with the same server message), and reading the
// file here would be a second, race-prone owner of that verdict.
test("item cancel forwards --reason-file pointing at an empty file (content is upstream's call)", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel", "5", "--reason-file", emptyFile]);
  assert.equal(status, 0, `exit=${status}; stderr=${stderr.trim()}`);
  assert.deepEqual(argv, ["bot", "item", "cancel", "5", "--reason-file", emptyFile], `argv=${JSON.stringify(argv)}`);
});

// --reason-file is forwarded VERBATIM, so it must never enter OUR_VALUE_FLAGS:
// consuming its value token would rewrite an argv this uck does not own (same rule
// as title/done-means/description/text in value-flags.test.mjs).
test("--reason-file stays out of OUR_VALUE_FLAGS", () => {
  const src = fs.readFileSync(INDEX, "utf8");
  const code = src.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const declared = [...code.matchAll(/const OUR_VALUE_FLAGS = new Set\(\[([^\]]*)\]\)/g)][0][1]
    .split(",")
    .map((s) => s.replace(/["\s]/g, ""))
    .filter(Boolean);
  assert.ok(!declared.includes("reason-file"), `reason-file is in OUR_VALUE_FLAGS (${declared.join(", ")})`);
});

// ---- GREEN MUST STAY GREEN ----
test("item cancel with a non-empty --reason is forwarded untouched", () => {
  const spaced = argvFor(["item", "cancel", "5", "--reason", "dropped: superseded by #12"]);
  assert.equal(spaced.status, 0, `exit=${spaced.status}; stderr=${spaced.stderr.trim()}`);
  assert.deepEqual(
    spaced.argv,
    ["bot", "item", "cancel", "5", "--reason", "dropped: superseded by #12"],
    `argv=${JSON.stringify(spaced.argv)}`,
  );

  // Inline non-empty `--reason=x` is accepted upstream (measured: clears flag parsing
  // and reaches the auth wall) and must stay accepted.
  const inline = argvFor(["item", "cancel", "5", "--reason=x"]);
  assert.equal(inline.status, 0, `inline --reason=x: exit=${inline.status}; stderr=${inline.stderr.trim()}`);
  assert.deepEqual(inline.argv, ["bot", "item", "cancel", "5", "--reason=x"], `argv=${JSON.stringify(inline.argv)}`);

  // Whitespace is a value upstream (`--reason ' '` reaches the auth wall), so this uck
  // must NOT reject it: only a truly empty value is the boundary.
  const ws = argvFor(["item", "cancel", "5", "--reason", " "]);
  assert.equal(ws.status, 0, `whitespace reason: exit=${ws.status}; stderr=${ws.stderr.trim()}`);
  assert.deepEqual(ws.argv, ["bot", "item", "cancel", "5", "--reason", " "], `argv=${JSON.stringify(ws.argv)}`);
});

// `--reason x --reason-file f` together: upstream owns the conflict ("Use either
// --reason or --reason-file, not both", exit 1). Forward, do not invent a refusal.
test("item cancel forwards both flags so upstream's 'not both' refusal survives", () => {
  const { argv, status } = argvFor(["item", "cancel", "5", "--reason", "x", "--reason-file", reasonFile]);
  assert.equal(status, 0, `exit=${status}`);
  assert.deepEqual(
    argv,
    ["bot", "item", "cancel", "5", "--reason", "x", "--reason-file", reasonFile],
    `argv=${JSON.stringify(argv)}`,
  );
});

// Neither source: still a usage error, and the message names BOTH accepted sources
// (the old one knew only --reason, which is how --reason-file ended up unreachable).
test("item cancel with neither --reason nor --reason-file is refused, naming both sources", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel", "5"]);
  assert.equal(status, 2, `exit=${status}`);
  assert.deepEqual(argv, [], `the CLI was invoked with no reason: ${JSON.stringify(argv)}`);
  assert.match(stderr, /--reason/);
  assert.match(stderr, /--reason-file/);
});

// A bare `--reason-file` with no value token: the CLI's own "--reason-file requires a
// value; it was passed with none." already names the right flag, so the uck forwards
// rather than re-wording it (measured on orca 1.4.299).
test("item cancel forwards a bare --reason-file (upstream names the missing value)", () => {
  const { argv, status } = argvFor(["item", "cancel", "5", "--reason-file"]);
  assert.equal(status, 0, `exit=${status}`);
  assert.deepEqual(argv, ["bot", "item", "cancel", "5", "--reason-file"], `argv=${JSON.stringify(argv)}`);
});

// The missing item number is still refused before anything else.
test("item cancel with no item number is still a usage error", () => {
  const { argv, status, stderr } = argvFor(["item", "cancel"]);
  assert.equal(status, 2, `exit=${status}`);
  assert.deepEqual(argv, []);
  assert.match(stderr, /needs <n>/);
});
