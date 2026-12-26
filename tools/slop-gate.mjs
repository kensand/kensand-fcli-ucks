#!/usr/bin/env node
// f slop gate: fail when the lines a change ADDS carry error-level slop. Runs
// slop/test/helpers/cli.mjs (this repo's uck) and keeps hits on added lines only.

// Usage: node tools/slop-gate.mjs [--uck <checkout>] [--code] [--base <ref>]
//   [--fail-at 0.7] [--warn-at 0.3] [--json]. Exit: 0 clean, 1 error hit, 2 usage.

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// slop's own two extension lists (slop/index.js TEXT_SRC / CODE_SRC).
const TEXT_SRC = /\.(?:md|markdown|txt|rst|org|adoc)$/i;
const CODE_SRC = /\.(?:js|ts|tsx|jsx|mjs|cjs|py|go|rs|c|h|rb|sh|zsh|yaml|yml)$/i;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_UCK = path.dirname(HERE);

const USAGE =
  "usage: node tools/slop-gate.mjs [--uck <kensand-fcli-ucks checkout>] [--code]\n" +
  "         [--base <ref>] [--fail-at 0.7] [--warn-at 0.3] [--json]\n";

function fail(msg, code = 2) {
  process.stderr.write("slop-gate: " + msg + "\n");
  process.exit(code);
}

function git(args, opts = {}) {
  return execFileSync("git", ["-c", "core.quotepath=off", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}
const gitTrim = (args) => git(args).trim();

// The ref judged against: --base wins, then the CI payload in GITHUB_EVENT_PATH
// (pull_request nests base.sha, a push has before), then origin/main. Zero shas skip.
function resolveBase(baseFlag) {
  if (baseFlag) return baseFlag;
  const evPath = process.env.GITHUB_EVENT_PATH;
  if (evPath && existsSync(evPath)) {
    try {
      const ev = JSON.parse(readFileSync(evPath, "utf8"));
      const pr = ev && typeof ev.pull_request === "object" && ev.pull_request ? ev.pull_request : {};
      const b = pr.base && typeof pr.base === "object" ? pr.base.sha : null;
      for (const cand of [b, ev && ev.before, ev && ev.base_sha]) {
        if (typeof cand === "string" && cand.trim() && !/^0+$/.test(cand.trim())) return cand.trim();
      }
    } catch {
      /* fall through to origin */
    }
  }
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    try {
      return gitTrim(["rev-parse", "--verify", ref + "^{commit}"]);
    } catch {
      /* try the next */
    }
  }
  fail("no base ref to diff against (pass --base)");
}

function parseArgs(argv) {
  const opt = { uck: null, base: null, code: false, failAt: 0.7, warnAt: 0.3, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--uck") opt.uck = argv[++i];
    else if (a === "--base") opt.base = argv[++i];
    else if (a === "--code") opt.code = true;
    else if (a === "--fail-at") opt.failAt = Number(argv[++i]);
    else if (a === "--warn-at") opt.warnAt = Number(argv[++i]);
    else if (a === "--json") opt.json = true;
    else if (a === "-h" || a === "--help") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else fail(`unknown argument: ${a}\n${USAGE}`);
  }
  if (!Number.isFinite(opt.failAt) || !Number.isFinite(opt.warnAt) || opt.warnAt > opt.failAt) {
    fail("--warn-at/--fail-at must be numbers with warn-at <= fail-at");
  }
  return opt;
}

// Files the diff adds, copies or modifies (deletions are not scanned).
function changedFiles(mergeBase, code) {
  const extOk = (f) => TEXT_SRC.test(f) || (code && CODE_SRC.test(f));
  return gitTrim(["diff", "--name-only", "--diff-filter=ACMR", mergeBase, "HEAD"])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter(extOk);
}

// Added line numbers per file, from the same diff: "+++ b/<path>" starts a file
// section, "@@ -a,b +c,d @@" is a hunk in the new file (d defaults to 1).
function addedLines(mergeBase, files) {
  const added = new Map();
  let cur = null;
  const diff = git(["diff", "--unified=0", "--no-color", "--diff-filter=ACMR", mergeBase, "HEAD", "--", ...files]);
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).replace(/^b\//, "").replace(/\t$/, "");
      cur = p === "/dev/null" ? null : p;
      if (cur && !added.has(cur)) added.set(cur, new Set());
      continue;
    }
    if (!cur) continue;
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    const set = added.get(cur);
    for (let n = start; n < start + count; n++) set.add(n);
  }
  return added;
}

// A file-level hit counts only for a file that is NEW: an existing file can
// already carry the rule's threshold on main before the change touches it.
function isNewFile(mergeBase, file) {
  try {
    git(["cat-file", "-e", `${mergeBase}:${file}`], { stdio: ["ignore", "ignore", "ignore"] });
    return false;
  } catch {
    return true;
  }
}

// Run the uck through its own test driver: --json returns one object per file with
// hits (line, rule, text, action, severity, level); exit 1 is its hits-found verdict.
function scan(slopCli, code, files) {
  const tmp = mkdtempSync(path.join(tmpdir(), "slop-gate-"));
  const outFile = path.join(tmp, "slop.json");
  try {
    const fd = openSync(outFile, "w");
    try {
      execFileSync(process.execPath, [slopCli, "--json", ...(code ? ["--code"] : []), "--", ...files], {
        encoding: "utf8",
        stdio: ["ignore", fd, "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (e) {
      // status 1 is the uck's "hits found" verdict; anything else, or a driver
      // that wrote nothing, is a broken gate and must not read as a pass.
      if (e.status !== 1) fail(`slop driver failed (exit ${e.status}): ${String(e.stderr || e.message).split("\n")[0]}`);
    } finally {
      closeSync(fd);
    }
    const raw = readFileSync(outFile, "utf8");
    try {
      return JSON.parse(raw);
    } catch {
      fail(`slop driver did not print JSON: ${raw.slice(0, 200)}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// A hit is in scope when its line is one the diff added. fmt:multiline-comment
// is reported at the block's first line with its length, so any added line counts.
function hitInScope(h, lines, fresh) {
  if (h.fileLevel) return fresh;
  if (h.rule === "fmt:multiline-comment") {
    const m = /^(\d+)-line comment block$/.exec(h.text || "");
    const n = m ? Number(m[1]) : 1;
    for (let k = h.line; k < h.line + n; k++) if (lines.has(k)) return true;
    return false;
  }
  return lines.has(h.line);
}

function inScopeHits(results, added, mergeBase) {
  const out = [];
  for (const r of results) {
    const lines = added.get(r.name);
    if (!lines) continue;
    const fresh = isNewFile(mergeBase, r.name);
    for (const h of r.hits || []) {
      if (hitInScope(h, lines, fresh)) out.push({ file: r.name, ...h });
    }
  }
  return out;
}

function report(hits, changed, mergeBase, head, failAt, warnAt, asJson, base) {
  const sevOf = (h) => (typeof h.severity === "number" ? h.severity : 1);
  const errors = hits.filter((h) => sevOf(h) >= failAt);
  const warnings = hits.filter((h) => sevOf(h) >= warnAt && sevOf(h) < failAt);
  if (asJson) {
    process.stdout.write(JSON.stringify({ base, head, files: changed.length, hits }, null, 1) + "\n");
    process.exitCode = errors.length ? 1 : 0;
    return;
  }
  for (const h of hits) {
    const sev = sevOf(h);
    const lvl = sev >= failAt ? "error" : sev >= warnAt ? "warning" : "info";
    const where = h.fileLevel ? "-" : String(h.line);
    process.stdout.write(`${h.file}\n  ${where.padStart(4)}  ${h.rule}  [${lvl} ${sev.toFixed(2)}]  "${h.text}"\n`);
  }
  const nfiles = new Set(hits.map((h) => h.file)).size;
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  process.stdout.write(
    `slop-gate: ${plural(errors.length, "error")} · ${plural(warnings.length, "warning")}` +
      ` on added lines (${plural(nfiles, "file")}, ${plural(changed.length, "text file")}` +
      ` in diff ${mergeBase.slice(0, 12)}..${head}, fail-at ${failAt})\n`
  );
  // exitCode, not exit(): stdout to a pipe is async, and process.exit() drops
  // what has not been flushed (the same 65,536-byte cut the uck hits).
  process.exitCode = errors.length ? 1 : 0;
}

function main() {
  const opt = parseArgs(process.argv.slice(2));
  // Resolved before the chdir below: a relative --uck is relative to where the
  // caller stood, not to the repo root.
  const slopCli = path.resolve(opt.uck || DEFAULT_UCK, "slop", "test", "helpers", "cli.mjs");
  if (!existsSync(slopCli)) {
    fail(`no slop uck at ${slopCli}: pass --uck pointing at a kensand-fcli-ucks checkout`);
  }
  const base = resolveBase(opt.base);

  let mergeBase;
  try {
    mergeBase = gitTrim(["merge-base", base, "HEAD"]);
  } catch {
    // The base object may be missing in a shallow checkout: fetch it once and
    // retry, loudly (a gate on the wrong base is worse than a red).
    try {
      git(["fetch", "--quiet", "--no-tags", "origin", base], { stdio: ["ignore", "ignore", "pipe"] });
      mergeBase = gitTrim(["merge-base", "FETCH_HEAD", "HEAD"]);
    } catch (e) {
      fail(`cannot resolve a merge-base between ${base} and HEAD: ${String(e.message).split("\n")[0]}`);
    }
  }

  process.chdir(gitTrim(["rev-parse", "--show-toplevel"]));
  const head = gitTrim(["rev-parse", "--short", "HEAD"]);
  // The merge-base..HEAD range judges a change by its own commits, not by
  // what landed on main meanwhile.
  const changed = changedFiles(mergeBase, opt.code);
  if (!changed.length) {
    if (opt.json) process.stdout.write("[]\n");
    else process.stdout.write(`slop-gate: no text files changed between ${mergeBase.slice(0, 12)} and ${head}\n`);
    return;
  }
  const added = addedLines(mergeBase, changed);
  const hits = inScopeHits(scan(slopCli, opt.code, changed), added, mergeBase);
  report(hits, changed, mergeBase, head, opt.failAt, opt.warnAt, opt.json, base);
}

main();
