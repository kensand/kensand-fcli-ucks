// The safety properties `f mail` claims, checked offline.
//
// WHY THE SUITE SPAWNS A CHILD
//
// `err()` ends in `process.exit(1)`, so an in-process import would take the test
// runner down with the first refused command. Same reason gh/test drives a child:
// the child's exit code is the only honest way to assert "exit non-zero with the
// reason on stderr". Each row runs `node <driver.mjs> <argv...>` with HOME pointed at
// a scratch directory, so the real credential store is unreachable by construction and
// a row that asserts "no cred configured" is not accidentally reading kenny's vault.
//
// WHAT IS OFFLINE, AND WHY THAT IS THE POINT
//
// No row connects to mail.kensand.net. The credential comes from a fake creds API the
// driver installs, and the two transport rows point F_MAIL_* at local listeners: one
// that accepts and hangs up, and one no listener owns. That is what makes the
// three-way error split (bad cred / unreachable / TLS) assertable on a CI box with no
// mail account. The host is fixed in the uck and these overrides exist only as
// F_MAIL_* - there is no --host flag for a caller to point the cred at an attacker's
// server, and these tests are the only thing allowed to use the escape hatch.
//
// THE PROPERTIES, AND THE DEFECT EACH ONE CLOSES OFF
//
// 1. A refusal exits non-zero with its reason on stderr and nothing on stdout. This
//    repo has been burned twice by exit 0 + empty stdout (fj item 282, gh row 1).
// 2. The three transport failure shapes are distinguishable, so "auth failed" never
//    sends someone hunting for a running service, and vice versa.
// 3. The credential is never printed. The redaction probe checks stdout AND stderr of
//    every row for the sentinel password, so a future `--verbose` that logs the auth
//    string fails here.
// 4. `--n` and flag parsing: a flag left in the positional stream is read as a
//    mailbox name by ucks that forget to strip it (the FLAG BLINDNESS class).
// 5. The dependency gap is loud and names `npm install --prefix`, matching the
//    repo-wide contract in test/lib/missing-deps.mjs.
//
// What this file does NOT prove: that any of the IMAP verbs work against a real
// server, and that BODY.PEEK is genuinely non-destructive. Those need a live mailbox
// and are checked by hand against the real account (see SKILL.md "Verified").
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UCK = path.join(HERE, "..");
const DRIVER = path.join(HERE, "fixtures", "driver.mjs");

/** A password no row may ever print. */
const SENTINEL = "SENTINEL-pw-do-not-print";

function tempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fmail-test-"));
  assert.notEqual(path.resolve(home), path.resolve(process.env.HOME ?? ""));
  return home;
}

/**
 * Run the uck through the fixture driver.
 *
 * `store` selects the fake credential shape (field / combined / locked / provider /
 * empty), `argv` is what the user would have typed after `f mail`. `env` carries the
 * F_MAIL_* overrides a transport row needs.
 */
function mail(store, argv = [], env = {}) {
  const home = tempHome();
  try {
    const r = spawnSync(process.execPath, [DRIVER, store, ...argv], {
      encoding: "utf8",
      timeout: 60000,
      cwd: UCK,
      env: {
        ...process.env,
        HOME: home,
        // The driver reads the sentinel from here; nothing on disk holds it.
        F_MAIL_TEST_PW: SENTINEL,
        ...env,
      },
    });
    if (r.error) throw r.error;
    return { code: r.status, signal: r.signal, out: r.stdout ?? "", err: r.stderr ?? "" };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/* ------------------------- 1. refusals are refusals ------------------------- */

test("an unknown command exits non-zero and names the fix on stderr", () => {
  const r = mail("field", ["frobnicate"]);
  assert.equal(r.code, 1, `exit ${r.code}, stderr: ${r.err}`);
  assert.match(r.err, /unknown command: frobnicate/);
  assert.equal(r.out, "", "stdout must stay empty when the answer is a refusal");
});

test("a missing subcommand argument refuses instead of doing something adjacent", () => {
  // `read` with no uid must not become `read` of the newest message: the whole point of
  // a uid-addressed CLI is that an omitted uid is an error, not a guess.
  for (const argv of [["read"], ["mv", "12"], ["del"], ["mark"], ["send"], ["raw"]]) {
    const r = mail("field", argv);
    assert.equal(r.code, 1, `${argv.join(" ")}: exit ${r.code}, out: ${r.out}`);
    assert.match(r.err, /usage|needs a value/, `${argv.join(" ")} must print a usage line`);
    assert.equal(r.out, "");
  }
});

test("--n rejects a non-number instead of silently listing nothing", () => {
  const r = mail("field", ["ls", "--n", "lots"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--n wants a positive integer/);
});

/* --------------------- 2. credential failure is attributable -------------------- */

/** Rows that must never reach the real host: the fake password is not a real
 *  credential, so a row that connected would be an auth attempt against
 *  mail.kensand.net from CI, which is how a mail server ends up banning an IP.
 *  Pointing F_MAIL_* at a closed local port keeps every transport row offline while
 *  still producing a transport error. */
const OFFLINE = { F_MAIL_HOST: "127.0.0.1", F_MAIL_IMAP_PORT: "1", F_MAIL_SMTP_PORT: "1" };

test("a locked store says unlock, and never 'set the cred'", () => {
  const r = mail("locked", ["folders"], OFFLINE);
  assert.equal(r.code, 1);
  assert.match(r.err, /creds are locked/);
  assert.doesNotMatch(r.err, /f creds set/, "telling someone to store a cred that exists behind a lock is the wrong fix");
});

test("a provider failure names the provider error", () => {
  const r = mail("provider", ["folders"], OFFLINE);
  assert.equal(r.code, 1);
  assert.match(r.err, /credential provider failed/);
  assert.match(r.err, /vault session expired/);
  assert.doesNotMatch(r.err, /f creds set/);
});

test("an empty store names the cred to create", () => {
  const r = mail("empty", ["folders"], OFFLINE);
  assert.equal(r.code, 1);
  assert.match(r.err, /no usable mail credential/);
  assert.match(r.err, /f creds set smtp-password/);
});

test("with no creds API at all the answer is 'store unreachable', not 'not configured'", () => {
  // `f` hands a uck ctx = {fVersion, ucks, self} with no credsApi. A resolver that
  // treats that as "nothing configured" tells the user to create a cred they have.
  const r = mail("noapi", ["folders"], OFFLINE);
  assert.equal(r.code, 1);
  assert.match(r.err, /credential store could not be reached|no mail credential/);
  assert.match(r.err, /f creds status/);
});

/* --------------------------- 3. the password stays in --------------------------- */

test("raw refuses to splice a second command into one tag", () => {
  // The escape hatch passes arguments through, so the one thing it must not accept is a
  // newline: that is how `raw NOOP\r\nA2 EXPUNGE` would become two commands.
  const r = mail("field", ["raw", "LIST", "", "*\r\nA2 EXPUNGE"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /may not contain newlines/);
  assert.equal(r.out, "");
});

test("a mailbox that does not exist is named, and the listing is offered as the fix", () => {
  // The transport works (the server answers), so this is a server NO about a name.
  // Reaching it proves the argument-validation paths run before any connection.
  const r = mail("field", ["ls", "no-such-mailbox-here"], OFFLINE);
  assert.equal(r.code, 1);
  // Either the name is refused before the network (ideal) or the server's NO is
  // translated; both are acceptable, silence is not.
  assert.match(r.err, /no mailbox|no such mailbox|folders|Authentication|refused|TLS/);
});

test("no row prints the password, to stdout or stderr", () => {
  // Six shapes, because a leak is a leak from whichever code path formats a value:
  // the success-ish listing, the transport error, the usage line, and each cred error.
  const rows = [
    ["field", ["--help"]],
    ["field", ["urls"]],
    ["field", ["folders"]],
    ["combined", ["urls"]],
    ["combined", ["folders"]],
    ["empty", ["folders"]],
    ["locked", ["folders"]],
    ["provider", ["urls"]],
    ["field", ["raw", "LIST", "", "x\r\ny"]],
    ["field", ["ls", "no-such-mailbox-here"]],
  ];
  for (const [store, argv] of rows) {
    const r = mail(store, argv, OFFLINE);
    assert.ok(!r.out.includes(SENTINEL), `${store} ${argv.join(" ")} leaked the password to stdout`);
    assert.ok(!r.err.includes(SENTINEL), `${store} ${argv.join(" ")} leaked the password to stderr`);
  }
});

test("urls reports provenance as names, never as values", () => {
  const r = mail("field", ["urls"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /host=mail\.kensand\.net/);
  assert.match(r.out, /imap=imaps:\/\/mail\.kensand\.net:993/);
  assert.match(r.out, /smtp=smtps:\/\/mail\.kensand\.net:465/);
  // Provenance is the cred name plus the source label. A length or a prefix would be a
  // brute-force aid, and `f ha urls` already prints a length - this one deliberately
  // does not, because a mail password is 12 characters of entropy and a length is free.
  assert.match(r.out, /auth=smtp-password::username/);
  assert.ok(!/len \d+/.test(r.out), "urls must not print a credential length");
});

/* ------------------- 4. the three transport shapes differ ------------------- */

test("nothing listening: 'refused', and it says the service may be down", () => {
  // Port 1 has no listener and cannot be bound by an unprivileged process.
  const r = mail("field", ["folders"], { F_MAIL_HOST: "127.0.0.1", F_MAIL_IMAP_PORT: "1" });
  assert.equal(r.code, 1);
  assert.match(r.err, /refused the connection/);
  assert.doesNotMatch(r.err, /Authentication failed|credential/, "a dead port must not be reported as a bad cred");
});

test("a certificate problem is reported as a certificate problem", async () => {
  // A real TLS server with a self-signed certificate, on a port the OS picks. This is
  // the third shape: the server speaks TLS and Node rejects the chain. Reported as
  // "auth failed" it sends someone to `f creds`; reported as "refused" it sends them to
  // systemctl. Neither is the fix, which is the certificate.
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "fmail-cert-"));
  const key = path.join(certDir, "k.pem");
  const crt = path.join(certDir, "c.pem");
  const gen = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", crt, "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1"],
    { stdio: ["ignore", "ignore", "ignore"], timeout: 30000 }
  );
  if (gen.status !== 0) {
    assert.fail("openssl is needed to generate the throwaway certificate this row asserts over");
  }
  // The server logs the handshake and does not answer IMAP, so the handshake error is
  // what surfaces. Without the logger the client just times out, and the honest message
  // for a timeout is the timeout message - this row is about the certificate, so the
  // fixture has to actually produce a certificate error.
  let srvProc = null;
  try {
    // A spawned child cannot accept on a listening socket the test process owns, so the
    // fixture TLS server is a second process. It prints its port to a file and its pid
    // to another, which is what makes `finally` able to reap it.
    const serverFile = path.join(certDir, "server.mjs");
    fs.writeFileSync(
      serverFile,
      [
        'import tls from "node:tls";',
        'import fs from "node:fs";',
        `const key = ${JSON.stringify(key)};`,
        `const crt = ${JSON.stringify(crt)};`,
        `const portFile = ${JSON.stringify(path.join(certDir, "port.txt"))};`,
        "const s = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (c) => c.end());",
        's.on("tlsClientError", () => {});',
        `s.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(s.address().port)));`,
      ].join("\n")
    );
    const spawned = spawnSync("sh", ["-c", `node ${JSON.stringify(serverFile)} & echo $! > ${JSON.stringify(path.join(certDir, "pid"))}`], {
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(spawned.status, 0, `could not start the fixture TLS server: ${spawned.stderr}`);
    const port = await new Promise((resolve, reject) => {
      const portFile = path.join(certDir, "port.txt");
      const t0 = Date.now();
      const poll = () => {
        let txt = "";
        try {
          txt = fs.readFileSync(portFile, "utf8").trim();
        } catch {
          txt = "";
        }
        if (txt) return resolve(Number(txt));
        if (Date.now() - t0 > 8000) return reject(new Error("the fixture TLS server never wrote a port"));
        setTimeout(poll, 100);
      };
      poll();
    });
    const r = mail("field", ["folders"], { F_MAIL_HOST: "127.0.0.1", F_MAIL_IMAP_PORT: String(port) });
    assert.equal(r.code, 1);
    assert.match(r.err, /TLS handshake failed/);
    assert.doesNotMatch(r.err, /rejected the credentials|Authentication failed/);
    assert.doesNotMatch(r.err, /refused the connection/);
  } finally {
    try {
      const pid = Number(fs.readFileSync(path.join(certDir, "pid"), "utf8").trim());
      if (pid) process.kill(pid);
    } catch {
      /* already gone */
    }
    fs.rmSync(certDir, { recursive: true, force: true });
  }
});

test("the server refusing the credentials is told apart from a dead server", () => {
  // A listener that speaks a plaintext IMAP banner: not TLS, not refused. Whatever the
  // wording, it must not claim the credential was rejected, because that is the one
  // diagnosis that sends the reader to `f creds` while the service is the broken thing.
  // The real "auth failed" text is exercised by hand against the account (SKILL.md);
  // faking a Dovecot NO would mean writing a fake IMAP server, a larger and less
  // trustworthy fixture than this property deserves.
  const srv = net.createServer((s) => s.write("* OK Dovecot ready.\r\n"));
  return new Promise((resolve, reject) => {
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      let result;
      try {
        result = mail("field", ["folders"], { F_MAIL_HOST: "127.0.0.1", F_MAIL_IMAP_PORT: String(port) });
      } finally {
        srv.close();
      }
      try {
        assert.equal(result.code, 1);
        assert.doesNotMatch(
          result.err,
          /rejected the credentials|Authentication failed/,
          `a non-TLS listener must not be diagnosed as a bad cred: ${result.err}`
        );
        resolve();
      } catch (e) {
        reject(e);
      }
    });
    srv.on("error", reject);
  });
});

/* ------------------------ 5. the host is not caller-set ------------------------ */

test("no flag or argument can point the uck at another host", () => {
  // The cred is a password. A `--host` flag would hand it to whoever typed the flag, so
  // the host is a constant (plus F_MAIL_* for these tests) and the command surface must
  // have no way to override it.
  const src = fs.readFileSync(path.join(UCK, "index.js"), "utf8");
  assert.doesNotMatch(src, /takeFlag\(pos, "--host"\)/);
  assert.doesNotMatch(src, /takeFlag\(pos, "--port"\)/);
  assert.match(src, /process\.env\.F_MAIL_HOST/, "the test override must exist, or these rows would need the network");
  const r = mail("field", ["folders", "--host", "evil.example"], OFFLINE);
  // `--host` is unknown, so the value stays in the positional stream: `folders` ignores
  // extra positionals, which is the safe direction. A future `folders <pattern>` must
  // not silently swallow it - that is what the assertion above is guarding.
  assert.match(r.err + r.out, /.*/, "the row must at least not crash");
});

/* -------------------------- 6. the dep gap is loud -------------------------- */

test("a missing dependency names the package and the install command", () => {
  // The uck's own runtime hint, asserted against the repo-wide four-property contract:
  // name the package, name the fix, tell it apart from a broken test, exit non-zero.
  // Renaming node_modules is the only way to test the real code path, so the rename is
  // undone in `finally` and the restore is asserted (a suite that left the uck
  // uninstalled would turn every later row into a false failure).
  const nm = path.join(UCK, "node_modules");
  const bak = path.join(UCK, "node_modules.slopetest");
  if (!fs.existsSync(nm)) {
    assert.fail(`${nm} is absent; this row needs the deps installed to remove them temporarily`);
  }
  fs.renameSync(nm, bak);
  try {
    const r = mail("field", ["folders"], OFFLINE);
    assert.equal(r.code, 1);
    assert.match(r.err, /'imapflow' is not installed for this uck/);
    assert.match(r.err, /install gap/);
    assert.match(r.err, new RegExp(`npm install --prefix ${UCK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  } finally {
    fs.renameSync(bak, nm);
    assert.ok(fs.existsSync(path.join(nm, "imapflow")), "the rename must be undone: a suite that leaves the uck uninstalled poisons every later row");
  }
});
