// `f fj <METHOD> <path> {json}`: the payload goes on the wire, and a call with no
// payload refuses instead of reporting success.
//
// THE WIRE CONTRACT (item 120, kenny, 2026-12-12, verbatim: "Switch to
// application/json - update requestBody and main raw-body.test.mjs"): a flat write
// body goes out as `application/json`, as the caller's own bytes. The assertions
// below that used to pin `application/x-www-form-urlencoded` — and the comment-shape
// one that pinned the string `body=nice%20work` — are updated to the new contract
// in place; none of them was deleted. See requestBody() for why the shape-based
// form-vs-JSON branch lost, and for the fact that NO route is form-encoded now.
//
// TWO DEFECTS, both reproduced on the shipped tree, one against a local server and
// one against the live instance (forgejo.kensand.net, scratch issue 474 of
// kensand.net/607-infrastructure, 2026-12-11):
//
//   1. NO PAYLOAD, STILL A SUCCESS. `PATCH <path>` with no JSON argument sent an
//      empty body, got 201, printed the UNCHANGED issue and exited 0 — verified
//      with curl too, so no fj in the path. `{}` and `{"body":null}` behave the
//      same. The SDK fires the request regardless: getValidRequestBody() in
//      dist/client/index.js turns a body that serialises to "" into no body at
//      all. So exit code and HTTP status are both blind here, which is why the
//      reported symptom ("200, object unchanged, and identical output with and
//      without the JSON argument") was diagnosed as a server problem and worked
//      around with raw curl.
//   2. THE PAYLOAD TRAVELLED IN THE URL. Flat keys went to the SDK as query
//      params, so `PATCH <path> '{"title":"x"}'` sent `?title=x` with an EMPTY
//      body. Measured with curl: this instance APPLIES that — 201, and the title
//      changed. So the common shape wrote by accident, through a side effect of
//      the wrong transport, on a tool whose own contract says a body may be
//      silently missing. A write that depends on that is not a contract, and the
//      same request to an instance that ignores query-string fields is a silent
//      no-op.
//
// Both are fixed by requestBody(): on a body-taking verb the flat keys ARE the
// body, sent as JSON, a "body" key is the payload and nothing else, and having
// nothing to send is a usage error that sends nothing.
//
// WHY EVERY ASSERTION LOOKS AT THE REQUEST. A server-side read-back is the most
// honest proof and it is in the PR body, but it cannot be a test: a suite that
// writes to a real instance needs creds and a scratch object and so never runs in
// CI (fj/test/run-all.mjs keeps these suites offline). So each test reads what a
// local HTTP server received — method, URL, content type, exact body bytes — and a
// refusal is asserted as ZERO REQUESTS, which is what makes it a guard: the old
// code passes anything that only looks at the response, because the server really
// did answer 201.
//
// TWO SHAPES MEASURED BEFORE TOUCHING THIS, because a confident rewrite breaks a
// caller that works today:
//   - `POST …/comments '{"body":"text"}'` creates a comment on the live instance.
//     A comment's payload legitimately IS `{"body":"text"}`, so a "body" key is
//     never unwrapped. What item 120 changed is only the TRANSPORT of a scalar held
//     under that key. It used to be form-encoded because that route rejects the same
//     text as a bare JSON string ("json: cannot unmarshal string into
//     structs.CreateIssueCommentOption"); it is now refused, because a content type
//     fj has to guess at is exactly what the decision removed. A scalar held under
//     "body" is NOT the comment call: `f fj POST …/comments '{"body":"text"}'` IS the
//     comment call, and it still ships as JSON.
//   - a comment POST with an empty body is answered 201 while a review POST is
//     answered `[Body]: Required`. Whether a body is REQUIRED is the endpoint's
//     business, so fj refuses only what it can know: a body-taking verb given
//     nothing to send.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "../index.js";

/**
 * Run `f fj <tokens>` in-process against a local server that records requests.
 * Same seam as joblogs-e2e.test.mjs: FORGEJO_URL/FORGEJO_TOKEN are documented
 * sources, so nothing touches the credential store, and process.exit is patched
 * because fj reports errors by exiting. The capture FORWARDS both streams —
 * node:test writes its TAP stream through process.stdout.write, and a capture
 * that only records makes the runner lose every test after it.
 *
 * `respond` lets one test answer like an instance that 201s-with-no-write or 422s,
 * so a refusal can never be faked by a transport error.
 */
async function fj(tokens, respond = () => [200, { "content-type": "application/json" }, '{"ok":true}']) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let buf = "";
    req.on("data", (c) => (buf += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, ctype: req.headers["content-type"] || "", body: buf });
      const [status, headers, payload] = respond(req);
      res.writeHead(status, headers);
      res.end(payload);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));

  const saved = { token: process.env.FORGEJO_TOKEN, url: process.env.FORGEJO_URL, exit: process.exit };
  process.env.FORGEJO_TOKEN = "test-token";
  process.env.FORGEJO_URL = `http://127.0.0.1:${srv.address().port}`;

  const out = [];
  const err = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, enc, cb) => {
    if (typeof chunk === "string") out.push(chunk);
    return realOut(chunk, enc, cb);
  };
  process.stderr.write = (chunk, enc, cb) => {
    if (typeof chunk === "string") err.push(chunk);
    return realErr(chunk, enc, cb);
  };

  let code = 0;
  let exited = false;
  const SENTINEL = "__fj_exit__";
  process.exit = (c = 0) => {
    code = c ?? 0;
    exited = true;
    throw new Error(SENTINEL);
  };
  try {
    await register(null).run([], { _: tokens }, { registry: {} });
  } catch (e) {
    if (!e || e.message !== SENTINEL) throw e;
  } finally {
    process.exit = saved.exit;
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    if (saved.token === undefined) delete process.env.FORGEJO_TOKEN;
    else process.env.FORGEJO_TOKEN = saved.token;
    if (saved.url === undefined) delete process.env.FORGEJO_URL;
    else process.env.FORGEJO_URL = saved.url;
    srv.close();
  }
  return { code: exited ? code : 0, out: out.join(""), err: err.join(""), requests };
}

const PATCH = "repos/fake/owner-repo/issues/472";
const COMMENT = `${PATCH}/comments`;
// The instance answering 201 to an empty body is the trap, so the fake instance
// used for the no-payload cases must do exactly that: a test that only checked
// "exit non-zero" would pass against a transport error and miss the lie.
const ALWAYS_201 = () => [201, { "content-type": "application/json" }, '{"number":472,"title":"UNCHANGED"}'];

// ---------------------------------------------------------------------------
// Defect 1: nothing to send must never look like a call.
// Reproduced live on the shipped tree: 201, object unchanged, exit 0.
// ---------------------------------------------------------------------------
for (const [label, jsonArg] of [
  ["no json argument", null],
  ["an empty json argument", "{}"],
  ['a "body" key that is null', '{"body":null}'],
  ['a "body" key that is the empty string', '{"body":""}'],
]) {
  test(`POST/PATCH with ${label} refuses and sends nothing (was: empty body + 201 + exit 0)`, async () => {
    const tokens = jsonArg === null ? ["PATCH", PATCH] : ["PATCH", PATCH, jsonArg];
    const r = await fj(tokens, ALWAYS_201);
    assert.equal(
      r.requests.length,
      0,
      `a bodyless PATCH went out and this instance answers it 201, so nothing downstream could see it: ${JSON.stringify(r.requests)}`,
    );
    assert.equal(r.code, 1, `a refusal must be non-zero; exit ${r.code}; stdout: ${r.out}`);
    assert.match(r.err, /body/i, `the error must name what is missing. stderr: ${r.err}`);
    assert.match(r.err, /f fj PATCH/, `the error must show the shape that works. stderr: ${r.err}`);
    assert.equal(r.out.trim(), "", `a refused call must print no result: ${r.out}`);
  });
}

// ---------------------------------------------------------------------------
// Defect 2: a flat key is a field, not a query param.
// `{"title":"x"}` must put `title=x` in the BODY. The old code put it in the URL
// with an empty body — and this instance applies a query string to a PATCH, so it
// appeared to work while riding on the wrong transport.
// ---------------------------------------------------------------------------
// The item-120 contract, in the test that used to pin the exact bytes
// `title=probe-marker` under `application/x-www-form-urlencoded`. The regression
// this test exists for is unchanged — the payload must not ride the query string —
// and the positive half is now the caller's own JSON with a stated JSON type.
test('a flat key goes out as a JSON body field, not as "?title=x"', async () => {
  const r = await fj(["PATCH", PATCH, '{"title":"probe-marker"}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 1, `expected one request: ${JSON.stringify(r.requests)}`);
  const req = r.requests[0];
  assert.equal(req.url, `/api/v1/${PATCH}`, `payload leaked into the query string: ${req.url}`);
  assert.ok(req.body.length > 0, "Content-Length 0: the payload never reached the wire");
  assert.match(req.ctype, /^application\/json/, `a flat write body sent as "${req.ctype}" is not the contract`);
  assert.equal(req.body, '{"title":"probe-marker"}', `body: ${JSON.stringify(req.body)}`);
  assert.doesNotMatch(
    req.ctype,
    /x-www-form-urlencoded/,
    `form encoding is back for a flat body (ctype ${req.ctype}). The decision is JSON; a route that genuinely
     needs form encoding must be a NAMED exception with its own test, not a shape guess`,
  );
});

// The payload-fidelity half of the class rule in SKILL.md: pass it through key for
// key, nesting for nesting. Red if a refactor starts rebuilding a body from loose
// keys, or JSON-encodes something the route wants as a form pair.
test('a "body" object arrives byte-for-byte as JSON', async () => {
  const payload = { title: "probe", body: "multi\nline", labels: [1, 2] };
  const r = await fj(["PATCH", PATCH, JSON.stringify({ body: payload })]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  const req = r.requests[0];
  assert.equal(req.url, `/api/v1/${PATCH}`, `url: ${req.url}`);
  assert.match(req.ctype, /^application\/json/, `an object body sent as "${req.ctype}" is not a JSON body`);
  assert.deepEqual(JSON.parse(req.body), payload, "the body that arrived is not the body that was asked for");
});

// The other half of item 120: the shape no longer picks the ENCODING, so a scalar
// held under "body" can no longer travel as a form pair. It goes out as the field the
// caller named, inside a JSON document. The measurement that fixes this behaviour was
// re-taken on forgejo.kensand.net for this change (issue 474 of kensand.net/607-infrastructure,
// 2026-12-12, comments 51700/51701 created by the two shapes then deleted with 204):
//   `{"body":"text"}` as application/x-www-form-urlencoded -> 201, comment created
//   `{"body":"text"}` as application/json                  -> 201, comment created
//   `"text"` (bare scalar) as application/json             -> 422 cannot unmarshal string
//                                                            into structs.CreateIssueCommentOption
// So the comment route reads `body` as a FIELD. Serialising the named field is the
// encoding-independent way to say the same thing — and this test pins that the bytes
// are the FIELD document, never a form pair and never a bare quoted string.
test('a scalar under "body" ships as the named JSON field, not a form pair', async () => {
  const r = await fj(["POST", COMMENT, '{"body":"nice work"}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 1, `expected one request: ${JSON.stringify(r.requests)}`);
  const req = r.requests[0];
  assert.match(req.ctype, /^application\/json/, `a write body sent as "${req.ctype}" is not the contract`);
  assert.deepEqual(JSON.parse(req.body), { body: "nice work" }, `body: ${JSON.stringify(req.body)}`);
  assert.doesNotMatch(req.body, /^body=/, `the form pair is back: ${JSON.stringify(req.body)}`);
  assert.notEqual(
    req.body,
    JSON.stringify("nice work"),
    "a bare JSON string was sent, which the comment route answers 422 (measured above)",
  );
});

// A non-string field keeps its JSON structure instead of becoming a form pair:
// `{"labels":[1,2]}` must arrive as a JSON array, not `labels=1&labels=2` and not
// `labels="[1,2]"`.
test("a non-string field keeps its JSON structure", async () => {
  const r = await fj(["PATCH", PATCH, '{"labels":[1,2]}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.requests[0]?.ctype || "", /^application\/json/, `ctype: ${r.requests[0]?.ctype}`);
  assert.deepEqual(JSON.parse(r.requests[0]?.body || ""), { labels: [1, 2] }, `body: ${r.requests[0]?.body}`);
  assert.doesNotMatch(
    r.requests[0]?.body || "",
    /%5B|%2C|labels=/,
    `the array was flattened into form pairs: ${JSON.stringify(r.requests[0]?.body)}`,
  );
});

// `"body"` plus other keys is the one genuinely ambiguous input: the extra keys
// cannot be query params (this instance applies them as fields) and cannot be
// fields (a body was named). Guessing is a silent drop with a new name, so it is
// a refusal that sends nothing.
// `{"body":{…},"other":1}` keeps refusing: fj cannot place the extra keys, and the
// scalar-under-"body" promotion above must not become a excuse to start merging.
test('{"body":{…},"other":1} refuses instead of picking one', async () => {
  const r = await fj(["PATCH", PATCH, '{"body":{"title":"x"},"assignees":"maw"}'], ALWAYS_201);
  assert.equal(r.requests.length, 0, `a guessed request went out: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
  assert.match(r.err, /assignees/, `the error must name the key it cannot place. stderr: ${r.err}`);
});

// A query string the caller WROTE in the path is still a query string: the fix is
// about the JSON argument, and must not start mangling URLs.
test("a query string written in the path survives a body", async () => {
  const r = await fj(["POST", `${COMMENT}?foo=bar`, '{"body":{"body":"x"}}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.requests[0]?.url || "", /\?foo=bar$/, `url: ${r.requests[0]?.url}`);
  assert.deepEqual(JSON.parse(r.requests[0]?.body || ""), { body: "x" });
});

// ---------------------------------------------------------------------------
// What must NOT change: verbs with no payload to route, and the duty to relay the
// server rather than lecture the caller.
// ---------------------------------------------------------------------------
test("GET/DELETE are untouched: keys stay query params, no body required", async () => {
  // `limit=` was swapped for `page=` here, not deleted: this row's duty is the
  // argument FORM (a JSON object becomes a query string, no body), and `page=` is a
  // query param fj still relays. `limit=` is refused before the request is built —
  // it silently caps the page on Forgejo/Gitea — and row "limit= on a raw GET is
  // refused" below owns that behaviour.
  const g = await fj(["GET", "repos/fake/owner-repo/issues", '{"state":"open","page":2}']);
  assert.equal(g.code, 0, `exit ${g.code}; stderr: ${g.err}`);
  assert.match(g.requests[0]?.url || "", /\?state=open&page=2$/, `url: ${g.requests[0]?.url}`);
  assert.equal(g.requests[0]?.body, "", "a GET must not grow a body");

  const d = await fj(["DELETE", PATCH]);
  assert.equal(d.code, 0, `exit ${d.code}; stderr: ${d.err}`);
  assert.equal(d.requests[0]?.method, "DELETE", "DELETE must still be sent");
});

// ---------------------------------------------------------------------------
// Item 120 residual #1: a payload that is not a JSON object used to END THE
// ARGUMENT PARSING and then be dropped, so the write went out with no body at all
// — the same "201, nothing written" lie the guards above refuse. Measured on main
// bde0fb5 with a local server before this change:
//   PATCH <path> '{"title":"hi"}'   -> exit 0, ONE request, body `{"title":"hi"}`, ctype form
//   PATCH <path> '"{"title":"hi"}"' -> exit 0, ONE request, body ""  (the lie: a 2xx over no payload)
//   PATCH <path> '42'               -> exit 1, zero requests, "... and this one is absent"
//   PATCH <path> '[1,2]'            -> exit 1, zero requests, same wording
//   PATCH <path> 'not-json-at-all'  -> exit 1, zero requests, same wording
// The last three refused by accident: the token was dropped, so "you gave me
// nothing" was the message for a caller who had given fj a payload. Every shape is
// now a refusal that sends nothing and names what it was handed.
// ---------------------------------------------------------------------------
for (const [label, token] of [
  ['a quoted JSON string (the double-encode people actually hit)', '"{\\"title\\":\\"hi\\"}"'],
  ["a JSON number", "42"],
  ["a JSON true", "true"],
  ["a bare JSON array", "[1,2]"],
]) {
  test(`${label} refuses instead of going out bodiless`, async () => {
    const r = await fj(["PATCH", PATCH, token], ALWAYS_201);
    assert.equal(r.requests.length, 0, `a write with no payload went out: ${JSON.stringify(r.requests)}`);
    assert.equal(r.code, 1, `exit ${r.code}; stdout: ${r.out}`);
    assert.match(r.err, /not a JSON object/i, `must name the shape it was handed. stderr: ${r.err}`);
    assert.equal(r.out.trim(), "", `a refused call must print no result: ${r.out}`);
  });
}

// An argument that is not JSON at all must also stop the call rather than be dropped
// into the key=value loop and vanish.
test("an argument that is neither key=value nor JSON refuses instead of vanishing", async () => {
  const r = await fj(["PATCH", PATCH, "not-json-at-all"], ALWAYS_201);
  assert.equal(r.requests.length, 0, `the argument was dropped and a bodiless write went out: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
  assert.match(r.err, /not-json-at-all|not a JSON object/i, `must name the argument. stderr: ${r.err}`);
});

// The refusals must not swallow verbs that never carry a payload: a GET's keys are
// still query params whatever the argument's shape.
test("a non-object argument stays a query string on GET", async () => {
  const r = await fj(["GET", "repos/fake/owner-repo/issues", '{"state":"open"}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.requests[0]?.url || "", /\?state=open$/, `url: ${r.requests[0]?.url}`);
  assert.equal(r.requests[0]?.body, "", "a GET must not grow a body");
});

// ---------------------------------------------------------------------------
// Item 120 residual #2: `-f <file>` PLUS a second inline token. Measured on main
// bde0fb5: `-f obj.json '{"title":"INLINE"}'` sent `{"title":"INLINE"}` and the
// file's bytes never reached a parser. -f shipped in #34 precisely so a file's bytes
// reach the wire verbatim, so the DEFECT is the silent precedence, not the winner.
// ---------------------------------------------------------------------------
const SCRATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), "item120-scratch");
const scratchFile = (name, text) => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const p = path.join(SCRATCH, name);
  fs.writeFileSync(p, text);
  return p;
};
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

test("-f plus an inline document refuses instead of picking a winner", async () => {
  const file = scratchFile("body.json", '{"title":"FROM-FILE"}');
  const r = await fj(["PATCH", PATCH, "-f", file, '{"title":"INLINE"}'], ALWAYS_201);
  assert.equal(r.requests.length, 0, `one source silently won: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
  assert.match(r.err, /-f/, `must name the file source. stderr: ${r.err}`);
  assert.match(r.err, /INLINE/, `must name the competing argument. stderr: ${r.err}`);
});

test("-f plus a key=value argument refuses too (a second source is a second source)", async () => {
  const file = scratchFile("body2.json", '{"title":"FROM-FILE"}');
  const r = await fj(["PATCH", PATCH, "-f", file, "title=x"], ALWAYS_201);
  assert.equal(r.requests.length, 0, `key=value overrode the file: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
});

test("-f alone still ships the file's bytes verbatim as JSON", async () => {
  const file = scratchFile("body3.json", '{"title":"FROM-FILE","labels":[1,2]}');
  const r = await fj(["PATCH", PATCH, "-f", file]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.requests[0]?.ctype || "", /^application\/json/, `ctype: ${r.requests[0]?.ctype}`);
  assert.deepEqual(
    JSON.parse(r.requests[0]?.body || ""),
    { title: "FROM-FILE", labels: [1, 2] },
    `the file's document did not survive: ${r.requests[0]?.body}`,
  );
});

// An array document must not be re-encoded by the marker handling: `{...array}`
// would put it on the wire as {"0":…}, which is a different document.
test("a -f document whose top level is an array stays an array on the wire", async () => {
  const file = scratchFile("arr.json", '[{"a":1}]');
  const r = await fj(["PATCH", PATCH, "-f", file]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(
    r.requests[0]?.body,
    '[{"a":1}]',
    `the array was re-encoded into an object: ${JSON.stringify(r.requests[0]?.body)}`,
  );
});

// A file on a verb with no body has nowhere to go. The old code forwarded the
// document as QUERY PARAMS, which put fj's own marker names and the document's text in
// the URL. This needs its own test: without it the guard above is unverifiable (an
// early mutant that disabled it outright survived the whole suite — measured, sha256
// 7c71c218… vs pristine 88fcf2d4…, `# fail 0`).
test("-f on GET refuses instead of turning the document into query params", async () => {
  const file = scratchFile("get.json", '{"state":"open"}');
  const r = await fj(["GET", "repos/fake/owner-repo/issues", "-f", file]);
  assert.equal(r.requests.length, 0, `a -f document went out as a query string: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}; stdout: ${r.out}`);
  assert.match(r.err, /-f|no request body/i, `must say why. stderr: ${r.err}`);
  assert.doesNotMatch(
    JSON.stringify(r.requests),
    /__fjArg|state=open$/,
    `marker text or the document leaked into the URL: ${JSON.stringify(r.requests)}`,
  );
});

test("-f on DELETE refuses too", async () => {
  const file = scratchFile("del.json", '{"a":1}');
  const r = await fj(["DELETE", PATCH, "-f", file]);
  assert.equal(r.requests.length, 0, `a -f document rode a DELETE: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
});

test("a -f document that is a scalar refuses and names the file", async () => {
  const file = scratchFile("scalar.json", "42");
  const r = await fj(["PATCH", PATCH, "-f", file], ALWAYS_201);
  assert.equal(r.requests.length, 0, `a scalar document went out: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
  assert.match(r.err, /scalar\.json/, `must name the file. stderr: ${r.err}`);
});

// The marker keys are fj's, not part of the caller's namespace. A document that
// carries one is refused on both paths rather than sanitised: sending it would put a
// field nobody named on the route, stripping it would send a body the caller did not
// write, and either way the caller could steer fj's own transport logic.
test("a marker key in the caller's inline document refuses instead of steering fj", async () => {
  const r = await fj(["PATCH", PATCH, '{"__fjArgObject":true,"title":"mine"}'], ALWAYS_201);
  assert.equal(r.requests.length, 0, `the caller's key was accepted: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
  assert.match(r.err, /__fjArgObject/, `must name the key it refuses. stderr: ${r.err}`);
});

test("a -f document carrying a marker key refuses too", async () => {
  const file = scratchFile("smuggle.json", '{"__fjArgRawJson":"{\\"a\\":1}","title":"from-file"}');
  const r = await fj(["PATCH", PATCH, "-f", file], ALWAYS_201);
  assert.equal(r.requests.length, 0, `the file's key steered the encoder: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}; stdout: ${r.out}`);
  assert.match(r.err, /__fjArgRawJson/, `must name the key. stderr: ${r.err}`);
});

// The #33 key=value form must SURVIVE the contract change: it exists because every
// shell mangles a JSON argument. What changes is the encoding only — the pairs
// become a JSON object, not a form string. Asserted with a value that a form
// encoding would have percent-escaped, so a regression cannot hide as "same bytes".
test("key=value arguments still work and ship as a JSON object", async () => {
  const r = await fj(["PATCH", PATCH, "title=a&b=c", "milestone=3", "due=2026-01-01"]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.requests[0]?.ctype || "", /^application\/json/, `ctype: ${r.requests[0]?.ctype}`);
  assert.deepEqual(
    JSON.parse(r.requests[0]?.body || ""),
    { title: "a&b=c", milestone: 3, due: "2026-01-01" },
    `key=value did not arrive as fields: ${r.requests[0]?.body}`,
  );
});

// A non-pair token inside the pair form must not be dropped while its siblings go out
// (residual #1 at lower volume: a body missing one field still gets a 2xx).
test("a non-pair token among key=value arguments refuses instead of vanishing", async () => {
  const r = await fj(["PATCH", PATCH, "title=x", "stray-token"], ALWAYS_201);
  assert.equal(r.requests.length, 0, `a body missing a field went out: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `exit ${r.code}`);
  assert.match(r.err, /stray-token/, `must name the token it cannot place. stderr: ${r.err}`);
});

// GET keeps the read-side behaviour whatever the argument form: pairs are query params.
test("key=value on GET stays a query string", async () => {
  const r = await fj(["GET", "repos/fake/owner-repo/issues", "state=open", "page=2"]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.requests[0]?.url || "", /\?state=open&page=2$/, `url: ${r.requests[0]?.url}`);
});

// The argument form does NOT decide whether `limit=` is honoured: a bare pair and a
// JSON object reach the same refusal, because both land in the composed query. Pinned
// here (raw-path) as well as in the pagination suite so the rule cannot be reintroduced
// on one spelling only.
test("limit= is refused in both argument forms, so the form cannot smuggle a capped read", async () => {
  const pair = await fj(["GET", "repos/fake/owner-repo/issues", "state=open", "limit=5"]);
  assert.equal(pair.code, 1, `a bare limit= pair exited ${pair.code}; out: ${pair.out}`);
  assert.equal(pair.requests.length, 0, `a capped read went out: ${pair.requests.map((x) => x.url).join(" ")}`);
  assert.match(pair.err, /limit=5/, `the refusal did not name the caller's own number: ${pair.err}`);

  const obj = await fj(["GET", "repos/fake/owner-repo/issues", '{"state":"open","limit":5}']);
  assert.equal(obj.code, 1, `a JSON limit= exited ${obj.code}; out: ${obj.out}`);
  assert.equal(obj.requests.length, 0, `a capped read went out: ${obj.requests.map((x) => x.url).join(" ")}`);
  assert.match(obj.err, /limit=5/, `the refusal did not name the caller's own number: ${obj.err}`);
});

// `{"body":{}}` has content (an object with no fields) and does reach the instance,
// which answers 422 there. Refusing it would replace a server answer with a local
// one, so the guard sits at "nothing to send" and not one step further.
test('{"body":{}} is sent and the server\'s answer is relayed', async () => {
  const r = await fj(["PATCH", PATCH, '{"body":{}}'], () => [
    422,
    { "content-type": "application/json" },
    '{"message":"[Body]: Expected"}',
  ]);
  assert.equal(r.requests.length, 1, `expected the request to be sent: ${JSON.stringify(r.requests)}`);
  assert.equal(r.code, 1, `a 422 must be non-zero; exit ${r.code}`);
  assert.match(r.err, /\[Body\]: Expected/, `must relay the server. stderr: ${r.err}`);
  assert.doesNotMatch(r.err, /no request body/, "a sent request must not be rewritten as a usage error");
});

// The guard must not become a new way to hide what happened: a caller who points a
// body-taking verb at a path the instance rejects gets the SERVER's message.
test("a request that goes out reports the server's answer, never a usage error", async () => {
  const r = await fj(["PATCH", "repos/fake/owner-repo/issues/999999", '{"title":"x"}'], () => [
    404,
    { "content-type": "application/json" },
    '{"message":"The target couldn\'t be found."}',
  ]);
  assert.equal(r.requests.length, 1, "the request must be sent before its answer is judged");
  assert.equal(r.code, 1, `a 404 must be non-zero; exit ${r.code}`);
  assert.match(r.err, /target couldn't be found/, `must relay the server's message. stderr: ${r.err}`);
  assert.doesNotMatch(r.err, /no request body/, "a server 404 must not be rewritten as a usage error");
});
