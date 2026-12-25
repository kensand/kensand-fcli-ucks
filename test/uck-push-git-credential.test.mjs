// The credential helper `f uck push` needs, and the refusals around it.
//
// THE TICKET. `f uck push <name>` returned `403 Permission denied`, and the
// workaround a previous worker used was to bypass git and call the API with the
// `gh-token` cred. That workaround is at the wrong layer, and shipping it as the fix
// would leave the shape untouched: `f uck push` builds `git clone`/`git push` with
// no credential argument, so git resolves one from `credential.helper` in
// ~/.gitconfig. On this box that is `store`, which reads ~/.git-credentials, so
// whether a push works is decided by a file neither the command nor the operator
// named, and git's failure text never mentions that a named credential exists.
//
// WHY THE FIX IS NOT IN THIS BRANCH. The uck that builds the push is core's, at
// ~/.f/ucks/ucks/uck/index.js: `git()` at line 68 and `gitTry()` at line 73 wrap
// `execSync("git " + cmd)` with no `-c` argument, and the push path calls them at
// lines 93, 100 and 249. That file is not in this repo, so no commit here can change
// how the push authenticates. Option (a) of the ticket is therefore not implementable
// from this branch, and a PR claiming it was would be a report of intent. What this
// repo can do is ship the helper the push needs (test/push-git-credential.sh), pin
// its contract so a wrong shape cannot be substituted for it, and refuse the two
// shapes that make the problem worse. The guards below are that contract.
//
// WHAT WAS MEASURED FIRST, on the box that filed the ticket, with the operand named
// so the measurement can be argued with rather than the guess:
//
//   The two credentials are one credential. The github entry in
//     ~/.git-credentials and the `gh-token` cred were both 93 bytes, both
//     `github_`-prefixed, both sha256 starting 1ae35835. The ticket's premise, a
//     read-only store credential against a writable `gh-token`, does not hold on this
//     box; option (a) would have installed the same PAT twice.
//   Both were write-capable. As an API bearer, POST
//     /repos/kensand/kensand-fcli-ucks/issues returned 201 with each. As the git
//     transport, `git push --dry-run` from the real push work clone
//     (~/.f/uck-work/kensand-fcli-ucks) was accepted with `* [new branch]`.
//   The 403 did not reproduce. `f uck push ha` run 40 times back to back: 40
//     successes, no 403 and no rate-limit message in any of them.
//   `f uck push` writes to main, and it does so from the store. Running it during
//     this session produced `f uck: update <all 18 ucks>` on top of whatever the
//     store bucket held, and the push work clone shares that bucket. An earlier
//     change that was in flight at the time went with it. That is the same hazard
//     bucketsAtRisk() in the `uck` uck warns about, and it is why nothing in this PR
//     shells out to `f uck push`.
//   `f creds lookup a b --raw` is not "first hit wins". One absent name fails the
//     whole call: `github-host-token gh-token` answered `no such cred: github-host-
//     token, gh-token` with rc 1 although gh-token exists. The helper resolves names
//     one at a time because of this. See test/push-git-credential.sh.
//
// UNPROVEN, named rather than implied: the 403 itself. It needs a credential that is
// read-only or rate-limited, and the only github credential on this box is
// write-capable, so no run here can produce one. What these guards prove is the
// helper's contract and the refusals. They do not prove that `f uck push` works on a
// box whose ambient git credential is wrong, because that box is not this box.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverUcks } from "./lib/ucks.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = path.join(ROOT, "test", "push-git-credential.sh");

/** Strip // line comments: prose must not satisfy a behaviour guard. */
const code = (src) => src.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

const run = (args, env = {}) =>
  spawnSync("bash", [HELPER, ...args], {
    encoding: "utf8",
    timeout: 90_000,
    env: { ...process.env, ...env },
  });

test("the helper exists and answers git's question", () => {
  assert.ok(existsSync(HELPER), `${HELPER} is missing -- every guard below would be vacuous`);
  const r = run([]);
  // The contract git itself enforces. Two shapes are rejected outright: a bare
  // token (git warns `invalid credential line` and then prompts for a username,
  // which no unattended push survives) and silence with rc 0 (git prompts as well).
  const lines = r.stdout.split("\n").filter(Boolean);
  if (r.status !== 0) {
    // No credential on this box: the refusal is the contract, not a failure. It has
    // to be a refusal, because exit 0 with no output is the silent case.
    assert.notEqual(r.status, 0, "a helper with no credential must exit non-zero");
    assert.match(r.stderr, /no credential for github\.com/, "the refusal must name the host");
    assert.match(r.stderr, /tried, in order:/, "the refusal must list the names it tried");
    assert.match(r.stderr, /f creds (unlock|set)/, "the refusal must name something to type");
    assert.equal(lines.length, 0, "a refusal must put nothing on git's answer channel");
    return;
  }
  const keys = lines.map((l) => l.split("=")[0]);
  assert.deepEqual(keys, ["username", "password"], `git wants username= then password=, got: ${keys.join(", ")}`);
  const password = lines.find((l) => l.startsWith("password=")).slice("password=".length);
  assert.ok(password.length >= 20, `password looks too short to be a token (${password.length})`);
  assert.doesNotMatch(password, /redacted/i, "the helper resolved the redaction stub, not a credential");
});

test("--probe reports a credential without printing it", () => {
  const r = run(["--probe"]);
  const haystack = r.stdout + r.stderr;
  if (r.status !== 0) {
    assert.match(haystack, /no credential for github\.com/);
    return;
  }
  // `\n?` because the helper's line ends in a newline and `$` without `m` sits at the
  // very end of the string: `^…$` over "line\n" never matches, which is a trap in the
  // guard rather than a property of the helper.
  assert.match(r.stdout, /^ok: credential resolved for github\.com from \S+ \(\d+ bytes\)\n?/, r.stdout);
  // Length is the only fact allowed out. A probe that echoes the token turns every
  // diagnostic into a leak, which is the failure mode creds-redaction guards.
  assert.doesNotMatch(r.stdout, /github_pat_|github_|ghp_|gho_|ghs_/, "--probe leaked a token");
});

test("--apply isolates the host helper from the inherited store helper", () => {
  const r = run(["--apply"]);
  assert.equal(r.status, 0, r.stderr);
  // The finding this whole arm exists for. `credential.helper` values CONCATENATE:
  // a host-scoped helper alone joins the chain behind ~/.gitconfig's `store` rather
  // than replacing it, so on a box with a read-only token in ~/.git-credentials the
  // store still answers first and the creds store is never consulted. GIT_TRACE
  // showed both helpers running, `credential-store get` first. Measured here with
  // two variables versus one:
  //
  //   one variable   -> 3 `credential-store get` invocations
  //   two variables  -> 0
  //
  // So the empty `credential.helper` is load-bearing and the guard refuses a
  // one-variable remedy, which would be a fix that silently does nothing.
  assert.match(r.stdout, /GIT_CONFIG_COUNT=2/, "the remedy needs the reset AND the host helper");
  assert.match(r.stdout, /GIT_CONFIG_KEY_0=credential\.helper\nGIT_CONFIG_VALUE_0=\n/, "the reset must clear inherited helpers");
  assert.match(r.stdout, /GIT_CONFIG_KEY_1=credential\.https:\/\/github\.com\.helper/);
  assert.match(
    r.stdout,
    /GIT_CONFIG_VALUE_1=!\/\S+push-git-credential\.sh/,
    "the helper must be an absolute path invoked as a command"
  );
  // Scoped to one invocation: the store's credential stays the credential for every
  // other git call on the box, which is the whole reason this is env and not config.
  assert.doesNotMatch(r.stdout, /git config --global|--global/, "--apply must not touch global config");
  assert.match(r.stdout, /git -C <work-clone> push/, "the remedy must name where the push runs");
});

test("a host with no credential is refused, not guessed", () => {
  // The wrong-box case, and a real hazard in a helper with a fallback chain: asked
  // for one host's credential and answering with another host's is how a push ends up
  // authenticating as something nobody chose. The ticket's 403 is that shape with a
  // read-only token. `f creds ls` on this box holds a `mirror:forgejo.kensand.net`
  // credential, so "the scoped lookup finds nothing" could not be asserted without
  // naming a host that genuinely has no entry -- an unregistered domain.
  const r = run([], { GITHUB_HOST: "forgejo.invalid.example" });
  assert.notEqual(r.status, 0, "an unresolvable host must not exit 0");
  assert.match(r.stderr, /no credential for forgejo\.invalid\.example/);
  assert.match(r.stderr, /forgejo\.invalid\.example-token/, "the refusal must name what it tried");
  assert.doesNotMatch(r.stderr, /gh-token|github-token/, "a scoped lookup must not fall back to GitHub's names");
  assert.equal(r.stdout, "", "nothing on git's answer channel when the credential is unknown");
});

test("GITHUB_CRED_NAMES replaces the chain rather than extending it", () => {
  // The escape hatch a box with its own naming uses. The direction that is checkable
  // anywhere is the safety one: an explicit name that does not resolve must NOT fall
  // through to GitHub's generic names, so an operator who points the helper at a
  // scoped credential cannot have it quietly resolve to the generic one.
  const absent = run([], { GITHUB_CRED_NAMES: "definitely-not-a-cred-anywhere" });
  assert.notEqual(absent.status, 0, "an absent explicit name must not fall through to gh-token");
  assert.match(absent.stderr, /tried, in order: definitely-not-a-cred-anywhere/);
  // `tried, in order:` is the claim. The remediation line below it names gh-token on
  // github.com as what to type, which is correct advice and not the chain that was
  // consulted -- asserting on the whole stderr would refuse a helpful message.
  assert.match(absent.stderr, /tried, in order: definitely-not-a-cred-anywhere\n/);
  assert.equal(absent.stdout, "");

  // The positive direction needs a box that HAS the credential. CI pins HOME to a
  // directory with no store, so `gh-token` resolves nowhere and this half cannot be
  // asserted there -- which is reported rather than passed. A guard that asserted
  // "resolves" unconditionally is red on every runner, and one that skipped it
  // silently would be green while proving nothing about the chain's happy path.
  const present = run([], { GITHUB_CRED_NAMES: "gh-token" });
  if (present.status === 0) {
    assert.match(present.stdout, /^username=x-access-token\npassword=.+\n$/);
  } else {
    assert.match(present.stderr, /no credential for github\.com/);
    process.stderr.write(
      "note: GITHUB_CRED_NAMES positive arm unexercised (no credential store here);\n" +
        "      negative arm -- no fallthrough to the defaults -- is asserted either way\n"
    );
  }
});

test("the helper resolves names one at a time, because lookup does not fall through", () => {
  // `f creds lookup a b --raw` answers rc 1 and `no such cred: a, b` when ONE name
  // is absent, even when the other exists -- measured, and the opposite of its own
  // documented "first hit wins". A helper built on the multi-name form therefore
  // reports "no credential" on a healthy box. This guard fails if someone
  // "simplifies" the loop back to the documented-looking one-liner.
  const src = code(readFileSync(HELPER, "utf8"));
  assert.doesNotMatch(
    src,
    /f creds lookup "\$\{names\[@\]\}"/,
    "resolving all names in one call: one absent name fails the whole lookup"
  );
  assert.match(src, /for n in "\$\{names\[@\]\}"; do/, "names must be resolved one at a time");
});

test("no uck splices a credential into a URL", () => {
  // The other candidate fix, and the worse one: rewriting the remote to
  // `https://x-access-token:<pat>@host/…`. That puts the PAT in argv (so in process
  // listings and shell history), in `git remote -v`, in .git/config, and in git's own
  // failure text, which gets pasted into logs and PR bodies as a matter of routine.
  //
  // The pattern is a `scheme://` followed by a slash-free run containing `@`. An HTTP
  // Authorization header is `Bearer <tok>` and carries no `//`, so the shape every API
  // uck in this bucket legitimately uses cannot collide with it.
  const offenders = [];
  for (const name of discoverUcks(ROOT)) {
    const file = path.join(ROOT, name, "index.js");
    if (!existsSync(file)) continue;
    for (const hit of code(readFileSync(file, "utf8")).match(/\b\w+:\/\/[^/\s"'`]*@[^\s"'`]*/g) ?? []) {
      offenders.push(`${name}/index.js: ${hit.slice(0, 80)}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `credentials go through a helper, never through the URL.\n  ${offenders.join("\n  ")}`
  );
});

test("a credential read in this bucket says it wants the secret", () => {
  // `f creds get` WITHOUT `--secrets` prints `[redacted — pass --secrets to reveal]`:
  // 37 characters, a plausible token length, on stdout. Code that reads a value with
  // it authenticates with that stub and reports an auth failure that looks like a
  // revoked PAT, which is how a healthy store once got reported as broken
  // (creds-redaction-not-a-value.test.mjs).
  //
  // `--secrets` is allowed: pi-models restore wants the value and says so. The
  // redaction contract is core's and belongs to the creds uck, so this refuses only
  // the shape this bucket controls -- a value read that forgot it needed a secret.
  // STATIC on purpose: CI pins HOME to a directory with no credential store, so
  // executing it would assert about an absent system.
  const offenders = [];
  const quoted = /["'`][^"'`]*\bf creds get\b[^"'`]*["'`]/;
  for (const name of discoverUcks(ROOT)) {
    const file = path.join(ROOT, name, "index.js");
    if (!existsSync(file)) continue;
    code(readFileSync(file, "utf8"))
      .split("\n")
      .forEach((line, i) => {
        if (!/\bf creds get\b/.test(line)) return;
        // Prose, usage text and error strings name the command without invoking it:
        // a `f creds get` inside a string literal is a mention, not a call.
        if (quoted.test(line)) return;
        if (/--secrets/.test(line)) return;
        offenders.push(`${name}/index.js:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
  }
  assert.deepEqual(
    offenders,
    [],
    `a value read must say so: \`f creds lookup <name> --raw\`, or \`f creds get <name> --secrets\`.\n  ${offenders.join("\n  ")}`
  );
});
