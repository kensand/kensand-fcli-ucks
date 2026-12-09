// FAULT A — `--repo <owner>/<repo>` is documented for runs/joblogs/pr, and two
// of its three documented positions do not bind. Both fail silently.
//
// FAULT B — the API HOST comes from the cwd clone's git origin, and the host
// component of `--repo` is never read at all.
//
// Both measured on the deployed tree (kensand-fcli-ucks main cb20b79) from this
// sandbox on 2026-12-05, against real runs. Run ids from
// `f fj runs newest --repo kensand.net/nucleotide`:
//   19306  failure  pull_request  15a86591  #1736   job 20666 "build · lint · test · e2e", 4862 log lines
//   19278  failure  pull_request  73c66b6a  #1730
//
// A1 — the flag is dropped when it precedes the subcommand, which is where a
// global flag goes and how fj's own help advertises it
// (`--repo <owner>/<repo>  (runs/joblogs/pr)`):
//
//   $ f fj --repo kensand.net/nucleotide runs 19306      # cwd is not a clone of it
//   f: usage: f fj <cmd>
//     ls [query]               list/search endpoints (491)
//   exit 0
//
// register()'s flag loop pushed --repo into `pos`, so the command slot shifted
// and the subcommand never saw the repo. Reading a CI log is exactly the case
// where you are NOT standing in a clone of the repo that ran it, so this is the
// common path — and the answer is a help block with exit 0, which reads like
// "you typed it wrong", not like "I lost your repo".
//
// A2 — a flag's operand is swept into the grep pattern. cmdJoblogs collected
// positionals by dropping `--repo` but not its operand, so the repo name became
// the pattern. Visible end-to-end where no pattern was asked for:
//
//   $ f fj runs 19306 --joblogs --out <dir> --repo kensand.net/nucleotide
//   saved build · lint · test · e2e-20666-attempt-1.log -> <dir>/…log
//   no lines matching /kensand.net/nucleotide/
//   exit 0
//
// The download is correct — the file's own `HEAD is now at 15a8659 …` line and
// its 4 862 lines are run 19306 — so repo routing is fine and the GREP is the
// liar. A repo name never occurs in its own CI log, so that line is
// indistinguishable, on stdout, stderr and exit code, from "this log has no
// failures". It is what three fleet tickets filed as "`f fj --repo` is broken".
//
// A2b — a bare `--out` swallows the NEXT flag and its operand becomes a
// directory name:
//
//   $ f fj runs 19306 --joblogs --out --repo kensand.net/nucleotide
//   saved build · lint · test · e2e-20666-attempt-1.log -> --repo/build · lint · test · e2e-20666-attempt-1.log
//   no lines matching /kensand.net/nucleotide/
//   exit 0
//
// B — the host for an actions request is resolved from cwd's `git remote
// get-url origin`; `--repo`'s host half is never consulted. `resolveToken`
// names the host fj selected, so its error line is the instrument. Only cwd
// varies; `--repo kensand.net/nucleotide` is constant:
//
//   cwd origin forgejo.kensand.net/kensand.net/nucleotide -> run 99999991: resource does not exist
//   cwd origin github.com/kensand/kensand-fcli-ucks       -> no token for github.com
//   cwd origin codeup.aliyun.com/kensand/demo-repo        -> no token for codeup.aliyun.com
//
// and on the one reachable instance, the host half is passed to the server as an
// owner: `f fj runs 99999972 --repo kensand.demo/x/y` -> `f: API error
// GetUserByName`. So `--repo github.com/o/r` from a forgejo clone does not
// answer "I am not talking to github.com": it 404s, or looks up an owner
// literally named github.com. Silence is the fault — a run id is only unique
// within one instance, so the same id on two instances returns the WRONG RUN in
// the right format with exit 0.
//
// Offline: a local HTTP server stands in for the instance, a real (empty) git
// clone stands in for cwd. No network, no credential store, no child process.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { register } from "../index.js";

const JOB = "build-job-1-attempt-1.log";
// Shaped like a real Actions log: a checkout line, a failure, a summary. The
// failure line deliberately contains no repo name, so a pattern built from a
// repo name cannot match it — the situation that reads as "clean".
const BODY = [
  "2026-12-05T12:12:10Z HEAD is now at 15a8659 test(queue): pin rune-safety of a capped read",
  "line one fine",
  "2026-12-05T12:20:20Z FAIL: something exploded in package/app",
  "=== summary ===",
].join("\n");

// 127.0.0.1 is the instance under test; the "other" instance is any other
// hostname, which needs no second listener because the fix must stop before a
// request is made.
const HOST_A = "127.0.0.1";
const HOST_B = "localhost"; // reachable, different name, never contacted
const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function cloneOf(originUrl) {
  // resolveBaseUrl()/repoPathFromCwd() run `git remote get-url origin` in cwd,
  // so the fixture is a real repo with a real origin URL: that git call IS the
  // mechanism under test and cannot be mocked away.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fj-clone-"));
  const git = (args) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
  git(["init", "-q"]);
  git(["remote", "add", "origin", originUrl]);
  return dir;
}

// A deflated (method 8) zip: the shape
// GET /repos/{owner}/{repo}/actions/runs/{run_id}/logs returns.
function actionsLogZip(name, text) {
  const data = Buffer.from(text, "utf8");
  const comp = zlib.deflateRawSync(data);
  const nameBuf = Buffer.from(name, "utf8");
  const tbl = [];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[i] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (const b of data) crc = tbl[(crc ^ b) & 0xff] ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(comp.length, 18);
  lh.writeUInt32LE(data.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26);
  const local = Buffer.concat([lh, nameBuf, comp]);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt16LE(cd.length + nameBuf.length, 12);
  eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, cd, nameBuf, eocd]);
}

// Dirs created inside fj(), tracked for teardown.
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/**
 * Run `f fj <tokens>` in-process from inside a directory `setup` builds.
 *
 * The server has to exist BEFORE the fixture, because the fixture names the
 * instance: FORGEJO_URL is deliberately left unset (it is one of the three ways
 * a caller names an instance, and which of the three won is what these tests
 * are about), so the instance under test must be reachable at the URL the cwd
 * clone's origin carries. `setup(base)` builds the clone — and any --out dir —
 * around that URL. FORGEJO_TOKEN is set, so no credential store is touched.
 *
 * Resolves { code, out, err, requests }. `requests` is what the instance
 * actually received: a silent wrong-repo answer is invisible in the exit code
 * and visible only there.
 */
async function fj(tokensOrFn, { setup }) {
  const prevCwd = process.cwd();
  const requests = [];
  const serve = http.createServer((req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization || "" });
    res.writeHead(200, { "content-type": "application/zip" });
    res.end(actionsLogZip(JOB, BODY));
  });
  const port = await new Promise((r) => serve.listen(0, HOST_A, () => r(serve.address().port)));
  const base = `http://${HOST_A}:${port}`;
  const fix = await setup(base);
  // Token lists that need the live instance URL (a --url value) are built by a
  // function of it; everything else passes a plain array.
  const tokens = typeof tokensOrFn === "function" ? tokensOrFn(base) : tokensOrFn;
  for (const d of [fix.cwd, fix.outDir]) if (d) dirs.push(d);

  const saved = { token: process.env.FORGEJO_TOKEN, url: process.env.FORGEJO_URL, exit: process.exit };
  process.env.FORGEJO_TOKEN = "test-token";
  // FORGEJO_URL belongs to the fixture, not to the harness: a setup() that sets
  // it is the subject of one of these tests, and it runs ABOVE this line, so an
  // unconditional delete here silently un-set it and that test measured the
  // git-origin path while believing it measured the FORGEJO_URL path.
  if (fix.url !== undefined) process.env.FORGEJO_URL = fix.url;
  else delete process.env.FORGEJO_URL;

  const out = [];
  const err = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk, enc, cb) => {
    if (typeof chunk === "string") out.push(chunk);
    return realOut(chunk, enc, cb); // forward: the reporter shares this stream
  };
  process.stderr.write = (chunk, enc, cb) => {
    if (typeof chunk === "string") err.push(chunk);
    return realErr(chunk, enc, cb);
  };
  let code = 0;
  let exited = false;
  const SENTINEL = "__fj_exit__";
  process.exit = (c = 0) => { code = c ?? 0; exited = true; throw new Error(SENTINEL); };

  try {
    if (fix.cwd) process.chdir(fix.cwd);
    await register(null).run([], { _: tokens }, { registry: {} });
  } catch (e) {
    if (!e || e.message !== SENTINEL) throw e; // a real bug still fails loudly
  } finally {
    process.chdir(prevCwd);
    process.exit = saved.exit;
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    if (saved.token === undefined) delete process.env.FORGEJO_TOKEN;
    else process.env.FORGEJO_TOKEN = saved.token;
    if (saved.url === undefined) delete process.env.FORGEJO_URL;
    else process.env.FORGEJO_URL = saved.url;
    serve.close();
  }
  return { code: exited ? code : 0, out: out.join(""), err: err.join(""), requests };
}

// Fixtures, used inside setup(): a clone of the instance under test, and an --out dir.
const cloneIn = (base, pathPart) => cloneOf(`${base}/${pathPart}`);
const outIn = () => fs.mkdtempSync(path.join(os.tmpdir(), "fj-out-"));
// The checkout line: proof the fetched log was opened and read.
const LOG_ID = new RegExp(escapeRe(JOB) + ":1:");

// =====================================================================
// FAULT A1 — the documented global position of --repo never reaches the
// subcommand, and the caller gets the usage block with exit 0.
// =====================================================================

test("--repo before the subcommand reaches joblogs, not the usage block", async () => {
  const r = await fj(["--repo", "other/repo", "joblogs", "99999961", "FAIL"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.doesNotMatch(
    r.out,
    /usage: f fj/,
    `--repo was eaten by the flag loop and never handed down; the caller gets help text. stdout: ${r.out} stderr: ${r.err}`,
  );
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(
    r.requests[0]?.url,
    "/api/v1/repos/other/repo/actions/runs/99999961/logs",
    `--repo before the subcommand did not route the request; requests: ${JSON.stringify(r.requests)}`,
  );
  assert.match(r.out, /FAIL: something exploded/, `stdout: ${r.out} stderr: ${r.err}`);
});

test("--repo before the subcommand works from a clone of an UNRELATED repo", async () => {
  // The whole point of --repo: you are not standing in the repo whose CI you
  // want. A silent fallback to the cwd clone queries the WRONG repo and exits 0.
  const r = await fj(["--repo", "other/repo", "runs", "99999962", "--joblogs", "FAIL"], {
    setup: (base) => ({ cwd: cloneIn(base, "unrelated/repo") }),
  });
  assert.doesNotMatch(r.out, /usage: f fj/, `stdout: ${r.out} stderr: ${r.err}`);
  assert.equal(
    r.requests[0]?.url,
    "/api/v1/repos/other/repo/actions/runs/99999962/logs",
    `the cwd clone's repo was used instead of --repo; requests: ${JSON.stringify(r.requests)}`,
  );
  assert.match(r.out, /FAIL: something exploded/, `stdout: ${r.out} stderr: ${r.err}`);
});

// =====================================================================
// FAULT A2 — a flag's operand must be consumed WITH the flag, or it becomes
// the grep pattern.
// =====================================================================

test("--joblogs --out <dir> --repo o/r saves the log and greps NOTHING", async () => {
  // setup() runs before register(), so a pre-made --out dir goes straight into
  // the tokens: the download must still land there. The bug is the grep.
  const outDir = outIn();
  const r = await fj(["runs", "99999963", "--joblogs", "--out", outDir, "--repo", "fake/owner-repo"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.deepEqual(fs.readdirSync(outDir), [JOB], `--out did not save the log; stdout: ${r.out} stderr: ${r.err}`);
  assert.doesNotMatch(
    r.err,
    /no lines matching/,
    `--repo's operand became the grep pattern. A repo name matches nothing in its own CI log, so this exit-0 line is indistinguishable from "the log has no failures" — which is how three fleet tickets were filed. stderr: ${r.err}`,
  );
});

test("a trailing --repo is not appended to the caller's pattern", async () => {
  // THE shape the fleet types: pattern first, --repo last. Pre-fix the pattern
  // became "<pattern> <owner>/<repo>", which matched nothing in a log that does
  // contain <pattern>:
  //   $ f fj runs 19306 --joblogs FAIL --repo kensand.net/nucleotide
  // and printed `no lines matching /FAIL kensand.net\/nucleotide/`, exit 0 — a
  // passing CI run reported as having no failures.
  const r = await fj(["runs", "99999964", "--joblogs", "FAIL", "--repo", "fake/owner-repo"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.match(
    r.out,
    /FAIL: something exploded/,
    `the caller's pattern did not run; stdout: ${r.out} stderr: ${r.err}`,
  );
  assert.doesNotMatch(r.err, /no lines matching/, `stderr: ${r.err}`);
});

test("a flag whose value is another flag is rejected, not turned into a directory name", async () => {
  // Measured: `--joblogs --out --repo o/r` saved the log into a directory
  // literally named `--repo` and grepped it for "o/r" — exit 0, two lies.
  const r = await fj(["runs", "99999965", "--joblogs", "--out", "--repo", "fake/owner-repo"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.notEqual(r.code, 0, `a flag consumed as a directory name exited 0; stdout: ${r.out} stderr: ${r.err}`);
  assert.doesNotMatch(r.out, /->\s*--repo\//, `the log was saved under a directory named --repo; stdout: ${r.out}`);
  assert.match(r.err, /--out/, `the message must name the flag that got no value. stderr: ${r.err}`);
  assert.doesNotMatch(r.out, /saved /, `logs were saved despite the bad --out; stdout: ${r.out}`);
});

test("--repo <justaword> is rejected at the flag and names the value", async () => {
  const r = await fj(["runs", "99999966", "--joblogs", "FAIL", "--repo", "justaword"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.notEqual(r.code, 0, `--repo justaword exited ${r.code}; stdout: ${r.out}`);
  assert.match(r.err, /--repo needs <owner>\/<repo>/, `stderr: ${r.err}`);
  assert.match(r.err, /justaword/, `the message must name the offending value. stderr: ${r.err}`);
  assert.equal(r.requests.length, 0, `a request went out anyway; stderr: ${r.err}`);
});

test("the bare `joblogs` subcommand validates --repo too, not just runs --joblogs", async () => {
  // Same bad --repo value as the test above, reached through the OTHER door. The
  // usage advertises `f fj joblogs <run_id> ...` as its own subcommand, and
  // cmdActionsRuns dispatches it to cmdJoblogs WITHOUT a --joblogs token, so this
  // path never went through the runs validation. Measured on the rebased fix,
  // pre-repair, the caller got a raw TypeError instead of a message naming the
  // flag:
  //   $ f fj joblogs 1 --repo justaword
  //   TypeError: Cannot read properties of undefined (reading '--repo')
  // because cmdJoblogs destructured `values` from flagValues(), which returns
  // { repo, jobFilter, outDir } and has no `values` key. A crash is at least
  // loud, but it names neither the flag nor the value, so it is the same class
  // of wrong answer: the caller cannot tell what to fix. A throw is the failure
  // here -- the harness re-throws anything that is not an exit(), which is what
  // With no pattern and no --out there is nothing to grep, so the honest message
  // is the "nothing to do" one -- and it still has to name --repo and its value.
  // makes this rung fail rather than silently report nothing.
  const r = await fj(["joblogs", "99999967", "--repo", "justaword"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.match(r.err, /--repo/, `no message named the flag; stderr: ${r.err}`);
  assert.match(r.err, /justaword/, `the message must name the offending value. stderr: ${r.err}`);
  assert.doesNotMatch(
    r.err,
    /TypeError|Cannot read properties|is not a function/,
    `the caller got an internal error instead of a flag diagnosis. stderr: ${r.err}`,
  );
  assert.notEqual(r.code, 0, `a rejected --repo must not exit 0; exit ${r.code}; stderr: ${r.err}`);
  assert.equal(r.requests.length, 0, `a request went out anyway; stderr: ${r.err}`);
});

test("--repo with no value is rejected at the flag, not in parseRepoPath", async () => {
  // Measured pre-fix, in a clone of fake/owner-repo (so no --repo is in play):
  //   $ f fj runs 99999981 --joblogs FAIL --repo
  //   f: expected /repos/<owner>/<repo>[/...] or <owner>/<repo>[/...]   exit 1
  // Right exit code, wrong sentence: it recites path grammar, names neither the
  // flag that got no operand nor the value it was handed, and — because the
  // bare form in its own example never matched — cannot be followed.
  const r = await fj(["runs", "99999967", "--joblogs", "FAIL", "--repo"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.notEqual(r.code, 0, `a valueless --repo exited ${r.code}; stdout: ${r.out}`);
  assert.match(r.err, /--repo/, `the message must name the flag that got no value. stderr: ${r.err}`);
  assert.doesNotMatch(
    r.err,
    /expected \/repos\//,
    `it failed inside parseRepoPath, where --repo is not even in scope: ${r.err}`,
  );
});

test("the honest 'no lines matching' signal survives the fix (guard)", async () => {
  // The fix must keep the one signal a caller gets when a log really has no
  // failures; it must only stop manufacturing it from a pattern nobody typed.
  const r = await fj(["runs", "99999968", "--joblogs", "nothingmatchesthis", "--repo", "fake/owner-repo"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.match(r.err, /no lines matching \/nothingmatchesthis\//, `stderr: ${r.err}`);
  assert.doesNotMatch(r.err, /no lines matching \/(--repo|fake\/owner-repo)/, `a flag value is still in the pattern. stderr: ${r.err}`);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(
    r.requests[0]?.url,
    "/api/v1/repos/fake/owner-repo/actions/runs/99999968/logs",
    `requests: ${JSON.stringify(r.requests)}`,
  );
});

test("saving with --out and a real pattern writes the file and greps it (guard)", async () => {
  const outDir = outIn();
  const r = await fj(["runs", "99999969", "--joblogs", "FAIL", "--out", outDir, "--repo", "fake/owner-repo"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.deepEqual(fs.readdirSync(outDir), [JOB], `--out did not save the log; stdout: ${r.out} stderr: ${r.err}`);
  assert.match(r.out, new RegExp(escapeRe(JOB) + ":[0-9]+:"), `stdout: ${r.out}`);
});

// =====================================================================
// FAULT B — the instance comes from cwd; the host half of --repo is never read.
// =====================================================================

test("--repo on an instance other than the one resolved fails loudly, before any request", async () => {
  // Standing in a clone of the instance under test, asked for a repo on another
  // host. fj cannot serve that from here, and must not pretend otherwise by
  // stripping the host and querying a local owner called "github.com".
  const r = await fj(["runs", "99999970", "--repo", "github.com/o/r"], {
    setup: (base) => ({ cwd: cloneIn(base, "my/own") }),
  });
  assert.notEqual(r.code, 0, `a cross-instance --repo exited ${r.code}; stdout: ${r.out} stderr: ${r.err}`);
  assert.match(r.err, /github\.com/, `the message must name the host ASKED for. stderr: ${r.err}`);
  assert.match(r.err, new RegExp(escapeRe(HOST_A)), `the message must name the host RESOLVED. stderr: ${r.err}`);
  assert.equal(r.requests.length, 0, `a request still went to the local instance: ${JSON.stringify(r.requests)}`);
});

test("the cross-instance check fires for joblogs, so no wrong-instance log is saved", async () => {
  const r = await fj(["joblogs", "99999971", "--repo", "github.com/o/r", "FAIL"], {
    setup: (base) => ({ cwd: cloneIn(base, "my/own") }),
  });
  assert.notEqual(r.code, 0, `cross-instance --repo downloaded anyway; stdout: ${r.out}`);
  assert.match(r.err, /github\.com/, `stderr: ${r.err}`);
  assert.equal(r.requests.length, 0, `logs were fetched from the wrong instance: ${JSON.stringify(r.requests)}`);
});

test("an explicit --url that names the instance is honoured, not refused", async () => {
  // The guard's non-vacuity partner: --url is typed on the same command line as
  // --repo, so `--url A --repo B/o/r` is an instruction, not a contradiction.
  // A guard that rejected this would be a guard that broke the tool.
  const r = await fj((base) => ["--url", base, "runs", "99999972", "--repo", `${HOST_B}/o/r`], {
    setup: (base) => ({ cwd: cloneIn(base, "my/own") }),
  });
  // --url points at this instance (the only listener), so the request must go
  // out with the asked-for repo path — proving the host was not stripped and
  // the command was not blocked.
  assert.equal(
    r.requests[0]?.url,
    `/api/v1/repos/${HOST_B}/o/actions/runs/99999972`,
    `--url + cross-host --repo was not routed as asked; requests: ${JSON.stringify(r.requests)} stderr: ${r.err}`,
  );
});

test("FORGEJO_URL alone does not license stripping a host out of --repo", async () => {
  // FORGEJO_URL outranks the git origin, but it is set once per shell: it
  // outranks the clone you are standing in without ever being asked, which is
  // the same silent-host fault from the other direction. It must not turn a
  // cross-instance --repo into a silent strip.
  const r = await fj(["runs", "99999973", "--repo", "github.com/o/r"], {
    setup: async (base) => ({
      cwd: cloneIn(base, "my/own"),
      // Instance named by the environment, which is the whole point: nothing on
      // the command line mentions it, and it outranks the clone below.
      url: base,
    }),
  });
  assert.notEqual(r.code, 0, `FORGEJO_URL let a cross-instance --repo through; stdout: ${r.out}`);
  assert.match(r.err, /github\.com/, `the asked-for instance is missing. stderr: ${r.err}`);
  // FORGEJO_URL is what selected the instance, so the message has to name it:
  // it is the variable the caller would have to go and unset.
  assert.match(r.err, /FORGEJO_URL/, `stderr: ${r.err}`);
  // And a guard against a SILENT wrong-repo answer must not itself read as if a
  // fetch had taken place.
  assert.doesNotMatch(r.err, /saved|downloaded/i, `stderr: ${r.err}`);
  assert.equal(r.requests.length, 0, `requests: ${JSON.stringify(r.requests)}`);
});

test("--repo without a host keeps working against the cwd instance (guard)", async () => {
  // The shape the fleet types every day must not become a mismatch.
  const r = await fj(["joblogs", "99999974", "--repo", "fake/owner-repo", "FAIL"], {
    setup: (base) => ({ cwd: cloneIn(base, "fake/owner-repo") }),
  });
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  assert.equal(
    r.requests[0]?.url,
    "/api/v1/repos/fake/owner-repo/actions/runs/99999974/logs",
    `same-instance repo routing regressed; requests: ${JSON.stringify(r.requests)}`,
  );
  assert.match(r.out, /FAIL: something exploded/, `stdout: ${r.out} stderr: ${r.err}`);
  // The line the grep matched must be the log's OWN line, quoted back with its
  // filename: a pattern that matched nothing prints nothing, and that is the
  // silent success this whole fix is about.
  assert.match(r.out, new RegExp(escapeRe(JOB) + ":\\d+:"), `no filename:line: prefix — the match did not come from the fetched log; stdout: ${r.out}`);
});
