// Live tests for `f web-access`: the REAL pi-web-access server, no fakes.
//
// Run: node web-access/test/live.test.mjs
//
// These exist because a fake that agrees with your own assumptions proves
// nothing about the dependency. Only the real server can show that a tool was
// renamed, that a parameter is rejected, or that the provider chain needs a key
// this machine does not have.
//
// SKIPS, NEVER FAILS, when the dependency is absent: a fresh clone has no
// web-access/node_modules (deps are per-uck and untracked), and reporting that as
// a failure would make the suite look broken rather than unconfigured. Skips are
// printed, so an unconfigured run is visible instead of quietly vacuous.
//
// Network: one search, one fetch. Both are cheap and both are the point — an
// offline-only suite already exists and is the one that pins protocol behaviour.

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const uckDir = path.join(here, "..");
const SERVER = path.join(uckDir, "node_modules", ".bin", "pi-web-access-mcp");
const installed = existsSync(SERVER);

function runUck(userArgs, env = {}) {
  const argv = [...userArgs];
  const code = `
    import { register } from ${JSON.stringify(pathToFileURL(path.join(uckDir, "index.js")).href)};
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

test("the real server is the pinned version, and offers the four tools", {
  skip: installed ? false : "pi-web-access not installed (npm install --prefix web-access)",
}, async () => {
  const r = await runUck(["tools", "--json"]);
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const tools = JSON.parse(r.out);
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["fetch_content", "get_search_content", "source_check", "web_search"]);
  // Every tool must carry a schema, or the uck could send arguments nobody accepts.
  for (const t of tools) assert.ok(t.inputSchema, `${t.name} has no inputSchema`);
});

test("a real search returns providers and source URLs", {
  skip: installed ? false : "pi-web-access not installed",
  timeout: 120_000,
}, async () => {
  const r = await runUck(["search", "fcli command line uck", "--n", "3"]);
  assert.equal(r.status, 0, `stderr: ${r.err}\nout: ${r.out.slice(0, 400)}`);
  assert.match(r.out, /Provider/i, "no provider attribution in:\n" + r.out.slice(0, 400));
  assert.match(r.out, /https?:\/\//, "no source URLs");
  // The responseId handle must exist, or `get` is unreachable from a real run.
  assert.match(r.err, /responseId \S+/);
});

test("--json yields a parseable MCP envelope from the real server", {
  skip: installed ? false : "pi-web-access not installed",
  timeout: 120_000,
}, async () => {
  const r = await runUck(["search", "git forgejo", "--n", "2", "--json"]);
  assert.equal(r.status, 0, `stderr: ${r.err}`);
  const env = JSON.parse(r.out);
  assert.ok(Array.isArray(env.content) && env.content.length, "empty content");
  assert.notEqual(env.isError, true, JSON.stringify(env).slice(0, 300));
});

test("a real fetch either returns page text or fails with a reason, never both quietly", {
  skip: installed ? false : "pi-web-access not installed",
  timeout: 180_000,
}, async () => {
  // fcli.dev fetches successfully most of the time, but NOT always: measured 1
  // failure in 6 identical runs, upstream's own "fetch failed" with its fallback
  // advice. So the invariant asserted here is the uck's contract, not the network's
  // mood — success gives real text, failure gives exit 1 plus the server's reason,
  // and neither is silent. Asserting "this URL always succeeds" would be a flaky
  // test that blames this repo for somebody else's provider.
  const r = await runUck(["fetch", "https://fcli.dev"]);
  if (r.status === 0) {
    assert.ok(r.out.length > 500, `too little text: ${r.out.length} chars`);
    assert.match(r.out, /\bf\b/);
    return;
  }
  assert.equal(r.status, 1, `non-zero exit expected to be 1, got ${r.status}`);
  assert.ok(
    /fetch failed|Fallback|incomplete|timed out|ENOTFOUND|EAI_AGAIN|error/i.test(r.err),
    `exit 1 with no usable reason:\n${r.err.slice(0, 300)}`,
  );
});

test("a fetch the server rejects exits non-zero with the server's reason", {
  skip: installed ? false : "pi-web-access not installed",
  timeout: 120_000,
}, async () => {
  // The inverse of the test above, and the reason that fixture is not wasted:
  // the server DOES fail this one, and the uck must surface the explanation
  // (it carries actionable fallback config) rather than exit 0 with no text.
  const r = await runUck(["fetch", "https://example.com"]);
  assert.equal(r.status, 1, `expected failure; out: ${r.out.slice(0, 200)}`);
  assert.match(r.err, /incomplete|scripts|Fallback/i);
});

test("an invalid provider is refused by the server and exits non-zero", {
  skip: installed ? false : "pi-web-access not installed",
  timeout: 120_000,
}, async () => {
  // The server validates provider names itself. The uck must not report that as
  // success: a rejected argument that exits 0 is a silent no-op for callers.
  const r = await runUck(["search", "x", "--provider", "definitely-not-a-provider", "--json"]);
  if (r.status === 0) {
    // Tolerated only if the server actually answered despite the bad name; say so
    // loudly rather than let the assertion drift into "anything goes".
    assert.ok(
      /not a supported|invalid|unknown|no such/i.test(r.out + r.err),
      "server accepted a nonsense provider and the uck reported success",
    );
    return;
  }
  assert.equal(r.status, 1);
  assert.ok(r.err.length > 0, "non-zero exit with no explanation");
});

test("close does not leak a server process", {
  skip: installed ? false : "pi-web-access not installed",
  timeout: 120_000,
}, async () => {
  // The transport ends the child's stdin on close; if that ever stops working,
  // every `f web-access` call leaves a node process behind. Count children of
  // this test's own spawns by matching the mcp entry point in the process table.
  const before = countServers();
  for (let i = 0; i < 3; i++) {
    const r = await runUck(["tools"]);
    assert.equal(r.status, 0, `stderr: ${r.err}`);
  }
  // Give any straggler a moment to be reaped before counting.
  await new Promise((r) => setTimeout(r, 1500));
  const after = countServers();
  assert.ok(
    after <= before,
    `pi-web-access-mcp processes leaked: ${before} before, ${after} after three calls`,
  );
});

/**
 * Count running pi-web-access MCP server processes.
 *
 * `pgrep -f pi-web-access` matches its OWN invoking shell (measured: it reports 1
 * on a machine with nothing running), which would make this test fail for having
 * a working counter. So the pattern targets the resolved entry-point FILE name,
 * and the pattern is bracketed so the `sh -c` command line cannot match itself.
 */
function countServers() {
  const out = spawnSync(
    "sh",
    ["-c", `pgrep -fc 'mcp[-_]cli[.]js' 2>/dev/null || true`],
    { encoding: "utf8" },
  );
  const n = Number((out.stdout || "0").trim());
  return Number.isFinite(n) ? n : 0;
}
