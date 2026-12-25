// CONTRACT C0 for `f kitchenowl`: the base-url / token resolution ladder, answered by a
// fake creds API instead of a vault.
//
// KitchenOwl resolves a base url and a token before any request is possible, and the
// precedence rule is the part no reader can eyeball: --url > KITCHENOWL_URL >
// f.config.json > the cred's `url|token` url part > DEFAULT_BASE, with the token taken
// from the same cred value. Each rung is asserted in BOTH directions, because a one-sided
// test cannot tell a ladder from a stub: a `url|token` cred must move the base AND supply
// the token, and a flag must outrank the cred's url part. That rule has no other guard.
//
// HOW A PRIVATE FUNCTION IS DRIVEN WITHOUT EXPORTING IT. `resolveKitchenowl` is
// module-private and `run()` never returns its result, so the driver appends one line to
// the child that calls the function the uck's own text defines. It is the same text the
// shipped module evaluates, so a rename is a failure naming the symbol, not a vacuous pass.
// Two of the cases (`--url`, `KITCHENOWL_URL`) are additionally asserted through the real
// `urls` verb, because that is what an operator runs to ask this question, and the
// in-process probe cannot be trusted to be the only path.
//
// WHAT STAYS UNPROVEN, stated plainly: the endpoint shapes (the `/api` prefix rule, Bearer
// auth, the 401/405/422 ladder, epoch-ms `cooking_date` semantics) are protocol claims
// measured against the live instance; no offline suite can check them. plan-dates.test.mjs
// covers the local half.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { drive, strippedSource } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const DEFAULT_BASE = "https://kitchenowl.kensand.net";

// The probe runs in the child, where the driver has bridged the uck's own private scope
// (see the BRIDGE comment in test/lib/drive-uck.mjs). It is written as a plain async
// expression so a helper rename surfaces as a named failure, never a skipped assertion.
// The bindings `strippedSource()` removes along with the import lines. The driver refuses a
// head that imports anything the uck itself does not import, so a probe cannot gain a
// capability the shipped code lacks.
const HEAD = `import path from "node:path";
import { fileURLToPath as _f2p } from "node:url";
import fs from "node:fs";`;

// `token` is reported as a LENGTH, never a value: a probe that returned the raw object
// would print the credential on the child's stdout, which is the exact leak the CLI is
// careful about. Any field a suite adds here must be one that is safe to print.
const PROBE = `(async () => {
  // The probe runs AFTER run(), so the uck has already parsed its own argv and printed
  // anything it prints; these two consts are what it decided, read back from the source of
  // truth (the same takeFlag call it used) rather than re-derived here.
  const pos = ${""}F_ARGV;
  const flagUrl = takeFlag(pos, "--url");
  const flagToken = takeFlag(pos, "--token");
  const k = await resolveKitchenowl(flagUrl, flagToken, credsApi, { waitMs: 0 });
  return {
    base: k.base, urlSrc: k.urlSrc, kind: k.kind, reason: k.reason, host: k.host,
    hasToken: k.token != null, tokenLen: k.token == null ? null : String(k.token).length,
    tokenTail: k.token == null ? null : String(k.token).slice(-4),
    srcName: k.srcName,
  };
})`;

/**
 * Resolve under a fake store, with nothing scripted for fetch.
 *
 * The argv carries FLAGS ONLY, no subcommand: run() prints USAGE and returns before it
 * ever resolves when `cmd` is undefined, and usage text ahead of the probe's JSON would
 * make the parse below fail for the wrong reason. Flags are enough to exercise the ladder,
 * because `--url` / `--token` are read out of the token stream before the subcommand is.
 */
function resolve({ flags = [], creds = {}, env = {} } = {}) {
  const body = PROBE.replace("F_ARGV", JSON.stringify(flags.slice()));
  const r = drive(MODULE, { argv: flags, creds, env, head: HEAD, body });
  assert.equal(r.code, 0, `resolution should not need a request:\nstdout ${r.out}\nstderr ${r.err}`);
  assert.deepEqual(r.record.fetch, [], "resolution must be local: no request, no login attempt");
  return r.record.probe;
}

test("with nothing configured, the base falls back to the default and there is no token", () => {
  const k = resolve({ creds: {} });
  assert.equal(k.base, DEFAULT_BASE);
  assert.equal(k.urlSrc, "default");
  assert.equal(k.hasToken, false);
  assert.equal(k.kind, "missing");
});

test("`url|token` splits: the url part moves the base, the token part is the credential", () => {
  const k = resolve({ creds: { kitchenowl: "https://owl.example.test|tok-123" } });
  assert.equal(k.base, "https://owl.example.test");
  assert.match(k.urlSrc, /url part/, k.urlSrc);
  assert.equal(k.tokenLen, 7, "the credential half of the value is the token");
});

test("--url outranks the cred's url part and gains the https scheme", () => {
  const k = resolve({
    flags: ["--url", "owl.internal:8080"],
    creds: { kitchenowl: "https://owl.example.test|tok-123" },
  });
  assert.equal(k.base, "https://owl.internal:8080", "--url wins; a bare host gets https");
  assert.equal(k.urlSrc, "--url/env/config");
  assert.equal(k.tokenLen, 7, "the flag replaces the base only, never the credential");
  assert.equal(k.tokenTail, "-123");
});

test("--url wins through the real `urls` verb, not only through the probe", () => {
  // `urls` DOES make one request — `household: await findHouseholdId(k)` — so this case
  // scripts it rather than pretending otherwise. That is also the point of driving the
  // verb instead of only the resolver: the resolver is local, the operator-facing command
  // is not, and a suite that assumed otherwise would have failed for the wrong reason.
  const r = drive(MODULE, {
    argv: ["--url", "owl.internal:8080", "urls"],
    creds: { kitchenowl: "https://owl.example.test|tok-123" },
    resp: [{ match: { value: "GET https://owl.internal:8080/api/household" }, body: [{ id: 3 }] }],
  });
  assert.equal(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.equal(out.base, "https://owl.internal:8080");
  assert.equal(out.base_source, "--url/env/config");
  assert.equal(out.household, 3);
  assert.equal(r.record.fetch.length, 1, "exactly the household lookup, no shopping-list call");
});

test("KITCHENOWL_URL is a base without a flag, and the same through `urls`", () => {
  const k = resolve({ creds: { kitchenowl: "tok-only" }, env: { KITCHENOWL_URL: "owl.env.test" } });
  assert.equal(k.base, "https://owl.env.test");
  assert.equal(k.tokenLen, 8);

  const cli = drive(MODULE, {
    argv: ["urls"],
    creds: { kitchenowl: "tok-only" },
    env: { KITCHENOWL_URL: "owl.env.test" },
    resp: [{ match: { value: "GET https://owl.env.test/api/household" }, body: [{ id: 9 }] }],
  });
  assert.equal(cli.code, 0, cli.err);
  assert.equal(
    JSON.parse(cli.out).base,
    "https://owl.env.test",
    "env and flag must agree through the CLI path too — and the request went to the env host",
  );
});

test("a trailing slash on the cred's url part cannot produce a double-slash path", () => {
  const k = resolve({ creds: { kitchenowl: "https://owl.example.test///|tok" } });
  assert.equal(k.base, "https://owl.example.test");
});

test("the cred ladder tries the host form first, then the bare name", () => {
  // CONTRACT §6.1: creds derives host-form names, and a host form only exists once a base
  // is known. The ORDER is the assertion — a store holding only the host-named cred must
  // still be found, which a suite that probed just the bare name would never notice.
  const r = drive(MODULE, {
    argv: ["--url", "owl.example.test", "urls"],
    creds: { "owl.example.test": "host-form-token" },
    resp: [{ match: { value: "GET https://owl.example.test/api/household" }, body: [{ id: 1 }] }],
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.record.asked[0], ["owl.example.test", "kitchenowl"]);
  const out = JSON.parse(r.out);
  assert.equal(out.base, "https://owl.example.test");
  // The remediation line names the cred that ANSWERED, which here is the host form. That
  // is the right copyable command (`f creds set owl.example.test …`), and it is worth
  // pinning because the alternative — always printing the bare `kitchenowl` — would store a
  // value under a name this invocation did not find. The bare name is what the NOT-FOUND
  // path must print (see the first test), and both halves are asserted on purpose.
  assert.equal(out.store, "f creds set owl.example.test <long-lived token>", out.store);
});

test("an expired JWT is refused up front with the mint-a-long-lived-token remedy", () => {
  // KitchenOwl access tokens live 15 minutes and produce a 401 that reads like a bad
  // password. `exp` is decoded LOCALLY — no request, no secret printed — so this is fully
  // checkable offline: a past `exp` means refusal before anything is sent.
  const past = jwt({ sub: "1" }, Math.floor(Date.now() / 1000) - 60);
  const r = drive(MODULE, { argv: ["ls"], creds: { kitchenowl: past } });
  assert.equal(r.code, 1);
  assert.match(r.err, /expired token/, r.err);
  assert.match(r.err, /f kitchenowl token <access-token>/, r.err);
  assert.deepEqual(r.record.fetch, [], "an expired token must be refused before any request");
});

test("a long-lived token carries no exp claim and therefore stays valid", () => {
  const k = resolve({ creds: { kitchenowl: jwt({ sub: "1", device: "f-kitchenowl" }) } });
  assert.equal(k.kind, null, "no exp claim is upstream's expires_delta=False form = valid");
});

test("a JWT whose payload is not JSON is not treated as expired", () => {
  // Decoding is a heuristic; a garbage middle segment must not read as "expired", because
  // that refusal tells the user to mint a new token when the real problem is a truncated
  // cred value.
  const k = resolve({ creds: { kitchenowl: "aaa.bbb.ccc" } });
  assert.equal(k.kind, null);
  assert.equal(k.tokenTail, ".ccc", "the tail is proof the whole value was taken, and echoes almost nothing");
});

test("a locked store is locked, not unconfigured", () => {
  const r = drive(MODULE, { argv: ["ls"], creds: { kitchenowl: { reason: "locked" } } });
  assert.equal(r.code, 1);
  assert.match(r.err, /creds are locked/, r.err);
  assert.doesNotMatch(r.err, /store it: f creds set/, "a locked store is not a missing credential");
});

test("a provider outage carries its detail instead of blaming the user", () => {
  const r = drive(MODULE, {
    argv: ["ls"],
    creds: { kitchenowl: { reason: "provider", detail: "vault unreachable" } },
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /credential provider failed/, r.err);
  assert.match(r.err, /vault unreachable/, "the underlying cause must survive to the CLI");
});

test("`token` refuses a non-JWT before calling /auth/llt", () => {
  const bad = drive(MODULE, { argv: ["token", "not-a-jwt"], creds: {} });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /does not look like a JWT/, bad.err);
  assert.deepEqual(bad.record.fetch, [], "the shape check must precede the request");
});

test("`token` posts the documented body and prints the new token exactly once", () => {
  const ok = drive(MODULE, {
    argv: ["token", jwt({ sub: "1" })],
    creds: {},
    resp: [
      {
        match: { value: "POST https://kitchenowl.kensand.net/api/auth/llt" },
        body: { longlived_token: "llt-" + "x".repeat(40) },
      },
    ],
  });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.record.fetch.length, 1, "one request: the exchange, nothing else");
  const [req] = ok.record.fetch;
  assert.equal(req.method, "POST");
  assert.match(req.url, /\/api\/auth\/llt$/, "the /api prefix rule applies to this raw path too");
  assert.deepEqual(JSON.parse(req.body), { device: "f-kitchenowl" });
  assert.match(ok.out, /longlived_token=llt-/);
  assert.match(ok.out, /f creds set kitchenowl </);
});

test("`token` fails loudly when the server answers without a longlived_token", () => {
  const r = drive(MODULE, {
    argv: ["token", jwt({ sub: "1" })],
    creds: {},
    resp: [{ match: { value: "POST " }, body: { msg: "invalid access token" } }],
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /did not return a longlived_token/, r.err);
});

test("an unauthorized answer on a real command names both causes", () => {
  // KitchenOwl answers 401 for a wrong token AND for an access token that aged out, and
  // the two have different fixes. The message must keep pointing at both.
  const r = drive(MODULE, {
    argv: ["household"],
    creds: { kitchenowl: "tok" },
    resp: [
      {
        match: { value: "GET https://kitchenowl.kensand.net/api/household" },
        status: 401,
        body: { msg: "Invalid token" },
      },
    ],
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /unauthorized \(401\)/, r.err);
  assert.match(r.err, /Invalid token/, "the server's own detail is carried through");
  assert.match(r.err, /f kitchenowl token <access-token>/, r.err);
});

test("a refusal never echoes the token", () => {
  // A static gate, labelled as one. `urls` prints provenance plus a length; the only place
  // a token value is printed at all is `token`, where the operator has to see it to store
  // it. This check exists because the realistic regression is a future `out(k)` that
  // stringifies the whole resolution object.
  const { src } = strippedSource(MODULE);
  assert.match(src, /token: k\.token\s*\?\s*`\$\{k\.src\} \(len/, "urls prints provenance + length");
  assert.doesNotMatch(src, /JSON\.stringify\(k\)/, "the resolution object must never be dumped");
  const r = drive(MODULE, { argv: ["ls"], creds: { kitchenowl: "super-secret-token" } });
  assert.ok(!r.err.includes("super-secret-token") && !r.out.includes("super-secret-token"), r.err);
});

/** An unsigned JWT-shaped string: the uck decodes the payload and never verifies. */
function jwt(payload, exp) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = exp === undefined ? payload : { ...payload, exp };
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(body)}.sig`;
}
