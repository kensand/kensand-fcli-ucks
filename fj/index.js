// f fj — call the Forgejo/Gitea REST API against the instance the current
// directory belongs to.
//
// Wraps the @llamaduck/forgejo-ts SDK (openapi-generated, covers the full
// /api/v1 surface: 491 endpoints). Endpoints are exposed by name (e.g.
// userGetCurrent, repoGet, repoListPullRequests). For anything the SDK doesn't
// name, a raw passthrough hits the path directly.
//
// Base URL: resolved from the git origin of the current directory (or any
// parent), so `f fj ...` inside a clone talks to the right instance.
//   - explicit --url or FORGEJO_URL env win over git origin.
//
// Auth token (in order): --token, FORGEJO_TOKEN env, then the `creds` uck
// (credsApi) using a cred named after the base-URL host as-is
// (e.g. `forgejo.kensand.net`).
// So: f creds set forgejo.kensand.net <token>   then f fj call userGetCurrent
//
// Commands:
//   f fj ls [query]            list/search endpoint names + signatures
//   f fj call <name> [json]    call a named endpoint; json = merged params
//   f fj call <name> -f file   read the json body/params from a file
//   f fj <METHOD> <path> [json]  raw call; on POST/PUT/PATCH the json is the
//                              body (see the json arg shape below)
//   f fj whoami                call userGetCurrent (needs auth)
//   f fj version               call getVersion (no auth needed)
//   f fj urls                  show resolved base url (+ whether a token was found)
//
// json arg shape, on a raw <METHOD> <path> call. THE CONTRACT (item 120): a write
// body goes out as application/json. The payload's shape never picks the encoding.
//   {"title":"x"}    a flat object IS the payload: those keys, that content type
//   {"body":{...}}   the body key is the payload; sent as that object, never unwrapped
//   {"body":"text"}  the named field goes out inside a JSON document: {"body":"text"}.
//                    It used to travel as the form pair body=text; the comment route
//                    accepts both (measured 201 for each, 2026-12-12), and a form pair
//                    is not available under a JSON content type
//   "{"a":1}", 42, [1,2]  an argument that is not a JSON object is refused on a write,
//                    never dropped and never sent bodiless
//   {"a":1,"body":{}} both, at once: `a` cannot be a query param and a body
//                    field, so that is a refusal, never a pick-one guess
//   -f file + inline refused: two payload sources, no silent precedence
//   -f file          the file's OWN BYTES are the body (an array document stays an
//                    array); a scalar document is refused, and -f on GET/DELETE is a
//                    refusal because a body has nowhere to go on that verb
// GET/DELETE keys stay query params. No argument on POST/PUT/PATCH is a usage
// error: with nothing to send the SDK still fires the request and the 2xx comes
// back (see requestBody).
// Named endpoints (`f fj call`) keep the SDK's flat options shape (path/query).

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- SDK (lazy; only imported when we actually make a call) ----
let _sdk = null;
let _clientMod = null;

/**
 * The install command for THIS uck's own deps.
 *
 * Prefer the path relative to the caller's cwd (nice when you are standing in or
 * near the repo: `npm install --prefix fj`); fall back to the uck's absolute dir
 * when that relative path would climb out of the tree (cwd /tmp gives
 * `../../home/…/fj`, which is correct but reads like a bug). Either form is
 * directly runnable, which is the only contract a remedy line has.
 */
function installHint() {
  const rel = path.relative(process.cwd(), __dirname);
  const useRel = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  return `npm install --prefix ${useRel ? rel : __dirname}`;
}

/**
 * Explain a dependency failure instead of handing back Node's module path.
 *
 * Three measured failure modes this replaces, all from a tree with no installed
 * dep (a bare `git clone` — f's own installer is `installDepsInTree()` in core,
 * which only runs on `f <uck>`/`f up`, never on a manual clone):
 *   (1) `f fj version` -> "f: Cannot find module
 *       '<abs>/fj/node_modules/@llamaduck/forgejo-ts/dist/index.mjs'", exit 1.
 *       A path is not an action: `npm install --prefix` cannot un-rename a file,
 *       and nothing in that line says which package to get or for what.
 *   (2) `node fj/index.js version` -> NO output, exit 0. The SDK error escaped
 *       register().run() with no catcher, so the command silently did nothing
 *       and reported success. Silent-zero is the worst answer a CLI can give.
 *   (3) the test suite showed it 11 times over as 11 test failures.
 *
 * The two node wordings are not interchangeable and only one is "not installed".
 * `Cannot find package 'X'` means the package is absent; `Cannot find module
 * '<path>'` means the package resolved and something INSIDE it did not — an
 * incomplete install. Core's install hook keys off `existsSync(<uck>/node_modules)`
 * (store.ts:742), so a half-installed tree is left half-installed forever and
 * reported as "unchanged": telling that user to run npm install would be a guess
 * about a state core has already refused to repair. So the path form names the
 * broken file and says inspect, the package form names the fix. (Same split as
 * web-access/index.js's loader; keeping the two ucks on one convention.)
 */
function reportSdkMissing(e) {
  const code = e && e.code;
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw e;
  const msg = String((e && e.message) || "");
  const asked =
    msg.match(/Cannot find package\s+'([^']+)'/)?.[1] ??
    msg.match(/Cannot find module\s+'([^']+)'/)?.[1];
  const here = path.join(__dirname, "node_modules", "@llamaduck", "forgejo-ts");
  const present = fs.existsSync(here);

  process.stderr.write("f: cannot run this command without the Forgejo SDK\n");
  if (!present) {
    process.stderr.write("  '@llamaduck/forgejo-ts' is not installed for this uck\n");
    process.stderr.write(`  ${installHint()}\n`);
    process.stderr.write(
      "  (deps are per-uck and untracked; a git clone never carries them.\n" +
        "   f installs them itself on 'f <uck>' / 'f up' — this message means you are\n" +
        "   running the uck from a clone that never went through that.)\n",
    );
  } else {
    process.stderr.write(
      `  this uck's install is incomplete: '${asked ?? "a file inside the SDK"}' is\n` +
        `  not in the installed copy at ${here}\n` +
        "  check the version pinned in package.json against what is on disk\n",
    );
  }
  process.exit(1);
}

async function sdk() {
  if (_sdk) return _sdk;
  // Resolve relative to this uck's own dir (f runs it in place), so we always
  // get the version declared in package.json next to index.js.
  const here = (p) => path.join(__dirname, p);
  // The main entry exports the 491 endpoint fns. The client helpers live in a
  // subpath that isn't in package.json "exports", so load it by absolute file.
  // Lazy is deliberate (any call path needs it, load-time import would make
  // `f fj --help` require a network install) but it moved the failure from
  // load-time to here, which is why the report above lives on this call site.
  let sdkMod, cm;
  try {
    sdkMod = await import(here("node_modules/@llamaduck/forgejo-ts/dist/index.mjs"));
    cm = await import(here("node_modules/@llamaduck/forgejo-ts/dist/client/index.mjs"));
  } catch (e) {
    reportSdkMissing(e);
  }
  _clientMod = cm;
  _sdk = sdkMod;
  return sdkMod;
}

// ---- config resolution ----
function gitOriginUrl(cwd) {
  try {
    const out = execSync("git remote get-url origin", { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    if (!out) return null;
    // For a repo clone the origin is <host>/<org>/<repo>.git. We only want the
    // instance origin (the Forgejo host root), so drop the org/repo path.
    if (out.includes("://")) {
      // URL form: https://host/... or ssh://[user@]host/....
      //
      // An http(s) origin carries its scheme, and that scheme is used as-is.
      // It used to be thrown away and replaced with https://, so a clone whose
      // origin is a plain http instance -- a local or LAN Forgejo, and every
      // test instance -- had its requests sent to https://host, where TLS either
      // fails outright or, if the port also serves TLS, reaches a DIFFERENT
      // server than the one the clone names. For a run-id command the two are
      // indistinguishable: a run id is just a number in a path, so the answer
      // arrives in the right format and nothing downstream could tell it came
      // from somewhere else. The same class of silent misrouting this uck
      // refuses elsewhere (see assertRepoMatchesInstance), caused by the tool
      // rather than by the caller.
      //
      // ssh:// and git:// carry no usable API scheme, so those keep https://:
      // the API is https even when the git remote is not, and ssh://host:path
      // has no port for the API anyway.
      try {
        const u = new URL(out);
        if (!u.host) return null;
        return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "https://" + u.host;
      } catch { return null; }
    }
    // scp-like: [user@]host:org/repo.git -> host. No scheme in this form at all,
    // so https:// is the only guess available (see above).
    const m = out.match(/^(?:[\w.]+@)?([^:]+):/);
    if (m) return "https://" + m[1];
    return null;
  } catch {
    return null;
  }
}

function hostFromUrl(u) {
  try { return new URL(u).host; } catch { return u.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); }
}

/** Read fj.defaultHost from f.config.json (project then global). Returns a
 *  string or null. Used as the last-resort base when not in a repo and no
 *  --url / FORGEJO_URL was given. */
function configDefaultHost() {
  const read = (p) => {
    try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
  };
  // project: walk up from cwd; global: ~/.f/f.config.json
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const d = read(path.join(dir, "f.config.json"));
    if (d && d.fj && typeof d.fj.defaultHost === "string") return d.fj.defaultHost;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const g = read(path.join(process.env.HOME ?? "", ".f", "f.config.json"));
  if (g && g.fj && typeof g.fj.defaultHost === "string") return g.fj.defaultHost;
  return null;
}

/** Resolve the base API URL: --url > FORGEJO_URL > git origin (walk up from cwd)
 *  > fj.defaultHost config (last resort, when not in a repo). */
function resolveBaseUrl(flagUrl) {
  if (flagUrl) return flagUrl.replace(/\/$/, "");
  const env = process.env.FORGEJO_URL;
  if (env) return env.replace(/\/$/, "");
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const o = gitOriginUrl(dir);
    if (o) return o;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Last resort: config default host (only reached when not in a git repo).
  const def = configDefaultHost();
  if (def) return def.replace(/\/$/, "");
  return null;
}

function apiUrl(base) {
  // The SDK url templates are relative to /api/v1.
  return base ? base.replace(/\/$/, "") + "/api/v1" : null;
}

/**
 * The one way fj obtains a credential: ask the creds uck. There is
 * deliberately no lockfile read, no socket client and no error-message matching
 * here — those were six lines of fj's own copy of creds' internal state machine,
 * and they drifted (see resolveCred in the creds uck: a permanent unlock writes
 * ttl:null, which every copy read as "expired at t=0", so `f fj whoami` said
 * `creds are locked` while `f creds status` said `unlocked (permanent)`).
 *
 * `reason` is creds' own §7.2 vocabulary (locked | missing | provider |
 * no-store | timeout), and the remediation text is creds' `credHint`, so fj
 * cannot disagree with `f creds status` about what is wrong or what to do.
 *
 * Order is creds' order: --token, FORGEJO_TOKEN, then the store (local box,
 * provider ladder, mirrors). fj's only real job here is the base URL, which is
 * what selects the cred name.
 *
 * It never blocks unless --wait was given, because a hang is strictly worse
 * than an error: nothing prints, so "waiting for you" is indistinguishable from
 * "working", "found nothing" and "network stuck".
 */
async function resolveToken(flagToken, base, credsApi, opts = {}) {
  if (!base) return { token: null, src: null, reason: "no-base" };
  const host = hostFromUrl(base);
  // --token / FORGEJO_TOKEN are answered here rather than passed down, because
  // resolveCred reports a flag token with src "--token" and no reason: this uck
  // owns its own flag names, so it labels its own escape hatches.
  if (flagToken) return { token: flagToken, src: "--token" };
  if (process.env.FORGEJO_TOKEN) return { token: process.env.FORGEJO_TOKEN, src: "FORGEJO_TOKEN" };

  if (credsApi && typeof credsApi.resolveCred === "function") {
    // creds derives the candidate names from the base URL (host:port, then bare
    // host) — host parsing for cred naming is creds' rule, not fj's. One call
    // answers found / locked / missing / provider / no-store / timeout.
    return credsApi.resolveCred({ host: base, waitMs: opts.waitMs || 0 });
  }
  // No creds uck in this process. creds still owns the raw read (CONTRACT.md C3)
  // so this cannot re-derive locked/unlocked from the lockfile or mistake an
  // unreachable daemon for "not configured".
  if (credsApi && typeof credsApi.rawCredRead === "function") {
    return credsApi.rawCredRead(credsApi.credNamesFor ? credsApi.credNamesFor(base) : [host]);
  }
  // No creds uck at all: there is no interface to the store, so say that. Never
  // guess from the filesystem — a guess is what made six ucks disagree with
  // `f creds status`.
  return { token: null, src: null, reason: "no-store", host };
}

/**
 * A dead store or an absent cred must stop the command, not degrade it: a uck
 * that calls the API anonymously returns whatever the instance exposes publicly
 * and looks fine — `f fj whoami` reported `user does not exist [uid: 0]` for a
 * whole session in which the token was never being sent. `urls` is the
 * exception: it REPORTS token state, so an empty one is its answer, not an
 * error.
 *
 * The wording comes from creds' credHint so it cannot drift from
 * `f creds status`; fj only adds its own --token/--wait escape hatches.
 */
function needToken(tok) {
  if (tok.token) return tok.token;
  if (tok.reason === "no-base")
    err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  const hint = credsHintFor(tok, tok.host);
  const extra =
    tok.reason === "locked" || tok.reason === "missing"
      ? `\n  or send one now: f fj --token <pat> ... / FORGEJO_TOKEN=...` +
        (tok.reason === "locked" ? `\n  or wait for one to be set: f fj --wait ...` : "")
      : "";
  err(`no token for ${tok.host ?? "<host>"}\n  ${hint}${extra}`);
}

/** creds' own remediation text, with a local fallback for a process that has no
 *  creds uck (the message must still name the real kind, never "other"). */
function credsHintFor(res, name) {
  if (_credsApiRef && typeof _credsApiRef.credHint === "function") return _credsApiRef.credHint(res, { credName: name });
  if (res.token != null && res.token !== "") {
    return res.localOnly ? `${res.src} (read without the creds uck; a vault value would be invisible)` : res.src;
  }
  switch (res.reason) {
    case "locked":   return `creds are locked — unlock them: f creds unlock`;
    case "missing":  return `no credential named '${name}' — store it: f creds set ${name} <pat>`;
    case "provider": return `a credential provider failed for '${name}': ${res.detail}`;
    case "no-store": return `the credential store could not be reached (no creds uck in this process) — check: f creds status`;
    case "timeout":  return `timed out waiting for '${name}' — set it elsewhere: f creds fill ${name}`;
    default:         return `credential '${name}' unavailable (${res.reason ?? "unknown"})`;
  }
}

// Set once per process by run(), so needToken() (called deep in a command) can
// ask creds for the remediation text without threading credsApi through every
// signature. Only used for wording; the resolution itself took credsApi.
let _credsApiRef = null;

async function makeClient(url, token) {
  await sdk();
  const cfg = { baseURL: url };
  // Send the credential as an explicit Authorization header.
  //
  // NOT `cfg.auth = token`, which is what this used to do and which made every
  // authenticated call fail. Two independent reasons `auth` cannot work here:
  //
  //   1. `auth` is inert unless `security` is set on the request. In
  //      dist/client/index.js, beforeRequest() calls setAuthParams() only
  //      inside `if (opts.security)`, and createConfig() never sets
  //      `security`. So the token never reaches any request and every call
  //      goes out ANONYMOUSLY. The failure looked like a creds problem --
  //      "token is malformed: token contains an invalid number of segments /
  //      access token is empty" / "user does not exist [uid: 0]" -- while
  //      `f fj version` (no auth needed) worked fine, which is exactly what
  //      made it look like the token was bad rather than unsent.
  //   2. Even with `security` set, getAuthToken() prefixes `Bearer `/`Basic `
  //      only when the auth object declares a scheme; a bare string is sent
  //      raw, and Forgejo rejects a raw personal access token.
  //
  // Forgejo accepts both `token <pat>` (the Gitea-native spelling, and the
  // form the SDK's own README documents) and `Bearer <pat>`; verified against
  // this instance with each. `token` is used.
  if (token) cfg.headers = { Authorization: "token " + token };
  // The ERROR body stays text; the SUCCESS body keeps its JSON type. One
  // transformResponse, both halves, because the single global
  // `responseType: "text"` this used to set could not tell them apart.
  //
  // Why text was wanted (and 51a72dd was right to want it): axios parses a JSON
  // error body into an object before the SDK sees it, and the SDK hands back
  // `e.error = e.response?.data ?? {}` (dist/client/index.js), so a reader would
  // have the server's `message` and nothing else. Forgejo's 422 bodies carry
  // `{errors:[…], message, url}` — the entries that separate "your body shape
  // was rejected" from "you lack permission" — and a firewall page or a proxy
  // 502 parses to nothing at all. `rawErrorBody` needs the bytes.
  //
  // What it cost, measured 2026-12-16: `responseType` is set on the CONFIG, so
  // it is not a rule about error bodies, it is a rule about every body. Each
  // verb's own success reader then had to re-derive a type that axios had been
  // told to destroy, and each chose differently:
  //
  //   the raw <METHOD> <path> path  passed the body straight to out(), which
  //                                 writes a string verbatim — so a piped
  //                                 `f fj GET …/pulls | jq` saw valid JSON and
  //                                 exit 0. This is why the raw path looked fine.
  //   pr open / pr ls               `Array.isArray(r)` on a STRING -> false,
  //                                 `err("list failed")`: EVERY successful list
  //                                 looked like a broken answer.
  //   pr check / pr status          read `.message` / `.state` off a STRING ->
  //                                 always undefined, so a real 2xx printed
  //                                 `undefined: undefined` and `ci: undefined`
  //                                 and exited 0.
  //
  // Both directions of the invariant broke from this one line: a success read as
  // an error, and an error read as an empty success. Fixing a symptom per verb
  // would leave the shared premise intact, so this fixes the premise.
  //
  // transformResponse runs for any 2xx whose reply passes axios's validateStatus
  // (its default: 2xx), so this is the success arm. `status` is on the response
  // axios builds, not on what this returns, so the arm cannot be guessed from a
  // key of the body — a 200 whose document is the string "{}" still prints `{}`.
  // A non-2xx rejects before it, and axios leaves that body as the text
  // responseType asked for. A caller that needs BYTES (the Actions log download)
  // says so per request: axios takes `responseType` from the request options too
  // and that call passes "arraybuffer", so it never reaches this transform.
  cfg.transformResponse = [
    (data, headers) => {
      if (typeof data !== "string") return data;
      const ctype = String(headers?.["content-type"] ?? headers?.["Content-Type"] ?? "");
      if (!/json/i.test(ctype)) return data;
      try { return JSON.parse(data); } catch { return data; }
    },
  ];
  cfg.responseType = "text";
  return _clientMod.createClient(_clientMod.createConfig(cfg));
}

// ---- arg helpers ----
function parseJsonArg(s) {
  if (!s) return {};
  try { return JSON.parse(s); } catch { throw new Error("json arg is not valid JSON: " + s.slice(0, 80)); }
}

// Coerce a parsed param object when it came through as a single JSON string.
// Most common cause: the caller wrapped the payload in quotes, e.g.
// `f fj call ep '{"owner":...}'` or `-f "$(cat file.json)"`. The first
// JSON.parse then yields the string `{"owner":...}` rather than the object.
// Re-parsing that string restores the intended object; anything else stays
// a hard error.
function ensureJsonObject(obj, src) {
  if (obj && typeof obj === "object") return obj;
  if (typeof obj === "string") {
    try { return JSON.parse(obj); } catch {
      err("" + src + " did not yield a JSON object (got a string that is not itself valid JSON)");
    }
  }
  err("" + src + " did not yield a JSON object");
}

/** Split a flat param object into { path, query, body } for a NAMED endpoint.
 *
 *  `f fj call` is the only caller: its options object is the SDK's, so flat keys
 *  are path/query params and a "body" key is the payload. The raw
 *  `<METHOD> <path> {json}` passthrough must NOT come through here (requestBody
 *  owns it): with a null template every key becomes a query param, and this
 *  instance applies a query string to a PATCH as if it were the body -- so that
 *  is how a payload meant for the wire used to travel in the URL.
 *
 *  `urlTemplate` is the endpoint's path template (e.g. "/repos/{owner}/{repo}")
 *  when known. It is required, not a convenience: the SDK fills `{placeholders}`
 *  from `path` using the names IN THE TEMPLATE, and the API's declared parameter
 *  names are not always those. repoGet's template is /repos/{owner}/{repo} while
 *  its parameters are ownerName/repoName, so a caller who passes
 *  ownerName=kensand.net repoName=foo fills nothing, the braces go out literally,
 *  and Forgejo answers by looking up a user literally named "{owner}" --
 *  GetUserByName. Renaming on our side is how the two halves are reconciled;
 *  guessing it from key shape (the previous heuristic here) cannot work, and
 *  leaking template-only keys into the query string is why `?ownerName=...` used
 *  to ride along on every call.
 */
function splitParams(obj, urlTemplate) {
  const path = {};
  const query = {};
  let body = obj.body;
  const wants = urlTemplate
    ? new Set([...urlTemplate.matchAll(/\{([^{}/]+?)(?:\*)?\}/g)].map((m) => m[1]))
    : null;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "body") {
      // A body that arrived as a JSON string (quoted inline arg or -f file)
      // is the caller's intent to send the parsed object, not a raw string.
      if (typeof body === "string" && body.trim()) {
        try { body = JSON.parse(body); } catch { /* keep the string body */ }
      }
      continue;
    }
    if (!wants) {
      // No template (raw <METHOD> <path> calls): nothing to substitute, so
      // everything except body is a query param and `path` stays empty.
      query[k] = v;
      continue;
    }
    if (wants.has(k)) path[k] = v;
    else query[k] = v;
  }
  // Fail loudly on a template slot nobody filled: a literal "{owner}" in the
  // URL produces a confusing server-side lookup error, not a 404 on our side.
  if (wants) {
    // Template slot names and the API's declared parameter names disagree for
    // the whole /repos/{owner}/{repo} family: the template says `owner`/`repo`,
    // the operation's parameters are `ownerName`/`repoName`. So accept either
    // spelling for these two, and prefer whichever the caller actually gave.
    const aliases = { owner: ["owner", "ownerName"], repo: ["repo", "repoName"] };
    for (const [slot, names] of Object.entries(aliases)) {
      if (path[slot] !== undefined) continue;
      const hit = names.map((n) => [n, obj[n]]).find(([, v]) => v !== undefined);
      if (hit) {
        path[hit[0]] = hit[1];
        delete query[hit[0]]; // it is a path segment, not a query param
        // Rename onto the slot name so the serializer substitutes it. A caller
        // who wrote ownerName=... should not have to know the template differs.
        if (slot !== hit[0] && wants.has(slot)) {
          path[slot] = hit[1];
          delete path[hit[0]];
        }
      }
    }
    const missing = [...wants].filter((w) => path[w] === undefined);
    if (missing.length)
      err(
        `missing path parameter(s): ${missing.join(", ")} for ${urlTemplate}` +
          ` -- pass them as key=value (see: f fj ls <endpoint>)`,
      );
  }
  return { path, query, body };
}

/**
 * The { query, body, ctype } a raw `<METHOD> <path> [json]` call should send.
 *
 * THE CONTRACT (item 120, kenny, 2026-12-12): on a body-taking verb the payload
 * goes out as `application/json`, and it goes out as the CALLER'S BYTES. The
 * content type is never chosen from the payload's shape any more -- that choice
 * was the bug this function kept having to document, and it is gone.
 *
 * WHAT WAS HERE BEFORE, and why it lost. `{"title":"x"}` used to go out form-
 * encoded as `title=x`, because a *previous* rule decided the encoding by
 * inspecting whether the payload was an object or a scalar (objects as JSON,
 * scalars as the `body=` form pair). Both halves of that came from measurements
 * on the live instance, and the measurements were not wrong:
 *   - a flat key as a QUERY param wrote by accident (this instance applies
 *     `?title=X` with an empty body: 201, issue renamed, verified with curl), so
 *     moving flat keys into the body was right and stays right;
 *   - `POST …/comments '{"body":"text"}'` is answered 422 when the identical text
 *     is sent as a bare JSON string ("json: cannot unmarshal string into
 *     structs.CreateIssueCommentOption"), which is what the shape rule was for.
 * But a rule that guesses the transport from the payload's shape has to keep
 * growing exceptions, and each exception is a caller's payload travelling in a
 * shape they did not write. The decision is to stop guessing: shape picks nothing,
 * `application/json` is the wire contract, and the caller's document is what
 * rides it. `{"title":"x"}` now goes out as exactly those bytes with exactly that
 * content type.
 *
 * The part of the old rule that survives is the part that was never about
 * encoding: `{"body":X}` is still the payload and is still never unwrapped (a
 * comment's payload legitimately IS `{"body":"text"}`, and a wrapper that
 * unwraps one key eventually unwraps the wrong call), and `body` plus other keys
 * is still a refusal -- those keys cannot be query params (this instance applies
 * them as fields) and cannot be fields (the caller named a body), so any guess is
 * a silent drop with a new name.
 *
 * NO ROUTE IS FORM-ENCODED ANYMORE. There is deliberately no list of routes that
 * get `application/x-www-form-urlencoded`: if a route ever turns out to reject
 * JSON, that is a named exception with its own test and its own paragraph here,
 * not a return to shape-based encoding. `FLAT_BODY_ROUTES` below is NOT such an
 * exception -- it does not change the encoding, it refuses a nested `{"body":{…}}`
 * on a route that would answer `[Do]: Required`.
 *
 * Also refused, because "no body" must never be sent silently on a write: an
 * argument that is not a JSON object (see `rejectNonObjectBody`), and POST/PUT/
 * PATCH with nothing at all (the SDK fires the request anyway --
 * getValidRequestBody() in dist/client/index.js turns an empty body into no body
 * -- and the instance answers 201 having changed nothing: exit 0, object
 * unchanged, the exact lie this uck exists to stop).
 *
 * The content type is stated, never inferred. axios guesses application/json for
 * object data and form-encodes a string, and both guesses are made three packages
 * away from the payload they are guessing about.
 */
const BODY_VERBS = new Set(["POST", "PUT", "PATCH"]);
// The raw routes whose payload is a flat field rather than a `body` object.
// POST .../pulls/{index}/merge is the only one found on this instance: its option
// struct is {Do, merge_when_checks_succeed}, so `{"body":{"Do":"merge"}}` nests a
// field the route never looks for and the server answers `[Do]: Required` -- the
// same words a permission refusal uses. fj refuses that shape locally rather than
// unwrapping it: unwrapping is the one transformation SKILL.md forbids, because
// `{"body":"text"}` is a legitimate payload everywhere else and a wrapper that
// "helpfully" unwraps one key eventually unwraps the wrong call.
const FLAT_BODY_ROUTES = [/\/pulls\/\d+\/merge$/];
const isFlatBodyRoute = (url) => FLAT_BODY_ROUTES.some((re) => re.test(url.split("?")[0]));

// The two markers fj puts on its OWN side of the argument boundary. ARG_OBJECT
// says "this param object arrived as a whole JSON document (a -f file), so the
// document IS the body"; ARG_RAW_JSON carries the document's OWN TEXT when its top
// level is not an object (an array), because no param object can hold such a
// document: spreading [x] into {} yields {"0":x}, which is a different document on
// the wire. Both are stripped before anything reaches the client, so neither ever
// rides the wire.
const ARG_OBJECT = "__fjArgObject";
const ARG_RAW_JSON = "__fjArgRawJson";
const MARKER_KEYS = [ARG_OBJECT, ARG_RAW_JSON];

const JSON_CT = "application/json";

/** Which character a token that is INTENDED as a JSON document starts with, or null.
 *
 * `=` is what separates a `key=value` pair, and it is also what base64 pads with. A
 * payload that opens with `{`, `[` or a quote cannot be a field name typed by a human,
 * so its `=` belongs to the value and the token is a document -- whole or truncated.
 * Base64 pads to a multiple of 4, so this is not an edge case: any `content`/`sha` field
 * whose plaintext length is not a multiple of 3 carries at least one `=`, which is how
 * `f fj PUT …/contents/<path> '{"content":"<base64>"}'` stored an empty file and reported
 * a commit. Deciding the argument form by "does this token contain =" was the defect.
 */
const documentShapeStart = (token) => {
  const s = String(token).trimStart();
  return s.startsWith("{") || s.startsWith("[") || s.startsWith('"') ? s[0] : null;
};

/** Refuse a raw write whose payload is not a JSON OBJECT -- the ARGUMENT case.
 *
 * An argument is the caller's whole document, so a scalar or an array in it is a
 * shape error: fj sends `application/json` and will not re-encode the value into a
 * form pair or an object "field" to make a request out of it, and it will not send
 * nothing either (that is how a 201-with-no-write gets reported as a success).
 *
 * A `body` KEY holding a scalar is NOT this refusal -- see `bodyFieldToDocument`.
 */
function rejectNonObjectBody(rawMethod, rawUrl, value) {
  err(
    `${rawMethod} ${rawUrl || "<path>"} was given an argument that is not a JSON object: ${describeValue(value)}.\n` +
      "  fj sends a write body as application/json, so the document has to be a JSON object for\n" +
      "  fj to state that content type honestly. It will not re-encode a scalar or an array into\n" +
      "  something else and hope the route reads it -- that is how a payload silently arrives as\n" +
      "  a shape the caller never wrote. Sending nothing is also refused (see below), so a call\n" +
      "  that would have gone out bodiless cannot end up looking like it worked.\n" +
      `  f fj ${rawMethod} ${rawUrl || "repos/<owner>/<repo>/issues/<n>"} '{"title":"new title"}'\n` +
      `  f fj ${rawMethod} ${rawUrl || "repos/<owner>/<repo>/issues/<n>"} -f /path/to/payload.json\n` +
      "  (a file whose document is a scalar is refused too, with the file named)",
  );
}

/** A `body` key that holds a scalar or an array, promoted to the document it names.
 *
 * NOT a guess at the payload: the caller named the field, so `{ field: value }` is
 * the same document, and it is the only way that value can be sent under the item-120
 * contract at all -- a JSON content type cannot be stated over a bare scalar.
 *
 * THE MEASUREMENT THAT SAYS THIS IS RIGHT, and the reason it is a promotion of a
 * NAMED field rather than a shape guess about the whole argument: on
 * forgejo.kensand.net, POST /repos/kensand.net/607-infrastructure/issues/474/comments
 * answered
 *   {"body":"text"}  as application/x-www-form-urlencoded  -> 201, comment created
 *   {"body":"text"}  as application/json                   -> 422 cannot unmarshal string into object
 *   "text"           as application/json                   -> 422 same words
 *   {"body":"text"}  as a form pair over a NON-comment route -> 422 on that route
 * So the comment route reads `body` as a FIELD, not as "the payload". Serialising
 * the named field as JSON is the encoding-independent way to say the same thing: it
 * reaches the comment route as the field it wants, and it is refused by a route that
 * does not read that field -- which is a visible 422 for a caller who aimed a comment
 * payload at the wrong path, not a silent form-encoded write.
 */
function bodyFieldToDocument(value) {
  return { body: value };
}

/** A JSON object (not an array, not null) -- the only shape the raw path serialises
 *  as a document of its own. */
const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

const describeValue = (v) => {
  const shown = typeof v === "string" ? v : JSON.stringify(v);
  const kind = Array.isArray(v) ? "an array" : v === null ? "null" : typeof v;
  return `a JSON ${kind}${shown === undefined ? "" : ": " + String(shown).slice(0, 60)}`;
};

/** Refuse a caller document that carries one of fj's internal marker keys.
 *
 * Called at the two places where a CALLER's document is parsed (the inline argument on
 * the raw path, and the contents of a -f file), never on the wrapper fj builds
 * afterwards -- so what it sees is always the caller's own keys. Refusing beats both
 * alternatives: sending the key hands the route a field nobody named, and stripping it
 * silently sends a body that is not the document the caller wrote.
 */
function rejectMarkerKeys(document, where, rawMethod, rawUrl) {
  if (document === null || typeof document !== "object") return;
  const found = MARKER_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(document, k));
  if (!found.length) return;
  err(
    `${where} contains the key${found.length > 1 ? "s" : ""} ${found.map((k) => `"${k}"`).join(", ")}, which ${found.length > 1 ? "are" : "is"} a name${found.length > 1 ? "s" : ""} fj uses internally\n` +
      "  to mark a document read with -f. fj will not send it (the route would receive a field nobody\n" +
      "  named) and will not strip it either (the body would not be the document you wrote).\n" +
      `  Rename the key, or build the payload with jq so it does not appear: f fj ${rawMethod} ${rawUrl || "repos/<owner>/<repo>/issues/<n>"} …`,
  );
}

function requestBody(params, rawMethod, rawUrl = "") {
  // Strip fj's own argument markers. They are never allowed to reach the wire, and
  // they are never part of the caller's document: a file that happens to carry a key
  // named "__fjArgObject" must not be mistaken for a -f document, so the markers
  // always sit on a wrapper (see the -f branch) and are always removed here.
  const markerValue = (name) => {
    const v = params[name];
    return typeof v === "string" ? v : undefined;
  };
  // A caller's document that carries one of fj's marker keys is refused at the parse
  // site (rejectMarkerKeys, in the raw branch), so by here the markers are fj's own.
  const withoutMarkers = (obj) => {
    const copy = { ...obj };
    delete copy[ARG_OBJECT];
    delete copy[ARG_RAW_JSON];
    return copy;
  };
  const rawText = markerValue(ARG_RAW_JSON);
  // The marker is fj's and is only ever set by the -f branch, so it is read from an
  // OWN, NON-INHERITED property: an object made with `Object.create(params)` (or any
  // other inherited prototype chain) must not be able to claim it. A caller's inline
  // document that carries a key of its own named "__fjArgObject" is still just a key
  // in that document -- it reaches the wire, and it does not switch fj into
  // "the document arrived whole" mode, which would drop the marker handling below.
  const documentArrivedWhole =
    Object.prototype.hasOwnProperty.call(params, ARG_OBJECT) && params[ARG_OBJECT] === true;
  if (documentArrivedWhole) {
    if (!BODY_VERBS.has(rawMethod)) {
      // No payload to route on this verb, and a document read from a file is NOT a
      // set of query params -- forwarding it would put the marker names and the
      // document's text in the URL. A file argument on GET/DELETE is a refusal.
      err(
        `${rawMethod} ${rawUrl || "<path>"} cannot take a -f document: ${rawMethod} has no request body, so the\n` +
          "  file's bytes have nowhere to go. fj will not turn a payload into query parameters (this\n" +
          "  instance applies a query string to a write as if it were fields, and on a GET it simply\n" +
          "  shows up in the URL). Put the filter in the path as a query string you wrote yourself.\n" +
          `  f fj ${rawMethod} ${rawUrl || "repos/<owner>/<repo>/issues"}?state=open\n` +
          "  (a file is for POST/PUT/PATCH: f fj POST … -f payload.json)",
      );
    }
    // A document that arrived whole (a -f file) is the body, verbatim. When its text
    // is available that text IS the body: this is NOT an encoding shortcut. The
    // client serialises a string body as-is once the content type is stated (axios'
    // transformRequest only stringifies an OBJECT payload), so the file's bytes reach
    // the wire instead of a re-serialisation of what fj parsed from them. Parsing
    // happens only to refuse what fj cannot describe as application/json; it is never
    // the transport. A JSON.stringify round-trip is not harmless -- it rewrites
    // unicode escapes, collapses whitespace and rewrites numbers (1000000.30000000004
    // came out as 1000000.3 against a fixture file, measured).
    if (rawText !== undefined) {
      return { query: {}, body: rawText, ctype: JSON_CT };
    }
    return { query: {}, body: withoutMarkers(params), ctype: JSON_CT };
  }
  const keys = Object.keys(params).filter((k) => k !== "body");
  if (!BODY_VERBS.has(rawMethod)) {
    // GET/HEAD/DELETE/OPTIONS: no payload to route, so keys are query params,
    // exactly as before -- filtering a list by ?state=open is the common call.
    return { query: params, body: undefined, ctype: undefined };
  }
  // "no body" is exactly the SDK's rule (getValidRequestBody: a serialised body
  // of "" is no body), which is where a 201-with-no-write comes from. `null` is
  // included although the instance reads `body=null` as the text "null": a
  // request whose payload was spelled "no payload" is not a call to forward.
  const absent = params.body === undefined || params.body === null || params.body === "";
  if (absent && !keys.length) {
    err(
      `${rawMethod} <path> has no request body: the {...} argument is what carries the payload, and this` +
        (params.body === undefined ? " one is absent." : " one is " + JSON.stringify(params.body) + ".") +
        "\n" +
        "  With nothing to send, the request still goes out with an empty body and the instance\n" +
        "  answers with the UNCHANGED object -- so exit 0 here would mean nothing.\n" +
        `  f fj ${rawMethod} repos/<owner>/<repo>/issues/<n> '{"title":"new title"}'\n` +
        `  f fj ${rawMethod} repos/<owner>/<repo>/issues/<n>/comments '{"body":"comment text"}'`,
    );
  }
  if (params.body === undefined) {
    // Flat keys ARE the payload: the caller's object, re-serialised as JSON by
    // the client, with nothing renamed, stringified-into-a-string, or flattened
    // into form pairs. This is the branch the item-120 decision is about -- the
    // shape of the payload no longer picks the encoding. fj's own markers are gone
    // before it gets here; this is the caller's document and nothing else.
    return { query: {}, body: withoutMarkers(params), ctype: JSON_CT };
  }
  if (keys.length) {
    err(
      `${rawMethod} was given "body" AND ${keys.map((k) => `"${k}"`).join(", ")}. Those extra keys cannot be\n` +
        "  query params (this instance applies a query string to a PATCH as if they were body\n" +
        "  fields) and cannot be fields (a \"body\" key was named). Send one or the other:\n" +
        `  f fj ${rawMethod} repos/<owner>/<repo>/issues/<n> '{"body":{…}}'\n` +
        `  f fj ${rawMethod} repos/<owner>/<repo>/issues/<n> '{${keys.map((k) => `"${k}":…`).join(",")}}'\n` +
        "  (a query string belongs in the path: …?foo=bar)",
    );
  }
  if (isFlatBodyRoute(rawUrl)) {
    err(
      `${rawMethod} ${rawUrl} takes a FLAT body: {"Do":"merge|squash|rebase"}. A payload nested\n` +
        '  under "body" is not what this route reads, and its answer would be the same\n' +
        '  "[Do]: Required" a permission refusal gives -- so fix the shape here instead of\n' +
        "  sending a request whose refusal cannot be read:\n" +
        `  f fj ${rawMethod} ${rawUrl} '{"Do":"merge"}'\n` +
        "  (the helper does this for you: f fj pr merge <n> -m merge)",
    );
  }
  const body = params.body;
  if (isPlainObject(body)) {
    return { query: {}, body, ctype: JSON_CT };
  }
  // A scalar or an array held under "body" becomes THAT NAMED FIELD in a JSON
  // document (see bodyFieldToDocument): the caller named the field, so this is a
  // re-statement of the same document under the one content type the contract has,
  // not a guess at what the payload meant.
  return { query: {}, body: bodyFieldToDocument(body), ctype: JSON_CT };
}

// ---- output ----
/**
 * The stderr handle as it was when this module loaded.
 *
 * Captured once, on purpose. The pagination tally (item 265) is written through
 * this handle so that patching `process.stderr.write` — which is what every
 * harness in fj/test/ does to capture output, and what any wrapper script does to
 * filter fj — cannot silently swallow the one line that says how many pages a
 * list read actually walked. A safety line that a caller can delete by replacing
 * a stream is not a safety line.
 */
const REAL_STDERR = process.stderr;

function out(o) {
  if (o == null) return;
  if (typeof o === "string") { process.stdout.write(o.endsWith("\n") ? o : o + "\n"); return; }
  process.stdout.write(JSON.stringify(o, null, 2) + "\n");
}

function err(msg) {
  process.stderr.write("f: " + msg + "\n");
  process.exit(1);
}

// Separator for the multi-line errors: a wrong-repo answer needs the two
// hosts, the reason it is refused and the two ways to say what was meant, on
// separate lines. It was referenced before it was ever declared, so every
// guarded call died with ReferenceError instead of the explanation below.
const NL = "\n";

// ---- commands ----

// Review event enum as accepted by THIS instance (Forgejo-native, not GitHub's
// APPROVE/REQUEST_CHANGES/COMMENT). POST /repos/{owner}/{repo}/pulls/{index}/reviews
// and POST .../reviews/{id} take the same body; there is no approve-only route.
const REVIEW_EVENT = { approve: "APPROVED", request_changes: "REQUEST_CHANGES", comment: "COMMENT" };

// The CLI token a caller types -> the server enum. Case and separator are not
// meaning here: `approve`, `APPROVED` and `request_changes` all name one event.
// `--approve` is the same choice typed with a dash, so leading dashes strip too.
const REVIEW_ALIASES = Object.fromEntries(
  Object.entries(REVIEW_EVENT).flatMap(([cli, server]) => [[cli, server], [server.toLowerCase(), server]]),
);

const reviewEvent = (token) =>
  typeof token === "string"
    ? REVIEW_ALIASES[token.toLowerCase().replace(/^-+/, "").replace(/[\s-]+/g, "_")] ?? null
    : null;

// Which argv token may NAME the review event. A flag's operand is data about
// that flag, so `-b comment` must vote APPROVED with "comment" as the text —
// main searched all of argv and posted event=COMMENT instead. `-` is stdin, not
// the COMMENT event typed with one dash; `--approve` is the bare `approve` main
// accepted, so only a single-dash short flag is excluded here.
function reviewEventToken(token, body) {
  if (typeof token !== "string" || token === body || token === "-") return null;
  if (token.startsWith("-") && !token.startsWith("--")) return null;
  return reviewEvent(token);
}

// With throwOnError:false the SDK hands back the AxiosError itself, and `error`
// holds only the response BODY — the status stays on status/response.status.
function apiStatus(res) {
  return res?.status ?? res?.response?.status ?? null;
}

/** The server's own answer: its `message`, then the raw bytes, then the status.
 *
 * All three parts answer a different question and none of them is derivable
 * from the others. `message` is the sentence Forgejo writes for a human; the
 * raw body carries what that sentence cannot (a 422's `errors[]` names the
 * field, a proxy's HTML names the firewall, not the instance); the status is
 * what separates "shape rejected" (422) from "you may not" (403) when both
 * bodies are empty.
 */
function apiError(res, fallback) {
  const status = apiStatus(res);
  const message = apiErrorMessage(res);
  const raw = rawErrorBody(res);
  // The raw body is the message plus fields, so a body that adds nothing gets
  // printed once. `{}` — what the SDK substitutes for an empty body — carries no
  // more than the fallback line would, so it is not printed either.
  const extra = raw && raw !== message && raw !== "{}" ? raw : "";
  const msg = [message || extra, extra && message ? `body: ${extra}` : ""].filter(Boolean).join(" | ") || fallback;
  return status ? `${msg} (HTTP ${status})` : msg;
}

// The SDK's `error` IS the response body (`e.error = e.response?.data ?? {}`),
// so a parsed body shows up there and the untouched bytes show up in
// `response.data` because makeClient asks axios for text.
function rawErrorBody(res) {
  const raw = res?.response?.data ?? (typeof res?.error === "string" ? res.error : undefined);
  if (raw === undefined || raw === null) return "";
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  return text.trim();
}

function apiErrorMessage(res) {
  // With `responseType:"text"` (see makeClient) the body never parses, so the
  // SDK's `error` — which IS `response.data` — is the raw string, not an object.
  // The JSON body is read from those bytes; if they are not JSON there is no
  // message key and the caller falls back to the raw text.
  const parsed = parseErrorJson(res);
  const nested = typeof res?.error?.message === "string" ? res.error.message : "";
  return parsed?.message || parsed?.errors?.join("; ") || nested || "";
}

function parseErrorJson(res) {
  if (res?.error && typeof res.error === "object") return res.error;
  const raw = rawErrorBody(res);
  if (!raw || raw[0] !== "{") return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// The SDK parses a success body itself, so `data` is an object there; this reads
// the same bytes as an object for a response it left as text.
function apiData(res) {
  if (res?.data && typeof res.data === "object") return res.data;
  if (typeof res?.data !== "string" || !res.data.trim()) return null;
  try { return JSON.parse(res.data); } catch { return null; }
}

function rawSuffix(res) {
  const raw = rawErrorBody(res);
  return raw ? ` | body: ${raw}` : "";
}

// ---- list pagination (item 265) ----
/**
 * A LIST READ CANNOT SILENTLY BE ONE PAGE.
 *
 * THE INCIDENT this exists for: a heartbeat swept `pulls?state=open` filtered by
 * author and reported "no open PRs". It was false. The response had been ONE
 * 50-row page, the author's PR was on a later page, and nothing in what `f fj`
 * printed said the answer had been capped. `count === 0` taken from a capped page
 * is a measurement of a PAGE, not of the COLLECTION, and every "nothing to do"
 * branch downstream believed it.
 *
 * MEASURED on forgejo.kensand.net (2026-12-17, via the pre-fix `f fj GET`, so
 * these are the instance's own answers and not this file's claims):
 *
 *   repos/kensand.net/607-infrastructure/issues?state=all            -> 30 rows
 *   repos/kensand.net/607-infrastructure/issues?state=all&page=2     -> 30 rows, DIFFERENT numbers (483..512 vs 513..542)
 *   repos/kensand.net/607-infrastructure/issues?state=all&limit=1    -> 1 row
 *   repos/kensand.net/607-infrastructure/issues?state=open&limit=1   -> 1 row  (15 are open)
 *   repos/kensand.net/durak/pulls?state=open&limit=1                 -> 1 row  (2 are open)
 *
 * The last three rows are the trap: a 1-row answer is returned with a 200 and no
 * field anywhere saying "there are more". `limit=` caps the reply and is NOT the
 * page-size knob; `page=` selects the page (measured above: page 2 is a real
 * second page of the same query). So the only honest thing a list read can do is
 * follow the server's own `Link: rel="next"` and say how many pages it walked.
 *
 * WHAT `readList` guarantees, and each clause has a test in
 * test/list-pages-not-one-page.test.mjs:
 *   - every page is fetched, so the array is the collection, not the first page;
 *   - a `limit=` is REFUSED before anything is sent (see `limitRefusal`), because
 *     a caller who typed `limit=1` might have meant "give me one row" or might
 *     have meant "is there any" — and the incident is what the wrong guess costs;
 *   - the tally `pages=N rows=M` goes to STDERR (so `f fj GET … | jq` keeps
 *     parsing) whenever a page limit applied: a walk of 2+ pages, or a caller who
 *     asked for exactly one page with `page=`/`per_page=`. A plain full read of a
 *     1-page list prints nothing, because a log line that fires when nothing
 *     interesting happened is a log line people learn to ignore.
 *   - a capped walk says so. The cap exists because an instance that kept
 *     offering rel="next" would otherwise hang a heartbeat forever, and a hang is
 *     indistinguishable from "still working".
 *   - a refusal on ANY page is a refusal. Half a collection printed with exit 0
 *     is the same lie as a page passed off as a census (item 282's rule).
 */
const LIST_PAGE_CAP = 200;
/**
 * The row count assumed when NOTHING states the page size, and it is deliberately
 * ABOVE every measured default rather than equal to one of them.
 *
 * Measured on forgejo.kensand.net (2026-12-17), unbounded reads, rows per page:
 *   /repos/kensand.net/durak/pulls?state=open                     -> 2 of 2 (page 1 short, no rel=next: a real census)
 *   /repos/kensand.net/607-infrastructure/issues?state=open       -> 15, and 15 total (short page, census)
 *   /repos/kensand/607-infrastructure/issues?state=all            -> 30 then another 30 on page 2
 *   /repos/kensand/607-infrastructure/issues?state=open&limit=1   -> 1 (so limit= caps, and says nothing about it)
 * so Forgejo's page size is 30 for the pulls-shaped default and larger elsewhere
 * (Gitea's issue list uses 50): the number is per-route and per-sort, not a constant.
 *
 * Which way to err follows from the asymmetry: assume a page size that is too SMALL
 * and a full page looks short, the walk stops early, and `pages=N rows=M` reports a
 * census that is really a truncation — the exact defect this file exists to kill.
 * Assume one too LARGE and the cost is one extra page fetch, because a page under the
 * assumed size ends the walk and an empty page ends it too. So: 100, above every
 * measured default, and the server's own `per_page=` always beats it when present.
 */
const DEFAULT_PAGE_SIZE = 100;

/** The `Link` header of a response, lowercased key first (axios normalises; the
 *  fallback covers a hand-built response in tests and a Headers instance). */
function responseLinkHeader(res) {
  const h = res?.headers;
  if (!h) return "";
  if (typeof h.get === "function") return String(h.get("link") ?? "");
  return String(h.link ?? h.Link ?? "");
}

/** The rel="next" target of a Link header, or null. ONLY rel="next" is followed:
 *  rel="prev"/"first"/"last" are also present on a real Forgejo reply, and
 *  following one of those turns a list read into a ping-pong that never ends. */
function nextLinkTarget(linkHeader) {
  for (const part of String(linkHeader || "").split(",")) {
    const m = /<([^>]*)>\s*;\s*rel\s*=\s*"?next"?/i.exec(part.trim());
    if (m) return m[1];
  }
  return null;
}

/** Turn a Link target into the path+query the client should request.
 *
 * Forgejo writes both spellings depending on how its ROOT is configured: an
 * absolute URL (`https://host/api/v1/repos/…?page=2`) and a path (`/api/v1/…` or
 * `/repos/…`). Measured here: passing the ABSOLUTE form back as `url:` produces
 * `<base>/https://host/api/v1/…` — the base is prepended again — so the absolute
 * form must be stripped to its path first. A follow that only handled one of the
 * two forms silently stops at page 1 on instances that use the other.
 */
function linkTargetToPath(target, base) {
  let href = String(target).trim();
  if (/^https?:\/\//i.test(href)) {
    let u;
    try { u = new URL(href); } catch { return null; }
    href = u.pathname + u.search;
  }
  // Strip an API prefix so the path is relative to the base the client already has.
  const prefix = (() => {
    try { return new URL(base).pathname.replace(/\/+$/, ""); } catch { return ""; }
  })();
  if (prefix && (href === prefix || href.startsWith(prefix + "/") || href.startsWith(prefix + "?"))) {
    href = href.slice(prefix.length);
  }
  if (!href.startsWith("/")) href = "/" + href;
  return href || null;
}

/**
 * The page size a response was served at, in rows.
 *
 * Read from the server's OWN Link target first (`…&per_page=30`), because that is
 * the size the instance used; then the caller's `per_page=`; then the Forgejo
 * default of 30. The default is a real measured value, not a guess: Forgejo's
 * `pagination.DefaultPageSize` is 30 and every list read above returned 30 rows per
 * page (issues?state=all -> 30 on page 1 and 30 on page 2 of the same query).
 *
 * Getting this wrong is asymmetric, and that is worth stating: a size that is too
 * SMALL ends the walk early and produces a false census, which is the defect this
 * file exists to kill. A size that is too LARGE only costs extra empty pages, and
 * the empty-page short-circuit below stops those at one. So when the size is
 * genuinely unknown, err large — and an empty page always ends the walk regardless.
 */
function pageSizeOf(res, query = {}) {
  // The header is scanned FIRST and for either knob: a root-installed instance
  // writes `</repos/o/r/issues?state=all&page=2>` on page 1 with no per_page= at
  // all, so "no per_page in the header" cannot mean "the header says nothing".
  const fromLink = nextLinkTarget(responseLinkHeader(res));
  const m = fromLink && /[?&](?:per_page|limit)=(\d+)/.exec(fromLink);
  if (m) return Number(m[1]);
  const asked = Number(query.per_page);
  if (Number.isFinite(asked) && asked > 0) return asked;
  return DEFAULT_PAGE_SIZE;
}

/** Split a request target into path + query params (the client takes `query` separately). */
function splitTarget(target) {
  const i = target.indexOf("?");
  if (i === -1) return { path: target, query: {} };
  const path = target.slice(0, i);
  const query = {};
  for (const pair of target.slice(i + 1).split("&")) {
    if (!pair) continue;
    const eq = pair.indexOf("=");
    const k = decodeURIComponent(eq === -1 ? pair : pair.slice(0, eq));
    const v = eq === -1 ? "" : decodeURIComponent(pair.slice(eq + 1));
    if (k) query[k] = v;
  }
  return { path, query };
}

/** The `limit=` a read carries, in the path query or the argument object, or null. */
function limitValue(...sources) {
  for (const q of sources) {
    const v = q ? q.limit : undefined;
    if (v !== undefined && v !== null && v !== "") return String(v);
  }
  return null;
}

/** Refuse a `limit=` found in a query object before it can silently cap a read. */
function refuseLimit(where, query) {
  const v = query ? query.limit : undefined;
  if (v === undefined || v === null || v === "") return;
  limitRefusal(where, String(v));
}

/**
 * The refusal for a `limit=` on a list read, naming what to type instead.
 *
 * The two remedy lines are built from the caller's OWN path with the limit= pair
 * removed/replaced, so they are commands that can be pasted. They are assembled
 * from `path` and `NL` via concatenation, not interpolation of those names inside a
 * template: `${NL}` inside a template literal is not the const NL, it is undefined,
 * and that is exactly what this message shipped with — it printed the five
 * characters `${NL}` into the operator's terminal. Caught by running the refusal,
 * not by reading it: the suite asserts words (`/limit/`, `/per_page/`) that the
 * mangled line still contained, so a green suite said nothing about it.
 */
function limitRefusal(where, value) {
  // `where` is verb + path and nothing else; taking the last token is the PATH.
  const path = String(where).split(" ").slice(-1)[0];
  // The two remedies are the caller's OWN path, one with the cap removed and one
  // with it turned into the knob that works. Which separator to use depends on where
  // the cap sits: written in the path (`?state=open&limit=1`) or handed as a separate
  // argument (`GET <path> limit=1`) — and both are measured shapes, so both are
  // handled rather than one guessed at.
  const inPath = /[?&]limit=/.test(path);
  const bare = inPath ? path.replace(/[?&]limit=[^&]*/, "").replace(/[?&]$/, "") : path;
  const sliced = inPath
    ? path.replace(/([?&])limit=[^&]*/, "$1per_page=" + value)
    : path + "?per_page=" + value;
  err(
    `${where} carried limit=${value}, and limit= is NOT the page-size knob on Forgejo/Gitea.` + NL +
      "  It caps the reply to one slice and the response carries no field saying so, so an empty" + NL +
      "  or short array cannot be told apart from \"there are none\". That is how a sweep of" + NL +
      "  pulls?state=open reported \"no open PRs\" for a repo whose PRs were on page 2." + NL +
      "  fj refuses rather than answering a question whose answer it cannot certify:" + NL +
      "    f fj GET " + bare + "                    # every page, reported as pages=N rows=M\n" +
      "    f fj GET " + sliced + "   # to really mean the first " + String(value) + " rows\n" +
      "  (page=N picks a page; per_page=N picks the page size; either one is printed as a partial read)",
  );
}

/**
 * Read a list endpoint to completion.
 *
 * `client` is the SDK client, `target` the request path (which may already carry
 * a query string), `extraQuery` the params parsed out of the caller's argument.
 * Returns { data, pages, rows, capped, singlePageAsked }.
 *
 * A body that is not an array is returned untouched: only `[…]` documents are
 * collections, and a `{state:…}` status document must reach the caller exactly as
 * it arrived (that is item 282's typed-success contract, not this fix's business).
 */
async function readList(client, target, extraQuery = {}, base = "") {
  const first = splitTarget(target);
  // (a) limit= is refused before a single request goes out. The query string the
  // CALLER wrote into the path is checked on its own because that is the exact
  // spelling from the incident (`GET pulls?state=open&limit=1`); the merged
  // object is checked too because `GET <path> limit=1` arrives as a query param.
  // ONE guard on the MERGED query. Both spellings land there — `GET path?limit=1`
  // via the path query, `GET path limit=1` via the argument object — so checking the
  // merge once cannot miss either, and there is no second copy for a mutant to
  // delete while the other still refuses. (`refuseLimit` is a wrapper over
  // limitValue+limitRefusal; this reads the value directly so the where-line can
  // carry it.)
  const query = { ...extraQuery, ...first.query };
  const limitSeen = limitValue(query);
  if (limitSeen !== null) limitRefusal(`GET ${first.path}`, limitSeen);
  // Did the CALLER ask for one page? Then one page is the answer they asked for,
  // and the job is to label it, not to hide it.
  const singlePageAsked =
    query.page !== undefined || query.per_page !== undefined || query.limit !== undefined;

  const res = await client.get({ url: first.path, query, throwOnError: false });
  if (res && res.error) return { error: true, res };
  const body = apiData(res) ?? res?.data;
  if (!Array.isArray(body)) return { res, data: body, pages: 1, rows: 0, notList: true, capped: false, singlePageAsked };

  const rows = body.slice();
  let pages = 1;
  let capped = false;
  // How the walk ends, and why it matters which it was:
  //   "next"  — the instance offered another page, so the walk continues;
  //   "none"  — the instance stopped offering pages, so what is in `rows` is the
  //             whole collection. THIS IS THE ONLY STATE THAT MEANS "CENSUS";
  //   "cap"   — fj's own bound stopped it, or the server pointed back at a page
  //             already read: partial, and the tally has to say so;
  //   "asked" — the caller asked for one page with page=/per_page=: partial by
  //             request, which is fine, but must never read as a census;
  //   "short" — a page arrived with fewer rows than its own page size, so the
  //             collection is read even if the instance still wrote rel="next".
  // `pageRes` is the LAST RESPONSE READ, and it is a variable rather than a call
  // because two different decisions read it: where to go next (its Link header)
  // and whether to stop at all (how many rows it carried).
  let pageRes = res;
  let stop = nextLinkTarget(responseLinkHeader(pageRes)) ? "next" : "none";
  // The page size comes from the FIRST page, which is where the instance states its
  // own; every later page is measured against it. Re-reading it per page would make
  // the short-page test depend on the page being tested — a page that returned 2
  // rows would "prove" itself short by defining its own size.
  const size = pageSizeOf(pageRes, query);
  const seen = new Set([first.path]);
  while (stop === "next") {
    if (singlePageAsked) { stop = "asked"; break; } // one page was asked for: label it, do not hide it
    if (pages >= LIST_PAGE_CAP) { stop = "cap"; capped = true; break; }
    const path = linkTargetToPath(nextLinkTarget(responseLinkHeader(pageRes)), base);
    if (!path) { stop = "cap"; capped = true; break; }
    if (seen.has(path)) { stop = "cap"; capped = true; break; } // server points back at a page read
    seen.add(path);
    const nxt = splitTarget(path);
    const pRes = await client.get({ url: nxt.path, query: nxt.query, throwOnError: false });
    if (pRes && pRes.error) return { error: true, res: pRes };
    const more = apiData(pRes) ?? pRes?.data;
    if (!Array.isArray(more)) return { res: pRes, data: rows, pages, rows: rows.length, notList: true, capped: false, singlePageAsked };
    rows.push(...more);
    pages++;
    pageRes = pRes;
    // A SHORT PAGE ENDS THE WALK, and it is a second stop condition rather than a
    // nicety: some instances keep writing rel="next" for an EMPTY next page, so a
    // walk that only trusted the header would fetch 200 pages of nothing and then
    // report a capped read. Forgejo's own last page is short, so `fewer rows than
    // the page size` means the collection is read; that is what makes
    // `pages=N rows=M` a census and not an optimistic guess.
    //
    // The page size is read back out of the server's own Link target
    // (`per_page=`), falling back to the caller's, then to the instance default.
    // Measured 2026-12-17 on forgejo.kensand.net: the default page size for
    // /repos/kensand.net/durak/pulls is 30 (page 1 = 2 rows for a 2-PR repo, and
    // `?state=open` returned 2 of 2), and `per_page=` is honoured while `limit=`
    // is not — so the header is the only place the real size is written.
    // A page with FEWER rows than its own page size is the instance's last page.
    // `more.length === size` means "there may be more" — which is why a stub that
    // hands back exactly the page size with no next link still reports a clean stop,
    // and why the cap row must not be laundered into this one.
    if (more.length < size) { stop = "short"; break; }
    stop = nextLinkTarget(responseLinkHeader(pRes)) ? "next" : "none";
  }
  // Every reason the walk stopped is carried out, because the tally has to say
  // which one it was. `stop === "none"` is the census case: the instance itself
  // stopped offering pages, so `pages=N rows=M` is a measurement of the collection.
  return { data: rows, pages, rows: rows.length, capped, stop };
}

/**
 * (c) The tally, printed on EVERY list read. stderr, because stdout of a list
 * read is a JSON document that gets piped into `jq` and the line must be visible
 * to the human without breaking that pipe.
 *
 * It is unconditional for list reads, and that is the part that took three
 * revisions. An earlier version printed only when the read was partial, on the
 * theory that a line firing on every read is noise. That is the wrong trade here:
 * the line's whole job is to let a reader tell `pages=1 rows=0` (I looked, there
 * are none) from a silent truncated answer, and a tally that is absent exactly
 * when nothing was limited teaches nobody to look for it. `f fj pr open` needs it
 * most when the answer is empty, and an empty answer is the common case.
 *
 * WHY stderr rather than a field of the JSON: stdout stays `jq`-compatible
 * (`f fj GET … | jq length` keeps working, which SKILL.md has always promised),
 * and the tally goes where the uck already puts diagnostics. A caller that wants
 * the numbers programmatically reads them from stderr, or from `pr open`'s own
 * suffix, which is on stdout because that command's stdout is not JSON.
 */
function listTallyLine(r) {
  if (r.notList) return "";
  // The parenthetical is the whole point of the line: `pages=2 rows=51` means
  // something different for each way the walk can end, and a reader who cannot see
  // which one they have is back to trusting a bare array length.
  const why =
    r.stop === "cap" ? " (capped: the instance still offered more pages)"
      : r.stop === "asked" ? " (one page asked for: page=/per_page=)"
        : r.stop === "short" ? "" // short page = collection read in full; nothing to qualify
          : "";
  return `pages=${r.pages} rows=${r.rows}${why}`;
}

function reportListTally(r) {
  const line = listTallyLine(r);
  // Written through the stream handle captured at module load, so a caller (or a
  // harness) that patches process.stderr.write cannot make the tally vanish: on a
  // heartbeat the point of the line is that a script cannot lose it. Tests read
  // it from the real fd (see test/list-pages-not-one-page.test.mjs).
  if (line) { try { REAL_STDERR.write(line + "\n"); } catch { /* fd gone (closed stderr) */ } }
  return line;
}

const PR_ICONS = { success: "+", failure: "x", pending: "o", error: "x", cancelled: "-" };

function prStatusLines(s) {
  const st = (s.statuses || []).map((x) =>
    `${PR_ICONS[x.status] ?? "?"} ${x.context || "?"}${x.description ? ` — ${x.description}` : ""}${x.target_url ? ` (${x.target_url})` : ""}`,
  );
  const lines = [
    `  ci: ${s.state}${st.length ? ` (${s.total_count} context${s.total_count === 1 ? "" : "s"})` : ""}`,
  ];
  for (const l of st) lines.push(`    ${l}`);
  return lines;
}

// Flags `pr` reads that TAKE an operand. Listed because "which token is the PR
// number" and "which token is the event" are both answered by scanning argv for
// a shape, and a flag's VALUE has to be excluded from that scan or a repo named
// `2024/o` or a body of "approve" becomes an operand.
const PR_VALUE_FLAGS = ["-m", "--style", "--head", "--base", "--title", "--body", "--body-file", "-b"];

/** Index of `flag` in argv, or -1. Position never matters; only identity does. */
function prFlagIndex(rest, flag) {
  return rest.indexOf(flag);
}

// Is this token one of mine? Two questions, deliberately not merged.
//
//   PR_VALUE_FLAGS — flags `pr` reads that take an operand. Used to decide what
//   may legitimately sit next to a flag, so an OPERAND is never mistaken for a
//   PR number or a review event.
//   KNOWN_FLAGS    — everything register() consumes globally (--url, --token,
//   --wait, --timeout) on top of those. Used to decide when a flag's operand is
//   MISSING: `--style --repo o/r` has no style, and `--style -x` has no style
//   either. Both must be refused, because the alternative is sending the flag's
//   NAME to the server as the value — measured pre-fix, `pr merge 12 --style
//   --repo o/r` printed `merged #12 (--repo)` at exit 0 and POSTed Do:"--repo".
const KNOWN_FLAGS = [...PR_VALUE_FLAGS, "--repo", "--url", "--token", "--wait", "--timeout", "--job", "--out"];

function isKnownFlag(t) {
  return KNOWN_FLAGS.includes(t);
}

/**
 * The operand of `flag`, found in any position, or undefined when the flag was
 * not typed. A dangling flag (no operand, or another flag next) is REFUSED rather
 * than inferred: `--style --repo o/r` used to make "--repo" the merge style and
 * send it to the server, and `pr create --title` at the end of a line used to
 * silently fall back to inferring a title from a branch that may not exist.
 * `{ present: true }` distinguishes "typed with an empty operand" from "absent".
 */
function prFlag(rest, flag, { present = false } = {}) {
  const i = prFlagIndex(rest, flag);
  if (i === -1) return undefined;
  const v = rest[i + 1];
  if (v === undefined) err(`${flag} needs a value, got nothing`);
  // Any dash-leading token is a flag, not a value. A VALUE that legitimately
  // starts with a dash (--body "-") is read through { present: true }, where this
  // branch is bypassed by the caller reading the raw operand — see --body "-".
  if (v.startsWith("-")) err(`${flag} needs a value, got ${v}`);
  if (present && v === "") err(`${flag} needs a value, got an empty string`);
  return v;
}

/**
 * Like prFlag but the operand may be ANY token, including "-". Refuses only a
 * dangling flag (nothing after it, or the argv ends). For --body/--body-file,
 * where "-" is meaningful input rather than a flag.
 */
function rawPrFlag(rest, flag) {
  const i = prFlagIndex(rest, flag);
  if (i === -1) return undefined;
  const v = rest[i + 1];
  if (v === undefined) err(`${flag} needs a value, got nothing`);
  if (isKnownFlag(v)) err(`${flag} needs a value, got the flag ${v}`);
  return v;
}

/** argv with every occurrence of `flag` AND its operand removed. */
function dropPrFlag(rest, flag) {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === flag) { i++; continue; }
    out.push(rest[i]);
  }
  return out;
}

async function cmdPr(sub, rest, flagUrl, flagToken, credsApi, opts) {
  // repo + instance resolved as a PAIR, before the token is requested. This is
  // the same helper `runs`/`joblogs` use, and cmdPr was not calling it (item
  // 284, defect 4): it called the plain repoPathArg, which never looks at the
  // host component of --repo and so let the instance be decided by cwd alone.
  // Measured, `--repo 127.0.0.1:PORT/o/r` typed with no --url:
  //
  //   cwd origin 127.0.0.1:PORT/inst/o/r.git -> the request went to that host
  //                                             (the caller's host decided nothing)
  //   cwd origin github.com/…                -> the request went to GITHUB.COM,
  //                                             and nothing said so
  //
  // Both rows answered alike, which is the fault: run ids, PR numbers and branch
  // names are per-instance, so an operation aimed at one instance and carried out
  // on another is indistinguishable from success. Resolving before
  // actionsClient() also matters — that is what asks creds for a token, and on
  // the pre-fix order cwd had already picked its host (and complained about its
  // own missing token) before the caller's --repo had been read at all.
  const { owner, repo } = resolveRepoForRequest(rest, flagUrl, prOperand(rest));
  const client = await actionsClient(flagUrl, flagToken, credsApi, opts);

  // -m/--style for merge. Flag-aware (see prFlag): `rest.indexOf("-m")` followed
  // by `rest[mi + 1]` takes the NEXT FLAG as the value, and with --repo now
  // reaching cmdPr in the position its own help advertises, that stopped being
  // theoretical:
  //
  //   f fj pr merge 12 -m            -> style = undefined   (was: silently "squash"-ish garbage)
  //   f fj pr merge 12 --style --repo o/r -> style = "--repo", sent to the server
  //
  // The same rule parseFlags owns: a flag's operand is never another flag.
  const style = prFlag(rest, "-m") ?? prFlag(rest, "--style") ?? "squash";
  // number is the first bare integer token. The flag NAMES all take operands, so
  // none of their values can be mistaken for a PR number; `-b` is excluded by
  // name below because it is only consumed by the review branch, which does not
  // read `number` from here… except that it does (`pr review 7 -b approve`), so
  // the review branch strips its own -b pair before reading positionals.
  const operandTokens = rest.filter((t) => !PR_VALUE_FLAGS.includes(t));
  const numberArg = operandTokens.find((t) => /^\d+$/.test(t));
  const number = numberArg ? Number(numberArg) : null;

  // Every read below is one response object away from `finish`, and that is the
  // whole point. This used to end with
  //
  //     if (res?.error) return { res, data: res.data };
  //     return { res, data: res.data };
  //
  // — the same value on both arms, so the guard decided nothing and a refusal
  // travelled on into the callers as just another body. Each caller then
  // pattern-matched the wreckage: `pr check` asked for `.message` and said "not
  // found"; `pr open` asked whether it was an array and said "list failed". Both
  // happened to exit 1, and both threw the HTTP status away — a 401 (a broken
  // credential), a 403 (no access to a private repo) and a 500 (the instance is
  // down) all arrived here as "not found". `pr status` and the CI block of `pr
  // check` read `.state`, which a refusal does not carry, so on those two paths a
  // refused request printed a healthy-looking answer and exited 0.
  //
  // A non-2xx is not a body. Report it the way every other path in this uck
  // already reports it — one line on stderr with the status and the server's own
  // bytes, exit non-zero — and keep empty stdout for a genuine empty 2xx.
  const getJson = async (url, query) => {
    const res = await client.get({ url, query, throwOnError: false });
    if (res && res.error) return finish(res);
    return { res, data: res.data };
  };

  /** A COLLECTION read, walked to its last page (item 265). Every "is there any
   *  X?" question in this command goes through here, because each of them was a
   *  one-page read of an endpoint that answers with pages: `limit: 50` is a page
   *  cap, not "all of them", and the sweep that reported "no open PRs" for PRs
   *  sitting on page 2 was one of these three calls.
   *
   *  The tally is printed here rather than at each call site so a future read
   *  cannot forget it. A non-array body is returned untouched (item 282's typed
   *  success contract) and prints no tally: it is a document, not a census.
   */
  const apiBase = await actionsBase(flagUrl);
  const getList = async (path, query = {}) => {
    const lr = await readList(client, path, query, apiBase);
    if (lr.error) return finish(lr.res);
    // The tally is printed for EVERY list read (see listTallyLine): the internal
    // probes below are exactly the reads a false "no PR exists" came from, so a
    // call site that stayed quiet would reintroduce the defect by omission.
    reportListTally(lr);
    return lr.data;
  };

  if (sub === "check" || sub === "ci") {
    let n = number;
    if (!n) {
      const branch = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
      const r = await getList(`/repos/${owner}/${repo}/pulls`, { state: "open" });
      const hit = Array.isArray(r) ? r.find((p) => p.head && (p.head.label === branch || p.head.ref === branch)) : null;
      // The tally above is what makes this sentence a census rather than a guess:
      // "no open PR for branch X" is now only ever reachable after every page of
      // pulls?state=open has been read (or after a refusal, which exits first).
      if (!hit) return err(`no open PR for branch ${branch} in ${owner}/${repo} (every open PR was read; see the pages=/rows= line)`);
      n = hit.number;
    }
    const pr = (await getJson(`/repos/${owner}/${repo}/pulls/${n}`)).data;
    if (!pr || pr.message) return err(`pr ${n}: ${pr?.message ?? "not found"}`);
    // `merged` is the state this line exists to report, and `pr.merged` is what
    // the instance answers for it: a merged PR is mergeable=false with a null
    // mergeable_state, so the lowercase "mergeable" wording made a finished merge
    // read as an open question. Measured on a merged PR of this instance.
    const state = pr.merged ? "MERGED" : pr.has_conflicts ? "CONFLICTS" : pr.mergeable ? "mergeable" : "unknown";
    const lines = [`#${n} ${pr.title} [${pr.state}]`, `  merge: ${state}`];
    // A PR's commit list walked to the end: `commits[length-1]` is the head SHA,
    // and a head taken from page 1 of a long branch is NOT the head — the CI
    // status printed underneath would be for a commit that is no longer the tip.
    const commits = await getList(`/repos/${owner}/${repo}/pulls/${n}/commits`);
    if (Array.isArray(commits) && commits.length) {
      const head = commits[commits.length - 1].sha;
      const cs = (await getJson(`/repos/${owner}/${repo}/commits/${head}/status`)).data;
      if (cs && cs.state) lines.push(...prStatusLines(cs));
    }
    return process.stdout.write(lines.join("\n") + "\n");
  }

  if (sub === "status") {
    // ref = the first positional that is not a flag or a flag's operand.
    // parseFlags owns that rule (it is the same rule whose absence let a repo
    // name become a grep pattern); hand-writing `indexOf("--repo")` here again
    // is a second reader of one argv, which is what this fix removes.
    const ref = parseFlags(rest).positionals.find((t) => !/^\d+$/.test(t)) || "HEAD";
    let sha;
    try {
      sha = execSync(`git rev-parse --verify --quiet ${ref}^{commit}`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    } catch { sha = ""; }
    if (!sha) return err(`cannot resolve ref: ${ref}`);
    const cs = (await getJson(`/repos/${owner}/${repo}/commits/${sha}/status`)).data;
    if (!cs || cs.message) return err(`status for ${sha.slice(0, 7)}: ${cs?.message ?? "not found"}`);
    const lines = [`${sha.slice(0, 7)}: ${cs.state}${(cs.statuses || []).length ? ` (${cs.total_count} context${cs.total_count === 1 ? "" : "s"})` : ""}`];
    for (const l of prStatusLines(cs)) lines.push(l.replace(/^    /, "  "));
    return process.stdout.write(lines.join("\n") + "\n");
  }

  if (sub === "merge" || sub === "m") {
    if (!number) return err("pr merge needs a PR number");
    // Forgejo merge endpoint: POST with body {Do: "merge"|"squash"|"rebase"}.
    // (The old PUT + merge_style/run_status_checks body is dead: the server
    // ignores unknown fields and the call silently did nothing while this
    // wrapper still printed "merged".)
    const res = await client.post({ url: `/repos/${owner}/${repo}/pulls/${number}/merge`, body: { Do: style, merge_when_checks_succeed: false }, throwOnError: false });
    // The read-back is the only proof, and it is what this branch exits on.
    // A 2xx over an empty body is the instance's documented answer to a payload
    // it did not need, so the POST's own status cannot distinguish "merged" from
    // "nothing happened": GET .../merge answers 204 for a merged PR and 404 for
    // one that is still open (measured against this instance). An earlier
    // revision reported "merged" from the POST alone and was wrong.
    const chk = await client.get({ url: `/repos/${owner}/${repo}/pulls/${number}/merge`, throwOnError: false });
    if (!chk?.error) return process.stdout.write(`merged #${number} (${style})\n`);
    if (res?.error) {
      return err(`merge #${number} failed: ${apiError(res, "server rejected the merge (already merged, blocked by protections, or lacking approvals)")}`);
    }
    return err(`merge #${number} NOT confirmed: server accepted the call but the PR is not marked merged (approvals/protections?)`);
  }

  if (sub === "open" || sub === "ls") {
    // (d) THE HEARTBEAT READ. This is the command that answers "are there open
    // PRs?", so it is the one place a false negative becomes a decision: a sweep
    // that printed `no open PRs` and exited 0 stopped whatever was watching.
    // Every answer here now carries its evidence, including the empty one:
    // `no open PRs (pages=1 rows=0)` is a census, and a bare `no open PRs` is no
    // longer something this command can print.
    const lr = await readList(client, `/repos/${owner}/${repo}/pulls`, { state: "open" }, apiBase);
    if (lr.error) return finish(lr.res);
    const tally = listTallyLine(lr);
    const r = lr.data;
    // A refusal is reported above by finish(); the only way to this line is a 2xx
    // that was not a list. Say what arrived, and from where, instead of "list
    // failed" — the single sentence a 401, a 403 and a 500 all used to answer with.
    if (!Array.isArray(r)) {
      return err(
        `/repos/${owner}/${repo}/pulls answered HTTP ${apiStatus(lr.res ?? null) ?? "2xx"} with ${describeValue(r)}, not a list.` +
          "\n  Nothing is claimed about open pull requests, because that is not a list to read.",
      );
    }
    // A single page the CALLER asked for (page=/per_page=) is printed with its
    // tally; a full walk of a 1-page list has nothing to qualify.
    const suffix = tally ? ` [${tally}]` : "";
    if (!r.length) return process.stdout.write(`no open PRs${tally ? ` (${tally})` : ""}\n`);
    return process.stdout.write(
      r.map((p) => `#${p.number} ${p.title} [${(p.head && p.head.label) || (p.head && p.head.ref)}]`).join("\n") +
        (suffix ? `\n${suffix.replace(/^/, "  ")}` : "") + "\n",
    );
  }

  if (sub === "review") {
    // One endpoint for approve AND request-changes: POST /reviews, and the ONLY
    // difference between them is the enum in `event`. This instance speaks the
    // Forgejo-native enum (REVIEW_EVENT), not GitHub's APPROVE.
    // The body is claimed BEFORE the event is looked up: main searched all of
    // argv, so `-b comment` posted event=COMMENT and `-b request-changes` filed
    // a reject on a PR the caller was approving — the caller's own review text
    // became the ballot.
    // -b keeps prFlag's dash rule: a review body that began with a dash would be
    // indistinguishable from the next flag, and the ballot is too important to
    // guess at. `pr review 7 -b -` for an empty body is not a documented form.
    const body = prFlag(rest, "-b");
    // Drop the -b PAIR (flag and operand) before hunting for the event token: the
    // operand is a value, not a candidate ballot.
    const words = dropPrFlag(rest, "-b");
    const operands = new Set(Object.values(parseFlags(words).values));

    let event = null;
    for (const token of words) {
      if (operands.has(token)) continue;
      event = reviewEventToken(token, body);
      if (event) break;
    }
    if (!event) return err(`pr review needs one of ${Object.values(REVIEW_EVENT).join("|")}`);
    if (!number) return err("pr review needs a PR number");
    const res = await client.post({
      url: `/repos/${owner}/${repo}/pulls/${number}/reviews`,
      body: body === undefined ? { event } : { event, body },
      throwOnError: false,
    });
    // `state` is the instance's own record of the review it filed, so it is the
    // proof the ballot is the one that was asked for. The SDK parses a success
    // body and leaves an error body as text, which is why this reads through
    // apiData() and checks `error` rather than assuming `data` exists.
    const posted = apiData(res);
    if (!res?.error && posted?.state === event) return process.stdout.write(`review #${number}: ${posted.state}\n`);
    if (!res?.error) {
      return err(`review #${number} failed: the instance answered HTTP ${apiStatus(res) ?? "2xx"} without the ${event} review it was asked to file${rawSuffix(res)}`);
    }
    const hint = apiStatus(res) === 422 ? ` event must be one of ${Object.values(REVIEW_EVENT).join("|")}` : "";
    return err(`review #${number} failed: ${apiError(res, "server rejected the review")}${hint}`);
  }

  if (sub === "create" || sub === "new") {
    // POST /repos/{owner}/{repo}/pulls needs {head, base, title}; body is optional.
    // Everything except the title is inferable, because the point of this command
    // is to open a PR for the branch you are standing on without re-typing what
    // git already knows. `git remote get-url origin` is already how repoPathArg()
    // finds the repo, so head/base come from the same source.
    const gitAt = (args) => {
      try {
        return execSync(`git ${args}`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
      } catch { return ""; }
    };

    // head: --head, else the current branch. A detached HEAD has no branch to
    // open a PR from, so say that rather than POSTing an empty head and getting
    // an opaque 400 back.
    const head = prFlag(rest, "--head") ?? gitAt("rev-parse --abbrev-ref HEAD");
    if (!head || head === "HEAD") {
      return err("pr create needs a head branch: not on a branch (detached HEAD). Pass --head <branch>.");
    }
    // base: --base, else the remote's HEAD symbolic ref, else "main". Resolved
    // once and reused for the same-branch guard below, so the guard and the POST
    // can never disagree about what the base is.
    const base = prFlag(rest, "--base")
      ?? (gitAt("symbolic-ref --short refs/remotes/origin/HEAD").replace(/^origin\//, "") || "main");

    // Opening a PR from the base into itself is always wrong and Forgejo answers
    // it with an unhelpful 4xx, so catch it locally.
    if (head === base) {
      return err(`pr create: head and base are both '${base}'. Switch to a feature branch or pass --head <branch>.`);
    }

    // title: --title, else the head branch's last commit subject. Commit subjects
    // make decent PR titles and it means `git push && f fj pr create` works bare.
    const title = prFlag(rest, "--title") ?? gitAt(`log -1 --format=%s ${head}`);
    if (!title) return err("pr create needs a title: --title <text>, or a commit on the head branch to infer one from.");

    // body: --body <text>, --body-file <path>, or "-" to read stdin. Deliberately
    // NOT a bare positional: `pr create "some title"` would be ambiguous against
    // the [number] argument the other pr subcommands take.
    let body = null;
    const file = rawPrFlag(rest, "--body-file");
    // --body is the one flag whose operand may legitimately start with a dash
    // ("-" means stdin), so it is read raw rather than through prFlag's dash rule.
    const inline = rawPrFlag(rest, "--body");
    if (file !== undefined) {
      try { body = fs.readFileSync(file, "utf8"); }
      catch (e) { return err(`cannot read --body-file ${file}: ${e.message}`); }
    } else if (inline !== undefined) {
      if (inline === "-") body = fs.readFileSync(0, "utf8");
      else body = inline;
    }

    // A PR already open for this branch is the common accident: pushing, opening
    // a PR, pushing again, re-running the command. Forgejo refuses the second
    // create with a bare message, so detect it and hand back the number instead.
    const existing = await getList(`/repos/${owner}/${repo}/pulls`, { state: "open" });
    const dupe = Array.isArray(existing)
      ? existing.find((p) => p.head && (p.head.ref === head || p.head.label === head)) : null;
    if (dupe) return err(`#${dupe.number} is already open for '${head}' (${dupe.html_url})`);

    const res = await client.post({
      url: `/repos/${owner}/${repo}/pulls`,
      body: { head, base, title, ...(body != null ? { body } : {}) },
      throwOnError: false,
    });
    if (res?.error) {
      return err(`pr create failed: ${apiError(res, "the instance refused to create the pull request")}`);
    }
    const pr = res.data ?? {};
    if (!pr.number) return err(`pr create: unexpected response (${JSON.stringify(pr).slice(0, 160)})`);
    return process.stdout.write(`#${pr.number} ${pr.title}\n${pr.html_url}\n  ${head} -> ${base}\n`);
  }

  err("usage: f fj pr <check [number]|create [--head b] [--base b] [--title t] [--body text|-|--body-file p]|merge [number] [-m style]|review [number] <approve|request-changes|comment> [-b text]|status <sha|ref>|open>");
}

function usage() {
  err(
    "usage: f fj <cmd>\n" +
    "  ls [query]               list/search endpoints (491)\n" +
    "  call <name> [json]       call a named endpoint; json = {key:val,..., body:{...}}\n" +
    "  call <name> -f file      read params from file\n" +
    "  <METHOD> <path> [json]   raw call; on POST/PUT/PATCH the json IS the body,\n" +
    "                           sent as application/json (never form-encoded):\n" +
    "                           e.g. PATCH repos/o/r/issues/1 '{\"title\":\"x\"}'\n" +
    "                           flat-body routes take the field at the top level:\n" +
    "                           POST repos/o/r/pulls/1/merge '{\"Do\":\"merge\"}'\n" +
    "                           raw -f reads a FILE as the body verbatim; -f and an\n" +
    "                           inline json together are refused (two payloads)\n" +
    "  whoami                   userGetCurrent (needs auth)\n" +
    "  version                  getVersion (no auth)\n" +
    "  urls                     show resolved base url + token source\n" +
    "  --url <base>             override base (default: FORGEJO_URL > git origin > fj.defaultHost)\n" +
    "  --token <tok>            override token (default: FORGEJO_TOKEN, then creds)\n" +
    "  --wait [sec]             block until a cred appears (default 300s). Off by\n" +
    "                           default: without a token fj fails immediately and\n" +
    "                           says whether creds are locked or simply unset.\n" +
    "  runs [newest|<run_id>]   list recent action runs (id status event sha ref) / show one\n" +
    "  runs <run_id> --joblogs [grep] [--job <n>] [--out dir]  download+grep a run's job logs\n" +
    "  joblogs <run_id> ...     same as `runs <run_id> --joblogs`\n" +
    "  pr check [number]        PR + CI status (default: PR of head branch)\n" +
    "  pr create [--head b] [--base b] [--title t] [--body text|-|--body-file p]\n" +
    "                           open a PR; head/title inferred from the current\n" +
    "                           branch, base from origin/HEAD (default main)\n" +
    "  pr merge [number] [-m squash|merge|rebase]   merge a PR (default squash)\n" +
    "                           (POST .../merge wants a FLAT {\"Do\":...} body; not body:{...})\n" +
    "  pr review [number] <approve|request-changes|comment> [-b text]   (sends event=APPROVED, not APPROVE)\n" +
    "  pr status <sha|ref>      commit CI status (e.g. HEAD, origin/main)\n" +
    "  pr open                  list open PRs of the current repo\n" +
    "  --repo <owner>/<repo>    (runs/joblogs/pr) target repo; default: git origin\n" +
    "  --timeout <sec>          deprecated alias for --wait <sec>"
  );
}

/** Rank named endpoints by relevance to a query.
 *
 * Scores the NAME and, since this was written, the URL TEMPLATE too. The name
 * alone made `f fj ls actions` and `ls Logs` return nothing useful even though
 * the SDK ships actionRun (/repos/{owner}/{repo}/actions/runs/{run_id}) and
 * listActionRuns -- you could not discover them by what they are for, so you
 * ended up guessing REST paths by hand and reading 404s as permission failures.
 * Paths are also what `ls` prints, so a query that cannot match them makes the
 * tool unable to answer its own output.
 * */
function searchEndpoints(sdk, query, pathMap) {
  const fns = Object.keys(sdk).filter((k) => typeof sdk[k] === "function");
  if (!query) return fns;
  const q = query.toLowerCase();
  const tokens = q.split(/[^a-z0-9]+/).filter(Boolean);
  const scored = [];
  for (const name of fns) {
    const lower = name.toLowerCase();
    // camel words
    const words = name.replace(/([A-Z])/g, " $1").toLowerCase().split(/\s+/);
    let score = 0;
    for (const t of tokens) {
      if (lower.startsWith(t)) score += 100;
      else if (lower.includes(t)) score += 40;
      if (words.some((w) => w === t)) score += 30;
      else if (words.some((w) => w.startsWith(t))) score += 12;
    }
    // Path segments, scored below every name hit so "repoGet" still wins over a
    // endpoint that merely lives under /repos/. A segment match is what people
    // type when they know the URL but not the operation name.
    const url = pathMap?.get(name)?.url;
    if (url) {
      const segs = url.toLowerCase().replace(/[{}]/g, " ").split(/[^a-z0-9]+/).filter(Boolean);
      for (const t of tokens) {
        if (segs.some((s) => s === t)) score += 28;
        else if (segs.some((s) => s.startsWith(t))) score += 10;
        else if (url.toLowerCase().includes(t)) score += 6;
      }
    }
    if (score > 0) scored.push({ name, score });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return scored.map((s) => s.name);
}

/** Show signature-ish info: endpoint name + its path (scrape from the module). */
let _pathMap = null;
async function buildPathMap() {
  if (_pathMap) return _pathMap;
  _pathMap = new Map();
  try {
    const src = fs.readFileSync(path.join(__dirname, "node_modules/@llamaduck/forgejo-ts/dist/index.mjs"), "utf8");
    // Each endpoint is emitted as one of two spellings, and BOTH occur in the
    // shipped dist/index.mjs:
    //   var userGetCurrent = (options) => (options?.client ?? client).get({ ... })
    //   var repoGet        = (options) => (options.client  ?? client).get({ ... })
    // so the group is `(?:\?)?\.?` — optional `?`, optional `.`.
    //
    // It used to be `(?:\?\.)?`, which reads as "optionally the two-character
    // sequence ?." — that accepts `options?.client` and even `optionsclient`, but
    // REJECTS the plain `options.client` that repoGet/repoListPullRequests/
    // repoCreatePullRequest are generated with. Consequence: the map held 76 of
    // 491 endpoints, and a missing entry fails SILENTLY — cmdCall gets
    // urlTemplate=null and routes path params into the query string, so
    // `call repoGet ownerName=… repoName=…` requested
    // `/repos/{owner}/{repo}?ownerName=…` and Forgejo replied by looking up a
    // user literally named "{owner}": the unhelpful `GetUserByName` error.
    // `f fj ls` still printed 491 names, which is what hid this.
    //
    // If you touch this, print the parse count: it must equal the number of
    // endpoints `ls` lists (491 today), and spot-check a templated one such as
    // repoGet -> "/repos/{owner}/{repo}".
    const re =
      /var\s+([A-Za-z0-9_]+)\s*=\s*\(options\)\s*=>\s*\(options(?:\?)?\.?client\s*\?\?\s*client\)\.([a-z]+)\(\s*\{[\s\S]*?url:\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const [, name, method, url] = m;
      if (!_pathMap.has(name)) _pathMap.set(name, { method: method.toUpperCase(), url });
    }
  } catch (e) {
    // A missing dep is NOT best-effort: the swallow here turned an uninstalled
    // uck into `f fj ls <query>` printing 491 bare names with no paths, and
    // empty output for a query whose URL it could not read — indistinguishable
    // from "this endpoint has no path". Only a read failure on a tree we have
    // already established is installed stays silent (an EACCES mid-call should
    // not kill an answer that is merely less precise).
    if (!fs.existsSync(path.join(__dirname, "node_modules", "@llamaduck", "forgejo-ts"))) reportSdkMissing(e);
  }
  return _pathMap;
}

async function cmdLs(query) {
  const mod = await sdk();
  // Build the path map FIRST: ranking needs the URL templates, not just names.
  const pm = await buildPathMap();
  const names = searchEndpoints(mod, query, pm);
  if (query && !names.length) {
    // Silence was the bug. `ls <query>` printed nothing for a query matching no
    // endpoint, indistinguishable from "nothing found" -- the same failure shape
    // as a locked creds store printing nothing. Only claim a near miss when one
    // is real: dropping a suffix (repoListPullRequestFiles -> repoGetPullRequest)
    // is not a typo correction, and suggesting a query that also returns nothing
    // sends the caller in circles. So: report the empty result, and say plainly
    // that this SDK may simply not expose the operation.
    //
    // Genuinely absent from the 491 generated operations, verified: any Actions
    // *log* endpoint. `ls runs` finds listActionRuns/actionRun, but there is no
    // /logs path in the spec -- fetching a log means a raw GET (see the ACTIONS
    // note below), not a named endpoint.
    err(
      `no endpoint matches '${query}' among ${Object.keys(mod).filter((k) => typeof mod[k] === "function").length} generated operations.\n` +
        `  search by a path word instead (f fj ls runs | pulls | secrets | runners)\n` +
        `  some operations are absent from the spec -- Actions LOGS are: call the raw path instead\n` +
        `  (f fj GET /repos/<owner>/<repo>/actions/runs/<run_id>/logs, see 'f fj ls runs' for the run id)`,
    );
  }
  const lines = names.map((n) => {
    const info = pm.get(n);
    return info ? `${info.method.padEnd(5)} ${n}  ${info.url}` : `${n}`;
  });
  process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
}

/**
 * ACTIONS RUN ID -- read this before hand-writing an /actions/runs/... path.
 * Three different numbers identify one run, and mixing them up looks exactly
 * like a permissions failure:
 *
 *   listActionRuns[].id        3583   what /actions/runs/{run_id} and its /logs
 *                                     child endpoint accept. THIS is the one.
 *   listActionTasks[].id       43     per-ATTEMPT row id. Not a run id.
 *   listActionTasks[].run_number 10   what the WEB UI URL shows (/runs/10).
 *
 * /repos/{o}/{r}/actions/tasks is not in the 491 generated operations by that
 * name (listActionTasks is, and it is the same endpoint), and its `id` is the
 * trap: feeding it to /actions/runs/{run_id} returns
 *   {"message":"resource does not exist"}
 * with no status code (the SDK gives none), which reads as "your token cannot
 * read Actions" when it only means "wrong number". Resolve the id with
 * `f fj call listActionRuns owner=... repo=...` and use .id.
 *
 * Logs: GET /repos/{owner}/{repo}/actions/runs/{run_id}/logs returns a ZIP
 * (one <job>-<jobid>-attempt-N.log per job), not text. Per-job
 * /jobs/{id}/logs does NOT exist on this instance -- 404. There is no named
 * endpoint for logs at all, so it must be a raw GET.
 * */

// ---- actions (runs / joblogs) ----
//
// The run ids that appear in these commands are the listActionRuns[].id
// values (e.g. 3583). The web UI's /actions/runs/10 uses run_number (a
// different counter); /actions/tasks ids are per-attempt row ids. Only
// the former work with /actions/runs/{run_id}.

async function actionsBase(flagUrl) {
  const base = resolveBaseUrl(flagUrl);
  if (!base) err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  return apiUrl(base);
}

/** The API base a walked list must strip out of an absolute Link header. */
function actionsApiBase(flagUrl) {
  const base = resolveBaseUrl(flagUrl);
  if (!base) err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  return apiUrl(base);
}

async function actionsClient(flagUrl, flagToken, credsApi, opts) {
  const base = resolveBaseUrl(flagUrl);
  if (!base) err("no base url (not in a git clone; pass --url)");
  const tok = await resolveToken(flagToken, base, credsApi, opts);
  needToken(tok);
  await sdk();
  // A raw-path client: the actions endpoints we need (run listing, run detail,
  // run jobs, run logs) take the repo as ownerName/repoName in their declared
  // parameters, but the named SDK fns bind the TEMPLATE names {owner}/{repo},
  // so passing ownerName=... through splitParams leaves the braces unfilled
  // and Forgejo 404s looking up a user literally named "{owner}".
  return makeClient(apiUrl(base), tok.token);
}

function parseKvPairs(tokens) {
  const out = {};
  for (const t of tokens) {
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq);
    let v = t.slice(eq + 1);
    if (v !== "" && /^[[{\d-]|^(true|false|null)$/.test(v)) {
      try { v = JSON.parse(v); } catch { /* keep as string */ }
    }
    out[k] = v;
  }
  return out;
}

function parseRepoPath(p) {
  // The error text has always offered the bare <owner>/<repo> form; only the
  // /repos/... prefix was ever matched, so a caller who followed the message got
  // the message back. Accept both, and name the input that failed -- an error
  // that recites the spec without saying what was wrong with THIS input sends
  // the caller back to the command line to re-guess.
  const m =
    p.match(/^\/repos\/([^/]+)\/([^/]+)\/?(.*)$/) ||
    String(p).match(/^([^/]+)\/([^/]+)\/?(.*)$/);
  if (!m) err(`expected /repos/<owner>/<repo>[/...] or <owner>/<repo>[/...], got "${p}"`);
  return { owner: m[1], repo: m[2], rest: m[3] || null };
}

function repoPathFromCwd() {
  // <owner>/<repo> from the git origin of the current directory.
  try {
    const out = execSync("git remote get-url origin", { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    if (!out) err("no git origin in current directory; pass <owner>/<repo>");
    // https://host/owner/repo(.git) or [user@]host:owner/repo(.git)
    const m = out.match(/[:/]([^/:\s]+)\/([^/:\s]+?)(?:\.git)?$/);
    if (!m) err(`cannot parse owner/repo from git origin: ${out}`);
    return `${m[1]}/${m[2]}`;
  } catch {
    err("no git origin in current directory; pass <owner>/<repo>");
  }
}

// Every flag this uck takes by name, and whether it consumes an operand.
// --repo/--url/--token/--wait/--timeout are global (read in register());
// --job/--out belong to joblogs. The table exists so the ONE rule "a flag
// consumes exactly one operand" is stated once instead of being re-implemented
// per command, badly: cmdJoblogs' collector knew it for --job and --out and not
// for --repo, so the repo name was left in the positional pile and became the
// grep pattern.
const FLAGS = {
  "--repo": true, "--url": true, "--token": true, "--wait": false, "--timeout": true,
  "--job": true, "--out": true,
};

/**
 * Walk argv as (flag, value) PAIRS. Returns every token that is neither a flag
 * nor a flag's operand -- i.e. the positionals -- in argv order.
 *
 * A flag whose operand is missing or is itself another flag is an error HERE,
 * at the flag, rather than a value that silently lands somewhere else. Measured
 * on cb20b79: `f fj runs 19306 --joblogs --out --repo o/r` took "--repo" as the
 * output directory, wrote the log into a directory literally named `--repo`, and
 * then grepped it for "o/r" -- exit 0, two silent lies on one command line.
 */
function parseFlags(rest) {
  const positionals = [];
  const values = {};
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (Object.prototype.hasOwnProperty.call(FLAGS, t)) {
      if (!FLAGS[t]) continue; // a switch: no operand to consume
      const v = rest[i + 1];
      // Reject at the flag and name it. Taking the NEXT FLAG as the value is how
      // `--joblogs --out --repo o/r` saved a log into a directory literally named
      // `--repo` and then grepped it for "o/r" -- twice wrong, exit 0.
      if (v === undefined) err(`${t} needs a value`);
      if (v.startsWith("-")) err(`${t} needs a value, got ${v}`);
      if (values[t] === undefined) values[t] = v; // first occurrence wins
      i++; // the operand belongs to the flag; it is never a positional
      continue;
    }
    if (t.startsWith("--")) continue; // unknown flag: not ours to pair
    positionals.push(t);
  }
  return { positionals, values };
}

// The <owner>/<repo>, --job filter and --out directory a command was given,
// from the same walk that produced its positionals. Values and positionals
// must come from one pass: reading the same argv twice, once by index and once
// by pairing, is what let one command line mean two things.
function flagValues(rest) {
  const { values } = parseFlags(rest);
  return { repo: values["--repo"], jobFilter: values["--job"], outDir: values["--out"] };
}

/**
 * The <owner>/<repo> a command should act on, and where it came from.
 *
 * Explicit --repo wins; else a bare owner/repo positional; else the git origin of
 * the current directory. "from" is what the mismatch guard below is written
 * against, which is the whole point: a caller who asked for one repo and got
 * another repo's CI log cannot tell from stdout, so fj has to keep track of
 * which of the two it used.
 */
// Which INSTANCE the request goes to is not this function's business -- it never
// saw --url. resolveInstance and assertRepoMatchesInstance own that, and every
// caller runs them as a pair so the pairing cannot be half-applied.
function repoSelectionArg(rest) {
  // --repo is resolved HERE and nowhere else, so no command has to know which
  // flags belong to another command -- that omission is how a repo name used to
  // leak into cmdJoblogs' grep. joblogs-flag-values.test.mjs pins that this one
  // function owns the flag instead of a second copy reading it.
  const explicit = parseFlags(rest).values["--repo"];
  if (explicit !== undefined) {
    const v = explicit;
    // Reject at the flag, and name the offending value. Returning a slashless
    // value to fail later in parseRepoPath produced "expected
    // /repos/<owner>/<repo>" -- a message naming neither the flag nor the value.
    if (!v) err("--repo needs <owner>/<repo>, got nothing");
    if (v.startsWith("--")) err("--repo needs <owner>/<repo>, got the flag " + v);
    // Shape only: at least two path components, none of them empty. A third
    // component is deliberately NOT rejected here. <host>/<owner>/<repo> has
    // to survive long enough to reach assertRepoMatchesInstance, the only
    // place that knows which instance this command resolves -- rejecting it
    // here answered a cross-instance question with a grammar error that named
    // neither host and pointed the caller at nothing.
    const parts = v.split("/");
    if (parts.length < 2 || parts.some((p) => !p)) {
      err(`--repo needs <owner>/<repo>, got "` + v + `"`);
    }
    return { path: v, from: "--repo" };
  }
  const p = parseFlags(rest).positionals.find(
    (t) => !t.includes("=") && t !== "newest" && !/^\d+$/.test(t) && t.includes("/"),
  );
  if (p) return { path: p, from: "--repo" }; // a bare token is an explicit ask too
  return { path: repoPathFromCwd(), from: "git origin" };
}

function repoPathArg(rest) {
  return repoSelectionArg(rest).path;
}

/**
 * Resolve the repo a command acts on AND the instance it will be fetched from,
 * in that order, and stop if the two disagree.
 *
 * The order is the fix. `actionsClient` is what asks creds for a token, and it
 * picks the host from cwd, so the pre-fix sequence (`repo -> parse ->
 * actionsClient`) meant cwd had already won -- and had already complained about
 * its own missing token -- before the `--repo` value had been read at all.
 * Measured on cb20b79: with `--repo kensand.net/nucleotide` held constant and
 * only cwd changed, the three answers were `run 99999991: resource does not
 * exist`, `no token for github.com` and `no token for codeup.aliyun.com`.
 *
 * Both commands that fetch by run id call THIS, so the pairing cannot be
 * half-applied: it used to be four copy-pasted lines in two functions, and the
 * copies had already drifted.
 */
function resolveRepoForRequest(rest, flagUrl, operand) {
  const sel = repoSelectionArg(rest);
  // The run id is not used to decide anything; it makes the guard's two remedy
  // lines commands you can run instead of patterns you have to complete. `operand`
  // lets a caller supply the thing it is naming (a PR number for `pr create`) when
  // its own argv has no bare integer in it.
  assertRepoMatchesInstance(sel, flagUrl, operand ?? rest.find((x) => /^\d+$/.test(x)), rest);
  const { owner, repo } = parseRepoPath("/repos/" + sel.path);
  return { owner, repo, sel };
}

/**
 * The instance (host) a request will actually go to, and where it came from.
 * Same precedence as resolveBaseUrl -- --url, then FORGEJO_URL, then the cwd
 * clone's git origin -- reported separately, because the difference between an
 * instance the CALLER named and one fj INFERRED is the whole content of the
 * guard below.
 */
function resolveInstance(flagUrl) {
  // Same precedence as resolveBaseUrl -- --url, then FORGEJO_URL, then the cwd
  // clone's git origin -- but keeping WHICH of the three won, because the first
  // two are things the caller typed or set and the third is inferred from where
  // they happen to be standing. That distinction is the entire content of the
  // guard below and it cannot be derived from the URL string. resolveBaseUrl is
  // called, not duplicated: two precedence rules that can drift is worse than
  // one that has to be read.
  const explicit = flagUrl ? "--url" : process.env.FORGEJO_URL ? "FORGEJO_URL" : null;
  const url = resolveBaseUrl(flagUrl);
  if (!url) err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  return {
    url,
    host: hostFromUrl(url),
    explicit,
    from: explicit ? explicit : "the git origin of the current directory",
  };
}

/**
 * Guard against the failure this uck can least afford: answering about repo B
 * while the caller asked for repo A.
 *
 * `--repo` picks the REPO. The instance (host) comes from --url, then
 * FORGEJO_URL, then the cwd clone's git origin, and before this guard the two
 * never met: the host component of `--repo` was never read, and the request went
 * to whatever host cwd implied. Measured on cb20b79 with `--repo
 * kensand.net/nucleotide` held constant and only cwd changed:
 *
 *   cwd origin forgejo.kensand.net/kensand.net/nucleotide -> run 99999991: resource does not exist
 *   cwd origin github.com/kensand/kensand-fcli-ucks       -> no token for github.com
 *   cwd origin codeup.aliyun.com/kensand/demo-repo        -> no token for codeup.aliyun.com
 *
 * The `--repo` value decided nothing in any row; cwd decided all three. On a
 * single host, `--repo kensand.demo/x/y` reached the server with the host half in
 * the OWNER slot: `f: API error GetUserByName`.
 *
 * The two cases deserve different answers:
 *
 *  - `--url` names the instance on the same command line as `--repo`. That is an
 *    instruction, so honour it: `--url A --repo B/o/r` means `go to A, fetch
 *    B/o/r` and nothing is being stripped.
 *  - The instance came from FORGEJO_URL or from cwd while the caller wrote a
 *    different one into `--repo`. Stop, and name both hosts. FORGEJO_URL is NOT
 *    treated as an instruction even though it outranks the git origin: it is set
 *    once for a shell, so it silently outranks the clone you are standing in, and
 *    letting it license a stripped host would reproduce the fault from the other
 *    direction.
 *
 * Why refuse rather than strip the host and carry on: run ids are per-instance.
 * The same number on two instances answers with the WRONG RUN, in the right
 * format, with exit 0, and nothing downstream could tell. A run id is not a
 * global identifier and fj must not behave as if it were.
 */
// runId decides nothing here: it is echoed into the two remedy lines so they
// come out as commands to run rather than patterns to fill in.
// Does this --repo value look like the runs/joblogs shape the guard was written
// for? <host>/<owner>/<repo> is that shape; a bare host is not a repo at all.
const RUN_ID_SHAPE = /^[^/]+\/[^/]+\/.+/;
function assertRepoMatchesInstance(sel, flagUrl, runId, rest = []) {
  const asked = String(sel.path);
  const slash = asked.indexOf("/");
  const first = asked.slice(0, slash);
  const repoPart = asked.slice(slash + 1);
  // <owner>/<repo> has no host, so it means "the instance this command already
  // resolves": the shape the fleet types every day, untouched by this guard.
  if (!(first.includes(".") || first === "localhost")) return;

  if (flagUrl) return; // --url chose the instance on this command line; honour it

  // Compare against what the command will ACTUALLY talk to -- resolveBaseUrl,
  // called with nothing stripped -- because that is the host the caller would be
  // wrong about, and naming anything else sends them to change the wrong thing.
  //
  // FORGEJO_URL is not treated as an instance CHOICE even though it can win that
  // resolution: it is set once per shell and outranks the directory you are
  // standing in without ever being asked, so letting it license a stripped host
  // would reproduce the silent-strip fault from the other direction. It is named
  // in the message with its value, and the clone's own host is named alongside,
  // so the caller can tell which of the two to change.
  // THE OTHER `--url` IS HERE TOO. `--url` at the front of the line is consumed by
  // register() and re-inserted into the subcommand's argv, so by the time this
  // guard runs the instance is already EXPLICITLY chosen and the host component of
  // `--repo` is redundant detail: `f fj pr create --url A --repo A/o/r` means "go
  // to A, use o/r" and must be carried out, not refused. The `flagUrl` parameter is
  // null in that shape (register() consumed the flag), so the pair is read back out
  // of the same argv the subcommand reads — one argv, one reader, no second
  // precedence rule to drift.
  // No `--url` read-back here, and none is needed: register() consumes a global
  // `--url` wherever it is typed and passes the RESULT down as `flagUrl`, so the
  // parameter already covers `f fj --url A pr create` and `f fj pr create --url A`
  // alike. An earlier draft of this fix also re-read the pair out of the
  // subcommand argv; measured with a mutant, that extra read changed nothing at
  // all — the same request went to the same host either way — so it was a guard
  // that could not fire, and it is gone. What the guard decides is in `target`.
  const effectiveUrl = flagUrl;

  // WHAT THE GUARD ACTUALLY REFUSES: a host that DISAGREES with the instance this
  // command resolves. It used to refuse on "a host was typed and --url was not",
  // which conflated two different command lines:
  //
  //   cwd origin 127.0.0.1:9/o/r.git, `--repo 127.0.0.1:9/o/r`
  //     -> AGREEMENT. The caller named the instance it is already standing in, so
  //        the instruction is unambiguous and must be carried out. Refusing this
  //        (the old behaviour, reached via the `pr` path in item 284) answers a
  //        correct command with an error.
  //   cwd origin github.com/…, `--repo forgejo.example/o/r`
  //     -> DISAGREEMENT. Two instances named, nothing on the line decides: refuse.
  //
  // This is the "two conditions, two answers" half of host selection, and without
  // it `--repo` still decides nothing — every command line that names a host gets
  // the same answer regardless of whether that host is the right one.
  const target = effectiveUrl || process.env.FORGEJO_URL || resolveBaseUrl(null);
  if (effectiveUrl) return; // --url chose the instance on this command line; honour it

  const envUrl = process.env.FORGEJO_URL;
  const cloneUrl = (() => {
    delete process.env.FORGEJO_URL;
    try { return resolveBaseUrl(null); } finally {
      if (envUrl !== undefined) process.env.FORGEJO_URL = envUrl;
    }
  })();
  if (target && hostFromUrl(target) === hostFromUrl(first)) return;
  // ^ AGREEMENT — see the block above: the caller named the instance this command
  // already resolves, so there is nothing to disambiguate and nothing to strip.
  // The host component then reaches parseRepoPath as an owner segment, exactly as
  // the --url shape has always let it (test/repo-resolution.test.mjs pins that
  // `--url A --repo B/o/r` is routed as typed, host included, and is NOT stripped).
  // The host in the path is visible in the URL that goes out, so a caller who
  // names an instance can see it named in the request.

  if (!target) {
    // Nothing to talk to, and an instance was named. The generic "not in a git
    // clone" wording below would never mention the instance the caller asked for.
    err(
      "--repo " + asked + " names instance " + JSON.stringify(first) + ", but this", +
      " command resolves no instance: no --url, no FORGEJO_URL and no git origin", +
      " here, so \" + JSON.stringify(first) + \" would not be used as a host." + NL +
      "      f fj --url " + (/^https?:/.test(asked) ? asked : "https://" + first) + " ... --repo " + repoPart,
    );
  }
  const host = hostFromUrl(target);
  // A clone is only worth naming when it is there AND it is not the host already
  // winning; with FORGEJO_URL set outside a repo there is no clone to talk about.
  const cloneHost = cloneUrl ? hostFromUrl(cloneUrl) : null;
  const source =
    envUrl && host === hostFromUrl(envUrl)
      ? cloneHost && cloneHost !== host
        ? "FORGEJO_URL=" + envUrl + ", which outranks this directory's git origin (" + cloneHost + ")"
        : "FORGEJO_URL=" + envUrl
      : "the git origin of the current directory";

  // Both remedies are complete commands built from what the caller typed.
  //
  //  - --url takes a BASE URL and the host is read out of it, so it has to be
  //    shown with a scheme: "--url https://host" on its own reads as a hostname,
  //    and the first thing a caller does with that is drop the scheme, which then
  //    resolves to nothing.
  //  - <host>/<owner>/<repo> is not a base URL, and the tail after the host is
  //    not a bare <owner>/<repo>, so "just drop the host" is not an instruction
  //    the typed line can be edited into. Split it here, print both options in
  //    full, and carry the run id across when there is one.
  const want = /^https?:\/\//.test(asked) ? asked : "https://" + first;
  const here = /:\/\//.test(target) ? target.replace(/\/$/, "") : "https://" + host;
  const ask = (url, repo) =>
    // Echo the caller's OWN command shape back at it. `runs <id> --joblogs` was
    // hardcoded here when only runs/joblogs called the guard; with cmdPr calling
    // it too, the alternative remedy line has to be runnable or it is decoration.
    runId && /^\d+$/.test(String(runId))
      ? (RUN_ID_SHAPE.test(asked)
        ? `f fj --url ${url} runs ${runId} --joblogs --repo ${repo}`
        : `f fj --url ${url} pr ${runId} --repo ${repo}`)
      : `f fj --url ${url} ... --repo ${repo}`;
  err(
    "--repo " + asked + " names instance " + JSON.stringify(first) + NL +
    "  but this command talks to " + JSON.stringify(host) + ", from " + source + "." + NL +
    " Nothing was fetched, and fj will not strip the host and ask " + repoPart +
    " of " + host + " either: run ids are per-instance, so an id that exists on" +
    " both answers with the WRONG RUN, in the right format, with exit 0." + NL +
    "  want " + first + ":  " + ask(want, repoPart) + NL +
    "  want " + host + ":  " + ask(here, repoPart),
  );
}
/**
 * The operand a `pr` command is naming, for the remedy lines of
 * assertRepoMatchesInstance: "pr 1730" when the caller wrote a number, plain
 * "pr" otherwise. Decided from the same tokens the subcommand reads.
 */
function prOperand(rest) {
  const [sub, ...tail] = rest;
  if (!sub || String(sub).startsWith("--")) return "pr";
  const n = tail.find((x) => /^\d+$/.test(x));
  return n ? `pr ${sub} ${n}` : `pr ${sub}`;
}

function runLine(r) {
  const sha = String(r.commit_sha || "").slice(0, 8);
  const ref = r.prettyref || r.head_branch || "";
  const concl = r.conclusion || r.status || "";
  const dur = r.duration ? ` ${Math.round(r.duration / 60000000000)}m` : "";
  const id = r.id != null ? r.id : "?";
  return `${id}\t${concl.padEnd(10)}\t${r.event || "".padEnd(14)}\t${sha}\t${ref}${dur}`;
}

async function cmdActionsRuns(sub, rest, flagUrl, flagToken, credsApi, opts) {
  const i = rest.indexOf("--joblogs");
  if (i !== -1) return cmdJoblogs(rest.filter((_, j) => j !== i), flagUrl, flagToken, credsApi, opts);
  if (i === -1 && sub === "joblogs") return cmdJoblogs(rest, flagUrl, flagToken, credsApi, opts);
  if (sub !== "runs" && sub !== "run") err("usage: f fj runs [newest|<run_id>] [--repo <owner>/<repo>] [--watch] [--joblogs] | f fj runs <run_id> --joblogs [--job <name>] [grep]");

  // Repo, instance, pairing -- checked before anything is requested or
  // downloaded. See resolveRepoForRequest.
  const { owner, repo } = resolveRepoForRequest(rest, flagUrl);
  const client = await actionsClient(flagUrl, flagToken, credsApi, opts);
  await sdk();

  // Actions runs and jobs are documents/collections the SDK answers with objects,
  // but the run LIST below is walked (see fetchLatest), so `limit=` must be
  // refused here too rather than forwarded as a silent cap.
  refuseLimit(`/repos/${owner}/${repo}/actions/runs`, {});

  const idArg = rest.find((t) => /^\d+$/.test(t));
  const newest = rest.includes("newest") || !idArg;

  if (!newest) {
    const rRes = await client.get({ url: `/repos/${owner}/${repo}/actions/runs/${idArg}`, throwOnError: false });
    if (rRes?.error) return finish(rRes);
    const r = rRes.data;
    const jobsRes = await client.get({ url: `/repos/${owner}/${repo}/actions/runs/${idArg}/jobs`, throwOnError: false });
    if (jobsRes?.error && jobsRes.data?.message) {
      process.stderr.write("  (jobs: " + jobsRes.data.message + ")\n");
    } else {
      for (const j of jobsRes?.data || []) {
        process.stdout.write(`  job ${j.id}\t${(j.status || "").padEnd(10)}\t${j.name}\n`);
      }
    }
    return process.stdout.write(runLine(r) + "\n");
  }

  const fetchLatest = async () => {
    // The run list is WALKED, not capped at `limit: 10` (the pre-fix line). A
    // capped run list is the same false negative as a capped PR list: `runs
    // newest` is how "did anything run?" gets asked, and page 1 of an Actions
    // list is exactly where a busy repo's recent runs stop being all of them.
    // Forgejo answers this route with {workflow_runs:[…], total_count:N}, so the
    // pages are concatenated back into the shape every caller here already read.
    const lr = await readList(client, `/repos/${owner}/${repo}/actions/runs`, {}, actionsApiBase(flagUrl));
    if (lr.error) return finish(lr.res);
    const runs = lr.notList ? (lr.data?.workflow_runs || []) : lr.data;
    if (!lr.notList) reportListTally(lr);
    return Array.isArray(runs) ? runs : [];
  };

  if (rest.includes("--watch")) {
    const seen = new Set();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const runs = await fetchLatest();
      for (const r of runs) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        process.stdout.write(runLine(r) + "\n");
      }
      await new Promise((r) => setTimeout(r, 20000));
    }
  }

  const runs = await fetchLatest();
  if (!runs.length) process.stdout.write("no action runs\n");
  for (const r of runs) {
    try { process.stdout.write(runLine(r) + "\n"); } catch { break; } // EPIPE: consumer (e.g. head) went away
  }
}

async function cmdJoblogs(rest, flagUrl, flagToken, credsApi, opts) {
  // f fj joblogs <run_id> [--job <name|substring>] [grep] [--out <dir>]
  const idArg = rest.find((t) => /^\d+$/.test(t));
  if (!idArg) err("usage: f fj joblogs <run_id> [--job <name|substring>] [grep] [--out <dir>]");
  // --job/--out come from the same paired walk that produces the positionals
  // (parseFlags), never from indexOf(t)+1: one command line must not answer
  // twice. The index walk is what took "--repo" as the output directory.
  const { repo: repoFlag, jobFilter, outDir } = flagValues(rest);
  // Positional collection must know that a flag CONSUMES its value. The old
  // shape was `rest.filter((t) => !known.has(t)).join(" ")` over a `known` set
  // of the tokens this function happens to have picked up -- which excluded the
  // flags themselves but not the value sitting in the slot after them. So
  //   f fj joblogs 123 --repo o/r --out /tmp/x
  //   f fj joblogs 123 --job build --repo o/r FAIL
  // built the grep pattern "--repo o/r" (or "--repo o/r FAIL"), searched a
  // 4868-line CI log with it, found nothing, and printed
  //   no lines matching /--repo kensand.net/nucleotide/
  // -- the exact output behind three fleet tickets claiming that `f fj --repo`
  // is broken. The download itself hit the right repo; only the grep silently
  // got the wrong string, and a pattern that matches nothing is not an error,
  // so nothing failed loudly. `--repo` is not read here at all (repoPathArg
  // does), so neither it nor its operand was ever in `known`. Dropping a flag
  // must drop its operand too.
  // A value-taking flag consumes its operand; see positionalArgs. The collector
  // must not have to know which flags exist, because the last version of it only
  // knew the ones this function happened to read, and --repo (owned by
  // repoPathArg) was therefore not in the exclusion set: its value stayed in the
  // positional pile and became the grep pattern.
  const grep = parseFlags(rest).positionals.filter((t) => t !== idArg).join(" ");
  // No pattern and no --out is nothing to do, and it used to be nothing to do
  // AFTER a full download: measured on cb20b79, `f fj joblogs 19306 --out
  // <dir> --repo <o>/<r>` fetched a 4 862-line log, then printed
  //   no lines matching /<the repo name>/
  // and exited 0. A repo name never occurs in its own CI log, so that line is
  // indistinguishable -- on stdout, on stderr and on exit code -- from "this log
  // has no failures". It is what three fleet tickets filed as "`f fj --repo` is
  // broken". Fail before the download, and name the flags involved.
  if (!grep && !outDir) {
    err(
      "nothing to do: pass a grep pattern and/or --out <dir> to keep the raw logs." +
      (repoFlag !== undefined
        ? ` (a --repo value is an argument, not a pattern: --repo ${repoFlag})`
        : ""),
    );
  }

  // Repo, instance, pairing -- checked before anything is requested or
  // downloaded. See resolveRepoForRequest.
  const { owner, repo } = resolveRepoForRequest(rest, flagUrl);
  const client = await actionsClient(flagUrl, flagToken, credsApi, opts);

  const res = await client.get({
    url: `/repos/${owner}/${repo}/actions/runs/${idArg}/logs`,
    responseType: "arraybuffer",
    throwOnError: false,
  });
  if (res?.error) {
    err(`log download failed: ${apiError(res, "need read access to repo actions")}`);
  }
  const buf = Buffer.from(res?.data ?? Buffer.alloc(0));
  // Minimal ZIP central-directory reader (stored + deflate entries via
  // node:zlib.inflateRawSync). The Actions logs endpoint returns a zip with
  // one <job>-<jobid>-attempt-N.log per job.
  const zlib = await import("node:zlib");
  const files = {};
  const end = buf.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) err("log download is not a zip archive");
  const cdOff = buf.readUInt32LE(end + 16);
  let p = cdOff;
  while (p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50) {
    const method = buf.readUInt16LE(p + 10);
    const cSize = buf.readUInt32LE(p + 20);
    const nLen = buf.readUInt16LE(p + 28);
    const xLen = buf.readUInt16LE(p + 30);
    const cLen = buf.readUInt16LE(p + 32);
    const lOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nLen);
    const nlLen = buf.readUInt16LE(lOff + 26);
    const xlLen = buf.readUInt16LE(lOff + 28);
    const dStart = lOff + 30 + nlLen + xlLen;
    const raw = buf.subarray(dStart, dStart + cSize);
    files[name] = method === 0 ? raw : zlib.inflateRawSync(raw);
    p += 46 + nLen + xLen + cLen;
  }
  const names = Object.keys(files);
  if (!names.length) err("log zip is empty");

  const jobFiles = jobFilter ? names.filter((n) => n.toLowerCase().includes(jobFilter.toLowerCase())) : names;
  if (jobFilter && !jobFiles.length) {
    process.stderr.write("matching jobs: " + names.join(" | ") + "\n");
    err(`no log matches --job '${jobFilter}'`);
  }

  if (outDir) {
    if (outDir.startsWith("--")) err(`--out needs a directory, got the flag ${outDir}`);
    fs.mkdirSync(outDir, { recursive: true });
    for (const n of jobFiles) {
      fs.writeFileSync(path.join(outDir, n), files[n]);
      process.stdout.write(`saved ${n} -> ${path.join(outDir, n)}\n`);
    }
  }

  if (grep) {
    let re;
    try { re = new RegExp(grep, "i"); } catch { re = new RegExp(grep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); }
    let hits = 0;
    for (const n of jobFiles) {
      const text = files[n].toString("utf8");
      text.split("\n").forEach((line, i) => {
        if (re.test(line)) {
          hits++;
          process.stdout.write(`${n}:${i + 1}:${line}\n`);
        }
      });
    }
    if (!hits) process.stderr.write(`no lines matching /${grep}/\n`);
  }
}

async function cmdCall(name, params, rawUrl, rawMethod, credsApi, opts = {}) {
  const base = resolveBaseUrl(null);
  if (!base) err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  const tok = await resolveToken(null, base, credsApi, opts);
  const url = apiUrl(base);
  await sdk();
  const client = await makeClient(url, needToken(tok));

  if (rawMethod) {
    // raw passthrough: client.<method>({ url: path, query/body, throwOnError:false })
    // A caller-supplied path is already resolved, so there is no template here.
    const { query, body, ctype } = requestBody(params, rawMethod, rawUrl);
    const method = rawMethod.toLowerCase();
    // GET/HEAD are the list reads. They go through the walk (item 265); every
    // other verb is one request, because a POST's response is a document it just
    // wrote and following its Link header would re-issue nothing useful.
    // HEAD is excluded from the walk because a HEAD's contract is about headers,
    // not a body to concatenate; it still gets the limit= refusal, since a capped
    // HEAD is the same false census as a capped GET.
    // HEAD is not walked: a HEAD's answer is its headers, and there is no body to
    // concatenate. It still gets the limit= refusal — a capped HEAD is the same
    // false census as a capped GET.
    if (rawMethod === "HEAD") refuseLimit(`HEAD ${rawUrl}`, query);
    if (rawMethod === "GET") {
      const lr = await readList(client, rawUrl, query, url);
      if (lr.error) return finish(lr.res);
      if (lr.notList) return finish(lr.res, false);
      reportListTally(lr);
      return out(lr.data);
    }
    const headers = ctype ? { "Content-Type": ctype } : undefined;
    const res = await client[method]({ url: rawUrl, query, body, headers, throwOnError: false });
    return finish(res, BODY_VERBS.has(rawMethod));
  }

  // A named endpoint can be a list read too (repoListPullRequests,
  // issueListIssues, …) and a `limit=` truncates it exactly the same way, so the
  // refusal is one rule for both paths. Walking a NAMED endpoint is deliberately
  // NOT done here: the SDK fn owns its own path substitution, and re-deriving
  // which params are path slots is splitParams' job — duplicating that is how two
  // rules start to disagree. So this path refuses the one parameter it cannot
  // honour and points the caller at the raw path, which CAN be walked.
  if (params && params.limit !== undefined && params.limit !== null && params.limit !== "") {
    err(
      `call ${name} was given limit=${String(params.limit)}, and limit= is NOT the page-size knob on` + NL +
        "  Forgejo/Gitea. It caps the reply to one slice and the response carries no field saying so," + NL +
        "  so a short or empty array is indistinguishable from \"there are none\" — which is how a" + NL +
        "  sweep of open PRs reported none for PRs that were on page 2. fj will not answer a" + NL +
        "  question it cannot certify:" + NL +
      "    f fj call " + name + " <same params> per_page=" + String(params.limit) + "   # really mean the first " + String(params.limit) + " rows\n" +
      "    f fj GET /repos/<owner>/<repo>/pulls?state=open                 # every page, as pages=N rows=M",
    );
  }

  const fn = _sdk[name];
  if (typeof fn !== "function") err(`unknown endpoint '${name}'. Try: f fj ls ${name}`);
  // Look up this endpoint's path template so path/query split by real name.
  const pm = await buildPathMap();
  const urlTemplate = pm.get(name)?.url || null;
  const { path, query, body } = splitParams(params, urlTemplate);
  const res = await fn({ client, path, query, body, throwOnError: false });
  return finish(res, body !== undefined && body !== null);
}

/** Report one SDK response, or exit non-zero.
 *
 * A non-2xx always exits non-zero and carries the status and the server's own
 * bytes: "API error [Do]: Required" cannot tell a rejected body shape from a
 * rejected permission, and a bare `request failed` could not even tell a 403
 * from a 422.
 *
 * `sentBody` says whether THIS call had a payload to route, and it is what makes
 * a bodiless 2xx to a write an error rather than a success. `requestBody()`
 * already refuses a body-taking verb with nothing to send, so a write that did
 * reach the instance and came back with no body at all has nothing on the server
 * side to point at -- and a caller scripting around `f fj` reads exit 0 as "the
 * write landed". The measured shape is a 200/201 whose body is empty.
 *
 * 204 is excluded because it is a route's way of SAYING "done, nothing to
 * return" (GET .../pulls/<n>/merge answers 204 for a merged PR), and `{}` is
 * excluded because the server did answer with a document.
 */
function finish(res, sentBody = false) {
  if (res && res.error) {
    err(`API error ${apiError(res, "the instance returned no body")}`.trim());
  }
  const empty =
    res?.data === undefined || res?.data === null ||
    (typeof res?.data === "string" && res.data.trim() === "");
  if (sentBody && empty && apiStatus(res) !== 204) {
    err(
      `the instance answered HTTP ${apiStatus(res) ?? "2xx"} with no body, so nothing is known to be written.` +
        "\n  A write whose response carries neither a body nor a 204 is not a completed write, and exit 0"
    );
  }
  out(res?.data !== undefined ? res.data : res);
}

// ---- entry ----
import { fileURLToPath as _f2p } from "node:url";
const _here = path.dirname(_f2p(import.meta.url));

/**
 * Guard a direct `node fj/index.js …` while this uck's SDK is uninstalled.
 *
 * register() is the entry point and core strips the uck name before calling it
 * (cli.ts: `const [name, ...rest] = argv`), so a bare `node <uck>/index.js <cmd>`
 * was never a supported invocation and has no argv contract to honour. Measured
 * before the fix it did something worse than being unsupported: it printed
 * NOTHING and exited 0. A module body has no side effects, so there was no
 * command to fail and no dispatch to reach sdk(); all a caller learned was
 * "success", which is how a fresh clone looked like a working command.
 *
 * Why this is a refusal at load and not a "was I the entry point?" test: there is
 * no reliable question to ask. `import.meta.main` is false under
 * `node --input-type=module -e "import('./index.js')"` too — which is exactly how
 * the tests and core's sibling-uck calls reach this file — and node:module exposes
 * no isMainOrNamespace on Node 22-26 (measured: undefined both as a named and as
 * a default export). A detector that guessed would refuse real register()
 * imports, the worse of the two mistakes.
 *
 * So the rule is the narrower one asserted in test/missing-deps.test.mjs: this
 * module never prints a success from its own body, and when its own dependency is
 * absent it says so and names the install command. It is not a CLI and says so
 * either way; with deps installed the import stays silent, which is what core and
 * the test suites require. web-access needs no equivalent because its dependency
 * is required to answer even `--help`, so its usage path refuses on its own.
 *
 * It runs inside run(), NOT at module load. Measured: a load-time guard broke
 * CI's own register() contract step (.github/workflows/check.yml runs
 * regcheck.mjs per uck on a clean checkout with node_modules gitignored, so
 * importing index.js there is *supposed* to succeed) — a guard that fires during
 * a dependency-free registration check fails CI for the wrong reason. Deferring
 * to run() also fixes the shape a load-time refusal creates: register() would
 * never return, so core would report "no register() export" and blame the uck's
 * code rather than its missing install.
 */
function guardedBareEntry() {
  if (fs.existsSync(path.join(__dirname, "node_modules", "@llamaduck", "forgejo-ts"))) return;
  process.stderr.write(
    "fj: this module is loaded by the f CLI; it has no command line of its own\n" +
      "  and '@llamaduck/forgejo-ts' is not installed here, so it cannot answer anything\n" +
      `  ${installHint()}\n` +
      "  run it through f instead: f fj help\n",
  );
  process.exit(1);
}

export function register(_ctx) {
  return {
    name: "fj",
    skills: [{ name: "f-fj", path: path.join(_here, "SKILL.md") }],
    desc: "Forgejo/Gitea API via @llamaduck/forgejo-ts (ls/call/<METHOD> <path>); base from git origin, token from creds",
    run: async (_argv, args, ctx) => {
      // A direct `node fj/index.js …` reaches nothing below this line; make sure
      // it cannot be read as a successful command (see guardedBareEntry).
      guardedBareEntry();
      const _ = args._ ?? [];
      // pull out global flags
      let flagUrl = null;
      let flagToken = null;
      // --repo is advertised for runs/joblogs/pr and, like --url/--token, it is
      // legal before the subcommand. It was not read here at all: the loop below
      // pushed it into `pos` as an ordinary token, so a leading --repo shifted
      // the command slot and `f fj --repo o/r runs 19306` printed the usage
      // block and exited 0 -- which reads like "you typed the command wrong",
      // not like "I lost your repo". Reading the log of a CI run is exactly the
      // case where you are NOT in a clone of the repo that ran it.
      let flagRepo = null;
      // Opt-in only. The default is a fast failure (see resolveToken); --wait
      // restores blocking so a long-running job can park until a human sets the
      // cred elsewhere. --timeout sets that window; 0 makes --wait a no-op.
      let waitSec = 0;
      const pos = [];
      const rest2 = []; // global flags typed after the subcommand
      for (let i = 0; i < _.length; i++) {
        const a = _[i];
        if (a === "--url") { flagUrl = _[++i]; continue; }
        if (a === "--token") { flagToken = _[++i]; continue; }
        if (a === "--repo") { flagRepo = _[++i]; continue; }
        if (a === "--wait") {
          // Accepts a bare --wait (block up to 300s) or --wait 600. A value is
          // only consumed if it is a number, so `f fj --wait push` does not eat
          // the subcommand as a timeout.
          const nxt = Number(_[i + 1]);
          waitSec = Number.isFinite(nxt) && nxt > 0 ? (_[++i], nxt) : 300;
          continue;
        }
        if (a === "--timeout") { waitSec = Number(_[++i]); continue; } // deprecated alias
        if (Object.prototype.hasOwnProperty.call(FLAGS, a)) {
          // The same global flags, this time sitting where a subcommand would
          // read them. They are consumed here and re-inserted below, so a
          // subcommand's own flag scan never sees them: `--url <base> pr 1730`
          // used to answer "Unknown --url" with a branch-create help block and
          // exit 0, while the identical command with --url last worked. A global
          // flag has to be legal in the position a caller would naturally type it.
          if (FLAGS[a]) {
            const v = _[i + 1];
            if (v === undefined) err(`${a} needs a value`);
            if (v.startsWith("--")) err(`${a} needs a value, got ${v}`);
            rest2.push(a, v);
            i++;
          } else rest2.push(a);
          continue;
        }
        pos.push(a);
      }
      let [cmd, ...rest] = pos;
      // Subcommand argv = its own tokens + the globals typed after it, in the
      // order the caller typed them. repoSelectionArg reads --repo from here, so
      // an explicit global still outranks a stray positional repo token.
      rest = rest.concat(rest2);
      // Hand it back to the subcommand in the slot the subcommand already reads.
      // Appended, NOT unshifted. Unshifting put the flag and its value into the
      // subcommand's OWN argument slots, and every `pr` branch reads slot 0 as its
      // verb — so the documented global position silently destroyed the command:
      //
      //   f fj pr --repo o/r open    -> f: usage: f fj pr <check|create|merge|…>  (exit 1)
      //   f fj pr --repo o/r check   -> f: usage: f fj pr <…>                     (exit 1)
      //   f fj pr --repo o/r create  -> f: usage: f fj pr <…>                     (exit 1)
      //
      // …for every pr subcommand, from the flag position `f fj help` itself
      // advertises ("--repo <owner>/<repo>  (runs/joblogs/pr)"). The command word
      // was not lost — it was displaced, and the fallback help block read like
      // "you typed it wrong". Measured while fixing defect 4 (item 284).
      //
      // Appending keeps the precedence the unshift was there for: the subcommand
      // reads --repo through repoSelectionArg -> parseFlags, which takes the FIRST
      // occurrence, and a global flag reaching here is already ranked ahead of any
      // stray positional repo token in `rest` because the positional path is only
      // consulted when no --repo value exists at all.
      if (flagRepo !== null) rest.push("--repo", flagRepo);
      const opts = { waitMs: waitSec * 1000 };
      // The single interface into the credential store. Everything below goes
      // through it; fj holds no lockfile reader, no socket client and no copy of
      // creds' locked/missing wording.
      const credsApi = (ctx && ctx.registry && ctx.registry.creds && ctx.registry.creds.credsApi) || null;
      _credsApiRef = credsApi;

      if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return usage();

      if (cmd === "ls") {
        return cmdLs(rest.join(" "));
      }

      if (cmd === "urls") {
        const base = resolveBaseUrl(flagUrl);
        // Diagnostic: an absent token IS this command's answer, so it must not
        // error the way an API call would. It still goes through the same token
        // resolution as every other command — including the creds-uck fallback
        // that revives a configured permanent unlock — because the whole point
        // of `urls` is to report the state truthfully. It used to pass credsApi
        // = null "because it never waits", which made it print `(none: locked)`
        // for a permanently unlocked box while `f fj whoami` worked fine two
        // commands later. Waiting is governed by opts.waitMs, not by withholding
        // the api; --wait is explicitly ignored here.
        const tok = await resolveToken(flagToken, base, credsApi, { waitMs: 0 });
        out({
          base: base ?? "(none)",
          api: apiUrl(base),
          // Same helper that produced the token describes it, so this line cannot
          // disagree with `f creds status` about the store's state.
          token: tok.token
            ? `${credsHintFor(tok, tok.host)} (len ${String(tok.token).length})`
            : `(none: ${tok.reason ?? "unknown"} \u2014 ${credsHintFor(tok, tok.host).split("\n")[0]})`,
        });
        return;
      }

      if (cmd === "version") {
        const base = resolveBaseUrl(flagUrl);
        if (!base) err("no base url (not in a git clone, no --url/FORGEJO_URL, no fj.defaultHost)");
        const client = await makeClient(apiUrl(base), (await resolveToken(flagToken, base, credsApi, opts)).token);
        await sdk();
        const fn = _sdk.getVersion;
        const res = await fn({ client, throwOnError: false });
        return finish(res);
      }

      if (cmd === "whoami") {
        const base = resolveBaseUrl(flagUrl);
        if (!base) err("no base url (not in a git clone; pass --url)");
        const tok = await resolveToken(flagToken, base, credsApi, opts);
        if (!tok.token) return needToken(tok);
        const client = await makeClient(apiUrl(base), tok.token);
        await sdk();
        const res = await _sdk.userGetCurrent({ client, throwOnError: false });
        return finish(res);
      }

      if (cmd === "runs" || cmd === "joblogs") {
        return cmdActionsRuns(cmd, rest, flagUrl, flagToken, credsApi, opts);
      }

      if (cmd === "pr") {
        const [sub, ...prRest] = rest;
        return cmdPr(sub, prRest, flagUrl, flagToken, credsApi, opts);
      }

      if (cmd === "call") {
        const name = rest[0];
        if (!name) err("call requires an endpoint name. Try: f fj ls <query>");
        // json param: a {...} token, -f file, or repeated key=value pairs.
        let params = {};
        const fi = rest.indexOf("-f");
        if (fi !== -1) {
          const file = rest[fi + 1];
          if (!file) err("-f requires a file path");
          let raw;
          try {
            raw = fs.readFileSync(file, "utf8");
          } catch (e) {
            err("cannot read " + file + ": " + e.message);
          }
          try {
            params = JSON.parse(raw);
          } catch (e) {
            err("" + file + " is not valid JSON: " + e.message);
          }
          params = ensureJsonObject(params, file);
          rest.splice(fi, 2);
        } else {
          const maybeJson = rest[1];
          if (maybeJson && maybeJson.trim().startsWith("{")) {
            params = ensureJsonObject(parseJsonArg(maybeJson), "json arg");
          } else {
            // key=value pairs. The usage string has always advertised
            // `call <name> [json = {key:val,...}]`, and `f fj ls` prints
            // templates like /repos/{owner}/{repo}, so a caller naturally types
            // `call repoGet ownerName=x repoName=y`. That form was never
            // implemented: params stayed {} and the call went out with its
            // {owner}/{repo} braces unsubstituted, which surfaced as the opaque
            // `GetUserByName` rather than "you passed no parameters".
            //
            // Values are JSON-parsed so numbers/bools/nested bodies work
            // (`index=3`, `merged=true`, `body={...}`); a value that is not
            // valid JSON is kept as the literal string, which is what `head=main`
            // needs (JSON.parse would otherwise reject it, not coerce it).
            for (const tok of rest.slice(1)) {
              const eq = tok.indexOf("=");
              if (eq <= 0) continue; // not key=value; ignore, like before
              const k = tok.slice(0, eq);
              const raw = tok.slice(eq + 1);
              let v = raw;
              if (raw !== "" && /^[[{\d-]|^(true|false|null)$/.test(raw)) {
                try { v = JSON.parse(raw); } catch { /* keep as string */ }
              }
              params[k] = v;
            }
          }
        }
        const res = await cmdCall(name, params, null, null, credsApi, opts);
        return res;
      }

      // raw passthrough: <METHOD> <path> [json]
      const method = cmd.toUpperCase();
      if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) {
        const rawUrl = rest[0];
        if (!rawUrl) err(`${method} requires a path, e.g. ${method} /repos/kensand.net/fcli-ucks`);
        let params = {};
        // -f <file>: the one argument form that survives every shell, and the
        // raw path was the only branch that never read it (`call` has read -f
        // since forever). Measured on main before this commit:
        //   f fj POST /repos/o/r/issues/38/comments -f comment.json
        //     -> exit 1, ZERO requests: "POST <path> has no request body: the
        //        {...} argument is what carries the payload, and this one is
        //        absent." The file's bytes never reached a parser, so a caller
        //        who used the most shell-proof form got a refusal that named an
        //        argument they had not tried to pass.
        // The file is parsed strictly and IS the body, verbatim, under the
        // ARG_OBJECT marker -- so it goes out as application/json whatever its
        // top-level shape. An array document stays an array on the wire (a flat
        // object is what gets the marker; spreading an array into an object would
        // turn [ {...} ] into {"0":{...}}, which is a re-encoding of the caller's
        // bytes and exactly what -f was added to prevent). A scalar document is
        // refused: fj cannot state application/json over a lone number and call it
        // a payload. Strict-or-refuse, because a wrapper that guesses at a payload
        // is a wrapper that drops one.
        const fiRaw = rest.indexOf("-f");
        if (fiRaw !== -1) {
          const file = rest[fiRaw + 1];
          if (!file) err("-f requires a file path");
          let rawTxt;
          try { rawTxt = fs.readFileSync(file, "utf8"); }
          catch (e) { err("cannot read " + file + ": " + e.message); }
          let parsed;
          try { parsed = JSON.parse(rawTxt); }
          catch (e) { err("" + file + " is not valid JSON: " + e.message); }
          // The marker keys live on a wrapper, never inside the caller's object:
          // a document with a key of its own named "__fjArgObject" must not read
          // as a -f document to requestBody().
          //
          // The document's TEXT is what is forwarded, so no fj code path can put a
          // re-serialised version of a file on the wire: keys are dropped by a
          // JSON.stringify round-trip and a duplicate key takes the last value, so
          // parsing must never be the transport. Non-object documents stay strict
          // (a scalar cannot be described as application/json), and an array is
          // validated as JSON before its bytes are forwarded.
          const document = parsed;
          rejectMarkerKeys(document, file, method, rawUrl);
          if (Array.isArray(document) || isPlainObject(document)) {
            // object or array: the file's own text is the body
            params = { [ARG_RAW_JSON]: rawTxt, [ARG_OBJECT]: true };
          } else {
            err(
              file + " is not a JSON object or array: " + describeValue(parsed) + ".\n" +
                "  -f means \"this document is the request body\", and a scalar document cannot be\n" +
                "  sent as application/json without re-encoding it into a shape the file does not have.\n" +
                "  Wrap it in the field the route reads: '{\"<field>\": " + JSON.stringify(parsed) + "}'",
            );
          }
          rest.splice(fiRaw, 2);
        }
        // A document that is not a JSON object is refused on a write verb rather
        // than sent bodiless (item 120 residual #1). No-op for GET/HEAD/DELETE,
        // whose keys stay query params, and for a document that IS an object.
        const rejectNonObject = (value) => {
          if (params[ARG_OBJECT] === true) return; // a -f document is already validated
          if (!BODY_VERBS.has(method)) return;
          if (isPlainObject(value)) return;
          rejectNonObjectBody(method, rawUrl, value);
        };
        // A second payload source alongside -f is refused, never resolved by
        // precedence (item 120 residual #2, see the -f block above).
        const inlineToken = rest[1];
        if (params[ARG_OBJECT] === true && inlineToken !== undefined) {
          err(
            `-f <file> AND the inline argument ${JSON.stringify(inlineToken)} both name a payload, so fj sends\n` +
              "  neither. A precedence here is silent by construction: -f exists precisely because a file's\n" +
              "  bytes must reach the wire untouched, so whichever one the code picked, the other would have\n" +
              "  been dropped from a write and the response would have looked the same either way.\n" +
              `  f fj ${method} ${rawUrl} -f /path/to/payload.json      # the file wins by being the only source\n` +
              `  f fj ${method} ${rawUrl} '{"title":"new title"}'        # inline wins by being the only source\n` +
              "  (to send a file's contents as one field, put that field in the document itself)",
          );
        }
        const argTokens = rest.slice(1).filter((t) => !String(t).startsWith("-"));
        // The FIRST argument token decides which argument form this is, and the rule is
        // about the token's SHAPE, not about whether it parses:
        //   key=value ....... the #33 form (every shell mangles a JSON arg, so this is the
        //                     one that survives them); every token is parsed as a pair
        //   anything else ... one JSON document, and exactly one verdict for it
        // Deciding on shape is what closes residual #1: the old code decided on
        // `startsWith("{")`, so a double-encoded payload ('"{"a":1}"') read as a document,
        // JSON.parse handed back a STRING, and the string was dropped -- the write went out
        // with no body and the instance answered 201 over the unchanged object.
        const firstArg = argTokens[0];
        // A token that opens like a JSON document is the JSON form whatever follows its
        // first `=`; only a token that could be a field name is a pair. `isPair` alone
        // read `{"content":"aGVsbG8="}` as one pair named `{"content":"aGVsbG8`.
        const isPair = (t) => documentShapeStart(t) === null && String(t).indexOf("=") > 0;
        const maybeJson = firstArg;
        let inlineParsed;
        if (maybeJson !== undefined && !isPair(maybeJson) && String(maybeJson).trim() !== "") {
          try { inlineParsed = JSON.parse(maybeJson); } catch { inlineParsed = undefined; }
        }
        if (firstArg !== undefined && !isPair(firstArg)) {
          if (inlineParsed === undefined) {
            // Not a pair and not JSON: it used to be dropped and the call sent anyway.
            if (documentShapeStart(maybeJson) !== null) {
              // A truncated or mangled document. The `=` that chose the pair form sits
              // INSIDE it, so by here the argument has already been cut in half: the piece
              // a caller would recognise as their payload is gone, which is why this message
              // names the shape and the repair instead of quoting the fragment back.
              err(
                `${method} ${rawUrl} was given an argument that opens like a JSON document (${JSON.stringify(
                  documentShapeStart(maybeJson),
                )}) and does not parse as one: ${describeValue(maybeJson)}.\n` +
                  "  A JSON argument that stops short is not a payload fj can send: the field the route writes\n" +
                  "  is the part that went missing, and a contents PUT with no content STORES AN EMPTY FILE\n" +
                  "  and answers 200 with a commit. fj refuses and sends nothing.\n" +
                  `  f fj ${method} ${rawUrl} -f payload.json                     # the shell-proof form\n` +
                  `  f fj ${method} ${rawUrl} '{"title":"new title"}'             # the whole document, quoted`,
              );
            }
            rejectNonObject(maybeJson);
          } else if (!isPlainObject(inlineParsed)) {
            rejectNonObject(inlineParsed);
          } else {
            rejectMarkerKeys(inlineParsed, "the json argument", method, rawUrl);
            params = inlineParsed;
          }
        } else if (firstArg !== undefined) {
          // The #33 key=value form. Same shape the named-endpoint path parses, so a raw
          // call does not silently drop its arguments when they are not one JSON arg.
          // Under the item-120 contract the pairs become a JSON OBJECT, so what changes is
          // only the encoding: `title=x other=2` ships as {"title":"x","other":2}.
          for (const tok of argTokens) {
            const eq = tok.indexOf("=");
            if (eq <= 0) {
              // A token that is not a pair, in the pair form, after a first token that IS
              // a pair. It used to be dropped while its siblings went out -- a body with
              // half its fields missing and a 2xx over the top, which is residual #1 with
              // the volume turned down.
              err(
                `${method} ${rawUrl} was given ${JSON.stringify(tok)}, which is not key=value, alongside\n` +
                  "  key=value arguments. fj refuses rather than dropping it: a body that silently lost\n" +
                  "  a field still gets a 2xx, so nothing downstream could have told.\n" +
                  `  f fj ${method} ${rawUrl} title='new title' milestone=3\n` +
                  `  f fj ${method} ${rawUrl} '{"title":"new title","milestone":3}'`,
              );
            }
            const documentShape = documentShapeStart(tok);
            if (documentShape !== null) {
              // A token that OPENS like a JSON document but does not parse as one, in the
              // pair form. Its `=` is inside the document, so it is the split point: the
              // key came out as `{"content":"aGVsbG8` and the value as the rest of the
              // document, and the contents route -- which does not require `content` --
              // answered 200 and stored an empty file. The pair form is for names typed as
              // `milestone=3`, never for `{`, `[` or a quote: a bare scalar is refused on a
              // write by rejectNonObject below, and refusing a document-shaped token here
              // costs a call that was already going to be refused, while guessing costs a
              // file. The token is truncated at the `=` here, so the argument that broke is
              // unrecognisable by the time anything could echo it; -f is what survives a shell.
              err(
                `${method} ${rawUrl} was given ${JSON.stringify(tok)}, which opens like a JSON document and\n` +
                  `  does not parse as one, so fj cannot tell what payload to send. Its "=" is not a pair\n` +
                  "  separator: reading it as one leaves a field name that is half a document and drops the\n" +
                  "  field the route writes, and a contents PUT with no content STORES AN EMPTY FILE and\n" +
                  "  answers 200 with a commit. fj refuses and sends nothing.\n" +
                  `  f fj ${method} ${rawUrl} -f payload.json                       # the shell-proof form\n` +
                  `  f fj ${method} ${rawUrl} '${JSON.stringify({ content: "<base64>", message: "m" })}'   # the whole document, quoted`,
              );
            }
            const raw = tok.slice(eq + 1);
            let v = raw;
            if (raw !== "" && /^[[{\d-]|^(true|false|null)$/.test(raw)) {
              try { v = JSON.parse(raw); } catch { /* keep as string */ }
            }
            params[tok.slice(0, eq)] = v;
          }
        }
        return cmdCall(null, params, rawUrl.startsWith("/") ? rawUrl : "/" + rawUrl, method, credsApi, opts);
      }

      usage();
    },
  };
}

export default { register };
