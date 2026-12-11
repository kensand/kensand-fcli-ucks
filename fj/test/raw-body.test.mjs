// `f fj <METHOD> <path> {json}`: the payload goes on the wire, and a call with no
// payload refuses instead of reporting success.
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
// body (form-encoded, which this instance also accepts: 201, title applied), a
// "body" key is the payload with the encoding its shape requires, and having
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
//     never unwrapped — and sent to that route as bare JSON rather than form
//     pairs, the same text is rejected ("json: cannot unmarshal string into
//     structs.CreateIssueCommentOption"). Encoding follows the payload's shape.
//   - a comment POST with an empty body is answered 201 while a review POST is
//     answered `[Body]: Required`. Whether a body is REQUIRED is the endpoint's
//     business, so fj refuses only what it can know: a body-taking verb given
//     nothing to send.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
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
test('a flat key goes out as a form body field, not as "?title=x"', async () => {
  const r = await fj(["PATCH", PATCH, '{"title":"probe-marker"}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 1, `expected one request: ${JSON.stringify(r.requests)}`);
  const req = r.requests[0];
  assert.equal(req.url, `/api/v1/${PATCH}`, `payload leaked into the query string: ${req.url}`);
  assert.ok(req.body.length > 0, "Content-Length 0: the payload never reached the wire");
  assert.match(req.ctype, /^application\/x-www-form-urlencoded/, `ctype: ${req.ctype}`);
  assert.equal(req.body, "title=probe-marker", `body: ${JSON.stringify(req.body)}`);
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

// Measured creating a real comment on the live instance. A comment's payload IS
// `{"body":"text"}`; that route rejects the same text sent as bare JSON, so the
// string body must stay a form pair.
test('a string "body" stays a form pair (the comment shape that works today)', async () => {
  const r = await fj(["POST", COMMENT, '{"body":"nice work"}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  const req = r.requests[0];
  assert.doesNotMatch(req.ctype, /application\/json/, `bare JSON strings are rejected there (ctype ${req.ctype})`);
  assert.equal(req.body, "body=nice%20work", `form body: ${JSON.stringify(req.body)}`);
});

// A non-string field is sent as its JSON text rather than flattened, so
// `{"labels":[1,2]}` cannot arrive as `labels=1&labels=2` or `labels=`.
test("a non-string field is sent as its JSON text", async () => {
  const r = await fj(["PATCH", PATCH, '{"labels":[1,2]}']);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests[0]?.body, "labels=%5B1%2C2%5D", `body: ${JSON.stringify(r.requests[0]?.body)}`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(r.requests[0].body)), { labels: "[1,2]" });
});

// `"body"` plus other keys is the one genuinely ambiguous input: the extra keys
// cannot be query params (this instance applies them as fields) and cannot be
// fields (a body was named). Guessing is a silent drop with a new name, so it is
// a refusal that sends nothing.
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
  const g = await fj(["GET", "repos/fake/owner-repo/issues", '{"state":"open","limit":5}']);
  assert.equal(g.code, 0, `exit ${g.code}; stderr: ${g.err}`);
  assert.match(g.requests[0]?.url || "", /\?state=open&limit=5$/, `url: ${g.requests[0]?.url}`);
  assert.equal(g.requests[0]?.body, "", "a GET must not grow a body");

  const d = await fj(["DELETE", PATCH]);
  assert.equal(d.code, 0, `exit ${d.code}; stderr: ${d.err}`);
  assert.equal(d.requests[0]?.method, "DELETE", "DELETE must still be sent");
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
