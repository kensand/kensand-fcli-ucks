// The shared offline prelude's loopback allow-list.
//
// Suites that exercise a real local fixture call listen(0), so the OS picks the port
// and the suite cannot name it when it builds the child's environment. Before this
// guard parsed host:port entries and treated port 0 as "any ephemeral port for this
// host", a suite setting F_ALLOW_LOCAL_NET=127.0.0.1:0 still had the real ephemeral
// port refused because the literal string "0" was compared with e.g. "54321".
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PRELUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "prelude.mjs");

function probe(allow, host, port) {
  const env = { ...process.env };
  delete env.F_ALLOW_LOCAL_NET;
  if (allow !== undefined) env.F_ALLOW_LOCAL_NET = allow;
  const src = [
    `import { localGuard } from ${JSON.stringify(pathToFileURL(PRELUDE).href)};`,
    `try { localGuard(${JSON.stringify(host)}, ${JSON.stringify(String(port))}); console.log("ALLOW"); }`,
    'catch (e) { console.log("BLOCK " + e.message); }',
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], {
    encoding: "utf8",
    env,
    timeout: 10000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("host:0 allows an ephemeral loopback fixture port, for that host only", () => {
  assert.match(probe("127.0.0.1:0", "127.0.0.1", 54321), /^ALLOW/);
  assert.match(probe("127.0.0.1:0", "localhost", 54321), /^BLOCK/);
});

test("explicit ports and bare ports still match exactly", () => {
  assert.match(probe("127.0.0.1:4321", "127.0.0.1", 4321), /^ALLOW/);
  assert.match(probe("127.0.0.1:4321", "127.0.0.1", 4322), /^BLOCK/);
  assert.match(probe("4321", "127.0.0.1", 4321), /^ALLOW/);
  assert.match(probe("4321", "127.0.0.1", 4322), /^BLOCK/);
});

test("loopback is refused by default, while non-loopback is not this guard's business", () => {
  assert.match(probe(undefined, "127.0.0.1", 54321), /^BLOCK/);
  assert.match(probe(undefined, "192.0.2.10", 54321), /^ALLOW/);
});
