// Regression gate for the flag-parser bug this uck shipped with.
//
// `parse()` once reported every flag token in ONE set, so `has(name)` was true
// for ANY name once any flag was present. Every reshaped verb guards on
// `--json`/`--all`, so the first reshaped call after any flag silently lost that
// flag and reshaped human PROSE as if it were the JSON payload — which parses to
// nothing, so `f orca bots` answered "no bots on this server" next to a real
// `orca bot list` that printed a bot. A discovery command reporting "nothing"
// when there is something is worse than an error, so this file pins the
// predicate semantics rather than the output text.
//
// Run: node --test orca/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const mod = await import(path.join(here, "..", "index.js"));

// parse() is module-private; reach it the way the bug bit — through the flags a
// command actually forwards. A fake `orca` records argv, so the assertions are
// about the REAL argv the wrapped CLI receives.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

// The uck reads $ORCA_CLI_COMMAND at MODULE-LOAD time (`const BIN = …`), which
// matches how `f` runs it (the store copies the dir, the env comes from the
// caller). So this file must live OUTSIDE the uck dir — a child that imports
// ../index.js from here would resolve the recorder while the real `f` resolves
// the real CLI, and the two would not be testing the same thing.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-orca-test-"));
const recorder = path.join(tmp, "orca");
fs.writeFileSync(
  recorder,
  '#!/bin/sh\nprintf "%s\\n" "$@" > "$ORCA_TEST_ARGV"\nexit 0\n',
  { mode: 0o755 },
);

function argvFor(runArgs) {
  const out = path.join(tmp, "argv.txt");
  fs.rmSync(out, { force: true });
  // The uck resolves the binary at import time, so the env must be set before
  // the module loads: pass it to the child, do not assign process.env here.
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { register } = await import(${JSON.stringify(path.join(here, "..", "index.js"))});
    const u = register({});
    try { await u.run(${JSON.stringify(runArgs)}, { _: ${JSON.stringify(runArgs)} }, {}); } catch (e) {}
  `], { encoding: "utf8", env: { ...process.env, ORCA_CLI_COMMAND: recorder, ORCA_TEST_ARGV: out } });
  if (!fs.existsSync(out)) {
    return { argv: [], status: r.status, stdout: r.stdout, stderr: r.stderr };
  }
  return { argv: fs.readFileSync(out, "utf8").split("\n").filter((s) => s !== ""), status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// THE SENTINEL. This is the assertion that reproduces the shipped bug: a value
// flag (`--bot Maw`) made every OTHER flag name read as present, so the reshape
// branch that guards on `--all` fired on `--bot` alone. Any parse() that answers
// `has(x)`/`bool(x)` with "some flag was present" fails HERE.
test("a value flag does not light up an unrelated boolean flag (the sentinel)", () => {
  const { argv } = argvFor(["item", "ls", "--bot", "Maw"]);
  assert.ok(!argv.includes("--all"), `--all appeared from a --bot flag: argv=${JSON.stringify(argv)}`);
  assert.ok(!argv.includes("--here"), `--here appeared from a --bot flag: argv=${JSON.stringify(argv)}`);
  // `--json` is deliberately ALWAYS present on a reshape (see the terse-path
  // test), so it is not evidence of flag confusion; the count is what matters.
  assert.equal(argv.filter((t) => t === "--json").length, 1, `argv=${JSON.stringify(argv)}`);
});

test("a value flag does not make unrelated boolean flags look present", () => {
  // `--bot Maw` must not turn into `--all`/`--json` for `chats`.
  const { argv } = argvFor(["chats", "--bot", "Maw"]);
  // --json is FORCED on every reshape (the terse rows come from the JSON
  // payload), so it is expected here; what must NOT appear is --all/--here.
  assert.deepEqual(argv, ["bot", "chats", "--bot", "Maw", "--json"], `argv=${JSON.stringify(argv)}`);
});

test("bots --json passes exactly bot list --json", () => {
  const { argv } = argvFor(["bots", "--json"]);
  // The user's own --json must not be forwarded twice.
  assert.deepEqual(argv, ["bot", "list", "--json"], `argv=${JSON.stringify(argv)}`);
});

test("item ls forwards --all and --status <value>, and never eats the value as a positional", () => {
  const { argv } = argvFor(["item", "ls", "--all", "--status", "done", "--bot", "Maw"]);
  assert.deepEqual(argv, ["bot", "item", "list", "--bot", "Maw", "--all", "--status", "done", "--json"], `argv=${JSON.stringify(argv)}`);
});

test("--json on item ls reaches the CLI (the empty-reshape bug)", () => {
  const { argv } = argvFor(["item", "ls", "--all", "--json"]);
  assert.ok(argv.includes("--json"), `argv=${JSON.stringify(argv)}`);
  assert.ok(argv.includes("--all"), `argv=${JSON.stringify(argv)}`);
});

test("ps passes --since through", () => {
  const { argv } = argvFor(["ps", "--since", "1d"]);
  assert.deepEqual(argv, ["worktree", "ps", "--since", "1d", "--json"], `argv=${JSON.stringify(argv)}`);
});

test("raw passthrough forwards the argv untouched", () => {
  const { argv } = argvFor(["artifacts", "ls", "--json", "--limit", "3"]);
  assert.deepEqual(argv, ["artifacts", "ls", "--json", "--limit", "3"], `argv=${JSON.stringify(argv)}`);
});

test("worker list maps to the orchestration verb, flags verbatim", () => {
  const { argv } = argvFor(["worker", "list", "--json"]);
  assert.deepEqual(argv, ["orchestration", "worker-list", "--json"], `argv=${JSON.stringify(argv)}`);
});

test("worker send forwards --subject values that look like flags", () => {
  const { argv } = argvFor(["worker", "send", "--to", "bot:Maw", "--subject", "hi"]);
  assert.deepEqual(argv, ["orchestration", "send", "--to", "bot:Maw", "--subject", "hi"], `argv=${JSON.stringify(argv)}`);
});

test("automations ls reshapes, automations watch-pr is verbatim", () => {
  assert.deepEqual(argvFor(["automations", "ls", "--json"]).argv, ["automations", "list", "--json"]);
  assert.deepEqual(
    argvFor(["automations", "watch-pr", "o/r#1", "--bot", "Maw"]).argv,
    ["automations", "watch-pr", "o/r#1", "--bot", "Maw"],
  );
});

// The failure this pins is the loudest one a discovery command can have: the
// terse reshape was built from the CLI's PROSE because --json was only forwarded
// when the user typed it, so every reshaped command answered "nothing" while the
// underlying CLI had plenty to say. The reshape is only ever allowed to read the
// JSON payload, so --json must be in the argv even when nobody asked for it.
test("the terse (default) path still asks the CLI for JSON", () => {
  for (const args of [["bots"], ["item", "ls", "--bot", "Maw"], ["ps"], ["work", "ls", "--bot", "Maw"], ["chats", "--bot", "Maw"], ["automations", "ls"]]) {
    const { argv } = argvFor(args);
    assert.ok(argv.includes("--json"), `${JSON.stringify(args)} reshaped without --json: ${JSON.stringify(argv)}`);
    assert.equal(argv.filter((t) => t === "--json").length, 1, `--json sent twice for ${JSON.stringify(args)}: ${JSON.stringify(argv)}`);
  }
});

test("bare `f orca` prints usage and exits non-zero", () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { register } = await import(${JSON.stringify(path.join(here, "..", "index.js"))});
    await register({}).run([], { _: [] }, {});
  `], { encoding: "utf8" });
  assert.match(r.stdout, /usage: f orca <cmd>/);
  assert.equal(r.status, 2, `exit=${r.status}`);
});

test("an unknown sub-command of a reshaped verb errors in one line, no usage wall", () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    process.env.ORCA_CLI_COMMAND = ${JSON.stringify(recorder)};
    process.env.ORCA_TEST_ARGV = ${JSON.stringify(path.join(tmp, "unused.txt"))};
    const { register } = await import(${JSON.stringify(path.join(here, "..", "index.js"))});
    await register({}).run(["bots", "frobnicate"], { _: ["bots", "frobnicate"] }, {});
  `], { encoding: "utf8", env: { ...process.env, ORCA_CLI_COMMAND: recorder } });
  assert.equal(r.status, 1, `exit=${r.status}`);
  const lines = r.stderr.trim().split("\n");
  assert.equal(lines.length, 1, `stderr was ${lines.length} lines: ${r.stderr}`);
  assert.match(lines[0], /^f orca: /);
});
