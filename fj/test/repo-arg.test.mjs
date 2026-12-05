// `f fj --repo <owner>/<repo> <cmd>` must reach the subcommand, and `f fj
// joblogs` must work outside a clone of the repo whose CI you are reading.
//
// Bugs (fleet ticket, seen while chasing four red pull_request lanes on
// kensand.net/nucleotide):
//
//  1. The usage text advertises `--repo <owner>/<repo> (runs/joblogs/pr)`, but
//     --repo was only ever discovered by repoPathArg scanning the POSITIONAL
//     tokens. The global-flag loop in register() dropped --repo (and its value)
//     out of `pos` before any subcommand ran, so the flag was a no-op in every
//     case except the accidental one where the value happened to survive. Outside
//     a git clone, `f fj --repo o/r runs newest` printed the whole usage block --
//     which reads like "you typed the command wrong", not like "I lost your repo"
//     -- and `f fj runs 19253 --joblogs` died on "no git origin in current
//     directory". Diagnosing a CI failure is exactly the situation where you are
//     not standing in a clone of the repo that ran it.
//
//  2. cmdJoblogs built its grep pattern from every token that was not a flag or
//     a flag value. A bare `<owner>/<repo>` is a token, so the repo also became
//     the pattern: `f fj joblogs <id> o/r --out /tmp` downloaded the log and then
//     reported "no lines matching /o r/" against a 4 800-line file. The repo is an
//     argument, not a pattern.
//
//  3. parseRepoPath promised the bare `<owner>/<repo>` form in its own error text
//     and only matched `/repos/...`, and repoPathArg returned a slashless --repo
//     value unchanged so it failed later, in a function that never saw the flag,
//     with a message naming neither.
//
// These pin behaviour by evaluating the real functions out of index.js, so a
// rename has to fail the test rather than silently pass a string search.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");

// Pull a top-level function out of the module source and evaluate it with the
// helpers it depends on, so we exercise the shipped code and not a copy.
function loadFn(name, deps = {}) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start > -1, `${name}() not found in fj/index.js — renamed?`);
  const nextNormal = SRC.indexOf("\nfunction ", start + 1);
  const nextAsync = SRC.indexOf("\nasync function ", start + 1);
  const end = Math.min(
    nextNormal > -1 ? nextNormal : SRC.length,
    nextAsync > -1 ? nextAsync : SRC.length,
  );
  const src = SRC.slice(start, end);
  const names = Object.keys(deps);
  // eslint-disable-next-line no-new-func
  return new Function(...names, `${src}; return ${name};`)(...names.map((n) => deps[n]));
}

const thrown = (fn, ...args) => {
  try {
    fn(...args);
    return null;
  } catch (e) {
    return e.message;
  }
};

const err = (m) => {
  throw new Error(m);
};

const parseRepoPath = loadFn("parseRepoPath", { err });

test("--repo is lifted out of the global flag loop and handed to subcommands", () => {
  // The flag loop must know --repo exists; if it merely falls through to `pos`,
  // repoPathArg sees the value but not the flag and the pairing is luck.
  assert.match(
    SRC,
    /if \(a === "--repo"\) \{ flagRepo = _\[\+\+i\]; continue; \}/,
    "the flag loop does not consume --repo; it is dropped from pos and the flag is a no-op",
  );
  assert.match(
    SRC,
    /if \(flagRepo\) rest\.unshift\("--repo", flagRepo\)/,
    "--repo is parsed but never given back to the subcommands, so `f fj --repo o/r runs` cannot resolve a repo",
  );
});

test("--repo must be followed by its value, not silently swallowed", () => {
  // `--repo` last on the command line used to yield `undefined`, which became
  // "undefined" in the API path rather than a complaint about the flag.
  const repoPathArg = loadFn("repoPathArg", {
    err,
    repoPathFromCwd: () => "from/git/origin",
  });
  assert.match(
    thrown(repoPathArg, ["runs", "--repo"]) ?? "",
    /--repo needs/,
    "a trailing --repo with no value is accepted and resolves to a bogus repo",
  );
});

test("repoPathArg: --repo wins, then a bare owner/repo, then git origin", () => {
  let cwdCalls = 0;
  const repoPathArg = loadFn("repoPathArg", {
    err,
    repoPathFromCwd: () => {
      cwdCalls++;
      return "kensand/from-origin";
    },
  });
  assert.equal(repoPathArg(["runs", "--repo", "o/r", "newest"]), "o/r");
  assert.equal(cwdCalls, 0, "git origin consulted while an explicit --repo was present");
  assert.equal(repoPathArg(["joblogs", "3583", "o/r", "--out", "/tmp"]), "o/r");
  assert.equal(repoPathArg(["runs", "newest"]), "kensand/from-origin");
  assert.equal(cwdCalls, 1, "git origin should be the fallback, consulted exactly once");
});

test("a --repo value that is not owner/repo is rejected where it was typed", () => {
  const repoPathArg = loadFn("repoPathArg", { err, repoPathFromCwd: () => "a/b" });
  const msg = thrown(repoPathArg, ["runs", "--repo", "myrepo"]) ?? "";
  assert.match(msg, /--repo needs <owner>\/<repo>/, "--repo myrepo is accepted and fails later, elsewhere");
  assert.match(msg, /myrepo/, `the error does not name the offending value: ${msg}`);
});

test("parseRepoPath accepts the bare <owner>/<repo> its error text promises", () => {
  assert.deepEqual(parseRepoPath("kensand.net/nucleotide"), {
    owner: "kensand.net",
    repo: "nucleotide",
    rest: null,
  });
  assert.deepEqual(parseRepoPath("/repos/o/r/actions/runs"), {
    owner: "o",
    repo: "r",
    rest: "actions/runs",
  });
  // ...and says what it was actually given when it cannot parse.
  const msg = thrown(parseRepoPath, "justaword") ?? "";
  assert.match(msg, /justaword/, "the parse error does not name the input that failed");
});

test("cmdJoblogs excludes the repo from the grep pattern", () => {
  // The bug: repo was removed from `known` only, so the repo token stayed in
  // grep. Pin the ordering (repo resolved before grep) and membership.
  const start = SRC.indexOf("async function cmdJoblogs");
  assert.ok(start > -1, "cmdJoblogs() not found — renamed?");
  const body = SRC.slice(start, SRC.indexOf("\nasync function ", start + 1));
  const iRepo = body.indexOf("const repoPath = repoPathArg(rest)");
  const iGrep = body.indexOf("const grep = rest.filter");
  assert.ok(iRepo > -1 && iGrep > -1, "repoPath or grep resolution missing from cmdJoblogs");
  assert.ok(iRepo < iGrep, "grep is built before the repo is resolved, so the repo lands in the pattern");
  assert.match(
    body,
    /const known = new Set\(\[[^\]]*repoPath/,
    "the repo token is not excluded from the grep pattern; `joblogs <id> o/r --out d` greps for the repo name",
  );
});
