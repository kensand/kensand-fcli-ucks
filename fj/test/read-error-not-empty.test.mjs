// A REFUSED READ must report like a refusal: exit non-zero, one line on stderr
// carrying the HTTP status and the server's own words, and an EMPTY stdout.
//
// THE RULE this pins, learned twice in one day (2026-12-16). The first report
// that started this was a wrong owner segment — `f fj GET …/repos/kensand/…`
// against an instance whose repos live under `kensand.net/`, so the answer is
// HTTP 404 `{"message":"The target couldn't be found."}` — and the claim was
// that the command printed nothing and left 0. The raw path was measured and
// does NOT do that (it exits 1 and names the status; the last block below keeps
// it that way). The rule is still right, and the uck does break it: the break is
// one layer in, on the VERBS that read through `getJson` instead of `finish`.
//
// `getJson` ended with
//
//     if (res?.error) return { res, data: res.data };
//     return { res, data: res.data };
//
// — identical arms, so the guard decided nothing and a refusal went on as just
// another body. What each caller then did with the wreckage is a different
// symptom of one defect:
//
//   pr open      `if (!Array.isArray(r)) err("list failed")`
//                -> exit 1, but "list failed" for a 401, a 403 and a 500 alike:
//                   no status, no reason. A 403 on a private repo reads exactly
//                   like a transient server fault, so the operator retries
//                   forever instead of fixing the token.
//   pr check N   `if (!pr || pr.message) err(`pr ${n}: ${pr?.message ?? "not found"}`)`
//                -> exit 1, "not found" for every status. A 401 says "the
//                   credential is wrong"; this says "the PR does not exist".
//                And the CI block below it reads `cs.state`, so a REFUSED status
//                request added no line at all:
//                exit 0 with a healthy-looking header — measured against a stub
//                answering 500 to /commits/<sha>/status:
//                   `#7 undefined [undefined]\n  merge: unknown`, exit 0.
//   pr status    `if (!cs || cs.message) err(...)` then a print of `cs.state`.
//                A 500 whose body is HTML has no `message`, so the guard missed
//                and `undefined: undefined` printed with exit 0.
//
// A SECOND DEFECT surfaced while pinning the first, and it is the one that made
// "empty result" and "refused request" unreadable in BOTH directions: makeClient
// set the global `responseType: "text"` (51a72dd, for error bodies) and so
// destroyed the JSON type of every SUCCESS body too. The verb readers then had
// to re-derive a type that had been thrown away, and each chose differently —
// `Array.isArray` on a string, `.message` on a string, `.state` on a string.
// Measured on the unmodified tree against a stub answering a plain 200 JSON:
//
//     pr open    + 200 [{"number":3,…}]  -> exit 1, "list failed"   (a success read as an error)
//     pr status  + 200 {"state":"success"} -> exit 0, `8bd5a81: undefined` / `  ci: undefined`
//
// So a success could look like a failure AND a success could print a blank
// verdict with exit 0. Both are pinned below: section 1/2 for refusals, section
// 3b for the success bodies that must arrive typed.
//
// WHAT THE FIX DECIDES: `getJson` calls `finish()` on a response that carries an
// error, so a refusal is reported by the one function every other path already
// uses, with the status and the raw bytes, and exits non-zero. The callers'
// "is this the shape I expected" guards stay — they are still true statements
// about a SUCCESSFUL response — but they can no longer be the first thing a
// refusal is judged by.
//
// OFFLINE: one local HTTP server stands in for the instance, a real (empty) git
// clone stands in for cwd, FORGEJO_TOKEN is set so no credential store is read.
// Same harness as api-error-report.test.mjs: every assertion looks at the exit
// code, the printed line, and the bytes the stub actually received.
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
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function cloneOf(originUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fj-read-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
  git(["init", "-q"]);
  // One commit, so `pr status` can resolve HEAD and actually reach the API.
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "test"]);
  fs.writeFileSync(path.join(dir, "README"), "x\n");
  git(["add", "README"]);
  git(["commit", "-q", "-m", "seed"]);
  git(["remote", "add", "origin", originUrl]);
  dirs.push(dir);
  return dir;
}

/**
 * Run `f fj <tokens>` against a stub instance answering `respond(req, n)`.
 * Resolves { code, out, err, requests }; `requests` is what the instance
 * actually received — the only proof of WHICH call was refused.
 */
async function fj(tokens, respond) {
  const prevCwd = process.cwd();
  const requests = [];
  const serve = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body: raw });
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
  let thrown = null;
  const SENTINEL = "__fj_exit__";
  process.exit = (c = 0) => { code = c ?? 0; exited = true; throw new Error(SENTINEL); };
  try {
    process.chdir(cwd);
    await register(null).run([], { _: tokens }, { registry: {} });
  } catch (e) {
    if (!e || e.message !== SENTINEL) thrown = e;
  } finally {
    process.chdir(prevCwd);
    process.exit = saved.exit;
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    if (saved.token === undefined) delete process.env.FORGEJO_TOKEN; else process.env.FORGEJO_TOKEN = saved.token;
    if (saved.url === undefined) delete process.env.FORGEJO_URL; else process.env.FORGEJO_URL = saved.url;
    serve.close();
  }
  // A throw that is not the exit sentinel is its own kind of silence: core turns
  // it into `f: <message>` + exit 1 with no status anywhere, which is the defect
  // this file is about, wearing a stack trace.
  if (thrown) return { code: "THREW: " + thrown.message, out: out.join(""), err: err.join(""), requests };
  return { code: exited ? code : 0, out: out.join(""), err: err.join(""), requests };
}

const REFUSALS = [
  ["404", 404, { message: "The target couldn't be found." }],
  ["401", 401, { message: "token is malformed: access token is empty" }],
  ["403", 403, { message: "permission denied" }],
  ["500", 500, { message: "runtime error" }],
];

const json = (status, payload) => [status, "application/json", JSON.stringify(payload)];

/**
 * The content-type a row's stub answers with. It exists because of a mutation
 * nothing else caught: deleting the transform's `/json/i` gate left every other
 * row green. A gate no input can distinguish is decoration, so the rows that
 * exercise it answer as `text/csv`.
 *
 * Not `text/plain`, which was the first guess and is a bad probe: axios reaches
 * the SAME arm for `text/plain` and for a JSON body whose content-type is absent
 * (measured — its own default transform leaves responseType:"text" bodies as
 * strings in both), so a text/plain row cannot tell a gated transform from an
 * ungated one. `text/csv` is the arm where only the content-type decides, and it
 * is not a shape Forgejo would ever answer with, so the row pins the guard
 * without pretending a real route is mislabelled.
 */
const CT = { verbs: "application/json", guard: "text/csv" };

// =====================================================================
// 1. The read verbs. Each one refused at the FIRST request it makes, so the
//    refusal cannot be mistaken for a missing row in a list.
// =====================================================================

const FIRST_REQUEST_VERBS = [
  ["pr open", ["pr", "open"], 1],
  ["pr ls", ["pr", "ls"], 1],
  ["pr check <n>", ["pr", "check", "7"], 1],
  ["pr status", ["pr", "status"], 1],
];

for (const [verbLabel, tokens, refusedAt] of FIRST_REQUEST_VERBS) {
  for (const [statusLabel, status, body] of REFUSALS) {
    test(`f fj ${verbLabel}: a ${statusLabel} is reported as a ${statusLabel}, not as an empty result`, async () => {
      const r = await fj(tokens, () => json(status, body));
      assert.equal(
        r.requests.length >= refusedAt, true,
        `the verb made ${r.requests.length} request(s); nothing was refused`,
      );
      assert.notEqual(r.code, 0, `a ${statusLabel} left exit 0; stdout: ${JSON.stringify(r.out)} stderr: ${JSON.stringify(r.err)}`);
      assert.match(r.err, new RegExp(`\\b${status}\\b`), `the HTTP status was thrown away; stderr: ${JSON.stringify(r.err)}`);
      // The server's own sentence, so 401 and 403 do not read as one another.
      assert.match(r.err, /token is malformed|couldn|permission denied|runtime error/,
        `the instance's own reason was dropped; stderr: ${JSON.stringify(r.err)}`);
      // No result on stdout for a request that produced none.
      assert.equal(r.out.trim(), "", `a refused read printed a result on stdout: ${JSON.stringify(r.out)}`);
    });
  }
}

// The two wordings the uck used to answer with for EVERY status. Asserting their
// absence is the assertion a status-shaped message could otherwise pass by
// accident: "not found" is what a 401 used to print.
for (const [label, tokens] of [["pr open", ["pr", "open"]], ["pr ls", ["pr", "ls"]]]) {
  test(`f fj ${label}: a refusal is no longer flattened into "list failed"`, async () => {
    const r = await fj(tokens, () => json(401, { message: "token is malformed: access token is empty" }));
    assert.notEqual(r.code, 0, `exit 0; stderr: ${JSON.stringify(r.err)}`);
    assert.doesNotMatch(r.err, /list failed/, `the old flattening is still the answer; stderr: ${JSON.stringify(r.err)}`);
  });
}

test("f fj pr check <n>: a 401 is not reported as \"not found\"", async () => {
  const r = await fj(["pr", "check", "7"], () => json(401, { message: "token is malformed: access token is empty" }));
  assert.notEqual(r.code, 0, `exit 0; stderr: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(r.err, /not found/, `a bad credential still claims the PR does not exist; stderr: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /\b401\b/, `stderr: ${JSON.stringify(r.err)}`);
});

// =====================================================================
// 2. The sub-request that used to be free to fail: the CI status read under
//    `pr check`, and the status read under `pr status`. A success header
//    printed over a refused status request is the exit-0-on-error this rule
//    exists to kill — it is not merely a missing line, it is a PASS.
// =====================================================================

const PR_DOC = {
  id: 7, title: "a title", state: "open", merged: false, has_conflicts: false, mergeable: true,
  head: { ref: "fix/x", label: "fix/x" },
};

test("f fj pr check: a refused commit-status request fails the command (it used to print a healthy header and exit 0)", async () => {
  const r = await fj(["pr", "check", "7"], (req, n) => {
    if (req.url.endsWith("/pulls/7")) return json(200, PR_DOC);
    if (req.url.endsWith("/commits")) return json(200, [{ sha: "deadbeefdeadbeef" }]);
    return json(500, { message: "runtime error" }); // /commits/<sha>/status
  });
  assert.ok(
    r.requests.some((q) => q.url.includes("/commits/") && q.url.endsWith("/status")),
    `the status request was never made; the stub saw ${JSON.stringify(r.requests.map((q) => q.url))}`,
  );
  assert.notEqual(r.code, 0, `a refused CI-status read left exit 0; stdout: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /\b500\b/, `stderr: ${JSON.stringify(r.err)}`);
});

test("f fj pr check: a refused commits list fails the command (it used to drop the CI block silently)", async () => {
  const r = await fj(["pr", "check", "7"], (req) =>
    req.url.endsWith("/pulls/7") ? json(200, PR_DOC) : json(403, { message: "permission denied" }),
  );
  assert.notEqual(r.code, 0, `exit 0; stdout: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /\b403\b/, `stderr: ${JSON.stringify(r.err)}`);
});

test("f fj pr status: a refusal never prints a state line", async () => {
  const r = await fj(["pr", "status"], () => json(500, { message: "runtime error" }));
  assert.notEqual(r.code, 0, `exit 0; stdout: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /\b500\b/, `stderr: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(r.out, /ci:|undefined/, `a refused status printed a state line: ${JSON.stringify(r.out)}`);
});

// =====================================================================
// 3. The other half of the rule: a GENUINE empty result keeps exit 0 and keeps
//    its stdout. Without these rows the fix above could "pass" by failing
//    everything, which would be the same defect pointing the other way.
// =====================================================================

const KEEP = [
  ["a 200 empty list on the raw path", ["GET", "/repos/my/repo/pulls"], () => [200, CT.verbs, "[]"], /^\[\]$/m],
  ["a 200 object on the raw path", ["GET", "/repos/my/repo"], () => [200, CT.verbs, '{"id":1}'], /"id": ?1/],
  ["a 204 (merged PR probe)", ["GET", "/repos/my/repo/pulls/7/merge"], () => [204, "", ""], null],
  ["pr open with no open PRs", ["pr", "open"], () => [200, CT.verbs, "[]"], /no open PRs/],
  [
    "pr check with a clean CI status",
    ["pr", "check", "7"],
    (req, n) => {
      if (req.url.endsWith("/pulls/7")) return json(200, PR_DOC);
      if (req.url.endsWith("/commits")) return json(200, [{ sha: "deadbeefdeadbeef" }]);
      return json(200, { state: "success", statuses: [], total_count: 0 });
    },
    /ci: success/,
  ],
];

for (const [label, tokens, respond, expect] of KEEP) {
  test(`a genuine success stays exit 0: ${label}`, async () => {
    const r = await fj(tokens, respond);
    assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
    if (expect !== null) assert.match(r.out, expect, `stdout: ${JSON.stringify(r.out)}`);
  });
}

// =====================================================================
// 3b. The other way the two states got confounded: a SUCCESS body arriving
//     untyped, so the verb reads it as nothing and reports nothing — exit 0 and
//     no answer. These rows drove the makeClient fix; they are the half of the
//     invariant that says "a success must LOOK like a success", and without them
//     a fix could pass section 1 by breaking every successful read instead.
//     Each row is measured against a plain 200 with a real JSON document, so the
//     only thing under test is whether the body arrived as JSON.
// =====================================================================

const SUCCESS_BODY = [
  [
    "pr open lists what the instance returned",
    ["pr", "open"],
    () => [200, CT.verbs, '[{"number":3,"title":"t","head":{"ref":"b"}}]'],
    /#3 t \[b\]/,
  ],
  [
    "pr status reports the state it was given",
    ["pr", "status"],
    () => [200, CT.verbs, '{"state":"success","statuses":[],"total_count":0}'],
    /ci: success/,
  ],
  [
    "pr check reports the PR document it was given",
    ["pr", "check", "7"],
    (req) => {
      if (req.url.endsWith("/pulls/7")) return json(200, PR_DOC);
      if (req.url.endsWith("/commits")) return json(200, [{ sha: "deadbeefdeadbeef" }]);
      return json(200, { state: "success", statuses: [], total_count: 0 });
    },
    /#7 a title \[open\]/,
  ],
];

for (const [label, tokens, respond, expect] of SUCCESS_BODY) {
  test(`a 2xx JSON body reaches the verb as JSON: ${label}`, async () => {
    const r = await fj(tokens, respond);
    assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
    assert.match(r.out, expect, `the body did not arrive typed; stdout: ${JSON.stringify(r.out)}`);
    assert.doesNotMatch(r.out, /undefined/, `the verb printed an empty verdict for a body that had one: ${JSON.stringify(r.out)}`);
  });
}

// The premise for all of the above, asserted on the code so a refactor cannot
// quietly restore the global that caused it.
test("makeClient keeps the success body's JSON type and still keeps the error body's bytes", () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js"), "utf8");
  const block = src.slice(src.indexOf("async function makeClient("), src.indexOf("// ---- arg helpers ----"));
  assert.ok(block.length > 50, "makeClient() moved? the slice for this guard is empty");
  assert.match(block, /responseType = "text"/, "the error body must stay text (51a72dd) — rawErrorBody reads the bytes");
  assert.match(block, /transformResponse/,
    "the success body has no transform: a global responseType:text hands every verb a STRING, and the verb readers (Array.isArray, .message, .state) then read nothing");
  assert.match(block, /content-type/i, "the transform must key on content-type, not on a guess at the body's shape");
});

// The content-type guard, behaviourally. Measured non-vacuity: deleting the
// `/json/i` check from the transform leaves every other row in this file green —
// so the row that catches it has to feed the transform a body whose content-type
// says it is NOT json. Two things ride on that:
//
//   1. The verb readers (apiErrorMessage, apiData) assume the body is text and
//      parse it themselves. Hand them an OBJECT and apiErrorMessage returns "",
//      which is the exact defect 51a72dd added `responseType:"text"` to remove:
//      a status with no message. A transform keyed on content-type cannot reach
//      that, because axios only runs transformResponse for a status its
//      validateStatus accepts (2xx) — the refused 500-html row in section 1 is
//      the behavioural proof, and it is checked again here at first hand.
//   2. `f fj GET <a non-JSON route>` pipes the server's bytes out untouched. A
//      transform keyed on "does it parse" would rewrite them into JSON with
//      re-serialised numbers, which is a re-encoding of a document the caller
//      asked for verbatim.
test("the transform is keyed on content-type, not on whether the bytes parse", async () => {
  // ONE document, TWO content-types, TWO different answers. That is the only
  // shape of test that can see the guard: a probe where the body changes too
  // proves nothing about which half decided.
  const DOC = "[{\"number\":3,\"title\":\"t\",\"head\":{\"ref\":\"b\"}}]";

  // (a) application/json -> the verb gets a list and answers with it.
  const asJson = await fj(["pr", "open"], () => [200, CT.verbs, DOC]);
  assert.equal(asJson.code, 0, `exit ${asJson.code}; stderr: ${JSON.stringify(asJson.err)}`);
  assert.match(asJson.out, /#3 t \[b\]/, `a JSON content-type did not reach the verb as a list: ${JSON.stringify(asJson.out)}`);

  // (b) THE SAME BYTES, TWO CONTENT-TYPES, AND THE RAW PATH MUST ANSWER DIFFERENTLY.
  //
  // This is the discriminating half the header above describes, and the raw verb is
  // the ONLY place the two transform arms are observable: a list verb funnels both
  // through readList, whose `Array.isArray` accepts a parsed array AND the raw text
  // (it walks a string body just as happily), so `pr open` prints the same rows
  // whichever arm ran. Requiring the LIST verb to diverge — which is what this half
  // used to assert — graded a channel that cannot see the guard, and it sat red
  // against correct code for three revisions. Requiring the RAW path to diverge
  // grades the channel that can.
  //
  // Deleting the `/json/i` gate makes the CSV arm below parse and re-serialise, so
  // the bytes change; deleting the try/catch makes the same arm throw. Both are
  // caught here and nowhere else in this suite (verified by mutation), which is the
  // duty this row was written to carry.
  const RAW = '{"n":1,"big":123456789012345678901234567890,"s":"x"}';
  const rawJson = await fj(["GET", "/repos/my/repo/x"], () => [200, CT.verbs, RAW]);
  const rawCsv = await fj(["pr", "open"], () => [200, CT.guard, DOC]);
  void rawCsv;
  const rawUntyped = await fj(["GET", "/repos/my/repo/x"], () => [200, CT.guard, RAW]);
  assert.equal(rawJson.code, 0, `a JSON-labelled 2xx on the raw path failed: exit ${rawJson.code}; ${JSON.stringify(rawJson.err)}`);
  assert.equal(rawUntyped.code, 0, `a non-JSON-labelled 2xx on the raw path failed: exit ${rawUntyped.code}; ${JSON.stringify(rawUntyped.err)}`);
  assert.equal(
    rawUntyped.out.trim(), RAW,
    `a body the instance did not label as JSON was re-encoded instead of relayed byte-for-byte ` +
      `(that is the content-type gate gone: the transform parsed and re-serialised a document the ` +
      `caller asked for verbatim). got ${JSON.stringify(rawUntyped.out)} want ${JSON.stringify(RAW)}`,
  );
  assert.notEqual(
    rawUntyped.out.trim(), rawJson.out.trim(),
    `the same bytes answered identically under application/json and text/csv, so nothing in this ` +
      `suite can see the /json/i gate any more: ${JSON.stringify(rawJson.out)}`,
  );
  // R3: the stub has to have been asked, twice, or the equality above compares two
  // failures rather than two answers.
  assert.equal(rawJson.requests.length, 1, `JSON arm reached the stub ${rawJson.requests.length} times`);
  assert.equal(rawUntyped.requests.length, 1, `unlabelled arm reached the stub ${rawUntyped.requests.length} times`);
});

test("a refused non-JSON body keeps its status and the page's own words", async () => {
  const PAGE = "<html><body>502 Bad Gateway</body></html>";
  const bad = await fj(["GET", "/repos/my/repo"], () => [502, "text/html", PAGE]);
  assert.notEqual(bad.code, 0, "exit 0 over a 502");
  assert.match(bad.err, /\b502\b/, `no status; stderr: ${JSON.stringify(bad.err)}`);
  assert.match(bad.err, /502 Bad Gateway/, `the page's own words were dropped; stderr: ${JSON.stringify(bad.err)}`);
  assert.equal(bad.out.trim(), "", `stdout: ${JSON.stringify(bad.out)}`);
});

// =====================================================================
// 4. The reported symptom, kept honest. The operator's repro was the RAW path
//    with a wrong owner segment; it already exits 1 and names the status, and
//    that is what this row pins, so nobody re-diagnoses the raw path as silent.
// =====================================================================

test("the raw <METHOD> <path> path already refused loudly, and still does", async () => {
  const r = await fj(["GET", "/repos/kensand/nucleotide/branches/main"], () =>
    json(404, { message: "The target couldn't be found.", url: "https://host/api/swagger", errors: [] }),
  );
  assert.equal(r.requests.length, 1, "the request must go out before its refusal is reported");
  assert.notEqual(r.code, 0, `exit 0 over a 404; stderr: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /\b404\b/, `stderr: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /The target couldn't be found\./, `stderr: ${JSON.stringify(r.err)}`);
  assert.equal(r.out.trim(), "", `stdout: ${JSON.stringify(r.out)}`);
});

// =====================================================================
// 5. Guard on the mechanism, so a refactor cannot quietly restore the
//    two-armed no-op. Prose is not the gate: this asserts the code shape.
// =====================================================================

test("getJson routes a refused response through finish(), not through its callers", () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js"), "utf8");
  const start = src.indexOf("const getJson = async (url, query) => {");
  assert.ok(start > -1, "getJson() is gone — renamed?");
  // Slice to the arrow's own closing brace. An earlier version stopped at the
  // first "\n  };", which is the END of the guard inserted above it, so the
  // window held neither return and the row below failed on the slice, not on
  // the code — a guard that cannot see what it guards is worse than none.
  const end = src.indexOf("\n  };", src.indexOf("const res = await client.get", start));
  assert.ok(end > start, "getJson's body could not be delimited");
  const body = src.slice(start, end + 5);
  assert.match(body, /if \(res && res\.error\) return finish\(res\);/, `getJson no longer hands a refusal to finish(): ${body}`);
  // The defect this file exists for: two arms returning the same object.
  // A `return` that shares its line with the guard counts: the defect was two
  // arms returning the SAME value, so arm position is irrelevant and a
  // startsWith("return ") filter would have missed the refusal arm entirely.
  const returns = body.split(/(?=return )/).filter((c) => c.trim().startsWith("return "));
  assert.equal(returns.length, 2, `getJson should have exactly two returns (refusal, success); got ${returns.length}`);
  assert.notEqual(returns[0].trim(), returns[1].trim(), "getJson's two arms return the same value again — the guard decides nothing");
});
