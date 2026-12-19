// A LIST READ CANNOT SILENTLY BE ONE PAGE (Orca item 265).
//
// THE INCIDENT. A heartbeat sweep asked "are there open PRs by author X?" with
//
//     f fj GET "repos/<o>/<r>/pulls?state=open&limit=1"
//
// and reported "no open PRs". It was wrong: the repo had more open PRs than fit
// in one page, the author's PR was on a later page, and `limit=` is NOT the
// page-size knob on Forgejo/Gitea. A `count === 0` taken from a capped page is a
// measurement of a PAGE, not of the COLLECTION — and every downstream "nothing
// to do" branch in every heartbeat that ever ran that command believed it.
//
// MEASURED LIVE on forgejo.kensand.net before this change (2026-12-17), so the
// premises below are facts of the instance and not guesses about it:
//
//     GET repos/kensand.net/607-infrastructure/issues?state=all&limit=1   -> 1 row
//     GET repos/kensand.net/607-infrastructure/issues?state=all           -> 30 rows
//     GET repos/kensand.net/607-infrastructure/issues?state=all&page=2    -> 30 rows (page 2 of 30/page-size)
//     GET repos/kensand.net/durak/pulls?state=open&limit=1                -> 1 row  (2 exist)
//
// So `limit=` does cap the reply, and the reply carries no field saying it was
// capped. Nothing the caller gets back distinguishes "1 issue exists" from "I
// showed you the first row of a longer list".
//
// THE FIX HAS FOUR PARTS and each one has its own block below, because a fix
// that only does one of them still answers "no open PRs" from one page:
//
//   (a) a `limit=` on a list read is refused, not forwarded. A caller who meant
//       "give me at most N rows" writes `per_page=N`, which is honoured and says
//       so; a caller who meant "tell me the truth about the collection" gets
//       every page. The refusal exists because the two intents are not
//       distinguishable from `limit=1`, and guessing wrong is the incident.
//   (b) every list read follows the server's `Link: rel="next"` until the server
//       stops offering a page, so the array on stdout is the collection.
//   (c) any read that walked more than one page prints `pages=N rows=M` on
//       stderr — the reader can see the walk happened. One page prints nothing:
//       a pagination log for a walk that did not happen would train people to
//       ignore the line.
//   (d) `pr open` / `pr ls` — the command that answers "are there open PRs?" —
//       refuses to print `no open PRs` unless the page count is printed next to
//       it. "no open PRs" plus `pages=1 rows=0` is a real census; a bare `no
//       open PRs` is not.
//
// WHAT THE RED LOOKED LIKE, run against the pre-fix index.js (kept in the PR
// body as before/after counts). Against a stub that serves 50 rows on page 1 with
// `Link: rel="next"` and the author's PR #777 on page 2:
//
//     rows the pre-fix code returned   50    (page 1 only)
//     rows that actually exist         51
//     PR #777 in the result            false   <- the false "no open PRs"
//     any pages=/rows= anywhere        false
//
// A ZERO-LENGTH RESULT IS NEVER TAKEN AS PROOF. No test here asserts
// `length === 0` as evidence of "nothing open": that assertion is satisfied by
// exactly the truncation this file is about. Empty answers are proved by the
// page/row tally (`pages=1 rows=0`) and by the request list, and the "nothing
// open" case is always paired with a repo shape where the same predicate IS true.
//
// OFFLINE: a local HTTP server stands in for the instance (same harness as
// read-error-not-empty.test.mjs / raw-body.test.mjs), FORGEJO_URL/FORGEJO_TOKEN
// are set so nothing touches the credential store, and every assertion also reads
// `requests` — what the instance actually received, which is the only proof of
// how many pages were fetched.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "../index.js";

const HOST = "127.0.0.1";
const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function cloneOf(originUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fj-pages-"));
  const git = (a) => execFileSync("git", a, { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
  git(["init", "-q"]);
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
 * Run `f fj <tokens>` against a stub instance.
 *
 * `respond(req, n)` returns [status, headers, payload] exactly as the instance
 * would write them, so a `Link` header is a real response header rather than
 * something this file hands to fj directly. `requests` is the instance's access
 * log: the page count fj printed is only believable against it.
 */
async function fj(tokens, respond) {
  const prevCwd = process.cwd();
  const requests = [];
  // R3: the access log is the stub's evidence, and the URL is the part of it that
  // matters. A double-prefixed follow (`/api/v1/http://host/api/v1/…`) still gets a
  // 200 and a body from a stub that matches the endpoint loosely, so a row that only
  // COUNTS requests passes on a walk that asked for nonsense. `fjPaths` holds the
  // hits whose path is sane; a row asserts both counts agree to catch that mutant.
  const fjPaths = [];
  // stderr is captured through a TEMPORARY FILE on the same fd, not by patching
  // process.stderr.write. reportListTally() writes through the stream handle it
  // captured at module load — deliberately, so no caller can make the tally
  // disappear by replacing the stream — so a patched write() would not see it and
  // every assertion about the tally would be an assertion about the harness.
  const errFile = fs.mkdtempSync(path.join(os.tmpdir(), "fj-pages-err-"));
  const errFd = fs.openSync(path.join(errFile, "stderr.txt"), "w");
  const serve = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, path: req.url.split("?")[0] });
      if (!BAD_URL.test(req.url)) fjPaths.push(req.url);
      const [status, headers, payload] = respond(req, requests.length);
      res.writeHead(status, headers || {});
      res.end(payload);
    });
  });
  const port = await new Promise((r) => serve.listen(0, HOST, () => r(serve.address().port)));
  const cwd = cloneOf(`http://${HOST}:${port}/my/repo`);

  const saved = { token: process.env.FORGEJO_TOKEN, url: process.env.FORGEJO_URL, exit: process.exit };
  process.env.FORGEJO_TOKEN = "test-token";
  delete process.env.FORGEJO_URL;

  const out = [];
  const errChunks = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  const toErr = (c, e, cb) => {
    if (typeof c === "string") { errChunks.push(c); try { fs.writeSync(errFd, c); } catch { /* fd gone */ } }
    return realErr(c, e, cb);
  };
  process.stdout.write = (c, e, cb) => { if (typeof c === "string") out.push(c); return realOut(c, e, cb); };
  process.stderr.write = toErr;
  let code = 0;
  let exited = false;
  let thrown = null;
  let errAll = "";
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
    // Anything written straight to fd 2 (the tally) is in the file; the patched
    // stream also forwarded every chunk, so reading the fd is the superset.
    let errText = errChunks.join("");
    try { fs.fsyncSync(errFd); } catch { /* ignore */ }
    try { errText = fs.readFileSync(path.join(errFile, "stderr.txt"), "utf8") || errText; } catch { /* ignore */ }
    fs.closeSync(errFd);
    fs.rmSync(errFile, { recursive: true, force: true });
    errAll = errText;
    if (saved.token === undefined) delete process.env.FORGEJO_TOKEN; else process.env.FORGEJO_TOKEN = saved.token;
    if (saved.url === undefined) delete process.env.FORGEJO_URL; else process.env.FORGEJO_URL = saved.url;
    serve.close();
  }
  if (thrown) return { code: "THREW: " + thrown.message, out: out.join(""), err: errAll, requests };

  // Split stdout the way a caller would: the JSON document, then anything printed
  // beside it. A bare `[...]`/`{...}` document is what `| jq` consumes today; a
  // wrapper document {"pages":…,"rows":…,"data":[…]} is the other shape a fix
  // could take, and both are recognised here so the suite pins the CONTRACT
  // (pages, rows, every page, author present) rather than one formatting choice.
  const text = out.join("");
  const tally = /pages=(\d+)\b.*?rows=(\d+)\b/.exec(text) || /rows=(\d+)\b.*?pages=(\d+)\b/.exec(text);
  const pages = tally ? Number(tally[1]) : null;
  const rows = tally ? Number(tally[2]) : null;
  let data = null;
  let wrapper = null;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) data = parsed;
    else if (parsed && Array.isArray(parsed.data)) { wrapper = parsed; data = parsed.data; }
  } catch {
    const m = /(\[[\s\S]*\]|\{[\s\S]*\})/.exec(text);
    if (m) { try { data = JSON.parse(m[1]); } catch { data = null; } }
  }
  return { code, out: text, err: errAll, requests, fjPaths, data, pages, rows, wrapper };
}

/** A path that contains another URL is a broken follow, not a page fetch. */
const BAD_URL = /\/https?:\/\//;

const JSON_CT = { "content-type": "application/json" };
const json = (payload, extra = {}) => [200, { ...JSON_CT, ...extra }, JSON.stringify(payload)];

const pr = (n, author = "someone") => ({
  number: n,
  title: `pr ${n}`,
  state: "open",
  head: { ref: `b${n}`, label: `${author}/b${n}` },
});

/**
 * THE STUB THAT MAKES THE INCIDENT REPRODUCIBLE: page 1 is FULL (4 rows = N, the
 * same relation as 50 = the instance's page size) and carries
 * `Link: …page=2; rel="next"`; page 2 holds the PR the sweep is looking for.
 *
 * `pages` counts how many times the instance was asked for this list, which is
 * what makes "did the fix really walk" a measurement instead of a claim.
 */
/**
 * The two spellings a real Forgejo uses for `rel="next"`, selectable per stub:
 * ABSOLUTE (`<https://host/api/v1/repos/…?page=2>`, which is what an instance
 * mounted under a sub-path writes) and BASE-RELATIVE (`</repos/…?page=2>`, a
 * root-installed one). Following only one of them silently stops at page 1 on
 * instances that use the other, so both are exercised here and in rows 11/12.
 */
const absHref = () => (href) => href;                 // instance mounted under /api/v1
// A root-installed instance writes the path RELATIVE TO THE API BASE, so the
// mount point that fj prepends is absent from the header. `/api/v1` is that mount
// point here; the stub is served with FORGEJO_URL=http://host, so it is real.
const relHref = () => (href) => href.replace(/^\/api\/v1(?=\/)/, "");

function multipage({ pageSize = 4, authorNumber = 777, author = "kenny", prefix = "/repos/my/repo/pulls", href = absHref }) {
  const asked = [];
  const respond = (req) => {
    const u = new URL(`http://x${req.url}`);
    // Match the endpoint, not the mount point: fj requests `<apiBase>/repos/…`, and
    // asserting on the full pathname would make a row red because of the harness's
    // own prefix rather than because of the code under test.
    if (!u.pathname.endsWith(prefix)) return json([]);
    const page = Number(u.searchParams.get("page") || "1");
    asked.push(req.url);
    if (page === 1) {
      const items = Array.from({ length: pageSize }, (_, i) => pr(pageSize + i));
      return json(items, { link: `<${href(req.url)(`${u.pathname}?state=open&page=2`)}>; rel="next"` });
    }
    if (page === 2) return json([pr(authorNumber, author)]);
    return json([]);
  };
  return { respond, asked };
}

/**
 * The tally, read from EITHER order (`pages=N rows=M` or `rows=M pages=N`) and
 * from either stream. Tolerant about ORDER and PLACEMENT on purpose: the contract
 * this suite pins is "the numbers are printed and they are the truth", not where
 * the words sit — so a fix that reformats the line is not falsely red, and a fix
 * that omits a number is.
 */
const tallyOf = (text) => {
  const p = /\bpages=(\d+)\b/.exec(text);
  const r = /\brows=(\d+)\b/.exec(text);
  return { pages: p ? Number(p[1]) : null, rows: r ? Number(r[1]) : null };
};
const numbersIn = (rows) => (Array.isArray(rows) ? rows.map((r) => r.number) : []);
/** Both streams. The tally belongs on stderr (stdout is the jq document), but a
 *  row must not go red because a legitimate fix printed it on stdout too. */
const BOTH = (r) => r.out + "\n" + r.err;

// =====================================================================
// 1. THE RED. A sweep over a >1-page list must contain the row that lives on
//    page 2. Pre-fix this is the false "no open PRs": the sweep ran, found
//    nothing, and had no way to say it had only looked at page 1.
// =====================================================================

test("GET a multi-page list: every page arrives, and the sweep finds the row on page 2", async () => {
  const { respond, asked } = multipage({});
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], respond);

  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  const nums = numbersIn(r.data);
  // Side by side, as the task demands: the page-1-only length and the true length.
  assert.equal(
    nums.length, 5,
    `a 2-page instance (4 rows on page 1 + 1 on page 2) yielded ${nums.length} row(s) ` +
      `[${nums.join(",")}]: a one-page answer is a measurement of a page, not of the collection`,
  );
  assert.equal(
    nums.includes(777), true,
    `PR #777 exists on page 2 and is absent from the sweep — this is the false "no open PRs". ` +
      `Got ${nums.length} rows [${nums.join(",")}], pages=${r.pages}`,
  );
  // The printed tally agrees with the instance's own access log.
  assert.equal(asked.length, 2, `the instance served ${asked.length} request(s): ${asked.join(" ")}`);
  assert.equal(r.fjPaths.length, 2, `a follow asked for a malformed path: ${r.requests.map((x) => x.url).join(" ")}`);
  const t = tallyOf(BOTH(r));
  assert.equal(t.pages, 2, `no pages=2 anywhere: ${JSON.stringify({ out: r.out.slice(0, 80), err: r.err })}`);
  assert.equal(t.rows, 5, `rows= must count every row the walk collected: ${JSON.stringify(r.err)}`);
});

test("pages=/rows= is printed on stderr so `| jq` still parses, and matches the access log", async () => {
  const { respond, asked } = multipage({});
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], respond);
  const t = tallyOf(r.err);
  assert.ok(t.pages !== null, `the walk was not reported on stderr, so a piped reader cannot see it: ${JSON.stringify(r.err)}`);
  assert.equal(t.pages, asked.length, `pages=${t.pages} but the instance served ${asked.length}`);
  assert.equal(t.rows, 5, `rows= wrong for a 5-row collection: ${JSON.stringify(r.err)}`);
  // The stdout contract for the common `f fj GET … | jq` must survive the tally.
  let parsed;
  try { parsed = JSON.parse(r.out); } catch { parsed = null; }
  assert.ok(
    Array.isArray(parsed) || Array.isArray(parsed?.data),
    `stdout is no longer a JSON document a pipe can read: ${JSON.stringify(r.out.slice(0, 120))}`,
  );
});

// =====================================================================
// 2. (a) `limit=` IS NOT THE PAGE-SIZE KNOB. Refuse it on a list read rather
//    than forward a parameter that silently truncates the answer.
//    Discriminating case, ONE document TWO inputs TWO answers: a stub that
//    answers 4 rows for `state=open` and 1 row for `state=closed` must answer
//    `limit=1` with a REFUSAL (and zero requests) and `per_page=1` with the
//    closed row. A fix that normalised limit to per_page would answer "1 row"
//    for both inputs and cannot pass this pair; a fix that forwarded limit
//    unchanged cannot pass the first row.
// =====================================================================

test("limit=1 on a list read is refused and sends no request", async () => {
  const seen = [];
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open&limit=1"], (req) => {
    seen.push(req.url);
    return json([pr(1)]);
  });
  assert.equal(seen.length, 0, `a capped read was sent to the instance: ${seen.join(" ")}`);
  // `code` is the string "THREW: …" when the uck THREW instead of refusing, and a
  // refusal must be a clean exit 1. "not 0" is satisfied by a crash too, which is how
  // this row stayed green through a `sliced is not defined` ReferenceError.
  assert.equal(typeof r.code, "number", `the read threw instead of refusing: ${JSON.stringify(r.code)}`);
  assert.equal(r.code, 1, `exit 0 for a read whose answer cannot be a census: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /limit=/, `the refusal does not name the parameter at fault: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /per_page/, `the refusal gives no way to say what was meant: ${JSON.stringify(r.err)}`);
  // The refusal IS the deliverable, so its own text is asserted, not just its words:
  // no unrendered template left in it (`${NL}` inside a template literal is
  // undefined, and this message shipped printing those five characters), and the
  // two remedy lines are the caller's own path — one with limit= dropped, one with
  // it turned into per_page=N — because a remedy you cannot paste is decoration.
  assert.doesNotMatch(r.err, /\$\{|undefined/, `the refusal printed its own template: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /f fj GET \/repos\/my\/repo\/pulls\s+(#|\s)#/, `remedy line is not the caller's path: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /per_page=1/, `the per_page remedy lost the caller's own number: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(r.err, /limit=1\s+#/, `the "every page" remedy still carries the cap it is refusing: ${JSON.stringify(r.err)}`);
  // The refusal is the deliverable, so its own text is asserted: no unrendered
  // template left in it (a `${NL}` in a template literal is undefined, and this
  // message shipped printing those five characters), and the remedy lines are the
  // caller's real path with the limit= pair gone — pasteable, not mangled.
  assert.doesNotMatch(r.err, /\$\{|undefined/, `the refusal printed its own template: ${JSON.stringify(r.err)}`);
  assert.ok(
    r.err.includes("f fj GET /repos/my/repo/pulls   #") || /f fj GET \/repos\/my\/repo\/pulls(\s|#)/.test(r.err),
    `the remedy line is not the caller's path: ${JSON.stringify(r.err)}`,
  );
  assert.match(r.err, /per_page=1/, `the per_page remedy did not carry the caller's own number: ${JSON.stringify(r.err)}`);
  // The word that would have made the incident possible must not be printed as an answer.
  assert.doesNotMatch(r.out, /no open PRs/, "a refused read printed a census");
});

test("per_page=1 on the SAME document answers differently, and admits it is one page", async () => {
  // ONE stub document, TWO inputs, TWO answers. The 4-row "open" list is only
  // reachable without limit=; the closed slice is deliberately 1 row so the
  // per_page row proves the parameter was HONOURED, not swallowed by the walk.
  const respond = (req) => {
    const u = new URL(`http://x${req.url}`);
    const state = u.searchParams.get("state");
    // closed: one row, no next link (a 1-page collection).
    if (state === "closed") return json([pr(7)]);
    // open: a 2-page collection, 4 rows on page 1 and 1 more on page 2.
    if ((u.searchParams.get("page") || "1") === "1") {
      return json([pr(1), pr(2), pr(3), pr(4)], {
        link: `<${u.pathname}?state=open&page=2>; rel="next"`,
      });
    }
    return json([pr(99)]);
  };
  const r = await fj(["GET", "/repos/my/repo/pulls?state=closed&per_page=1"], respond);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.equal(r.requests.length, 1, `per_page asks for one page; ${r.requests.length} were fetched: ${r.requests.map((x) => x.url).join(" ")}`);
  assert.deepEqual(numbersIn(r.data), [7], "per_page=1 must return the one closed row");
  const t = tallyOf(BOTH(r));
  assert.equal(
    t.pages, 1,
    `a caller-chosen single page must say so (pages=1) or the reader cannot tell it from a census: ${JSON.stringify(r.err)}`,
  );
  assert.equal(t.rows, 1, `rows= must be the one row of that page: ${JSON.stringify(r.err)}`);

  // The other input, the SAME stub: the open slice is a 2-page collection, so a
  // bare read must walk both pages. A fix that normalised `limit=1` into
  // `per_page=1` would answer one row here too, and could not pass this pair.
  const all = await fj(["GET", "/repos/my/repo/pulls?state=open"], respond);
  assert.equal(all.code, 0, `exit ${all.code}; stderr: ${JSON.stringify(all.err)}`);
  assert.deepEqual(numbersIn(all.data).length, 5, `a walked read yielded ${numbersIn(all.data).length}, expected all 5`);
  const ta = tallyOf(BOTH(all));
  assert.deepEqual([ta.pages, ta.rows], [2, 5], `the walk must report both pages: ${JSON.stringify(all.err)}`);
});

test("per_page is forwarded to the instance, not swallowed by the walk", async () => {
  const { respond } = multipage({});
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open&per_page=3"], respond);
  assert.equal(r.requests.length, 1, `fetched ${r.requests.length}: ${r.requests.map((x) => x.url).join(" ")}`);
  assert.match(r.requests[0].url, /per_page=3/, `per_page never reached the instance: ${r.requests[0].url}`);
});

test("limit= is refused on the named-endpoint path too, and the stub proves it was reachable", async () => {
  // A zero-request assertion alone is NOT proof: it is also what a row whose call
  // never reached the instance looks like. So the refusal is paired with the SAME
  // endpoint called WITHOUT limit=, which must hit the stub and be answered — that
  // is what makes seen.length === 0 above a refusal rather than a near-miss.
  const stub = (req) => { seen.push(req.url); return json([pr(1)]); };
  const seen = [];
  const r = await fj(["call", "repoListPullRequests", "ownerName=my", "repoName=repo", "limit=1"], stub);
  assert.equal(seen.length, 0, `a capped named-endpoint read was sent: ${seen.join(" ")}`);
  // `code` is the string "THREW: …" when the uck THREW instead of refusing, and a
  // refusal must be a clean exit 1. "not 0" is satisfied by a crash too, which is how
  // this row stayed green through a `sliced is not defined` ReferenceError.
  assert.equal(typeof r.code, "number", `the read threw instead of refusing: ${JSON.stringify(r.code)}`);
  assert.equal(r.code, 1, `exit 0 for a capped read: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /limit=/, `stderr did not name limit: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /per_page/, `the named-endpoint refusal names no way to say what was meant: ${JSON.stringify(r.err)}`);

  const ok = [];
  const hit = await fj(["call", "repoListPullRequests", "ownerName=my", "repoName=repo"], (req) => { ok.push(req.url); return json([pr(2)]); });
  assert.ok(ok.length > 0, "POSITIVE CONTROL FAILED: this endpoint never reaches the stub, so the row above proves nothing");
  assert.equal(hit.code, 0, `the uncapped named-endpoint read failed: exit ${hit.code}; stderr: ${JSON.stringify(hit.err)}`);
});

// =====================================================================
// 3. (c) A one-page read prints NO pagination log. Without this row the fix
//    could "prove" it paginates by printing `pages=1` on every read forever,
//    and the line would be noise within a week.
// =====================================================================

test("a one-page read reports pages=1 rows=2 and never claims a walk it did not do", async () => {
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], () => json([pr(1), pr(2)]));
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.equal(r.requests.length, 1, `a list with no Link rel="next" must be one request, got ${r.requests.length}`);
  assert.equal(numbersIn(r.data).length, 2, "rows lost from a one-page list");
  const t = tallyOf(BOTH(r));
  assert.deepEqual([t.pages, t.rows], [1, 2], `a 1-page read must report exactly one page: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(
    BOTH(r), /pages=[2-9]\d*|rows=[3-9]\d*/,
    `a single-page read claimed a bigger walk than it did: ${JSON.stringify({ out: r.out.slice(0, 60), err: r.err })}`,
  );
  // The tally is there even when the caller asked for nothing special: its ABSENCE
  // is what made a truncated page indistinguishable from a complete one.
  assert.match(r.err, /pages=\d+[^\n]*rows=\d+|rows=\d+[^\n]*pages=\d+/, `no tally on stderr: ${JSON.stringify(r.err)}`);
});

// =====================================================================
// 4. (d) THE HEARTBEAT COMMAND. `pr open` answers "are there open PRs?", so a
//    bare `no open PRs` is the most consequential false answer in this uck.
//    It must carry its page/row evidence, in both directions.
// =====================================================================

test("pr open over a >1-page list finds the page-2 PR instead of saying none are open", async () => {
  const { respond, asked } = multipage({});
  const r = await fj(["pr", "open"], respond);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.equal(
    /#777/.test(r.out), true,
    `#777 is open on page 2 and 'pr open' did not print it (asked ${asked.length} page(s)): ${JSON.stringify(r.out)}`,
  );
  assert.match(
    r.out + r.err, /pages=2\b/,
    `'pr open' walked pages without saying so: ${JSON.stringify({ out: r.out, err: r.err })}`,
  );
});

test("pr open says 'no open PRs' ONLY beside its evidence (pages=1 rows=0)", async () => {
  const r = await fj(["pr", "open"], () => json([]));
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.match(r.out, /no open PRs/, `a genuinely empty list must still answer plainly: ${JSON.stringify(r.out)}`);
  assert.match(
    r.out + r.err, /pages=1\b/,
    `"no open PRs" with no page count is the claim this task exists to kill: ${JSON.stringify({ out: r.out, err: r.err })}`,
  );
  assert.match(r.out + r.err, /rows=0\b/, `"no open PRs" must show it collected zero rows: ${JSON.stringify(r.err)}`);
});

test("the empty answer and the one-row answer are distinguishable, both with evidence", async () => {
  const empty = await fj(["pr", "open"], () => json([]));
  const one = await fj(["pr", "open"], () => json([pr(42)]));
  assert.equal(empty.code, 0, `exit ${empty.code}`);
  assert.equal(one.code, 0, `exit ${one.code}`);
  assert.match(empty.out + empty.err, /rows=0\b/, `empty read shows no rows= tally: ${JSON.stringify(empty.err)}`);
  assert.match(one.out + one.err, /rows=1\b/, `one-row read shows no rows= tally: ${JSON.stringify(one.err)}`);
  assert.doesNotMatch(one.out, /no open PRs/, "a read that found a PR said there were none");
  // NOT `assert(rows.length === 0)`: zero is also what a truncated page yields.
  assert.equal(empty.requests.length, 1, "the empty census asked for more than one page and said nothing about it");
});

// =====================================================================
// 5. The walk follows the other header shape, and stops where the instance says
//    to stop. A follow that ignores `page=` would re-request page 1 forever; a
//    stop condition off by one would drop the last page.
// =====================================================================

test("an absolute-URL Link rel=\"next\" is followed too (Forgejo writes both forms)", async () => {
  const asked = [];
  const r = await fj(["GET", "/repos/my/repo/issues?state=all"], (req) => {
    const u = new URL(`http://x${req.url}`);
    const page = Number(u.searchParams.get("page") || "1");
    asked.push(req.url);
    if (page > 3) return json([]);
    // A page size of 2, stated in the header the walk reads (`per_page=2`) and
    // matched by the rows delivered: a 3-page collection of 6. The alternative —
    // 2 rows per page with no per_page= — means "page size 30, this page is short",
    // which the short-page rule ends at page 1, and asserting 3 pages there would
    // be the suite asking the code to break its own stop condition.
    const items = [{ number: page * 10 }, { number: page * 10 + 1 }];
    const headers = {
      "content-type": "application/json",
      // Absolute form + first, the way a real Forgejo reply looks: only
      // rel="next" may be followed, and it must be the URL the server wrote.
      link:
        `<http://127.0.0.1:1/api/v1/repos/my/repo/issues?state=all&per_page=2&page=${page + 1}>; rel="next", ` +
        `<http://127.0.0.1:1/api/v1/repos/my/repo/issues?state=all&per_page=2&page=1>; rel="first"`,
    };
    if (page === 3) delete headers.link; // last page: no next
    return [200, headers, JSON.stringify(items)];
  });
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.equal(asked.length, 3, `stopped after ${asked.length} requests: ${asked.join(" ")}`);
  // The URL, not the count: an absolute Link target that is not stripped becomes
  // `<base>/https://host/api/v1/…`, which a loose stub answers with 200 — so a walk
  // can look like three successful pages while asking for three nonsense paths.
  assert.equal(
    r.fjPaths.length, 3,
    `a rel="next" was followed into a malformed path (absolute Link not stripped to its path): ${r.requests.map((x) => x.url).join(" ")}`,
  );
  assert.equal(numbersIn(r.data).length, 6, `3 pages x 2 rows = 6 rows expected, got ${numbersIn(r.data).length}`);
  assert.match(r.err, /pages=3\b/, `pages= must count the walk: ${JSON.stringify(r.err)}`);
});

test("a Link rel=\"prev\" alone is never followed (no infinite ping-pong)", async () => {
  const asked = [];
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], (req) => {
    asked.push(req.url);
    const headers = {
      "content-type": "application/json",
      link: '</repos/my/repo/pulls?state=open&page=1>; rel="prev"',
    };
    return [200, headers, JSON.stringify([pr(1)])];
  });
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.equal(asked.length, 1, `a rel="prev" was followed: ${asked.join(" ")}`);
  // The tally still prints (it is unconditional), and it must say ONE page: a
  // read that followed prev would report pages=2 for the same stub.
  const t = tallyOf(BOTH(r));
  assert.deepEqual([t.pages, t.rows], [1, 1], `rel="prev" changed the reported walk: ${JSON.stringify(r.err)}`);
});

test("the walk has a hard cap and says the read was capped", async () => {
  // A stub that promises page 2 forever, at its OWN stated page size, so the
  // short-page rule cannot end the walk and only fj's bound can. That distinction
  // is the point of the row: a stub that handed back 1 row while offering more
  // pages would be a short page, and reporting that as "capped" would be a lie in
  // the safe direction — which is still a lie, and the next row pins the opposite.
  let n = 0;
  const PAGE = 2;
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], (req) => {
    n++;
    const headers = {
      "content-type": "application/json",
      link: `</repos/my/repo/pulls?state=open&per_page=${PAGE}&page=${n + 1}>; rel="next"`,
    };
    return [200, headers, JSON.stringify([pr(n * 10), pr(n * 10 + 1)])];
  });
  assert.ok(n <= 200, `the walk fetched ${n} pages with no bound`);
  assert.equal(n, 200, `the bound should be what stopped this walk, after ${n} pages`);
  assert.match(
    r.out + r.err, /pages=/,
    `a capped walk printed no page count, so 200 rows read like a census: ${JSON.stringify(r.err)}`,
  );
  assert.match(
    r.out + r.err, /capped|truncat|more pages|stopped/i,
    `a capped read must say it is capped: ${JSON.stringify(r.err)}`,
  );
});

test("a refusal on a later page is reported, not folded into the page-1 answer", async () => {
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], (req) => {
    const page = Number(new URL(`http://x${req.url}`).searchParams.get("page") || "1");
    if (page === 1) {
      return [200, { ...JSON_CT, link: '</repos/my/repo/pulls?state=open&page=2>; rel="next"' }, JSON.stringify([pr(1)])];
    }
    return [500, JSON_CT, JSON.stringify({ message: "runtime error" })];
  });
  // Item 282's contract must survive the walk: a refused page is a refusal.
  // `code` is the string "THREW: …" when the uck THREW instead of refusing, and a
  // refusal must be a clean exit 1. "not 0" is satisfied by a crash too, which is how
  // this row stayed green through a `sliced is not defined` ReferenceError.
  assert.equal(typeof r.code, "number", `the read threw instead of refusing: ${JSON.stringify(r.code)}`);
  assert.notEqual(r.code, 0, `a 500 on page 2 left exit 0 with a page-1 answer: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /\b500\b/, `the HTTP status was thrown away: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(r.out, /(^|\n)\[/, `a refused walk still printed a partial collection as the answer: ${JSON.stringify(r.out)}`);
});

test("an instance that offers rel=\"next\" with a short page is a census, not a capped read", async () => {
  // The other side of the cap row: some instances write rel="next" for an EMPTY
  // next page. A walker that trusted the header alone would fetch 200 pages of
  // nothing and then shout "capped" at a collection it had actually finished —
  // which would train everyone to ignore the word. One extra page, then silence.
  let n = 0;
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], (req) => {
    n++;
    const headers = {
      "content-type": "application/json",
      link: '</repos/my/repo/pulls?state=open&page=' + (n + 1) + '>; rel="next"',
    };
    return [200, headers, JSON.stringify(n === 1 ? [pr(1), pr(2)] : [])];
  });
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.equal(n, 2, `a short page must end the walk after one empty probe, got ${n} requests`);
  const t = tallyOf(BOTH(r));
  assert.deepEqual([t.pages, t.rows], [2, 2], `short-page census mis-reported: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(
    BOTH(r), /capped|truncat/i,
    `a completed read was reported as capped, so the word stops meaning anything: ${JSON.stringify(r.err)}`,
  );
});

// =====================================================================
// 6. Nothing from item 282 may regress: a genuine empty list is still exit 0
//    with `[]`, a real error still exits 1 with its status, and a 204 probe
//    still answers nothing. These rows are the reason the walk cannot be
//    "fail everything that looks truncated".
// =====================================================================

const KEEP = [
  ["empty list on the raw path", ["GET", "/repos/my/repo/pulls"], () => json([]), 0],
  ["object (not a list) on the raw path", ["GET", "/repos/my/repo"], () => json({ id: 1 }), 0],
  ["204 merge probe", ["GET", "/repos/my/repo/pulls/7/merge"], () => [204, {}, ""], 0],
  ["404 still a refusal", ["GET", "/repos/my/repo/pulls"], () => [404, JSON_CT, '{"message":"The target couldn\'t be found."}'], 1],
  ["403 still a refusal", ["GET", "/repos/my/repo/pulls"], () => [403, JSON_CT, '{"message":"permission denied"}'], 1],
  ["500 still a refusal", ["GET", "/repos/my/repo/pulls"], () => [500, JSON_CT, '{"message":"runtime error"}'], 1],
];

for (const [label, tokens, respond, want] of KEEP) {
  test(`unchanged by the walk: ${label}`, async () => {
    const r = await fj(tokens, respond);
    assert.equal(r.code === 0, want === 0, `exit ${r.code}, expected ${want}; stderr: ${JSON.stringify(r.err)}`);
    if (want === 0) assert.equal(r.requests.length, 1, `an exit-0 read made ${r.requests.length} request(s): ${r.requests.map((x) => x.url).join(" ")}`);
    else assert.match(r.err, /HTTP|\b\d{3}\b/, `the refusal lost its status: ${JSON.stringify(r.err)}`);
  });
}

test("a write is untouched by the walk (no Link-following on POST)", async () => {
  const r = await fj(
    ["POST", "/repos/my/repo/issues/3/comments", '{"body":"hi"}'],
    () => [201, JSON_CT, JSON.stringify({ id: 9, body: "hi" })],
  );
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.equal(r.requests.length, 1, `a write became ${r.requests.length} requests`);
  assert.equal(r.requests[0].method, "POST");
  assert.doesNotMatch(r.out + r.err, /pages=|rows=/, `a write logged a list walk: ${JSON.stringify(r.err)}`);
});

test("non-list documents are not paginated (a scalar/array body arrives untouched)", async () => {
  const r = await fj(["GET", "/repos/my/repo/commits/abc/status"], () => json({ state: "success", statuses: [], total_count: 0 }));
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.match(r.out, /"state": ?"success"/, `status document mangled: ${JSON.stringify(r.out)}`);
  assert.equal(r.requests.length, 1, "a document was walked like a list");
});

test("a non-JSON 2xx body on a list path is not paginated or swallowed", async () => {
  const r = await fj(["GET", "/repos/my/repo/pulls?state=open"], () => [200, { "content-type": "text/csv" }, "a,b\n1,2\n"]);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${JSON.stringify(r.err)}`);
  assert.match(r.out, /a,b/, `text body no longer reaches the terminal verbatim: ${JSON.stringify(r.out)}`);
  assert.equal(r.requests.length, 1, `a non-JSON body was walked like a list (${r.requests.length} requests)`)
});

// =====================================================================
// 7. The documented commands cannot silently be one page either, because they
//    read the same endpoint. `pr create`'s duplicate probe and `pr check`'s
//    branch lookup both answer "no PR" from a list, so they walk too.
// =====================================================================

test("pr check <branch> reads every page before it says the branch has no PR", async () => {
  // The clone's HEAD branch is `master` (what `git init` makes in this harness) and
  // the instance has open PRs whose page 1 does NOT carry `master` and whose last
  // page does. The page size is stated as 100 and page 1 carries 50 rows, so page 1
  // is NOT short — which is what makes this row the discriminator for the short-page
  // rule on a path where the wrong answer is a false "no PR for your branch".
  const PAGE = 50;
  const SIZE = 100;
  const branch = "master";
  const asked = [];
  const respond = (req) => {
    const u = new URL(`http://x${req.url}`);
    if (!u.pathname.endsWith("/repos/my/repo/pulls")) return json([]);
    asked.push(req.url);
    const page = Number(u.searchParams.get("page") || "1");
    if (page === 1) {
      const items = Array.from({ length: PAGE }, (_, i) => pr(100 + i));
      // The header states the page size: it is where the instance writes it, and the
      // only number the short-page rule can honestly be measured against.
      return json(items, { link: `<${u.pathname}?state=open&per_page=${SIZE}&page=2>; rel="next"` });
    }
    return json([{ ...pr(777), head: { ref: branch, label: `someone/${branch}` } }]);
  };
  const r = await fj(["pr", "check"], respond);
  // Count DISTINCT page URLs, not requests: `pr check` makes the same branch lookup
  // twice (the number, then the PR it found), and 4 requests over 2 distinct pages is
  // two complete walks, which is correct. What would be wrong is a verdict reached
  // with page 2 never fetched — and page 2 is only reachable by following rel=next.
  const walked = new Set(r.fjPaths.filter((x) => x.includes("/repos/my/repo/pulls")));
  assert.ok(
    [...walked].some((x) => /page=2/.test(x)),
    `"pr check" never asked for page 2, where the branch's PR is: ${[...walked].join(" ")}`,
  );
  assert.ok(
    [...walked].every((x) => !BAD_URL.test(x)),
    `a page was fetched by a malformed URL: ${[...walked].join(" ")}`,
  );
  assert.match(r.out, /#777/, `the branch's PR is on page 2 and 'pr check' did not report it: exit ${r.code}; out ${JSON.stringify(r.out)}; err ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(r.err, /no open PR for branch/, `the walk found it and the verdict still said the branch has no PR: ${JSON.stringify(r.err)}`);

  // POSITIVE CONTROL: same command, an instance with no PR for the branch at all.
  // Without it, "#777 reported above" could be an accident of a stub that answers
  // every path the same way (R3).
  const none = await fj(["pr", "check"], (req) => {
    const u = new URL(`http://x${req.url}`);
    if (!u.pathname.endsWith("/repos/my/repo/pulls")) return json([]);
    return json([pr(5), pr(6)]);
  });
  assert.equal(none.code, 1, `an instance with no PR for the branch left exit ${none.code}; out ${JSON.stringify(none.out)}`);
  assert.match(none.err, /no open PR for branch/, `no PR for the branch, and that is not what it said: ${JSON.stringify(none.err)}`);
});

test("pr create's duplicate probe walks before it files, and files when there is no dupe", async () => {
  // TWO INPUTS, TWO ANSWERS, one suite. The same probe is run against a 2-page
  // instance whose page 2 holds the branch's open PR, and against a 1-page
  // instance that genuinely has none. Asserting only "no POST" would be satisfied
  // by a read that broke, timed out or 404'd — which is the truncation this file
  // exists to kill, so each direction has its own positive obligation:
  //   dupe on page 2  -> refuse, AND have read 2 pages doing it;
  //   no dupe anywhere -> FILE the PR, which is the only thing proving the probe
  //                        ran at all rather than quietly failing.
  const branch = "b777";
  const page1 = Array.from({ length: 4 }, (_, i) => pr(10 + i));
  const dupe = [{ ...pr(777), head: { ref: branch, label: `x/${branch}` } }];
  const listStub = (pages) => (req) => {
    const u = new URL(`http://x${req.url}`);
    if (req.method === "POST") return [201, JSON_CT, JSON.stringify({ number: 999, title: "t", html_url: "u" })];
    if (!u.pathname.endsWith("/repos/my/repo/pulls")) return json([]);
    const page = Number(u.searchParams.get("page") || "1");
    if (page > pages) return json([]);
    const items = page === 1 ? page1 : page === 2 && pages >= 2 ? dupe : [];
    const headers = { "content-type": "application/json" };
    if (page < pages) headers.link = `<${relHref(req.url)(`${u.pathname}?state=open&page=${page + 1}`)}>; rel="next"`;
    return [200, headers, JSON.stringify(items)];
  };

  // (1) duplicate on page 2.
  const dup = await fj(["pr", "create", "--head", branch, "--base", "main", "--title", "t"], listStub(2));
  const dupLists = dup.requests.filter((x) => x.path.endsWith("/repos/my/repo/pulls")).length;
  const dupPosts = dup.requests.filter((x) => x.method === "POST").length;
  assert.equal(dupPosts, 0, `pr create filed a duplicate for '${branch}' that was open on page 2`);
  assert.match(dup.err, /already open/, `the duplicate was not named either; exit ${dup.code}; stderr: ${JSON.stringify(dup.err)}`);
  assert.equal(dupLists, 2, `the probe concluded 'no PR for ${branch}' from ${dupLists} page(s) while a next page was offered`);

  // (2) no duplicate anywhere: the probe must actually file, or (1) proves nothing.
  const fresh = await fj(["pr", "create", "--head", branch, "--base", "main", "--title", "t"], listStub(1));
  const freshPosts = fresh.requests.filter((x) => x.method === "POST").length;
  assert.equal(freshPosts, 1, `with no PR for the branch anywhere, pr create filed nothing (exit ${fresh.code}; stderr: ${JSON.stringify(fresh.err)}) — a probe that never posts cannot prove the row above`);
  assert.match(fresh.out, /#999/, `the POST happened but the answer is not on stdout: ${JSON.stringify(fresh.out)}`);
});
