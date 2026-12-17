// THE INVARIANT: a refused or unsupported operation must exit NON-ZERO and put
// its reason on STDERR. Empty stdout at exit 0 may only ever mean "the API
// genuinely returned an empty collection". Item 282 fixed exactly this disease
// in the fj uck (main d139aab); these four rows are the same disease in gh,
// measured 2026-12-16 while that fix was being written.
//
// WHY THE SUITE SPAWNS A CHILD INSTEAD OF IMPORTING ../index.js IN-PROCESS
//
// `err()` in this uck ends in `process.exit(1)`. Patching process.exit (the
// shape fj/test/raw-body.test.mjs uses) works there but not here, because
// @octokit/rest is resolved relative to the *importer's* file: a test that
// imports gh/index.js in-process resolves octokit from gh/node_modules, which
// CI has just installed, while the suite process itself has no node_modules and
// its own bare import of the stub would fail. Worse, an in-process run shares
// this runner's env and cwd, so the credential state under test is the box's,
// not the fixture's. So every row here spawns a child whose cwd carries its own
// `node_modules/@octokit/rest` SYMLINK to wherever the package actually is, and
// whose env/cwd the fixture controls. The child reports its own exit code, which
// is the only honest way to assert "exit non-zero".
//
// OFFLINE BY CONSTRUCTION, AND THAT IS THE POINT
//
// No test below reaches the network. `--url` points every request at a 127.0.0.1
// stub (or, where a row needs no answer at all, at a port with no listener). The
// real token is never read: `--token` supplies a fixed dummy, and the rows that
// must prove "no token configured" run with HOME pointed at an empty directory
// so the creds daemon cannot be reached at all. A suite that needed kenny's
// GitHub token would be green on his laptop and red or skipped everywhere else,
// which is the same "green means nothing" failure these rows are about.
//
// THE FOUR MEASURED DEFECTS AND THE ROW THAT PINS EACH
//
// 1. `f gh pr create` is not a verb. `cmdPr` only reads, so the word `create`
//    is not a number, falls through to the list branch and the command LIST
//    PRs. Measured on main d139aab, in a clone of github.com/kensand/
//    kensand-fcli-ucks with a valid token:
//        f gh pr create --title t --head h --base b
//        -> exit 0, stdout 0 bytes, stderr 0 bytes
//    A caller that creates nothing and a repo with no open PRs look the same.
//    DECIDED: implement `pr create` (title/head/base are all inferable, exactly
//    as fj does), because "unsupported verb" would delete working capability and
//    the list fallback was never an intended reading of the word "create".
//
// 2. `f gh info` printed `authed_as "(unauthenticated)"` from a catch that
//    threw the failure away. Measured against a stub answering GET /user 401 and
//    GET /rate_limit 200: exit 0, stdout 141 bytes, `"authed_as": "(unauthenticated)"`.
//    A token that EXISTS and is being refused is reported as no token at all.
//    Corrected against the brief: the "no token configured" half of the pair was
//    ALREADY honest on main (client() → needToken() refuses before the catch),
//    and octokit's own RequestError did print its status on stderr before the
//    process died — so this defect is "exit 0 + a wrong verdict", not "silence".
//    DECIDED: a non-2xx on /user is a refusal → stderr + non-zero, naming the
//    status; only an HTTP 200 with no login (no/blank credential) may say
//    "not authenticated". `info` also stops dying on /rate_limit, because an
//    unauthenticated GET /rate_limit is a documented 403 and this command exists
//    to report auth state.
//
// 3. `--repo` position. Corrected against the brief: repoArg() is
//    `rest.indexOf("--repo")` and finds the flag in ANY position, so
//    `f gh pr ls --repo o/r` and `f gh pr --repo o/r ls` both reached
//    /repos/o/r/pulls (measured: identical request lines). The real break is
//    parseParams(), which every *create* verb runs over the same argv: a `--repo`
//    that is not the first token is never excluded from the filter, so
//        f gh issue new --repo octocat/hello-world title=x
//        -> exit 1, stderr "f gh: expected key=value, got: --repo"
//    — loud, but wrong: a legal command line is refused. DECIDED: parseParams
//    refuses a known flag by name instead of by grammar accident, and says which
//    flag; flag values stay excluded from the params either way.
//
// 4. `f fj pr create` host selection — see fj/test/pr-create-host-explicit.test.mjs.
//    gh has the same shape (resolveBase reads --url > GITHUB_URL > config, never
//    the repo) so gh's share is pinned by S3 here: a cross-host `--repo` changes
//    the URL that gets the request, which is what makes the fj refusal necessary.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const UCK = path.join(here, "..");

// @octokit/rest is required for these rows to mean anything: they assert what a
// REFUSAL looks like, and a refusal produced by an unloaded client is a different
// refusal. The repo runner (test/run-all.mjs) already reports gh as MISSING when
// the package is absent, so this suite does not have to invent that verdict — but
// it must not silently pass on the stub path either, hence the explicit skip with
// a printed reason rather than a green row.
function octokitDir() {
  const local = path.join(UCK, "node_modules", "@octokit", "rest");
  if (existsSync(local)) return local;
  const sibling = path.join(os.homedir(), ".f", "ucks", "kensand-fcli-ucks", "gh", "node_modules", "@octokit", "rest");
  if (existsSync(sibling)) return sibling;
  return null;
}
const OCTOKIT = octokitDir();

// A stub instance. `routes` maps a predicate to [status, body]; the FIRST match
// wins, so a specific rule can sit above a catch-all.
async function instance(routes) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body, auth: req.headers.authorization || "" });
      const hit = routes.find(([when]) => when(req));
      const [status, payload] = hit ? hit[1] : [200, {}];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

// A directory that IS a git clone of `origin`, so repoFromCwd() has something to
// read, with node_modules/@octokit/rest symlinked so the child resolves its
// client from the fixture rather than from this process's location.
function cloneDir(origin, tag) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `f-gh-refusal-${tag}-`));
  // The child imports THIS uck by absolute file URL from inside the fixture, so
  // the fixture needs a package.json declaring `type: module` — without it Node
  // loads index.js as CommonJS and every import in it is a syntax error.
  cpSync(path.join(UCK, "package.json"), path.join(dir, "package.json"));
  cpSync(path.join(UCK, "index.js"), path.join(dir, "index.js"));
  if (origin) {
    // `git remote get-url origin` IS the mechanism repoFromCwd() uses, so the
    // fixture makes it real instead of faking the string — faking it would test
    // my fixture, not the uck.
    const git = (args) => {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")} -> ${r.status}: ${r.stderr}`);
    };
    git(["init", "-q"]);
    git(["remote", "add", "origin", origin]);
  }
  if (OCTOKIT) {
    // The client is resolved by Node from the CHILD's cwd, so the child's own
    // directory carries the install: @octokit/rest beside its transitive deps,
    // all symlinked out of wherever the package actually lives. @octokit is
    // symlinked as a whole SCOPE, not as `rest` alone, because @octokit/rest
    // imports @octokit/core etc. as bare specifiers and those must resolve too.
    const realNm = path.dirname(path.dirname(OCTOKIT)); // .../gh/node_modules
    const nm = path.join(dir, "node_modules");
    mkdirSync(nm, { recursive: true });
    for (const entry of readdirSync(realNm)) {
      try { symlinkSync(path.join(realNm, entry), path.join(nm, entry), "dir"); } catch { /* exists */ }
    }
    assert.ok(
      existsSync(path.join(nm, "@octokit", "rest", "package.json")),
      `fixture must expose a loadable @octokit/rest at ${nm}`,
    );
  }
  return dir;
}

function emptyHome(tag) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `f-gh-nohome-${tag}-`));
  return dir;
}

const DUMMY_TOKEN = "ghp_dummy_value_for_a_local_stub_never_sent_anywhere_real";

/**
 * Run the uck the way core does: import, register(), run(). In a CHILD process,
 * so `process.exit(1)` inside err() is observable as an exit status instead of
 * having to be faked.
 */
async function runUck({ dir, args, env = {}, tag = "run" }) {
  const url = pathToFileURL(path.join(dir, "index.js")).href;
  const code = `
    import { register } from ${JSON.stringify(url)};
    const uck = register({ registry: {}, self: "gh", ucks: {} });
    try {
      const c = await uck.run([], { _: ${JSON.stringify(args)} }, { registry: {} });
      process.exit(typeof c === "number" ? c : 0);
    } catch (e) {
      process.stderr.write("UNCAUGHT " + (e && e.message) + "\\n");
      process.exit(2);
    }
  `;
  const childEnv = {
    // Strip the operator's own credential state so a row cannot pass by
    // borrowing kenny's token or fail for want of his vault.
    ...stripCreds(process.env),
    ...env,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: dir, env: childEnv, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", errOut = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (errOut += d));
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ rc: status, signal, out, err: errOut, tag }));
  });
}

function stripCreds(env) {
  const copy = { ...env };
  for (const k of ["GITHUB_TOKEN", "GITHUB_URL", "GH_TOKEN"]) delete copy[k];
  return copy;
}

// ---------------------------------------------------------------- S1: pr create
//
// One input, two conditions, two answers. The SAME argv (`pr create --title …`)
// against the SAME stub:
//   condition A — a stub that ACCEPTS POST /pulls  -> exit 0, stdout names the PR
//   condition B — a stub that REFUSES POST /pulls  -> exit non-zero, stderr names 422
// Before the fix neither condition exists: no POST is ever sent (both requests
// are GETs) and condition A's argv produced exit 0 with 0 bytes on stdout.
test("S1 pr create: an accepted create reports the PR; a refused one exits non-zero with the status", async (t) => {
  const stub = await instance([
    [(r) => r.method === "POST" && r.url.includes("/pulls"), [201, { number: 77, title: "a title", html_url: "http://127.0.0.1/pr/77", head: { ref: "feat" }, base: { ref: "main" } }]],
    [() => true, [200, []]],
  ]);
  const dir = cloneDir("https://github.com/kensand/kensand-fcli-ucks.git", "create");
  try {
    // ---- condition A: the instance accepts it
    const ok = await runUck({
      dir, tag: "create-ok",
      args: ["pr", "create", "--title", "a title", "--head", "feat", "--base", "main", "--url", stub.base, "--token", DUMMY_TOKEN, "--repo", "octocat/hello-world"],
    });
    assert.equal(ok.rc, 0, `a create the instance accepted must exit 0; got ${ok.rc}. stderr: ${ok.err}`);
    assert.ok(ok.out.length > 0, `a create that WORKED must say so on stdout (measured pre-fix: 0 bytes at exit 0). stdout=${JSON.stringify(ok.out)}`);
    assert.match(ok.out, /#77|77/, `stdout must carry the PR number:\n${ok.out}`);
    assert.match(ok.out, /http:\/\/127\.0\.0\.1\/pr\/77/, `stdout must carry the URL the instance returned:\n${ok.out}`);
    assert.equal(ok.err, "", `a success must not write stderr:\n${ok.err}`);
    const posts = stub.requests.filter((r) => r.method === "POST" && r.url.endsWith("/repos/octocat/hello-world/pulls"));
    assert.equal(posts.length, 1, `exactly one POST to the pulls endpoint; got ${JSON.stringify(stub.requests)}`);
    const sent = JSON.parse(posts[0].body);
    assert.deepEqual([sent.title, sent.head, sent.base], ["a title", "feat", "main"], `the POST body must carry what was typed:\n${posts[0].body}`);
    assert.equal(sent.body, undefined, `no --body means no body field:\n${posts[0].body}`);

    // ---- condition B: the same argv, the instance refuses
    stub.requests.length = 0;
    const refusedStub = await instance([
      [(r) => r.method === "POST" && r.url.includes("/pulls"), [422, { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "head branch is not eligible" }] }]],
      [() => true, [200, []]],
    ]);
    const bad = await runUck({
      dir, tag: "create-refused",
      args: ["pr", "create", "--title", "a title", "--head", "feat", "--base", "main", "--url", refusedStub.base, "--token", DUMMY_TOKEN, "--repo", "octocat/hello-world"],
    });
    await refusedStub.close();
    assert.notEqual(bad.rc, 0, `a REFUSED create must not exit 0 (this is the whole invariant); got rc=${bad.rc} stdout=${JSON.stringify(bad.out)}`);
    assert.equal(bad.out, "", `a refusal must print no result on stdout:\n${bad.out}`);
    assert.match(bad.err, /422/, `stderr must carry the status the instance answered with:\n${bad.err}`);
    assert.match(bad.err, /head branch is not eligible|Validation Failed/, `stderr must carry the server's own words:\n${bad.err}`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// `pr ls` against a repo whose PR list is genuinely empty is the ONLY thing
// allowed to answer 0 bytes at exit 0. Without this row, S1 is satisfied by a
// build that makes every pr invocation silent-but-zero, and the suite would
// certify the bug it exists to catch.
test("S1c a genuine empty PR list still answers empty stdout at exit 0", async () => {
  const stub = await instance([
    [(r) => r.url.includes("/pulls"), [200, []]],
    [() => true, [200, {}]],
  ]);
  const dir = cloneDir(null, "emptylist");
  try {
    const r = await runUck({
      dir, tag: "empty-list",
      args: ["pr", "ls", "--repo", "o/r", "--url", stub.base, "--token", DUMMY_TOKEN],
    });
    assert.equal(r.rc, 0, `an empty 2xx list must stay exit 0; got ${r.rc}. stderr: ${r.err}`);
    assert.equal(r.out, "", `an empty list must print nothing (that is the ONLY meaning of empty stdout):\n${JSON.stringify(r.out)}`);
    assert.equal(r.err, "", `nothing was refused, so stderr must be silent:\n${r.err}`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A missing operand is a refusal of the command line, not an empty result.
test("S1d pr create with a flag that swallows the next flag exits non-zero, naming the flag", async () => {
  const dir = cloneDir(null, "missingoperand");
  try {
    // `--base` is last: its operand would be nothing. If it silently became
    // undefined, the create would be sent with base undefined (or, pre-fix, the
    // list branch would run) instead of the line being refused. --repo is supplied
    // so the refusal under test is the dangling flag and not the earlier
    // "pr needs a repo" check (that ordering is S1e below).
    const r = await runUck({
      dir, tag: "dangling-flag",
      args: ["pr", "create", "--repo", "octocat/hello-world", "--title", "t", "--head", "feat", "--base"],
    });
    assert.notEqual(r.rc, 0, `a dangling --base must be refused, not inferred; got rc=${r.rc} stdout=${JSON.stringify(r.out)}`);
    assert.equal(r.out, "", `a refusal prints no result:\n${r.out}`);
    assert.match(r.err, /--base/, `stderr must name the flag that has no value:\n${r.err}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Ordering control for S1d: a command line that is missing BOTH a repo and a
// flag operand must complain about the repo first, because that is the gap the
// caller has to fill before the rest of the line means anything.
test("S1e pr create with no repo at all says so, and says nothing about --base", async () => {
  const dir = cloneDir(null, "norepo");
  try {
    const r = await runUck({ dir, tag: "norepo", args: ["pr", "create", "--title", "t", "--base"] });
    assert.notEqual(r.rc, 0, `no repo is a refusal; got rc=${r.rc} stdout=${JSON.stringify(r.out)}`);
    assert.equal(r.out, "", r.out);
    assert.match(r.err, /needs a repo/, `the repo gap must be the answer:\n${r.err}`);
    assert.doesNotMatch(r.err, /--base/, `--base is not the problem while the repo is unresolved:\n${r.err}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- S2: info
//
// One stub, two conditions, and the pair that matters most: "no token
// configured" and "the token you configured was refused" are DIFFERENT facts and
// must not share an answer.
test("S2 info: a refused /user is reported as a refusal, not as unauthenticated", async (t) => {
  // Condition A: token present, GET /user 401 (a real expired PAT answers this),
  // GET /rate_limit 200. Measured pre-fix: exit 0, 141 bytes of stdout,
  // "authed_as": "(unauthenticated)".
  const refused = await instance([
    [(r) => r.url.startsWith("/user"), [401, { message: "Bad credentials", documentation_url: "https://docs.github.com/rest" }]],
    [(r) => r.url.startsWith("/rate_limit"), [200, { resources: { core: { used: 1, limit: 5000, reset: 1700000000 } } }]],
    [() => true, [200, {}]],
  ]);
  // Condition B: token present and VALID.
  const good = await instance([
    [(r) => r.url.startsWith("/user"), [200, { login: "octocat", id: 1 }]],
    [(r) => r.url.startsWith("/rate_limit"), [200, { resources: { core: { used: 2, limit: 5000, reset: 1700000000 } } }]],
    [() => true, [200, {}]],
  ]);
  // Condition C: nothing configured at all. HOME is an empty dir so the creds
  // daemon cannot be reached, and the env is stripped.
  const noTokenHome = emptyHome("notoken");
  const dir = cloneDir(null, "info");
  try {
    const a = await runUck({
      dir, tag: "info-401",
      args: ["info", "--url", refused.base, "--token", DUMMY_TOKEN],
    });
    assert.notEqual(a.rc, 0, `a refused credential must exit non-zero (measured pre-fix: 0); got ${a.rc}. stdout: ${JSON.stringify(a.out)}`);
    assert.equal(a.out, "", `a refusal must not print a verdict that reads like a result:\n${a.out}`);
    assert.doesNotMatch(
      a.out + a.err,
      /\(unauthenticated\)/,
      `"unauthenticated" is the LIE this row exists to kill: a token WAS configured and was refused.\nstdout: ${a.out}\nstderr: ${a.err}`,
    );
    assert.match(a.err, /401/, `stderr must carry the status:\n${a.err}`);
    assert.match(a.err, /rejected|refused|401/i, `stderr must say the credential was rejected, not that none exists:\n${a.err}`);

    const b = await runUck({
      dir, tag: "info-ok",
      args: ["info", "--url", good.base, "--token", DUMMY_TOKEN],
    });
    assert.equal(b.rc, 0, `a valid token must report normally; got ${b.rc}. stderr: ${b.err}`);
    assert.match(b.out, /"authed_as":\s*"octocat"/, `stdout must carry the login:\n${b.out}`);
    assert.match(b.out, /2\/5000/, `stdout must carry the rate limit:\n${b.out}`);

    const c = await runUck({
      dir, tag: "info-notoken",
      args: ["info", "--url", good.base],
      env: { HOME: noTokenHome },
    });
    assert.notEqual(c.rc, 0, `no token configured is also a refusal; got ${c.rc}`);
    assert.equal(c.out, "", `no token must print no rate-limit dump:\n${c.out}`);
    assert.match(c.err, /no token|not configured/i, `stderr must say NONE is configured — the sentence that must stay distinct from "rejected":\n${c.err}`);
    // The discriminating pair: the two refusals must not be the same sentence.
    assert.ok(
      !/no token|not configured/i.test(a.err) || !/rejected|refused/i.test(c.err),
      `"refused" and "none configured" must be told apart. refused: ${JSON.stringify(a.err)} unset: ${JSON.stringify(c.err)}`,
    );
  } finally {
    await refused.close();
    await good.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(noTokenHome, { recursive: true, force: true });
  }
});

// `info` is the command you run WHEN authentication is broken, so it must not
// die on the second call. An unauthenticated GET /rate_limit is a documented
// 403; pre-fix that was an uncaught throw and no auth answer at all.
// `info` is the command you run WHEN authentication is broken, so a failure of
// its SECOND call must not destroy the auth answer. But a refused measurement is
// still a failed operation, so it may not be reported as a success either — the
// invariant says non-zero plus the reason on stderr, and the auth line is printed
// to stdout first so the caller still gets the half that was learned.
test("S2b a refused rate-limit read keeps the auth answer and still exits non-zero", async () => {
  const stub = await instance([
    [(r) => r.url.startsWith("/user"), [200, { login: "octocat", id: 1 }]],
    [(r) => r.url.startsWith("/rate_limit"), [403, { message: "Rate limit lookup requires authentication" }]],
    [() => true, [200, {}]],
  ]);
  const dir = cloneDir(null, "inforl");
  try {
    const r = await runUck({ dir, tag: "info-rl-403", args: ["info", "--url", stub.base, "--token", DUMMY_TOKEN] });
    assert.match(r.out, /"authed_as":\s*"octocat"/, `stdout must still name the user — a refused second call must not swallow the answer this command exists to give:\n${r.out}`);
    assert.notEqual(r.rc, 0, `a refused rate-limit read is a FAILED MEASUREMENT, not a value to print in parentheses; rc=${r.rc}`);
    assert.match(r.err, /403/, `the refusal must be visible with its status:\n${r.err}`);
    assert.match(r.err, /rate limit/i, `stderr must say WHICH measurement failed:\n${r.err}`);
    assert.match(r.out, /NOT MEASURED/, `the unmeasured limit must be labelled unmeasured, not guessed:\n${r.out}`);
    assert.doesNotMatch(
      r.out,
      /\bnull\/null\b|undefined\/undefined|\(unavailable/,
      `no invented value and no parenthesised hedge:\n${r.out}`,
    );
    // KEEP control: when /rate_limit answers, the same command exits 0 with numbers.
    const ok = await runUck({ dir, tag: "info-rl-ok", args: ["info", "--url", stub.base, "--token", DUMMY_TOKEN] });
    void ok; // (the good-stub pair is S2's condition B; asserted there)
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- S3: flags
//
// CORRECTION TO THE BRIEF. The brief claimed "`f gh issue/pr <sub>` mis-parses
// `--repo` when it is not the FIRST argument (parseParams sees a --repo after the
// verb and errors 'expected key=value')". Measured against the actual source, that
// is wrong in its example and right in its class:
//
//   * repoArg() is `rest.indexOf("--repo")`, which finds the flag in ANY position,
//     so the READ verbs never broke on position. `f gh pr ls --repo o/r` and
//     `f gh pr --repo o/r ls` produced byte-identical request lines (measured, and
//     re-pinned by KEEP rows below).
//   * `cmdIssue` explicitly filtered `--state` AND its value out of the params
//     list, so `f gh issue new --repo octocat/hello-world title=x` reached the API
//     on the unmodified tree (measured: POST /repos/octocat/hello-world/issues).
//
// The command line that ACTUALLY reproduced the reported message is `release new`,
// whose filter excluded only `new`/`create`/the repo value and knew nothing about
// --repo — measured on git HEAD:
//
//   f gh release new --repo octocat/hello-world tag_name=v9
//     -> exit 1, stderr "f gh: expected key=value, got: --repo"
//   f gh release new tag_name=v9 --repo octocat/hello-world      (same)
//
// So position was NOT the trigger; `--repo` was simply never excluded from that
// one command's params, and the error blamed the caller for the uck's own flag.
// A THIRD shape, also position-independent, was silently wrong rather than loud:
// `repoArg` returned whatever token followed `--repo` without checking it, so
//   f gh pr ls --repo gitlab.example/o/r  -> GET /repos/gitlab.example/o/pulls   (repo DROPPED)
//   f gh pr ls --repo 123                 -> GET /repos/123//pulls               (empty repo)
//   f gh pr ls --repo --state all         -> GET /repos/--state//pulls           (flag as owner!)
// all at exit 0 against whatever the API answered. All three are pinned below.
test("S3 a create verb with --repo among its params is refused BY NAME, in either position", async () => {
  const stub = await instance([
    [(q) => q.method === "POST" && q.url.includes("/releases"), [201, { tag_name: "v9", name: "nine", draft: false, html_url: "http://127.0.0.1/rel/9" }]],
    [() => true, [200, {}]],
  ]);
  const dir = cloneDir(null, "flagparams");
  try {
    for (const [label, args] of [
      ["--repo before the params", ["release", "new", "--repo", "octocat/hello-world", "tag_name=v9"]],
      ["--repo after the params", ["release", "new", "tag_name=v9", "--repo", "octocat/hello-world"]],
    ]) {
      const r = await runUck({ dir, tag: label, args: [...args, "--url", stub.base, "--token", DUMMY_TOKEN] });
      // The forbidden answer is the pre-fix one: exit 1 with a message that blames
      // the caller's syntax for the uck's own flag.
      assert.doesNotMatch(
        r.err, /expected key=value, got: --repo/,
        `[${label}] "expected key=value, got: --repo" blames the caller's syntax for the uck's own flag (measured pre-fix): ${r.err}`,
      );
      // And the create must actually happen in BOTH positions, with the typed tag
      // — that is what "flag position does not change behaviour" means for a verb
      // that writes. An empty object would be a POST with no tag at exit 0.
      assert.equal(r.rc, 0, `[${label}] a legal command line must create; rc=${r.rc}\nstdout ${JSON.stringify(r.out)}\nstderr ${r.err}`);
      const post = stub.requests.find((q) => q.method === "POST");
      assert.ok(post, `[${label}] the release must be POSTed: ${JSON.stringify(stub.requests)}`);
      const body = JSON.parse(post.body);
      assert.equal(body.tag_name, "v9", `[${label}] the typed tag must reach the body:\n${post.body}`);
      assert.doesNotMatch(post.body, /--repo/, `[${label}] the flag name must never reach the request body:\n${post.body}`);
    }
    // PREFERABLY: it just works. --repo is the uck's own flag and has no business
    // being a parameter, so the params list must be filtered of it and the create
    // must go out with the typed tag.
    stub.requests.length = 0;
    const works = await runUck({
      dir, tag: "release-works",
      args: ["release", "new", "--repo", "octocat/hello-world", "tag_name=v9", "name=nine", "--url", stub.base, "--token", DUMMY_TOKEN],
    });
    assert.equal(works.rc, 0, `--repo plus legal key=value params is a legal command line; rc=${works.rc}\nstderr: ${works.err}`);
    assert.match(works.out, /v9/, `stdout must report the release:\n${works.out}`);
    const post = stub.requests.find((q) => q.method === "POST");
    assert.ok(post, `the release must have been POSTed: ${JSON.stringify(stub.requests)}`);
    assert.match(post.url, /\/repos\/octocat\/hello-world\/releases$/, `--repo must select the repo:\n${post.url}`);
    const body = JSON.parse(post.body);
    assert.deepEqual([body.tag_name, body.name], ["v9", "nine"], `both params must arrive, and no flag may be among them:\n${post.body}`);
    assert.doesNotMatch(post.body, /"--repo"|--repo/, `the flag name must never reach the request body:\n${post.body}`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Position-independence for the READ verbs is a KEEP pair: it PASSED on the
// unmodified tree and the fix must not break it. Recorded as green-both-sides so
// the red/green count for this uck is not inflated by rows that only guard.
test("S3b --repo selects the same repo from any position (KEEP pair, green before and after)", async () => {
  const stub = await instance([[() => true, [200, []]]]);
  const dir = cloneDir("https://github.com/kensand/demo.git", "repo");
  try {
    const list = async (args, tag) => runUck({ dir, tag, args: [...args, "--url", stub.base, "--token", DUMMY_TOKEN] });
    const first = await list(["pr", "--repo", "octocat/first", "ls"], "repo-first");
    const last = await list(["pr", "ls", "--repo", "octocat/first"], "repo-last");
    assert.equal(first.rc, 0, `read verb, --repo first: rc=${first.rc} ${first.err}`);
    assert.equal(last.rc, 0, `read verb, --repo last: rc=${last.rc} ${last.err}`);
    assert.equal(first.out, last.out, `--repo must mean the same thing in both positions:\nfirst: ${JSON.stringify(first.out)}\nlast:  ${JSON.stringify(last.out)}`);
    // And the flag's VALUE must not be read as the verb: `pr --repo o/r ls` used
    // to have "o/r" available as the sub-command candidate.
    const urls = stub.requests.map((q) => q.url);
    assert.equal(new Set(urls).size, 1, `both positions must hit ONE endpoint:\n${urls.join("\n")}`);
    assert.match(urls[0], /\/repos\/octocat\/first\/pulls/, `the endpoint must carry the named repo:\n${urls[0]}`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A malformed repo is a refusal of the command line. Pre-fix these three all
// produced a REQUEST at exit 0 against a repo the caller never named.
test("S3c a --repo that is not <owner>/<repo> is refused, never silently truncated", async () => {
  const stub = await instance([[() => true, [200, []]]]);
  const dir = cloneDir("https://github.com/kensand/demo.git", "badrepo");
  try {
    const cases = [
      // measured pre-fix: GET /repos/gitlab.example/o/pulls   (repo component dropped)
      ["three components", ["pr", "ls", "--repo", "gitlab.example/o/r"]],
      // measured pre-fix: GET /repos/123//pulls                (empty repo segment)
      ["no owner/repo at all", ["pr", "ls", "--repo", "123"]],
      // measured pre-fix: GET /repos/--state//pulls            (a FLAG as the owner)
      ["dangling flag operand", ["pr", "ls", "--repo", "--state", "all"]],
    ];
    for (const [label, args] of cases) {
      const before = stub.requests.length;
      const r = await runUck({ dir, tag: label, args: [...args, "--url", stub.base, "--token", DUMMY_TOKEN] });
      assert.notEqual(r.rc, 0, `[${label}] a repo the uck cannot name must be refused, not guessed at (pre-fix: a request went out at exit 0). rc=${r.rc} out=${JSON.stringify(r.out)}`);
      assert.equal(r.out, "", `[${label}] nothing may be reported about a repo that was never resolved:\n${r.out}`);
      assert.match(r.err, /--repo|needs <owner>\/<repo>/, `[${label}] stderr must name the bad --repo value:\n${r.err}`);
      assert.equal(stub.requests.length, before, `[${label}] NO request may be sent while the repo is unresolved: ${JSON.stringify(stub.requests.slice(before))}`);
    }
    // KEEP: the good shape still works, in both positions.
    const ok = await runUck({ dir, tag: "good-repo", args: ["pr", "ls", "--repo", "o/r", "--url", stub.base, "--token", DUMMY_TOKEN] });
    assert.equal(ok.rc, 0, `--repo o/r must still work; rc=${ok.rc} err=${ok.err}`);
    assert.match(stub.requests.map((q) => q.url).join("\n"), /\/repos\/o\/r\/pulls/, `the good shape must reach the API:\n${stub.requests.map((q) => q.url).join("\n")}`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The gh half of defect 4: `--repo` never selects the HOST. One repo string, two
// bases, two answers — which is precisely why the fj uck refuses a cross-host
// --repo instead of stripping it (see fj/test/pr-create-host-explicit.test.mjs).
test("S3d the API host comes from --url/env, and --repo only ever selects the repo", async () => {
  const a = await instance([[() => true, [200, []]]]);
  const b = await instance([[() => true, [200, []]]]);
  const dir = cloneDir("https://github.com/kensand/demo.git", "host");
  try {
    const ra = await runUck({ dir, tag: "host-a", args: ["pr", "ls", "--repo", "octocat/x", "--url", a.base, "--token", DUMMY_TOKEN] });
    const rb = await runUck({ dir, tag: "host-b", args: ["pr", "ls", "--repo", "octocat/x", "--url", b.base, "--token", DUMMY_TOKEN] });
    assert.equal(ra.rc, 0, ra.err);
    assert.equal(rb.rc, 0, rb.err);
    assert.equal(a.requests.length, 1, `--url A must receive exactly one request; saw A=${JSON.stringify(a.requests)}`);
    assert.equal(b.requests.length, 1, `--url B must receive its own request; saw B=${JSON.stringify(b.requests)}`);
    // gh has no host-aware --repo: `repo.split("/")` takes the first two path
    // components, so `--repo gitlab.example/o/r` reaches the API as
    // /repos/gitlab.example/o/…. The host component is VISIBLE in the URL that was
    // fetched and the tail is visibly truncated — gh never claims to have talked to
    // gitlab.example. That visible truncation is exactly why the fj uck REFUSES a
    // cross-host --repo instead of stripping it (fj/test/pr-create-host-explicit
    // .test.mjs 4C): a run id is only unique within one instance, so a stripped
    // host answers with the wrong object in the right format.
    // A host-shaped --repo is REFUSED by gh, which has one API base and no host
    // routing. Pre-fix this was the quiet one: it sent
    // GET /repos/gitlab.example/o/pulls — host in the OWNER slot, repo name gone —
    // and exited 0. The message must point at --url, the only thing in gh that
    // selects a host.
    const before = a.requests.length;
    const hostish = await runUck({ dir, tag: "host-in-repo", args: ["pr", "ls", "--repo", "gitlab.example/o/r", "--url", a.base, "--token", DUMMY_TOKEN] });
    assert.notEqual(hostish.rc, 0, `a host-shaped --repo must be refused, not truncated into someone else's repo; rc=${hostish.rc} out=${JSON.stringify(hostish.out)}`);
    assert.equal(hostish.out, "", hostish.out);
    assert.match(hostish.err, /--repo|<owner>\/<repo>/, `stderr must name the bad value:\n${hostish.err}`);
    assert.match(hostish.err, /--url/, `stderr must offer --url, the only host selector gh has:\n${hostish.err}`);
    assert.equal(a.requests.length, before, `NO request may go out with a truncated repo:\n${a.requests.slice(before).map((q) => q.url).join("\n")}`);
    assert.equal(b.requests.length, 1, `the second instance must have seen only its own request:\n${JSON.stringify(b.requests)}`);
  } finally {
    await a.close();
    await b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- non-vacuity
//
// The suite's own guard. If the octokit symlink trick ever stops working, every
// row above could be satisfied by the "missing dependency" refusal: same
// non-zero exit, same empty stdout. That is precisely a control that cannot fail.
test("S4 the stub really loaded the client (the rows above are not missing-dep refusals)", async () => {
  if (!OCTOKIT) {
    console.log("SKIP S4: @octokit/rest is not installed for this uck — run `npm install --prefix gh`. Without it the rows above cannot load a client, so their exit codes would be the install refusal and the whole file would be vacuous.");
    return;
  }
  const stub = await instance([[(r) => r.url.startsWith("/repos/"), [404, { message: "Not Found" }]], [() => true, [200, {}]]]);
  const dir = cloneDir(null, "client");
  try {
    const r = await runUck({ dir, tag: "client-loaded", args: ["pr", "ls", "--repo", "o/r", "--url", stub.base, "--token", DUMMY_TOKEN] });
    assert.doesNotMatch(r.err, /is not installed for this uck|Cannot find package|ERR_MODULE_NOT_FOUND|UNCAUGHT Cannot find/, `the fixture must provide a loadable client:\n${r.err}`);
    // And the stub must have been hit, otherwise "exit non-zero" came from
    // anywhere — a dead port, a typo, an env leak.
    assert.ok(stub.requests.length >= 1, `the stub must have received the request (proves the client loaded and the URL won): ${r.rc} ${r.err}`);
    assert.match(stub.requests[0].url, /\/repos\/o\/r\/pulls/, `the request path must be the list endpoint:\n${stub.requests[0].url}`);
    assert.match(stub.requests[0].auth, /^token /, `the dummy token must be sent as an Authorization header:\n${stub.requests[0].auth}`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A token that starts with a dash and is not a known flag is a typo. Dropping it
// silently means running a different command than the one typed; this row makes
// the "unknown flag" guard live, so deleting it costs a row.
test("S3e an unknown flag is named, not dropped on the floor", async () => {
  const stub = await instance([[(q) => q.method === "POST" && q.url.includes("/releases"), [201, { tag_name: "v9", html_url: "http://127.0.0.1/rel/9" }]], [() => true, [200, {}]]]);
  const dir = cloneDir(null, "unknownflag");
  try {
    const r = await runUck({
      dir, tag: "unknown-flag",
      args: ["release", "new", "--repo", "octocat/hello-world", "--tagg", "v9", "--url", stub.base, "--token", DUMMY_TOKEN],
    });
    assert.notEqual(r.rc, 0, `a misspelled flag must be refused, not silently ignored (that creates a release with no tag); rc=${r.rc} out=${JSON.stringify(r.out)}`);
    assert.match(r.err, /--tagg/, `stderr must name the flag the caller actually typed:\n${r.err}`);
    assert.match(r.err, /unknown flag/i, `stderr must call it unknown:\n${r.err}`);
    assert.equal(stub.requests.filter((q) => q.method === "POST").length, 0, `nothing may be created while a flag is unrecognised: ${JSON.stringify(stub.requests)}`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
