// The two gate modes of `f slop`: `--diff [base]` (only the lines a change ADDS
// carry error-level slop) and `--staged` (the pre-commit hook's whole-file scan).

// These test a THROWAWAY GIT REPO, not fixture files: the contract of the gate is
// scoping (which lines of a diff are in scope), a property of git's own output.

// The exit contract is the uck's: 0 clean/warnings only, 1 error hit, 2 usage or a
// broken operand. A gate whose exit 2 read as a pass would launder a bad base
// into a green, which is why 2 is pinned here.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "helpers", "cli.mjs");

function run(args, opts = {}) {
  // `env` REPLACES the inherited environment when given: CI sets
  // GITHUB_EVENT_PATH for real, and merging process.env re-leaked it.

  // With it gone the gate's base resolution falls through to origin/HEAD.
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    input: opts.stdin ?? "",
    timeout: 30000,
    cwd: opts.cwd,
    env: opts.env ?? process.env,
  });
  if (r.error) throw r.error;
  if (r.signal) assert.fail(`f slop was killed by ${r.signal} running: ${args.join(" ")}`);
  return { out: r.stdout, err: r.stderr, code: r.status };
}

// A git repo the test owns: each test gets its own mktemp dir, so the diff under
// judgment is the history this test wrote and nothing else.
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function mkrepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-gate-"));
  dirs.push(dir);
  const git = (args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  git(["init", "-q"]);
  git(["config", "user.email", "gate-test@example.invalid"]);
  git(["config", "user.name", "slop gate test"]);
  git(["config", "core.hooksPath", "none"]); // no repo hooks in a throwaway fixture
  return {
    dir,
    git,
    write(rel, text) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); },
    commit(msg = "commit") { git(["add", "-A"]); git(["commit", "-qm", msg]); return git(["rev-parse", "HEAD"]).trim(); },
    // Run the gate from the repo root with a clean SLOP_* environment.
    gate(args, opts = {}) {
      // Scrub inherited gate settings / ambient event payload, then layer opts.
      const env = { ...process.env };
      for (const k of ["SLOP_SKIP", "SLOP_WARN_AT", "SLOP_FAIL_AT", "FORGEJO_EVENT_PATH", "GITHUB_EVENT_PATH"]) delete env[k];
      Object.assign(env, opts.env ?? {});
      return run(args, { cwd: opts.cwd ?? dir, env });
    },
  };
}

// ---- --diff: the added-lines gate ---------------------------------------

test("--diff exits 1 and names file+line when an ADDED line carries an error-level hit", () => {
  const r = mkrepo();
  r.write("notes.md", "# Notes\n\nA clean first paragraph.\n");
  const base = r.commit("base");
  r.write("notes.md", "# Notes\n\nA clean first paragraph.\n\nI hope this helps!\n");
  r.commit("add slop");

  const res = r.gate(["--diff", base, "--code"]);
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /^notes\.md$/m, "the file is named");
  assert.match(res.out, /^\s+5\s+chat:hope-helps\s+\[error 1\.00\]/m, "the added line number and rule");
  assert.match(res.out, /slop-gate: 1 error · 0 warnings on added lines/, res.out);
});

test("--diff exit 0 when the hit is on an UNCHANGED pre-existing line (diff scoping)", () => {
  const r = mkrepo();
  // The slop is already on main; the change adds a clean line elsewhere.
  r.write("notes.md", "# Notes\n\nI hope this helps!\n\nA clean paragraph.\n");
  const base = r.commit("base with pre-existing slop");
  r.write("notes.md", "# Notes\n\nI hope this helps!\n\nA clean paragraph.\nNow a second clean paragraph.\n");
  r.commit("add a clean line");

  const res = r.gate(["--diff", base, "--code"]);
  assert.equal(res.code, 0, res.out + res.err);
  assert.match(res.out, /slop-gate: 0 errors · 0 warnings on added lines/, res.out);
});

test("--diff counts fmt:multiline-comment when only ONE line of the block is added", () => {
  const r = mkrepo();
  // Six-line block = error-level (1.0). Existing on base; the change touches one
  // line of it, so the block's hit (reported at its FIRST line) is in scope.
  const block = [
    "// Reconcile the night's takings against the till report.",
    "// List every discrepancy above one unit.",
    "// Explain each discrepancy in a comment on the line.",
    "// File the report with the manager on duty.",
    "// Keep the till report in the safe overnight.",
    "// Post the totals to the accounts spreadsheet.",
    "export const totals = [0];",
  ].join("\n") + "\n";
  r.write("src/reconcile.js", block);
  const base = r.commit("base");
  // Touch the LAST comment line (line 6), not the block's first line (line 1).
  r.write("src/reconcile.js", block.replace("Post the totals to the accounts spreadsheet.", "Post the totals to the accounts sheet overnight."));
  r.commit("edit one comment line");

  const res = r.gate(["--diff", base, "--code"]);
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /fmt:multiline-comment/, res.out);
  assert.match(res.out, /6-line comment block/, res.out);
});

test("--diff counts fmt:sequential-inline-comments when ANY line of the run is added, not an unrelated line", () => {
  // Six inline-comment lines in a row = error level (1.0), reported at line 1.
  const runLines = Array.from({ length: 6 }, (_, i) => `step${i + 1}()  // step number ${i + 1} of the job`);

  // Touch the LAST line of the run (line 6): the hit at line 1 is in scope.
  const r = mkrepo();
  const baseSrc = [...runLines, "export const done = true;", ""].join("\n");
  r.write("src/job.js", baseSrc);
  const base = r.commit("base");
  r.write("src/job.js", baseSrc.replace("step number 6 of the job", "step six: post the totals"));
  r.commit("edit the last inline comment");
  const res = r.gate(["--diff", base, "--code"]);
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /fmt:sequential-inline-comments/, res.out);
  assert.match(res.out, /6-line inline-comment run/, res.out);

  // Add unrelated code lines far below the run: nothing in the run was added,
  // so the hit is out of scope and the gate passes.
  const u = mkrepo();
  u.write("src/job.js", baseSrc);
  const ubase = u.commit("base");
  u.write("src/job.js", baseSrc + "export const extra = 1;\nexport const more = 2;\nexport const most = 3;\n");
  u.commit("add unrelated code lines");
  const out = u.gate(["--diff", ubase, "--code"]);
  assert.equal(out.code, 0, out.out + out.err);
  assert.doesNotMatch(out.out, /fmt:sequential-inline-comments/, out.out);
});

test("--diff counts fmt:long-comment-line when its own long line is added, not an unrelated line", () => {
  const longLine = "// " + "x".repeat(300) + ""; // 300 chars of comment text = error (1.0)
  // A new long comment line added to an existing file is in scope.
  const r = mkrepo();
  r.write("src/x.js", "export const a = 1;\n");
  const base = r.commit("base");
  r.write("src/x.js", longLine + "export const a = 1;\n");
  r.commit("add a long comment line");
  const res = r.gate(["--diff", base, "--code"]);
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /fmt:long-comment-line/, res.out);

  // The long line is already on base and the change touches an unrelated line
  // far below it: the hit is out of scope and the gate passes.
  const u = mkrepo();
  const src = longLine + "export const a = 1;\n";
  u.write("src/x.js", src);
  const ubase = u.commit("base");
  u.write("src/x.js", src + "export const b = 2;\nexport const c = 3;\n");
  u.commit("add unrelated code lines");
  const out = u.gate(["--diff", ubase, "--code"]);
  assert.equal(out.code, 0, out.out + out.err);
  assert.doesNotMatch(out.out, /fmt:long-comment-line/, out.out);
});

test("--diff counts a fileLevel hit (antithesis tic) on a NEW file but NOT on an existing one", () => {
  // Eleven ", not Y" tics pass ANTITHESIS_THRESHOLD (6) and score 1.0: an error.
  const tics = Array.from({ length: 11 }, (_, i) => `- the ${i}th rule is a habit, not a law`).join("\n") + "\n";

  // Existing file: the tic was already there on main; adding a clean line must pass.
  const existing = mkrepo();
  existing.write("rules.md", tics);
  const base = existing.commit("base with the tic");
  existing.write("rules.md", tics + "\nOne clean line added.\n");
  existing.commit("touch the existing file");
  const ex = existing.gate(["--diff", base, "--code"]);
  assert.equal(ex.code, 0, "a fileLevel hit on an EXISTING file is not the change's doing:\n" + ex.out + ex.err);
  assert.doesNotMatch(ex.out, /fmt:antithesis-tic/, ex.out);

  // New file: the same tics in a file the change creates are in scope → error.
  const fresh = mkrepo();
  fresh.write("placeholder.md", "# Base\n");
  const fbase = fresh.commit("base");
  fresh.write("rules.md", tics);
  fresh.commit("new file with the tic");
  const fr = fresh.gate(["--diff", fbase, "--code"]);
  assert.equal(fr.code, 1, fr.out + fr.err);
  assert.match(fr.out, /fmt:antithesis-tic/, fr.out);
  assert.match(fr.out, /rules\.md/, fr.out);
});

test("--diff --json prints {base, head, files, hits} and exits 1 on errors", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  const base = r.commit("base");
  r.write("a.md", "clean\nI hope this helps!\n");
  r.commit("add slop");
  const res = r.gate(["--diff", base, "--json", "--code"]);
  assert.equal(res.code, 1, res.out + res.err);
  const out = JSON.parse(res.out);
  assert.equal(out.base, base);
  assert.equal(typeof out.head, "string");
  assert.equal(out.files, 1);
  assert.equal(out.hits.length, 1);
  assert.equal(out.hits[0].file, "a.md");
  assert.equal(out.hits[0].rule, "chat:hope-helps");
});

test("--diff reports clean (no changed files) when the change touches nothing slop scans", () => {
  const r = mkrepo();
  r.write("notes.md", "# Notes\n");
  const base = r.commit("base");
  r.write("image.bin", "not a text file slop reads\n");
  r.commit("add a binary-ish file");
  const res = r.gate(["--diff", base, "--code"]);
  assert.equal(res.code, 0, res.out + res.err);
  assert.match(res.out, /no text files changed/, res.out);
});

test("--diff with no changed files and --json prints []", () => {
  const r = mkrepo();
  r.write("notes.md", "# Notes\n");
  const base = r.commit("base");
  r.git(["commit", "-q", "--allow-empty", "-m", "empty commit"]);
  const res = r.gate(["--diff", base, "--json", "--code"]);
  assert.equal(res.code, 0, res.out + res.err);
  assert.deepEqual(JSON.parse(res.out), []);
});

test("--base <ref> and the --diff <base> bare form name the same base", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  const base = r.commit("base");
  r.write("a.md", "clean\nI hope this helps!\n");
  r.commit("add slop");
  for (const args of [["--diff", base, "--code"], ["--diff", "--base", base, "--code"]]) {
    const res = r.gate(args);
    assert.equal(res.code, 1, `${args.join(" ")}:\n${res.out}${res.err}`);
    assert.match(res.out, /chat:hope-helps/, res.out);
  }
  // --diff and --base naming two different bases is refused, not silently one.
  const conflict = r.gate(["--diff", base, "--base", "HEAD~0", "--code"]);
  assert.equal(conflict.code, 2);
  assert.match(conflict.err, /two different bases/);
});

// ---- base resolution from the CI event payload ---------------------------

test("--diff reads the base from a FORGEJO_EVENT_PATH pull_request.base.sha payload", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  const base = r.commit("base");
  r.write("a.md", "clean\nI hope this helps!\n");
  r.commit("add slop");
  const evPath = path.join(r.dir, ".forgejo-event.json");
  r.write(".forgejo-event.json", JSON.stringify({ pull_request: { base: { sha: base } } }));

  const res = r.gate(["--diff", "--code"], { env: { FORGEJO_EVENT_PATH: evPath } });
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /chat:hope-helps/, res.out);
  assert.match(res.out, new RegExp(`in diff ${base.slice(0, 12)}\\.\\.`));
});

test("--diff reads the base from a GITHUB_EVENT_PATH pull_request.base.sha payload", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  const base = r.commit("base");
  r.write("a.md", "clean\nI hope this helps!\n");
  r.commit("add slop");
  const evPath = path.join(r.dir, ".github-event.json");
  r.write(".github-event.json", JSON.stringify({ pull_request: { base: { sha: base } } }));

  const res = r.gate(["--diff", "--code"], { env: { GITHUB_EVENT_PATH: evPath } });
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /chat:hope-helps/, res.out);
});

test("--diff skips an all-zero push before sha and falls through to origin/main", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  const base = r.commit("base");
  r.git(["branch", "-M", "main"]);
  // A local bare origin so origin/main resolves: the gate's last-resort base.
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-gate-origin-"));
  dirs.push(remote);
  spawnSync("git", ["init", "--bare", "-q", remote], { encoding: "utf8" });
  r.git(["remote", "add", "origin", remote]);
  r.git(["push", "-q", "origin", "main"]);
  r.git(["fetch", "-q", "origin"]);
  r.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  r.write("a.md", "clean\nI hope this helps!\n");
  r.commit("add slop");
  const evPath = path.join(r.dir, ".push-event.json");
  // A new-branch push carries an all-zero `before`: it must be skipped, not used.
  r.write(".push-event.json", JSON.stringify({ before: "0".repeat(40) }));

  const res = r.gate(["--diff", "--code"], { env: { FORGEJO_EVENT_PATH: evPath } });
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /chat:hope-helps/, res.out);
  assert.match(res.out, new RegExp(`in diff ${base.slice(0, 12)}\\.\\.`), res.out);
});

// ---- --staged: the pre-commit gate ---------------------------------------

test("--staged exits 1 when a staged file carries an error-level hit, 0 when clean", () => {
  const r = mkrepo();
  r.write("doc.md", "# Doc\n\nClean prose here.\n");
  r.commit("base");

  // Nothing staged: clean (the ordinary scan says there is nothing to scan).
  const none = r.gate(["--staged", "--code"]);
  assert.equal(none.code, 0, none.out + none.err);
  assert.match(none.out, /no text files to scan/, none.out);

  // Stage a file with an error-level hit: the scan is the hook's whole-file one.
  r.write("doc.md", "# Doc\n\nClean prose here.\n\nI hope this helps!\n");
  r.git(["add", "doc.md"]);
  const bad = r.gate(["--staged", "--code"]);
  assert.equal(bad.code, 1, bad.out + bad.err);
  assert.match(bad.out, /^doc\.md$/m, bad.out);
  assert.match(bad.out, /chat:hope-helps/, bad.out);
  assert.match(bad.out, /^1 error · 0 warnings · 0 info in 1 file/m, bad.out);

  // Staging back the clean text leaves nothing staged against HEAD: the gate
  // finds nothing staged for a second reason and passes.
  r.write("doc.md", "# Doc\n\nClean prose here.\n");
  r.git(["add", "doc.md"]);
  const back = r.gate(["--staged", "--code"]);
  assert.equal(back.code, 0, back.out + back.err);
  assert.match(back.out, /no text files to scan/, back.out);

  // A NEW clean staged file is scanned (clean, exit 0).
  r.write("clean.md", "# Clean\n\nNothing to flag here.\n");
  r.git(["add", "clean.md"]);
  const clean = r.gate(["--staged", "--code"]);
  assert.equal(clean.code, 0, clean.out + clean.err);
  assert.match(clean.out, /^clean \u2014 no slop in 1 file$/m, clean.out);
});

test("--staged only scans staged text files: an unstaged edit is not judged", () => {
  const r = mkrepo();
  r.write("doc.md", "# Doc\n\nClean prose here.\n");
  r.commit("base");
  // Worktree carries slop but it is NOT staged: the gate must not see it.
  r.write("doc.md", "# Doc\n\nClean prose here.\n\nI hope this helps!\n");
  r.git(["add", "doc.md"]);
  // Re-commit the clean version so the index holds clean text while the worktree
  // still has the slop line (a staged clean copy, unstaged dirty edit).
  r.git(["commit", "-qm", "clean"]);
  r.write("doc.md", "# Doc\n\nClean prose here.\n\nI hope this helps!\n");
  const res = r.gate(["--staged", "--code"]);
  assert.equal(res.code, 0, res.out + res.err);
  assert.match(res.out, /no text files to scan/, res.out);
});

test("--staged --code catches fmt:multiline-comment in a staged source file", () => {
  const r = mkrepo();
  r.write("src/x.js", "export const x = 1;\n");
  r.commit("base");
  r.write("src/x.js", [
    "// Reconcile the night's takings against the till report.",
    "// List every discrepancy above one unit.",
    "// Explain each discrepancy in a comment on the line.",
    "// File the report with the manager on duty.",
    "// Keep the till report in the safe overnight.",
    "// Post the totals to the accounts spreadsheet.",
    "export const totals = [0];",
  ].join("\n") + "\n");
  r.git(["add", "src/x.js"]);
  const res = r.gate(["--staged", "--code"]);
  assert.equal(res.code, 1, res.out + res.err);
  assert.match(res.out, /fmt:multiline-comment/, res.out);
  assert.match(res.out, /6-line comment block/, res.out);
});

// ---- usage errors: exit 2, never a silent pass ----------------------------

test("--diff with a bad base is a usage error (exit 2), not a pass", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  r.commit("base");
  const res = r.gate(["--diff", "no-such-ref-at-all", "--code"]);
  assert.equal(res.code, 2, res.out + res.err);
  assert.match(res.err, /cannot resolve a merge-base/, res.err);
});

test("usage errors: --staged with --fix, a positional, or --base; --diff with a positional", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  r.commit("base");
  for (const [args, re] of [
    [["--staged", "--fix"], /--staged cannot be combined with --fix/],
    [["--staged", "--all"], /--staged cannot be combined with --all/],
    [["--staged", "a.md"], /--staged takes no paths/],
    [["--staged", "--base", "main"], /--base is a --diff option/],
    [["--diff", "main", "a.md"], /unexpected operand/],
    [["--base", "main"], /--base is a --diff option/],
    [["--bogus"], /unknown argument/],
  ]) {
    const res = r.gate(args);
    assert.equal(res.code, 2, `${args.join(" ")} should be a usage error:\n${res.out}${res.err}`);
    assert.match(res.err, re, `${args.join(" ")}: ${res.err}`);
  }
});

// ---- #74 regression: a glob string is not a comment block ----------------

test("#74 regression: a glob string like \"**/*.ts\" does not trigger fmt:multiline-comment", () => {
  const r = mkrepo();
  r.write("src/x.js", [
    "export const globs = [",
    '  "**/*.ts",',
    '  "**/*.tsx",',
    '  "**/*.md",',
    '  "**/*.yml",',
    "];",
  ].join("\n") + "\n");
  r.commit("base");
  // A new file whose content is the glob array: --code must not read opts around
  // glob strings as a comment run.
  r.write("src/globs.js", [
    "export const globs = [",
    '  "**/*.ts",',
    '  "**/*.tsx",',
    '  "**/*.md",',
    '  "**/*.yml",',
    "];",
  ].join("\n") + "\n");
  r.commit("add glob file");
  const res = r.gate(["--diff", "HEAD~1", "--code"]);
  assert.equal(res.code, 0, res.out + res.err);
  assert.doesNotMatch(res.out, /fmt:multiline-comment/, res.out);
});

// ---- --uck: the scanner a CI checkout names ------------------------------

test("--uck names the kensand-fcli-ucks checkout whose scanner runs; a bad one is exit 2", () => {
  const r = mkrepo();
  r.write("a.md", "clean\n");
  const base = r.commit("base");
  r.write("a.md", "clean\nI hope this helps!\n");
  r.commit("add slop");
  // A copy of this uck (index.js + the test driver) is a valid checkout: the gate
  // is built into the uck, so a CI clone of the same tree is the same scanner.
  const uck = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-gate-uck-"));
  dirs.push(uck);
  fs.mkdirSync(path.join(uck, "slop", "test", "helpers"), { recursive: true });
  fs.copyFileSync(path.join(here, "..", "index.js"), path.join(uck, "slop", "index.js"));
  fs.copyFileSync(cli, path.join(uck, "slop", "test", "helpers", "cli.mjs"));

  const ok = r.gate(["--diff", base, "--code", "--uck", uck]);
  assert.equal(ok.code, 1, ok.out + ok.err);
  assert.match(ok.out, /chat:hope-helps/, ok.out);

  const bad = r.gate(["--diff", base, "--code", "--uck", path.join(r.dir, "no-such-checkout")]);
  assert.equal(bad.code, 2, bad.out + bad.err);
  assert.match(bad.err, /no slop uck at/, bad.err);

  const empty = r.gate(["--diff", base, "--uck", ""]);
  assert.equal(empty.code, 2, empty.out + empty.err);
  assert.match(empty.err, /--uck needs a kensand-fcli-ucks checkout path/, empty.err);
});
