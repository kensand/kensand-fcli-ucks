// E2E for `f fj joblogs`: the grep pattern must never be a flag's value.
//
// Runs the real uck entry point (register().run(), what `f` calls) in THIS
// process against a local HTTP server serving a hand-built Actions log zip, so
// the test needs no network, no credentials and no child process, and asserts
// the three things the bug broke at once: the URL that was requested (repo
// routing), the lines that came back (the grep ran on the caller's pattern),
// and the exit status.
//
// Two seams are patched for the duration of one command and restored in a
// finally block, because cmdJoblogs is written as a CLI:
//   - process.exit: it reports errors with exit(1), which would otherwise take
//     the test runner with it. The code is recorded and the command unwound
//     with a sentinel error.
//   - stdout/stderr: so assertions read what a caller reads -- the point of the
//     bug is that it was SILENT. The capture must FORWARD: node:test writes its
//     own TAP stream through process.stdout.write, and a version of this helper
//     that only recorded made the runner lose every test after it (measured: a
//     file whose first test replaced the method reported 1 test of 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { register } from "../index.js";

const JOB = "build-job-1-attempt-1.log";
const BODY = [
  "line one fine",
  "2026-12-05 FAIL: something exploded in package/app",
  "=== summary ===",
  "trailer",
].join("\n");

// A deflated (method 8) zip, i.e. the shape
// GET /repos/{owner}/{repo}/actions/runs/{run_id}/logs returns. The two zero
// lengths at offsets 30/32 and the name after the 46-byte record matter: leave
// them out and fj's central-directory walk reads the EOCD as the file name.
function actionsLogZip(name, text) {
  const data = Buffer.from(text, "utf8");
  const comp = zlib.deflateRawSync(data);
  const nameBuf = Buffer.from(name, "utf8");
  const tbl = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[n] = c >>> 0;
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
  cd.writeUInt16LE(0, 30); // extra field length
  cd.writeUInt16LE(0, 32); // file comment length
  cd.writeUInt32LE(0, 42); // local header offset

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt16LE(cd.length + nameBuf.length, 12);
  eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, cd, nameBuf, eocd]);
}

/** Run `f fj <tokens>` in-process. Resolves { code, out, err, requests }. */
async function fj(tokens) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization || "" });
    res.writeHead(200, { "content-type": "application/zip" });
    res.end(actionsLogZip(JOB, BODY));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));

  const saved = {
    token: process.env.FORGEJO_TOKEN,
    url: process.env.FORGEJO_URL,
    exit: process.exit,
  };
  // No creds uck in this registry, so fj takes its token from FORGEJO_TOKEN and
  // its base from FORGEJO_URL -- both documented sources, no store touched.
  process.env.FORGEJO_TOKEN = "test-token";
  process.env.FORGEJO_URL = `http://127.0.0.1:${srv.address().port}`;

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
    await register(null).run([], { _: tokens }, { registry: {} });
  } catch (e) {
    if (!e || e.message !== SENTINEL) throw e; // a real bug still fails loudly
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
  return {
    code: exited ? code : 0,
    out: out.join(""),
    err: err.join(""),
    requests,
  };
}

test("joblogs --repo o/r greps the pattern, not '--repo o/r'", async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "fj-joblogs-"));
  try {
    const r = await fj(["joblogs", "4242", "--repo", "fake/owner-repo", "--out", outDir, "FAIL"]);
    assert.equal(
      r.requests[0]?.url,
      "/api/v1/repos/fake/owner-repo/actions/runs/4242/logs",
      `repo routing regressed; requests: ${JSON.stringify(r.requests)}`,
    );
    assert.equal(
      r.requests[0]?.auth,
      "token test-token",
      `credential was not sent; requests: ${JSON.stringify(r.requests)}`,
    );
    assert.doesNotMatch(
      r.err,
      /no lines matching/,
      `grep silently used a flag value as its pattern. stderr: ${r.err}`,
    );
    assert.match(
      r.out,
      new RegExp(`${JOB}:2:.*FAIL: something exploded`),
      `the intended pattern found nothing. stdout: ${r.out} stderr: ${r.err}`,
    );
    assert.deepEqual(fs.readdirSync(outDir), [JOB], `--out did not save the raw log. stdout: ${r.out}`);
    assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test("joblogs --job keeps the pattern clear of the --repo value", async () => {
  const r = await fj(["joblogs", "4242", "--job", "build", "--repo", "fake/owner-repo", "summary"]);
  assert.match(
    r.out,
    /=== summary ===/,
    `pattern lost or flag values leaked into it. stdout: ${r.out} stderr: ${r.err}`,
  );
  assert.doesNotMatch(r.err, /no lines matching/, `stderr: ${r.err}`);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
});

test("a pattern that matches nothing still says so (guard on the fix)", async () => {
  // The fix must not swallow the honest "no lines matching" path -- it is the
  // only signal a caller gets when the log really has no failures.
  const r = await fj(["joblogs", "4242", "--repo", "fake/owner-repo", "nothingmatchesthis"]);
  assert.match(r.err, /no lines matching \/nothingmatchesthis\//, `stderr: ${r.err}`);
  assert.doesNotMatch(r.err, /no lines matching \/--repo/, `flag value still eaten. stderr: ${r.err}`);
  assert.equal(r.code, 0, `exit ${r.code}; stderr: ${r.err}`);
});
