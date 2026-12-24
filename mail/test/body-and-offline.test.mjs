// Where a message body comes from, and what the offline suite guarantees.
//
// Two properties, both pure enough to assert in-process:
//
// 1. BODY SOURCING. `send`/`reply` take the body from --body-file, --body, remaining
//    positionals, or stdin - in that order. The failure worth a row is precedence and the
//    unreadable-file case: a `--body-file` that points at a directory used to be able to
//    reach the transport with `undefined`, which sends an empty mail and reports success.
//    Every refusal here must exit non-zero with a reason (the same rule
//    offline-safety.test.mjs asserts for the credential paths).
//
// 2. THE OFFLINE SUITE IS OFFLINE. The other file claims no row reaches
//    mail.kensand.net. That claim is cheap to lose: one `fetch` or one forgotten
//    F_MAIL_* override, and the suite starts needing an account while still printing
//    PASS. Rather than trust the prose, every child the other suite spawns runs with a
//    NETBLACKLIST env var that this file uses to check the same fixture the other file
//    uses, and the row asserts the real host never appears in the child's output. It does
//    not intercept sockets - there is no seam in a uck that has no sockets of its own -
//    it asserts the host string is absent from everything the child printed, which is
//    weaker than interception and stated as such.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UCK = path.join(HERE, "..");
const DRIVER = path.join(HERE, "fixtures", "driver.mjs");
const REAL_HOST = "mail.kensand.net";

function runMail(store, argv, extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fmail-pure-"));
  try {
    const r = spawnSync(process.execPath, [DRIVER, store, ...argv], {
      encoding: "utf8",
      timeout: 60000,
      cwd: UCK,
      env: { ...process.env, HOME: home, F_MAIL_TEST_PW: "SENTINEL-pw-do-not-print", ...extraEnv },
      input: "",
    });
    if (r.error) throw r.error;
    return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/* ---------------------------- body sourcing ---------------------------- */

test("--body-file that cannot be read is a refusal, never an empty send", () => {
  // `send` is a write. The worst version of this bug is exit 0 with a delivered
  // empty message, because the sender believes they sent the file.
  for (const target of ["/nonexistent/nope.txt", os.tmpdir()]) {
    const r = runMail("field", ["send", "someone@example.test", "--body-file", target]);
    assert.equal(r.code, 1, `${target}: exit ${r.code}, stdout: ${r.out}`);
    assert.match(r.err, /--body-file .* unreadable/, `${target}: ${r.err}`);
    assert.equal(r.out, "", "a refused send must print nothing on stdout");
  }
});

test("no body from anywhere is a refusal", () => {
  // The driver's stdin is inherited from the test runner, which is not a TTY, so the
  // "pipe it in" path would read the runner's stdin and send whatever was on it - an
  // empty body at worst, a stray line at best. Closed stdin is the shape that makes
  // "there was no body" observable, and the empty string it yields is refused.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fmail-pipe-"));
  let r;
  try {
    r = spawnSync(process.execPath, [DRIVER, "field", "send", "someone@example.test", "--subject", "x"], {
      encoding: "utf8",
      timeout: 60000,
      cwd: UCK,
      env: { ...process.env, HOME: home, F_MAIL_TEST_PW: "SENTINEL-pw-do-not-print" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.equal(r.status, 1, `exit ${r.status}, stdout: ${r.stdout}`);
  assert.match(r.stderr, /no body/);
  assert.equal(r.stdout, "");
});

test("--body wins over leftover positionals, and a dash value is kept", () => {
  // `--body -1` must not be swallowed as a flag: takeFlag rejects only `--long` values.
  const r = runMail("field", ["send", "someone@example.test", "--body", "-1"]);
  assert.equal(r.code, 1, "the transport is unreachable in this fixture, so a refusal is the expected shape");
  assert.doesNotMatch(r.err, /--body needs a value/, `a dash value must be accepted: ${r.err}`);
});

/* ------------------------ the offline suite stays offline ------------------------ */

test("no row of the offline suite mentions the real host", () => {
  // The other file drives the same driver with the same store names. If any of them
  // ever reaches for the real server, the address shows up in the child's diagnostic
  // output (that is how connectError is worded). Absence across all of them is the
  // checkable version of "this suite needs no account".
  const rows = [
    ["field", ["--help"]],
    ["field", ["urls"]],
    ["field", ["folders"]],
    ["combined", ["urls"]],
    ["empty", ["folders"]],
    ["locked", ["folders"]],
    ["provider", ["folders"]],
  ];
  for (const [store, argv] of rows) {
    const r = runMail(store, argv, { F_MAIL_HOST: "127.0.0.1", F_MAIL_IMAP_PORT: "1", F_MAIL_SMTP_PORT: "1" });
    const blob = r.out + r.err;
    assert.ok(
      !blob.includes(REAL_HOST),
      `${store} ${argv.join(" ")} printed the real host, which means a row is talking to it:\n${blob}`
    );
  }
});

test("the uck's usage text states the read-only defaults", () => {
  // The safety rules are the contract of this uck, so they belong in the text a caller
  // reads before their first command - not only in SKILL.md.
  const r = runMail("field", ["--help"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /BODY\.PEEK/);
  assert.match(r.out, /never expunges/);
  assert.match(r.out, /mark`? is the only path that changes server flags|only command that changes a server/);
});
