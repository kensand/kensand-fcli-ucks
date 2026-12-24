// The offline contract of `f blender`, plus a written-out blocker for the half that cannot be
// tested offline as the uck is written today.
//
// WHAT IS PROVEN HERE (no server, no port): the usage surface and its exit code, `status` and
// `stop` against no server, the refused-port message, that the client never spawns a real
// Blender, and that it keeps no verb allow-list. Those are all answered before a socket opens.
//
// WHAT IS SKIPPED, AND WHY THE SKIPS ARE THE HONEST ANSWER. Eight rows below assert what a
// REPLY does — the {ok,data}/{ok:false,error} envelope, exit 1 on `{ok:false}`, the `{cmd,args}`
// request frame, arguments staying strings, empty-string positional slots, the truncated and
// traceback reply paths, "connection closed with no response", the 600 s socket bound. They need
// a server the uck will actually talk to, and `f blender` gives a test no way to supply one:
// HOST/PORT are module-level constants (blender/index.js:16-17) with no flag and no env
// override, so a fixture has to own 127.0.0.1:9876. On this box it cannot. Measured on node
// v26.12.1, identically inside a drive() child and outside it (reproduction: the file printed at
// the bottom of this header):
//
//     await srv.listen(9876, "127.0.0.1")            -> resolves, srv.address() set, bound=true
//     net.connect({ port: 9876, host: "127.0.0.1" }) -> "error" ECONNREFUSED
//
// A listener accepts its own connections on every other port on this machine; on 9876 the bind
// reports success and nothing is ever accepted, with no error anywhere to point at. Whatever
// owns that port, the consequence for a test is the same, and two ways of hiding it were tried
// and rejected:
//
//   1. Asserting against the real blender server that was in fact listening on 9876 when this
//      file was first written. Two rows went GREEN. They were grading a live scene I do not own
//      — the most dangerous kind of pass — and they turned red the moment that server stopped.
//   2. Faking the reply in-process. That would assert my fixture, not the uck.
//
// The seam that turns all eight rows into real ones is one line in the uck: read
// BLENDER_HOST/BLENDER_PORT (or a `--port` flag) at module load, or export `request()` so a
// suite can drive it against an ephemeral fixture. Until then this file reports INCOMPLETE,
// which test/lib/run-suite.mjs refuses to print as a pass.
//
// ALSO UNPROVEN EITHER WAY: that blender_server.py implements these verbs, every scene
// behaviour, and the 30 s `start` convergence loop (a 30 s test is not one anyone runs). `start`
// is never invoked here — it spawns a real `blender --background`.
//
//   reproduction:  node /home/kenny/tmp/probe_bind.mjs
//
// Two mechanical notes for whoever picks this up, both learned the slow way: a `net.createServer`
// handler takes the SOCKET, not `(req, res)` — the http form throws inside the handler, kills the
// socket, and the failure surfaces ten minutes later as a client timeout pointing at this file.
// And node runs top-level tests in one file CONCURRENTLY, so if a seam ever makes these fixtures
// share a port, serialize them (describe({concurrency:false}) will not help: it serialises
// subtests, not sibling tests).

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { drive, strippedSource } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const PORT = 9876; // hardcoded in the uck; there is no flag to move it

const UNPROVEN =
  "blocked on the uck: HOST/PORT are constants and neither BLENDER_PORT nor an exported request() exists, so a suite cannot point the client at a fixture — and a fixture bound to 9876 on this box accepts nothing (see header)";

/** Is the uck's fixed port serving? Used to skip and to label, never to fake. */
function portBusy() {
  return new Promise((res) => {
    const p = net.connect({ host: "127.0.0.1", port: PORT, timeout: 400 });
    p.on("connect", () => {
      p.destroy();
      res(true);
    });
    p.on("error", () => res(false));
    p.on("timeout", () => {
      p.destroy();
      res(false);
    });
  });
}

// A single promise, so every row in this file agrees on the port state instead of racing it.
const BUSY = portBusy();

// node:test evaluates `skip` BEFORE the body runs, so a condition only knowable at run time
// cannot be awaited inside the test — `return { skip }` from a body is IGNORED, and the test is
// reported as passed having done nothing. That is a false pass of the kind this whole batch
// exists to remove, so the condition is hoisted into the option, where awaiting is allowed.
const REAL_SERVER_UP = BUSY.then((b) =>
  b ? `a real blender server is on 127.0.0.1:${PORT} — \`stop\` would SIGKILL something I do not own` : false,
);
const PORT_FREE = BUSY.then((b) =>
  b ? `127.0.0.1:${PORT} is serving — ECONNREFUSED cannot be produced; \`f blender stop\` to run this row` : false,
);

const blender = (tokens, opts = {}) =>
  // timeout: 2000 is the driver's hard deadline on the child, and it is not a courtesy. The
  // uck's own socket timeout defaults to 600 s — right for a Cycles render, fatal for a suite —
  // so without a short deadline any fixture that fails to answer parks the run for ten minutes.
  drive(MODULE, { argv: [], args: { _: tokens }, stubChild: true, timeout: 2000, ...opts });

// ---- what the client does before it opens a socket ----

test("--help lists every verb, on stdout, exit 0, and connects to nothing", () => {
  for (const tokens of [[], ["--help"], ["-h"]]) {
    const r = blender(tokens);
    assert.equal(r.code, 0, JSON.stringify(tokens));
    assert.match(r.out, /ping\s+health check/);
    assert.match(r.out, /export <obj> <fmt> \[path\]\s+glb\|gltf\|fbx\|obj\|stl/, "the export formats are documented nowhere else");
    assert.match(r.out, /start server: f blender start/);
    // Verbs a script would branch on, spelled out: usage text is the only machine-readable
    // surface this uck has, since it validates nothing (see the allow-list row below).
    for (const verb of ["add", "list", "set", "move", "rotate", "look_at", "duplicate", "delete", "material", "render", "save", "open", "info"]) {
      assert.match(r.out, new RegExp(`^\\s+${verb}\\b`, "m"), `${verb} missing from usage`);
    }
    assert.deepEqual(r.record.fetch, []);
    assert.deepEqual(r.record.child, [], "help must not even look for a blender binary");
  }
});

test("`status` answers whether the port is open, and never fails", async () => {
  // The one command that has to work with no server: it is how you find out there is no server.
  // Its probe is 1500 ms, so it is bounded without help. Both states are accepted, with the port
  // checked independently — otherwise a "stopped" assertion would pass by coincidence whenever a
  // real Blender is running, which is exactly the false pass this file has already been bitten by.
  const busy = await BUSY;
  const r = blender(["status"]);
  assert.equal(r.code, 0, r.err);
  const doc = JSON.parse(r.out);
  assert.equal(doc.ok, true, "status reports state; a down server is not a command failure");
  assert.match(doc.data, busy ? /^running/ : /^stopped/, `port ${busy ? "open" : "closed"} → ${doc.data}`);
  if (busy) assert.match(doc.data, /on 127\.0\.0\.1:9876/);
  else assert.match(doc.data, /log: /, "the log path is where a failed start gets diagnosed");
  assert.equal(r.record.child.length, 0, "status is a socket probe, not a pgrep");
});

test("`stop` with nothing running says so and exits 0, killing what pgrep names", { skip: await REAL_SERVER_UP }, async () => {
  // Idempotent teardown: a script may call this twice. With the child stub, pgrep yields no
  // pids, so the offline-visible branch is "not running"; the kill branch is checked from the
  // source instead of faked, because faking a pid list would test my fake.
  const r = blender(["stop"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { ok: true, data: "not running" });
  assert.deepEqual(
    r.record.child.map((c) => [c.cmd, c.args?.[0]]),
    [["pgrep", "-f"]],
    "the pid file alone is not trusted: " + JSON.stringify(r.record.child),
  );
  const { src } = strippedSource(MODULE);
  assert.ok(src.includes('spawnSync("pgrep", ["-f", "blender_server.py"]'), "the sweep is by script name, not pid file only");
  assert.ok(src.includes('process.kill(+p, "SIGKILL")'), "SIGKILL, so a wedged Blender still goes down");
});

test("a refused port names the exact command that would start the server", { skip: await PORT_FREE }, async () => {
  // Needs the port EMPTY: if something is listening, ECONNREFUSED cannot be produced and a fake
  // one would test the fixture rather than the uck's error branch.
  const r = blender(["ping"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /no blender server on 127\.0\.0\.1:9876/, r.err);
  assert.match(r.err, /--background --python .*blender_server\.py serve/, "the fix is copy-pasteable: " + r.err);
  assert.equal(r.out, "", "a connection failure prints nothing on stdout");
});

test("the client keeps no verb allow-list, so the usage text is documentation only", () => {
  // Deliberate pass-through, asserted from the dispatch chain rather than over a socket: any
  // token that is not start/stop/status becomes `{cmd, args}`. Two consequences worth naming:
  // `f blender frobnicate` is the server's problem, and the verb list above is NOT validation,
  // so a renamed server verb will not be caught on this side.
  const { src } = strippedSource(MODULE);
  assert.match(src, /if \(cmd === "start"\)[\s\S]*else if \(cmd === "stop"\)[\s\S]*else if \(cmd === "status"\)[\s\S]*else r = await request\(cmd, cmdArgs\);/);
  assert.doesNotMatch(src, /VALID_COMMANDS|KNOWN_VERBS/, "adding an allow-list changes which side reports a typo — update this row and the skipped ones");
});

test("no row here reaches a real Blender, and none can spawn one", () => {
  // A guard on this file's own claims. `start` is the only path that spawns `blender
  // --background` and then waits up to 30 s for the port; no test invokes it, and every child
  // spawn is stubbed, so neither the 30 s test nor a stray Blender process can appear.
  const { src } = strippedSource(MODULE);
  assert.match(src, /const PORT = 9876/, "if a BLENDER_PORT seam ever lands, un-skip the eight rows above and use an ephemeral port");
  assert.match(src, /PID_FILE = path\.join\(os\.tmpdir\(\), "f_blender_server\.pid"\)/, "the pid file this file deliberately never writes");
  const r = blender(["status"]);
  assert.equal(r.record.child.length, 0);
});

// ---- the eight rows the uck does not yet allow ----

test("a reply is printed as the raw JSON envelope, and ok:false is exit 1", { skip: UNPROVEN }, () => {});
test("the request frame is {cmd, args} on one newline-terminated line", { skip: UNPROVEN }, () => {});
test("numeric and JSON-ish arguments travel as STRINGS, unconverted", { skip: UNPROVEN }, () => {});
test("the argument list keeps empty strings, so positional slots cannot shift", { skip: UNPROVEN }, () => {});
test("a truncated or garbage reply is an error, not a crash or a printed undefined", { skip: UNPROVEN }, () => {});
test("a connection closed without a reply is reported as such", { skip: UNPROVEN }, () => {});
test("a server that accepts and never answers cannot look like success", { skip: UNPROVEN }, () => {});
test("an unknown verb reaches the server, which owns the error", { skip: UNPROVEN }, () => {});
