// Offline tests for `f web-access`, driving the REAL entry point
// (register().run(), which is what f calls) against test/fake-mcp-server.mjs.
//
// Offline by construction: the "server" is a local .mjs file, no network, no
// creds, no provider keys. Run: node web-access/test/fake.test.mjs
//
// Each test names the symptom it guards. The first three were run RED against a
// deliberately broken uck before the fix existed (see run-all.mjs notes).

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

import { register } from "../index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-mcp-server.mjs");
const UCK_URL = pathToFileURL(path.join(here, "..", "index.js")).href;
const uck = register({ fVersion: "0.4.0", contractVersion: 2, self: "web-access" });

/**
 * Run the uck in a child process and return the real exit status.
 *
 * The uck reports usage and provider failures via process.exit(1), so status is
 * only observable from outside: an in-process call would either never return or
 * take the test runner down with it. Status is the contract `f` and any shell
 * caller actually reads, so it is asserted here rather than assumed.
 *
 * The invocation mirrors core exactly. core does `const [name, ...rest] = argv`
 * and calls `uck.run(rest, …)` (cli.ts:110,189), so the uck's argv[0] is the
 * first ARGUMENT — the uck name is already stripped. This harness therefore
 * passes `userArgs` verbatim; wrapping them with a leading "web-access" makes the
 * uck eat the sub-command name and silently empties every query, which is exactly
 * the off-by-one this line used to encode.
 */
function spawnUck(userArgs, env = {}) {
  const argv = [...userArgs];
  const code = `
    import { register } from ${JSON.stringify(UCK_URL)};
    const uck = register({ fVersion: "0.4.0", contractVersion: 2, self: "web-access" });
    await uck.run(${JSON.stringify(argv)}, { _: ${JSON.stringify(argv)} }, {});
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (status) => resolve({ status, out, err }));
  });
}

/** Run the uck from `dir`, which has no node_modules (missing-dependency path). */
function spawnUckIn(dir, userArgs, env = {}) {
  const argv = [...userArgs];
  const url = pathToFileURL(path.join(dir, "index.js")).href;
  const code = `
    import { register } from ${JSON.stringify(url)};
    const uck = register({ fVersion: "0.4.0", contractVersion: 2, self: "web-access" });
    await uck.run(${JSON.stringify(argv)}, { _: ${JSON.stringify(argv)} }, {});
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ...env },
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (status) => resolve({ status, out, err }));
  });
}

/**
 * Pull the ARGS echo out of a FAKE_BAD_ARGS run.
 *
 * The echo arrives as an extra stdout text block: the uck deliberately forwards
 * server stderr only on failure, so an echo on stderr would be invisible to a
 * green run and every one of these assertions would be vacuous.
 */
function sentArgs(out) {
  const line = out.split("\n").find((l) => l.startsWith("ARGS "));
  assert.ok(line, `no ARGS echo in stdout:\n${out}`);
  return JSON.parse(line.slice("ARGS ".length));
}

const SERVER_ARGS = ["--server", FAKE];

test("register() declares the fields core reads (name, desc, usage)", () => {
  // `usage` is a real uck field (core prints it verbatim on `f web-access --help`),
  // not a local constant; and desc is what `f help` shows.
  assert.equal(uck.name, "web-access");
  assert.ok(uck.desc && uck.desc.length <= 120, `desc missing/overly long: ${uck.desc}`);
  assert.match(uck.usage, /^usage: f web-access <cmd>/);
});

test("search prints the server's text and exits 0", async () => {
  const r = await spawnUck(["search", "uck", "contract", ...SERVER_ARGS]);
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  assert.match(r.out, /result for "uck contract"/);
  assert.match(r.out, /Provider:\*\* fake/);
});

test("responseId is reported as single-call only, never as a working `get` hint", async () => {
  // The uck originally printed "retrieve with: f web-access get <id>". That advice
  // is false across invocations (measured against the real server: a new process
  // answers "No stored results"), so the uck must not advertise a command that
  // cannot work. Assert BOTH halves: the limitation stated, the hint absent.
  const r = await spawnUck(["search", "x", ...SERVER_ARGS]);
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  assert.match(r.err, /responseId resp-fake-1/);
  assert.match(r.err, /only valid inside THIS call|SAME invocation/);
  assert.doesNotMatch(r.err, /retrieve with: f web-access get/);
});

test("--json prints the raw MCP envelope, not prose", async () => {
  const r = await spawnUck(["search", "hello", "--json", ...SERVER_ARGS]);
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const parsed = JSON.parse(r.out);
  assert.ok(Array.isArray(parsed.content), "envelope must carry content[]");
  assert.equal(parsed.structuredContent.responseId, "resp-fake-1");
});

test("tools lists the server's tools and the pinned version", async () => {
  const r = await spawnUck(["tools", ...SERVER_ARGS]);
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  for (const name of ["web_search", "fetch_content", "get_search_content", "source_check"])
    assert.match(r.out, new RegExp(`^${name}\\t`, "m"), `missing ${name} in:\n${r.out}`);
  assert.match(r.out, /pi-web-access 0\.48\.0-fake/);
});

// ---- exit status: the class of bug that makes a uck look green while failing --

test("a tool-level error (isError) exits non-zero, not 0 with a message", async () => {
  // pi-web-access reports "all providers unavailable" as isError, NOT as a
  // protocol error. A uck that prints it and returns normally exits 0, and a
  // caller checking $? sees success. Guarded here because it was the first RED:
  // printing the error and returning left status 0.
  const r = await spawnUck(["search", "x", ...SERVER_ARGS], { FAKE_TOOL_ERROR: "1" });
  assert.equal(r.status, 1, `expected exit 1, got ${r.status} (out: ${r.out})`);
  assert.match(r.err, /all search providers are unavailable/);
});

test("a renamed tool fails loud and names what the server does provide", async () => {
  // Guards the stale-uck case: the pinned dependency drops/renames a tool. An
  // opaque MCP "unknown tool" would be blame-shifting; the uck must say which
  // tool vanished and what exists.
  const r = await spawnUck(["search", "x", ...SERVER_ARGS], { FAKE_RENAME: "1" });
  assert.equal(r.status, 1);
  assert.match(r.err, /does not provide 'web_search'/);
  assert.match(r.err, /fetch_content/);
});

test("a server that cannot start reports the failure, not a hang", async () => {
  const r = await spawnUck(["search", "x", ...SERVER_ARGS], { FAKE_SPAWN_FAIL: "1" });
  assert.equal(r.status, 1);
  // The SDK's connect() rejects; the uck must also surface the child's stderr,
  // because that is the only place the real reason appears.
  assert.match(r.err, /cannot bind|Failed to start|server/i);
});

test("--timeout bounds a hung server instead of waiting forever", async () => {
  // FAKE_HANG_MS is far longer than --timeout 1, so the uck must give up.
  const started = Date.now();
  const r = await spawnUck(["search", "x", "--timeout", "1", ...SERVER_ARGS], {
    FAKE_HANG_MS: "30000",
  });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 1);
  assert.match(r.err, /timed out after 1000ms/);
  assert.ok(elapsed < 12_000, `timeout not honoured, took ${elapsed}ms`);
});

// ---- argv: the flag-eating class (f fj had exactly this defect) -------------

test("--n consumes its value, not the following flag", async () => {
  // With `search x --n 5 --provider exa`, a collector that takes the next token
  // unconditionally ends up sending provider "--n"… the fj joblogs bug. Echoed
  // back by FAKE_BAD_ARGS so the assertion is on the wire, not on internals.
  const r = await spawnUck(
    ["search", "x", "--n", "5", "--provider", "exa", ...SERVER_ARGS],
    { FAKE_BAD_ARGS: "1" },
  );
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const args = sentArgs(r.out);
  assert.equal(args.numResults, 5);
  assert.equal(args.provider, "exa");
});

test("a multi-word query stays ONE query, not two parallel searches", async () => {
  // `f web-access search uck contract` must send query: "uck contract". Sending
  // queries: ["uck","contract"] runs two searches and doubles the provider spend
  // on what the user typed as one phrase. Measured RED: the first cut spread
  // every positional into the plural form, so this exact command issued two.
  const r = await spawnUck(["search", "uck", "contract", ...SERVER_ARGS], {
    FAKE_BAD_ARGS: "1",
  });
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const args = sentArgs(r.out);
  assert.equal(args.query, "uck contract");
  assert.equal(args.queries, undefined);
  assert.match(r.out, /result for "uck contract"/);
});

test("--domain is repeatable and accumulates instead of overwriting", async () => {
  const r = await spawnUck(
    ["search", "x", "--domain", "a.com", "--domain", "-b.com", ...SERVER_ARGS],
    { FAKE_BAD_ARGS: "1" },
  );
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const args = sentArgs(r.out);
  assert.deepEqual(args.domainFilter, ["a.com", "-b.com"]);
});

test("--queries sends the multi-query form; one query sends `query`", async () => {
  const single = await spawnUck(["search", "one", ...SERVER_ARGS], { FAKE_BAD_ARGS: "1" });
  const singleArgs = sentArgs(single.out);
  assert.equal(singleArgs.query, "one");
  assert.equal(singleArgs.queries, undefined);

  // A positional PLUS --queries: the positional is one query, the flags add more
  // angles, so the plural form is correct here.
  const mixed = await spawnUck(["search", "alpha", "--queries", "beta", ...SERVER_ARGS], {
    FAKE_BAD_ARGS: "1",
  });
  const mixedArgs = sentArgs(mixed.out);
  assert.deepEqual(mixedArgs.queries, ["alpha", "beta"]);

  const multi = await spawnUck(
    ["search", "--queries", "alpha", "--queries", "beta", ...SERVER_ARGS],
    { FAKE_BAD_ARGS: "1" },
  );
  const multiArgs = sentArgs(multi.out);
  assert.deepEqual(multiArgs.queries, ["alpha", "beta"]);
  assert.equal(multiArgs.query, undefined);
});

test("a missing flag value is a usage error, not a swallowed next flag", async () => {
  const r = await spawnUck(["search", "x", "--provider", ...SERVER_ARGS]);
  assert.equal(r.status, 1);
  assert.match(r.err, /--provider needs a value/);
});

// ---- commands / argument mapping -------------------------------------------

test("fetch maps url and mode", async () => {
  const r = await spawnUck(["fetch", "https://example.com", "--mode", "raw", ...SERVER_ARGS], {
    FAKE_BAD_ARGS: "1",
  });
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const args = sentArgs(r.out);
  assert.equal(args.url, "https://example.com");
  assert.equal(args.mode, "raw");
  assert.match(r.out, /result for "https:\/\/example.com"/);
});

test("fetch sends multiple URLs only via --urls, never by splitting positionals", async () => {
  const single = await spawnUck(["fetch", "https://a.example", ...SERVER_ARGS], {
    FAKE_BAD_ARGS: "1",
  });
  assert.equal(sentArgs(single.out).url, "https://a.example");

  const multi = await spawnUck(
    ["fetch", "--urls", "https://a.example", "--urls", "https://b.example", ...SERVER_ARGS],
    { FAKE_BAD_ARGS: "1" },
  );
  assert.deepEqual(sentArgs(multi.out).urls, ["https://a.example", "https://b.example"]);
});

test("fetch maps multiple --urls to the urls array", async () => {
  const r = await spawnUck(
    ["fetch", "--urls", "https://a.example,https://b.example", ...SERVER_ARGS],
    { FAKE_BAD_ARGS: "1" },
  );
  const args = sentArgs(r.out);
  assert.deepEqual(args.urls, ["https://a.example", "https://b.example"]);
});

test("check maps claim and --fetch to fetchContent", async () => {
  const r = await spawnUck(["check", "f needs Node 22", "--fetch", ...SERVER_ARGS], {
    FAKE_BAD_ARGS: "1",
  });
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const args = sentArgs(r.out);
  assert.equal(args.claim, "f needs Node 22");
  assert.equal(args.fetchContent, true);
});

test("get warns that the id only resolves within the same invocation", async () => {
  const r = await spawnUck(["get", "resp-1", ...SERVER_ARGS]);
  assert.match(r.err, /SAME invocation|only resolve a responseId from the SAME/);
});

test("get maps responseId, --find and --find-mode", async () => {
  const r = await spawnUck(
    ["get", "resp-42", "--find", "latency", "--find-mode", "fuzzy", ...SERVER_ARGS],
    { FAKE_BAD_ARGS: "1" },
  );
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const args = sentArgs(r.out);
  assert.equal(args.responseId, "resp-42");
  assert.equal(args.findText, "latency");
  assert.equal(args.findMode, "fuzzy");
});

// ---- validation before any spawn -------------------------------------------

test("bad enum values are rejected with the allowed set", async () => {
  const r = await spawnUck(["fetch", "https://x", "--mode", "sideways", ...SERVER_ARGS]);
  assert.equal(r.status, 1);
  assert.match(r.err, /--mode must be one of: readable, raw, answer/);
});

test("--n must be a positive integer", async () => {
  const r = await spawnUck(["search", "x", "--n", "0", ...SERVER_ARGS]);
  assert.equal(r.status, 1);
  assert.match(r.err, /--n must be a positive integer/);
});

test("unknown command prints usage and exits non-zero", async () => {
  const r = await spawnUck(["wat", ...SERVER_ARGS]);
  assert.equal(r.status, 1);
  assert.match(r.err, /unknown command 'wat'/);
});

test("no command prints usage and exits 0", async () => {
  const r = await spawnUck([]);
  assert.equal(r.status, 0);
  assert.match(r.out, /usage: f web-access <cmd>/);
});

test("search without a query is a usage error", async () => {
  const r = await spawnUck([...SERVER_ARGS, "search"]);
  assert.equal(r.status, 1);
  assert.match(r.err, /search needs a query/);
});

test("--server that does not exist fails, and never falls back to the bundled server", async () => {
  // The earlier version appended --server to a CANDIDATE LIST, so a typo silently
  // ran the bundled server and reported success: a caller verifying "the server I
  // pointed at works" got a green answer about a different binary.
  const r = await spawnUck(["search", "x", "--server", "/nonexistent/pi-web-access-mcp"]);
  assert.equal(r.status, 1);
  assert.match(r.err, /--server does not exist/);
  assert.doesNotMatch(r.out, /Provider:\*\* fake/);
});

test("a missing dependency says how to install it, and never silently borrows one", async () => {
  // No node_modules next to the uck. Two wrong answers were measured here:
  //   (1) a `../node_modules` fallback found /tmp/node_modules (npm hoists there
  //       from any /tmp subdir) and ran THAT server — exit 0, real search results,
  //       for a uck that has no installed dependency;
  //   (2) a PATH lookup, which has the same blame-shifting shape.
  // Both are covered by asserting the uck refuses and names the install command.
  const dir = mkdtempSync(path.join(os.tmpdir(), "f-web-access-noinstall-"));
  try {
    cpSync(path.join(here, "..", "index.js"), path.join(dir, "index.js"));
    cpSync(path.join(here, "..", "package.json"), path.join(dir, "package.json"));
    const r = await spawnUckIn(dir, ["search", "x"]);
    assert.equal(r.status, 1, `expected refusal, got exit ${r.status}; out: ${r.out.slice(0, 200)}`);
    assert.match(r.err, /pi-web-access is not installed/);
    assert.match(r.err, /npm install --prefix/);
    assert.equal(r.out.trim(), "", `must not print results:\n${r.out.slice(0, 200)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing MCP SDK is blamed on the MCP SDK, not on pi-web-access", async () => {
  // The server is present but the protocol library is not, so the uck CAN resolve
  // a server and cannot speak MCP to it. Before issue #23 was fixed the SDK was a
  // static import, so this case never reached any reporting: node died with a raw
  // ERR_MODULE_NOT_FOUND and a stack trace. Assert the failure SHAPE, not one exact
  // sentence: (a) names the SDK, (b) never blames pi-web-access, which IS installed
  // here, (c) exits 1 with nothing on stdout, (d) reports instead of dumping a
  // stack. Against the pre-fix code this test fails on (d) — measured.
  //
  // A stub SDK is deliberate: copying the real one would take the test down the
  // happy path, and installing nothing would only re-test the case above. The stub
  // has no `client/` entry point, which is what a missing subpath looks like.
  const dir = mkdtempSync(path.join(os.tmpdir(), "f-web-access-nosdk-"));
  try {
    cpSync(path.join(here, "..", "index.js"), path.join(dir, "index.js"));
    cpSync(path.join(here, "..", "package.json"), path.join(dir, "package.json"));
    const server = path.join(here, "..", "node_modules", "pi-web-access", "dist", "mcp-cli.js");
    if (!existsSync(server)) {
      // Nothing to stub the server with, so the uck would stop earlier and blame
      // pi-web-access correctly. Skip loudly rather than assert nothing.
      return "skipped: install deps first (npm install --prefix web-access)";
    }
    cpSync(
      server,
      path.join(dir, "node_modules", "pi-web-access", "dist", "mcp-cli.js"),
      { force: true },
    );
    mkdirSync(path.join(dir, "node_modules", "@modelcontextprotocol", "sdk"), { recursive: true });
    writeFileSync(
      path.join(dir, "node_modules", "@modelcontextprotocol", "sdk", "package.json"),
      JSON.stringify({ name: "@modelcontextprotocol/sdk", version: "0.0.0-stub", type: "module" }),
    );
    const r = await spawnUckIn(dir, ["search", "x"]);
    assert.equal(r.status, 1, `expected refusal, got exit ${r.status}; out: ${r.out.slice(0, 200)}`);
    assert.match(
      r.err,
      /@modelcontextprotocol\/sdk/,
      `must name the package that is actually missing:\n${r.err}`,
    );
    assert.doesNotMatch(
      r.err,
      /pi-web-access is not installed/,
      `pi-web-access IS installed in this tree; blaming it is a lie:\n${r.err}`,
    );
    assert.doesNotMatch(r.err, /^\s+at /m, `must report, not dump a stack:\n${r.err}`);
    assert.doesNotMatch(r.err, /ERR_MODULE_NOT_FOUND\]/, `raw node error leaked:\n${r.err}`);
    assert.equal(r.out.trim(), "", `must not print results:\n${r.out.slice(0, 200)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
