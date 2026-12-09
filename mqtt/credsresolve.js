// Shared credential resolution for f ucks that authenticate (f fj, f gh, f ha, …).
//
// Why this exists: every uck that needs a token had rolled its own creds lookup
// as "a one-shot socket read, and never block". That deliberately fast path is
// also blind — it could not see the provider layer that `f creds get` now runs
// on a local miss, so a host whose credential lives only in Vaultwarden looked
// identical to "not configured". This helper gives one code path with provenance
// and an explicit reason, so callers can report what actually happened.
//
// Contract:
//   resolveCred({ names, flagToken, envVars, credsApi, waitMs, localOnly })
//     -> { token, src }                          success
//     -> { token: null, reason, host?, detail? } failure, with a reason that
//                                                 names the fix
//
// reasons:
//   no-names    nothing to look up (bad/absent base URL)
//   locked      creds store is locked            -> `f creds unlock`
//   unset       unlocked, no local value, no provider hit -> `f creds set <name> <value>` or add the item to the vault
//   wait-timeout --wait elapsed without a value
//   provider    a provider was reachable but errored (vault locked, dns, 2FA) —
//               `detail` carries its message; do NOT report this as "unset"
//
// It never blocks unless waitMs is given, and it never prints.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const F = path.join(process.env.HOME ?? "", ".f");

/**
 * Unlocked-and-has-time-left state, from the lockfile. FALLBACK ONLY.
 *
 * CONTRACT C0: ask creds, do not peek. A permanent unlock
 * (`f creds unlock --permanent`) writes no usable `ttl`, so the ttl arithmetic is
 * NaN, this returns null, and a caller that treats null as "locked" disagrees with
 * `f creds status`. `permanent`/ttl-less is OPEN; and when a credsApi exists this
 * function must not be the thing that answers the question at all.
 */
export function credsUnlocked() {
  let lf;
  try {
    lf = JSON.parse(fs.readFileSync(path.join(F, ".creds-daemon"), "utf8"));
  } catch {
    return null;
  }
  if (!lf?.pid) return null;
  try {
    process.kill(lf.pid, 0); // liveness only
  } catch {
    return null;
  }
  if (lf.permanent === true || lf.ttl == null || !Number.isFinite(lf.ttl)) {
    return { remainingMs: Infinity, socket: lf.socket, permanent: true };
  }
  const remainingMs = lf.start + lf.ttl * 1000 - Date.now();
  return remainingMs > 0 ? { remainingMs, socket: lf.socket } : null;
}

/** Raw daemon read over the socket — used when the creds uck is unavailable. */
/**
 * Raw daemon read over the socket — used when the creds uck is unavailable.
 *
 * Bound and destroyed: this resolves `null` rather than rejecting, so before this
 * fix a wedged daemon turned into a promise that never resolved AND a socket handle
 * that kept the event loop alive forever. Every terminal path now destroys the socket
 * and clears the timer (mirrors core creds `setTimeout(...).unref()`).
 */
export function rawSocketGet(name, socketPath, timeoutMs = Number(process.env.F_CREDS_TIMEOUT_MS || 5000)) {
  return new Promise((resolve) => {
    let buf = "", settled = false;
    let client;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.destroy(); } catch { /* already gone */ }
      resolve(value);
    };
    const timer = setTimeout(() => settle(null), timeoutMs);
    timer.unref(); // the timer must never be what keeps the loop alive
    client = net.connect(socketPath ?? path.join(F, ".creds.sock"), () => {
      client.write(JSON.stringify({ op: "get", name }));
    });
    client.on("data", (c) => (buf += c));
    client.on("end", () => {
      try {
        const r = JSON.parse(buf);
        settle(r.ok ? (r.value ?? null) : null);
      } catch {
        settle(null);
      }
    });
    client.on("error", () => settle(null));
  });
}

/**
 * Classify a thrown value from the credsApi ladder.
 * "locked" | "missing" | "error" — structural (.kind) when credsApi.version
 * >= 1, message-based fallback otherwise (see fcli-ucks/lib/creds-error.js).
 */
function classifyCredsError(e) {
  const kind = e && e.kind;
  if (kind === "locked") return "locked";
  if (kind === "missing") return "missing";
  if (kind === "provider" || kind === "other") return "error";
  const m = (e && e.message) || String(e);
  if (/locked/i.test(m)) return "locked";
  if (/no such cred/i.test(m)) return "missing";
  return "error";
}

/**
 * Look a credential up by each candidate name, in order.
 *
 * Prefers the creds uck's own API (which runs the provider ladder and mirrors
 * hits); falls back to a direct socket read, which sees only local values — in
 * that case `src` is marked "(local only)" so a miss is not mistaken for "the
 * vault has nothing".
 */
export async function resolveCred({ names, flagToken, envVars = {}, credsApi, waitMs = 0, localOnly = false, timeoutMs = 20000 }) {
  if (typeof flagToken === "string" && flagToken) return { token: flagToken, src: "--token" };
  for (const [env, val] of Object.entries(envVars)) {
    if (val) return { token: val, src: env };
  }
  const list = (Array.isArray(names) ? names : [names]).filter(Boolean);
  if (!list.length) return { token: null, src: null, reason: "no-names" };

  // CONTRACT C0: creds answers the open/closed question. The lockfile is consulted
  // ONLY when there is no credsApi to ask — a published `f` hands
  // ctx = {fVersion, ucks, self} with no credsApi, which is the one case where a
  // raw read is the only interface there is. Peeking first is the split-brain this
  // file used to carry: `state` was null under a permanent unlock (no usable ttl),
  // `!state` short-circuited to `reason: "locked"`, and the credsApi branch below
  // was unreachable — so `f mqtt` said "creds are locked" beside a `f creds status`
  // that said "unlocked".
  const peeked = !credsApi;
  const state = peeked ? credsUnlocked() : null;
  if (peeked && !state) {
    return { token: null, src: null, reason: "locked", host: list[0] };
  }

  // Fast path: the creds uck, which knows about providers.
  if (!localOnly && credsApi && typeof credsApi.resolve === "function") {
    let providerError = null;
    for (const name of list) {
      try {
        const r = await withTimeout(credsApi.resolve(name), timeoutMs, `creds lookup '${name}'`);
        if (r?.value != null && r.value !== "") return { token: r.value, src: r.source ?? `creds:${name}`, warning: r.warning };
      } catch (e) {
        // Distinguish "a provider choked" from "nothing has this name", so the
        // caller cannot tell the user to set a cred that does exist in the vault.
        // Structural first (CredsError.kind), message fallback for old creds.
        if (classifyCredsError(e) === "error") {
          providerError = { host: name, detail: e?.message ?? String(e) };
        }
        if (classifyCredsError(e) === "locked") return { token: null, src: null, reason: "locked", host: name };
        /* try the next candidate name */
      }
    }
    if (providerError) return { token: null, src: null, reason: "provider", ...providerError };
    // credsApi.resolve throws on a plain miss; reach the value only above.
    return { token: null, src: null, reason: "unset", host: list[0] };
  }

  // No `resolve`, but creds is still the authority on open vs locked (C0): use its
  // ladder of narrower verbs rather than trusting the lockfile. `--wait` is only
  // honoured here, because without credsApi there is nothing to wait on.
  if (credsApi && typeof credsApi.wait === "function" && waitMs) {
    try {
      for (const name of list) {
        const v = await credsApi.wait(name, { timeout: waitMs });
        if (v != null && v !== "") return { token: v, src: `creds:${name} (waited)` };
      }
    } catch {
      return { token: null, src: null, reason: "wait-timeout", host: list[0] };
    }
    return { token: null, src: null, reason: "wait-timeout", host: list[0] };
  }
  if (credsApi && typeof credsApi.get === "function") {
    for (const name of list) {
      try {
        const v = await withTimeout(credsApi.get(name), timeoutMs, `creds get '${name}'`);
        if (v != null && v !== "") return { token: v, src: `creds:${name}` };
      } catch (e) {
        if (classifyCredsError(e) === "locked") return { token: null, src: null, reason: "locked", host: name };
        if (classifyCredsError(e) === "error") {
          return { token: null, src: null, reason: "provider", host: name, detail: e?.message ?? String(e) };
        }
        /* plain miss: next candidate */
      }
    }
    return { token: null, src: null, reason: "unset", host: list[0] };
  }

  // Fallback: local-only socket read. Reached only with no credsApi at all.
  // A provider-backed cred lives under `mirror:<name>`, so a bare read misses it.
  for (const name of list) {
    for (const key of [name, `mirror:${name}`]) {
      const v = await rawSocketGet(key, state?.socket);
      if (v != null && v !== "") return { token: v, src: `creds:${name} (local only)`, localOnly: true };
    }
  }
  return { token: null, src: null, reason: "unset", host: list[0], localOnly: true };
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]);
}

/** Strip protocol + path from a base URL, keeping any port. */
export function hostFromUrl(url) {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return String(url).replace(/^[a-z]+:\/\//, "").split("/")[0] || null;
  }
}

/** Candidate cred names for a base URL: host:port first, then bare host. */
export function credNamesFor(base) {
  const host = hostFromUrl(base);
  if (!host) return [];
  return host.includes(":") ? [host, host.split(":")[0]] : [host];
}

/** One-line remediation text for a failure, phrased per reason. */
export function credHint(res, { credName, envName } = {}) {
  const name = credName ?? res.host ?? "<name>";
  switch (res.reason) {
    case "locked":
      return `creds are locked — unlock them: f creds unlock`;
    case "unset":
      return res.localOnly
        ? `no cred named '${name}' (checked the local store only — a provider lookup was not possible from this uck)`
        : `no cred named '${name}' — store it: f creds set ${name} <token>\n` +
          `  or serve it from the vault: f vaultwarden list --search ${name} (see 'f vaultwarden map' if the item exists under another name)`;
    case "provider":
      return `a credential provider was reachable but failed for '${name}':\n  ${res.detail}\n  fix that first — the value may exist in the vault already`;
    case "wait-timeout":
      return `timed out waiting for '${name}' — set it in another terminal: f creds fill ${name}`;
    case "no-names":
      return "nothing to look up — no base URL/hostname was resolved";
    default:
      return `credential '${name}' unavailable (${res.reason})`;
  }
}

export default { resolveCred, credsUnlocked, rawSocketGet, hostFromUrl, credNamesFor, credHint };
