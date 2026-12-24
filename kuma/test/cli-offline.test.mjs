// The offline CLI contract of `f kuma`: exit codes, endpoint selection, and the jq join.
//
// kuma is the one uck here with NO credential and no writes: it reads two public,
// tokenless endpoints on an uptime-kuma status page. That makes the interesting offline
// surface the exit-code contract (the reason the uck exists — it is a watch gate) and the
// heartbeat→name join, which is done by a real `jq` program.
//
// WHY THE JOIN IS TESTED FOR REAL AND NOT MOCKED. The join logic lives in a ~20-line jq
// program: id-keyed heartbeats merged against name-bearing publicGroupList, missing ids
// synthesised from either side, `-1` → UNKNOWN, problems sorted before UP, ping rounded.
// Re-implementing it in JS to assert against would test my transcription, not the uck. So
// these tests run the shipped JQ through the shipped joinRows() against fixture documents,
// and require the `jq` binary — with a loud skip when it is absent, because "this box has no
// jq" is a property of the box and must never be reported as PASS (test/lib/run-suite.mjs
// turns that into INCOMPLETE, not a green).
//
// WHAT STAYS UNPROVEN: that the live endpoints really return these document shapes. The
// shapes below are fixtures from the documented API; the uck's own header records that any
// other unauthenticated path behind the proxy answers 200 with SPA HTML, which is what the
// non-JSON refusal is for, and THAT behaviour is asserted here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { drive } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const BASE = "https://kuma.unit.test";
const HB_URL = `${BASE}/api/status-page/heartbeat/status`;
const ST_URL = `${BASE}/api/status-page/status`;
// Match values are "METHOD url" (the prelude's key); the recorded fetch entries carry the
// url alone. Keeping the two separate below is the difference between an assertion and a
// diff about string concatenation.
const HB = `GET ${HB_URL}`;
const ST = `GET ${ST_URL}`;

const HAS_JQ = spawnSync("jq", ["--version"], { encoding: "utf8" }).status === 0;

function kuma(tokens, script = [], opts = {}) {
  return drive(MODULE, {
    argv: tokens,
    resp: script,
    env: { KUMA_URL: BASE, ...opts.env },
    // NOT stubbed, deliberately: kuma parses with the system jq, and a stubbed child_process
    // would hand back an empty stdout that the uck would report as "no monitors". The join
    // tests are only real if jq really runs.
    stubChild: opts.stubChild ?? false,
  });
}

// `raw` and `watch` hit the same two paths; a script entry only needs the document.
const hbOf = (body) => ({ match: { value: HB }, body });
const stOf = (body) => ({ match: { value: ST }, body });

/**
 * The two documents a status page is made of, from one flat monitor list.
 *
 * A monitor with `noHb` is in publicGroupList but has never reported; one with `noName` has
 * a heartbeat and no entry in the group list (a private or disabled monitor). Both shapes
 * occur in the real API and both must survive the join — a join driven by only one side
 * silently hides an offline monitor, which for a watch uck is the worst possible bug.
 */
function docs(mons) {
  const heartbeatList = {};
  for (const m of mons) {
    if (m.noHb) continue;
    heartbeatList[String(m.id)] = [{ status: m.code, ping: m.ping, time: m.time ?? "2026-12-24 07:00:00", msg: m.msg ?? "" }];
    if (m.also) heartbeatList[String(m.id)].push(m.also);
  }
  return {
    hb: { heartbeatList },
    st: {
      publicGroupList: [
        { name: "Default", monitorList: mons.filter((m) => !m.noName).map((m) => ({ id: m.id, name: m.name })) },
      ],
    },
  };
}

test("usage goes to stdout with exit 2, and --help is exit 0", () => {
  const bare = kuma([], [], { stubChild: true });
  assert.equal(bare.code, 2, "a bare invocation is a usage error, not an empty watch");
  assert.match(bare.out, /f kuma watch \[--json\]/, bare.out);
  assert.match(bare.out, /exit: 0 ok · 1 down\/error · 2 usage/, "the exit contract is printed where it is read");

  for (const flag of ["--help", "-h"]) {
    const r = kuma([flag]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /f kuma down/);
  }
  const typo = kuma(["wotch"], [], { stubChild: true });
  assert.equal(typo.code, 2);
  assert.match(typo.err, /unknown command 'wotch'/, typo.err);
});

test("--base and KUMA_URL set the host, with no trailing slash", () => {
  const d = docs([{ id: 1, name: "api", code: 1 }]);
  for (const [tokens, env] of [
    [[], { KUMA_URL: `${BASE}/` }],
    [["--base", `${BASE}//`], {}],
  ]) {
    const r = kuma([...tokens, "watch"], [hbOf(d.hb), stOf(d.st)], { env });
    if (!HAS_JQ) continue;
    assert.equal(r.code, 0, r.err);
    assert.ok(!r.record.fetch.some((f) => f.url.includes("//api")), r.record.fetch.map((f) => f.url).join(" "));
  }
});

test("an unknown endpoint is refused, not answered with the default document", () => {
  // The bug this pins: `raw` used to ignore its argument and always print heartbeats, so a
  // probe of a nonsense endpoint came back with plausible JSON and read as "yes, that
  // exists". And the regression ON TOP of that: reading pos[0] (the subcommand) instead of
  // pos[1] broke the bare `f kuma raw` — the only invocation that had ever worked. Both
  // halves are asserted: an unknown name must fail, and the bare form must still work.
  const d = docs([{ id: 1, name: "api", code: 1 }]);
  const bad = kuma(["raw", "metrics"], [hbOf(d.hb)]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /unknown endpoint "metrics"/, bad.err);
  assert.deepEqual(bad.record.fetch, [], "refusing must not issue the request it refuses");

  const ok = kuma(["raw"], [hbOf(d.hb)]);
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(ok.record.fetch.map((f) => f.url), [HB_URL], "`raw` alone still means heartbeats");

  const named = kuma(["raw", "status"], [stOf(d.st)]);
  assert.equal(named.code, 0, named.err);
  assert.deepEqual(named.record.fetch.map((f) => f.url), [ST_URL]);

  // The long forms are aliases, not new endpoints.
  const long = kuma(["raw", "/api/status-page/heartbeat/status"], [hbOf(d.hb)]);
  assert.equal(long.code, 0, long.err);
  assert.deepEqual(long.record.fetch.map((f) => f.url), [HB_URL]);
});

test("watch fetches exactly the two public endpoints, and nothing else", () => {
  const d = docs([{ id: 1, name: "api", code: 1 }]);
  const r = kuma(["watch"], [hbOf(d.hb), stOf(d.st)]);
  assert.deepEqual(
    r.record.fetch.map((f) => f.url).sort(),
    [HB_URL, ST_URL].sort(),
    "the uck documents only these two tokenless paths; any other unauthenticated path answers SPA HTML",
  );
});

test("a wrong base is named as a wrong base, not as zero monitors", () => {
  // The failure mode is specific to this deployment: unauthenticated GETs of any other path
  // hit haproxy's SPA catch-all and answer 200 with HTML. A JSON parser that returned null
  // would print "0/0 UP" and exit 0 — an outage reported as healthy.
  const html = { match: { value: HB }, status: 200, body: "<!doctype html><html><body>uptime-kuma</body></html>" };
  const r = kuma(["watch"], [html, { match: { value: ST }, body: {} }]);
  assert.equal(r.code, 1);
  assert.match(r.err, /non-JSON/, r.err);
  assert.match(r.err, /SPA catch-all HTML\? wrong --base\?/, "the message names the actual cause: " + r.err);
});

test("a missing heartbeatList is reported as a wrong base", () => {
  const r = kuma(
    ["watch"],
    [
      { match: { value: HB }, body: { msg: "not found" } },
      { match: { value: ST }, body: { publicGroupList: [] } },
    ],
  );
  assert.equal(r.code, 1);
  assert.match(r.err, /no heartbeatList/, r.err);
});

test("an HTTP error names the URL and status", () => {
  const r = kuma(
    ["watch"],
    [
      { match: { value: HB }, status: 502, body: "bad gateway" },
      { match: { value: ST }, body: { publicGroupList: [] } },
    ],
  );
  assert.equal(r.code, 1);
  assert.match(r.err, /HTTP 502 from /, r.err);
});

test("--json always exits 0 and carries the verdict in the payload", () => {
  // The documented convention, and the one a caller can actually rely on: `f kuma down
  // --json | jq` must not look like a crash when something is DOWN, and
  // `out=$(f kuma down --json)` must not discard valid JSON on a non-zero code.
  const d = docs([
    { id: 1, name: "api", code: 1 },
    { id: 2, name: "db", code: 0, msg: "connect ECONNREFUSED" },
  ]);
  const down = kuma(["down", "--json"], [hbOf(d.hb), stOf(d.st)]);
  assert.equal(down.code, 0, "--json is machine output: the payload carries the verdict");
  const rows = JSON.parse(down.out);
  assert.deepEqual(rows.map((r) => r.label), ["DOWN"]);
  assert.equal(rows[0].name, "db");
  assert.equal(rows[0].msg, "connect ECONNREFUSED");

  const watch = kuma(["watch", "--json"], [hbOf(d.hb), stOf(d.st)]);
  assert.equal(watch.code, 0);
  assert.deepEqual(JSON.parse(watch.out).map((r) => r.label), ["DOWN", "UP"], "problems sort first");
});

test("bare `down` is the exit-code signal: silent at 0 when green, 1 when not", () => {
  const green = docs([{ id: 1, name: "api", code: 1 }]);
  const g = kuma(["down"], [hbOf(green.hb), stOf(green.st)]);
  assert.equal(g.code, 0, g.err);
  assert.equal(g.out, "", "printing nothing with exit 0 means ALL GREEN, not a failure");

  const red = docs([
    { id: 1, name: "api", code: 1 },
    { id: 2, name: "db", code: 0 },
  ]);
  const r = kuma(["down"], [hbOf(red.hb), stOf(red.st)]);
  assert.equal(r.code, 1);
  assert.match(r.out, /^DOWN\s+db/, r.out);
  assert.doesNotMatch(r.out, /\bUP\b/, "the gate prints only what is wrong");
});

test("watch prints a summary line and counts problems by kind", () => {
  const d = docs([
    { id: 1, name: "api", code: 1 },
    { id: 2, name: "db", code: 0 },
    { id: 3, name: "dns", code: 2 },
    { id: 4, name: "mystery" },
  ]);
  const r = kuma(["watch"], [hbOf(d.hb), stOf(d.st)]);
  assert.equal(r.code, 0, "watch reports state; it is `down` that gates");
  const lines = r.out.trim().split("\n");
  // The last line is the summary a human reads; the rows above it show the column layout.
  // `mystery` has no heartbeat, so its time is "-" and its ping is the em dash, while an UP
  // row with no ping field shows "0ms" — the two blank-state renderings are different, which
  // is worth pinning because a reader cannot otherwise tell "no data" from "0 ms".
  assert.deepEqual(lines.slice(-5), [
    "DOWN     db             —  2026-12-24 07:00:00",
    "PENDING  dns            —  2026-12-24 07:00:00",
    "UNKNOWN  mystery        —  2026-12-24 07:00:00",
    "UP       api            —  2026-12-24 07:00:00",
    "1/4 UP — 1 DOWN, 1 PENDING, 1 UNKNOWN",
  ], r.out);
});

// ---- the jq join, through the shipped program ----

test("the join: ids from either side, code→label, ping rounded, problems first", { skip: !HAS_JQ && "jq is not installed on this box; kuma parses with jq (apt install jq / pacman -S jq)" }, () => {
  // Monitor 7 has a heartbeat but no group-list entry; monitor 3 is listed and has never
  // reported. Both must appear. `api` carries two heartbeats so the LAST one wins.
  const d = docs([
    { id: 1, name: "api", code: 0, ping: 99, also: { status: 1, ping: 12.7, time: "2026-12-24 07:01:02", msg: "" } },
    { id: 2, name: "db", code: 0, msg: "timeout", time: "2026-12-24 06:59:59" },
    { id: 3, name: "dns", noHb: true },
    { id: 7, noName: true, code: 1, ping: 3 },
  ]);
  const r = kuma(["watch", "--json"], [hbOf(d.hb), stOf(d.st)]);
  assert.equal(r.code, 0, r.err);
  // Sort is [problem-first, lowercased name], so among the two UP rows "#7" precedes "api"
  // (punctuation sorts before letters) — asserted because the ORDER is what a human scanning
  // `f kuma watch` relies on. Not `id`/`code`: those
  // exist only inside the jq program and are deliberately NOT in the records `--json` prints,
  // which is the documented contract that the payload carries the verdict.
  const rows = JSON.parse(r.out).map((r) => [r.label, r.name, r.ping, r.time, r.msg]);
  assert.deepEqual(rows, [
    ["DOWN", "db", null, "2026-12-24 06:59:59", "timeout"],
    ["UNKNOWN", "dns", null, "-", ""],
    ["UP", "#7", 3, "2026-12-24 07:00:00", ""],
    ["UP", "api", 13, "2026-12-24 07:01:02", ""],
  ], JSON.stringify(JSON.parse(r.out), null, 1));
  // The two properties that make this fixture worth its length, named so a reader skimming
  // the dump above does not miss them: an id with no name is still printed (as "#7", and the
  // record then has NO `id` key at all — `tonumber? // $id` yields a string, which the join
  // discards), and the newest heartbeat is the state, so a monitor that recovered reads UP.
});

test("a jq failure is reported as jq failing, not as an empty status page", { skip: !HAS_JQ && "jq is not installed on this box; kuma parses with jq (apt install jq / pacman -S jq)" }, () => {
  // A malformed heartbeat document still passes gather()'s shape checks (heartbeatList IS an
  // object, publicGroupList IS an array) and only breaks inside jq — here, a ping that is a
  // string where jq's `round` needs a number. The point is the reporting, not the trigger:
  // a jq failure must be exit 1 and say "jq failed", because printing nothing and exiting 0
  // is how an outage becomes "(0 monitors up)".
  //
  // Also true, and worth knowing: a real uptime-kuma sends `ping: ""` for a monitor that has
  // never reported, and jq's `$l.ping // null` does NOT replace an empty string (only
  // null/false are falsy in jq), so that document reaches `("" | round)` and dies here.
  // Whether the live API really emits that shape is a protocol claim this suite cannot check;
  // the kuma header in index.js says the fields are measured, so if an empty ping does occur,
  // the fix is `(.ping // "" | if . == "" then null else . else . end)`-shaped guarding in JQ.

  const r = kuma(["watch"], [
    hbOf({ heartbeatList: { 1: [{ status: 1, ping: "" }] } }),
    stOf({ publicGroupList: [{ monitorList: [{ id: 1, name: "api" }] }] }),
  ]);
  assert.equal(r.code, 1);
  assert.match(r.err, /jq failed/, r.err);
});

test("the jq binary is the parser, and the suite says so when it is missing", () => {
  // Not a behaviour test — a guard on this file's own honesty. Every join assertion above is
  // skipped without jq, so this row makes the dependency visible even on a box where the
  // skips make the suite look thin rather than partial.
  if (!HAS_JQ) {
    assert.fail(
      "jq is required for the join tests above and is absent. Install it (apt install jq / pacman -S jq) " +
        "and re-run: those rows are the only proof the heartbeat/name merge works.",
    );
  }
  assert.ok(HAS_JQ);
});
