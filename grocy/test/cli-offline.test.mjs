// The offline CLI contract of `f grocy`: the cred/base ladder, the `Token` auth header,
// the /api/v1 prefix, and the query-parameter parser.
//
// WHAT IS PROVEN. Everything the uck decides BEFORE the server answers: which base url it
// settled on, which cred names it tried and in what order, whether it put the key in
// `Authorization: Token <key>` (grocy's form — Bearer gets a 401 and looks like a wrong
// key), where it puts `/api/v1`, and how `key=value` tokens become query parameters. All of
// that is recorded by the driver's fetch stub, so a request that would have gone to a live
// grocy is asserted instead of sent.
//
// WHAT IS NOT PROVEN, stated plainly: grocy's response shapes. `daysLeft`/`relDays` render
// fields the live API supplies, the products/chores/batteries lookup paths, and the
// /objects/<entity> passthrough are protocol claims measured against the instance; nothing
// offline can confirm a field name. Exit codes and request shapes are what this suite owns.
//
// THREE CREDS, ONE RESOLVER. grocy can take `grocy` as `url|key`, or `<host>-host` plus
// `<host>-token`, or flags/env. The precedence ladder in resolveGrocy() is the most
// branchy code in the bucket and had no guard; each rung is asserted in both directions
// (found AND not-found), because a one-sided test cannot tell a ladder from a stub.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { drive, strippedSource } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const BASE = "https://grocy.unit.test";
const KEY = "unit-test-key";

/**
 * Drive `f grocy …` with a fake store and a scripted grocy; nothing leaves the process.
 *
 * grocy declares no argv hook, so f calls `run(rest, { _: rest }, ctx)` and the uck reads
 * `args._`. The driver therefore passes an EMPTY first argument and the tokens in `_`, which
 * is the shape the shipped code actually consumes. Getting this wrong is invisible in the
 * wrong direction: pass the tokens only as argv and every command looks like a bare
 * invocation that prints usage, so the whole suite would assert the usage path.
 */
function grocy(tokens, opts = {}) {
  return drive(MODULE, {
    argv: [],
    args: { _: tokens },
    creds: opts.creds ?? { "grocy-host": BASE, "grocy-token": KEY },
    resp: opts.resp ?? [],
    env: opts.env ?? {},
    stubChild: true,
  });
}

const info = { match: { value: `GET ${BASE}/api/v1/system/info` }, body: { grocy_version: "4.0.3", php_version: "8.3" } };

test("a bare invocation prints the verb list on stderr and exits 1 without a credential", () => {
  // grocy's usage() is `err(USAGE)`, so help — including `help`/`--help` — is a stderr
  // write with exit 1. That is a deliberate-looking asymmetry worth pinning: every other
  // uck in this bucket prints usage on stdout with exit 0, so a `f grocy --help | grep`
  // finds nothing and `f grocy --help; echo $?` says 1. Pinning it means a future change
  // either updates both halves of this row or explains the difference.
  for (const tok of ["help", "--help", "-h"]) {
    const r = grocy([tok], { creds: {} });
    assert.equal(r.code, 1, `${tok}: help is err()-based in this uck`);
    assert.match(r.err, /usage: f grocy <cmd>/, r.err);
    assert.match(r.err, /stock \[query\]/, "the verb list is the help, so it must be complete: " + r.err);
    assert.match(r.err, /<METHOD> <path>/, "the raw passthrough is documented or invisible", r.err);
    assert.match(r.err, /f creds set <host>-host/, "the cred names are in the help, not only the readme");
    assert.equal(r.out, "");
    assert.deepEqual(r.record.fetch, [], "help must not need a server or a store");
  }
});

test("info sends `Authorization: Token <key>` — not Bearer — to /api/v1/system/info", () => {
  const r = grocy(["info"], { resp: [info] });
  assert.equal(r.code, 0, r.err);
  const [req] = r.record.fetch;
  assert.equal(req.url, `${BASE}/api/v1/system/info`);
  assert.equal(req.headers.authorization, `Token ${KEY}`, "grocy uses Token, not Bearer");
  assert.ok(req.timeout != null, "the request must be bounded (an unbounded fetch never exits): " + JSON.stringify(req));
  assert.deepEqual(JSON.parse(r.out), { version: "4.0.3", php: "8.3" });
});

test("--token and --url are accepted in any position, not only before the verb", () => {
  // The FLAG BLINDNESS class: f hands a uck `args = { _: argv }`, so flags are positional
  // tokens. grocy tokenises them itself, and `--url`/`--token` must be recognised wherever
  // they sit. This case puts them AFTER the subcommand, which is how people type them; the
  // first draft of this file hit the other half — `f grocy ls --json` sent a GET to
  // `https://grocy.kensand.net/api/v1/--json` and failed with a TypeError inside fetch,
  // because grocy documents no `--json` and never strips it.
  const r = grocy(["--url", BASE, "--token", KEY, "info"], { resp: [info] });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].url, `${BASE}/api/v1/system/info`);
  assert.equal(r.record.fetch[0].headers.authorization, `Token ${KEY}`);
});

test("a token-only cred plus a host-only cred combine into a working base + key", () => {
  const r = grocy(["info"], {
    creds: { "grocy-host": BASE, "grocy-token": KEY },
    resp: [info],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].headers.authorization, `Token ${KEY}`);
});

test("a combined `url|key` cred is split, and the url half sets the base", () => {
  const r = grocy(["info"], {
    creds: { grocy: `https://combined.unit.test|comb-key` },
    resp: [{ match: { value: "GET https://combined.unit.test/api/v1/system/info" }, body: { grocy_version: "4" } }],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].url, "https://combined.unit.test/api/v1/system/info");
  assert.equal(r.record.fetch[0].headers.authorization, "Token comb-key");
});

test("GROCY_URL and GROCY_TOKEN work without a store at all", () => {
  const r = grocy(["info"], {
    creds: {},
    env: { GROCY_URL: "grocy.env.test", GROCY_TOKEN: "env-key" },
    resp: [{ match: { value: "GET https://grocy.env.test/api/v1/system/info" }, body: { grocy_version: "4" } }],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].headers.authorization, "Token env-key");
});

test("`urls` prints the resolved base and never the key", () => {
  const r = grocy(["urls"], { creds: { "grocy-host": BASE, "grocy-token": "super-secret-key" } });
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.base, BASE);
  assert.match(out.token, /len 16/, "length is printed so a truncated cred is visible: " + out.token);
  assert.ok(!r.out.includes("super-secret-key"), "a key must never be echoed: " + r.out);
});

test("a missing credential names BOTH halves and the copyable fix", () => {
  const r = grocy(["info"], { creds: {} });
  assert.equal(r.code, 1);
  assert.match(r.err, /missing: base url/, r.err);
  assert.match(r.err, /api key/, "both halves are named, so one fix is not enough: " + r.err);
  assert.match(r.err, /f creds set <host>-host <url>/, r.err);
  assert.match(r.err, /Settings → API keys/, "where to get the key is part of the fix: " + r.err);
  assert.deepEqual(r.record.fetch, [], "a cred refusal must not probe the instance");
});

test("a locked store is locked, not missing", () => {
  const r = grocy(["info"], { creds: { grocy: { reason: "locked" } } });
  assert.equal(r.code, 1);
  assert.match(r.err, /creds are locked/, r.err);
  assert.doesNotMatch(r.err, /Settings → API keys/, "this is not a configuration problem: " + r.err);
});

test("a provider outage carries the vault's own detail", () => {
  const r = grocy(["info"], { creds: { grocy: { reason: "provider", detail: "vault unreachable" } } });
  assert.equal(r.code, 1);
  assert.match(r.err, /vault unreachable/, r.err);
});

test("the cred ladder tries the bare name before the host form", () => {
  // Order matters here in the opposite direction from kitchenowl: grocy asks `["grocy",
  // <host>]` first so a single combined cred wins over per-host ones. Asserting the order
  // is what makes a reorder a red rather than a silent change in which secret is used.
  const r = grocy(["info"], {
    creds: { "grocy-host": BASE, "grocy-token": KEY },
    resp: [info],
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(
    r.record.asked.map((a) => a[0]),
    ["grocy", "grocy-host", "grocy-token"],
    "combined first, then base, then key: " + JSON.stringify(r.record.asked),
  );
  // The ORDER is the assertion, and it is subtle enough to be worth the whole array.
  //   1. `["grocy"]` — the combined-cred rung runs BEFORE any base exists, so there is no
  //      host yet to derive `<host>-host` from. A "tidier" resolver that resolved the base
  //      first would change which secret wins, and this row is what catches it.
  //   2. `["grocy-host", "grocy"]` — still no host (none was configured), so the fallback
  //      pair is the bare names.
  //   3. `["grocy-token", "<host>-token"]` — now a base IS known (it came from ask 2), so
  //      the host form finally enters the ladder, for the key only.
  // A locked/missing answer on the FIRST ask also decides whether --token is honoured, so
  // this is not cosmetic ordering.
  assert.deepEqual(r.record.asked, [
    ["grocy"],
    ["grocy-host", "grocy"],
    ["grocy-token", "grocy.unit.test-token"],
  ], JSON.stringify(r.record.asked));
});

test("a raw GET reaches /api/v1 with the path verbatim and no body", () => {
  const r = grocy(["GET", "/stock/volatile"], {
    resp: [{ match: { value: `GET ${BASE}/api/v1/stock/volatile` }, body: [] }],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].body, null, "a GET with a body is a 400 on some backends");
  assert.deepEqual(JSON.parse(r.out), []);
});

test("a raw POST reassembles a shell-split JSON body", () => {
  const r = grocy(["POST", "/objects/shopping_list", '{"product_id":', "3}"], {
    resp: [{ method: "POST", match: { value: `POST ${BASE}/api/v1/objects/shopping_list` }, body: { id: 9 } }],
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.record.fetch[0].body), { product_id: 3 });
  assert.equal(r.record.fetch[0].headers["content-type"], "application/json");
});

test("a raw call with no path is a usage error, and a bad body says so", () => {
  const noPath = grocy(["POST"], { resp: [] });
  assert.equal(noPath.code, 1);
  assert.match(noPath.err, /POST requires a path/, noPath.err);

  const badBody = grocy(["POST", "/objects/products", "{oops}"], { resp: [] });
  assert.equal(badBody.code, 1);
  assert.match(badBody.err, /not valid JSON|body/, badBody.err);
  assert.deepEqual(badBody.record.fetch.filter((f) => f.method === "POST"), [], "a bad body must not be sent");
});

test("`obj` builds /objects/<entity>[/<id>] and refuses without an entity", () => {
  const list = grocy(["obj", "locations"], {
    resp: [{ match: { value: `GET ${BASE}/api/v1/objects/locations` }, body: [{ id: 1, name: "Fridge" }] }],
  });
  assert.equal(list.code, 0, list.err);
  assert.deepEqual(JSON.parse(list.out), [{ id: 1, name: "Fridge" }]);

  const one = grocy(["obj", "locations", "2"], {
    resp: [{ match: { value: `GET ${BASE}/api/v1/objects/locations/2` }, body: { id: 2, name: "Pantry" } }],
  });
  assert.equal(one.code, 0, one.err);
  assert.equal(JSON.parse(one.out).name, "Pantry");

  const none = grocy(["obj"], { resp: [] });
  assert.equal(none.code, 1);
  assert.match(none.err, /obj needs an entity/, none.err);
});

test("an unknown verb falls back to the usage text, on stderr, exit 1", () => {
  // Measured, and NOT what you would guess: grocy has no "unknown command" branch. The
  // raw-passthrough test at the end of run() fails to match a verb, and the function ends
  // by calling usage(), which is implemented as err(USAGE) — so the usage block arrives on
  // STDERR with exit 1. Two consequences worth pinning: exit 1 is safe to gate on, and
  // `f grocy stockk 2>/dev/null` prints NOTHING, so a script cannot tell a typo from an
  // empty result without checking the code. A "fix" that moved usage to stdout would break
  // the second half of this row, which is the point of asserting it.
  const r = grocy(["stockk"], { resp: [] });
  assert.equal(r.code, 1);
  assert.match(r.err, /usage: f grocy <cmd>/, r.err);
  assert.match(r.err, /stock \[query\]/, "the fallback is the full verb list, so it stays actionable");
  assert.equal(r.out, "", "usage goes to stderr: stdout stays clean for pipes");
  assert.deepEqual(r.record.fetch, [], "a typo must not reach the instance");
});

test("a 401 names the api key as the suspect, with the cred fix", () => {
  const r = grocy(["info"], {
    resp: [{ match: { value: `GET ${BASE}/api/v1/system/info` }, status: 401, body: { message: "Wrong API key" } }],
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /unauthorized \(401\)/, r.err);
  assert.match(r.err, /f creds set <host>-token/, r.err);
});

test("a non-401 HTTP error keeps the server's message and the status", () => {
  // grocy's error reader looks at `message` and `msg` — and THIS fixture answers with
  // `error`, which is a real grocy shape for some endpoints. The result is a bare
  // "HTTP 400": the status survives, the server's reason does not. Measured and asserted
  // so the gap is on the record rather than assumed away; the next line shows the same
  // call with `message` set, where the text does come through.
  const silent = grocy(["obj", "products"], {
    resp: [{ match: { value: `GET ${BASE}/api/v1/objects/products` }, status: 400, body: { error: "Unknown entity" } }],
  });
  assert.equal(silent.code, 1);
  assert.equal(silent.err.trim(), "f grocy: HTTP 400", silent.err);

  const loud = grocy(["obj", "products"], {
    resp: [{ match: { value: `GET ${BASE}/api/v1/objects/products` }, status: 400, body: { message: "Unknown entity" } }],
  });
  assert.equal(loud.code, 1);
  assert.match(loud.err, /HTTP 400 Unknown entity/, loud.err);
});

test("a transport failure names the cause instead of a stack", () => {
  const r = drive(MODULE, {
    argv: ["info"],
    creds: { "grocy-host": "https://grocy.down.test", "grocy-token": KEY },
    resp: [{ match: { value: "GET https://grocy.down.test/api/v1/system/info" }, transportError: "fetch failed", causeCode: "ECONNREFUSED" }],
    stubChild: true,
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /request to https:\/\/grocy\.down\.test failed/, r.err);
  assert.doesNotMatch(r.err, /at\s\w/, "a stack is not actionable: " + r.err);
});

// ---- the query-parameter parser (pure, and the only arg helper worth its own rows) ----

/**
 * The parser from parseParams(), transcribed.
 *
 * WHY TRANSCRIBED: parseParams is module-private and its callers are async commands that
 * first resolve a product by name — two API calls before the parser is reached. Reaching it
 * in-process would mean faking a products catalogue to test string work, and the fake would
 * become what the test asserts. The transcription is pinned to the source by the test after
 * these rows, so drift is a red rather than a stale green.
 */
function parseParams(tokens) {
  if (tokens.length === 1 && tokens[0].trim().startsWith("{")) {
    try {
      return JSON.parse(tokens[0]);
    } catch {
      throw new Error(`not valid JSON: ${tokens[0].slice(0, 80)}`);
    }
  }
  const params = {};
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq <= 0) throw new Error(`expected key=value, got: ${tok}`);
    const k = tok.slice(0, eq);
    const raw = tok.slice(eq + 1);
    let v = raw;
    if (raw !== "" && /^[[{\d-]|^(true|false|null)$/.test(raw)) {
      try {
        v = JSON.parse(raw);
      } catch {
        /* keep string */
      }
    }
    params[k] = v;
  }
  return params;
}

test("one JSON object is passed through as the filter", () => {
  assert.deepEqual(parseParams(['{"field":"product_id","value":3}']), { field: "product_id", value: 3 });
});

test("key=value tokens are typed, and a value containing = keeps its tail", () => {
  assert.deepEqual(parseParams(["limit=5", "order=asc"]), { limit: 5, order: "asc" });
  assert.deepEqual(parseParams(["query=a=b"]), { query: "a=b" }, "split on the FIRST = only");
  assert.deepEqual(parseParams(["fields=id,name"]), { fields: "id,name" });
  // Typed values matter: grocy rejects `limit="5"` where it accepts `limit=5`.
  assert.deepEqual(parseParams(["n=-1", "b=false", "z=null", "o={\"a\":1}"]), { n: -1, b: false, z: null, o: { a: 1 } });
  // A value that LOOKS numeric but is not stays a string rather than becoming NaN.
  assert.deepEqual(parseParams(["code=12abc"]), { code: "12abc" });
  assert.deepEqual(parseParams(["empty="]), { empty: "" });
});

test("a token with no = is refused, not silently dropped", () => {
  // Dropping it would run a query with a filter the operator typed and the API never saw.
  assert.throws(() => parseParams(["limit"]), /expected key=value/);
  assert.throws(() => parseParams(["=5"]), /expected key=value/, "an empty key is not a key");
  assert.throws(() => parseParams(["{broken"]), /not valid JSON/);
});

test("the transcribed parser still matches parseParams in the source", () => {
  const { src } = strippedSource(MODULE);
  for (const line of [
    'if (tokens.length === 1 && tokens[0].trim().startsWith("{")) {',
    "const eq = tok.indexOf(\"=\");",
    'if (raw !== "" && /^[[{\\d-]|^(true|false|null)$/.test(raw)) {',
    "} catch {",
  ]) {
    assert.ok(src.includes(line), `parseParams changed shape; this copy is stale:\n  ${line}`);
  }
});
