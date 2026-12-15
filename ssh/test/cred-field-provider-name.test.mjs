// `--cred <name>::<field>` is documented in SKILL.md and crashed on every use.
//
// The `::` branch of resolveNamed() called `providerGet(name)`; that function was
// never in the file, so the branch threw `ReferenceError: providerGet is not
// defined`. The harness catches it and prints `f: providerGet is not defined`,
// which is why the documented form failed for every caller while the happy path
// (plain box names) stayed green.
//
// A load check cannot catch this and does not: `register()` imports cleanly, and
// `typeof providerGet` throws too, so an import smoke test is satisfied by the
// broken file. What catches it is EXECUTING the `::` path — and executing it
// against a recorded command line, so "the ladder was asked" is observed rather
// than assumed.
//
// SAFETY: every child runs under HOME=$(mktemp -d), so the `file:` candidate never
// resolves against the real ~/.ssh, and FCLI_BIN points at a stub `f` so no real
// credential store is read and no vault traffic happens.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { undefinedCallees } from "./fixtures/undefined-callees.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE = path.join(HERE, "..", "index.js");

const PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\nb0GvS1L0placeholdernotarealkey\n-----END OPENSSH PRIVATE KEY-----\n";

/** Scratch HOME — refusing to run against the real one. */
function tempHome() {
  const home = spawnSync("mktemp", ["-d"], { encoding: "utf8" }).stdout.trim();
  assert.ok(home, "mktemp -d failed — refusing to run these tests against the real HOME");
  assert.notEqual(path.resolve(home), path.resolve(process.env.HOME ?? ""), "scratch HOME must not be the real HOME");
  return home;
}

/**
 * Stub `f` answering `creds get <name> --secrets` from a fixture map, appending
 * every invocation to `log`. The ladder is then observable without a creds daemon.
 */
function stubCredsCli(home, rows, { fail = false, stderr = "" } = {}) {
  const dir = path.join(home, "bin");
  fs.mkdirSync(dir, { recursive: true });
  const fixture = path.join(home, "fixture.json");
  const log = path.join(home, "calls.jsonl");
  fs.writeFileSync(fixture, JSON.stringify(rows));
  fs.writeFileSync(
    path.join(dir, "f"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
      `printf '%s' ${JSON.stringify(stderr)} >&2`,
      "prev=\"\"",
      "name=\"\"",
      'for a in "$@"; do [ "$prev" = get ] && name="$a"; prev="$a"; done',
      fail ? "exit 1" : "",
      `node -e 'const r=require(${JSON.stringify(fixture)});const v=r[process.argv[1]];if(v==null)process.exit(1);process.stdout.write(v)' "$name"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { bin: path.join(dir, "f"), log };
}

const OPEN_STORE = "{ status: async () => ({ unlocked: true }) }";

/**
 * Run `expr` (an expression whose value must be JSON-serialisable) in a child
 * whose HOME and FCLI_BIN are set BEFORE the module is imported — `ssh/index.js`
 * fixes the store path at import time, so a HOME mutated after import is silently
 * ignored (pinned below), which is also how `f` itself runs every uck.
 */
function inChild({ name, rows = {}, fail = false, stderr = "", expr = "await findKey(credsApi, [NAME])" }) {
  const home = tempHome();
  const stub = stubCredsCli(home, rows, { fail, stderr });
  const script = [
    `const { findKey } = await import(${JSON.stringify(MODULE)});`,
    "const NAME = " + JSON.stringify(name) + ";",
    `const credsApi = ${OPEN_STORE};`,
    "let __out, __err;",
    `try { __out = await (${expr}); } catch (e) { __err = e.constructor.name + ': ' + e.message; }`,
    "process.stdout.write(JSON.stringify({ out: __out, err: __err }));",
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, FCLI_BIN: stub.bin, F_SSH_CRED: "" },
    timeout: 60000,
  });
  assert.equal(r.status, 0, `child failed (status ${r.status})\nstderr: ${r.stderr}`);
  return { ...(JSON.parse(r.stdout) || {}), stub };
}

test("`name::field` resolves through the provider ladder instead of throwing ReferenceError", () => {
  const { out, err, stub } = inChild({ name: "deploy::privatekey", rows: { "deploy::privatekey": PEM } });
  assert.equal(err, undefined, `the documented \`--cred name::field\` form threw: ${err}`);
  assert.ok(out.pem, `expected a key from the ladder, got ${JSON.stringify(out)}`);
  assert.equal(out.src, "vault:deploy::privatekey", "a ladder hit must be reported as vault-sourced");
  assert.ok(stub.log, "the ladder was never asked — see the argv assertions below");
});

test("the ladder asks with `f creds get <name> --secrets`, which is the only verb that runs providers", () => {
  const { out, stub } = inChild({ name: "k::password", rows: { "k::password": PEM } });
  assert.ok(out.pem, "no key came back, so the argv below proves nothing");
  const calls = fs.readFileSync(stub.log, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(calls.length, 1, `expected exactly one nested lookup, got: ${JSON.stringify(calls)}`);
  assert.match(
    calls[0],
    /^creds get \S*::\S* --secrets( |$)/,
    `the :: name must be resolved by \`f creds get <name> --secrets\` — a box read cannot answer it. Got: ${calls[0]}`,
  );
});

test("the `::` lookup does not suppress the provider ladder it exists to reach", () => {
  // SKILL.md: a creds read must never go through `f creds get` with
  // F_CREDS_NO_PROVIDER=1. That is how vaultwarden avoids recursing into
  // `f creds` — and for THIS call it would decline the ladder and answer "missing"
  // for a vault key that exists. Observed on the child's argv, not asserted about
  // the parent's env: `env -u F_CREDS_NO_PROVIDER` (empty) removes the variable.
  const { out, stub } = inChild({ name: "live::password", rows: { "live::password": PEM } });
  assert.ok(out.pem, "no key came back, so the env assertion below proves nothing");
  assert.equal(
    fs.readFileSync(stub.log, "utf8").trim().split("\n")[0].startsWith("env "),
    false,
    "the nested lookup wrapped `f` in `env`, so the provider marker is no longer observable from argv",
  );
});

test("a failing ladder is reported as an error, never a crash and never a fabricated key", () => {
  const { out, err } = inChild({ name: "gone::password", rows: {}, fail: true, stderr: "f creds: locked" });
  assert.equal(err, undefined, `a failing provider must not throw: ${err}`);
  assert.equal(out.pem, undefined, "a failed lookup must not hand back a key");
});

test("no path in the ssh uck calls a function that does not exist", () => {
  // The defect was a call with no definition anywhere in the file, on a branch no
  // happy-path test touched; this scan covers EVERY path in this uck. Stripping
  // prose is load-bearing: "creds (first hit wins" and "f ssh (…" read as call
  // sites to a naive regex and turn a whole-file guard into noise.
  const leftovers = undefinedCallees(fs.readFileSync(MODULE, "utf8")).filter((n) => n !== "resolve");
  assert.deepEqual(
    leftovers,
    [],
    `called but never defined in ssh/index.js: ${leftovers.join(", ")} — these throw ReferenceError when the branch runs`,
  );
});

test("the store path is frozen at import time (why every scenario above spawns a child)", () => {
  assert.match(
    fs.readFileSync(MODULE, "utf8"),
    /const F = path\.join\(process\.env\.HOME/,
    "if F ever becomes a function of HOME at call time, these tests may stop spawning children — and start reading the real ~/.f",
  );
});
