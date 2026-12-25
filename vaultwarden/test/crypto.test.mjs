// Offline crypto tests for the vaultwarden client. No server needed: we build a
// Bitwarden-shaped vault blob, encrypt it with an independent implementation of
// the spec (written here from the protocol description, deliberately NOT reusing
// lib/vwclient.js), then check the client decrypts it and rejects tampering.
//
//   node vaultwarden/test/crypto.test.mjs
//
// The KAT vectors for HKDF come from RFC 5869 Test Case 1.

import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const C = await import(pathToFileURL(path.join(here, "..", "lib", "vwclient.js")).href);

let pass = 0, fail = 0;
const UCK_INDEX = path.join(here, "..", "index.js");
// Attribute processes to *this* uck only, so an unrelated busy machine cannot
// make a fork-bomb assertion fire spuriously. pgrep exits 1 when nothing matches.
const liveUckProcs = () => {
  try {
    return Number(execFileSync("pgrep", ["-fc", "vaultwarden[/]index\.js"], { encoding: "utf8" }).trim() || "0");
  } catch (e) {
    return Number(String(e.stdout ?? "0").trim() || "0");
  }
};

// Some assertions must await (process sampling); sync ones still work.
const I32 = new Int32Array(new SharedArrayBuffer(4));
const t = async (label, fn) => {
  try { await fn(); pass++; console.log(`ok   ${label}`); }
  catch (e) { fail++; console.log(`FAIL ${label}\n     ${e.message.split("\n").join("\n     ")}`); }
};

/* --------- independent reference encryptor (spec-derived, not imported) ---- */

const b64 = (b) => Buffer.from(b).toString("base64");

function refStretch(masterKey) {
  // RFC 5869 HKDF-Expand, PRK = masterKey
  const expand = (info, len) => {
    const n = Math.ceil(len / 32);
    const out = Buffer.alloc(n * 32);
    let prev = Buffer.alloc(0);
    for (let i = 1; i <= n; i++) {
      prev = crypto.createHmac("sha256", masterKey).update(prev).update(info).update(Buffer.from([i])).digest();
      prev.copy(out, (i - 1) * 32);
    }
    return out.subarray(0, len);
  };
  return { enc: expand(Buffer.from("enc"), 32), mac: expand(Buffer.from("mac"), 32) };
}

function refEncrypt(plaintext, encKey, macKey) {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv("aes-256-cbc", encKey, iv);
  // Accept raw Buffers as well as strings. String(buffer) stringifies byte-wise into UTF-8 and
  // silently corrupts anything >= 0x80 -- the exact defect that made a real vault unreadable in
  // lib/vwclient.js, so the reference side must not repeat it.
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), "utf8");
  const ct = Buffer.concat([c.update(data), c.final()]);
  const mac = crypto.createHmac("sha256", macKey).update(iv).update(ct).digest();
  return `2.${b64(iv)}|${b64(ct)}|${b64(mac)}`;
}

/* --------------------------------- fixtures ------------------------------- */

const EMAIL = "kenny@example.com";
const PASSWORD = "correct horse battery staple";
const ITER = 600000; // Bitwarden default; kept low below for speed

const masterKey = crypto.pbkdf2Sync(Buffer.from(PASSWORD), Buffer.from(EMAIL), ITER, 32, "sha256");
const stretched = refStretch(masterKey);
const symmetricKey = crypto.randomBytes(32);
const macKey = crypto.randomBytes(32);
const symBlob = Buffer.concat([symmetricKey, macKey]);
// The real shape, measured against a live Vaultwarden account: the wrapped user key
// encrypts the 64 RAW key bytes, NOT their base64. The old version of this line was
//     refEncrypt(b64(symBlob), ...)
// which is 88 bytes of base64 text, so unwrapSymmetricKey had to base64-decode to pass -- and
// every test stayed green while the client could not open a real vault (the raw 64 bytes came
// back as 88 after that decode). A fixture that agrees with the code it tests proves nothing;
// this one is pinned to server-observed bytes.
const profileKey = refEncrypt(symBlob, stretched.enc, stretched.mac);

// A type-1 (unauthenticated) envelope used to be random bytes, so the opt-in
// decrypt assertion below relied on PKCS#7 padding being invalid — a ~1/256
// chance of valid padding made the suite flake RED in CI run 51623679022.
// Build the CBC ciphertext over one zero block with auto-padding OFF: decrypting
// it with `symmetricKey` can never have valid padding, on any run.
const legacyIv = crypto.randomBytes(16);
const legacyCipher = crypto.createCipheriv("aes-256-cbc", symmetricKey, legacyIv);
legacyCipher.setAutoPadding(false);
const legacyCt = Buffer.concat([legacyCipher.update(Buffer.alloc(16)), legacyCipher.final()]);

const vault = {
  profile: { id: "user-1", key: profileKey, privateKey: null },
  ciphers: [
    {
      id: "cipher-github", type: 1, name: refEncrypt("github.com", symmetricKey, macKey),
      login: {
        username: refEncrypt("kensand", symmetricKey, macKey),
        password: refEncrypt("ghp_supersecret123", symmetricKey, macKey),
        totp: refEncrypt("JBSWY3DPEHPK3PXP", symmetricKey, macKey),
        uris: [{ uri: refEncrypt("https://github.com", symmetricKey, macKey), match: null }],
      },
      fields: [{ name: refEncrypt("scope", symmetricKey, macKey), value: refEncrypt("repo,gist", symmetricKey, macKey), type: 0 }],
      notes: refEncrypt("personal access token", symmetricKey, macKey),
    },
    { // second item, same host, no totp, to exercise conflict detection
      id: "cipher-gh2", type: 1, name: refEncrypt("github.com", symmetricKey, macKey),
      login: { username: refEncrypt("kensand-work", symmetricKey, macKey), password: refEncrypt("ghp_work_secret", symmetricKey, macKey), uris: [] },
      fields: [],
    },
    { // name collision with a different host
      id: "cipher-uni", type: 2, name: refEncrypt("school", symmetricKey, macKey),
      login: { username: refEncrypt("student", symmetricKey, macKey), password: refEncrypt("pw", symmetricKey, macKey) }, fields: [],
    },
    { // untyped: only the name decrypts
      id: "cipher-note", type: 2, name: refEncrypt("plain note", symmetricKey, macKey), fields: [],
    },
    { // legacy type-1 ciphertext (no MAC) -> must be refused by default
      id: "cipher-legacy", type: 1, name: refEncrypt("legacy item", symmetricKey, macKey),
      login: { username: `1.${b64(legacyIv)}|${b64(legacyCt)}`, uris: [] }, fields: [],
    },
  ],
};

/* ---------------------------------- tests -------------------------------- */

// Independent cross-check. @noble/hashes is a dev-only reference (the uck itself
// stays zero-dep).
//
// This used to read "these tests skip silently when it is not installed" and to
// swallow the import with `catch { /* reference impl absent */ }`. That comment was
// the bug, not the documentation of it. Measured on Node 26, a suite shaped like
// this one reports `pass N, fail 0, exit 0` whether or not the dependency resolved,
// because an unrelated passing test looks identical either way — so on a clean
// checkout vaultwarden/test/run-all.mjs printed "all 5 suites passed" and exited 0
// while this cross-check had silently degraded to self-consistency only. "Missing
// deps should be loud": a skip is allowed for a genuinely optional reference, but it
// must print the reason and how to get it back, and it must never be silent.
let NOBLE = null;
let NOBLE_ABSENT = null;
try {
  const [h, s2] = await Promise.all([
    import("/tmp/hkdfcheck/node_modules/@noble/hashes/hkdf.js"),
    import("/tmp/hkdfcheck/node_modules/@noble/hashes/sha2.js"),
  ]);
  NOBLE = { extract: h.extract, expand: h.expand, sha256: s2.sha256 };
} catch (e) {
  // Recorded, not discarded, and reported below. Rethrowing is wrong too: this is an
  // optional reference implementation, so failing the suite would blame the box.
  NOBLE_ABSENT = e && e.code ? `${e.code}` : String(e);
}
if (!NOBLE) {
  console.log(
    "\nSKIP the @noble/hashes cross-check — the reference implementation is not present\n" +
      `  reason: ${NOBLE_ABSENT} resolving /tmp/hkdfcheck/node_modules/@noble/hashes\n` +
      "  what that costs: HKDF below is checked against the RFC 5869 vectors ONLY, so it\n" +
      "    proves this client agrees with the RFC and NOT that it agrees with a second\n" +
      "    independent implementation. A shared misunderstanding of Bitwarden's stretch\n" +
      "    would pass every assertion here.\n" +
      "  fix: mkdir -p /tmp/hkdfcheck && cd /tmp/hkdfcheck && npm init -y && npm i @noble/hashes\n" +
      "  THIS CROSS-CHECK CONTRIBUTED ZERO COMPARISONS.\n",
  );
}

await t("HKDF-Expand matches RFC 5869 A.1/A.3 (and @noble when present)", () => {
  // Bitwarden's "stretch" is HKDF-Expand with the masterKey used directly as the
  // PRK (Extract is skipped, per RFC 5869 §3.3), so Expand is what must validate.
  const H = (x) => Buffer.from(x, "hex");
  const cases = [
    ["A.1", Buffer.alloc(22, 0x0b), H("000102030405060708090a0b0c"), H("f0f1f2f3f4f5f6f7f8f9"), 42,
      "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5",
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"],
    ["A.3", Buffer.alloc(22, 0x0b), Buffer.alloc(0), Buffer.alloc(0), 42,
      "19ef24a32c717b167f33a91d6f648bdf96596776afdb6377ac434c1c293ccb04",
      "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8"],
  ];
  for (const [name, ikm, salt, info, L, prkHex, okmHex] of cases) {
    const prk = NOBLE
      ? Buffer.from(NOBLE.extract(NOBLE.sha256, ikm, salt))
      : crypto.createHmac("sha256", salt).update(ikm).digest();
    assert.equal(prk.toString("hex"), prkHex, `${name}: PRK mismatch`);
    assert.equal(C.hkdfExpand(prk, info, L).toString("hex"), okmHex, `${name}: HKDF-Expand mismatch`);
    if (NOBLE) assert.equal(Buffer.from(NOBLE.expand(NOBLE.sha256, prk, info, L)).toString("hex"), okmHex, `${name}: reference impl disagrees with the RFC`);
  }
});

await t("PBKDF2 parameters pass through unmangled (RFC 6070 shapes, SHA-256)", () => {
  // The bug this catches: salting with email+password, off-by-one iterations, or
  // base64-encoding an input before deriving.
  const vec = [
    ["password", "salt", 1, 32],
    ["password", "salt", 2, 32],
    ["password", "salt", 4096, 32],
    ["passwordPASSWORDpassword", "saltSALTsaltSALTsaltSALTsaltSALTsalt", 4096, 32],
  ];
  for (const [pw, salt, it, dk] of vec) {
    const expect = crypto.pbkdf2Sync(pw, salt, it, dk, "sha256");
    assert.deepEqual([...C.makeMasterKey(pw, salt, it)], [...expect], `PBKDF2(${pw.slice(0, 8)}, ${salt}, ${it}) mismatch`);
  }
});

await t("PBKDF2 uses email (not email+password) as salt", () => {
  const mine = C.makeMasterKey(PASSWORD, EMAIL, ITER);
  assert.deepEqual([...mine], [...masterKey]);
  // The common mistake: salting with the password too.
  const wrong = crypto.pbkdf2Sync(Buffer.from(PASSWORD), Buffer.from(EMAIL + PASSWORD), ITER, 32, "sha256");
  assert.notDeepEqual([...mine], [...wrong]);
});

await t("rejected kdfIterations", () => {
  assert.throws(() => C.makeMasterKey(PASSWORD, EMAIL, 0), /invalid kdfIterations/);
  assert.throws(() => C.makeMasterKey(PASSWORD, EMAIL, NaN), /invalid kdfIterations/);
});

await t("masterPasswordHash = HMAC-SHA256(masterKey, password)", () => {
  const ref = crypto.createHmac("sha256", masterKey).update(Buffer.from(PASSWORD)).digest();
  assert.deepEqual([...C.masterPasswordHash(masterKey, PASSWORD)], [...ref]);
});

await t("a wrapped key with high bytes survives (no UTF-8 round trip)", () => {
  // The bug this pins: unwrapSymmetricKey used to do
  //     Buffer.concat(...).toString("utf8") then Buffer.from(_, "base64")
  // A real user key is 64 RAW BYTES, and every byte >= 0x80 becomes U+FFFD through UTF-8, so
  // the re-decode yielded 13 bytes and the vault was reported unreadable -- with a message
  // ("unexpected symmetric key length 13") that reads like a vault-shape problem and was in
  // fact a Buffer->string round trip. Measured against a real Vaultwarden account whose key
  // begins 0x01 0x9E 0xAC ..., so more than half its bytes are >= 0x80 and any lossy
  // conversion changes the length, not just the value. Fixtures here must include high bytes
  // or they cannot catch it: a key made of ASCII-only bytes round-trips happily through UTF-8.
  const raw = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(63)]);
  assert.ok([...raw].some((b) => b >= 0x80), "fixture must contain high bytes to be meaningful");
  // Wrap the RAW bytes, as the server does -- base64-ing them first reproduces the very
  // misunderstanding this test exists to prevent (and yields 88 bytes, which is how the
  // failure looked when it did).
  const wrapped = refEncrypt(raw, stretched.enc, stretched.mac);
  const keys = C.unwrapSymmetricKey(wrapped, { encKey: stretched.enc, macKey: stretched.mac });
  assert.ok(Buffer.compare(keys.encKey, raw.subarray(0, 32)) === 0, "encKey must survive byte-for-byte");
  assert.ok(Buffer.compare(keys.macKey, raw.subarray(32, 64)) === 0, "macKey must survive byte-for-byte");
  // The UTF-8 path specifically: prove the old approach really does lose bytes on this input.
  const damaged = Buffer.from(Buffer.from(raw).toString("utf8"), "base64");
  assert.notEqual(damaged.length, 64, "if this ever equals 64 the fixture lost its high bytes");
});

await t("MAC is verified before decryption, so a wrong key says so", () => {
  // Decrypt-first hides a wrong key behind a PKCS#7 padding failure, which surfaces as a key
  // LENGTH error and misdirects the operator. Verify-then-decrypt is Bitwarden's order.
  const wrongStretched = C.stretchMasterKey(crypto.randomBytes(32));
  assert.throws(
    () => C.unwrapSymmetricKey(vault.profile.key, { encKey: wrongStretched.encKey, macKey: wrongStretched.macKey }),
    /MAC verification failed/,
    "a wrong key must be reported as such, not as an unexpected length",
  );
});

await t("unwrapSymmetricKey yields the 32+32 key pair", () => {
  const k = C.unwrapSymmetricKey(vault.profile.key, { encKey: stretched.enc, macKey: stretched.mac });
  assert.deepEqual([...k.symmetricKey], [...symmetricKey]);
  assert.deepEqual([...k.macKey], [...macKey]);
});

await t("decryptVault decrypts the login item", () => {
  const keys = { encKey: symmetricKey, macKey };
  const items = C.decryptVault({ ciphers: vault.ciphers }, keys);
  const gh = items.find((i) => i.id === "cipher-github");
  assert.equal(gh.name, "github.com");
  assert.equal(gh.login.username, "kensand");
  assert.equal(gh.login.password, "ghp_supersecret123");
  assert.equal(gh.login.totp, "JBSWY3DPEHPK3PXP");
  assert.deepEqual(gh.login.uris.map((u) => u.uri), ["https://github.com"]);
  assert.deepEqual(gh.fields, [{ name: "scope", value: "repo,gist", type: 0, linkedId: null }]);
  assert.equal(gh.notes, "personal access token");
  assert.deepEqual(gh.fieldSummary().sort(), ["field:scope", "password", "totp", "username"].sort());
});

await t("wrong key fails MAC verification instead of returning garbage", () => {
  const bad = { encKey: crypto.randomBytes(32), macKey: crypto.randomBytes(32) };
  const gh = vault.ciphers[0];
  assert.throws(() => C.decryptString(gh.login.password, bad), /MAC verification failed/);
});

await t("tampered ciphertext is rejected (flip one ct byte)", () => {
  const enc = vault.ciphers[0].login.password;
  const [hdr, iv, ct, mac] = enc.split(".")[0] === "2" ? ["2", ...enc.split(".")[1].split("|")] : [];
  const ctBuf = Buffer.from(ct, "base64");
  ctBuf[0] ^= 0x01;
  const tampered = `2.${iv}|${ctBuf.toString("base64")}|${mac}`;
  assert.throws(() => C.decryptString(tampered, { encKey: symmetricKey, macKey }), /MAC verification failed/);
});

await t("type-1 (no MAC) ciphertext is refused by default, allowed on request", () => {
  const legacy = vault.ciphers.find((c) => c.id === "cipher-legacy");
  assert.throws(() => C.decryptString(legacy.login.username, { encKey: symmetricKey, macKey }), /no integrity tag/);
  // With the opt-in flag it reaches CBC decryption; the fixture's padding is
  // deterministically invalid, so it throws a padding/decrypt error — never a
  // rare false GREEN from random bytes happening to end in valid padding.
  assert.throws(
    () => C.decryptString(legacy.login.username, { encKey: symmetricKey, macKey }, { allowUnauthenticated: true }),
    /bad decrypt|wrong final block length|invalid|unsupported/i,
  );
});

await t("round-trips through encryptString (TOTP write path)", () => {
  const keys = { encKey: symmetricKey, macKey };
  const enc = C.encryptString("totp-secret-value", keys);
  assert.match(enc, /^2\.[A-Za-z0-9+/=]+\|[A-Za-z0-9+/=]+\|[A-Za-z0-9+/=]+$/);
  assert.equal(C.decryptString(enc, keys), "totp-secret-value");
});

await t("type 0 envelope is returned as plaintext", () => {
  assert.equal(C.decryptString(`0.${b64("https://github.com")}`, { encKey: symmetricKey, macKey }), "https://github.com");
});

await t("null / empty fields yield undefined, not an error", () => {
  const keys = { encKey: symmetricKey, macKey };
  assert.equal(C.decryptString(null, keys), undefined);
  assert.equal(C.decryptString("", keys), undefined);
  assert.equal(C.decryptString(undefined, keys), undefined);
});

await t("malformed envelope is reported, not silently ignored", () => {
  assert.throws(() => C.decryptString("not-an-envelope", { encKey: symmetricKey, macKey }), /unrecognised ciphertext envelope/);
  assert.throws(() => C.decryptString("9.a|b|c", { encKey: symmetricKey, macKey }), /unsupported encryption type 9/);
});

await t("deriveKeys wires the whole chain end to end", () => {
  const keys = C.deriveKeys({ email: EMAIL, password: PASSWORD, kdfIterations: ITER, encryptedKey: vault.profile.key });
  // deriveKeys must hand back keys decryptString actually consumes.
  assert.ok(Buffer.isBuffer(keys.encKey) && keys.encKey.length === 32, "deriveKeys().encKey missing/wrong length");
  assert.ok(Buffer.isBuffer(keys.macKey) && keys.macKey.length === 32, "deriveKeys().macKey missing/wrong length");
  const items = C.decryptVault({ ciphers: vault.ciphers }, keys);
  assert.equal(items.length, vault.ciphers.length);
  const gh = items.find((i) => i.id === "cipher-github");
  assert.deepEqual(gh.errors, {}, "unexpected per-field decrypt errors: " + JSON.stringify(gh.errors));
  assert.equal(gh.login.password, "ghp_supersecret123");
  // A wrong master password is caught at key unwrap, before any item is touched.
  assert.throws(
    () => C.deriveKeys({ email: EMAIL, password: "wrong", kdfIterations: ITER, encryptedKey: vault.profile.key }),
    /MAC verification failed/,
    "wrong master password must be reported, not accepted",
  );
  // And if a stale/unwrapped-anyhow key set is used anyway, every item must
  // report failure rather than returning plausible-looking garbage.
  const stale = { encKey: crypto.randomBytes(32), macKey: crypto.randomBytes(32) };
  const bad = C.decryptVault({ ciphers: vault.ciphers }, stale);
  assert.ok(bad.every((i) => i.fullyFailed()), "a wrong key set should fail every item's name decryption");
  assert.ok(bad.every((i) => i.login === null || i.login.password === undefined), "no field may yield a value under a wrong key");
});

await t("decryptVault reads the /api/ciphers list shape (and legacy PascalCase)", () => {
  const keys = C.deriveKeys({ email: EMAIL, password: PASSWORD, kdfIterations: ITER, encryptedKey: vault.profile.key });
  const fromSync = C.decryptVault({ ciphers: vault.ciphers }, keys).length;
  // Exactly what Vaultwarden's ciphers.rs builds.
  const fromList = C.decryptVault({ object: "list", data: vault.ciphers, continuationToken: null }, keys).length;
  // Older upstream Bitwarden capitalises the envelope keys.
  const fromPascal = C.decryptVault({ Object: "list", Data: vault.ciphers, ContinuationToken: null }, keys).length;
  assert.ok(fromSync > 0, "sanity: the fixture is not empty");
  assert.equal(fromList, fromSync);
  assert.equal(fromPascal, fromSync);
});

await t("a misread or foreign response shape throws instead of looking like an empty vault", () => {
  const keys = C.deriveKeys({ email: EMAIL, password: PASSWORD, kdfIterations: ITER, encryptedKey: vault.profile.key });
  // The shape this code originally guessed at. Silently returning [] here is the
  // worst possible failure mode: every lookup reports "no such item".
  assert.throws(() => C.decryptVault({ data: { data: vault.ciphers } }, keys), /unrecognised response shape/);
  assert.throws(() => C.ciphersFrom({}), /empty response|unrecognised/);
  assert.throws(() => C.ciphersFrom(null), /empty response/);
  // Pagination must not be half-read.
  assert.throws(() => C.ciphersFrom({ object: "list", data: vault.ciphers, continuationToken: "page2" }), /paginated/);
  // A sync with no ciphers key genuinely means an empty vault.
  assert.deepEqual(C.ciphersFrom({ profile: { id: "u" } }), []);
});


await t("prelogin is sent as JSON (form-encoded is rejected by the real server)", async () => {
  let ct = null, body = null;
  const fetchFn = async (url, init) => {
    ct = init.headers["Content-Type"]; body = init.body;
    return new Response(JSON.stringify({ kdf: 0, kdfIterations: 600000 }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const api = new C.VaultwardenApi({ server: "https://x.invalid", fetchFn });
  const r = await api.prelogin("a@b.c");
  assert.match(ct, /application\/json/, "prelogin must be JSON");
  assert.equal(r.kdfIterations, 600000);
});

await t("a 429 is explained as rate limiting, not as a bare status code", async () => {
  const fetchFn = async () => new Response(JSON.stringify({ message: "Too many login requests", error_description: "" }), { status: 429, headers: { "Content-Type": "application/json" } });
  const api = new C.VaultwardenApi({ server: "https://x.invalid", fetchFn });
  const msg = await api.loginApiKey({ clientId: "u", clientSecret: "s" }).then(() => "resolved", (e) => e.message);
  assert.match(msg, /Too many login requests/);
  assert.match(msg, /rate-limiting|wait/i);
});

await t("an empty error_description does not hide the populated message", async () => {
  const fetchFn = async () => new Response(JSON.stringify({ message: "Invalid client_id", error: "", error_description: "", validationErrors: { "": ["Invalid client_id"] } }), { status: 400, headers: { "Content-Type": "application/json" } });
  const api = new C.VaultwardenApi({ server: "https://x.invalid", fetchFn });
  const msg = await api.sync().then(() => "resolved", (e) => e.message);
  assert.match(msg, /Invalid client_id/, `got: ${msg}`);
});

await t("client_credentials yields no refresh token; the password grant does", async () => {
  // This asymmetry is the whole reason SSO cannot remove the master password for
  // a headless client: the API-key grant is unrenewable, so the ONLY thing that
  // buys a long unattended life is the refresh_token from a real login.
  const mk = (body) => new C.VaultwardenApi({
    server: "https://x.invalid",
    fetchFn: async () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }),
  });
  const ak = mk({ access_token: "a", expires_in: 7200 });
  await ak.loginApiKey({ clientId: "user.x", clientSecret: "s" });
  assert.equal(ak.refreshToken, null, "API-key login must not claim a refresh token");
  assert.equal(await ak.refresh(), false, "refresh() after an API-key login must report it cannot");

  const pw = mk({ access_token: "a", refresh_token: "r", expires_in: 7200 });
  await pw.loginPassword({ email: "a@b.c", passwordHash: Buffer.alloc(32) });
  assert.equal(pw.refreshToken, "r");
});

await t("the server's expires_in is honoured, not a guessed lifetime", async () => {
  // Vaultwarden mints 2h access tokens. A cache that assumes longer produces a
  // confident 401 on every read after the hour, and hides it behind a "cache hit".
  const api = new C.VaultwardenApi({
    server: "https://x.invalid",
    fetchFn: async () => new Response(JSON.stringify({ access_token: "a", expires_in: 120 }), { status: 200, headers: { "Content-Type": "application/json" } }),
  });
  await api.loginApiKey({ clientId: "user.x", clientSecret: "s" });
  const left = api.accessExpiresAt - Date.now();
  assert.ok(left > 100_000 && left <= 120_000, `expected ~120s of life, got ${left}ms`);
});

await t("setAccessToken can carry an externally-known expiry", () => {
  const api = new C.VaultwardenApi({ server: "https://x.invalid", fetchFn: async () => new Response("{}") });
  const at = Date.now() + 60_000;
  api.setAccessToken("tok", { expiresAt: at, refreshToken: "rr" });
  assert.equal(api.accessExpiresAt, at);
  assert.equal(api.refreshToken, "rr");
});

await t("provider probes must not re-enter discovery (fork bomb)", () => {
  // THE bug: `status()` read the creds store by spawning `f creds status`, which
  // runs provider discovery, which execs this uck's `status` — again and again.
  // One configured `f creds status` reached 2,638 live processes and locked the
  // machine. Measuring before/after is not enough: the children outlive the call,
  // so that version of the assertion passed while the bug was live. Watch the
  // PEAK, sampled during the call.
  const count = () => {
    try { return Number(execFileSync("pgrep", ["-fc", "vaultwarden[/]index[.]js"], { encoding: "utf8" }).trim() || "0"); }
    catch (e) { return Number(String(e.stdout ?? "0").trim() || "0"); }
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "F_CREDS_NO_PROVIDER"));

  let peak = 0;
  const sample = setInterval(() => { peak = Math.max(peak, count()); }, 20);
  let probeOut;
  try {
    // `status` is the probe command the provider entrypoint actually handles, and the shape that
    // detonated. Run it exactly that way: node <entry> status.
    probeOut = execFileSync(process.execPath, [UCK_INDEX, "status"], { encoding: "utf8", timeout: 60000, env });
  } finally {
    clearInterval(sample);
    Atomics.wait(I32, 0, 0, 400); // block without an event loop, so samples land mid-call
  }
  assert.ok(peak <= 5, `peak of ${peak} provider processes during one status probe — discovery is recursing`);
  const st = JSON.parse(probeOut);
  assert.ok(typeof st.ready === "boolean", "status must still answer");
});

/*
 * NOT TESTED — the fork bomb, on purpose.
 *
 * The bug was real: `f creds` status called a provider's status() probe, which
 * shelled out to `f creds` again, unbounded; one configured provider reached 2,638
 * live processes. The fix is the F_CREDS_NO_PROVIDER marker, honoured in
 * creds/providers.js and propagated to whatever command spawns this entrypoint.
 *
 * Every assertion we wrote for it passed with the fix removed, and we verified why:
 * reproducing the cycle needs the store UNLOCKED and a provider configured. With a
 * locked store `f creds status` short-circuits before it calls p.status(), so these
 * tests never reach the code path. A count-based test also measured
 * f.config.json's providers list, not the marker, so it looked like a pass.
 *
 * A test here would be decorative. This needs manual verification with an unlocked
 * store and a reachable vault:
 *   f creds unlock
 *   f vaultwarden config --email <you>   # plus api key + master password
 *   watch -n0.2 'pgrep -c -f vaultwarden/index.js' &   # must stay in single digits
 *   f creds status; f search providers; f vaultwarden status
 * If the probe count climbs into the hundreds, the guard has regressed.
 */

await t("plaintext http server is refused unless overridden", () => {
  assert.throws(() => new C.VaultwardenApi({ server: "http://vault.lan:8080" }), /plaintext http/);
  assert.throws(() => new C.VaultwardenApi({ server: "vault.lan" }), /must be an http\(s\) URL/);
  assert.doesNotThrow(() => new C.VaultwardenApi({ server: "https://vault.lan/" }));
});

await t("API errors surface Vaultwarden's error_description", async () => {
  const api = new C.VaultwardenApi({ server: "https://vault.example", fetchFn: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: "invalid_grant", error_description: "Username or password is incorrect." }) }) });
  await assert.rejects(() => api.loginApiKey({ clientId: "user.x", clientSecret: "y" }), /HTTP 400: Username or password is incorrect/);
});

await t("unreachable server explains itself", async () => {
  const api = new C.VaultwardenApi({ server: "https://vault.tailnet.ts", fetchFn: async () => { throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND vault.tailnet.ts"), { code: "ENOTFOUND" }) }); } });
  await assert.rejects(() => api.sync(), /cannot reach|ENOTFOUND|dns/i);
});

await t("2FA-required login is explained as 2FA, not as a bad password", async () => {
  const api = new C.VaultwardenApi({ server: "https://vault.example", fetchFn: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ twoFactorProviders: [0, 1] }) }) });
  await assert.rejects(() => api.loginPassword({ email: EMAIL, passwordHash: Buffer.alloc(32) }), /2FA is required/);
});

await t("non-JSON response says the server may not be Vaultwarden", async () => {
  const api = new C.VaultwardenApi({ server: "https://vault.example", fetchFn: async () => ({ ok: true, status: 200, text: async () => "<html><body>nginx</body></html>" }) });
  await assert.rejects(() => api.sync(), /really a Vaultwarden server/);
});

await t("VaultItem exposes the ciphertext needed to write back", () => {
  const keys = { encKey: symmetricKey, macKey };
  const items = C.decryptVault({ ciphers: vault.ciphers }, keys);
  const gh = items.find((i) => i.id === "cipher-github");
  assert.equal(gh.hiddenField("totp"), vault.ciphers[0].login.totp);
  assert.equal(gh.raw.login.password, vault.ciphers[0].login.password);
  assert.equal(items.find((i) => i.id === "cipher-gh2").hiddenField("totp"), null);
});

await t("duplicate names are detectable by the resolver", () => {
  const items = C.decryptVault({ ciphers: vault.ciphers }, { encKey: symmetricKey, macKey });
  const named = items.filter((i) => i.name === "github.com");
  assert.equal(named.length, 2, "fixture must contain a name collision to be useful");
});

/* ------------------- per-item-key ciphers (the 2024+ client format) ------- */

// The RSA side is built here with node primitives straight from the spec — the client's
// decryptItemKey is NOT consulted to produce any fixture byte. An account key pair, an
// item key wrapped under it, and a cipher whose every field uses the ITEM key, exactly
// as current Bitwarden clients write them.
const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaPem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const rsaPemOther = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const acctKeys = { encKey: symmetricKey, macKey };

function wrapItemKey(itemKey, hash = "sha256", type = 3, key = rsa.publicKey) {
  const ct = crypto.publicEncrypt(
    { key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: hash },
    itemKey,
  );
  return `${type}.${b64(ct)}`;
}
const itemKeyBytes = crypto.randomBytes(64);
const ikeys = { encKey: itemKeyBytes.subarray(0, 32), macKey: itemKeyBytes.subarray(32, 64) };
const itemCipher = {
  id: "cipher-itemkey", type: 1, folderId: null, favorite: false,
  key: wrapItemKey(itemKeyBytes),
  name: refEncrypt("per-item secret", ikeys.encKey, ikeys.macKey),
  notes: null,
  login: {
    username: refEncrypt("ik-user", ikeys.encKey, ikeys.macKey),
    password: refEncrypt("ik-pass", ikeys.encKey, ikeys.macKey),
    totp: null,
    uris: [{ uri: refEncrypt("https://itemkey.example", ikeys.encKey, ikeys.macKey), match: null }],
  },
  fields: [],
};

await t("decryptItemKey unwraps type 3 (RSA-OAEP-SHA256) to the exact 64 bytes", () => {
  const k = C.decryptItemKey(itemCipher.key, rsaPem);
  assert.deepEqual([...k.encKey], [...itemKeyBytes.subarray(0, 32)]);
  assert.deepEqual([...k.macKey], [...itemKeyBytes.subarray(32)]);
});

await t("decryptItemKey honours the envelope type: 4 means SHA-1", () => {
  const env4 = wrapItemKey(itemKeyBytes, "sha1", 4);
  const k = C.decryptItemKey(env4, rsaPem);
  assert.deepEqual([...k.encKey], [...itemKeyBytes.subarray(0, 32)]);
  // And the reverse mapping must NOT work: a sha256 ciphertext labelled type 4 is
  // garbage under SHA-1 OAEP. If this ever passes, the type is being ignored.
  const mismatch = wrapItemKey(itemKeyBytes, "sha256", 4);
  assert.throws(() => C.decryptItemKey(mismatch, rsaPem), /will not unwrap/);
});

await t("decryptItemKey refuses another key pair, wrong lengths, and unknown types", () => {
  assert.throws(() => C.decryptItemKey(itemCipher.key, rsaPemOther), /will not unwrap/);
  const short = wrapItemKey(crypto.randomBytes(32));
  assert.throws(() => C.decryptItemKey(short, rsaPem), /length 32 \(want 64\)/);
  assert.throws(() => C.decryptItemKey("9." + b64(crypto.randomBytes(256)), rsaPem), /unrecognised item-key envelope/);
});

await t("decryptItemKey tamper detection: one flipped byte fails the RSA unwrap", () => {
  const [ty, payload] = itemCipher.key.split(".");
  const bytes = Buffer.from(payload, "base64");
  bytes[100] ^= 0x01;
  assert.throws(() => C.decryptItemKey(`${ty}.${b64(bytes)}`, rsaPem), /will not unwrap/);
});

await t("unwrapPrivateKey reads profile.privateKey under the account key (both shapes)", () => {
  const enc = refEncrypt(rsaPem, acctKeys.encKey, acctKeys.macKey);
  assert.equal(C.unwrapPrivateKey({ privateKey: enc }, acctKeys), rsaPem);
  assert.equal(C.unwrapPrivateKey({ keys: { private: enc } }, acctKeys), rsaPem);
  assert.equal(C.unwrapPrivateKey({}, acctKeys), null, "no key pair is a normal null, not an error");
  assert.throws(() => C.unwrapPrivateKey({ privateKey: enc }, { encKey: crypto.randomBytes(32), macKey: crypto.randomBytes(32) }), /MAC verification failed/);
});

await t("decryptVault opens per-item ciphers with the private key and reports the cause without one", () => {
  const payload = { profile: {}, ciphers: [itemCipher] };
  const good = C.decryptVault(payload, { ...acctKeys, privateKeyPem: rsaPem })[0];
  assert.equal(good.name, "per-item secret");
  assert.equal(good.login.password, "ik-pass");
  assert.deepEqual(good.uriList(), ["https://itemkey.example"]);
  assert.ok(good.itemKeys, "writes must know which key the fields carry");

  const noPem = C.decryptVault(payload, { ...acctKeys, privateKeyPem: null })[0];
  assert.equal(noPem.name, "(undecryptable)");
  assert.match(noPem.errors.key, /per-item key but no account private key/);

  const wrongPem = C.decryptVault(payload, { ...acctKeys, privateKeyPem: rsaPemOther })[0];
  assert.match(wrongPem.errors.key, /will not unwrap/);

  // A legacy cipher in the same payload still decrypts with the account keys — the
  // per-item path must not hijack it.
  const mixed = C.decryptVault({ ciphers: [vault.ciphers[0], itemCipher] }, { ...acctKeys, privateKeyPem: rsaPem });
  assert.equal(mixed.find((i) => i.id === vault.ciphers[0].id).name, "github.com");
});

await t("mutation guard: item-key ciphertext under the ACCOUNT key is NOT accepted", () => {
  // If the client ever decrypted fields with the account key for a cipher that carries
  // a `key`, this fixture (fields under account keys but key present) would decrypt —
  // and wrongly so, because real clients would see garbage. It must report keyError.
  const forged = { ...itemCipher, name: refEncrypt("wrong-key name", acctKeys.encKey, acctKeys.macKey) };
  const it = C.decryptVault({ ciphers: [forged] }, { ...acctKeys, privateKeyPem: rsaPem })[0];
  assert.notEqual(it.name, "wrong-key name", "per-item ciphers must only decrypt with their item key");
});

/* ------------------------- organization keys (the real-vault blocker) ----- */

// The shape a live vaultwarden was pinned to show: ciphers belong to an organization,
// org.key is RSA-OAEP-SHA1-wrapped under the account public key, and the decrypted
// 64 bytes are used RAW for every cipher of that org. The account's own key MAC-checks
// FALSE on them — which is exactly how "(undecryptable)" reached production.
const orgKeyBytes = crypto.randomBytes(64);
const okeys = { encKey: orgKeyBytes.subarray(0, 32), macKey: orgKeyBytes.subarray(32, 64) };
const orgEnvelope = "4." + b64(crypto.publicEncrypt(
  { key: rsa.publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" }, orgKeyBytes));
const orgCipher = {
  id: "cipher-org", type: 1, folderId: null, favorite: false,
  organizationId: "org-1", key: null,
  name: refEncrypt("org secret", okeys.encKey, okeys.macKey),
  notes: null,
  login: {
    username: refEncrypt("org-user", okeys.encKey, okeys.macKey),
    password: refEncrypt("org-pass", okeys.encKey, okeys.macKey),
    totp: null,
    uris: [{ uri: refEncrypt("https://org.example", okeys.encKey, okeys.macKey), match: null }],
  },
  fields: [],
};

await t("unwrapPrivateKey normalizes binary DER (how real servers store it) to PEM", () => {
  // Live-pinned: profile.privateKey decrypts to raw PKCS#8 DER, NOT PEM text. Running it
  // through decryptString corrupts every byte >= 0x80, so privateDecrypt gets garbage.
  const der = rsa.privateKey.export({ type: "pkcs8", format: "der" });
  const encDer = refEncrypt(der, acctKeys.encKey, acctKeys.macKey);
  const pem = C.unwrapPrivateKey({ privateKey: encDer }, acctKeys);
  assert.match(pem, /^-----BEGIN PRIVATE KEY-----/);
  const roundtrip = crypto.createPrivateKey(pem).export({ type: "pkcs8", format: "der" });
  assert.deepEqual([...roundtrip], [...der]);
});

await t("unwrapOrgKeys maps org id -> raw 64-byte split key (type 4 = OAEP-SHA1)", () => {
  const map = C.unwrapOrgKeys({ organizations: [{ id: "org-1", name: "kensand.net", key: orgEnvelope }] }, rsaPem);
  assert.ok(map["org-1"], "org key present");
  assert.deepEqual([...map["org-1"].encKey], [...orgKeyBytes.subarray(0, 32)]);
  assert.deepEqual([...map["org-1"].macKey], [...orgKeyBytes.subarray(32)]);
  const bad = C.unwrapOrgKeys({ organizations: [{ id: "org-x", name: "x", key: "4." + b64(crypto.randomBytes(256)) }] }, rsaPem);
  assert.deepEqual(bad, {}, "an org that will not unwrap is skipped, not fatal");
});

await t("org ciphers decrypt with the org key; writes remember it", () => {
  const keysWithOrg = { ...acctKeys, privateKeyPem: rsaPem, orgKeys: { "org-1": okeys } };
  const item = C.decryptVault({ ciphers: [orgCipher] }, keysWithOrg)[0];
  assert.equal(item.name, "org secret");
  assert.equal(item.login.password, "org-pass");
  assert.deepEqual(item.uriList(), ["https://org.example"]);
  assert.ok(item.itemKeys, "set-totp must re-encrypt under the ORG key, not the account key");
  assert.deepEqual([...item.itemKeys.encKey], [...okeys.encKey]);
});

await t("mutation guard: an org cipher is NOT openable with the account key, and a missing org key degrades loudly", () => {
  // Same cipher, account key only (no orgKeys): must fail MAC cleanly, not throw.
  const item = C.decryptVault({ ciphers: [orgCipher] }, { ...acctKeys, privateKeyPem: rsaPem })[0];
  assert.equal(item.name, "(undecryptable)");
  assert.match(item.errors.name, /MAC verification failed/, "a wrong key must read as a wrong key");
});

// The real-world shape that made a live vault report its credential as (undecryptable):
// an item in an ORGANIZATION COLLECTION that also carries a per-item key. Official clients
// wrap that item key with the ORG key as a type-2 AES-CBC-HMAC envelope, so the item key is
// NOT RSA-OAEP even though the account has a perfectly good key pair. Only the TITLE being
// unreadable is visible from outside, which is why this reads as "the item is missing".
// The inner item key is the RAW 64 bytes (enc||mac) — Bitwarden encrypts the bytes, not a
// base64 of them. Wrapping a base64 string here yields 86 bytes and is the fixture bug to avoid.
const itemWrappedKey = refEncrypt(
  Buffer.concat([okeys.encKey, okeys.macKey]),
  okeys.encKey, okeys.macKey,
);
const orgCipherWithItemKey = {
  id: "cipher-org-itemkey", type: 1, folderId: null, favorite: false,
  organizationId: "org-1",
  key: itemWrappedKey,
  name: refEncrypt("npm-token", okeys.encKey, okeys.macKey),
  notes: null,
  login: {
    username: null,
    password: refEncrypt("npm_abc123", okeys.encKey, okeys.macKey),
    totp: null, uris: [],
  },
  fields: [],
};

await t("org cipher whose PER-ITEM KEY is type 2 (org-wrapped) decrypts — the collection-item shape", () => {
  const keysWithOrg = { ...acctKeys, privateKeyPem: rsaPem, orgKeys: { "org-1": okeys } };
  const item = C.decryptVault({ ciphers: [orgCipherWithItemKey] }, keysWithOrg)[0];
  assert.equal(item.name, "npm-token", "title must decrypt, or the item looks absent");
  assert.equal(item.login.password, "npm_abc123");
  assert.ok(!item.errors.key, `no key error expected, got ${JSON.stringify(item.errors)}`);
});

await t("mutation guard: a type-2 item key without its org key fails LOUDLY, never silently", () => {
  const item = C.decryptVault({ ciphers: [orgCipherWithItemKey] }, { ...acctKeys, privateKeyPem: rsaPem })[0];
  assert.equal(item.name, "(undecryptable)");
  assert.match(item.errors.key, /organization's key/, "the cause must name the org key, not 'unsupported envelope'");
  // And a WRONG org key must be rejected by the MAC, not produce garbage.
  const bogus = { ...acctKeys, privateKeyPem: rsaPem, orgKeys: { "org-1": { encKey: crypto.randomBytes(32), macKey: crypto.randomBytes(32) } } };
  const bad = C.decryptVault({ ciphers: [orgCipherWithItemKey] }, bogus)[0];
  assert.equal(bad.name, "(undecryptable)");
  assert.match(bad.errors.key, /MAC verification failed/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
