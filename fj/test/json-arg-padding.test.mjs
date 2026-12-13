// A `base64=` in a JSON argument must not turn the argument into key=value pairs.
//
// THE DEFECT (item 145): `f fj PUT <contents path> '{"content":"<base64>"}'` committed
// an EMPTY file and reported success. Base64 pads with `=` to a multiple of 4, so a
// payload whose byte length is not a multiple of 3 always carries at least one `=`.
// The raw-argument branch decides which argument form it holds by looking for `=` ANYWHERE
// in the first token, so `{"content":"aGVsbG8="}` read as the pair form: the key became
// `{"content":"aGVsbG8` and the value `","message":"Add tasks.md"}`. Forgejo does not
// require `content` in UpdateFileOptions, so it created the path with zero bytes and
// answered 200 with a commit SHA. An unpadded payload of the SAME TEXT takes the JSON
// branch and works, which is why this survived every previous test: the discriminator is
// the length of the plaintext, not the shape of the document.
//
// The empty file is not visible on stdout, on the exit code, or in the response — a
// commit for a contents write is a `commit_id`, and `content` stays null on every shape
// below. So every test here reads the BYTES THAT LEFT fj, which is the last place the
// caller's document still exists intact.
//
// WHY A FAKE CONTENTS ROUTE AND NOT A READ-BACK OF A REAL INSTANCE: a read-back is the
// most honest proof and it is in the PR body, but a suite that writes to a real instance
// needs creds and a scratch repo and so never runs in CI (see raw-body.test.mjs). The
// fake route answers with `content: null` on all three shapes — padded, unpadded, and a
// contents write that stored nothing — so no assertion here can be satisfied by a
// response shape that distinguishes them.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { register } from "../index.js";

// 80 chars is the width a real `f fj PUT … contents/…` payload has, so the pair split
// happens mid-document exactly as it did in the field.
const PADDED = '{"content":"aGVsbG8=","message":"Add tasks.md","branch":"main"}';
const UNPADDED = '{"content":"aGVsbG8","message":"Add tasks.md","branch":"main"}';
const CONTENTS = "repos/fake/owner-repo/contents/notes/tasks.md";

// How the pair parser mangled a padded argument: it split at the FIRST `=`, so the field
// NAME was everything before it -- `{"content":"aGVsbG8` for the payload below. The correct
// body carries that same text followed by the `=` that base64 pads with, so this pattern
// separates "read as a pair" from "read as a document" and nothing else. A test that only
// asserted "exit 0" or "no crash" passed on the broken build, which is why this shipped.
const BROKEN_KEY = '{"content":"aGVsbG8"\s*:';

// How the instance answered the real bad write: 200, a commit id, and no content field,
// because the contents routes only echo content on a GET.
const COMMIT_ONLY = () => [
  200,
  { "content-type": "application/json" },
  '{"commit":{"sha":"deadbeef","summary":"Add tasks.md"},"content":null}',
];

/**
 * Run `f fj <tokens>` against a fake Forgejo contents route, recording the exact bytes of
 * every request body. Same seam as raw-body.test.mjs: FORGEJO_URL/FORGEJO_TOKEN are
 * documented sources so nothing reaches the credential store, and process.exit is patched
 * because fj reports errors by exiting. The capture FORWARDS both streams — node:test
 * writes its TAP stream through process.stdout.write.
 */
async function fj(tokens, respond = COMMIT_ONLY) {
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

// ---------------------------------------------------------------------------
// The write itself: a payload whose base64 pads must reach the wire as the document
// the caller wrote, exactly as an unpadded one does today.
// ---------------------------------------------------------------------------
test("a padded base64 payload ships byte-exactly (was: the document was split into one mangled pair)", async () => {
  const r = await fj(["PUT", CONTENTS, PADDED]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 1, `expected one request: ${JSON.stringify(r.requests)}`);
  const req = r.requests[0];
  assert.equal(req.url, `/api/v1/${CONTENTS}`, `url: ${req.url}`);
  assert.match(req.ctype, /^application\/json/, `a write body sent as "${req.ctype}" is not the contract`);
  assert.equal(req.body, PADDED, `the document that arrived is not the document that was passed: ${JSON.stringify(req.body)}`);
  assert.doesNotMatch(
    req.body,
    new RegExp(BROKEN_KEY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    `the JSON argument was read as key=value pairs: ${JSON.stringify(req.body)}`,
  );
});

test('an unpadded payload still ships byte-exactly ("aGVsbG8" works today and must keep working)', async () => {
  const r = await fj(["PUT", CONTENTS, UNPADDED]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests[0]?.body, UNPADDED, `body: ${JSON.stringify(r.requests[0]?.body)}`);
});

// The padding of a base64 string is a property of the PLAINTEXT LENGTH, so a payload
// that pads and one that do not are the same document minus padding. One of them erased
// a real file. The two payloads cannot ship the same BYTES -- the padding is in them --
// so what must not change is the ARGUMENT FORM they are read as.
test("a payload that pads and one that does not are read as the same argument form", async () => {
  assert.ok(PADDED.includes("=") && !UNPADDED.includes("="), "the fixtures must differ only in padding");
  const padded = await fj(["PUT", CONTENTS, PADDED]);
  const plain = await fj(["PUT", CONTENTS, UNPADDED]);
  for (const [label, r] of [["padded", padded], ["unpadded", plain]]) {
    assert.equal(r.requests.length, 1, `${label}: expected one request: ${JSON.stringify(r.requests)}`);
    assert.deepEqual(
      JSON.parse(r.requests[0].body),
      { content: label === "padded" ? "aGVsbG8=" : "aGVsbG8", message: "Add tasks.md", branch: "main" },
      `${label} payload did not arrive as the document it was: ${JSON.stringify(r.requests[0].body)}`,
    );
  }
});

test('a padded payload nested under "body" arrives as that named field', async () => {
  const arg = '{"body":{"content":"cGFkZGluZzE=","message":"m"}}';
  const r = await fj(["PUT", CONTENTS, arg]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 1, `expected one request: ${JSON.stringify(r.requests)}`);
  // A "body" key IS the payload: the field is gone and its value is the document, with the
  // padding still inside it. Same promotion the unpadded shape gets (raw-body.test.mjs);
  // what must not change is that a `=` in the value sends fj looking for a pair separator.
  assert.deepEqual(
    JSON.parse(r.requests[0].body),
    { content: "cGFkZGluZzE=", message: "m" },
    `body: ${r.requests[0].body}`,
  );
  assert.doesNotMatch(r.requests[0].body, /\{"body\\":\{"content\\":/, `the document was split at its "=": ${r.requests[0].body}`);
});

// ---------------------------------------------------------------------------
// key=value must stay reachable: it exists because shells mangle a JSON argument, and
// the first token's shape is still what picks the form.
// ---------------------------------------------------------------------------
test("a value holding = is still a pair, and keeps the whole value", async () => {
  const r = await fj(["PATCH", "repos/fake/owner-repo/issues/472", "title=a=b"]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 1, `expected one request: ${JSON.stringify(r.requests)}`);
  assert.deepEqual(JSON.parse(r.requests[0].body), { title: "a=b" }, `body: ${r.requests[0].body}`);
});

test("pairs after a JSON-looking first pair keep their own values", async () => {
  const r = await fj(["PATCH", "repos/fake/owner-repo/issues/472", "data=aGVsbG8=", "milestone=3"]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.deepEqual(
    JSON.parse(r.requests[0]?.body || ""),
    { data: "aGVsbG8=", milestone: 3 },
    `body: ${r.requests[0]?.body}`,
  );
});

// ---------------------------------------------------------------------------
// The pair parser cannot produce a document fj can verify, so a call that reaches it
// with a token shaped like a document must stop before the request. Measured on main
// before this fix: exit 0, one request, and a body whose ONLY key was `{"content":"aGVsbG8`.
// ---------------------------------------------------------------------------
for (const [verb, path, arg] of [
  ["PUT", CONTENTS, '{"content":"aGVsbG8="'],
  ["PUT", CONTENTS, '{"content":"aGVsbG8=","message":"m"},'],
  ["POST", "repos/fake/owner-repo/contents/new.md", '{"content":"aGVsbG8="'],
]) {
  test(`${verb} with the document-truncated argument ${JSON.stringify(arg)} refuses instead of storing an empty file`, async () => {
    const r = await fj([verb, path, arg], COMMIT_ONLY);
    assert.equal(r.requests.length, 0, `a write whose payload fj cannot verify went out: ${JSON.stringify(r.requests)}`);
    assert.equal(r.code, 1, `a refusal must be non-zero; exit ${r.code}; stdout: ${r.out}`);
    assert.match(r.err, /JSON argument|not a JSON object/i, `must name the argument's shape. stderr: ${r.err}`);
    assert.match(r.err, /-f/, `must offer the shell-proof form. stderr: ${r.err}`);
    assert.equal(r.out.trim(), "", `a refused call must print no result: ${r.out}`);
  });
}
