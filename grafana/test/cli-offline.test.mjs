// The offline CLI contract of `f grafana`: what URL each verb builds, which auth header it
// attaches, what it does with a locked store, and which exit code a caller can gate on.
//
// WHAT IS PROVEN AND WHAT IS NOT. Grafana is an HTTP API; the shapes that decide whether a
// command works at all are the request (path, method, `Authorization: Bearer`) and the exit
// code, and both are fully observable offline — the driver replaces fetch in the child, so a
// request is recorded and answered from a script rather than sent. What an offline suite
// CANNOT prove is the response semantics: that /api/health really returns {database,
// version}, that a datasource proxy reply has data.result, that /api/search accepts
// type=dash-db. Those were measured against the live instance and stay unproven here.
//
// THE FLAG-BLINDNESS CASES ARE THE REASON THIS FILE EXISTS. `f grafana dash ls --json` once
// fed the literal token "--json" to the dashboard SEARCH and printed "(no dashboards)" with
// exit 0 while two dashboards existed, and `f grafana ds --json` answered
// `no datasource: --json`. f hands an uck `args = { _: argv }` unless it declares an argv
// hook, so a flag left in the token stream is indistinguishable from a positional. Every
// flag case below therefore asserts BOTH halves: the flag changed the output shape, AND the
// flag is not visible in the request the uck built.
//
// Exit codes: 0 success (including an empty answer), 1 refusal/HTTP failure. `--json` must
// exit 0 on "nothing matched" so `| jq` is safe — that convention is asserted per verb.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { drive } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const BASE = "https://grafana.unit.test";  // (not named URL: that shadows the global this file also needs)
const TOKEN = "glsa_unit_test_token";

/**
 * Drive `f grafana …` against a scripted Grafana at a fixed base, with no real creds.
 *
 * `path` is written WITHOUT the base (readable, and the assertion is about the path the uck
 * built); the match value is assembled here as `METHOD + base + path`, which is exactly what
 * the prelude compares. Script order is significance order, so a longer path must be listed
 * before a prefix of it — the two datasources calls in the `query` cases are the example.
 */
function grafana(argv, script = [], opts = {}) {
  return drive(MODULE, {
    argv,
    env: { GRAFANA_URL: BASE, GRAFANA_TOKEN: TOKEN, ...opts.env },
    resp: script.map((s) => ({ ...s, match: { value: `${s.method ?? "GET"} ${BASE}${s.path}` } })),
    stubChild: true,
    ...opts,
  });
}

const DASH = (uid, title, folder = "Ops") => ({ uid, title, folderTitle: folder, type: "dash-db" });

test("--help is exit 0 and lists every verb, including the raw passthrough", () => {
  for (const flag of ["--help", "-h"]) {
    const r = grafana([flag]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /f grafana health/);
    assert.match(r.out, /f grafana query/);
    assert.match(r.out, /<METHOD> <path>/, "the raw passthrough has to be documented to be usable");
    assert.match(r.out, /grafana-host/, "the cred names are part of the help, not the readme");
    assert.deepEqual(r.record.fetch, [], "--help must not touch the server");
  }
});

test("health is the one verb that needs no token, and the bare form prints pairs", () => {
  const r = grafana(["health"], [{ path: "/api/health", body: { database: "ok", version: "11.6.1" } }]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "database=ok version=11.6.1");
  const [req] = r.record.fetch;
  assert.equal(req.url, `${BASE}/api/health`);
  assert.equal(req.headers.authorization, undefined, "health is unauthenticated: a down Grafana must still answer");
});

test("health works with NO credential at all (a token must not be required to ask if it is up)", () => {
  const r = drive(MODULE, {
    argv: ["health"],
    env: { GRAFANA_URL: BASE },
    resp: [{ match: { value: `GET ${BASE}/api/health` }, body: { database: "ok", version: "11.6.1" } }],
    stubChild: true,
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /version=11\.6\.1/);
});

test("--json on health prints one parseable document and nothing else", () => {
  const r = grafana(["health", "--json"], [{ path: "/api/health", body: { database: "ok", version: "11.6.1" } }]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { database: "ok", version: "11.6.1" }, "exactly one JSON document: " + r.out);
});

test("ds lists datasources with the fields a human pipes into the next command", () => {
  const r = grafana(["ds"], [
    {
      path: "/api/datasources",
      body: [{ uid: "prom", type: "prometheus", name: "Prometheus", url: "http://prom:9090", access: "proxy" }],
    },
  ]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "prom  prometheus  Prometheus  http://prom:9090  access=proxy");
});

test("ds --json is the array, and `--json` never becomes the search string", () => {
  // The flag-blindness regression, in its original shape: `ds --json` answered
  // `no datasource: --json` because the token was read as the positional name.
  const rows = [{ uid: "prom", type: "prometheus", name: "Prometheus", url: "", access: "proxy" }];
  const r = grafana(["ds", "--json"], [{ path: "/api/datasources", body: rows }]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), rows);
  assert.ok(!r.out.includes("--json") && !r.err.includes("--json"), "the flag must not surface anywhere: " + r.err);
});

test("ds <name> matches case-insensitively on name or uid and prints one object", () => {
  const rows = [
    { uid: "abc", name: "Loki", type: "loki" },
    { uid: "prom", name: "Prometheus", type: "prometheus" },
  ];
  const r = grafana(["ds", "PROM"], [{ path: "/api/datasources", body: rows }]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), rows[1]);
});

test("an unknown datasource name is a refusal that points at the listing verb", () => {
  const r = grafana(["ds", "influx"], [{ path: "/api/datasources", body: [{ uid: "prom", name: "Prometheus" }] }]);
  assert.equal(r.code, 1);
  assert.match(r.err, /no datasource: influx/, r.err);
});

test("dash ls encodes the query and never sends a flag as the query", () => {
  const r = grafana(["dash", "ls", "host", "--json"], [
    { path: "/api/search?type=dash-db&query=host", body: [DASH("abc123", "Host load")] },
  ]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), [DASH("abc123", "Host load")]);
  assert.match(r.record.fetch[0].url, /[?&]query=host(&|$)/, r.record.fetch[0].url);
});

test("dash ls with a query that needs encoding does not break the URL", () => {
  const r = grafana(["dash", "ls", "node & cpu"], [
    { path: "/api/search?type=dash-db&query=node%20%26%20cpu", body: [] },
  ]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "(no dashboards)", "an empty result is prose, and exit 0: " + r.out);
  assert.ok(!/[&?]query=node & cpu/.test(r.record.fetch[0].url), "raw spaces/& would truncate the query");
});

test("dash ls with no query asks for every dashboard", () => {
  const r = grafana(["dash", "ls"], [{ path: "/api/search?type=dash-db&query=", body: [DASH("a", "A")] }]);
  assert.ok(r.record.fetch[0].url.endsWith("query="), "an empty query is still sent: " + r.record.fetch[0].url);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "a  [Ops]  A", "the folder label comes from folderTitle, which is what /api/search returns");
});

test("dash get prints a panel summary, and --json prints the raw model", () => {
  const model = { dashboard: { title: "Host load", version: 7, panels: [{ id: 1, type: "timeseries", title: "CPU" }] } };
  const bare = grafana(["dash", "get", "abc123"], [{ path: "/api/dashboards/uid/abc123", body: model }]);
  assert.equal(bare.code, 0, bare.err);
  assert.deepEqual(
    bare.out.trim().split("\n"),
    ['uid=abc123 title="Host load" version=7 panels=1', '  1  timeseries  "CPU"'],
  );
  const json = grafana(["dash", "get", "abc123", "--json"], [{ path: "/api/dashboards/uid/abc123", body: model }]);
  assert.deepEqual(JSON.parse(json.out), model);
});

test("dash get needs a uid; the usage line is the error", () => {
  const r = grafana(["dash", "get"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /usage: f grafana dash get <uid>/, r.err);
  assert.deepEqual(r.record.fetch, [], "a usage error must not query the API");
});

test("an unknown dash subcommand names what was typed and what is allowed", () => {
  const r = grafana(["dash", "del", "abc"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown dash subcommand: del \(want ls\|get\)/, r.err);
});

test("query resolves the datasource by exact name, then substring, then type", () => {
  const cases = [
    { name: undefined, expect: "prom-1", ds: [{ uid: "prom-1", name: "Prometheus", type: "prometheus" }] },
    { name: "PROM", expect: "prom-1", ds: [{ uid: "prom-1", name: "Prometheus", type: "prometheus" }] },
    { name: "mimir", expect: "m-1", ds: [{ uid: "m-1", name: "Mimir", type: "prometheus" }] },
    { name: "prometheus", expect: "t-1", ds: [{ uid: "t-1", name: "Remote", type: "prometheus" }] },
  ];
  for (const c of cases) {
    const argv = ["query", "up"];
    if (c.name) argv.push("--ds", c.name);
    const r = grafana(argv, [
      // Order matters: the proxy path also starts with /api/datasources, so the specific
      // entry has to be listed first for the prefix match to be significance-ordered.
      {
        path: `/api/datasources/uid/${c.expect}/resources/api/v1/query?query=up`,
        body: { status: "success", data: { result: [] } },
      },
      { path: "/api/datasources", body: c.ds },
    ]);
    assert.equal(r.code, 0, `${c.name}: ${r.err}`);
    assert.match(r.record.fetch[1].url, new RegExp(`/uid/${c.expect}/resources/`), r.record.fetch[1].url);
    assert.equal(r.out.trim(), "(no series)", "an empty vector is prose, exit 0");
  }
});

test("query encodes the PromQL, including braces and a pipe", () => {
  const promql = 'rate(http_requests_total{job="api"}[5m]) > 0 | foo';
  const r = grafana(["query", promql], [
    {
      path: `/api/datasources/uid/p/resources/api/v1/query?query=${encodeURIComponent(promql)}`,
      body: { data: { result: [] } },
    },
    { path: "/api/datasources", body: [{ uid: "p", name: "Prometheus" }] },
  ]);
  assert.equal(r.code, 0, r.err);
  const url = r.record.fetch[1].url;
  assert.ok(url.includes(encodeURIComponent(promql)), "unencoded {}/| would truncate the query: " + url);
});

test("query prints `labels => value`, dropping __name__", () => {
  const r = grafana(["query", "up"], [
    {
      path: "/api/datasources/uid/p/resources/api/v1/query?query=up",
      body: {
        data: {
          result: [
            { metric: { __name__: "up", job: "api", instance: "10.1.0.5:8080" }, value: [1700000000, "1"] },
            { metric: { __name__: "up" }, value: [1700000000, "0"] },
          ],
        },
      },
    },
    { path: "/api/datasources", body: [{ uid: "p", name: "Prometheus" }] },
  ]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.trim().split("\n"), [
    'job="api",instance="10.1.0.5:8080" => 1',
    "up => 0",
  ], r.out);
});

test("a missing datasource is a refusal naming the one asked for", () => {
  const r = grafana(["query", "up", "--ds", "influx"], [{ path: "/api/datasources", body: [{ uid: "p", name: "Prometheus" }] }]);
  assert.equal(r.code, 1);
  assert.match(r.err, /no datasource matching "influx"/, r.err);
  assert.match(r.err, /f grafana ds/, r.err);
  assert.equal(r.record.fetch.length, 1, "it must refuse BEFORE issuing the query");
});

test("query needs a PromQL argument", () => {
  const r = grafana(["query"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /usage: f grafana query/, r.err);
});

test("a raw call reaches the path verbatim and parses a shell-quoted body", () => {
  const r = grafana(["POST", "/api/folders", '{"title":"Ops"}'], [
    { method: "POST", path: "/api/folders", body: { id: 4, title: "Ops" } },
  ]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].method, "POST");
  assert.deepEqual(JSON.parse(r.record.fetch[0].body), { title: "Ops" });
  assert.equal(r.record.fetch[0].headers["content-type"], "application/json", "a body without a content-type is a 400");
  assert.equal(r.record.fetch[0].headers.authorization, `Bearer ${TOKEN}`);
});

test("a raw call with no path is a usage error", () => {
  const r = grafana(["GET"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /usage: f grafana GET \/api\/path/, r.err);
});

test("an unknown verb is refused rather than treated as a raw path", () => {
  const r = grafana(["dashboards"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown command: dashboards/, r.err);
  assert.deepEqual(r.record.fetch, [], "a typo must not reach the API");
});

test("no token means a refusal that names the cred and the fix, with no request sent", () => {
  const r = drive(MODULE, { argv: ["ds"], env: { GRAFANA_URL: BASE }, stubChild: true });
  assert.equal(r.code, 1);
  assert.match(r.err, /no grafana-token/, r.err);
  assert.match(r.err, /f creds set grafana-token/, "the copyable fix must be in the message: " + r.err);
  assert.deepEqual(r.record.fetch, [], "a cred refusal must not probe the server");
});

test("every request carries a bounded timeout, not an unbounded fetch", () => {
  // A Grafana that accepts the connection and never replies is not a slow command, it is a
  // process that never exits. AbortSignal.timeout() is the bound; recording the signal's
  // reason is how a suite checks it exists without waiting 20 seconds for it to fire.
  const r = grafana(["health"], [{ path: "/api/health", body: { database: "ok", version: "x" } }]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.record.fetch[0].timeout != null, "an unbounded fetch is a process that never exits: " + JSON.stringify(r.record.fetch[0]));
});

test("an HTTP error keeps the status, the verb, the path and Grafana's message", () => {
  const r = grafana(["ds", "--json"], [
    { path: "/api/datasources", status: 403, body: { message: "Permission denied" } },
  ]);
  assert.equal(r.code, 1);
  assert.match(r.err, /HTTP 403 GET \/api\/datasources: Permission denied/, r.err);
});

test("a non-JSON error body is still reported, truncated, not swallowed", () => {
  // haproxy in front of Grafana answers 502 with an HTML page. A JSON-only error path would
  // print `undefined` and leave someone debugging the API instead of the proxy.
  const html = "<html><body><h1>502 Bad Gateway</h1>" + "x".repeat(500) + "</body></html>";
  const r = grafana(["health"], [{ path: "/api/health", status: 502, body: html, statusText: "Bad Gateway" }]);
  assert.equal(r.code, 1);
  assert.match(r.err, /HTTP 502/, r.err);
  assert.match(r.err, /502 Bad Gateway/, "the body is the diagnosis: " + r.err);
  assert.ok(r.err.length < 400, "an HTML body must be truncated, got " + r.err.length + " bytes");
});

test("a transport failure names the code, not a stack", () => {
  const r = drive(MODULE, {
    argv: ["health"],
    env: { GRAFANA_URL: "https://grafana.down.test" },
    resp: [{ match: { value: "GET https://grafana.down.test/api/health" }, transportError: "fetch failed", causeCode: "ECONNREFUSED" }],
    stubChild: true,
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /request failed: ECONNREFUSED/, r.err);
  assert.doesNotMatch(r.err, /at\s|Error:/, "a stack is not actionable: " + r.err);
});

test("creds are read through one `f creds lookup`, and nothing is invented on a miss", () => {
  // grafana reads creds through `f creds lookup … --raw` in a child process (unlike the
  // C0 ucks, which are handed a credsApi). With the driver's child stub, that spawn returns
  // status 0 and empty stdout, so the observable offline behaviour is "no value found" — and
  // the refusal must still say what is missing rather than crash on a null token.
  const r = drive(MODULE, { argv: ["ds"], env: { GRAFANA_URL: BASE }, stubChild: true });
  assert.equal(r.code, 1);
  assert.match(r.err, /grafana-token/, r.err);
  assert.deepEqual(r.record.child.map((c) => c.cmd), ["f"], "one creds spawn, no guessing from files: " + JSON.stringify(r.record.child));
  assert.deepEqual(
    r.record.child[0].args,
    ["creds", "lookup", "grafana-token", "--raw"],
    JSON.stringify(r.record.child[0].args),
  );
});

test("--url overrides the environment and gains the https scheme", () => {
  const r = drive(MODULE, {
    argv: ["health", "--url", "g.internal:3000"],
    env: { GRAFANA_URL: BASE, GRAFANA_TOKEN: TOKEN },
    resp: [{ match: { value: "GET https://g.internal:3000/api/health" }, body: { database: "ok", version: "1" } }],
    stubChild: true,
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].url, "https://g.internal:3000/api/health");
});

test("a trailing slash on the base cannot produce a double slash", () => {
  const r = drive(MODULE, {
    argv: ["health"],
    env: { GRAFANA_URL: `${BASE}/`, GRAFANA_TOKEN: TOKEN },
    resp: [{ match: { value: `GET ${BASE}/api/health` }, body: { database: "ok", version: "1" } }],
    stubChild: true,
  });
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.record.fetch[0].url.includes("//api"), r.record.fetch[0].url);
});
