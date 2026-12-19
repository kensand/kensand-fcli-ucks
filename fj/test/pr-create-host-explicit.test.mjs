// DEFECT 4 (item 284) — `f fj pr create` takes its INSTANCE from the cwd clone's
// git origin and its REPO from `--repo`, and on the create path the two were
// never compared. Standing in a github clone and typing a forgejo `--repo`
// therefore sends a WRITE somewhere the caller did not name.
//
// WHAT ITEM 282 (main d139aab) ALREADY FIXED, AND WHAT IT DID NOT
//
// Two halves are already there, and both are re-pinned here rather than trusted:
//
//   * `assertRepoMatchesInstance` refuses a `--repo` whose first component looks
//     like a host when the instance came from FORGEJO_URL or cwd. It is called
//     from `resolveRepoForRequest`, which `runs`/`joblogs` use — cmdPr calls the
//     plain `repoPathArg`, so `pr create` never reached it. THE FIX ADDS THE PAIR
//     ON THE pr PATH.
//   * a refused POST already exits non-zero naming the status (`res?.error` ->
//     `err()` in the create branch, landed with d139aab). MEASURED HERE BEFORE
//     ANY CHANGE: a 404 from a stub answered
//       f: pr create failed: The target couldn't be found. | body: {…} (HTTP 404)
//     with exit 1. So the "404 at exit 0" half of defect 4 IS already fixed on
//     this path, and row 4B PROVES IT ON THE UNMODIFIED TREE instead of
//     double-fixing it. (Item 282's own suite covers the getJson READS — pr
//     open/check/status — which is why nobody had pinned the create POST.)
//
// THE RED ROW, stated as one input / two conditions / two answers
//
//   SAME argv `f fj pr create --repo <HOST>/o/r --head … --base … --title …`, no
//   --url, run from two different clones:
//     condition A — cwd clone's origin is 127.0.0.1:PORT, i.e. the host the
//                   caller typed. Expected: the request goes to that instance.
//     condition B — cwd clone's origin is github.com, i.e. a DIFFERENT host.
//                   Expected: refused, naming both hosts, nothing sent.
//   Before the fix BOTH rows answered the same way (A talked to 127.0.0.1, B
//   talked to github.com — cwd decided every time, and the caller's `--repo`
//   host decided nothing). Two identical answers from two different conditions is
//   the defect, and that is what 4A asserts against.
//
// FIXTURES, and why each odd detail is load-bearing
//
// The stub instance listens on `http://127.0.0.1:<port>/inst/`, and clones are
// made with origin `<that>/o/r.git`. Not shortcuts:
//   * a PATH in the base is required because `repoPathFromCwd()` parses
//     owner/repo out of the origin URL — a bare `host:port` origin has no
//     owner/repo to find, and the uck says "cannot parse owner/repo from git
//     origin", which measures that parser instead of host selection. (That was
//     my first draft of this file: three rows red for a fixture bug.)
//   * the clone is created with `git init -b main` and the work branch is
//     renamed to `feature-x`, because `pr create` refuses when head and base are
//     the same branch and a default-`master` clone hides that behind a usage
//     block.
//   * FORGEJO_TOKEN supplies the credential, so the creds store is never read;
//     process.exit is patched (the shape of raw-body.test.mjs) because err()
//     ends in process.exit(1) and a suite must OBSERVE that, not be killed by it.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "../index.js";

const UCK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAVED = {
  token: process.env.FORGEJO_TOKEN,
  url: process.env.FORGEJO_URL,
  cwd: process.cwd(),
  exit: process.exit,
};

function cloneOf(originUrl, tag, branch = "feature-x") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `fj-prhost-${tag}-`));
  const git = (args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} -> ${r.status}: ${r.stderr}`);
  };
  git(["init", "-q", "-b", "main"]);
  git(["remote", "add", "origin", originUrl]);
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n");
  git(["add", "f.txt"]);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "fixture: a commit for the title"]);
  git(["branch", "-M", branch]);
  return dir;
}

/** A stub instance whose base URL carries a PATH, so origin URLs are parseable. */
async function instance(respond, prefix = "/inst") {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body, host: req.headers.host });
      const [status, payload] = respond(req, requests.length - 1);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    port,
    host: `127.0.0.1:${port}`,
    base: `http://127.0.0.1:${port}${prefix}`,
    origin: (owner = "o", repo = "r") => `http://127.0.0.1:${port}${prefix}/${owner}/${repo}.git`,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** `GET /pulls` -> no open PRs (so a create proceeds); POST -> whatever `post` says. */
function openPrListThen(post) {
  return (req) => (req.method === "GET" ? [200, []] : post(req));
}

async function runFj(tokens, { cwd }) {
  const out = [];
  const err = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, enc, cb) => { if (typeof chunk === "string") out.push(chunk); return realOut(chunk, enc, cb); };
  process.stderr.write = (chunk, enc, cb) => { if (typeof chunk === "string") err.push(chunk); return realErr(chunk, enc, cb); };
  process.env.FORGEJO_TOKEN = "test-token-never-sent-to-a-real-host";
  delete process.env.FORGEJO_URL;
  process.chdir(cwd);
  const SENTINEL = "__fj_exit__";
  let code = 0, exited = false;
  process.exit = (c = 0) => { code = c ?? 0; exited = true; throw new Error(SENTINEL); };
  try {
    await register(null).run([], { _: tokens }, { registry: {} });
  } catch (e) {
    if (!e || e.message !== SENTINEL) throw e;
  } finally {
    process.exit = SAVED.exit;
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    process.chdir(SAVED.cwd);
    if (SAVED.token === undefined) delete process.env.FORGEJO_TOKEN; else process.env.FORGEJO_TOKEN = SAVED.token;
    if (SAVED.url === undefined) delete process.env.FORGEJO_URL; else process.env.FORGEJO_URL = SAVED.url;
  }
  return { code: exited ? code : 0, out: out.join(""), err: err.join("") };
}

const CREATE = ["pr", "create", "--head", "feature-x", "--base", "main", "--title", "t"];

test("the SDK is loadable, or every row below is vacuous", async () => {
  if (!fs.existsSync(path.join(UCK_DIR, "node_modules", "@llamaduck", "forgejo-ts"))) {
    console.log("SKIP: '@llamaduck/forgejo-ts' is not installed for fj — run `npm install --prefix fj`. Every row drives a real request through the SDK, so without it they only measure a module-load refusal.");
    return;
  }
  const r = await runFj([...CREATE, "--url", "http://127.0.0.1:1"], { cwd: cloneOf("https://github.com/kensand/demo.git", "sdk") });
  assert.notEqual(r.code, 0, `a dead instance must exit non-zero; got 0. stdout: ${JSON.stringify(r.out)}`);
  assert.doesNotMatch(r.err, /not installed here|Cannot find module|ERR_MODULE_NOT_FOUND/, `the SDK must load:\n${r.err}`);
  assert.match(r.err, /ECONNREFUSED|refused|failed|API error/i, `stderr must name the transport failure, not a module gap:\n${r.err}`);
});

// ------------------------------------------------------------------- 4A: 404
//
// THE ROW THAT PROVES ITEM 282 ALREADY FIXED THIS HALF. It is expected to be
// GREEN on the unmodified tree, and it exists so that a later change to the
// create path cannot silently reopen "404 at exit 0".
test("4A a 404 answer to pr create exits non-zero and prints the status (already fixed by d139aab)", async () => {
  const stub = await instance(openPrListThen(() => [404, { message: "The target couldn't be found." }]));
  const clone = cloneOf(stub.origin(), "404");
  try {
    const r = await runFj([...CREATE, "--url", stub.base], { cwd: clone });
    assert.notEqual(r.code, 0, `a 404 create must exit non-zero; got ${r.code}. stdout ${JSON.stringify(r.out)} — this is the shape item 284 measured`);
    assert.equal(r.out, "", `a refused create must print no PR number/URL:\n${r.out}`);
    assert.match(r.err, /404/, `stderr must carry the status:\n${r.err}`);
    assert.match(r.err, /couldn't be found|Not Found/i, `stderr must carry the server's own words:\n${r.err}`);
    const posts = stub.requests.filter((q) => q.method === "POST");
    assert.equal(posts.length, 1, `exactly one POST: ${JSON.stringify(stub.requests.map((q) => q.method + " " + q.url))}`);
    assert.match(posts[0].url, /\/api\/v1\/repos\/o\/r\/pulls$/, `the create must POST to the pulls endpoint of the NAMED repo:\n${posts[0].url}`);
    const body = JSON.parse(posts[0].body);
    assert.deepEqual([body.head, body.base, body.title], ["feature-x", "main", "t"], `the POST must carry what was typed:\n${posts[0].body}`);
  } finally {
    await stub.close();
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

// The KEEP control for 4A: "always exit non-zero" would satisfy it.
test("4B an accepted pr create exits 0 and reports the PR (control for 4A)", async () => {
  const stub = await instance(openPrListThen(() => [201, { number: 91, title: "t", html_url: "http://127.0.0.1/inst/pr/91" }]));
  const clone = cloneOf(stub.origin(), "ok");
  try {
    const r = await runFj([...CREATE, "--url", stub.base], { cwd: clone });
    assert.equal(r.code, 0, `an accepted create must exit 0; got ${r.code}. stderr: ${r.err}`);
    assert.match(r.out, /91/, `stdout must carry the PR number:\n${r.out}`);
    assert.match(r.out, /http:\/\/127\.0\.0\.1\/inst\/pr\/91/, `stdout must carry the URL the instance returned:\n${r.out}`);
    // "a success must not write a diagnostic to stderr". The pages=/rows= census
    // line is allowed there on purpose (item 265: it must not pollute stdout, where
    // `| jq` reads the answer), so the assertion is scoped to it and then requires
    // it to be the whole of stderr — which still catches any real diagnostic.
    const notTally = r.err.split("\n").filter((l) => l.trim() && !/^pages=\d+ rows=\d+/.test(l));
    assert.equal(notTally.join("\n"), "", `a success wrote a diagnostic to stderr:\n${notTally.join("\n")}`);
    assert.match(r.err, /^pages=\d+ rows=\d+/m, `the duplicate probe is a list read and must report its census:\n${r.err}`);
  } finally {
    await stub.close();
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- 4C: host selection
//
// THE RED ROWS. One argv, `--repo <host>/o/r`, no --url, two clones. The two
// answers must DIFFER — and the difference is WHICH INSTANCE RECEIVES THE
// REQUEST, not whether a host component survives in the path:
//
//   condition A — cwd's origin IS the host that was typed. AGREEMENT: the
//                 instruction is unambiguous, so the request goes to that instance.
//                 Measured pre-fix: REFUSED ("names instance 127.0.0.1:PORT … but
//                 this command talks to …") even though the two hosts were the
//                 same, because the guard asked "was a host typed without --url?"
//                 instead of "do the two hosts agree?". A correct command line
//                 answered with an error is its own defect.
//   condition B — cwd's origin is github.com, a DIFFERENT instance. DISAGREEMENT:
//                 refuse, name both hosts, send nothing.
//
// Before the fix BOTH rows refused: identical answers from two different
// conditions, which is exactly "the host in --repo decides nothing".
test("4C --repo naming a host decides the instance: the same argv from two clones gets two answers", async () => {
  const stub = await instance(openPrListThen(() => [201, { number: 7, title: "t", html_url: "http://127.0.0.1/inst/pr/7" }]));
  const rightHost = cloneOf(stub.origin(), "righthost");   // cwd's origin == the typed host
  const wrongHost = cloneOf("https://github.com/kensand/demo.git", "wronghost"); // a different instance
  const argv = ["pr", "create", "--repo", `${stub.host}/o/r`, "--head", "feature-x", "--base", "main", "--title", "t"];
  try {
    const a = await runFj(argv, { cwd: rightHost });
    assert.equal(a.code, 0, `condition A: the caller named the instance this clone already resolves, so the create must go through. rc=${a.code}\nstdout ${JSON.stringify(a.out)}\nstderr ${a.err}`);
    // Same scoping as 4B: allowed to carry the census line, nothing else.
    const diagA = a.err.split("\n").filter((l) => l.trim() && !/^pages=\d+ rows=\d+/.test(l));
    assert.equal(diagA.join("\n"), "", `condition A: nothing was refused, so stderr must carry no diagnostic:\n${diagA.join("\n")}`);
    const postsA = stub.requests.filter((q) => q.method === "POST");
    assert.equal(postsA.length, 1, `condition A: the NAMED instance must receive exactly one create: ${JSON.stringify(stub.requests.map((q) => q.method + " " + q.url))}`);

    const b = await runFj(argv, { cwd: wrongHost });
    assert.notEqual(b.code, 0, `condition B: --repo names ${stub.host} while cwd's origin is github.com, and no --url was typed. Refuse; do not guess. rc=${b.code}\nstdout ${JSON.stringify(b.out)}\nstderr ${b.err}`);
    assert.equal(b.out, "", `condition B: a refusal prints no PR:\n${b.out}`);
    assert.match(b.err, new RegExp(stub.host.replace(".", "\\.")), `stderr must name the instance the caller asked for:\n${b.err}`);
    assert.match(b.err, /github\.com/, `stderr must name the instance the command would otherwise talk to, so the caller changes the right thing:\n${b.err}`);
    assert.match(b.err, /--url/, `stderr must offer --url as the way to settle which instance is meant:\n${b.err}`);

    // THE DISCRIMINATOR. If host selection is still cwd's alone, both rows take
    // the same branch and this fires.
    assert.notEqual(
      a.code === 0, b.code === 0,
      `both conditions answered alike (A rc=${a.code}, B rc=${b.code}): the host in --repo is deciding nothing — cwd still owns the instance.`,
    );
  } finally {
    await stub.close();
    fs.rmSync(rightHost, { recursive: true, force: true });
    fs.rmSync(wrongHost, { recursive: true, force: true });
  }
});

// `--url` on the same command line IS an instruction, so the instance it names
// receives the request even when cwd's clone points at a host nothing listens
// on. NOTE what this row deliberately does NOT assert: that the host component of
// `--repo` disappears from the path. Item 282 pins the opposite in
// test/repo-resolution.test.mjs ("an explicit --url that names the instance is
// honoured, not refused" asserts `/repos/<HOST>/o/actions/...` is routed AS TYPED),
// and my first draft of this row demanded the host be stripped — which would have
// regressed d139aab and passed only because my stub answers every path. The
// assertion below is about ROUTING, which is what "explicit host selection" means.
test("4D --url decides the instance even when cwd's origin is a dead host", async () => {
  const stub = await instance(openPrListThen(() => [201, { number: 8, title: "t", html_url: "http://127.0.0.1/inst/pr/8" }]));
  const githubClone = cloneOf("https://github.com/kensand/demo.git", "urlsettle");
  try {
    const r = await runFj(
      ["pr", "create", "--url", stub.base, "--repo", `${stub.host}/o/r`, "--head", "feature-x", "--base", "main", "--title", "t"],
      { cwd: githubClone },
    );
    assert.equal(r.code, 0, `--url + --repo naming the same host is an instruction, and must be carried out. rc=${r.code}\nstderr ${r.err}`);
    assert.match(r.out, /8/, `stdout must carry the created PR from the instance --url named:\n${r.out}`);
    // The stub received it, and github.com did not: the only listener here is the
    // stub, so a github-routed request would have surfaced as ECONNREFUSED/TLS and
    // rc!=0 (proven independently by 4E, where the dead port is what decides).
    const posts = stub.requests.filter((q) => q.method === "POST");
    assert.equal(posts.length, 1, `exactly one create, sent to the --url instance: ${JSON.stringify(stub.requests.map((q) => q.method + " " + q.url))}`);
    assert.match(posts[0].url, /\/api\/v1\/repos\/.+\/pulls$/, `the create must be the POST to a pulls endpoint:\n${posts[0].url}`);
  } finally {
    await stub.close();
    fs.rmSync(githubClone, { recursive: true, force: true });
  }
});

// And the ordinary case must survive: a bare `<owner>/<repo>` means "this clone's
// instance", and no guard may turn that into a refusal.
test("4E a bare <owner>/<repo> still means this clone's instance (control for 4C)", async () => {
  const stub = await instance(openPrListThen(() => [201, { number: 9, title: "t", html_url: "http://127.0.0.1/inst/pr/9" }]));
  const clone = cloneOf(stub.origin(), "bare");
  try {
    const r = await runFj([...CREATE, "--repo", "o/r"], { cwd: clone });
    assert.equal(r.code, 0, `--repo o/r inside a clone of that instance is the everyday command; it must work. rc=${r.code}\nstderr ${r.err}`);
    assert.ok(stub.requests.length >= 1, `the clone's instance must be used: ${JSON.stringify(stub.requests)}`);
    assert.match(stub.requests[0].url, /\/repos\/o\/r\/pulls/, `repo from --repo, instance from cwd:\n${stub.requests.map((q) => q.url).join("\n")}`);
  } finally {
    await stub.close();
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

// ------------------------------------------------- 4F: --repo in the global slot
//
// THE FIFTH DEFECT, found while measuring defect 4 and NOT in the brief.
// `f fj help` advertises "--repo <owner>/<repo>  (runs/joblogs/pr)", and register()
// reads --repo as a GLOBAL flag and re-inserted it into the subcommand's argv with
// unshift. `pr` reads slot 0 as its verb, so the advertised position displaced the
// command word and every pr subcommand answered with the usage block:
//
//   f fj pr --repo o/r open    -> f: usage: f fj pr <check|create|merge|…>  exit 1
//   f fj pr --repo o/r check   -> f: usage: f fj pr <…>                     exit 1
//   f fj pr --repo o/r create  -> f: usage: f fj pr <…>                     exit 1
//
// The exit code was already non-zero, so this is not the empty-stdout disease; it
// is the same "your legal command line was destroyed and the message blames you"
// shape, and it is why item 282's own repo-resolution fix had to unshift in the
// first place. ONE INPUT, TWO CONDITIONS: the same command in the global slot and
// after the verb must reach the SAME endpoint with the SAME repo.
test("4F --repo in the global position is the documented position, not a broken command", async () => {
  const stub = await instance(openPrListThen(() => [200, []]));
  const clone = cloneOf(stub.origin(), "globalslot");
  const repo = "o/r";
  try {
    const afterVerb = await runFj(["pr", "open", "--repo", repo], { cwd: clone });
    const globalSlot = await runFj(["pr", "--repo", repo, "open"], { cwd: clone });

    assert.equal(afterVerb.code, 0, `control — --repo after the verb: rc=${afterVerb.code} stderr: ${afterVerb.err}`);
    assert.equal(
      globalSlot.code, 0,
      `--repo before the verb is the position \`f fj help\` advertises; it must not answer with a usage block. rc=${globalSlot.code}\nstdout ${JSON.stringify(globalSlot.out)}\nstderr ${globalSlot.err}`,
    );
    assert.equal(globalSlot.out, afterVerb.out, `the same command in either position must give the same answer:\nglobal: ${JSON.stringify(globalSlot.out)}\nafter:  ${JSON.stringify(afterVerb.out)}`);

    // And the same for every other pr subcommand that reads a verb slot — pinned
    // as "no usage block", because that is the exact wrong answer these got.
    for (const sub of ["check", "status", "create", "merge", "review"]) {
      const r = await runFj(["pr", "--repo", repo, sub], { cwd: clone });
      assert.doesNotMatch(
        r.err,
        /usage: f fj pr/,
        `\`f fj pr --repo ${repo} ${sub}\` must reach the '${sub}' branch; a usage block means the verb was displaced by the flag: ${r.err}`,
      );
    }
    // The repo half still wins over any stray positional, which is what the old
    // unshift was protecting. Appending keeps it: repoSelectionArg takes --repo
    // first and only falls back to a positional when no --repo value exists.
    stub.requests.length = 0;
    const stray = await runFj(["pr", "--repo", "wanted/one", "open", "stray/two"], { cwd: clone });
    assert.equal(stray.code, 0, `stderr: ${stray.err}`);
    assert.match(stub.requests.map((q) => q.url).join("\n"), /\/repos\/wanted\/one\/pulls/, `--repo must outrank a stray positional repo token:\n${stub.requests.map((q) => q.url).join("\n")}`);
    assert.doesNotMatch(stub.requests.map((q) => q.url).join("\n"), /stray\/two/, `the stray positional must not be the repo:\n${stub.requests.map((q) => q.url).join("\n")}`);
  } finally {
    await stub.close();
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

// A flag's operand must never be read as another flag's value. `-m` and `--style`
// are read by index (`rest[mi + 1]`), which is exactly the shape that took "--repo"
// as a merge style once --repo reached cmdPr in its advertised position.
test("4G a dangling merge/review flag is refused, not answered with the next flag as its value", async () => {
  // A stub that CONFIRMS the merge (GET .../pulls/12/merge -> 204, the instance's
  // documented answer for a merged PR). Answering 404 here would make the command
  // fail for the wrong reason and the row would pass without the guard doing
  // anything — a control that cannot fail.
  const stub = await instance((req) =>
    req.method === "POST" ? [200, {}] : /\/merge$/.test(req.url) ? [204, ""] : [200, []],
  );
  const clone = cloneOf(stub.origin(), "dangling");
  try {
    const r = await runFj(["pr", "merge", "12", "--style", "--repo", "o/r"], { cwd: clone });
    assert.notEqual(r.code, 0, `--style --repo must be refused, not sent as merge style "--repo"; got rc=${r.code} out=${JSON.stringify(r.out)} err=${r.err}`);
    assert.match(r.err, /--style/, `stderr must name the flag with no value:\n${r.err}`);
    assert.equal(r.out, "", `a refusal must not report a merge:\n${r.out}`);
    const posts = stub.requests.filter((q) => q.method === "POST");
    assert.equal(posts.length, 0, `nothing may be POSTed while a flag has no value: ${JSON.stringify(stub.requests)}`);

    // KEEP control: a well-formed style still works, and a bare `-m` with nothing
    // after it is refused rather than defaulting silently.
    const ok = await runFj(["pr", "merge", "12", "--style", "squash"], { cwd: clone });
    assert.equal(ok.code, 0, `an explicit --style squash must still merge; rc=${ok.code} err=${ok.err}`);
    assert.match(ok.out, /merged #12 \(squash\)/, `the style must be the one typed:\n${ok.out}`);
    const bare = await runFj(["pr", "merge", "12", "-m"], { cwd: clone });
    assert.notEqual(bare.code, 0, `-m with no operand is a half-typed command, not "use the default"; rc=${bare.code} out=${JSON.stringify(bare.out)}`);
    assert.match(bare.err, /-m/, `stderr must name the flag:\n${bare.err}`);
  } finally {
    await stub.close();
    fs.rmSync(clone, { recursive: true, force: true });
  }
});

// ------------------------------------------------- 4H: --url in the GLOBAL slot
//
// WHY THIS ROW EXISTS: it is what KILLED a guard of mine. An earlier version of
// the fix re-read `--url` out of the subcommand argv inside
// assertRepoMatchesInstance, on the theory that register() re-inserts the global
// and the guard therefore sees flagUrl === null. Mutating that read-back away
// changed NOTHING — same request, same host, same exit code — which made it a
// control that could only ever agree with me. register() already resolves a global
// `--url` in any position and hands the result down as `flagUrl`, so the read-back
// was decoration and it has been deleted. This row stays, because it is the row
// that proves the DEAD CODE was dead: it exercises the global position and shows
// the behaviour does not depend on the deleted line.
test("4H --url in the global slot decides the instance just as --url after the verb does", async () => {
  const mk = () => instance(openPrListThen(() => [201, { number: 42, title: "t", html_url: "http://127.0.0.1/inst/pr/42" }]));
  const s1 = await mk();
  const s2 = await mk();
  // A github clone + a cross-host --repo, which is only allowed once --url settles
  // the instance. Both rows use the SAME host in --repo; only --url's position moves.
  const host = s1.host;
  const githubClone = cloneOf("https://github.com/kensand/demo.git", "urlglobal");
  try {
    const global = await runFj(["--url", s1.base, "pr", "create", "--repo", `${host}/o/r`, "--head", "feature-x", "--base", "main", "--title", "t"], { cwd: githubClone });
    const trailing = await runFj(["pr", "create", "--url", s2.base, "--repo", `${s2.host}/o/r`, "--head", "feature-x", "--base", "main", "--title", "t"], { cwd: githubClone });

    assert.equal(global.code, 0, `--url before the subcommand is the documented global position; it must settle the instance. rc=${global.code}\nstdout ${JSON.stringify(global.out)}\nstderr ${global.err}`);
    assert.equal(trailing.code, 0, `--url after the verb must behave the same. rc=${trailing.code}\nstderr ${trailing.err}`);
    assert.equal(global.out, trailing.out.replace(new RegExp(String(s2.port), "g"), String(s1.port)), `flag position must not change the answer:\nglobal:   ${JSON.stringify(global.out)}\ntrailing: ${JSON.stringify(trailing.out)}`);
    assert.equal(s1.requests.filter((q) => q.method === "POST").length, 1, `the global --url instance must receive exactly one create: ${JSON.stringify(s1.requests.map((q) => q.method + " " + q.url))}`);
    assert.equal(s2.requests.filter((q) => q.method === "POST").length, 1, `the trailing --url instance must receive exactly one create: ${JSON.stringify(s2.requests.map((q) => q.method + " " + q.url))}`);
  } finally {
    await s1.close();
    await s2.close();
    fs.rmSync(githubClone, { recursive: true, force: true });
  }
});
