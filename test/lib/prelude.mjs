// The child-side prelude for test/lib/drive-uck.mjs. It runs BEFORE the uck module is
// imported, which is the only order that works: an uck that captures `fetch` at import,
// or fixes its store path with `const F = path.join(process.env.HOME, ".f")`, cannot be
// intercepted afterwards.
//
// Three seams, each there to make an offline claim observable instead of asserted in a
// comment:
//
//   fetch        replaced with a recorder. A request is recorded and answered from
//                F_FAKE_RESP; nothing is ever sent. A suite asserts on the URL, method,
//                headers and body the uck WOULD have used. An uck that starts calling a
//                live host shows up as a recorded URL nobody scripted, which is an error,
//                not a plausible read of somebody's real Grafana.
//   credsApi     the store boundary (CONTRACT C0: `resolveCred` is the only way an uck
//                asks the store, `credHint` is the only source of remediation wording).
//                F_FAKE_CREDS states what the store answers, including the locked /
//                provider / timeout shapes a real box can only produce by having an outage.
//   child_process recorded, and under F_FAKE_CHILD_STUB=1 also suppressed. Several of
//                these ucks shell out (`f creds lookup`, `jq`, `which blender`,
//                `xdg-open`, `f creds set`). Suppression matters even where the honest
//                answer is "it should not spawn at all": a stubbed `f` on PATH is a
//                process that COULD be reached, so a suite proves the claim by observing
//                zero spawns rather than by hoping nothing local answers.
//
// Nothing here decides what a test concludes. It removes the ability to touch the world
// and reports what was attempted.

import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RECORD = { fetch: [], child: [], asked: [], env: {} };

// THE LOOPBACK GUARD. An offline suite must not be able to reach a real service, and
// "offline" includes localhost: a dev box routinely runs the very thing under test (a
// blender server on 9876, an uptime-kuma, a grocy), in which case an "offline" assertion
// silently grades the live system. A suite that WANTS to talk to a local fixture sets
// F_ALLOW_LOCAL_NET to a comma-separated list of ports or host:port pairs (e.g.
// `9876,127.0.0.1:54321`); anything else on 127.0.0.0/8 or ::1 is refused. A port of 0
// (e.g. `127.0.0.1:0`) allows any ephemeral port for that host: a fixture that calls
// listen(0) only learns its real port after the allow-list is built, so matching the
// literal 0 against the OS-assigned port would reject the very fixture the suite meant
// to allow.
const LOCAL_ALLOW = [];
if (process.env.F_ALLOW_LOCAL_NET) {
  for (const raw of process.env.F_ALLOW_LOCAL_NET.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    let host = null;
    let port = entry;
    if (entry.startsWith("[")) {
      const end = entry.indexOf("]");
      if (end > 0) {
        host = entry.slice(1, end);
        port = entry.slice(end + 1).replace(/^:/, "");
      }
    } else if (entry.includes(":")) {
      const i = entry.lastIndexOf(":");
      host = entry.slice(0, i);
      port = entry.slice(i + 1);
    }
    LOCAL_ALLOW.push({
      host: host == null ? null : host.replace(/^\[|\]$/g, "").toLowerCase(),
      port: String(port),
    });
  }
}
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);
export function localGuard(host, port) {
  const h = String(host ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOCAL_HOSTS.has(h) && !h.startsWith("127.")) return;
  const p = String(port);
  for (const rule of LOCAL_ALLOW) {
    if (rule.host != null && rule.host !== h) continue;
    if (rule.port === "0" || rule.port === p) return;
  }
  throw new Error(
    `prelude: blocked a loopback connect to ${h}:${port} — an offline suite must not reach a ` +
      `real service, and on a dev box localhost is where the real one lives. Use ` +
      `F_ALLOW_LOCAL_NET=<port|host:port> in the suite (0 allows an ephemeral fixture port), ` +
      `or skip the row.`,
  );
}

// THE RECORD CHANNEL. Every refusal in these ucks ends with process.exit(1) — kitchenowl's
// and grocy's err(), grafana's, ddg's and kuma's fail(), pi-models — and a buffered stdout
// write is lost when the process exits, so the refusals are precisely the cases whose
// records would vanish. fd 3 is unbuffered, so the driver passes it and the prelude writes
// the record there synchronously at every exit and on 'exit'. F_RECORD_FD stays set in the
// child, which means the file descriptor must be valid; drive() always passes one.
const REC_FD = process.env.F_RECORD_FD ? Number(process.env.F_RECORD_FD) : null;
const REC_FILE = process.env.F_RECORD_FILE || null;

function flushRecord() {
  // A newline-delimited channel: two flushes can happen (the driver tail and
  // process.exit), so each record is one line and the driver reads the last.
  const line = JSON.stringify(RECORD) + "\n";
  if (REC_FILE && REC_FD == null) {
    try {
      fs.writeFileSync(REC_FILE, line);
      return;
    } catch {
      /* fall through */
    }
  }
  if (REC_FD != null) {
    try {
      fs.writeSync(REC_FD, line);
    } catch {
      /* a closed pipe is not the test's problem; the driver reports a missing record */
    }
  } else if (REC_FILE) {
    try {
      fs.writeFileSync(REC_FILE, line);
    } catch {
      /* nothing left to try */
    }
  }
}
process.on("exit", flushRecord);
// process.exit() runs 'exit' handlers, so this catches the uck's own exits. A hard kill
// (SIGKILL, or a timeout) still loses it, and drive() distinguishes that case by signal.
const realExit = process.exit;
process.exit = (code) => {
  flushRecord();
  return realExit(code);
};

/**
 * A hard bound on how long a driven command may live, measured from the prelude.
 *
 * These ucks talk to services, and a service that accepts a connection and never replies
 * is not a slow command — it is a process that never exits, and a suite that hangs forever
 * is worse than one that fails. drive() also passes a spawn timeout; this is the
 * in-process half, and the reason it can print a diagnosis: the uck's own half-second of
 * stdout is still on hand to echo.
 */
const HARD_MS = Number(process.env.F_HARD_TIMEOUT_MS || 20000);
const HARD_TIMER = setTimeout(() => {
  emit(2, `\nprelude: HARD TIMEOUT after ${HARD_MS}ms — the command never finished.\n` +
    `  stdout tail: ${JSON.stringify(tails[1])}\n  stderr tail: ${JSON.stringify(tails[2])}\n`);
  flushRecord();
  realExit(90);
}, HARD_MS);
HARD_TIMER.unref?.();

// Output is NOT intercepted by overriding stream.write: under `node --test`, the TAP
// reporter writes through this child's process.stdout, and overriding it would corrupt the
// reporter's own output. Instead the driver gives each stream a real file (stdout=1,
// stderr=2 are those files), so `fs.writeSync(1, …)` below appends the uck's own bytes to
// the same file the console writes go to, and the driver reads the whole file back.
// `__tail` is the last thing the uck wrote, kept only for the hard-timeout diagnosis.
const TAIL_CAP = 4000;
const tails = { 1: "", 2: "" };

function emit(fd, text) {
  tails[fd] = (tails[fd] + text).slice(-TAIL_CAP);
  try {
    fs.writeSync(fd, text);
  } catch (e) {
    if (e.code !== "EPIPE" && e.code !== "EBADF") throw e;
  }
}

const parse = (name, dflt) => {
  if (process.env[name] === undefined) return dflt;
  try {
    return JSON.parse(process.env[name]);
  } catch (e) {
    throw new Error(`${name} is not valid JSON: ${e.message}`);
  }
};

// ---- fetch ----
const RESP = parse("F_FAKE_RESP", []);
const HITS = new Map();

function pick(method, url) {
  // Script order is significance order, not preference order; suites list the specific
  // entry before the general one. No scripted match is an ERROR rather than an empty 200:
  // answering "200, null" would turn an unexpected request into a passing test.
  for (const r of RESP) {
    if (r.method && r.method.toUpperCase() !== method) continue;
    if (!r.match || r.match === "any") return r;
    if (`${method} ${url}`.startsWith(r.match.value)) return r;
  }
  return null;
}

globalThis.fetch = async (url, init = {}) => {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) headers[String(k).toLowerCase()] = v;
  const key = `${method} ${url}`;
  const n = (HITS.get(key) ?? 0) + 1;
  HITS.set(key, n);
  RECORD.fetch.push({
    url: String(url),
    method,
    headers,
    body: typeof init.body === "string" ? init.body : init.body == null ? null : String(init.body),
    // AbortSignal.timeout() is the only timeout form these ucks use. Recording the
    // signal's reason is how a suite asserts a request is BOUNDED: an unbounded fetch
    // against a service that accepts and never replies is a process that never exits.
    timeout: init.signal ? String(init.signal.reason?.toString?.() ?? "aborted") : null,
    n,
  });
  const r = pick(method, String(url));
  if (!r) {
    // The name carries the class: every uck in this bucket sorts failures by `e.name`
    // (AbortError → "timed out", "no results parsed" otherwise). A plain Error here means an
    // unscripted URL is reported as a layout/parse problem, which sends someone debugging the
    // wrong layer. Naming it keeps the instrument honest about WHICH thing was missing.
    const e = new Error(`prelude: nothing scripted for ${key} — an offline test reached for ${url}`);
    e.name = "NotScripted";
    throw e;
  }
  if (r.atLeast && n < r.atLeast) throw new Error(`prelude: ${key} attempt ${n} scripted to fail`);
  if (r.transportError) {
    const e = new Error(r.transportError);
    if (r.causeCode) e.cause = { code: r.causeCode };
    if (r.name) e.name = r.name;
    throw e;
  }
  const status = r.status ?? 200;
  const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? null);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: r.statusText ?? (status === 200 ? "OK" : "Error"),
    headers: new Headers(r.headers ?? {}),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
};

// ---- the fake creds store ----
const CREDS = parse("F_FAKE_CREDS", {});

function lookup(names) {
  RECORD.asked.push(names.slice());
  for (const n of names) {
    if (!Object.prototype.hasOwnProperty.call(CREDS, n)) continue;
    const v = CREDS[n];
    if (v && typeof v === "object" && v.reason) {
      return { token: null, reason: v.reason, detail: v.detail, host: n };
    }
    return { token: String(v), src: `${n} via fake-store`, host: n };
  }
  return { token: null, reason: "missing", host: names[0] };
}

export const credsApi = {
  resolveCred: async ({ names }) => lookup(names),
  rawCredRead: async (names) => lookup(names),
  credHint: (res, { credName } = {}) => {
    switch (res?.reason) {
      case "locked":
        return "creds are locked - unlock them: f creds unlock";
      case "missing":
        return `no credential named '${credName}' - store it: f creds set ${credName} <value>`;
      case "provider":
        return `a credential provider failed for '${credName}': ${res.detail}`;
      case "no-store":
        return "the credential store could not be reached (no creds uck in this process) - check: f creds status";
      case "timeout":
        return `timed out waiting for '${credName}' - set it elsewhere: f creds fill ${credName}`;
      default:
        return res?.token
          ? res.src || "fake-store"
          : `credential '${credName}' unavailable (${res?.reason ?? "unknown"})`;
    }
  },
};

// ---- child_process ----
// Node's `node:child_process` namespace properties are `configurable: false` (measured,
// node v26.12.1: getOwnPropertyDescriptor(cp,"spawnSync").configurable === false), so
// defineProperty throws, and assignment is invisible to an uck's
// `import { spawnSync } from "node:child_process"` — that binding reads the live
// namespace slot of the REAL module. `module.registerHooks()` with a resolve() hook is
// the one seam that intercepts a static import of a builtin, so that is what is used.
//
// The shim is written lazily, only when suppression is asked for: a suite that merely
// wants to SEE a spawn must keep the real module, because kuma legitimately parses with
// the system `jq` and a stubbed jq would make its suite assert nothing.
const SCRATCH = process.env.F_TEST_SCRATCH_ROOT || "/tmp";
const SHIM = path.join(fs.mkdtempSync(path.join(SCRATCH, "f-prelude-cp-")), "cp-shim.mjs");
const STUB_CHILDREN = process.env.F_FAKE_CHILD_STUB === "1";

if (STUB_CHILDREN) {
  // Deliberately thin: every wrapper returns a shape whose unused fields would throw if
  // an uck actually depended on them (`.stdout` is "" rather than a plausible payload),
  // so a suite cannot accidentally pass by consuming fabricated tool output.
  fs.writeFileSync(
    SHIM,
    "const rec = globalThis.__F_CP_RECORD__;\n" +
      'const asArr = (v) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);\n' +
      "const STUB = { status: 0, signal: null, stdout: '', stderr: '', pid: 4242, error: undefined,\n" +
      "  unref() {}, ref() {}, kill() { return true; }, on() {}, once() {}, removeAllListeners() {}, stdio: [] };\n" +
      'export const spawnSync = (...a) => { rec.push({ fn: "spawnSync", cmd: String(a[0]), args: asArr(a[1]) }); return { ...STUB }; };\n' +
      'export const spawn = (...a) => { rec.push({ fn: "spawn", cmd: String(a[0]), args: asArr(a[1]) }); return { ...STUB, unref() { rec.push({ fn: "unref" }); } }; };\n' +
      'export const execSync = (...a) => { rec.push({ fn: "execSync", cmd: String(a[0] && a[0].cmd !== undefined ? a[0].cmd : a[0]) }); return ""; };\n' +
      'export const execFileSync = (...a) => { rec.push({ fn: "execFileSync", cmd: String(a[0]), args: asArr(a[1]) }); return ""; };\n' +
      'export const execFile = (...a) => { const cb = a.find((x) => typeof x === "function"); rec.push({ fn: "execFile", cmd: String(a[0]), args: asArr(a[1]) }); if (cb) cb(null, "", ""); return undefined; };\n' +
      'export const exec = (...a) => { const cb = a.find((x) => typeof x === "function"); rec.push({ fn: "exec", cmd: String(a[0]) }); if (cb) cb(null, "", ""); return undefined; };\n' +
      'export const fork = (...a) => { rec.push({ fn: "fork", cmd: String(a[0]) }); return { ...STUB }; };\n' +
      "export default { spawnSync, spawn, execSync, execFileSync, execFile, exec, fork };\n",
  );
  globalThis.__F_CP_RECORD__ = RECORD.child;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "node:child_process") {
        return { url: pathToFileURL(SHIM).href, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
} else {
  // Record-only mode. The namespace is frozen, so the visible record is populated by
  // suites that call through drive()'s `body` hook; anything the uck does with the real
  // module is left alone. `RECORD.child` therefore only ever contains calls the suite
  // itself asked for — which is what "prove it spawned nothing" needs anyway.
  globalThis.__F_CP_RECORD__ = RECORD.child;
}

RECORD.env = {
  HOME: process.env.HOME ?? null,
  cwd: process.cwd(),
  credKeys: Object.keys(CREDS),
  scripted: RESP.length,
  childStub: STUB_CHILDREN,
};

/** What the uck wrote most recently, for the driver's diagnostics. */
export function tails_() {
  return { out: tails[1], err: tails[2] };
}

/**
 * Commit the record, optionally with a probe result attached.
 *
 * `probe` may be a function (drive() passes the unevaluated expression) so nothing the
 * uck left on stdout can corrupt it, and so a throwing probe surfaces as a child error
 * rather than as a missing field the suite then reads as undefined.
 */
export async function commit({ probe } = {}) {
  if (probe) {
    try {
      RECORD.probe = typeof probe === "function" ? probe() : probe;
    } catch (e) {
      RECORD.probeError = String(e?.stack ?? e);
    }
  }
  // A probe is an async expression, so a Promise must not reach JSON.stringify: that
  // silently serialises to `{}` and every field a suite asserts on reads undefined.
  if (RECORD.probe && typeof RECORD.probe.then === "function") {
    const done = { __pending: true };
    RECORD.probe = RECORD.probe.then(
      (v) => {
        done.value = v;
        done.__pending = false;
        flushRecord();
        return v;
      },
      (e) => {
        done.error = String(e?.stack ?? e);
        done.__pending = false;
        flushRecord();
        throw e;
      },
    );
    // Await it so the caller's exit happens after the settled record is on the channel.
    return done;
  }
  if (RECORD.probe?.__pending) return RECORD.probe;
  flushRecord();
}

export { flushRecord };

/** The scratch directory this prelude may write to, for suites that need one. */
export function scratch(prefix = "f-uck-scratch-") {
  return fs.mkdtempSync(path.join(SCRATCH, prefix));
}

export { os, path, fs, fileURLToPath };
