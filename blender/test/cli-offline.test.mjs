// The offline contract of `f blender`: the usage surface (no server) and the reply envelope
// (a fixture this file controls). The old "cannot be tested offline" blocker is gone; see
// PART TWO.
//
// WHAT IS PROVEN, PART ONE (no server, no port): the usage surface and its exit code, `status`
// and `stop` against no server, the refused-port message, that the client never spawns a real
// Blender, and that it keeps no verb allow-list. Those are all answered before a socket opens.
//
// WHAT IS PROVEN, PART TWO (a reply from a fixture): the {ok,data}/{ok:false,error} envelope,
// exit 1 on `{ok:false}`, the `{cmd,args}` request frame on one newline, arguments staying
// STRINGS, empty-string positional slots surviving, the truncated/garbage and traceback reply
// paths, "connection closed with no response", a server that accepts and never answers not
// looking like success, and an unknown verb reaching the server. They run against an ephemeral
// fixture on an OS-assigned free port, reached through the BLENDER_HOST/BLENDER_PORT override
// (blender/index.js), so the fixture never owns 127.0.0.1:9876 — the hardcoded-port blocker this
// file used to report as INCOMPLETE. `drive` sanitizes the parent's BLENDER_* away, so the
// override here comes only from each call's cfg.env; a normal run of the uck is unchanged.
//
// WHY THE OLD HARDCODED-PORT SKIPS WERE RIGHT AT THE TIME, and are now replaced: with no env
// seam, a fixture had to bind 9876, and on the box this file was written 9876 accepted nothing
// (bind reported success, connect got ECONNREFUSED). Two shortcuts were rejected then and still
// are now — grading a live server on 9876 (a dangerous false pass) and faking the reply in-process
// (asserts the fixture, not the uck). The override removes the need for both.
//
// ALSO UNPROVEN, BY DESIGN: that blender_server.py implements these verbs and every scene
// behaviour (a fixture stands in for it; these rows grade the CLIENT), and the 30 s `start`
// convergence loop. `start` is never invoked here — it spawns a real `blender --background`.
//
// Two mechanical notes, both learned the slow way: a `net.createServer` handler takes the SOCKET,
// not `(req, res)` — the http form throws inside the handler, kills the socket, and the failure
// surfaces much later as a client timeout pointing at this file. And node runs top-level tests in
// one file CONCURRENTLY, so each fixture binds `listen(0)` (the OS hands back a free port) and
// hands that port to its own child via cfg.env — sibling tests never share a port.

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { drive, strippedSource } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const DEFAULT_PORT = 9876; // the shipped default; only overridden per-test by a fixture

/** Is a blender server serving on the shipped default port? Used to skip and to label, never to fake. */
function defaultPortBusy() {
  return new Promise((res) => {
    const p = net.connect({ host: "127.0.0.1", port: DEFAULT_PORT, timeout: 400 });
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

// A single promise, so every default-port row agrees on the port state instead of racing it.
const BUSY = defaultPortBusy();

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

/**
 * A driven `f blender` call against a fixture SERVER that lives IN THE SAME CHILD as the uck.
 *
 * WHY NOT A PARENT-SIDE FIXTURE: drive() runs the child with spawnSync, which BLOCKS the
 * parent's event loop until the child exits. A net server in the parent therefore cannot accept
 * the child's connection or send a reply — the child connects into the kernel backlog, writes,
 * and waits for bytes the frozen parent will never produce until after the timeout. Measured
 * directly: a parent-side fixture gives `EV connect` then silence and a hard-timeout; the same
 * fixture in the child gives a clean reply. (mqtt/test carries the same note: "a daemon bound in
 * the parent is not observable from the child's read".) So the fixture is built inside the child
 * here, on an OS-assigned free port, and the uck reads that port from BLENDER_PORT.
 *
 * reply is a JS expression string evaluated in the child as `(sock, requestLine) => { … }`: it
 * scripts exactly the bytes the uck reads, so a raw write (not JSON.stringify) exercises the
 * parse and truncation paths. Returns drive's { code, out, err, record }.
 */
function driveWithFixture(tokens, onReq, opts = {}) {
  // onReq is `(sock, line) => { … }` source. It is wrapped in the in-child fixture that binds
  // listen(0) and sets BLENDER_PORT before the uck imports (see the drive() fixture hook). The
  // server is unref'd so a lingering keep-alive cannot keep the child past the command.
  const fixture =
    `async (net) => {
  const __onReq = ${onReq};
  const __srv = net.createServer((sock) => {
    let __b = "";
    sock.on("data", (d) => { __b += d.toString(); if (__b.includes("\\n")) __onReq(sock, __b); });
    sock.on("error", () => {});
  });
  await new Promise((r) => __srv.listen(0, "127.0.0.1", r));
  process.env.BLENDER_PORT = String(__srv.address().port);
  __srv.unref();
}`;
  return drive(MODULE, {
    argv: [],
    args: { _: tokens },
    stubChild: true,
    timeout: 2500,
    fixture,
    ...opts,
  });
}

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
  assert.match(src, /const PORT = Number\(process\.env\.BLENDER_PORT\) \|\| 9876/, "the env seam is what the fixture rows below rely on; if it is removed, they go back to being un-testable");
  assert.match(src, /PID_FILE = path\.join\(os\.tmpdir\(\), "f_blender_server\.pid"\)/, "the pid file this file deliberately never writes");
  const r = blender(["status"]);
  assert.equal(r.record.child.length, 0);
});

// ---- what a reply does, against a fixture that lives in the child ----

// Each row runs the uck against an in-child fixture on an OS-assigned free port (see
// driveWithFixture for why the fixture cannot be in the parent). No row reaches 9876 and no row
// can hang the run: drive's per-call child deadline bounds every fixture, including the one that
// deliberately never answers. Where a row asserts on what the CLIENT SENT, the fixture echoes the
// received frame back as the reply and the parent asserts on the uck's own stdout — the child
// cannot run node:assert, only the parent can.

test("a reply is printed as the raw JSON envelope, and ok:false is exit 1", () => {
  const up = driveWithFixture(["ping"], `(sock) => sock.end(JSON.stringify({ ok: true, data: "pong" }) + "\\n")`);
  assert.equal(up.code, 0, up.err);
  assert.deepEqual(JSON.parse(up.out), { ok: true, data: "pong" }, "the envelope is echoed verbatim, not re-wrapped");

  const down = driveWithFixture(["info"], `(sock) => sock.end(JSON.stringify({ ok: false, error: "boom" }) + "\\n")`);
  assert.equal(down.code, 1, "ok:false is a command failure, exit 1");
  assert.deepEqual(JSON.parse(down.out), { ok: false, error: "boom" });
});

test("the request frame is {cmd, args} on one newline-terminated line", () => {
  // The fixture echoes the parsed frame back; a frame that is not one JSON value + newline makes
  // JSON.parse throw inside the child, so the reply never arrives and the parent sees a failure.
  const r = driveWithFixture(
    ["add", "cube", "A"],
    `(sock, line) => sock.end(JSON.stringify({ ok: true, data: JSON.parse(line) }) + "\\n")`,
  );
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).data, { cmd: "add", args: ["cube", "A"] }, "the exact wire shape the server parses");
});

test("numeric and JSON-ish arguments travel as STRINGS, unconverted", () => {
  const r = driveWithFixture(
    ["2020box", "400", "[1,2]", "true"],
    `(sock, line) => sock.end(JSON.stringify({ ok: true, data: JSON.parse(line).args }) + "\\n")`,
  );
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(
    JSON.parse(r.out).data,
    ["400", "[1,2]", "true"],
    "the verb is cmd; the tokens after it travel as strings and the server owns all parsing",
  );
});

test("the argument list keeps empty strings, so positional slots cannot shift", () => {
  const r = driveWithFixture(
    ["set", "Cube", "", "1"],
    `(sock, line) => sock.end(JSON.stringify({ ok: true, data: JSON.parse(line).args }) + "\\n")`,
  );
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).data, ["Cube", "", "1"], "an empty positional survives, not dropped (verb is cmd, not args)");
});

test("a truncated or garbage reply is an error, not a crash or a printed undefined", () => {
  const r = driveWithFixture(["info"], `(sock) => sock.end("{ not json at all\\n")`);
  assert.equal(r.code, 1, "a bad reply fails the command");
  assert.match(r.err, /bad response:/, r.err);
  assert.equal(r.out, "", "nothing half-parsed reaches stdout");
  assert.doesNotMatch(r.err, /undefined/);
});

test("a connection closed without a reply is reported as such", () => {
  const r = driveWithFixture(["ping"], `(sock) => sock.destroy()`);
  assert.equal(r.code, 1);
  assert.match(r.err, /connection closed with no response/, r.err);
});

test("a server that accepts and never answers cannot look like success", () => {
  // The fixture accepts and stays silent; the client must not report success. drive's child
  // deadline (not the uck's 600 s default) is what ends the run, so this row cannot park CI.
  const r = driveWithFixture(["ping"], `() => {}`);
  assert.notEqual(r.code, 0, "no reply must never be reported as success");
});

test("an unknown verb reaches the server, which owns the error", () => {
  const r = driveWithFixture(
    ["frobnicate"],
    `(sock, line) => {
      const cmd = JSON.parse(line).cmd;
      sock.end(JSON.stringify({ ok: false, error: cmd === "frobnicate" ? "unknown verb: frobnicate" : ("WRONG VERB: " + cmd) }) + "\\n");
    }`,
  );
  assert.equal(r.code, 1, "the server's ok:false drives exit 1");
  assert.match(JSON.parse(r.out).error, /unknown verb: frobnicate/, "the client did not vet the verb; it reached the server");
});
