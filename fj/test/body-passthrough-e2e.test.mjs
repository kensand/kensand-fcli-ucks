/**
 * E2E for `f fj` body passthrough — the class fix this card exists for.
 *
 * Both field failures had one shape: the tool answered something that READS as
 * success while the caller's payload never went out.
 *   1. POST .../requested_reviewers answered 201 with [] and attached nobody
 *      (maw-ops#43: the attach had to be redone with raw curl). A missing paw
 *      attachment is indistinguishable from "paw is slow".
 *   2. POST .../merge answered `API error [Do]: Required` — the endpoint's real
 *      answer to an EMPTY body; the {"Do":"merge"} in the caller's hand never
 *      went. A dropped required body is indistinguishable from a gate refusal.
 * The wrapper's heuristics caused both: the inline-arg repair case-folded top-
 * level keys and synthesized {body:"<bare word>"} from anything it could not
 * parse, and the raw <METHOD> <path> path accepted no -f file at all (the one
 * form that survives every shell had no parser there). The adopted rule, owned
 * by core fcli (src/ucks/fj-http.ts): a caller's JSON goes to the wire
 * key-for-key, case-for-case, or the argument is REFUSED. No repair, no
 * synthesis, no body composed from loose keys.
 *
 * Same harness as joblogs-e2e: the real uck entry point (register().run(), what
 * `f` calls) in-process against a local HTTP server, FORGEJO_TOKEN/FORGEJO_URL
 * from the environment (both documented sources; 127.0.0.1 base, so nothing can
 * reach the real instance). No network, no credentials, no child process. The
 * server records the EXACT body bytes; every test asserts the outgoing JSON
 * equals the argument. The capture FORWARDS stdout/stderr (the reporter shares
 * that stream — see joblogs-e2e's note).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "../index.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "fj-body-"));

/** Run `f fj <tokens>` in-process. Resolves { code, out, err, requests }. */
async function fj(tokens) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || "", body });
      // Forgejo-shaped answers. The merge endpoint distinguishes exactly the
      // way the real one does: a delivered {"Do":...} gets the gate's 405
      // refusal; an empty/Do-less body gets 422 [Do]: Required. The reviewer
      // endpoint answers 201 with the LIST it actually received — [] when the
      // body was dropped, which is the lie this suite pins.
      const isMerge = req.url.endsWith("/merge");
      let status, payload;
      if (isMerge) {
        const hasDo = /"Do"/.test(body);
        status = hasDo ? 405 : 422;
        payload = hasDo
          ? { message: "", url: "http://127.0.0.1/api/swagger" }
          : { message: "[Do]: Required", url: "http://127.0.0.1/api/swagger" };
      } else if (req.url.includes("requested_reviewers")) {
        let reviewers = [];
        try { reviewers = JSON.parse(body || "null")?.reviewers ?? []; } catch { /* dropped body => [] */ }
        status = 201;
        payload = reviewers;
      } else {
        status = body ? 201 : 422; // comments: [Body]: Required on an empty body
        payload = body ? { id: 1 } : { message: "[Body]: Required" };
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));

  const saved = {
    token: process.env.FORGEJO_TOKEN,
    url: process.env.FORGEJO_URL,
    exit: process.exit,
  };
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
  const SENTINEL = "__fj_exit__";
  process.exit = (c = 0) => { code = c ?? 0; throw new Error(SENTINEL); };
  try {
    await register(null).run([], { _: tokens }, { registry: {} });
  } catch (e) {
    if (!e || e.message !== SENTINEL) {
      // A THROW from the uck is also a refusal, and fj's contract is
      // err()->exit; an escaping exception still counts as "sent nothing".
      err.push(String(e?.message || e));
      code = 1;
    }
  } finally {
    process.exit = saved.exit;
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    if (saved.token === undefined) delete process.env.FORGEJO_TOKEN; else process.env.FORGEJO_TOKEN = saved.token;
    if (saved.url === undefined) delete process.env.FORGEJO_URL; else process.env.FORGEJO_URL = saved.url;
    await new Promise((r) => srv.close(r));
  }
  return { code, out: out.join(""), err: err.join(""), requests };
}

test("inline object body reaches the wire unchanged (the flat comment shape)", async () => {
  const r = await fj(["POST", "/repos/o/r/issues/38/comments", '{"body":"verbatim inline"}']);
  assert.equal(r.requests.length, 1, `exactly one request; err=${r.err}`);
  assert.deepEqual(JSON.parse(r.requests[0].body), { body: "verbatim inline" });
});

test("-f file on the raw <METHOD> <path> path: the file bytes reach the wire unchanged", async () => {
  const f = path.join(TMP, "comment.json");
  fs.writeFileSync(f, JSON.stringify({ body: "from file" }));
  const r = await fj(["POST", "/repos/o/r/issues/38/comments", "-f", f]);
  assert.equal(r.requests.length, 1, `exactly one request; err=${r.err}`);
  assert.deepEqual(JSON.parse(r.requests[0].body), { body: "from file" });
});

test("the merge body {Do:'merge'} reaches the wire CAPITALIZED — no [Do]: Required", async () => {
  const r = await fj(["POST", "/repos/o/r/pulls/45/merge", '{"Do":"merge"}']);
  assert.equal(r.requests.length, 1, `exactly one request; err=${r.err}`);
  assert.deepEqual(JSON.parse(r.requests[0].body), { Do: "merge" },
    "a case-folded key is a dropped body wearing a gate refusal's face");
  // The fixture gate mirrors the real one: a delivered Do answers 405 with the
  // gate's words; only an UNREADABLE body answers [Do]: Required.
  assert.doesNotMatch(r.out + r.err, /Required/,
    "a delivered {Do:...} must never read as [Do]: Required");
});

test("the reviewers array reaches the wire — the silent 201-with-[] attach", async () => {
  const f = path.join(TMP, "reviewers.json");
  fs.writeFileSync(f, JSON.stringify({ reviewers: ["paw"] }));
  const r = await fj(["POST", "/repos/o/r/pulls/45/requested_reviewers", "-f", f]);
  assert.equal(r.requests.length, 1, `exactly one request; err=${r.err}`);
  assert.deepEqual(JSON.parse(r.requests[0].body), { reviewers: ["paw"] });
  // The uck prints what the server ACTUALLY attached; a dropped body would make
  // the fixture answer [] and the printed evidence would lose "paw".
  assert.match(r.out, /paw/, "the reported attach must reflect the delivered body");
});

test("a non-JSON inline arg is REFUSED and sends NOTHING — no synthesized {body:...}", async () => {
  const r = await fj(["POST", "/repos/o/r/issues/38/comments", "just a bare word"]);
  assert.equal(r.requests.length, 0, `a refused arg must send nothing; bodies: ${JSON.stringify(r.requests.map(q => q.body))}`);
});

test("an object arg on GET stays in the query and never becomes a body", async () => {
  // Shipped behaviour this fix must NOT regress: `f fj GET /x '{"a":1}'`
  // addressed the QUERY (a GET carries no body), and the internal marker of
  // the object-as-body form must never leak onto the wire.
  const r = await fj(["GET", "/repos/o/r/pulls", '{"state":"open"}']);
  assert.equal(r.requests.length, 1, `exactly one request; err=${r.err}`);
  assert.ok(!r.requests[0].body, `GET must carry no body; got ${JSON.stringify(r.requests[0].body)}`);
  assert.match(decodeURIComponent(r.requests[0].url), /state=open/, `query preserved; url=${r.requests[0].url}`);
  assert.doesNotMatch(r.requests[0].url, /fjArg/, "no internal sentinel on the wire");
});

test("a caller who passed no body sends NO body — not even {}", async () => {
  const r = await fj(["POST", "/repos/o/r/actions/runs/1/rerun"]);
  assert.equal(r.requests.length, 1, `exactly one request; err=${r.err}`);
  assert.ok(!r.requests[0].body, `no body on the wire; got: ${JSON.stringify(r.requests[0].body)}`);
});
