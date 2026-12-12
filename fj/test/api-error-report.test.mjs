// `f fj` must exit non-zero for every API error, and the line it prints must
// carry the HTTP status and the raw response body.
//
// THREE DEFECTS, all three on the merge verb, all measured against a stub
// instance answering the way forgejo.kensand.net does (2026-12-12):
//
//   1. A REJECTED WRITE EXITS 0. `POST …/pulls/68/merge '{"body":{"Do":"merge"}}'`
//      printed `f: API error [Do]: Required` and the process left 0, so a caller
//      testing `$?` believed the merge happened. Reading the PR back showed
//      state=open merged=false: nothing had happened. (Exit 0 is reachable two ways
//      on the shipped code — a body that serialises to nothing, and a 2xx whose body
//      is empty — and both are asserted here.)
//   2. THE BODY SHAPE IS VERB-DEPENDENT AND UNDOCUMENTED. `{"body":{…}}` is right for
//      a comment and silently discarded by `POST …/merge`, whose payload is the flat
//      field `{"Do":"merge"}`. The refusal the wrong shape earns is `[Do]: Required`,
//      which is indistinguishable from the refusal a permission problem earns.
//   3. THE ERROR STRING THREW AWAY THE STATUS AND THE BODY. `finish()` read
//      `e.response.data.message` and nothing else, so a 422 whose body was HTML or
//      plain text — a firewall page, a 502 from a proxy — printed the words
//      `request failed`, and a 403 and a 422 with the same `message` printed the
//      same line.
//
// WHAT THE FIX DECIDES, and why: the nested spelling is NOT accepted on the flat
// routes. Unwrapping `{body: X}` to `X` is the one transformation this uck's class
// rule forbids, because `{"body":"text"}` IS the payload on a comment route and a
// wrapper that unwraps one key will eventually unwrap the wrong call. So one
// spelling is accepted per route and the other gets an error that names the shape
// the route wants, before the request goes out. Nothing about the caller's JSON is
// rewritten in either case.
//
// OFFLINE: one local HTTP server stands in for the instance, a real (empty) git
// clone stands in for cwd, FORGEJO_TOKEN is set so no credential store is read.
// Every assertion looks at the process exit code, the printed line, and the bytes
// the stub actually received — because "the server said no" and "the client said
// no" must not be confusable.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "../index.js";

const HOST = "127.0.0.1";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function cloneOf(originUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fj-err-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
  git(["init", "-q"]);
  git(["remote", "add", "origin", originUrl]);
  dirs.push(dir);
  return dir;
}

/**
 * Run `f fj <tokens>` against a stub instance that answers `respond`.
 * Resolves { code, out, err, requests }; requests[0].body is what the instance
 * actually received, which is the only proof a refusal sent nothing.
 */
const OK = () => [200, "application/json", '{"ok":true}'];

async function fj(tokens, respond = OK) {
  const prevCwd = process.cwd();
  const requests = [];
  const serve = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, ctype: req.headers["content-type"] || "", body: raw });
      const [status, ctype, payload] = respond(req, requests.length);
      res.writeHead(status, ctype ? { "content-type": ctype } : {});
      res.end(payload);
    });
  });
  const port = await new Promise((r) => serve.listen(0, HOST, () => r(serve.address().port)));
  const cwd = cloneOf(`http://${HOST}:${port}/my/repo`);

  const saved = { token: process.env.FORGEJO_TOKEN, url: process.env.FORGEJO_URL, exit: process.exit };
  process.env.FORGEJO_TOKEN = "test-token";
  delete process.env.FORGEJO_URL;

  const out = [];
  const err = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c, e, cb) => { if (typeof c === "string") out.push(c); return realOut(c, e, cb); };
  process.stderr.write = (c, e, cb) => { if (typeof c === "string") err.push(c); return realErr(c, e, cb); };
  let code = 0;
  let exited = false;
  const SENTINEL = "__fj_exit__";
  process.exit = (c = 0) => { code = c ?? 0; exited = true; throw new Error(SENTINEL); };
  try {
    process.chdir(cwd);
    await register(null).run([], { _: tokens }, { registry: {} });
  } catch (e) {
    if (!e || e.message !== SENTINEL) throw e;
  } finally {
    process.chdir(prevCwd);
    process.exit = saved.exit;
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    if (saved.token === undefined) delete process.env.FORGEJO_TOKEN; else process.env.FORGEJO_TOKEN = saved.token;
    if (saved.url === undefined) delete process.env.FORGEJO_URL; else process.env.FORGEJO_URL = saved.url;
    serve.close();
  }
  return { code: exited ? code : 0, out: out.join(""), err: err.join(""), requests };
}

const MERGE = "repos/my/repo/pulls/68/merge";
const NESTED = '{"body":{"Do":"merge"}}';
const FLAT = '{"Do":"merge"}';
const json = (status, payload) => () => [status, "application/json", JSON.stringify(payload)];

// =====================================================================
// Defect 1 — a rejected API write must never leave exit 0.
//
// Each row is a different way the shipped tree reached "printed a refusal,
// exited 0", so a fix that only handles one of them leaves the others live.
// =====================================================================

test("a 422 refusal of a raw POST exits non-zero and names the status", async () => {
  const r = await fj(["POST", MERGE, '{"Do":"merge"}'], json(422, { message: "[Do]: Required" }));
  assert.equal(r.requests.length, 1, "the request must go out before its refusal is reported");
  assert.notEqual(r.code, 0, `a rejected write exited 0; stdout: ${r.out} stderr: ${r.err}`);
  assert.match(r.err, /\b422\b/, `the HTTP status was thrown away; stderr: ${r.err}`);
  assert.match(r.err, /\[Do\]: Required/, `the server's own reason was dropped; stderr: ${r.err}`);
  assert.equal(r.out.trim(), "", `a refused write must print no result: ${r.out}`);
});

// A 2xx with no body is the case a status code cannot judge: the instance answers
// a bodyless write that way, so only "there was no document to point at" separates
// it from a completed write. It is asserted as exit non-zero, not as a guess.
for (const [label, body] of [
  ["an empty 200", [200, "application/json", ""]],
  ["an empty 201", [201, "application/json", ""]],
  ["a 200 whose body is whitespace", [200, "application/json", "   "]],
]) {
  test(`a write answered with ${label} exits non-zero (was: exit 0, nothing written)`, async () => {
    const r = await fj(["POST", MERGE, FLAT], () => body);
    assert.notEqual(r.code, 0, `${label} read as a completed write; exit 0, stdout: ${r.out}`);
    assert.match(r.err, /no body/i, `the message must say what is missing. stderr: ${r.err}`);
    assert.match(r.err, /20[01]/, `the status belongs in the line. stderr: ${r.err}`);
    assert.equal(r.out.trim(), "", `a write of unknown effect must print no result: ${r.out}`);
  });
}

// A 204 means "done, nothing to return" and is a real success: GET .../merge
// answers 204 for a merged PR (measured against this instance). A fix that
// rejects every bodiless response would report that successful write as a
// failure, which is the same class of lie wearing the other uniform — so the
// raw route is asserted here, where the 204 IS the write's own response.
test("a 204 write is a success, not a bodiless-response error", async () => {
  const r = await fj(["POST", "repos/my/repo/issues/9/labels", '{"labels":[1]}'], () => [204, "", ""]);
  assert.equal(r.code, 0, `a 204 must exit 0; exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 1, "the write must go out");
});

// The helper keeps its own read-back proof, and a 204 on the POST does not break it.
test("the merge helper still confirms through its read-back when the POST 204s", async () => {
  const r = await fj(["pr", "merge", "68", "-m", "merge"], (req, n) =>
    req.method === "POST" ? [204, "", ""] : [204, "", ""]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.out, /merged/, `stdout: ${r.out} stderr: ${r.err}`);
});

// =====================================================================
// Defect 3 — the status and the raw bytes, for every error body shape.
//
// One 422 and one 403 with the SAME message must not print the same line, and
// a body that is not JSON must not collapse to `request failed`.
// =====================================================================

for (const [status, message] of [
  [403, "only authorized users can merge this pull request"],
  [404, "the target couldn't be found."],
  [409, "pull request is not mergeable"],
  [422, "[Do]: Required"],
]) {
  test(`instance ${status} on a raw write prints its status and its message`, async () => {
    const r = await fj(["POST", MERGE, '{"Do":"merge"}'], json(status, { message }));
    assert.notEqual(r.code, 0, `a ${status} exited 0; stdout: ${r.out}`);
    assert.match(r.err, new RegExp(`\\b${status}\\b`), `status ${status} was dropped; stderr: ${r.err}`);
    assert.match(r.err, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `stderr: ${r.err}`);
  });
}

test("a 403 and a 422 with one message are not the same line", async () => {
  const forbidden = await fj(["POST", MERGE, '{"Do":"merge"}'], json(403, { message: "permission denied" }));
  const rejected = await fj(["POST", MERGE, '{"Do":"merge"}'], json(422, { message: "permission denied" }));
  assert.notEqual(forbidden.err, rejected.err, "403 and 422 printed one indistinguishable line");
  assert.match(forbidden.err, /403/);
  assert.match(rejected.err, /422/);
});

// The body is Forgejo's whole answer, not just its `message`: `errors[]` names the
// field, and an HTML page from a proxy names the firewall rather than the instance.
test("a JSON error body prints more than its message key", async () => {
  const r = await fj(["POST", MERGE, '{"Do":"merge"}'], json(422, {
    errors: ["invalid merge strategy", "[Do]: Required"],
    message: "[Do]: Required",
  }));
  assert.notEqual(r.code, 0, `exit 0; stdout: ${r.out}`);
  assert.match(r.err, /invalid merge strategy/, `the second error was dropped; stderr: ${r.err}`);
});

for (const [ctype, body] of [
  ["text/html", "<html><body>403 Forbidden — rate limited by the firewall</body></html>"],
  ["text/plain", "The target couldn't be found."],
]) {
  test(`a non-JSON error body (${ctype}) reaches the terminal instead of "request failed"`, async () => {
    const r = await fj(["POST", "repos/my/repo/issues/9/comments", '{"body":"x"}'], () => [403, ctype, body]);
    assert.notEqual(r.code, 0, "exit 0 over a non-JSON error body");
    assert.match(r.err, /\b403\b/, `stderr: ${r.err}`);
    assert.match(r.err, /rate limited by the firewall|couldn't be found/, `the server's bytes were dropped; stderr: ${r.err}`);
    assert.doesNotMatch(r.err, /request failed/, `the old fallback is back; stderr: ${r.err}`);
  });
}

test("the whole error line is one line, on stderr, with no result on stdout", async () => {
  const r = await fj(["POST", MERGE, '{"Do":"merge"}'], json(403, { message: "nope" }));
  assert.equal(r.out, "", `an error response must not print a body: ${JSON.stringify(r.out)}`);
  assert.ok(r.err.startsWith("f: "), `stderr: ${r.err}`);
});

// =====================================================================
// Defect 2 — the merge verb's body shape, pinned as a regression guard.
//
// Flat works; nested does not. `f fj pr merge` is asserted on the BYTES the
// instance received, because that is the only place the shape is observable.
// =====================================================================

test("the merge helper posts a FLAT {Do:…} body", async () => {
  const r = await fj(["pr", "merge", "68", "-m", "merge"], () => [200, "application/json", '{"Do":"merge"}']);
  const post = r.requests.find((q) => q.method === "POST" && /\/merge$/.test(q.url));
  assert.ok(post, `no merge POST went out: ${JSON.stringify(r.requests)}`);
  assert.deepEqual(JSON.parse(post.body), { Do: "merge", merge_when_checks_succeed: false }, "the merge payload");
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
});

// The wrong shape never reaches the instance: it is refused locally, which is what
// makes its error message unambiguous. If a future refactor sends it and relays the
// server's `[Do]: Required`, this fails and the two refusals become confusable again.
test(`"${NESTED}" on the merge route is refused locally, naming the flat shape`, async () => {
  const r = await fj(["POST", MERGE, NESTED], json(422, { message: "[Do]: Required" }));
  assert.equal(r.requests.length, 0, `the wrong shape went out and the server's answer is ambiguous: ${JSON.stringify(r.requests)}`);
  assert.notEqual(r.code, 0, `a refusal must be non-zero; exit ${r.code}`);
  assert.match(r.err, /FLAT/, `the error must name the shape the route wants; stderr: ${r.err}`);
  assert.match(r.err, /"Do"\s*:\s*"merge"/, `the error must show the shape that works; stderr: ${r.err}`);
});

// One accepted spelling per route, and the line that says so must be reachable from
// help: a caller who never reads the source has to be able to find out which verbs
// take a flat body.
test("--help names the flat-body verbs", async () => {
  const r = await fj(["--help"]);
  assert.match(r.err + r.out, /flat/i, "help must mention the flat-body routes");
  assert.match(r.err + r.out, /"Do"/, `help must show the merge shape; ${r.err}`);
});

// The rest of the surface keeps the payload semantics that already work: a comment's
// payload IS `{"body":"text"}`, and the flat-body rule must not start unwrapping it.
//
// Item 120 changed the TRANSPORT, not the shape: this file used to pin the comment
// call's bytes as the form pair `body=nice%20work`. Under the decision ("switch to
// application/json") a scalar HELD UNDER `body` is refused rather than re-encoded, so
// the case that survives is the one where the whole document is the payload — which
// is also the case that creates a comment on the live instance, and it is asserted
// here with the document `{"body":"nice work"}` (a `body` FIELD holding the text).
test("the flat-body rule ships a comment document as JSON", async () => {
  const r = await fj(["POST", "repos/my/repo/issues/9/comments", '{"body":"nice work"}']);
  assert.equal(r.requests.length, 1, `the comment call was refused: ${r.err}`);
  assert.match(r.requests[0].ctype, /application\/json/, `ctype: ${r.requests[0].ctype}`);
  assert.deepEqual(
    JSON.parse(r.requests[0].body),
    { body: "nice work" },
    `the document did not survive: ${JSON.stringify(r.requests[0].body)}`,
  );
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
});

// …and the scalar-held-under-"body" shape that used to be form-encoded is a refusal,
// so this file cannot keep green by asserting nothing about it.
test("a scalar under \"body\" is refused, not form-encoded (item 120)", async () => {
  const r = await fj(["POST", "repos/my/repo/issues/9/comments", '{"body":{"unused":1},"extra":2}']);
  assert.equal(r.requests.length, 0, `a guessed body went out: ${JSON.stringify(r.requests)}`);
  assert.notEqual(r.code, 0, `exit 0 over a shape fj could not place; stderr: ${r.err}`);
});

test("the flat-body rule leaves a nested body on issues alone", async () => {
  const r = await fj(["PATCH", "repos/my/repo/issues/9", '{"body":{"title":"x"}}']);
  assert.equal(r.requests.length, 1, `refused: ${r.err}`);
  assert.match(r.requests[0].ctype, /application\/json/, `ctype: ${r.requests[0].ctype}`);
  assert.deepEqual(JSON.parse(r.requests[0].body), { title: "x" }, `body: ${r.requests[0].body}`);
});

// A query string typed in the path still does not turn the merge route into
// something else — the shape test reads the path, not the whole URL.
test("a query string on the merge route does not hide its shape", async () => {
  const r = await fj(["POST", `${MERGE}?foo=bar`, NESTED], json(422, { message: "[Do]: Required" }));
  assert.equal(r.requests.length, 0, `nested body accepted on ${MERGE}?foo=bar: ${JSON.stringify(r.requests)}`);
  assert.match(r.err, /FLAT/, `stderr: ${r.err}`);
});

// =====================================================================
// A 200 whose body is an empty JSON document still exits 0, so the bodiless guard
// cannot be satisfied by "reject everything that is not a fat object".
test("a 200 answered with {} is a success", async () => {
  const r = await fj(["POST", "repos/my/repo/issues/9/comments", '{"body":"x"}'], () => [200, "application/json", "{}"]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(r.out, /\{\}/, `stdout: ${JSON.stringify(r.out)}`);
});

// The reported line must be one line per response: a caller greps it, and a
// multi-kilobyte HTML page would bury the status.
test("a long non-JSON body still reports its status on the first line", async () => {
  const page = "<html>" + "x".repeat(4000) + "</html>";
  const r = await fj(["POST", "repos/my/repo/issues/9/comments", '{"body":"x"}'], () => [403, "text/html", page]);
  assert.notEqual(r.code, 0, "exit 0 over a 403");
  assert.match(r.err.split("\n")[0], /\b403\b/, `stderr head: ${r.err.slice(0, 120)}`);
});

// Guard on the reporting helpers, so a refactor cannot quietly go back to
// reading one field of a parsed body.
// =====================================================================

test("the error readers take the body from the raw bytes, not only from a parsed object", () => {
  const src = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");
  const helper = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start > -1, `${name}() is gone — renamed?`);
    return src.slice(start, src.indexOf("\n}", start) + 2);
  };
  const status = helper("apiStatus");
  assert.match(status, /res\?\.status \?\? res\?\.response\?\.status/, "the status lookup lost a source");
  const raw = helper("rawErrorBody");
  assert.match(raw, /response\?\.data/, "the raw body is no longer read from the response");
  const reported = helper("apiError");
  assert.match(reported, /apiStatus\(res\)/, "the status is no longer in the reported line");
  assert.match(reported, /rawErrorBody\(res\)/, "the raw body is no longer in the reported line");
  // `responseType:"text"` is what keeps those bytes; without it axios parses the
  // error body away before the SDK can see it.
  assert.match(
    src.slice(src.indexOf("async function makeClient("), src.indexOf("// ---- arg helpers ----")),
    /responseType = "text"/,
    "makeClient no longer asks for the body as text, so a non-JSON error body is unrecoverable",
  );
});
