// f gh — GitHub REST API via @octokit/rest: repos, issues, PRs, releases,
// search, raw passthrough.
//
// Dep: @octokit/rest (installed in this uck's own node_modules; lazy-imported).
//
// Config:
//   Token (first that resolves): --token flag, GITHUB_TOKEN env, then the creds
//   uck / creds daemon using the cred `gh-token` (or `<host>-token` / `github-
//   token`). A combined `gh` cred `url|token` is also accepted.
//   Base: --url > GITHUB_URL env > gh.baseUrl in f.config.json > url part of a
//   combined cred. Defaults to https://api.github.com.
//   Repo: --repo <owner>/<repo>, else the git origin of the current directory.
//
// Commands:
//   f gh whoami                 current user (needs auth)
//   f gh ls [query]             list/search endpoint names (subset)
//   f gh repo [ls]              list repos (default: current repo)
//   f gh issue [ls|new|<n>]    list / create / show issues
//   f gh pr [ls|create|<n>]    list / create / show PRs
//   f gh release [ls|new]      list / create releases
//   f gh search <query>        code/repo search
//   f gh <METHOD> <path> [json] raw call, e.g. GET /repos/octocat/hello-world
//   f gh info                   rate limit + auth check

import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const F = path.join(process.env.HOME ?? "", ".f");
const CRED_SOCKET = path.join(F, ".creds.sock");
const DEFAULT_BASE = "https://api.github.com";

// ---- output ----
function out(o) {
  if (o == null) return;
  if (typeof o === "string") { process.stdout.write(o.endsWith("\n") ? o : o + "\n"); return; }
  process.stdout.write(JSON.stringify(o, null, 2) + "\n");
}
function outLines(lines) { if (lines.length) process.stdout.write(lines.join("\n") + "\n"); }
function err(msg) { process.stderr.write("f gh: " + msg + "\n"); process.exit(1); }

// ---- octokit (lazy) ----
let _Octokit = null;
async function octokitCtor() {
  if (_Octokit) return _Octokit;
  // Bare specifier resolves from this uck's own node_modules (f runs it in place).
  //
  // THE ORDERING IS THE CONTRACT, NOT A DETAIL. This is the ONLY place the uck
  // learns whether @octokit/rest is loadable, and run() calls it BEFORE needToken()
  // (see the dispatch block at the bottom of this file). Measured on a clean clone
  // with the old order (token first) and no `f` core on PATH, which is what the CI
  // runner is:
  //
  //   f gh whoami -> exit 1  "f gh: creds are locked / unlock it: f creds unlock"
  //
  // That is a real refusal of a real gap, but it is a DIFFERENT gap, and it
  // silenced the dependency message on every machine without an unlocked creds
  // daemon — which includes CI, because CI's own vaultwarden suite measures
  // `spawnSync f ENOENT` on that runner. A dependency guard that only speaks when
  // the operator happens to have credentials is not a guard. So: client gap first,
  // then credential gap. Same order fj already uses (`await sdk()` before
  // `needToken(tok)` in fj/index.js actionsClient/cmdCall).
  //
  // The lazy import is deliberate — `f gh --help` must not require a network install —
  // but it moved the failure from load time to here, and here it was invisible. Measured
  // before this block existed, with gh/node_modules absent:
  //
  //   f gh whoami  ->  THREW Error: Cannot find package '@octokit/rest' imported from
  //                    /abs/path/gh/index.js
  //
  // That is a module PATH, not an instruction. It names the package by accident and
  // tells the operator nothing they can type, and `npm install --prefix <uck>` cannot
  // un-rename a file if the message is the `Cannot find module '<path>'` flavour — so the
  // two forms must be told apart, exactly as fj does. "Missing deps should be loud": loud
  // means the command, not the pathname. See fj/index.js's reportSdkMissing and
  // fj/test/missing-deps.test.mjs for the precedent this mirrors.
  try {
    const mod = await import("@octokit/rest");
    _Octokit = mod.Octokit;
    return _Octokit;
  } catch (e) {
    reportOctokitMissing(e);
  }
}

/** Print the install gap and exit non-zero. Never returns. */
function reportOctokitMissing(e) {
  const code = e && e.code;
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw e;
  const msg = String((e && e.message) || "");
  // Only "Cannot find PACKAGE" is honestly an install gap. "Cannot find MODULE '<path>'"
  // means the package resolved and a file inside it did not — a pin drift or a partial
  // install — and telling that reader to run npm install would be a guess.
  const missingPackage = msg.match(/Cannot find package\s+'([^']+)'/)?.[1];
  const askedFor =
    missingPackage ??
    msg.match(/subpath\s+'([^']+)'/)?.[1] ??
    msg.match(/Cannot find module\s+'([^']+)'/)?.[1];

  // Prefer the caller-relative path, but never one that climbs out of the tree (cwd /tmp
  // would print `npm install --prefix ../../home/…/gh`); the absolute dir reads cleanly
  // and is equally runnable.
  const rel = path.relative(process.cwd(), __dirname);
  const shown = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : __dirname;

  if (missingPackage) {
    process.stderr.write("f gh: cannot run this command without the GitHub client\n");
    process.stderr.write(`  '${missingPackage}' is not installed for this uck\n`);
    process.stderr.write(`  fix: npm install --prefix ${shown}\n`);
    process.stderr.write(`       (or: cd ${shown} && npm install)\n`);
    process.stderr.write(
      "  (deps are per-uck and untracked; a git clone never carries them.\n" +
        "   f installs them itself on 'f gh' / 'f up' — this message means you are\n" +
        "   running the uck from a clone that never went through that.)\n",
    );
    process.exit(1);
  }

  // Installed, but incomplete: not an install gap and not fixable by npm install alone.
  process.stderr.write(
    `f gh: this uck's install is incomplete: '${askedFor ?? "a file inside @octokit/rest"}'\n` +
      `      is not in the copy at ${path.join(__dirname, "node_modules", "@octokit", "rest")}\n` +
      "  check the version pinned in package.json against what is on disk\n" +
      "  (this is NOT a missing dependency: `npm install --prefix` cannot restore a renamed file)\n",
  );
  process.exit(1);
}
async function client(token, baseUrl) {
  // Load the client BEFORE demanding a token (see octokitCtor's note): a missing
  // dependency must stay visible on a box with no credentials, and `token` may be
  // null — octokit constructs fine unauthenticated, so the two gaps never mask
  // each other and each gets its own accurate message. This is the single choke
  // point for all eight API commands, which is why the token requirement lives
  // here and not in the dispatch block.
  const Octokit = await octokitCtor();
  needToken({ token });
  return new Octokit({ auth: token ?? undefined, baseUrl });
}

// ---- config / creds (same pattern as ha/fj) ----
function configBase() {
  const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const d = read(path.join(dir, "f.config.json"));
    if (d && d.gh && typeof d.gh.baseUrl === "string") return d.gh.baseUrl;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const g = read(path.join(F, "f.config.json"));
  if (g && g.gh && typeof g.gh.baseUrl === "string") return g.gh.baseUrl;
  return null;
}
function resolveBase(flagUrl) {
  const raw = flagUrl || process.env.GITHUB_URL || configBase();
  return (raw || DEFAULT_BASE).replace(/\/+$/, "");
}
function splitCred(v) {
  const bar = v.indexOf("|");
  if (bar <= 0) return { url: null, token: v };
  let url = v.slice(0, bar).trim(); const token = v.slice(bar + 1).trim();
  if (url && !/^https?:\/\//.test(url)) url = "http://" + url;
  return { url: url || null, token };
}
/**
 * Talk to the creds daemon over its unix socket, with a hard bound.
 *
 * This promise used to have NO timeout and NO destroy(). A socket that is neither
 * closed nor unref'd is a handle that keeps the node event loop alive, so a caller
 * that reached this path while the daemon was wedged (accepting connections but
 * never answering) got a promise that settled neither way and a process that could
 * never exit. That is how a `node --test` run of this uck sat for 80 minutes and had
 * to be killed: the test itself had finished, the socket was still open.
 *
 * The fix mirrors core creds (`ucks/creds/index.js` caps its daemon wait with
 * `setTimeout(...).unref()`): settle exactly once, on a timeout or a terminal
 * socket event, and `destroy()` the socket on every one of those paths.
 */
const DAEMON_TIMEOUT_MS = Number(process.env.F_CREDS_TIMEOUT_MS || 5000);
function daemonCall(req, socketPath, timeoutMs = DAEMON_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buf = "", settled = false;
    let c;
    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { c.destroy(); } catch { /* already gone */ }
      fn(arg);
    };
    const timer = setTimeout(() => settle(
      reject, new Error(`creds daemon did not answer in ${timeoutMs}ms (${socketPath})`),
    ), timeoutMs);
    timer.unref(); // the timer must never be what keeps the loop alive
    c = net.connect(socketPath, () => { c.write(JSON.stringify(req)); });
    c.on("data", (d) => (buf += d));
    c.on("end", () => { try { settle(resolve, JSON.parse(buf)); } catch { settle(reject, new Error("bad daemon: " + buf)); } });
    c.on("error", (e) => settle(reject, e));
    // No "close" listener: `end` or `error` always settles first, and a second
    // settle would be ignored anyway.
  });
}
/**
 * The raw lockfile read. FALLBACK ONLY, and it is not an oracle about open/closed.
 *
 * `f creds unlock --permanent` (the key-file path) leaves `.creds-daemon` with
 * `permanent:true` and NO usable `ttl`, so the `start + ttl*1000` arithmetic below
 * evaluates to NaN, the comparison is false, and this returns null for a store that
 * is genuinely open. That is CONTRACT C0: a uck must ASK creds
 * whether the store is open, never infer it here. `f ssh` carried exactly this bug
 * and fixed it by asking (see ssh/index.js `storeOpen`).
 */
function credsUnlocked() {
  let lf; try { lf = JSON.parse(fs.readFileSync(path.join(F, ".creds-daemon"), "utf8")); } catch { return null; }
  if (!lf || !lf.pid) return null;
  try { process.kill(lf.pid, 0); } catch { return null; }
  // A permanent unlock has no ttl. "No ttl because permanent" is OPEN, not expired;
  // conflating the two is what made a healthy store read as locked.
  if (lf.permanent === true || lf.ttl == null || !Number.isFinite(lf.ttl)) {
    return { remainingMs: Infinity, socket: lf.socket, permanent: true };
  }
  const rem = lf.start + lf.ttl * 1000 - Date.now();
  return rem > 0 ? { remainingMs: rem, socket: lf.socket } : null;
}
async function resolveCreds(flagToken, flagUrl, credsApi, opts = {}) {
  // C0: creds is asked FIRST (inside `read`, below). The lockfile is read only when
  // there is no credsApi to ask, so it is never the thing that decides locked vs
  // open — reading it first is how `f gh` could report "creds are locked" right
  // next to `f creds status` saying "unlocked (permanent)".
  const peeked = !credsApi || typeof credsApi.resolveCred !== "function";
  const state = peeked ? credsUnlocked() : null;
  // Structural first (CredsError.kind from credsApi.version >= 1), message
  // fallback for older creds builds. Contract: never match message wording.
  const classify = (e) => {
    const k = e && e.kind;
    if (k === "locked") return "locked";
    if (k === "missing") return "missing";
    if (k === "provider" || k === "other") return "error";
    const m = (e && e.message) || String(e);
    if (/locked/i.test(m)) return "locked";
    if (/no such cred/i.test(m)) return "missing";
    return "error";
  };
  const read = async (name) => {
    // Prefer creds' own resolver: it is the sanctioned interface (CONTRACT §6.1)
    // and it knows the provider layer, which the raw socket read below does not.
    if (credsApi && typeof credsApi.resolveCred === "function") {
      try {
        const r = await credsApi.resolveCred({ names: [name] });
        if (r && r.token) return r.token;
        if (r && r.reason === "locked") return { locked: true };
        // missing / no-store: fall through to the raw read. One miss is weak
        // evidence and the local store may still hold the name.
      } catch (e) { if (classify(e) === "locked") return { locked: true }; /* unreachable != unset */ }
    } else if (credsApi && typeof credsApi.get === "function") {
      try { return await credsApi.get(name); } catch (e) { if (classify(e) === "locked") return { locked: true }; return null; }
    }
    // The daemon answers ONLY the exact key asked for, and a provider-backed
    // (vault) cred is stored under `mirror:<name>` — so a bare read of a
    // mirror-only name is a MISS even though `f creds get <name>` prints it.
    // Measured 2026-11-23: `gh-token` bare=true/mirror=false, while `gh-fcli`
    // and `npm-token` are bare=false/mirror=true. Reading one shape only
    // silently hides whichever half you did not ask for.
    for (const key of [name, "mirror:" + name]) {
      try {
        const r = await daemonCall({ op: "get", name: key }, state.socket || CRED_SOCKET);
        if (r && r.ok && r.value != null && r.value !== "") return r.value;
      } catch { /* store unreachable: not the same as "not configured" */ }
    }
    return null;
  };
  if (flagToken) return { token: flagToken, src: "--token", base: resolveBase(flagUrl) };
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN, src: "GITHUB_TOKEN", base: resolveBase(flagUrl) };
  const names = ["gh-token", "github-token", "gh"];
  for (const name of names) {
    const v = await read(name);
    if (v && v.locked) return { token: null, src: null, reason: "locked" };
    if (v != null && v !== "") {
      const p = splitCred(v);
      if (p.token) return { token: p.token, src: `creds:${name}`, base: resolveBase(flagUrl) || p.url };
    }
  }
  // Only a store creds itself refused to answer for counts as locked. When creds
  // answered (the credsApi path) and simply had no such name, the answer is
  // `unset`, whatever the lockfile arithmetic said.
  if (peeked && !state) return { token: null, src: null, reason: "locked" };
  return { token: null, src: null, reason: "unset" };
}
function needToken(c) {
  if (c.token) return c;
  if (c.reason === "locked")
    err("creds are locked\n  unlock it: f creds unlock\n  or: f gh --token <tok> ... / GITHUB_TOKEN=...");
  err("no token (f creds set gh-token <token>, or --token <tok>, or GITHUB_TOKEN)\n  names tried: gh-token, github-token, gh");
}

// ---- repo from git origin ----
function repoFromCwd() {
  try {
    const o = execSync("git remote get-url origin", { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    const m = o.match(/[:/]([^/:\s]+)\/([^/:\s]+?)(?:\.git)?$/);
    if (m) return `${m[1]}/${m[2]}`;
  } catch {}
  return null;
}

// ---- arg helpers ----
// The flags this uck owns. They are listed because a create verb walks argv
// looking for key=value params, and without knowing which tokens are flags a
// flag of mine is indistinguishable from a malformed param. That conflation was
// a real defect (item 284): `f gh issue new --repo o/r title=x` answered
//
//     f gh: expected key=value, got: --repo
//
// which blames the caller's syntax for the uck's own flag and sends the reader
// hunting through their key=value pairs for a token that was never one.
const UCK_FLAGS = new Set(["--repo", "--url", "--token", "--state", "--type", "--head", "--base", "--title", "--body", "--body-file"]);

/**
 * The value of `flag` wherever it sits in argv — position never changes meaning.
 *
 * A missing or dangling operand is REFUSED, not inferred. `f gh pr create --base`
 * at the end of a line used to yield `undefined`, which either became a POST with
 * base omitted or (pre-item-284) fell through to the list branch and printed an
 * empty PR list at exit 0. A caller who typed half a command line must be told,
 * because "no result" is not the same fact as "you did not finish the sentence".
 */
function flagValue(rest, flag, { required = false } = {}) {
  const i = rest.indexOf(flag);
  if (i === -1) {
    if (required) err(`${flag} is required`);
    return null;
  }
  const v = rest[i + 1];
  if (v === undefined) err(`${flag} needs a value, got nothing`);
  if (UCK_FLAGS.has(v)) err(`${flag} needs a value, got the flag ${v}`);
  return v;
}

/** Tokens with my flags (and their operands) removed — the operands of the
 *  remaining flags have already been read by flagValue, and must never be
 *  mistaken for a positional or a param. */
function withoutFlags(rest, flags) {
  const drop = new Set(flags);
  const keep = [];
  for (let i = 0; i < rest.length; i++) {
    if (drop.has(rest[i])) { i++; continue; } // the operand belongs to the flag
    keep.push(rest[i]);
  }
  return keep;
}

function parseParams(tokens) {
  if (tokens.length === 1 && tokens[0].trim().startsWith("{")) {
    try { return JSON.parse(tokens[0]); } catch { err("not valid JSON: " + tokens[0].slice(0, 80)); }
  }
  const p = {};
  for (const t of tokens) {
    const eq = t.indexOf("=");
    if (eq <= 0) {
      // NO flag branch here, deliberately. Every flag in UCK_FLAGS is removed
      // with its operand by withoutFlags() before any command calls this, so a
      // `startsWith("-")` test was unreachable code that only LOOKED like the
      // guard. The protection is the filter; the mutant that matters is
      // withoutFlags keeping a flag's operand, and S3 pins that one.
      //
      // Unknown flags are still dropped upstream, but they are NOT silent: a token
      // that begins with a dash and is not a known flag is a typo, and dropping it
      // means doing something else than asked. So name it here, once, for every
      // command that reaches this point with a stray dash token left.
      if (t.startsWith("-")) {
        err(
          `unknown flag ${t}\n` +
          `  f gh knows: ${[...UCK_FLAGS].join(" ")}\n` +
          `  (a flag is never a key=value parameter, and f gh will not guess which of them you meant)`,
        );
      }
      err("expected key=value, got: " + t);
    }
    const k = t.slice(0, eq); let v = t.slice(eq + 1);
    if (v !== "" && /^[[{\d-]|^(true|false|null)$/.test(v)) { try { v = JSON.parse(v); } catch {} }
    p[k] = v;
  }
  return p;
}
function repoArg(rest) {
  const i = rest.indexOf("--repo");
  if (i !== -1) {
    const v = rest[i + 1];
    // repoArg used to hand back `undefined` for a dangling `--repo`, and callers
    // then branched as if no repo had been asked for — the difference between
    // "use git origin" and "you typed --repo with nothing after it".
    if (v === undefined || v.startsWith("-")) err(`--repo needs <owner>/<repo>, got ${v === undefined ? "nothing" : v}`);
    if (!v.includes("/")) err(`--repo needs <owner>/<repo>, got "${v}"`);
    // A host component is REFUSED here rather than stripped. gh talks to exactly
    // one API base (--url > GITHUB_URL > config > api.github.com) and has no way
    // to route by host, and repoArg's callers take the first two path components:
    // `--repo gitlab.example/o/r` used to send GET /repos/gitlab.example/o/… at
    // exit 0 — the host landing in the OWNER slot and the repo name vanishing.
    // That is the cross-host ambiguity the fj uck refuses outright (its
    // assertRepoMatchesInstance); gh has the same fault and no excuse to answer it
    // with a silently different repo. Name the base instead, which is the only
    // thing in gh that selects a host.
    const [owner, name, ...extra] = v.split("/");
    if (extra.length) {
      err(
        `--repo needs <owner>/<repo>, got "${v}" (${extra.length} component${extra.length > 1 ? "s" : ""} too many)\n` +
          `  f gh talks to ONE API base and cannot route by host, so "${owner}" would be the owner and the rest would be dropped.\n` +
          `  want a different GitHub host: --url https://<host>/api/v3 --repo ${extra.length === 1 ? `${owner}/${name}` : "<owner>/<repo>"}\n` +
          `  (GitHub Enterprise bases end in /api/v3; plain github.com is the default)`,
      );
    }
    return v;
  }
  return repoFromCwd();
}

// ---- endpoint name catalogue (for `ls`) ----
// A pragmatic subset of the most-used @octokit/rest endpoint names. The raw
// passthrough covers everything else; this is for discovery.
const ENDPOINTS = {
  "repos.get": "GET /repos/{owner}/{repo}",
  "repos.list": "GET /user/repos",
  "repos.listForOrg": "GET /orgs/{org}/repos",
  "repos.create": "POST /user/repos",
  "issues.listForRepo": "GET /repos/{owner}/{repo}/issues",
  "issues.get": "GET /repos/{owner}/{repo}/issues/{issue_number}",
  "issues.create": "POST /repos/{owner}/{repo}/issues",
  "issues.update": "PATCH /repos/{owner}/{repo}/issues/{issue_number}",
  "issues.addComments": "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
  "issues.createComment": "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
  "pulls.list": "GET /repos/{owner}/{repo}/pulls",
  "pulls.get": "GET /repos/{owner}/{repo}/pulls/{pull_number}",
  "pulls.create": "POST /repos/{owner}/{repo}/pulls",
  "pulls.merge": "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge",
  "pulls.getFiles": "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
  "releases.list": "GET /repos/{owner}/{repo}/releases",
  "releases.getLatest": "GET /repos/{owner}/{repo}/releases/latest",
  "releases.create": "POST /repos/{owner}/{repo}/releases",
  "actions.listRuns": "GET /repos/{owner}/{repo}/actions/runs",
  "actions.getRun": "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
  "actions.listJobs": "GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
  "actions.downloadJobLogs": "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
  "search.issuesAndPullRequests": "GET /search/issues",
  "search.repos": "GET /search/repositories",
  "users.getAuthenticated": "GET /user",
  "orgs.get": "GET /orgs/{org}",
  "git.refs": "GET /repos/{owner}/{repo}/git/refs",
  "repos.getContent": "GET /repos/{owner}/{repo}/contents/{path}",
  "repos.createDispatchEvent": "POST /repos/{owner}/{repo}/dispatches",
};

// ---- commands ----
function cmdLs(query) {
  const q = (query || "").toLowerCase();
  const names = Object.keys(ENDPOINTS).filter((n) => !q || n.toLowerCase().includes(q));
  outLines(names.map((n) => `${n}  ${ENDPOINTS[n]}`));
}

async function cmdWhoami(c) {
  const ok = await client(c.token, c.base);
  const { data } = await ok.users.getAuthenticated();
  out({ login: data.login, id: data.id, name: data.name, public_repos: data.public_repos, followers: data.followers, following: data.following });
}

async function cmdRepo(rest, c) {
  const repo = repoArg(rest);
  // Position-independent, flag-aware verb lookup. `find(t => !t.startsWith("-"))`
  // was the old rule and it read a flag's VALUE as the verb: `f gh repo ls
  // --repo o/r` was fine only because ls precedes --repo, while `f gh repo
  // --repo o/r ls` took "o/r" as the subcommand and fell through to the show-one
  // branch. A flag's operand is never a positional (the same rule fj's
  // parseFlags owns over there).
  const sub = withoutFlags(rest, ["--repo", "--state"]).find((t) => t !== repo);
  const ok = await client(c.token, c.base);
  if (sub === "ls" || !sub) {
    // no repo → list user's repos; with repo → show repo
    if (!repo) {
      const { data } = await ok.repos.listForAuthenticatedUser({ affiliation: "owner", per_page: 100 });
      outLines(data.map((r) => `${r.owner.login}/${r.name}  ${r.private ? "private" : "public"}  ${r.description || ""}`.trimEnd()));
      return;
    }
    const [owner, name] = repo.split("/");
    const { data } = await ok.repos.get({ owner, repo: name });
    out({ full_name: data.full_name, default_branch: data.default_branch, private: data.private, stars: data.stargazers_count, forks: data.forks_count, open_issues: data.open_issues_count, description: data.description, updated: data.updated_at });
    return;
  }
  const [owner, name] = repo.split("/");
  const { data } = await ok.repos.get({ owner, repo: name });
  out({ full_name: data.full_name, default_branch: data.default_branch });
}

async function cmdIssue(rest, c) {
  const repo = repoArg(rest);
  if (!repo) err("issue needs a repo (pass --repo owner/name or run in a clone)");
  const [owner, name] = repo.split("/");
  const ok = await client(c.token, c.base);
  const bare = withoutFlags(rest, ["--repo", "--state"]);
  const sub = bare[0];
  const state = flagValue(rest, "--state") || "open";
  if (sub === "new" || sub === "create") {
    // Params come from argv with the flags AND their operands removed. The old
    // filter excluded `--state` by hand but not `--repo`, so any command line
    // that named a repo with a flag reached parseParams with `--repo` still in
    // it and died on "expected key=value, got: --repo".
    const params = parseParams(withoutFlags(bare.slice(1), ["--repo", "--state"]));
    if (!params.title) err("issue new needs title=<text>");
    const { data } = await ok.issues.create({ owner, repo: name, title: params.title, body: params.body, labels: params.labels });
    out({ number: data.number, url: data.html_url, state: data.state });
    return;
  }
  if (sub && /^\d+$/.test(sub)) {
    const { data } = await ok.issues.get({ owner, repo: name, issue_number: Number(sub) });
    out({ number: data.number, title: data.title, state: data.state, is_pr: !!data.pull_request, author: data.user?.login, updated: data.updated_at, url: data.html_url });
    return;
  }
  // ls
  const { data } = await ok.issues.listForRepo({ owner, repo: name, state, per_page: 50 });
  outLines(data.map((i) => `#${i.number} ${i.state}  ${i.title}  ${i.pull_request ? "[pr]" : ""} ${i.user?.login || ""}`.trimEnd()));
}

async function cmdPr(rest, c) {
  // ORDERING, and it is load-bearing: `client()` is the choke point that both loads
  // @octokit/rest and calls needToken(), so anything placed below it can only be
  // reached by a box that already has a credential. `repoArg`/`repoFromCwd` and the
  // create branch's own refusals all answer from argv and git alone, so the checks
  // that read them stay above the client. Do not "tidy" the client upward: on a box
  // with no credential store the only symptom is that a different message appears,
  // and on a box with one nothing looks wrong at all. That asymmetry is precisely
  // how 3ced4f2 passed here and failed on CI — see S5 in
  // test/refusal-not-empty.test.mjs, which is the row that catches it.
  const repo = repoArg(rest);
  if (!repo) err("pr needs a repo (pass --repo owner/name or run in a clone)");
  const [owner, name] = repo.split("/");
  const ok = await client(c.token, c.base);
  const bare = withoutFlags(rest, ["--repo", "--state", "--head", "--base", "--title", "--body", "--body-file"]);
  const sub = bare[0];
  if (sub && /^\d+$/.test(sub)) {
    const { data } = await ok.pulls.get({ owner, repo: name, pull_number: Number(sub) });
    out({ number: data.number, title: data.title, state: data.state, merged: !!data.merged, head: data.head?.ref, base: data.base?.ref, author: data.user?.login, url: data.html_url });
    return;
  }
  // `create` was NEVER a verb of this command, and that was the worst bug in the
  // uck (item 284). `create` is not a number, so it fell straight through to the
  // list branch below and `f gh pr create --title t --head h --base b` listed
  // open PRs. Measured on main d139aab, in a clone of this repo, with a valid
  // token and a repo that has open PRs:
  //
  //   f gh pr create --title t --head h --base b
  //     -> exit 0, stdout 0 bytes, stderr 0 bytes
  //
  // So a caller who created NOTHING and a repo with NO open PRs were
  // indistinguishable: same exit code, same empty stdout. Empty stdout is
  // reserved for "the API genuinely returned an empty collection", and a command
  // that was never implemented is not that. Implemented rather than refused
  // because every operand is already inferable (head = current branch, base =
  // origin/HEAD, title = the head commit's subject), which is exactly what the
  // fj uck does for the same verb.
  if (sub === "create" || sub === "new") {
    const gitAt = (a) => {
      try { return execSync(`git ${a}`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim(); } catch { return ""; }
    };
    const head = flagValue(rest, "--head") || gitAt("rev-parse --abbrev-ref HEAD");
    if (!head || head === "HEAD") {
      err("pr create needs a head branch: not on a branch (detached HEAD). Pass --head <branch>.");
    }
    const base = flagValue(rest, "--base") || (gitAt("symbolic-ref --short refs/remotes/origin/HEAD").replace(/^origin\//, "") || "main");
    // Opening a PR from a branch into itself is always wrong and GitHub answers
    // it with a 422 that does not say so plainly.
    if (head === base) err(`pr create: head and base are both '${base}'. Switch to a feature branch or pass --head <branch>.`);
    const title = flagValue(rest, "--title") || gitAt(`log -1 --format=%s ${head}`);
    if (!title) err("pr create needs a title: --title <text>, or a commit on the head branch to infer one from.");
    let body = null;
    const file = flagValue(rest, "--body-file");
    if (file !== null) {
      try { body = fs.readFileSync(file, "utf8"); } catch (e) { err(`cannot read --body-file ${file}: ${e.message}`); }
    } else {
      const inline = flagValue(rest, "--body");
      if (inline !== null) body = inline === "-" ? fs.readFileSync(0, "utf8") : inline;
    }
    // Draft and the rest of the POST body's optional fields stay typed as
    // key=value params, so nothing that worked before needs a new flag.
    const params = parseParams(bare.slice(1));
    const { data } = await ok.pulls.create({
      owner, repo: name, head, base, title,
      ...(body != null ? { body } : {}),
      ...params,
    });
    out({ number: data.number, url: data.html_url, state: data.state, head: data.head?.ref, base: data.base?.ref });
    return;
  }
  const state = flagValue(rest, "--state") || "open";
  const { data } = await ok.pulls.list({ owner, repo: name, state, per_page: 50 });
  outLines(data.map((p) => `#${p.number} ${p.state}  ${p.title}  ${p.head?.ref} -> ${p.base?.ref}  ${p.user?.login || ""}`.trimEnd()));
}

async function cmdRelease(rest, c) {
  const repo = repoArg(rest);
  if (!repo) err("release needs a repo (pass --repo owner/name or run in a clone)");
  const [owner, name] = repo.split("/");
  const ok = await client(c.token, c.base);
  const bare = withoutFlags(rest, ["--repo"]);
  const sub = bare[0];
  if (sub === "new" || sub === "create") {
    const params = parseParams(bare.slice(1));
    const res = await ok.request("POST /repos/{owner}/{repo}/releases", { owner, repo: name, ...params, draft: !!params.draft, prerelease: !!params.prerelease });
    const data = res.data;
    out({ tag: data.tag_name, name: data.name, draft: data.draft, url: data.html_url });
    return;
  }
  const res = await ok.request("GET /repos/{owner}/{repo}/releases", { owner, repo: name, per_page: 20 });
  const data = res.data;
  outLines(data.map((r) => `${r.tag_name}  ${r.draft ? "draft" : r.prerelease ? "prerelease" : "release"}  ${r.name || ""}  ${r.published_at || ""}`.trimEnd()));
}

async function cmdSearch(rest, c) {
  // A flag's operand is not a positional: `f gh search --type code foo` took
  // "code" as the query and searched for the literal word "code".
  const q = withoutFlags(rest, ["--type"])[0];
  if (!q) err("search needs a query");
  const kind = flagValue(rest, "--type") || "repos";
  const ok = await client(c.token, c.base);
  const { data } = kind === "code"
    ? await ok.search.issuesAndPullRequests({ q, per_page: 20 })
    : await ok.search.repos({ q, per_page: 20 });
  if (kind === "code") {
    outLines(data.items.map((i) => `#${i.number} ${i.state}  ${i.title}  ${i.repository_url.split("/repos/").pop()}`.trimEnd()));
  } else {
    outLines(data.items.map((r) => `${r.full_name}  ⭐${r.stargazers_count}  ${r.description || ""}`.trimEnd()));
  }
}

async function cmdInfo(c) {
  const ok = await client(c.token, c.base);
  // THE DISTINCTION THIS COMMAND EXISTS TO MAKE. `info` used to read:
  //
  //     try { …getAuthenticated…; user = data.login } catch { user = "(unauthenticated)" }
  //
  // — and measured against a stub answering GET /user 401, GET /rate_limit 200,
  // that printed exit 0, 141 bytes of stdout and:
  //
  //     "authed_as": "(unauthenticated)"
  //
  // A token that IS configured and IS being REFUSED (an expired PAT, a revoked
  // OAuth grant, a 5xx from the auth endpoint) is a different fact from "nothing
  // is configured", and it is the fact this command is consulted FOR. The bare
  // catch collapsed them and then answered the wrong one at exit 0.
  //
  // Octokit's RequestError carries `status` for both kinds, so "did the server
  // answer?" is decided by `e.response`, not by guessing at message wording:
  //   • a status with a response  → the credential was REJECTED: name the status,
  //     exit non-zero, and never say "unauthenticated".
  //   • a status with no response → transport failure (DNS/ECONNREFUSED/timeout):
  //     name it, exit non-zero.
  //   • 2xx but no login          → the client is genuinely anonymous. Only THIS
  //     answer may say "not authenticated", and this is what an unauthenticated
  //     Octokit does to GET /user on some bases.
  // The "no token configured" case never reaches here at all: client() →
  // needToken() refuses it first, with its own distinct sentence.
  let user = null;
  try {
    const { data } = await ok.users.getAuthenticated();
    user = data && data.login ? data.login : null;
  } catch (e) {
    const status = Number(e && e.status);
    if (e && e.response && Number.isFinite(status) && status > 0) {
      const why = String((e.response.data && (e.response.data.message || e.response.data.error)) || e.message || "");
      err(
        `the token in use (${c.src || "configured"}) was REJECTED by ${c.base}: HTTP ${status}${why ? " — " + why : ""}\n` +
          "  this is NOT \"no token configured\" — one is configured and the API refused it.\n" +
          "  check it: f creds get gh-token | wc -c   (length only; never paste a token)\n" +
          "  or override it once: f gh --token <tok> info",
      );
    }
    err(
      `could not reach ${c.base}/user to check authentication: ${httpReason(e)}\n` +
        "  authentication state is UNKNOWN — nothing is claimed about a token being present or absent.",
    );
  }
  // The rate limit is a SECOND, independent call, and it must not be able to
  // destroy the auth answer: an unauthenticated GET /rate_limit is a documented
  // 403, and pre-fix that was an uncaught throw with no auth answer printed.
  // The rate limit is a MEASUREMENT. A refusal of it is not a value to print in
  // parentheses — it is the command's second answer failing, and has to be
  // reported like one: status on stderr, non-zero exit. A reader who sees a
  // confident `authed_as` line and no rate limit cannot tell "the limit call was
  // refused" from "there is no limit", and that is the collapse this uck exists to
  // stop. A transport failure is reported the same way.
  let rl = null;
  try {
    const { data } = await ok.rateLimit.get();
    rl = data && data.resources && data.resources.core;
  } catch (e) {
    const status = Number(e && e.status);
    const why = Number.isFinite(status) && status > 0
      ? `HTTP ${status}`
      : httpReason(e);
    // Print what WAS learned before failing, so the refusal does not destroy the
    // auth answer that is this command's reason to exist.
    out({
      authed_as: user || "(not authenticated: the API answered 2xx without identifying a user)",
      base: c.base,
      rate_limit: "(NOT MEASURED)",
    });
    err(`rate limit could not be read from ${c.base}/rate_limit: ${why}`);
  }
  out({
    authed_as: user || "(not authenticated: the API answered 2xx without identifying a user)",
    base: c.base,
    rate_limit: `${rl.used}/${rl.limit}`,
    reset: new Date(rl.reset * 1000).toISOString(),
  });
}

/** Name a transport failure the way it looks to the caller, cause included. */
function httpReason(e) {
  const cause = e && e.cause;
  const inner = cause && (cause.code || cause.message) ? ` (${cause.code || cause.message})` : "";
  return `${String((e && e.message) || e || "unknown error")}${inner}`;
}

async function cmdRaw(method, pathStr, json, c) {
  const ok = await client(c.token, c.base);
  let body;
  if (json && json.trim().startsWith("{")) body = JSON.parse(json);
  const p = pathStr.startsWith("/") ? pathStr : "/" + pathStr;
  const res = await ok.request({ method, url: p, ...body });
  out(res.data);
}

function usage() {
  err(
    "usage: f gh <cmd>\n" +
    "  whoami                     current user\n" +
    "  info                       rate limit + auth\n" +
    "  ls [query]                 list/search endpoint names\n" +
    "  repo [ls]                  list repos / show current repo\n" +
    "  issue [ls|new|<n>]         list / create / show issues\n" +
    "  pr [ls|create|<n>]          list / create / show PRs\n" +
    "                               create: --head <b> --base <b> --title <t>\n" +
    "                               (head/base/title default to git: current branch,\n" +
    "                                origin/HEAD, the head commit subject)\n" +
    "  release [ls|new]           list / create releases\n" +
    "  search <query> [--type repos|code]\n" +
    "  <METHOD> <path> [json]     raw call, e.g. GET /repos/octocat/hello-world\n" +
    "  --repo <owner>/<repo>      target repo (default: git origin)\n" +
    "  --url <base>               override API base (default: https://api.github.com)\n" +
    "  --token <tok>              override token (default: GITHUB_TOKEN, then creds:gh-token)"
  );
}

export function register(_ctx) {
  return {
    name: "gh",
    skills: [{ name: "f-gh", path: path.join(__dirname, "SKILL.md") }],
    desc: "GitHub API via @octokit/rest (whoami/repo/issue/pr/release/search/raw); token from creds (gh-token)",
    run: async (_argv, args, ctx) => {
      const _ = args._ ?? [];
      let flagUrl = null, flagToken = null;
      const pos = [];
      for (let i = 0; i < _.length; i++) {
        const a = _[i];
        if (a === "--url") { flagUrl = _[++i]; continue; }
        if (a === "--token") { flagToken = _[++i]; continue; }
        pos.push(a);
      }
      const [cmd, ...rest] = pos;
      const credsApi = (ctx && ctx.registry && ctx.registry.creds && ctx.registry.creds.credsApi) || null;
      if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return usage();
      const c = await resolveCreds(flagToken, flagUrl, credsApi);
      const base = (c.base || DEFAULT_BASE).replace(/\/+$/, "");

      if (cmd === "ls") return cmdLs(rest.join(" "));
      // `await client()` inside each command loads @octokit/rest first and reports a
      // missing/incomplete install; needToken() runs only after the client loads, so
      // the dependency gap can never be masked by a credential gap. Requiring the
      // token here instead meant that on any box without an unlocked creds daemon —
      // CI included — every command answered "creds are locked" and the loud
      // install message was unreachable, which is the silent-gap failure mode this
      // uck's tests exist to catch.
      // `src` is where the credential came from (--token / GITHUB_TOKEN / creds:<name>).
      // It is threaded because `info` has to say WHICH configured credential the API
      // rejected — "a token was refused" without the source sends the reader to the
      // wrong place when the value came from a stale GITHUB_TOKEN in their shell.
      const auth = { token: c.token, base, src: c.src };
      if (cmd === "whoami") return cmdWhoami(auth);
      if (cmd === "info") return cmdInfo(auth);
      if (cmd === "repo") return cmdRepo(rest, { token: c.token, base });
      if (cmd === "issue") return cmdIssue(rest, { token: c.token, base });
      if (cmd === "pr") return cmdPr(rest, { token: c.token, base });
      if (cmd === "release") return cmdRelease(rest, { token: c.token, base });
      if (cmd === "search") return cmdSearch(rest, { token: c.token, base });

      const method = cmd.toUpperCase();
      if (/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method)) {
        if (!rest[0]) err(`${method} requires a path`);
        return cmdRaw(method, rest[0], rest[1], { token: c.token, base });
      }
      usage();
    },
  };
}
export { resolveCreds };
export default { register };
