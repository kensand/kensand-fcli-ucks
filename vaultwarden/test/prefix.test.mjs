// Cred-name field prefixes: `username:<name>`, `password:<name>`, `totp:<name>`,
// `note:<name>`, `uri:<name>`, `field:<fieldname>:<name>` — the prefix spelling of
// the `::` suffix, resolved to the same value.
//
//   node vaultwarden/test/prefix.test.mjs
//
// Fully offline: no vault, no network, no `f`. findValue() is pure over a list of
// VaultItems built with the real VaultItem against a local AES key; the provider
// test stands in for openVault() by answering from a short-lived local HTTP
// server that serves one sync payload, so credentialProvider.resolve() runs its
// real code path (config -> store -> vault -> findValue -> value) and returns
// only the field's value.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// Isolate BEFORE index.js is imported: F and CONFIG are computed at module load
// from $HOME, so a throwaway home has to be in place first (the real ~/.f is
// never read or written by this suite).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "f-vw-prefix-"));
const savedHome = process.env.HOME;
process.env.HOME = TMP;
fs.mkdirSync(path.join(TMP, ".f"), { recursive: true });

const here = path.dirname(fileURLToPath(import.meta.url));
const UCK = path.join(here, "..");

let pass = 0, fail = 0;
const t = async (label, fn) => {
  try { await fn(); pass++; console.log(`ok   ${label}`); }
  catch (e) { fail++; console.log(`FAIL ${label}\n     ${String(e?.message ?? e).split("\n").join("\n     ").slice(0, 800)}`); }
};

const C = await import(pathToFileURL(path.join(UCK, "lib", "vwclient.js")).href);

/* ------------------------------------------------------------ the vault in memory */

const keys = { encKey: crypto.randomBytes(32), macKey: crypto.randomBytes(32) };
const enc = (s) => C.encryptString(s, keys);
const loginCipher = (id, name, { username, password, totp, uris = [], fields = [], notes } = {}) => ({
  id, type: C.CIPHER_TYPE.LOGIN,
  name: name == null ? null : enc(name),
  notes: notes == null ? null : enc(notes),
  login: {
    username: username == null ? null : enc(username),
    password: password == null ? null : enc(password),
    totp: totp == null ? null : enc(totp),
    uris: uris.map((uri) => ({ uri: enc(uri), match: null })),
  },
  fields: fields.map(([n, v]) => ({ name: enc(n), value: enc(v), type: 0 })),
});
const item = (raw) => new C.VaultItem(raw, keys);

const items = [
  item(loginCipher("id-gh", "github.com", {
    username: "kensand", password: "ghp_secret", totp: "JBSWY3DPEHPK3PXP",
    uris: ["https://github.com", "https://api.github.com"],
    notes: "personal access token", fields: [["scope", "repo,gist"], ["host name", "gh.example"], ["a:b", "colon-value"]],
  })),
  item(loginCipher("id-fj", "forgejo.kensand.net", { username: "kenny", password: "fj_secret", uris: ["https://forgejo.kensand.net"] })),
  // An item literally named like a cred with a prefix. Unreachable as a bare
  // name (documented); reachable with the `::` suffix or a map entry.
  item(loginCipher("id-tricky", "username:something", { username: "tricky-user", password: "tricky-pass" })),
  item(loginCipher("id-nonword", "login:notafield", { username: "nw-user", password: "nw-pass" })),
  // No totp, no password: only username + a note.
  item(loginCipher("id-nopass", "nopass.example", { username: "only-user", uris: ["https://nopass.example"] })),
];

const VW = await import(pathToFileURL(path.join(UCK, "index.js")).href);
const { findValue, splitCredName } = VW;
const cfg = { map: {}, extraNames: {} };

/* -------------------------------------------------------- the parse is explicit */

await t("prefix parses to key + at-field suffix", () => {
  assert.deepEqual(splitCredName("username:github.com"), { key: "github.com", suffix: "username" });
  assert.deepEqual(splitCredName("password:My Item"), { key: "My Item", suffix: "password" });
  assert.deepEqual(splitCredName("totp:github.com"), { key: "github.com", suffix: "totp" });
  assert.deepEqual(splitCredName("note:github.com"), { key: "github.com", suffix: "note" });
  assert.deepEqual(splitCredName("uri:github.com"), { key: "github.com", suffix: "uri" });
  assert.deepEqual(splitCredName("field:scope:github.com"), { key: "github.com", suffix: "field:scope" });
  assert.deepEqual(splitCredName("  Username : github.com  "), { key: "github.com", suffix: "username" }, "field word is case-insensitive");
});

await t("non-field words and bare hosts are not prefixes", () => {
  assert.deepEqual(splitCredName("github.com"), { key: "github.com", suffix: undefined });
  assert.deepEqual(splitCredName("login:notafield"), { key: "login:notafield", suffix: undefined });
  assert.deepEqual(splitCredName("github.com:8443"), { key: "github.com:8443", suffix: undefined });
  assert.deepEqual(splitCredName("https://github.com/x"), { key: "https://github.com/x", suffix: undefined });
  assert.deepEqual(splitCredName("username:"), { key: "username:", suffix: undefined }, "empty rest cannot be a prefix");
  assert.deepEqual(splitCredName("field:scope"), { key: "field:scope", suffix: undefined }, "field: needs a name AND a key");
});

await t("suffix wins over a prefix — no suffix is added on top", () => {
  assert.deepEqual(splitCredName("username:github.com::totp"), { key: "username:github.com", suffix: "totp" });
  assert.deepEqual(splitCredName("github.com::username"), { key: "github.com", suffix: "username" });
});

await t("field:<fname>:<rest> splits at the LAST colon; a colon in fname is documented-ambiguous", () => {
  assert.deepEqual(splitCredName("field:host name:github.com"), { key: "github.com", suffix: "field:host name" });
  assert.deepEqual(splitCredName("field:a:b:github.com"), { key: "github.com", suffix: "field:a:b" }, "last colon wins → fname 'a:b'");
});

/* -------------------------------------- prefix == suffix for every field, every form */

for (const [field, expected] of [
  ["username", "kensand"], ["password", "ghp_secret"], ["totp", "JBSWY3DPEHPK3PXP"],
  ["note", "personal access token"], ["uri", "https://github.com"],
  ["field:scope", "repo,gist"], ["field:host name", "gh.example"], ["field:a:b", "colon-value"],
]) {
  await t(`host lookup: ${field}:github.com === github.com::${field}`, () => {
    const pre = findValue(`${field}:github.com`, items, cfg);
    const suf = findValue(`github.com::${field}`, items, cfg);
    assert.equal(pre.value, expected, JSON.stringify(pre));
    assert.deepEqual({ ...pre, via: 0 }, { ...suf, via: 0 });
    assert.equal(pre.via, "name", "item literally named github.com → name wins over uri");
  });
}

await t("item-name lookup: username:forgejo.kensand.net === forgejo.kensand.net::username (name wins over host)", () => {
  const pre = findValue("username:forgejo.kensand.net", items, cfg);
  const suf = findValue("forgejo.kensand.net::username", items, cfg);
  assert.equal(pre.value, "kenny");
  assert.equal(pre.via, "name");
  assert.equal(suf.via, "name");
  assert.equal(pre.field, "username");
});

await t("item-id lookup works under a prefix", () => {
  const pre = findValue("username:id-gh", items, cfg);
  assert.equal(pre.value, "kensand");
  assert.equal(pre.via, "id");
  assert.equal(pre.field, "username");
  assert.equal(findValue("password:id-gh", items, cfg).value, "ghp_secret");
});

await t("default (no prefix) still returns the password; prefix defaults nothing", () => {
  assert.equal(findValue("forgejo.kensand.net", items, cfg).value, "fj_secret");
  assert.equal(findValue("forgejo.kensand.net", items, cfg).field, "password");
});

/* ---------------------------------------------------------------- edge cases */

await t("an item literally named 'username:something' cannot be reached as a bare name (documented)", () => {
  // The prefix rule is lexical: `username:` + rest ⇒ field username, key 'something'.
  // 'something' is not a known item, so this is a clean miss, NOT the tricky item.
  const r = findValue("username:something", items, cfg);
  assert.equal(r.value, undefined);
  assert.ok(r.none, JSON.stringify(r));
  // Reachable with the suffix form, which is the documented escape hatch.
  const s = findValue("username:something::password", items, cfg);
  assert.equal(s.value, "tricky-pass");
  assert.equal(s.item.id, "id-tricky");
  // ... and 'username:something::username' reads the tricky item's username.
  assert.equal(findValue("username:something::username", items, cfg).value, "tricky-user");
});

await t("a word that is not a field word stays part of the item name", () => {
  const r = findValue("login:notafield", items, cfg);
  assert.equal(r.value, "nw-pass");
  assert.equal(r.via, "name");
  assert.equal(findValue("username:login:notafield", items, cfg).value, "nw-user");
});

await t("both forms: username:github.com::totp treats the whole text before :: as the key (suffix wins)", () => {
  const r = findValue("username:github.com::totp", items, cfg);
  assert.equal(r.value, undefined);
  assert.ok(r.none, "no item is named 'username:github.com' — must not silently drop the prefix");
});

await t("map entries: prefixed name applies the field to a map target (name or id), map target's own ::field stays the default", () => {
  const c = {
    map: {
      "gh-name": "github.com",
      "gh-by-id": "id-gh",
      "gh-pinned": "id-gh::username",
    },
    extraNames: {},
  };
  // target by name, prefix asks for username
  assert.equal(findValue("username:gh-name", items, c).value, "kensand");
  assert.equal(findValue("username:gh-name", items, c).field, "username");
  assert.equal(findValue("username:gh-name", items, c).via, "map");
  // target by id
  const byId = findValue("totp:gh-by-id", items, c);
  assert.equal(byId.value, "JBSWY3DPEHPK3PXP");
  assert.equal(byId.field, "totp");
  assert.equal(byId.via, "map");
  // the map target's own ::field is used when the name carries no field ...
  assert.equal(findValue("gh-pinned", items, c).value, "kensand");
  // ... and a prefix on the name REPLACES the target's ::field (the name is the
  // caller's request; the target's is only the fallback). Documented, tested.
  assert.equal(findValue("password:gh-pinned", items, c).value, "ghp_secret");
});

await t("map target by id under a prefix, with no ::field anywhere", () => {
  const c = { map: { "gh-id-only": "id-gh" }, extraNames: {} };
  assert.equal(findValue("note:gh-id-only", items, c).value, "personal access token");
  assert.equal(findValue("password:gh-id-only", items, c).value, "ghp_secret");
  assert.equal(findValue("gh-id-only", items, c).value, "ghp_secret");
});

await t("missing field under a prefix -> unknown with what the item HAS (not null, not none)", () => {
  const r = findValue("totp:nopass.example", items, cfg);
  assert.equal(r.value, undefined);
  assert.equal(r.none, undefined, "must not be a clean miss: the item EXISTS");
  assert.match(r.unknown, /has no totp \(has: username\)/);
  const r2 = findValue("password:nopass.example", items, cfg);
  assert.match(r2.unknown, /has no password \(has: username\)/);
  const r3 = findValue("field:nosuch:id-gh", items, cfg);
  assert.match(r3.unknown, /has no field:nosuch/);
  assert.match(r3.unknown, /field:scope/);
  const r4 = findValue("username:id-tricky", items, cfg);
  assert.equal(r4.value, "tricky-user");
  assert.match(findValue("totp:id-tricky", items, cfg).unknown, /has: username, password/);
});

await t("map hit with a missing field under a prefix -> unknown naming the item's fields", () => {
  const c = { map: { "np": "nopass.example" }, extraNames: {} };
  const r = findValue("totp:np", items, c);
  assert.match(r.unknown, /map entry 'np' -> 'nopass\.example' has no value \(item has: username\)/);
});

await t("ambiguity handling is unchanged by a prefix", () => {
  const dup = items.concat([item(loginCipher("id-gh2", "github.com", { username: "kensand-work", password: "ghp_work" }))]);
  const plain = findValue("github.com", dup, cfg);
  const pre = findValue("username:github.com", dup, cfg);
  assert.ok(plain.ambiguous?.length === 2);
  assert.ok(pre.ambiguous?.length === 2);
  assert.equal(pre.reason, plain.reason);
  // same for item names
  const byName = findValue("username:forgejo.kensand.net", dup, cfg);
  assert.equal(byName.via, "name", "forgejo is unique by name → still resolves");
});

await t("unknown name with a prefix stays a clean miss (so creds may negative-cache it)", () => {
  const r = findValue("username:totally-absent-host.example", items, cfg);
  assert.ok(r.none, JSON.stringify(r));
  assert.equal(r.unknown, undefined);
  assert.equal(r.value, undefined);
});

/* --------------------------------------------------- provider-level: resolve() */

// A local HTTP server speaking just enough Vaultwarden for openVault()'s CI
// (session-with-access-token) path: prelogin (KDF params), then the ciphers sync.
// The master password lives in the stub creds store; the keys are derived by the
// client, so this exercises deriveKeys -> unwrap -> decryptVault -> findValue.
const MP = "prefix-test-master-password";
const EMAIL = "prefix@example.test";
const ITER = 6000;
const masterKey = C.makeMasterKey(MP, EMAIL, ITER);
const stretched = C.stretchMasterKey(masterKey);
const symBlob = Buffer.concat([keys.encKey, keys.macKey]);
const wrapKey = (buf, k) => {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv("aes-256-cbc", k.encKey, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  const mac = crypto.createHmac("sha256", k.macKey).update(iv).update(ct).digest();
  return `2.${iv.toString("base64")}|${ct.toString("base64")}|${mac.toString("base64")}`;
};
const profileKey = wrapKey(symBlob, stretched);
const payload = {
  profile: { id: "user-1", key: profileKey, privateKey: null },
  ciphers: items.map((i) => {
    const raw = i.raw;
    return { ...raw, encryptedFor: "user-1" };
  }),
  folders: [],
};

const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url.includes("/identity/connect/token")) {
    res.end(JSON.stringify({ access_token: "tok", expires_in: 3600, token_type: "Bearer", KdfIterations: ITER, Key: null }));
    return;
  }
  if (req.url.includes("/accounts/prelogin")) {
    res.end(JSON.stringify({ kdf: 0, kdfIterations: ITER, kdfMemory: null, kdfParallelism: null }));
    return;
  }
  if (req.url.includes("/sync")) {
    res.end(JSON.stringify(payload));
    return;
  }
  if (req.url.includes("/ciphers")) {
    res.end(JSON.stringify({ object: "list", data: payload.ciphers, continuationToken: null }));
    return;
  }
  res.statusCode = 404;
  res.end("{}");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;

fs.writeFileSync(path.join(TMP, ".f", "f.config.json"), JSON.stringify({
  vaultwarden: {
    server: `http://127.0.0.1:${PORT}`, email: EMAIL, allowInsecureHttp: true,
    map: { "gh-by-id": "id-gh", "gh-name": "github.com" },
  },
}));

// Stub `f` creds store: the provider's credsGet/credsStatus spawn `f`.
const STORE_FILE = path.join(TMP, "store.json");
const STORE = { "vaultwarden.master-password": MP };
fs.writeFileSync(STORE_FILE, JSON.stringify(STORE));
const binDir = path.join(TMP, "bin");
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, "f"), `#!/usr/bin/env node
const fs = require("node:fs");
const FILE = ${JSON.stringify(STORE_FILE)};
const load = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return {}; } };
const args = process.argv.slice(2);
if (args[0] === "creds" && args[1] === "status") { console.log("unlocked"); process.exit(0); }
if (args[0] === "creds" && args[1] === "get") {
  const v = load()[args[2]];
  if (v === undefined) { console.error("no such cred"); process.exit(1); }
  process.stdout.write(v); process.exit(0);
}
if (args[0] === "creds" && args[1] === "set") { const s = load(); s[args[2]] = args[3]; fs.writeFileSync(FILE, JSON.stringify(s)); process.exit(0); }
if (args[0] === "creds" && args[1] === "rm") { const s = load(); delete s[args[2]]; fs.writeFileSync(FILE, JSON.stringify(s)); process.exit(0); }
process.exit(1);
`);
fs.chmodSync(path.join(binDir, "f"), 0o755);
const savedPath = process.env.PATH;
process.env.PATH = `${binDir}:${savedPath}`;
{
  const r = spawnSync(path.join(binDir, "f"), ["creds", "status"], { encoding: "utf8" });
  if (r.status !== 0 || r.stdout.trim() !== "unlocked") throw new Error("the stub `f` does not answer creds status as unlocked — every provider assertion below would be vacuous");
}

// openVault() ending a successful decrypt calls writeKeyCache() -> credsSet(),
// which writes to the creds DAEMON's socket read from ~/.f/.creds-daemon
// (JSON {"socket": ...}, NOT the creds store). Stand a tiny daemon up on a
// temp socket so the key-cache write lands somewhere real instead of throwing
// "creds are locked" after the vault was already opened and the value found.
const SOCK = path.join(TMP, "creds.sock");
const daemon = net.createServer((c) => {
  let buf = "";
  c.on("data", (d) => {
    buf += d;
    try {
      const req = JSON.parse(buf);
      buf = "";
      if (req.op === "set") { STORE[req.name] = req.value; try { fs.writeFileSync(STORE_FILE, JSON.stringify(STORE)); } catch {} }
      c.end(JSON.stringify({ ok: true }));
    } catch { /* wait for more */ }
  });
});
await new Promise((r) => daemon.listen(SOCK, r));
fs.writeFileSync(path.join(TMP, ".f", ".creds-daemon"), JSON.stringify({ socket: SOCK }));

const resolve = (name) => VW.credentialProvider.resolve(name);

try {
  await t("provider resolve: username:github.com returns the field value only", async () => {
    assert.equal(await resolve("username:github.com"), "kensand");
    assert.equal(await resolve("github.com::username"), "kensand");
    assert.equal(await resolve("github.com"), "ghp_secret");
    assert.equal(await resolve("password:github.com"), "ghp_secret");
    assert.equal(await resolve("totp:github.com"), "JBSWY3DPEHPK3PXP");
    assert.equal(await resolve("note:github.com"), "personal access token");
    assert.equal(await resolve("uri:github.com"), "https://github.com");
    assert.equal(await resolve("field:scope:github.com"), "repo,gist");
  });
  await t("provider resolve: prefixed map name and prefixed item id", async () => {
    assert.equal(await resolve("username:gh-by-id"), "kensand");
    assert.equal(await resolve("totp:id-gh"), "JBSWY3DPEHPK3PXP");
    assert.equal(await resolve("field:host name:gh-name"), "gh.example");
  });
  await t("provider resolve: missing field REJECTS with the unknown error (never null)", async () => {
    await assert.rejects(resolve("totp:nopass.example"), /has no totp \(has: username\)/);
    await assert.rejects(resolve("password:id-nopass"), /has no password/);
  });
  await t("provider resolve: unknown name still returns null (clean miss, not an error)", async () => {
    assert.equal(await resolve("username:totally-absent-host.example"), null);
  });
  await t("provider resolve: ambiguous host under a prefix throws the same ambiguity error", async () => {
    // forgejo has both a name and a host, and they are the same string; the name wins.
    assert.equal(await resolve("username:forgejo.kensand.net"), "kenny");
    // two items on one host -> ambiguous
    // names deliberately NOT the host, so the ambiguity is a uri-host ambiguity
    // (two items list https://dup.example) and not a name hit.
    const dupItem = item(loginCipher("id-dup", "dup one", { username: "u1", password: "p", uris: ["https://dup.example"] }));
    const dupItem2 = item(loginCipher("id-dup2", "dup two", { username: "u2", password: "p2", uris: ["https://dup.example"] }));
    payload.ciphers.push({ ...dupItem.raw, encryptedFor: "user-1" }, { ...dupItem2.raw, encryptedFor: "user-1" });
    await assert.rejects(resolve("username:dup.example"), /ambiguous|2 vault items list a uri/);
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
  process.env.HOME = savedHome;
  process.env.PATH = savedPath;
  server.close();
  daemon.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
