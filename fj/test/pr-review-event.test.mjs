// `f fj pr review <n> <event>` rejects a valid event spelling, and a rejected
// review is reported without the HTTP status the instance returned.
//
// The validator compared bare tokens (`rest.includes("approve")`), so the enum
// spellings this uck prints in its own error line — `APPROVED`,
// `REQUEST_CHANGES`, `COMMENT` — and the CLI spellings users type
// (`APPROVE`, `REQUEST-CHANGES`) all die with
// `pr review needs approve | request-changes | comment` before a request is
// made. Meanwhile `pr merge` takes `-m merge|squash|rebase` caselessly, so
// fj's two subcommands that name a server enum disagree about case.
//
// The message half is the SDK, not the server: with throwOnError:false the
// client returns the AxiosError itself, and `res.error` is only
// `e.response.data` — the status sits on `res.status`/`res.response.status`
// and nothing read it. So a 403 (permission), a 409 (review already exists)
// and a 422 (rejected enum) print the same line, and the hint that follows
// blames the event when the event was never the problem.
//
// Offline: a local HTTP server stands in for the instance, a real (empty) git
// clone stands in for cwd, FORGEJO_TOKEN is set so no credential store is read.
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fj-review-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
  git(["init", "-q"]);
  git(["remote", "add", "origin", originUrl]);
  dirs.push(dir);
  return dir;
}

/**
 * Run `f fj pr review <tokens>` against an instance that answers `respond`.
 * Resolves { code, out, err, requests } where requests[0].body is the JSON the
 * instance actually received — the event enum is only observable there.
 */
async function review(tokensOrFn, respond = () => [200, { id: 1, state: "APPROVED" }]) {
  const prevCwd = process.cwd();
  const requests = [];
  const serve = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const [status, payload] = respond({ url: req.url, method: req.method, body: raw });
      requests.push({ url: req.url, method: req.method, body: raw, status });
      const json = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(json);
    });
  });
  const port = await new Promise((r) => serve.listen(0, HOST, () => r(serve.address().port)));
  const cwd = cloneOf(`http://${HOST}:${port}/my/repo`);
  const tokens = typeof tokensOrFn === "function" ? tokensOrFn(`http://${HOST}:${port}`) : tokensOrFn;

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
    await register(null).run([], { _: ["pr", "review", ...tokens] }, { registry: {} });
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

const eventSent = (r) => {
  try { return JSON.parse(r.requests[0]?.body || "{}").event; } catch { return undefined; }
};

// =====================================================================
// Defect 1 — the event validator is case-sensitive, so the spellings this
// command's own error line advertises are refused.
// =====================================================================

for (const [spelling, want] of [
  ["approve", "APPROVED"],
  ["APPROVE", "APPROVED"],
  ["APPROVED", "APPROVED"],
  ["approved", "APPROVED"],
  ["request-changes", "REQUEST_CHANGES"],
  ["REQUEST-CHANGES", "REQUEST_CHANGES"],
  ["request_changes", "REQUEST_CHANGES"],
  ["REQUEST_CHANGES", "REQUEST_CHANGES"],
  ["comment", "COMMENT"],
  ["COMMENT", "COMMENT"],
]) {
  test(`event spelling "${spelling}" sends ${want}`, async () => {
    const r = await review(["7", spelling], () => [200, { id: 1, state: want }]);
    assert.equal(
      eventSent(r),
      want,
      `the event never reached the instance. exit ${r.code} stdout: ${r.out} stderr: ${r.err}`,
    );
    assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
    assert.match(r.out, new RegExp(`review #7: ${want}`), `stdout: ${r.out} stderr: ${r.err}`);
  });
}

test("a -b body rides along with the uppercase spelling", async () => {
  const r = await review(["7", "REQUEST_CHANGES", "-b", "pin the enum first"], () => [200, { id: 1, state: "REQUEST_CHANGES" }]);
  assert.deepEqual(JSON.parse(r.requests[0]?.body || "{}"), { event: "REQUEST_CHANGES", body: "pin the enum first" }, `stderr: ${r.err}`);
});

test("an event that is not one of the three still errors, and names the accepted set", async () => {
  const r = await review(["7", "approve-everything"]);
  assert.notEqual(r.code, 0, `stdout: ${r.out}`);
  assert.equal(r.requests.length, 0, `a request went out for an event nobody accepts: ${JSON.stringify(r.requests)}`);
  assert.match(r.err, /APPROVED\|REQUEST_CHANGES\|COMMENT/, `stderr: ${r.err}`);
});

// =====================================================================
// Defect 2 — a non-2xx answer loses its status, so three different refusals
// print one indistinguishable line.
// =====================================================================

for (const [status, message] of [
  [403, "only authorized users can approve this repository"],
  [404, "not found"],
  [409, "there is already a pending review on this pull request"],
  [422, "must be one of APPROVED|REQUEST_CHANGES|COMMENT"],
]) {
  test(`instance ${status} appears in the error line`, async () => {
    const r = await review(["7", "approve"], () => [status, { message }]);
    assert.notEqual(r.code, 0, `a failed review exited 0; stdout: ${r.out}`);
    assert.match(
      r.err,
      new RegExp(`\\b${status}\\b`),
      `the HTTP status ${status} was thrown away; stderr: ${r.err}`,
    );
    assert.match(r.err, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `the server's own reason was dropped; stderr: ${r.err}`);
  });
}

test("a 403 is not reported as a bad event", async () => {
  // The hint that shipped with this message blames the event enum whatever the
  // server said, which sends the reader to fix a spelling that was fine: 403
  // means the token cannot approve, 409 means a review already exists.
  const r = await review(["7", "approve"], () => [403, { message: "only authorized users can approve" }]);
  assert.doesNotMatch(
    r.err,
    /event must be one of/,
    `a permission refusal told the caller to retype the event; stderr: ${r.err}`,
  );
  assert.match(r.err, /403/, `stderr: ${r.err}`);
});

// =====================================================================
// The argv shapes around the event.
//
// main matched the event string anywhere in argv, so `--approve` worked while
// every other casing died. The accepted choice set is unchanged; a leading dash
// strips, and a token is the event only if it is not some flag's operand —
// `-b <text>` and `- <stdin>` are values the caller typed, not a second command.
// =====================================================================

/** @returns the event enum the instance was told to store, or null. */
const posted = (r) => {
  try { return JSON.parse(r.requests[0]?.body || "{}").event ?? null; } catch { return null; }
};

for (const [args, want] of [
  [["7", "--approve"], "APPROVED"],
  [["7", "--request-changes"], "REQUEST_CHANGES"],
  [["7", "--comment"], "COMMENT"],
  [["--approve", "7"], "APPROVED"],
  [["7", "approve", "-b", "lgtm"], "APPROVED"],
  // A second bare token after a valid event is a stray word, not a second event.
  [["7", "approve", "extra"], "APPROVED"],
]) {
  test(`f fj pr review ${args.join(" ")} posts ${want}`, async () => {
    const r = await review(args, () => [200, { id: 1, state: want }]);
    assert.equal(posted(r), want, `exit ${r.code} stdout: ${r.out} stderr: ${r.err}`);
    assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  });
}

// The event must survive a global flag typed BEFORE the subcommand, which is
// where a global goes: register() re-appends `--url <base>` after the
// subcommand's own argv, so an event that stops matching after that rejoin is a
// regression this reproduces the exact shape of.
test("the event survives a global flag typed before the subcommand", async () => {
  const r = await review((base) => ["--url", base, "7", "REQUEST-CHANGES"], () => [200, { id: 1, state: "REQUEST_CHANGES" }]);
  assert.ok(
    r.requests.some((q) => q.url.includes("/pulls/7/reviews")),
    `no review was posted at all. stdout: ${r.out} stderr: ${r.err}`,
  );
  assert.equal(posted(r), "REQUEST_CHANGES", `stdout: ${r.out} stderr: ${r.err}`);
});

test("an unknown long flag is never mistaken for the event", async () => {
  const r = await review(["7", "--not-a-flag"]);
  assert.equal(r.requests.length, 0, `a request went out with no event asked for: ${JSON.stringify(r.requests)}`);
  assert.match(r.err, /pr review needs one of/, `stderr: ${r.err}`);
});

// main matched the event string anywhere in argv, so it filed the CALLER'S OWN
// COMMENT as the vote: `pr review 7 approve -b comment` posted event=COMMENT,
// and `-b request-changes` posted a reject on a PR the caller was approving. The
// body is claimed before the scan, so a body can never be the ballot.
for (const bodyWord of ["comment", "request-changes", "APPROVED"]) {
  test(`a -b body that reads as "${bodyWord}" still votes APPROVED`, async () => {
    const r = await review(["7", "approve", "-b", bodyWord], () => [200, { id: 1, state: "APPROVED" }]);
    assert.equal(
      posted(r),
      "APPROVED",
      `the instance was told event=${posted(r)}: the review body was read as the vote. stdout: ${r.out} stderr: ${r.err}`,
    );
    assert.deepEqual(
      JSON.parse(r.requests[0]?.body || "{}"),
      { event: "APPROVED", body: bodyWord },
      `the body the caller typed did not ship; stderr: ${r.err}`,
    );
    assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  });
}

test("a non-numeric PR slot is refused, not reviewed against some other PR", async () => {
  const r = await review(["-", "approve"], () => [200, { id: 1, state: "APPROVED" }]);
  assert.equal(r.requests.length, 0, `a review was posted for an unresolvable PR: ${JSON.stringify(r.requests)}`);
  assert.match(r.err, /needs a PR number/, `stderr: ${r.err}`);
});

// =====================================================================
// Guard on the shape of the event lookup.
//
// The three cases below are unreachable through `register()` on this instance,
// because its global flag loop removes `--repo <owner>/<repo>` and `--url <base>`
// from the argv cmdPr receives — measured, and it is why no behavioural test can
// fail them. They are reachable on a host whose flags are not in FLAGS: on
// GitHub-origin clones `--repo` is no longer consumed, so `-b comment` again
// picks the vote. The rule “an operand is never the event” is therefore pinned
// against the lookup itself rather than left to chance.
// =====================================================================

test("the event is looked up among positionals, never among flag operands", () => {
  const src = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");
  const start = src.indexOf('if (sub === "review")');
  assert.ok(start > -1, "pr review block not found — renamed?");
  const block = src.slice(start, src.indexOf("\n  }", start));

  // The -b PAIR is taken out of the tokens the event is searched in.
  //
  // THE PATTERN, NOT THE LINE. This guard used to demand the exact expression
  // `i !== bi && i !== bi + 1` — the index arithmetic of the first fix — which
  // makes it a test of wording: replacing that arithmetic with a call to a helper
  // that drops the pair just as correctly (dropPrFlag, which owns the same rule
  // for every pr flag after item 284) failed this row while the behaviour it
  // protects stayed intact. A source guard that reddens a correct refactor, in a
  // file whose own comment admits the behaviour is unreachable through
  // register(), is the worst pair this file could ship — so the guard now asks the
  // question that matters: does the block drop the flag AND its operand before
  // scanning for the event?
  assert.match(
    block,
    /dropPrFlag\(rest, "-b"\)|i !== bi && i !== bi \+ 1/,
    "the review body is no longer excluded from the event scan: `-b comment` can vote COMMENT again",
  );
  // Operands of paired flags are excluded too (reachable once the host has flags
  // register() does not know, e.g. --repo against a GitHub origin).
  assert.match(
    block,
    /parseFlags\(.*\.values/, 
    "flag operands are no longer excluded from the event scan",
  );
  // The exclusion rule lives with the lookup, so it cannot be skipped by a caller.
  const helper = src.slice(src.indexOf("function reviewEventToken("));
  const helperBody = helper.slice(0, helper.indexOf("\n}") + 2);
  assert.match(helperBody, /token === body/, "the body is not compared against the candidate token");
  assert.match(helperBody, /token === "-"/, "stdin `-` can be read as the COMMENT event");
  assert.match(
    helperBody,
    /startsWith\("-"\) && !token\.startsWith\("--"\)/,
    "the dash rule widened: a short flag's operand can name the event again",
  );
});
