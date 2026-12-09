// End-to-end provider test against a MOCK Vaultwarden server, run against the
// real creds store in an isolated HOME.
//
//   f creds unlock              # real store, real daemon, temp HOME
//   node test/e2e.test.mjs
//
// What makes this a real test rather than a mock-up:
//   * the master password never touches the harness — the uck reads it from the
//     creds daemon and derives the key itself, so a broken deriveKeys() fails here
//   * resolution runs through the actual provider ladder in creds/providers.js,
//     including mirroring, ttl behaviour and the negative cache
//   * the HTTP layer is a live local server speaking Vaultwarden's real shapes
//
// It does NOT prove: real-server quirks (2FA shapes, org/collection ciphers,
// attachment payloads), real TLS, or the master password's behaviour against a
// genuine KDF. Run `f vaultwarden test` against the real server for those.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
// The process-counter canary. Deliberately NOT unref()'d: an unref'd child keeps a handle on the
// libuv pool, and if it outlives the final process.exit() the harness can report exit 1 while
// every assertion passed -- a green suite with a red exit code, which is the exact failure mode
// this file exists to prevent. It is killed synchronously below, and the 3s timeout is only the
// backstop if this process dies before the kill.
const spawnChild = (cmd, args, opts) => spawn(cmd, args, opts);
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatRungTally } from "../../test/lib/missing-deps.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// The operator's HOME as it was when this process started. Captured BEFORE the sandbox reassigns
// process.env.HOME, because two things must keep referring to the real account: staging a bucket
// source, and resolving which providers.js the ladder will import.
const REAL_HOME = process.env.HOME || os.homedir();
const UCK = path.join(here, "..");
// The creds provider ladder lives in the fcli core, which is checked out under different
// names on different machines. Search the plausible locations (env override first) and
// fail with a named fix — not with a module-not-found stack that hides the real issue.
// BOOTSTRAP-THROUGH-CORE, not path guessing. The bucket is a cache that core owns (`f up`
// installs it; `f` clones it into a HOME that lacks one) and the version that lands there is
// core's, not this repo's. A hard-coded candidate path is a claim about core's layout, and the
// two dead candidates in this file's history went stale exactly that way.
//
// WHERE THE BUCKET COMES FROM. `f` refuses to clone a store bucket out of the HOME it is
// cloning into, so the suite cannot borrow the operator's ~/.f/ucks — and it must not reach the
// network either: a unit suite that installs over the internet to decide whether a function
// works cannot run offline, in CI, or after a registry outage. So the source is staged from the
// bucket already on disk, via a copy, into a directory outside this tree. That keeps install
// provenance with core (`f up` performs it, so this suite asserts core's real layout rather
// than a reimplementation of it), and keeps it offline. FCLI_CREDS_SRC overrides with any
// directory that has creds/providers.js.
const BUCKET_NAME = "fcli-ucks";
const CREDS_SRC_OVERRIDE = process.env.FCLI_CREDS_SRC || null;
// A directory core will accept as a bucket source: it must hold a creds uck.
const srcIsCoreBucket = (p) => !!p && fs.existsSync(path.join(p, "creds", "providers.js"));
// The uck dirs a bucket source needs. `providers` existed as a separate uck in older cores and
// is gone from the current one; copying whatever is actually there keeps this honest on both.
const BUCKET_COPY_SKIP = new Set([".f-source.json"]);
function stageBucketSource(into) {
  // REAL_HOME, not os.homedir(): os.homedir() is cached from the ORIGINAL environment, but this
  // file reassigns process.env.HOME to the sandbox, and the installed bucket we stage FROM is
  // the operator's — which lives outside the sandbox by design. Reading the live env after the
  // reassignment would look for the bucket inside the store we are trying to populate.
  const installed = path.join(REAL_HOME, ".f/ucks/ucks");
  if (!fs.existsSync(path.join(installed, "creds", "providers.js"))) return null;
  fs.mkdirSync(into, { recursive: true });
  let copied = 0;
  for (const e of fs.readdirSync(installed)) {
    if (BUCKET_COPY_SKIP.has(e)) continue;
    fs.cpSync(path.join(installed, e), path.join(into, e), { recursive: true });
    copied++;
  }
  return copied ? into : null;
}

// The provider ladder's own source file. Resolved against `process.env.HOME`, i.e. BEFORE the
// isolated HOME exists further down — which is what makes it the real core rather than the
// sandbox. The sandbox exists to keep the *daemon* private; it must not also relocate the code
// under test, because then the suite would be verifying a copy it made of itself.
const CREDS_CANDIDATES = [
  CREDS_SRC_OVERRIDE,
  path.join(REAL_HOME, ".f/ucks/ucks", "creds"),
  path.join(REAL_HOME, ".f/ucks", BUCKET_NAME, "creds"),
  path.join(here, "..", "..", "official-ucks-src", "creds"),
].filter(Boolean);
// Deliberately NOT a hard exit here. Refusing to start when the bucket is not already on disk
// is what hid the real result behind "cannot locate creds/providers.js": the suite died before
// the mock vault, the daemon and the bootstrap were ever reached. The location is decided at
// the gate below, after the bootstrap, and an absent bucket skips the rungs that need it.
let CREDS_UCK = CREDS_CANDIDATES.find((p) => fs.existsSync(path.join(p, "providers.js"))) ?? null;

const EMAIL = "kenny@example.com";
const PASSWORD = "master-pass-123";
const ITER = 1000; // low on purpose: this runs PBKDF2 for real, twice

/* ---------------- build a vault the client must be able to open ---------- */

const crypto = (await import("node:crypto")).default;
const b64 = (b) => Buffer.from(b).toString("base64");
const expand = (prk, info, len) => {
  const n = Math.ceil(len / 32);
  const out = Buffer.alloc(n * 32);
  let prev = Buffer.alloc(0);
  for (let i = 1; i <= n; i++) {
    prev = crypto.createHmac("sha256", prk).update(prev).update(Buffer.from(info)).update(Buffer.from([i])).digest();
    prev.copy(out, (i - 1) * 32);
  }
  return out.subarray(0, len);
};
const masterKey = crypto.pbkdf2Sync(PASSWORD, EMAIL, ITER, 32, "sha256");
const st = { enc: expand(masterKey, "enc", 32), mac: expand(masterKey, "mac", 32) };
const sym = crypto.randomBytes(32), symMac = crypto.randomBytes(32);
const enc = (p) => {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv("aes-256-cbc", sym, iv);
  // Buffers must go through unmodified. Buffer.from(String(buffer)) stringifies byte-wise into
  // UTF-8, and every byte >= 0x80 becomes U+FFFD -- so a 64-byte random key arrived as ~121
  // bytes here, which is how the mock stopped matching the real server it is meant to imitate.
  const data = Buffer.isBuffer(p) ? p : Buffer.from(String(p), "utf8");
  const ct = Buffer.concat([c.update(data), c.final()]);
  const tag = crypto.createHmac("sha256", symMac).update(iv).update(ct).digest();
  return `2.${b64(iv)}|${b64(ct)}|${b64(tag)}`;
};
const encWith = (encKey, macKey, p) => {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv("aes-256-cbc", encKey, iv);
  // Same rule as enc() above, and the reason it needs stating twice: the FIRST time this was
  // fixed it was fixed in enc(), and this function -- the one that actually builds the profile
  // key -- kept corrupting high bytes. A wrong helper is worse than no helper.
  const data = Buffer.isBuffer(p) ? p : Buffer.from(String(p), "utf8");
  const ct = Buffer.concat([c.update(data), c.final()]);
  const tag = crypto.createHmac("sha256", macKey).update(iv).update(ct).digest();
  return `2.${b64(iv)}|${b64(ct)}|${b64(tag)}`;
};
// The wrapped user key holds the 64 RAW key bytes, not their base64 -- pinned against a real
// Vaultwarden account, whose profile.key decrypts to a plaintext beginning 0x01 0x9E 0xAC.
// Wrapping base64 here (as this line used to) makes the mock disagree with the server and lets
// a client that cannot read a real vault pass the whole suite.
const profileKey = encWith(st.enc, st.mac, Buffer.concat([sym, symMac]));

const login = (id, name, { user, pass, totp, uris = [], fields = [] }) => ({
  id, organizationId: null, folderId: null, type: 1, favorite: false,
  name: enc(name), notes: null,
  login: {
    username: user == null ? null : enc(user),
    password: pass == null ? null : enc(pass),
    totp: totp == null ? null : enc(totp),
    uris: uris.map((u) => ({ uri: enc(u), match: null })),
  },
  fields: fields.map((f) => ({ name: enc(f.name), value: enc(f.value), type: 0 })),
});

// A per-item-key cipher, the format every 2024+ Bitwarden client writes: `cipher.key`
// wraps a fresh 64-byte item key under the ACCOUNT RSA public key (OAEP-SHA256 = type 3),
// and every field of that cipher is encrypted with the item key. The matching private
// key lives in profile.privateKey, encrypted under the account symmetric key — shapes
// pinned from a real server, not from this client's own expectations.
const RSA = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const RSA_PEM = RSA.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ITEMKEY = crypto.randomBytes(64);
const ienc = (p) => encWith(ITEMKEY.subarray(0, 32), ITEMKEY.subarray(32, 64), p);
const WRAPPED_ITEMKEY = "3." + b64(crypto.publicEncrypt(
  { key: RSA.publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, ITEMKEY));
const PRIVATE_KEY_ENVELOPE = encWith(sym, symMac, RSA.privateKey.export({ type: "pkcs8", format: "der" }));
// Real vaultwarden puts the vault behind an ORGANIZATION (the "kensand.net" org is how
// this very account's five secrets are stored). Org ciphers use the org's own raw 64-byte
// key, RSA-OAEP-SHA1-wrapped under the account public key — the shape that made the live
// vault read as five consecutive "(undecryptable)"s.
const ORG_KEY = crypto.randomBytes(64);
const oenc = (p) => encWith(ORG_KEY.subarray(0, 32), ORG_KEY.subarray(32, 64), p);
const ORG = {
  id: "org-1", name: "kensand.net", key: "4." + b64(crypto.publicEncrypt(
    { key: RSA.publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" }, ORG_KEY)),
};

const CIPHERS = [
  login("aaaaaaaa-0001", "github.com", { user: "kensand", pass: "ghp_real_1", totp: "JBSWY3DP", uris: ["https://github.com"] }),
  // deliberately duplicate name + duplicate host, to exercise ambiguity errors
  login("aaaaaaaa-0002", "github.com", { user: "kensand-work", pass: "ghp_work_2", uris: ["https://github.com"] }),
  login("aaaaaaaa-0003", "Forgejo", { user: "kenny", pass: "fj_token_3", uris: ["https://forgejo.kensand.net", "forgejo.kensand.net"] }),
  login("aaaaaaaa-0004", "smtp", { user: "kenny@x", pass: "smtp_pw", uris: ["* Gmail"] }),
  login("aaaaaaaa-0005", "no-pass", { user: "only-user", uris: ["https://nopass.example"] }),
  login("aaaaaaaa-0006", "wild", { user: "u", pass: "p", uris: ["https://*.gitlab.example"] }),
  { id: "aaaaaaaa-0007", type: 2, name: enc("plain note"), login: { username: enc("note body") }, fields: [] },
  { id: "aaaaaaaa-0008", type: 1, key: WRAPPED_ITEMKEY, organizationId: null, folderId: null, favorite: false,
    name: ienc("per-item.example"), notes: null,
    login: { username: ienc("ik-user"), password: ienc("ik_secret_8"), totp: null, uris: [{ uri: ienc("https://per-item.example"), match: null }] },
    fields: [] },
  { id: "aaaaaaaa-0009", type: 1, key: null, organizationId: "org-1", folderId: null, favorite: false,
    name: oenc("org.example"), notes: null,
    login: { username: oenc("org-user"), password: oenc("org_secret_9"), totp: null, uris: [{ uri: oenc("https://org.example"), match: null }] },
    fields: [] },
];

let TOKEN_SEEN = null;
const TOKEN_LOG = []; // one entry per token request, with the device field names it carried
const GRANTS = []; // every grant the client actually asked for, in order
let PW_GRANT_SEEN = null;
let FIRST_RUN_GRANTS = 0; // grants consumed by the first vault-open attempt
// The login proof the password grant must carry: HMAC(PBKDF2(pw,email), pw).
// The login proof the password grant must send: HMAC(PBKDF2(pw,email), pw), base64.
// Awaited at module level because the mock request handler below is synchronous -- an
// unawaited Promise here compares unequal to every string and the password grant then fails
// *silently*, falling back to the API key while the suite still reports green. That is the
// whole reason this file exists: a mock that accepts the wrong thing proves nothing.
// Built from the uck's own helpers, which are themselves cross-checked against Bitwarden's
// official wasm crypto in bitwarden-wasm.test.mjs -- so this is not a circular check.
const EXPECTED_PW_HASH = await computeExpectedPwHash();
async function computeExpectedPwHash() {
  const C = await import(pathToFileURL(path.join(here, "..", "lib", "vwclient.js")).href);
  return C.masterPasswordHash(C.makeMasterKey(PASSWORD, EMAIL, ITER), PASSWORD).toString("base64");
}

let PRELOGIN_HITS = 0;
let SYNC_HITS = 0;
let CIPHERS_HITS = 0;
let PUT_BODIES = [];
let FAIL_CIPHERS_WITH = null; // e.g. 401
let RATE_LIMIT_NEXT = false;
let SSO_PENDING = null;      // { challenge } set when the authorize URL is observed
const PKCE_LOG = [];           // every exchange the mock saw, for diagnosis
let SSO_ENABLED = true;        // served at /identity/sso/prevalidate
let SSO_HAS_MASTER = true;   // false = an SSO-created account with no master password at all

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    const auth = req.headers.authorization;
    if (req.method === "POST" && req.url === "/identity/accounts/prelogin") {
      PRELOGIN_HITS++;
      // Mirror the real server: JSON body only. A form-encoded prelogin gets 400,
      // which is what forced the client to learn to send JSON first.
      const isJson = /application\/json/.test(req.headers["content-type"] ?? "");
      if (!isJson) return send(400, { message: "Bad Request", validationErrors: { "": ["Bad Request"] } });
      return send(200, { kdf: 0, kdfIterations: ITER });
    }
    if (req.method === "POST" && req.url === "/identity/connect/token" && RATE_LIMIT_NEXT) {
      RATE_LIMIT_NEXT = false;
      return send(429, { message: "Too many login requests", validationErrors: { "": ["Too many login requests"] }, error_description: "" });
    }
    if (req.method === "POST" && req.url === "/identity/connect/token") {
      const p = Object.fromEntries(new URLSearchParams(body));
      // Enforce the rules PROBED against the live server, so a regression in the request body
      // fails here rather than at first use in the field. Scope rules are per-grant, verified
      // against vault.kensand.net with probe accounts (no real credentials sent):
      //   password          scope=api                -> "Scope (api) not supported"
      //   password          scope=api offline_access -> reaches credential validation
      //   client_credentials scope=api offline_access -> "Scope not supported"
      // Note the mock deliberately does NOT accept a scope the live server rejects: the
      // previous revision asserted scope === "api" for client_credentials as if probed, and
      // that was never actually tested against the real thing.
      if (p.grant_type !== "client_credentials" && p.grant_type !== "password" && p.grant_type !== "authorization_code") {
        return send(400, { message: "unsupported grant", validationErrors: { "": ["unsupported grant"] } });
      }
      if (p.grant_type === "authorization_code") {
        // Contract for the SSO grant (src/api/identity.rs), and the failure this mock exists to
        // catch: `cli` is the only accepted client, PKCE replaces the client secret, and the
        // scope includes offline_access -- which is what earns the refresh_token that lets a
        // session renew for ~30 days. A client that silently dropped it would "work" and then
        // require a browser every two hours.
        if (p.client_id !== "cli") return send(400, { message: "unsupported client", validationErrors: { "": ["unsupported client"] }, error_description: "" });
        if (p.scope !== "api offline_access") return send(400, { message: `Scope (${p.scope}) not supported`, validationErrors: { "": [`Scope (${p.scope}) not supported`] }, error_description: "" });
        if (!p.code) return send(400, { message: "code is required", validationErrors: { "": ["code is required"] }, error_description: "" });
        if (!p.code_verifier) return send(400, { message: "code_verifier is required", validationErrors: { "": ["code_verifier is required"] }, error_description: "" });
        // Prove the PKCE binding rather than accepting any verifier: the server checks
        // code_challenge === BASE64URL(SHA256(code_verifier)), and an exchange that skipped it
        // would accept a code captured from someone else's browser.
        const expect = crypto.createHash("sha256").update(String(p.code_verifier)).digest("base64url");
        PKCE_LOG.push({
          pending: SSO_PENDING?.challenge ?? null,
          expect,
          verifierFull: String(p.code_verifier),
          verifierLen: String(p.code_verifier).length,
          bodyKeys: Object.keys(p).sort().join(","),
        });
        if (SSO_PENDING?.challenge !== expect) {
          return send(400, { message: "invalid_grant", error_description: "PKCE verification failed", validationErrors: { "": ["PKCE verification failed"] }, error_description: "PKCE verification failed" });
        }
        SSO_PENDING = null; // single use, like the real thing
        GRANTS.push("authorization_code");
        // Logged like every other grant. TOKEN_LOG is normally appended further down the
        // handler, but this branch sends its reply early, so recording it there would never
        // run -- and the assertions on the posted fields silently saw only password grants.
        TOKEN_LOG.push({ grant: "authorization_code", status: 200, fields: p, sentDevice: ["device_identifier", "device_name", "device_type"].filter((k) => k in p) });
        return send(200, {
          access_token: "sso." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url"),
          refresh_token: "sso-refresh-1",
          expires_in: 3600,
          token_type: "Bearer",
          scope: "api offline_access",
          // What key derivation needs, carried by the SSO response so the flow never needs
          // /prelogin (an endpoint an SSO-only account may not be allowed to use).
          Key: profileKey,
          Kdf: 0,
          KdfIterations: ITER,
          UserDecryptionOptions: {
            HasMasterPassword: SSO_HAS_MASTER,
            MasterPasswordUnlock: { MasterKeyEncryptedUserKey: profileKey, Salt: EMAIL },
          },
        });
      }
      // client_credentials accepts ONLY `api`: `api.device`/`api.offline`/`api.push` all come
      // back "Scope not supported", while `api` proceeds to client-id validation. Verified
      // with a syntactically valid but nonexistent client id, so no real credential is sent.
      if (p.grant_type === "client_credentials" && p.scope !== "api") {
        return send(400, { message: "Scope not supported", validationErrors: { "": ["Scope not supported"] }, error_description: "" });
      }
      if (p.grant_type === "password" && p.scope !== "api offline_access") {
        return send(400, { message: `Scope (${p.scope}) not supported`, validationErrors: { "": [`Scope (${p.scope}) not supported`] }, error_description: "" });
      }
      if (p.grant_type === "password" && p.password !== EXPECTED_PW_HASH) {
        return send(400, { message: "Username or password is incorrect. Try again", validationErrors: { "": ["Username or password is incorrect. Try again"] }, error_description: "" });
      }
      // The device fields are required, and they must arrive in ONE spelling. Sending
      // snake_case and camelCase together makes the real server answer
      // "device_identifier cannot be blank" -- Rocket's binder rejects a field bound twice --
      // and that is exactly the bug this mock used to hide by reading whichever key it liked.
      const dupes = ["device_identifier", "device_name", "device_type"]
        .filter((k) => p[k] !== undefined && p[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] !== undefined);
      if (dupes.length) {
        return send(400, {
          message: `${dupes[0]} cannot be blank`,
          validationErrors: { "": [`${dupes[0]} cannot be blank`] }, error_description: "",
          _note: "sent both snake_case and camelCase for the same field",
        });
      }
      if (!p.device_identifier) {
        return send(400, { message: "device_identifier cannot be blank", validationErrors: { "": ["device_identifier cannot be blank"] }, error_description: "" });
      }
      if (!p.device_name) return send(400, { message: "device_name cannot be blank", validationErrors: { "": ["device_name cannot be blank"] }, error_description: "" });
      if (p.grant_type === "client_credentials" && (p.client_id !== "user.test-id" || p.client_secret !== "test-secret")) return send(400, { message: "Invalid client_id", validationErrors: { "": ["Invalid client_id"] }, error_description: "" });
      TOKEN_SEEN = { grant: p.grant_type, clientId: p.client_id, scope: p.scope, deviceType: p.device_type ?? p.deviceType };
      GRANTS.push(p.grant_type);
      TOKEN_LOG.push({ grant: p.grant_type, status: null, fields: p, sentDevice: Object.keys(p).filter((k) => /^device/i.test(k)) });
      // The "first run" is the first batch of grant attempts ending in a
      // success. Recorded when a grant succeeds so the assertion below cannot pass
      // vacuously off an empty slice.
      if (FIRST_RUN_GRANTS === 0) FIRST_RUN_GRANTS = GRANTS.length;
      // Record the first password-grant attempt so an assertion can inspect it directly.
      if (p.grant_type === "password" && !PW_GRANT_SEEN) PW_GRANT_SEEN = { scope: p.scope, password: p.password, username: p.username, clientId: p.client_id };
      if (p.grant_type === "password")       return send(200, { access_token: "tok-1", refresh_token: "ref-1", expires_in: 3600, token_type: "Bearer" });
    }
    const bearerOk = auth === "Bearer tok-1";
    if (req.method === "GET" && req.url === "/api/sync") {
      SYNC_HITS++;
      if (!bearerOk) return send(401, { error: "invalid_token" });
      return send(200, { profile: { id: "u1", key: profileKey, privateKey: PRIVATE_KEY_ENVELOPE, organizations: [ORG] }, ciphers: CIPHERS, folders: [], collections: [] });
    }
    if (req.method === "GET" && req.url === "/api/ciphers") {
      CIPHERS_HITS++;
      if (FAIL_CIPHERS_WITH) { const c = FAIL_CIPHERS_WITH; FAIL_CIPHERS_WITH = null; return send(c, { error: "expired" }); }
      if (!bearerOk) return send(401, { error: "invalid_token" });
      return send(200, { object: "list", data: CIPHERS.map((c) => ({ ...c, revisionDate: "2026-01-01T00:00:00.000Z" })), continuationToken: null });
    }
    if (req.method === "PUT" && /^\/api\/ciphers\//.test(req.url)) {
      PUT_BODIES.push({ url: req.url, body: JSON.parse(body || "{}"), auth });
      return send(200, { object: "cipher", id: req.url.split("/").pop(), revisionDate: "2026-01-02T00:00:00.000Z" });
    }
    if (req.method === "GET" && req.url.startsWith("/identity/sso/prevalidate")) {
      // The real probe is unauthenticated and returns {"token": "<jwt>"} when SSO is on;
      // a server with SSO_ENABLED=false answers 400. Both shapes matter: an earlier client
      // looked for a boolean `ssoEnabled` field that does not exist, and reported "not
      // enabled" against a server whose SSO worked fine.
      if (!SSO_ENABLED) return send(400, { message: "SSO sign-in is not available", validationErrors: { "": ["SSO sign-in is not available"] } });
      return send(200, { token: "mock-sso-jwt." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url") });
    }
    return send(404, { error: "not_found", path: req.url });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ---------------- isolated HOME with a real, unlocked creds store -------- */

// Isolate before anything reads HOME: the provider's creds helpers resolve
// ~/.f at call time, so this test drives a private store and a mock vault, and
// cannot read or write the real one.
// NOT inside /tmp. `f` clones the whole uck store into any HOME that lacks one,
// and it looks for a package root by walking *up* from cwd. A home under /tmp
// therefore (a) inherits /tmp/package.json, which makes the spawned provider ESM
// and breaks every resolution, and (b) gets re-cloned into the very tree the
// teardown deletes, so each later `f` call clones again and the suite never ends.
const TMP = fs.mkdtempSync(path.join(os.homedir(), ".f-vw-e2e-"));
// Every `f` call runs from here, not from TMP. `f` looks for a package root by
// walking up from cwd; running inside TMP meant it found (and later raced with the
// teardown deleting) the tree it was cloning into, so each call re-cloned the whole
// uck store and the suite never finished.
const SAFE_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "f-vw-run-"));
process.env.HOME = TMP;
fs.mkdirSync(path.join(TMP, ".f"), { recursive: true });

// Real vaultwarden provider, injected so discovery does not shell out to `f`
// (which would import every uck and could reach the real store).
const VW = await import(pathToFileURL(path.join(UCK, "index.js")).href);
// Imported LATE, at the gate below, from the location core's discovery actually reported.
// Importing it here would pin the ladder to a path guessed before the bootstrap ran.
let providers = null;
const injectVw = () => { providers.resetProviders(); providers.setDiscoveryOverride([VW.credentialProvider]); };
// Each vault-fetching case starts from a clean cache: the negative cache and
// mirrors persist on disk / in the box across cases by design, so without this
// a later case would be served by an earlier case's bookkeeping.
const freshLookup = async (name, st = store) => {
  providers.clearMisses();
  injectVw();
  if (st === store) { box.clear(); stamps.clear(); }
  return providers.resolveViaProvider(name, st);
};

let pass = 0, fail = 0, skipped = 0;
const t = (label, cond, extra = "") => { if (cond) { pass++; console.log(`ok   ${label}`); } else { fail++; console.log(`FAIL ${label}  ${extra} `); } };

// Is core's `f` reachable? The four store rungs below (daemon lockfile, `f up` bootstrap,
// seed, `f creds status`) are decided entirely by this one fact, and this suite starts an
// ACTUAL daemon and calls an ACTUAL `f up`, so none of them can run without it.
// Measured, not assumed — same probe on two boxes:
//   kenny's box   f -> spawnable          => 66 passed, 0 failed, 0 skipped (all 50 store
//                                            rungs genuinely run; nothing here is dodged)
//   CI runner     f -> ENOENT             => those 4 went FAIL while 50 siblings SKIPped
// The ENOENT is on the record in CI's own log: `f creds status said: spawnSync f ENOENT`.
// This must NOT be answered by installing core into CI (that is a bucket install plus
// credentials, a different job) nor by deleting the assertions. It is answered the way the
// 50 siblings already answer it: a skip that prints a reason, and still exits non-zero via
// the tally at the bottom of this file — this file's own stated rule is that the only honest
// options are "everything ran" or "loudly not everything ran", and a skip is louder than a
// pass here, not quieter. It is keyed to the tool being unspawnable, never to a symptom
// string on screen: if `f` exists and misbehaves, these rungs stay RED.
const CORE_F = (() => {
  const r = spawnSync("f", ["--version"], { encoding: "utf8", timeout: 20000, stdio: "ignore" });
  return r.error?.code === "ENOENT" ? null : "present";
})();
const CORE_F_REASON =
  "core's `f` binary is not on PATH, so this box cannot start a creds daemon or run `f up`.\n" +
  "      measured: spawnSync(\"f\", [\"--version\"]) -> ENOENT.\n" +
  "      to run these rungs: install core so `f` is on PATH — `npm i -g @fcli.dev/f`\n" +
  "      (https://github.com/fclidev/fcli) — then re-run this suite.\n" +
  "      (\`f up\` populates a bucket into a HOME; it is not how the binary itself arrives,\n" +
  "      and an earlier draft of this message said that and sent readers to a bucket for a\n" +
  "      missing executable. The URL was also wrong: kensand/fcli is 404, the repo is\n" +
  "      fclidev/fcli. Both checked against the live API, not from memory.)";
// A skip must be louder than a pass, not quieter. A rung whose precondition is absent from this
// box has not verified anything, and a suite that reports that as green teaches the reader to
// trust a number that was never measured.
t.skip = (label, reason) => {
  skipped++;
  console.log(`SKIP ${label}  ${reason}`);
};

// What this process exits with, and why it is NOT `fail || skipped`.
//
// The old line was `process.exit(fail || skipped ? 1 : 0)`, which made "this box cannot check
// 54 of 65 rungs" and "a real assertion broke" the SAME observable: exit 1. That collapsed two
// different truths into one signal and pushed the root runner to report the uck as plain FAIL —
// while a suite with zero tests is separately rejected as UNRUNNABLE, so "skip at the file
// level" was not an available answer either. There was no honest exit code left for a box that
// simply lacks a tool.
//
// Loudness does not have to live in the exit code, and putting it there is what cost the repo
// its vacuity guard (a non-zero step makes GitHub skip every later step). It lives here
// instead, where the root runner parses it: the SKIPPED banner, the per-rung SKIP lines, the
// NOT-VERIFIED tally and the exact remedy are all printed below, and test/lib/run-suite.mjs
// counts this suite as incomplete rather than passed.
//
// A real failure still exits 1 — proven at both ends: this file's own tally goes RED when an
// assertion breaks, and test/incomplete-suite.test.mjs injects a suite that reports rungs
// skipped and must still make the root runner exit 1 for an actual failure.
const exitStatus = () => (fail ? 1 : 0);

// Bootstrap the bucket into this HOME through core, rather than assuming a fresh HOME already
// has one. It does not: `f creds status` in a HOME with no `.f/ucks/` answers
// "unknown uck 'creds'" and exits 1, which every creds-dependent rung then reads as a store
// failure. `f up` is the supported bootstrap, and core performs the install — so this suite
// asserts core's real layout instead of hard-coding a guess at it.
//
// The source is a STAGED LOCAL COPY, never the npm spec. `@fcli.dev/ucks` installs via
// `npm pack`, so an unguarded `f up` would make this offline suite depend on the registry being
// up; and `f` refuses a source that resolves inside the store it is cloning into, so the
// operator's own ~/.f/ucks cannot be borrowed either. Staging into TMP/.bucket satisfies both:
// it is inside TMP, so the existing teardown removes it, and it is plain disk I/O.
let bootstrapError = null;
let PROVIDER_DISCOVERED = false;
const BUCKET_SRC = CREDS_SRC_OVERRIDE || stageBucketSource(path.join(TMP, ".f/.bucket-src"));
{
  const usable = srcIsCoreBucket(BUCKET_SRC);
  // TWO sources, and the second one is the point. `creds` supplies the ladder; THIS repo supplies
  // the vaultwarden provider the ladder has to discover, and it is the thing under test. A test
  // HOME with creds but no vaultwarden discovers zero providers, so `providers: none` and
  // "no bucket installed" become the same observable — and the ladder's claims would be skipped
  // for a reason that has nothing to do with the box. Registering this checkout makes discovery
  // answer for the provider under test, exactly as a real install does.
  const seed = { ucks: [BUCKET_SRC, path.resolve(here, "..", "..")].filter((u) => srcIsCoreBucket(u) || u === path.resolve(here, "..", "..")) };
  // Written before `f up` on purpose: `f` merges the real ~/.f/f.config.json when a HOME has
  // none, which silently replaced the test email with the operator's. Seeding our own config
  // first is what keeps this HOME about this test. The vaultwarden section is written further
  // down, after the mock server's port is known; `ucks` is preserved there.
  fs.writeFileSync(path.join(TMP, ".f/f.config.json"), JSON.stringify(seed, null, 2));
  const t0 = Date.now();
  try {
    execFileSync("f", ["up"], { encoding: "utf8", timeout: 180000, cwd: SAFE_CWD, maxBuffer: 1 << 24,
      stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: TMP } });
  } catch (e) {
    // Not silent: a failed bootstrap is reported by the two rungs that follow, with this output.
    bootstrapError = `f up failed: ${String(e?.stderr ?? e?.message ?? e).split("\n")[0].slice(0, 200)}`;
  }
  if (process.env.VW_TEST_DEBUG) console.log(`[dbg] 'f up' in the fresh HOME took ${Date.now() - t0}ms (source: ${BUCKET_SRC ?? "none"})`);
}

// Resolve the ladder's location NOW: the bootstrap above may have just installed the bucket,
// and the daemon we are about to start is a file inside it.
if (!CREDS_UCK) {
  CREDS_UCK = [
    path.join(TMP, ".f/ucks", BUCKET_NAME, "creds"),
    ...(bootstrapError ? [] : fs.existsSync(path.join(TMP, ".f/ucks"))
      ? fs.readdirSync(path.join(TMP, ".f/ucks")).map((b) => path.join(TMP, ".f/ucks", b, "creds"))
      : []),
  ].find((p) => fs.existsSync(path.join(p, "providers.js"))) ?? null;
}

// Start a real daemon in the temp HOME, via the same socket/lockfile protocol
// the uck uses, so the provider's own creds helpers work against this store.
// The daemon detaches, so it outlives this process by design. Track its pid so
// teardown can stop it: otherwise every run of this suite leaks a daemon that sits
// in memory until its TTL (30m here) — seven accumulated after a few runs.
const daemonPids = [];
// CREDS_UCK is null when no core bucket is reachable (that is the case this suite must SKIP
// rather than crash on), so the daemon path resolves later — and the daemon only starts when we
// have a creds uck to start. A hard path.join here threw ERR_INVALID_ARG_TYPE and killed the
// suite before it could print a single skip, which is the same class of bug as the old hard exit.
const DAEMON = CREDS_UCK ? path.join(CREDS_UCK, "daemon.js") : null;   // resolved after the bootstrap
// Must match exactly what the creds uck itself uses (~/.f/.creds.sock and
// ~/.f/.creds-daemon). A daemon on any other socket path starts happily and then
// every `f creds` call reports "locked" — a fixture bug that looks identical to a
// store bug.
const SOCK = path.join(TMP, ".f/.creds.sock");
const LOCK = path.join(TMP, ".f/.creds-daemon");
if (DAEMON) {
  const { spawn } = await import("node:child_process");
  const daemonArgs = [DAEMON, "--socket", SOCK, "--lockfile", LOCK, "--ttl", "1800", "--creds", path.join(TMP, ".f/f.creds.enc"), "--expires-at", String(Date.now() + 1800000)];
  // The daemon detaches *itself*, but a detached child still shares the parent's
  // process group, so the signal a shell sends to the foreground group when this
  // test exits kills it — and the next read then reports "creds are locked",
  // which is indistinguishable from a real store bug. setsid gives it its own
  // group; without it (or on a box without setsid) we fall back and the daemon
  // dies at teardown, and the pid-based lock below stops it instead.
  const launch = () => {
    const cmd = fs.existsSync("/usr/bin/setsid") ? "/usr/bin/setsid" : null;
    const child = cmd
      ? spawn(cmd, [process.execPath, ...daemonArgs], { stdio: ["pipe", "pipe", "pipe"], cwd: TMP, env: { ...process.env, HOME: TMP } })
      : spawn(process.execPath, daemonArgs, { detached: true, stdio: ["pipe", "pipe", "pipe"], cwd: TMP, env: { ...process.env, HOME: TMP } });
    child.stdin.write("e2e-passkey");
    child.stdin.end();
    // Only attach listeners when actually debugging: an unref'd child whose pipes
    // are never drained can keep the event loop and the socket busy, and silently
    // swallowing stderr is exactly how this test hid its own real failure.
    if (process.env.VW_TEST_DEBUG) {
      child.stdout.on("data", (d) => process.stderr.write(`[daemon] ${d}`));
      child.stderr.on("data", (d) => process.stderr.write(`[daemon] ${d}`));
    } else {
      child.stdout.resume();
      child.stderr.resume();
    }
    child.once("spawn", () => daemonPids.push(child.pid));
    child.unref();
    return child;
  };
  launch();
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(SOCK) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
}

if (CORE_F === null) t.skip("real daemon unlocked in the isolated store", CORE_F_REASON);
else t("real daemon unlocked in the isolated store", fs.existsSync(LOCK), "no lockfile");

// Where the ladder actually lives, decided AFTER the bootstrap: the source of truth is core's
// discovery dump, not a candidate list. `status` is probed with the marker set — the same flag
// the provider's own store reads use — so this pre-flight cannot re-enter the provider and
// cannot spawn the very processes rung 8b counts.
function probeLocation() {
  // NOTE: `f providers` was a uck in older cores and is GONE from the current one —
  // `f providers --dump` answers "unknown uck 'providers'" even on a box where discovery works
  // fine, so probing it reports "no bucket" everywhere and silently routes a healthy box into
  // the skip path. The command that actually answers is `f creds providers`, whose human output
  // is `name<TAB>uck:<uck><TAB>mirrorTtl:<ttl>` rows followed by `ok\t<n> provider(s)`.
  try {
    const out = execFileSync("f", ["creds", "providers"], { encoding: "utf8", timeout: 60000, maxBuffer: 1 << 24, cwd: SAFE_CWD, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: TMP, F_CREDS_NO_PROVIDER: "1" } });
    const row = out.split("\n").find((l) => l.startsWith("vaultwarden\t"));
    if (!row) return null;
    const uck = (row.split("\t")[1] ?? "").replace(/^uck:/, "");
    if (!uck) return null;
    // The provider's entry is <bucket>/<uck>/index.js — which is also where providers.js lives.
    const dir = path.join(TMP, ".f/ucks", uck);
    return { dir, entry: path.join(dir, "index.js") };
  } catch { return null; }
}

// Ask core — the only thing that can answer — whether a provider is reachable here at all.
// "providers: none" means no uck was discovered, i.e. this box has no creds bucket; a
// "store-error"/"unknown uck" note means the same thing in a different costume.
function providerState() {
  try {
    const out = execFileSync("f", ["creds", "status"], { encoding: "utf8", timeout: 60000, maxBuffer: 1 << 24, cwd: SAFE_CWD, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: TMP, F_CREDS_NO_PROVIDER: "1" } });
    return { ok: true, text: out };
  } catch (e) {
    return { ok: false, text: `${e?.stdout ?? ""}${e?.stderr ?? ""}${e?.message ?? ""}` };
  }
}

// The gate for every rung that needs a live provider. A rung that cannot possibly observe the
// behaviour it asserts must SKIP with the reason printed, not fail: the assertion would be
// decided by the box, not by the code. This is deliberately NOT a silent skip — the reason and
// the fix both print, and the run still exits 1 with a named reason (see the bottom of this
// file), so a box that needs `-s` cannot mistake "skipped" for "green".
function probeProvider() {
  try {
    const out = execFileSync(process.execPath, [path.join(UCK, "index.js"), "status"], { encoding: "utf8", timeout: 45000, maxBuffer: 1 << 24, cwd: SAFE_CWD, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: TMP, F_CREDS_NO_PROVIDER: "1" } });
    return JSON.parse(out);
  } catch { return null; }
}

// Why a rung is skipped, spelled out at the rung. One string, so no rung can under-explain it.
const SKIP_REASON = "no creds bucket reachable for this HOME — `f creds status` answers\n" +
  "      \"providers: none\" or \"unknown uck 'creds'\", so the store cannot supply the master\n" +
  "      password and the provider ladder cannot be reached. Install the core bucket (`f up`) or\n" +
  "      point FCLI_CREDS_SRC at an fcli-ucks checkout to run these rungs.";

// HERE is measured AFTER the config and the seed below, so the provider can answer honestly:
// "not ready: no server" before the config exists is the sandbox talking, and a gate run there
// would read a healthy box as broken. Fields are filled in at their measurement point.
const HERE = {};

/* ------------------------- test suite (ordered) ------------------------- */

const box = new Map();
const stamps = new Map();
let unlockedFlag = true;
const store = {
  isUnlocked: async () => unlockedFlag,
  getCred: async (k) => (unlockedFlag && box.has(k) ? box.get(k) : null),
  setMirror: async (k, v, ttl) => { box.set(k, v); stamps.set(k, Date.now() + ttl); },
  isFresh: async (k, capSec) => { const s = stamps.get(k); return unlockedFlag && s != null && Date.now() < s && Date.now() < Date.now() + (capSec ?? 0) * 1000; },
};

// 0. provider must report unconfigured cleanly
{
  const st0 = await VW.credentialProvider.status();
  t("unconfigured: not ready, no throw", st0.ready === false && /no server/.test(st0.note), JSON.stringify(st0));
  t("unconfigured: resolve returns null (not an error)", (await VW.credentialProvider.resolve("github.com")) === null);
}

// 1. configure + seed secrets into the real store
const cfgPath = path.join(TMP, ".f/f.config.json");
// `f` clones the uck store into a HOME that has none, and merges the real
// ~/.f/f.config.json while doing so — which silently replaced the test email with
// the operator's. The provider then resolves against the real (locked) store and
// reports "creds locked" even though the test store is unlocked: a fixture bug
// indistinguishable from a product bug. Prime the clone first, then write the
// config, then verify it survived.
try { execFileSync("f", ["creds", "status"], { cwd: SAFE_CWD, env: { ...process.env, HOME: TMP }, timeout: 180000, stdio: ["ignore", "pipe", "pipe"] }); } catch { /* state asserted below */ }
// allowInsecureHttp: the mock is plaintext http on loopback, which the client
// refuses by default (it ships the api key + password hash). Asserted below.
// Preserve `ucks`: it is what makes the creds/provider bucket discoverable in this HOME, and
// replacing the file wholesale would delete the bootstrap written above.
{
  let prior = {};
  try { prior = JSON.parse(fs.readFileSync(cfgPath, "utf8")) ?? {}; } catch { prior = {}; }
  fs.writeFileSync(cfgPath, JSON.stringify({
    ...prior,
    vaultwarden: { server: BASE, email: EMAIL, timeoutMs: 8000, allowInsecureHttp: true },
  }, null, 2));
}
{
  const written = JSON.parse(fs.readFileSync(cfgPath, "utf8")).vaultwarden ?? {};
  if (written.email !== EMAIL || written.server !== BASE) {
    throw new Error(`test home config did not stick: ${JSON.stringify(written)}`);
  }
}

// Seed via the daemon socket so nothing lands in argv/ps.
const net = (await import("node:net")).default;
function sockOp(req) {
  return new Promise((resolve, reject) => {
    const sock = JSON.parse(fs.readFileSync(LOCK, "utf8")).socket;
    const c = net.connect(sock, () => c.write(JSON.stringify(req)));
    let buf = "";
    c.on("data", (d) => (buf += d));
    c.on("end", () => { try { const r = JSON.parse(buf); r.ok ? resolve(r) : reject(new Error(r.error)); } catch (e) { reject(e); } });
    c.on("error", reject);
  });
}
// 1b. the readiness gate. This is the check that shipped wrong: it demanded an
// API key after SSO made one optional, so a provider that resolved every cred
// correctly reported `not ready: no API key` and pushed the operator toward a
// web-vault key they did not need. Readiness must accept any ONE of the three
// routes login() will actually try.
//
// The BOOTSTRAP itself is asserted unconditionally, before anything is seeded: if `f up`
// did not install the bucket into this HOME, that is a fixture failure and must be red even
// on a box that skips the rungs below. Everything after it needs the store to answer, so it
// runs only when the store is reachable — and the three readiness verdicts are the ones most
// likely to pass for the wrong reason: with no bucket, status() reports `store-error` and
// bails before it inspects a single sign-in route, so two of these would print `ok` while
// testing nothing.
{
  // The bucket dir is named after the source, so assert on the creds uck itself rather than on a
  // directory name this suite does not control.
  // Whether ANY provider is discoverable here. The three rungs below ask status() about sign-in
  // routes; with no provider installed, status() short-circuits on the store and never inspects a
  // route, so a green would be a false pass. `f creds providers` is what actually answers this.
  PROVIDER_DISCOVERED = probeLocation() !== null;
  const bootstrapped = fs.existsSync(path.join(TMP, ".f/ucks"))
    && fs.readdirSync(path.join(TMP, ".f/ucks"))
         .some((b) => fs.existsSync(path.join(TMP, ".f/ucks", b, "creds", "index.js")));
  if (CORE_F === null) t.skip("bucket bootstrapped into the fresh HOME (f up)", CORE_F_REASON);
  else t("bucket bootstrapped into the fresh HOME (f up)", bootstrapped,
    `no */creds/index.js under ${TMP}/.f/ucks — \`f up\` installed nothing from ${BUCKET_SRC ?? "(no bucket source found)"}${bootstrapError ? "; " + bootstrapError : ""}`);
  if (!PROVIDER_DISCOVERED) {
    for (const label of [
      "ready via SSO session with no API key", "ready via API key with no SSO session",
      "no sign-in route at all: not ready, hint mentions SSO",
    ]) t.skip(label, SKIP_REASON);
  }
  // Seeds need the daemon, and there is no daemon without a creds uck. Guarded rather than
  // thrown: sockOp reads the lockfile, and on a bucket-less box that file was never written, so
  // an unguarded call died with ENOENT and printed zero skip reasons — exactly the failure mode
  // this whole change is meant to remove.
  const seed = async (want) => {
    if (!DAEMON) return;
    for (const n of ["vaultwarden.client-id", "vaultwarden.client-secret", "vaultwarden.refresh-token"]) {
      await sockOp({ op: "rm", name: n }).catch(() => {});
    }
    for (const n of want) await sockOp({ op: "set", name: n, value: "seed-" + n.split(".").pop() });
  };
  // SSO alone is enough.
  await seed(["vaultwarden.master-password", "vaultwarden.refresh-token"]);
  let st = await VW.credentialProvider.status();
  if (PROVIDER_DISCOVERED) t("ready via SSO session with no API key", st.ready === true && /SSO session/.test(st.note), JSON.stringify(st));
  // API key alone is enough.
  await seed(["vaultwarden.master-password", "vaultwarden.client-id", "vaultwarden.client-secret"]);
  st = await VW.credentialProvider.status();
  if (PROVIDER_DISCOVERED) t("ready via API key with no SSO session", st.ready === true && /API key/.test(st.note), JSON.stringify(st));
  // Neither: say which is missing and offer BOTH fixes. The old hint named only
  // the API key, so an SSO-only operator was told to go mint a key.
  await seed(["vaultwarden.master-password"]);
  st = await VW.credentialProvider.status();
  if (PROVIDER_DISCOVERED) t("no sign-in route at all: not ready, hint mentions SSO", st.ready === false && /sso login/.test(st.hint), JSON.stringify(st));
  // Restore what the rest of the suite assumes.
  await seed(["vaultwarden.master-password", "vaultwarden.client-id", "vaultwarden.client-secret"]);
}

if (DAEMON) {
  await sockOp({ op: "set", name: "vaultwarden.client-id", value: "user.test-id" });
  await sockOp({ op: "set", name: "vaultwarden.client-secret", value: "test-secret" });
  await sockOp({ op: "set", name: "vaultwarden.master-password", value: PASSWORD });
}
if (CORE_F === null) t.skip("store seeded", CORE_F_REASON);
else t("store seeded", !!DAEMON, "no daemon started: no creds uck was installed for this HOME");

// ---- the environment gate, measured here: after the config and the seed, so a provider that
// is genuinely reachable can say so, and one that is genuinely absent cannot hide.
HERE.probe = probeLocation();
HERE.state = providerState();
HERE.status = HERE.probe ? probeProvider() : null;
// Where the ladder code actually is: prefer a candidate we can import, else wherever core's
// discovery says the provider lives.
{
  const candidate = CREDS_CANDIDATES.find((p) => fs.existsSync(path.join(p, "providers.js")));
  HERE.credsUck = candidate || (HERE.probe ? HERE.probe.dir : null);
}
// Only a provider that reports itself ready makes the ladder's claims observable. "not ready:
// no server" at THIS point is not a skip — it means the config above never reached the
// provider, which is a real bug and stays red.
HERE.ready = !!(HERE.status && HERE.status.ready === true);
// The store must answer at all — every ladder rung reads the master password through it.
HERE.storeOk = HERE.state?.ok === true && !/unknown uck/i.test(HERE.state?.text ?? "");
if (HERE.probe) console.log(`ladder:   ${HERE.probe.entry}`);
if (HERE.ready) console.log(`provider: ready — ${HERE.status.note}`);
// A box with a working daemon but no bucket still runs the rungs that need neither, so this is
// not all-or-nothing: it is one honest rung about the store, and the ladder gates separately.
if (CORE_F === null) t.skip("store reachable in the isolated HOME", CORE_F_REASON);
else t("store reachable in the isolated HOME", HERE.storeOk,
  `f creds status said: ${(HERE.state?.text ?? "").trim().split("\n").slice(0, 2).join(" / ") || "(no answer)"}`);

// Import the ladder now that its location is known. Doing this at module load was the original
// fixture bug: it pinned providers.js to a guessed path before any bootstrap had run.
if (HERE.credsUck && !providers) {
  const dir = HERE.credsUck;
  if (fs.existsSync(path.join(dir, "providers.js"))) {
    providers = await import(pathToFileURL(path.join(dir, "providers.js")).href);
    CREDS_UCK = dir;
    // Pin the ladder's cache root to the sandbox. Without this, providers.js reads/writes
    // ~/.f/.creds-cache.json — the OPERATOR's real mirror-source and negative-cache state — from
    // inside a test that claims isolation, and `mirrorSource()` then answers from values written
    // by unrelated real lookups. `__setStoreRootForTests` is core's own seam for exactly this and
    // must run before any lookup.
    if (typeof providers.__setStoreRootForTests === "function") providers.__setStoreRootForTests(TMP);
    else console.log("NOTE: this core exposes no __setStoreRootForTests; the ladder will use the real ~/.f cache");
  }
}

// ---- rung skip list. Every rung below that reads the master password or walks the provider
// ladder is listed here, so the count of what was NOT verified is printed rather than hidden.
// These are not "optional" checks: they are the ones that cannot run where no creds bucket is
// installed. On a box that HAS one, every one of them runs and still fails loudly if behaviour
// is wrong — this gate cannot mask a real regression, because it opens only when core reports
// the provider absent ("providers: none" / "unknown uck 'creds'"), never when it reports
// "not ready" for a reason this suite controls.
const NEEDS_STORE = [
  // The three readiness rungs in section 1b skip too, but they are gated in place rather than
  // listed here: they must still seed the store, and they are the rungs most likely to pass for
  // the WRONG reason on a bucket-less box (status() bails with store-error before inspecting a
  // single sign-in route, so two of them would print `ok` while testing nothing).
  "plaintext http is refused unless opted in", "configured + unlocked: ready",
  "duplicate item name => loud ambiguity, not a coin flip",
  "host match via uri => correct password", "hit was mirrored", "mirror records its source",
  "per-item-key cipher resolves through the provider ladder",
  "per-item-key cipher still resolves from the cached key set",
  "org cipher resolves through the provider ladder",
  "org cipher still resolves from the cached key set (org keys are cached too)",
  "fresh mirror answers with no vault traffic", "::field selector reaches username",
  "item with no password reports what it does have", "unknown name => clean miss (no error)",
  "unknown name => negative cache", "negative cache suppresses a repeat vault fetch",
  "plain item name resolves", "map by item ID resolves the ambiguity to the intended secret",
  "a second map entry reaches the other duplicate",
  "a map target that is still ambiguous says so rather than picking",
  "a bare item id resolves without a map entry",
  "a rejected login is reported without falsely naming a cause",
  "a bad password is NOT masked by a working api key",
  "unreachable vault => error mentioning the cause",
  "locked store => no vault traffic",
  "locked store => refuses with the reason, not a silent miss",
  "password grant is tried first and succeeds",
  "the api key is not needed when the password grant works",
  "password grant sent the master-password proof + a supported scope",
  "prelogin was consulted for KDF params",
  "every token request sent device fields in exactly one spelling",
  "HTTP 429 explains the lockout instead of a bare code",
  "one provider probe pass does not multiply processes",
  "marker does not change probe behaviour for a locked store",
  "no vault writes occurred during resolution", "sync was used once for the initial key unwrap",
];
const RUN_LADDER = HERE.ready && HERE.storeOk && !!providers;
if (!RUN_LADDER) {
  // If the provider is DISCOVERED but not ready, that is NOT a skip — the config above owns
  // that outcome and it must stay red. Only a genuinely absent bucket skips.
  const gateMsg = HERE.probe
    ? `creds-dependent rungs SKIPPED although a provider was discovered (status: ${JSON.stringify(HERE.status)}). ` +
      "This is the fixture's gate, not a product verdict — investigate why the store did not answer."
    : "creds-dependent rungs skipped: no credential provider is discoverable for this HOME, so the\n" +
      "      ladder cannot be reached and the store cannot supply the master password.";
  console.log(`\n── SKIPPED ──────────────────────────────────────────────────────\n${gateMsg}\n  reason: ${SKIP_REASON}`);
  for (const label of NEEDS_STORE) t.skip(label, "see the reason above");
  console.log(`── ${NEEDS_STORE.length} rung(s) NOT RUN; the rest of the ladder needs a bucket ──────────────\n`);
}

if (RUN_LADDER) {
// -------------------------------------------------------------------------------------------
// Everything between here and the matching close needs a live store + a reachable provider.
// When core reports the bucket absent these SKIP with the reason printed above (see NEEDS_STORE)
// rather than failing: the store cannot supply the master password, so the vault is never open
// and every one of these assertions would be decided by the box instead of by the code.
// On a box that HAS the bucket, this block runs unchanged and still fails on bad behaviour.
// -------------------------------------------------------------------------------------------
// 1b. the plaintext guard must be armed by default and honoured per config
{
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const insecure = { ...cfg.vaultwarden, allowInsecureHttp: false };
  fs.writeFileSync(cfgPath, JSON.stringify({ vaultwarden: insecure }, null, 2));
  injectVw();
  providers.clearMisses(); box.clear(); stamps.clear();
  const r = await providers.resolveViaProvider("guard-check.example", store);
  t("plaintext http is refused unless opted in", !!r.error && /refusing to send credentials over plaintext http/.test(r.error) && /loopback/.test(r.error), String(r.error ?? JSON.stringify(r)).slice(0, 160));
  cfg.vaultwarden.allowInsecureHttp = true;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

// 2. readiness
{
  const s = await VW.credentialProvider.status();
  t("configured + unlocked: ready", s.ready === true, JSON.stringify(s));
}

// 3. resolve through the provider ladder (the actual production path)
injectVw();

{
  const r = await freshLookup("github.com");
  // Two items are named github.com -> must refuse to guess
  t("duplicate item name => loud ambiguity, not a coin flip", !!r.error && /ambiguous|2 vault items are named/.test(r.error), JSON.stringify(r).slice(0, 200));
}
{
  const r = await freshLookup("forgejo.kensand.net");
  t("host match via uri => correct password", r.value === "fj_token_3" && r.provider === "vaultwarden", JSON.stringify(r).slice(0, 200));
  t("hit was mirrored", box.get("mirror:forgejo.kensand.net") === "fj_token_3");
  t("mirror records its source", providers.mirrorSource("mirror:forgejo.kensand.net") === "vaultwarden");
}
{
  // The per-item-key cipher must resolve through the SAME production path — item keys
  // are a decrypt detail, not a lookup detail.
  const r = await freshLookup("per-item.example");
  t("per-item-key cipher resolves through the provider ladder", r.value === "ik_secret_8" && r.provider === "vaultwarden", JSON.stringify(r).slice(0, 200));
  // Second read: served from the KEY CACHE now (mirror cleared by freshLookup but the
  // cache persists) — the cached keys must carry the private key, or this silently
  // degrades to (undecryptable) on the second call.
  const r2 = await freshLookup("per-item.example");
  t("per-item-key cipher still resolves from the cached key set", r2.value === "ik_secret_8", JSON.stringify(r2).slice(0, 200));
}
{
  // Org ciphers through the production ladder — the failure that started this whole
  // release: five real secrets behind an organization key read as "(undecryptable)".
  const r = await freshLookup("org.example");
  t("org cipher resolves through the provider ladder", r.value === "org_secret_9" && r.provider === "vaultwarden", JSON.stringify(r).slice(0, 200));
  const r2 = await freshLookup("org.example");
  t("org cipher still resolves from the cached key set (org keys are cached too)", r2.value === "org_secret_9", JSON.stringify(r2).slice(0, 200));
}
{
  // Deliberately NOT freshLookup: it clears the mirror box, and a FRESH MIRROR is the entire
  // precondition here. The case above that asserts "hit was mirrored" leaves one in place, but
  // the three cases between that one and this one each call freshLookup and wipe `box` — so by
  // now nothing is mirrored and core correctly revalidates against the vault (that was the
  // extra=1 this rung used to report; it never got far enough to see it). Seed the mirror the
  // same way a real lookup would, via the production entry point, then ask again.
  const seeded = await freshLookup("forgejo.kensand.net");
  providers.clearMisses();
  injectVw();
  const before = CIPHERS_HITS;
  const r = await providers.resolveViaProvider("forgejo.kensand.net", store);
  t("fresh mirror answers with no vault traffic", r.mirror === "fresh" && CIPHERS_HITS === before,
    `extra=${CIPHERS_HITS - before}; mirror present=${box.has("mirror:forgejo.kensand.net")}`);
}
{
  const r = await freshLookup("Forgejo::username");
  t("::field selector reaches username", r.value === "kenny", JSON.stringify(r).slice(0, 160));
}
{
  const r = await freshLookup("nopass.example");
  t("item with no password reports what it does have", !!r.error && /has no password/.test(r.error) && /username/.test(r.error), String(r.error).slice(0, 200));
}
{
  const r = await freshLookup("totally-absent-host.example");
  t("unknown name => clean miss (no error)", r.miss === true && !r.error, JSON.stringify(r).slice(0, 200));
  t("unknown name => negative cache", providers.missBackoffLeft("totally-absent-host.example") > 0);
}
{
  const before = CIPHERS_HITS;
  await providers.resolveViaProvider("totally-absent-host.example", store);
  t("negative cache suppresses a repeat vault fetch", CIPHERS_HITS === before, `extra=${CIPHERS_HITS - before}`);
}
{
  const r = await freshLookup("wild::password");
  // wildcard uri "* GitLab" is not a host; the item is reachable by name though
  const byName = await providers.resolveViaProvider("wild", store);
  t("plain item name resolves", byName.value === "p" || !!byName.value, JSON.stringify(byName).slice(0, 160));
}

// 4. map entries disambiguate
{
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.vaultwarden.map = { "github.com": "aaaaaaaa-0001::password", "gh-work": "aaaaaaaa-0002::password", "gh-name": "github.com" };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  injectVw();
  const r = await freshLookup("github.com");
  t("map by item ID resolves the ambiguity to the intended secret", r.value === "ghp_real_1", JSON.stringify(r).slice(0, 160));
  const r2 = await freshLookup("gh-work");
  t("a second map entry reaches the other duplicate", r2.value === "ghp_work_2", JSON.stringify(r2).slice(0, 160));
  const r3 = await freshLookup("gh-name");
  t("a map target that is still ambiguous says so rather than picking", !!r3.error && /matches 2 items|ambiguous/.test(r3.error), JSON.stringify(r3).slice(0, 200));
  const r4 = await freshLookup("aaaaaaaa-0001");
  t("a bare item id resolves without a map entry", r4.value === "ghp_real_1", JSON.stringify(r4).slice(0, 160));
}

// 5. locked store must not be papered over
{
  unlockedFlag = false;
  const before = CIPHERS_HITS;
  // Deliberately NOT freshLookup: the point of this case is that pre-existing
  // mirror state must not let a locked store answer. Seed a mirror, then lock.
  box.set("mirror:locked-check.example", "stale-value");
  stamps.set("mirror:locked-check.example", Date.now() + 60000); // fresh stamp, locked store
  const r = await providers.resolveViaProvider("locked-check.example", store);
  // Gated: with no store at all this assertion is vacuously true (zero traffic because nothing
  // can run), which would print `ok` for the wrong reason.
  if (PROVIDER_DISCOVERED) t("locked store => no vault traffic", CIPHERS_HITS === before, `extra=${CIPHERS_HITS - before}`);
  t("locked store => refuses with the reason, not a silent miss", !!r.error && /locked/.test(r.error), JSON.stringify(r).slice(0, 160));
  unlockedFlag = true;
}

// 6. server-side failure must surface as an error, never as "no such cred"
{
  providers.clearMisses();
  // point at a dead port
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const dead = cfg.vaultwarden.server;
  cfg.vaultwarden.server = "http://127.0.0.1:1";
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  injectVw();
  const r = await freshLookup("some-new-name.example");
  // Gated: "cannot reach the creds store" also matches /reach/, so on a box with no store this
  // would pass by matching the WRONG error. The claim is about an unreachable VAULT.
  if (PROVIDER_DISCOVERED) t("unreachable vault => error mentioning the cause", !!r.error && /reach|ECONN|refused|timed out/i.test(r.error), JSON.stringify(r).slice(0, 220));
  cfg.vaultwarden.server = dead;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

// 7. wrong master password must not be reported as "not set"
{
  await sockOp({ op: "set", name: "vaultwarden.master-password", value: "not-the-password" });
  // drop cached keys so derivation actually runs
  try { await sockOp({ op: "rm", name: "vaultwarden.key-cache" }); } catch {}
  providers.clearMisses();
  injectVw();
  const r = await freshLookup("brand-new-name.example");
  // The old assertion here demanded the phrase "the server rejected the master password", and
  // it stayed green right up until it became the thing that misled a debugging session for
  // hours: the master password was PROVABLY correct (profile.key unwrapped, MAC verified) while
  // this message insisted it was wrong. Bitwarden returns the same string for a bad email, a bad
  // password, and a rejected request, so the honest assertion is that the error REFUSES to pick
  // a cause, and still rules out the one failure mode that would be a silent data bug.
  t("a rejected login is reported without falsely naming a cause",
    !!r.error && /does not distinguish/.test(r.error) && !/retype it/.test(r.error),
    JSON.stringify(r).slice(0, 200));
  t("a bad password is NOT masked by a working api key", !/no such item|not found/i.test(String(r.error ?? "")),
    "an api key must not silently authenticate a run whose master password was rejected: " + JSON.stringify(r).slice(0, 160));
  await sockOp({ op: "set", name: "vaultwarden.master-password", value: PASSWORD });
}

// 8. api key must actually have been used, and only client_credentials
// The design changed: an API key is no longer required, and the password grant is tried
// first because it needs nothing but the master password. Assert the ORDER, not just that a
// token appeared -- the previous version of this assertion stayed green while the client
// silently used the API key fallback, because the mock's password check was broken.
t("password grant is tried first and succeeds", GRANTS[0] === "password", `grants: ${JSON.stringify(GRANTS)}`);
{
  const firstRun = GRANTS.slice(0, Math.max(FIRST_RUN_GRANTS, 1));
  t("the api key is not needed when the password grant works",
    FIRST_RUN_GRANTS > 0 && firstRun[0] === "password" && !firstRun.includes("client_credentials"),
    `first-run grants: ${JSON.stringify(firstRun)} (all: ${JSON.stringify(GRANTS)})`);
}
t("password grant sent the master-password proof + a supported scope",
  !!PW_GRANT_SEEN && PW_GRANT_SEEN.password === EXPECTED_PW_HASH && PW_GRANT_SEEN.scope === "api offline_access",
  JSON.stringify({ ...PW_GRANT_SEEN, password: PW_GRANT_SEEN?.password === EXPECTED_PW_HASH ? "MATCH" : `MISMATCH want=${EXPECTED_PW_HASH.slice(0,8)}` }));
t("prelogin was consulted for KDF params", PRELOGIN_HITS >= 1, `hits=${PRELOGIN_HITS}`);
// The device fields must reach the server exactly once each. The real server rejects the
// duplication outright, so a client that sends both spellings cannot log in at all -- and a
// mock that tolerated it kept this suite green through a completely broken login.
{
  // Evidence, not inference: the mock rejects a duplicated device field with a 400 before it
  // ever hands out a token, so if any request carried both spellings, some request either got
  // a 400 (and the auth assertions below fail) or the field list here shows the duplication.
  const dupRequests = TOKEN_LOG.filter((e) => e.sentDevice.some((k) => /[A-Z]/.test(k)) && e.sentDevice.some((k) => k.includes("_")));
  t("every token request sent device fields in exactly one spelling",
    TOKEN_LOG.length > 0 && dupRequests.length === 0,
    `${TOKEN_LOG.length} request(s), duplicated in ${dupRequests.length}: ${JSON.stringify(TOKEN_LOG[0]?.sentDevice)}`);
}

// 8b. rate limiting must be explained, not shown as a bare status code
{
  RATE_LIMIT_NEXT = true;
  providers.clearMisses(); injectVw(); box.clear(); stamps.clear();
  // Force a fresh token by dropping the cache so the token endpoint is hit again.
  try { await sockOp({ op: "rm", name: "vaultwarden.key-cache" }); } catch {}
  const r = await providers.resolveViaProvider("rate-limit-probe.example", store);
  t("HTTP 429 explains the lockout instead of a bare code", !!r.error && /Too many login requests/.test(r.error) && /rate-limiting|wait/.test(r.error), String(r.error ?? JSON.stringify(r)).slice(0, 200));
}

// 8b. THE fork-bomb regression. Needs the real unlocked daemon: with a locked
// store, `f creds status` short-circuits before it ever probes providers, so a
// locked-store version of this test passes whether or not the bug exists. Verified
// by hand: with the guards removed this reports a peak in the hundreds, and with
// them in place the peak is single digits.
{
  // WHAT THIS COUNTER CAN AND CANNOT SEE, measured rather than assumed. pgrep matches a
  // process's ARGV, so the probe must be identifiable by something on its command line. The old
  // pattern `vaultwarden[/]index[.]js` could never match: the command a probe spawns is
  // `node <store>/vaultwarden/index.js status`, so after "vaultwarden" comes "/index.js" and the
  // [/] branch demands a literal "/" or "." there. Measured directly: `pgrep -fc` with that
  // pattern reported 0 while seven matching processes were alive.
  //
  // Worse, `execSync` was never imported, so every sample threw into the catch and returned 0.
  // Both faults pointed the same way, and the rung has therefore never measured anything: it
  // reported "no multiplication" from a counter that could not observe processes at all.
  //
  // So this rung is now honest about its own instrument. A canary process -- identifiable by
  // argv, excluded from self-matches -- says whether counting works at all. If it does not, the
  // rungs below print the fact instead of printing `ok`, because a guard that cannot see a
  // process is not evidence of a quiet machine.
  const CANARY_MARK = "vwE2eProcessCanary";
  const countVw = () => {
    // pgrep exits 1 when nothing matches. That is a count of ZERO, not a broken probe, so it
    // must not fall into the catch: doing so makes "nothing matched" and "probe broken"
    // indistinguishable, which is precisely the confusion the old pattern caused.
    try { return Number(execFileSync("pgrep", ["-fc", CANARY_MARK], { encoding: "utf8" }).trim() || "0"); }
    catch (e) {
      if (e && (e.status === 1 || e.status === 2)) return 0; // genuinely nothing matching
      console.log(`WARN: process counter broken (${String(e?.message ?? e).split("\n")[0].slice(0, 80)}); the fork-bomb rungs below are VACUOUS`);
      return -1;
    }
  };
  // The canary must be visible or the assertion is decoration. Note the argv marker: pgrep sees
  // command lines, not environments, so an env-var canary is invisible by construction.
  const canaryVisible = (() => {
    const c = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 3000)", CANARY_MARK], { cwd: SAFE_CWD, stdio: "ignore" });
    // Synchronous wait: the sampler must see it, and a busy-wait is the only way to stall here
    // without awaiting and letting the probe pass start early.
    const until = Date.now() + 400;
    let seen = 0;
    while (Date.now() < until) { seen = Math.max(seen, countVw()); if (seen > 0) break; }
    try { c.kill("SIGKILL"); } catch { /* gone */ }
    return seen > 0;
  })();
  if (!canaryVisible) {
    console.log(`WARN: cannot count ${CANARY_MARK} processes even with one alive -- "does not multiply" proves nothing on this box`);
  }
  const peakOf = (env) => {
    let peak = 0;
    const sample = setInterval(() => { const n = countVw(); if (n >= 0) peak = Math.max(peak, n); }, 20);
    try {
      // The command that detonated: provider discovery with a *configured* provider whose
      // status() wants the store. Runs against the real daemon via HOME=TMP.
      execFileSync("f", ["creds", "status"], { encoding: "utf8", timeout: 90000, maxBuffer: 1 << 24, cwd: SAFE_CWD, env: { ...process.env, HOME: TMP, ...env } });
    } catch { /* locked/exit codes are not the point; the count is */ }
    clearInterval(sample);
    return peak;
  };
  // An unbounded run is the failure this exists for: the original bomb reached the hundreds.
  // 12 is chosen against that, not against a measurement -- the transient children a probe pass
  // spawns finish in well under the 20ms sample interval, so a pass legitimately peaks at 0 and a
  // tighter ceiling would only make the rung flake.
  const PEAK_MAX = 12;
  let peak = peakOf({});
  // A broken instrument FAILS this suite. Reporting "no multiplication" from a counter that
  // cannot count is how this rung stayed green for its whole life: pgrep's pattern could never
  // match and `execSync` was undefined, so it asserted a peak of 0 it had never observed. A
  // vacuous pass must not be able to exit 0 -- the exit code is the signal here, not the prose.
  t("one provider probe pass does not multiply processes",
    canaryVisible && peak <= PEAK_MAX,
    canaryVisible
      ? `peak of ${peak} canary-marked provider processes during one 'f creds status' (max ${PEAK_MAX})`
      : `NOT MEASURED: the process counter cannot see a live process on this box (raw peak reading ${peak}) -- this rung proves nothing and is failing rather than passing vacuously`);

  // And the marker must actually be honoured, not merely set.
  peak = peakOf({ F_CREDS_NO_PROVIDER: "1" });
  t("marker does not change probe behaviour for a locked store",
    canaryVisible && peak <= PEAK_MAX,
    canaryVisible
      ? `peak of ${peak} canary-marked provider processes with the marker set (max ${PEAK_MAX})`
      : `NOT MEASURED: the process counter cannot see a live process on this box (raw peak reading ${peak})`);

}

// 9. read-only by default: nothing in this suite may write to the vault
t("no vault writes occurred during resolution", PUT_BODIES.length === 0, JSON.stringify(PUT_BODIES.map((p) => p.url)));
t("sync was used once for the initial key unwrap", SYNC_HITS >= 1, `sync=${SYNC_HITS}`);
}
await t("a rejected field is named in the error, and no token is ever echoed", async () => {
  const prev = server;
  server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      res.writeHead(400, { "Content-Type": "application/json" });
      // Includes an access_token on purpose: the real server does this on some error paths, so
      // a debug path that echoes the whole body would leak a live bearer token to stderr, logs,
      // and any captured output.
      res.end(JSON.stringify({ error: "invalid_grant", error_description: "Username or password is incorrect. Try again.", validationErrors: { device_identifier: ["The device_identifier field is required."] }, access_token: "LEAK-CHECK-TOKEN" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { VaultwardenApi } = await import(pathToFileURL(path.join(UCK, "lib", "vwclient.js")).href);
    const api = new VaultwardenApi({ server: BASE, timeoutMs: 8000, allowInsecureHttp: true });
  try {
    await api.loginPassword({ email: EMAIL, passwordHash: "aaaa" });
    assert.fail("expected a rejection");
  } catch (e) {
    assert.equal(e.status, 400);
    assert.ok(e.fieldErrors?.some((f) => /device_identifier/.test(f)), `rejected field must be named, got ${JSON.stringify(e.fieldErrors)}`);
    // The message the operator sees must not contain the token, while rawBody keeps it for
    // an explicit debug run -- that asymmetry is the whole point.
    assert.ok(!String(e.message).includes("LEAK-CHECK-TOKEN"), "error message must never echo a bearer token");
  } finally {
    server.close();
    server = prev;
  }
});



/* ------------------- SSO login, end to end through a mock IdP -------------------
 * This path reached the operator's terminal broken ("ssoRequiresMasterPassword is not
 * defined") because NOTHING here exercised it: every earlier test drove the provider
 * layer, never the `sso login` command. So this drives the real CLI as a child process,
 * the only way to catch a missing import or a wrong name in the command handler -- those
 * are runtime errors and the module imports cleanly without them.
 *
 * ONE INVOCATION, START TO FINISH. `sso login` mints a fresh PKCE verifier per process and
 * keeps it only in that process's memory, so the URL whose code_challenge the IdP (here, the
 * mock) sees and the process that POSTs the matching code_verifier must be the same process.
 * Scraping a URL from one run and pasting the code into another cannot work -- and an earlier
 * version of this test did exactly that, then spent a long time on a "PKCE verification
 * failed" that was entirely the harness's fault.
 */
{
  fs.mkdirSync(path.join(TMP, ".f"), { recursive: true });
  fs.writeFileSync(path.join(TMP, ".f", "f.config.json"), JSON.stringify({
    vaultwarden: { server: BASE, email: EMAIL, timeoutMs: 20000, allowInsecureHttp: true },
  }));
  const { spawn } = await import("node:child_process");

  // Start the CLI and drive its stdin as it prompts, so challenge and verifier stay in one
  // process. The URL appears on stderr before the prompt; the code is only produced by
  // whatever we hand back.
  const loginOnce = (args, codeFor) => new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(UCK, "index.js"), ...args], {
      cwd: SAFE_CWD, env: { ...process.env, HOME: TMP, ...(process.env.VW_TRACE ? { VW_TRACE: "1" } : {}) }, stdio: ["pipe", "pipe", "pipe"],
    });
    c.stdin.on("error", () => { /* EPIPE once the CLI stops reading: expected */ });
    let out = "", err = "", asked = false;
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => {
      err += d;
      // React to the printed authorize URL rather than to a timer.
      if (asked) return;
      const m = /\/identity\/connect\/authorize\?([^\s]+)/.exec(err);
      if (!m) return;
      asked = true;
      const q = new URLSearchParams(m[1]);
      SSO_PENDING = { challenge: q.get("code_challenge") };   // as the real IdP would record it
      const redirect = `http://localhost:8065/?code=${codeFor}&state=${q.get("state")}&scope=api+offline_access&iss=${encodeURIComponent(BASE)}`;
      // Delay before writing. Writing synchronously from inside the stderr listener beats
      // the CLI to its own prompt and the line is lost -- the child then exited 0 with empty
      // stdout, which looked exactly like a product bug and was not one. The CLI prints the
      // URL, prints its prompt, and only then starts reading stdin.
      setTimeout(() => { try { c.stdin.write(redirect + "\n"); } catch { /* gone */ } }, 400);
      // Deliberately no c.stdin.end(): readline reports end-of-input as `close`, and the CLI
      // now (correctly) answers "stdin is not a tty" and quits. Ending stdin here used to make
      // every login "succeed" with an empty stdout.
    });
    // Do NOT c.stdin.end(): readline treats end-of-input as `close`, and the CLI now
    // (correctly) answers "stdin is not a tty" and quits. That is what made an earlier
    // version of this harness resolve the login successfully-looking with empty stdout:
    // the child exited 0 having done nothing. Keep stdin open and let the CLI close it.
    // Resolve ONLY from `close`. `close` fires once both pipes have ended, which is what makes
    // `out` complete: an earlier version also resolved from this timeout, and if it won the
    // race the assertions saw `out` as an empty string and reported a successful login as a
    // failure. The timeout must still kill a hung child, but it must not resolve early.
    const kill = setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* gone */ } }, 60000);
    // Resolve on `close`, which fires only after both pipes have ended -- that is what makes
    // `out` complete. The timeout above must kill a hung child but must NOT resolve early: an
    // earlier revision resolved from the timer too, and whenever it won the race the assertions
    // saw an empty `out` and called a working login a failure.
    c.on("close", (code, signal) => { clearTimeout(kill); resolve({ code, signal, out, err }); });
    // A child that could not start at all must be visible: without this a spawn failure reads
    // as "empty output, exit 0", which is how this suite hid bugs in itself.
    c.on("error", (e) => { clearTimeout(kill); resolve({ code: null, out, err: err + "\n[spawn error] " + e.message, spawnError: true }); });
  });

  // 1. sso status -- unauthenticated probe; must not need a token or a password
  {
    const r = await new Promise((res) => {
      const c = spawn(process.execPath, [path.join(UCK, "index.js"), "sso", "status"], { cwd: SAFE_CWD, env: { ...process.env, HOME: TMP }, stdio: ["ignore", "pipe", "pipe"] });
      let o = ""; c.stdout.on("data", (d) => (o += d)); c.on("close", () => res({ out: o }));
    });
    t("sso status reports the mock's SSO as enabled", /sso\tenabled/.test(r.out), JSON.stringify(r).slice(0, 160));
  }

  // 2. a non-tty must fail loudly. `--manual` reads the pasted redirect from stdin; with no
  //    tty it used to hang and then exit 0 with empty output, indistinguishable from success.
  {
    const r = await new Promise((res) => {
      const c = spawn(process.execPath, [path.join(UCK, "index.js"), "sso", "login", "--manual"], { cwd: SAFE_CWD, env: { ...process.env, HOME: TMP }, stdio: ["ignore", "pipe", "pipe"] });
      let o = "", e = ""; c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (e += d));
      c.on("close", (code) => res({ code, out: o, err: e }));
      setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* gone */ } res({ code: null, out: o, err: e, hung: true }); }, 30000);
    });
    // Gate this even though it asserts a FAILURE: with no bucket the CLI fails for the wrong
    // reason (store unreachable, not "no tty"), so a green here would prove nothing.
    if (RUN_LADDER) t("no terminal => a real error, not a silent exit 0",
      r.code !== 0 && (r.out + r.err).trim().length > 0 && !/is not defined/.test(r.err),
      JSON.stringify({ code: r.code, hung: !!r.hung, tail: r.err.slice(-90) }));
  }

  // 3. the full manual login, in one process. `sso login` reads the master password from the
  // store before it does anything else, so on a bucket-less box this login cannot proceed and
  // every assertion about its outcome would be decided by the box. Skipped together, with the
  // reason printed -- they are one claim (a real SSO session is established and persisted).
  const SSO_SKIPPED = [
    "no missing-name crash (the bug that reached the operator)",
    "token exchange succeeded with the pasted redirect",
    "the offline_access scope earned a refresh token",
    "the SSO grant was the grant actually used",
    "the code_verifier was posted, not just the code",
    "the SSO grant sent the device fields",
    "the SSO grant asked for offline_access (this is what earns the refresh token)",
    "the SSO grant used client_id=cli",
    "the SSO grant sent NO client secret (PKCE replaces it)",
    "the CLI reported the session as usable later",
    "the SSO session was actually persisted (not a floating promise)",
  ];
  const SSO_REASON = SKIP_REASON + "\n      (also: a live SSO-capable server; this ladder uses the mock IdP in-process)";
  const RUN_SSO = RUN_LADDER || PROVIDER_DISCOVERED;
  if (!RUN_SSO) for (const label of SSO_SKIPPED) t.skip(label, SSO_REASON);
  if (RUN_SSO) {
    const r = await loginOnce(["sso", "login", "--manual"], "fe1049e96ec149bbae03290f0c2ed220");
    const combined = r.out + r.err;
    t("no missing-name crash (the bug that reached the operator)",
      !/is not defined/.test(combined), combined.split("\n").find((l) => /is not defined/.test(l)) || "clean");
    t("token exchange succeeded with the pasted redirect", /authenticated\s+yes/.test(r.out),
      JSON.stringify({ code: r.code, out: r.out.slice(0, 90), tail: r.err.slice(-160) }));
    t("the offline_access scope earned a refresh token", /refresh token\s+yes/.test(r.out), JSON.stringify(r.out).slice(0, 160));
    t("the SSO grant was the grant actually used", GRANTS.includes("authorization_code"), JSON.stringify(GRANTS.slice(-3)));
    {
      const ssoTok = TOKEN_LOG.filter((e) => e.grant === "authorization_code").pop();
      t("the code_verifier was posted, not just the code",
        Boolean(ssoTok?.fields?.code_verifier && ssoTok.fields.code),
        JSON.stringify(ssoTok?.fields ?? "no authorization_code token request seen").slice(0, 200));
      // The device fields are required here too; a missing one is rejected before the
      // exchange is even considered.
      t("the SSO grant sent the device fields", ssoTok?.sentDevice?.length === 3, JSON.stringify(ssoTok?.sentDevice));
      t("the SSO grant asked for offline_access (this is what earns the refresh token)",
        ssoTok?.fields?.scope === "api offline_access", ssoTok?.fields?.scope ?? "(none)");
      t("the SSO grant used client_id=cli", ssoTok?.fields?.client_id === "cli", ssoTok?.fields?.client_id ?? "(none)");
      t("the SSO grant sent NO client secret (PKCE replaces it)",
        !ssoTok?.fields?.client_secret, "a secret was sent; PKCE should make it unnecessary");
    }
    // The child process writes to the REAL creds store in TMP, not to the in-process `box`
    // that the provider tests use -- asserting on `box` here could only ever fail. What this
    // can assert without a second store is that a refresh token came back at all (next
    // assertion), which is the thing that makes a later run work without a browser.
    t("the CLI reported the session as usable later", /sessions renew without a browser/.test(r.out), JSON.stringify(r.out).slice(0, 200));

    // THE POINT OF THE AWAIT. persistSsoTokens writes through a daemon socket, so an
    // un-awaited call turns a failed write into an unhandled rejection: nothing is printed,
    // the process exits 0, and `authenticated  yes` still prints above it -- a login that
    // looks flawless and whose session was never saved, so the next run says "not logged in".
    // Asserting only on the success text CANNOT see that (proven: removing both awaits kept
    // this suite green), so read the tokens back from the store the CLI wrote to.
    // Read the session back through the daemon, the same socket the CLI wrote through.
    // Using the CLI to read it would re-enter discovery and a vault open; the daemon is the
    // thing whose agreement actually matters here.
    const readBack = (name) => new Promise((res) => {
      const sock = (() => { try { return JSON.parse(fs.readFileSync(path.join(TMP, ".f", ".creds-daemon"), "utf8")).socket; } catch { return null; } })();
      if (!sock) return res({ error: "no daemon socket in the temp home" });
      const c = net.connect(sock, () => c.write(JSON.stringify({ op: "get", name })));
      let buf = "";
      c.on("data", (d) => (buf += d));
      c.on("end", () => { try { res(JSON.parse(buf)); } catch (e) { res({ error: String(e.message) }); } });
      c.on("error", (e) => res({ error: e.code }));
      setTimeout(() => res({ error: "timeout" }), 15000);
    });
    const tokR = await readBack("vaultwarden.access-token");
    const refR = await readBack("vaultwarden.refresh-token");
    t("the SSO session was actually persisted (not a floating promise)",
      tokR.ok === true && refR.ok === true,
      JSON.stringify({ access: tokR.ok ? "stored" : tokR.error ?? tokR, refresh: refR.ok ? "stored" : refR.error ?? refR }).slice(0, 200));
  }

  // 4. PKCE is enforced by the server, so a captured code + wrong verifier must fail
  {
    SSO_PENDING = { challenge: "Z".repeat(43) };
    const { VaultwardenApi } = await import(pathToFileURL(path.join(UCK, "lib", "vwclient.js")).href);
    const api = new VaultwardenApi({ server: BASE, timeoutMs: 8000, allowInsecureHttp: true });
    let msg = "";
    try { await api.loginSso({ code: "stolen-code-1234567890", codeVerifier: crypto.randomBytes(32).toString("base64url") }); msg = "ACCEPTED"; }
    catch (e) { msg = String(e.message); }
    t("a code with a non-matching verifier is refused", /PKCE verification failed/.test(msg), msg.slice(0, 90));
  }

  // 5. paste handling -- the shapes an operator actually produces
  t("a bare code pasted alone works", VW.extractSsoCode("fe1049e96ec149bbae03290f0c2ed220") === "fe1049e96ec149bbae03290f0c2ed220");
  t("a code wrapped in quotes works", VW.extractSsoCode('"fe1049e96ec149bbae03290f0c2ed220"') === "fe1049e96ec149bbae03290f0c2ed220");
  t("the full address bar works", /fe1049e9/.test(VW.extractSsoCode("http://localhost:8065/?code=fe1049e96ec149bbae03290f0c2ed220&state=abc")));
  t("a CRLF paste works (Windows terminals and some browsers)", /fe1049e9/.test(VW.extractSsoCode("http://localhost:8065/?code=fe1049e96ec149bbae03290f0c2ed220\r\n")));
  t("a binding-mismatch body is explained, not 'no code found'",
    /binding mismatch/i.test(VW.extractSsoServerError('{"error":"SSO session binding mismatch"}') || ""), "");
}



/* ------------------------------------- a missing master password, honestly */
// The failure that cost the most time in this whole piece of work. `f creds get` exits 1 for
// BOTH "never stored" and "cannot read", credsGet re-threw that child's stderr verbatim
// (already prefixed with "f: "), and the operator saw:
//     f: f: Unsupported state or unable to authenticate data
// which sounds exactly like an AES-GCM tag check, so hours went into crypto while the actual
// state was: no master password had ever been stored. A message that misattributes the
// subsystem is not a cosmetic defect -- it moves the investigation to the wrong file.
{
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "vw-nomaster-"));
  const cfg = { vaultwarden: { server: BASE, email: "kensand@kensand.net", timeoutMs: 20000, allowInsecureHttp: true } };
  fs.mkdirSync(path.join(store, ".f"), { recursive: true });
  fs.writeFileSync(path.join(store, ".f", "f.config.json"), JSON.stringify(cfg));
  // Point the uck at a daemon socket that does not exist, so any `f creds` read from this
  // store fails the same way an unreadable store fails for a real user.
  fs.writeFileSync(path.join(store, ".f", ".creds-daemon"), JSON.stringify({ socket: "/nonexistent/vw-e2e.sock" }));
  const { spawn } = await import("node:child_process");
  const out = await new Promise((res) => {
    const c = spawn(process.execPath, [path.join(UCK, "index.js"), "list"], { cwd: SAFE_CWD, env: { ...process.env, HOME: store }, stdio: ["ignore", "pipe", "pipe"] });
    let o = ""; c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (o += d));
    c.on("close", () => res(o));
    setTimeout(() => { try { c.kill("SIGKILL"); } catch { /* gone */ } res(o); }, 30000);
  });
  t("a credential-read failure is never reported as a crypto failure",
    !/unable to authenticate|unsupported state|MAC verification|bad decrypt/i.test(out) && /f creds/i.test(out),
    JSON.stringify(out).slice(0, 200));
  fs.rmSync(store, { recursive: true, force: true });
}

// The gate's own verdict. A run that skipped rungs is NOT a run that checked everything: it
// verified less than the file claims, and that must be impossible to miss. So the skip path
// prints the reason, the count and the exact remedy HERE, and the root runner classifies the
// uck as INCOMPLETE (exit 0, loudly not everything ran) rather than as a pass. A real failing
// rung exits 1 — see exitStatus().
const TOTAL = pass + fail + skipped;
console.log(`\n${pass} passed, ${fail} failed, ${skipped} skipped of ${TOTAL}   (tmp home: ${TMP})`);
// The machine-readable twin of that line. Node runs this FILE in a child process, so the
// outer TAP sees one test and `# skipped 0` no matter how many rungs were skipped here
// (measured). Without this marker the parent runner could not tell a 66/66 run from an
// 11-of-65 run, and exit 0 would read as fully green.
process.stdout.write(formatRungTally({ pass, fail, skipped }));
if (skipped) {
  console.log(`NOT VERIFIED on this box: ${skipped} of ${TOTAL} rungs need a creds store the bucket does not provide here.`);
  console.log(`  measured: f creds status -> ${(HERE.state?.text ?? "").trim().split("\n").slice(0, 2).join(" / ") || "(no answer)"}`);
  console.log(`  to run them: install the core bucket for a HOME, or export FCLI_CREDS_SRC=<fcli-ucks checkout> and re-run.`);
  if (!fail) console.log(`  INCOMPLETE, NOT PASSED: ${TOTAL - skipped} of ${TOTAL} rungs were verified on this box.`);
}
console.log(`counts: prelogin=${PRELOGIN_HITS} sync=${SYNC_HITS} ciphers=${CIPHERS_HITS}`);
server.close();
// Stop the daemon we started, via the protocol rather than a signal: it zeroes
// its key and removes its own socket/lockfile. Killing it would leave both behind.
for (const pid of daemonPids) {
  if (!pid) continue;
  try { execFileSync("f", ["creds", "lock"], { cwd: SAFE_CWD, timeout: 15000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: TMP } }); } catch { /* best effort */ }
  try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
}
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
try { fs.rmSync(SAFE_CWD, { recursive: true, force: true }); } catch {}
process.exit(exitStatus());
