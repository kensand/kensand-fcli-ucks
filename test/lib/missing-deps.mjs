// The loud-missing-dependency contract, in one place.
//
// Why this file exists. The requirement came from the operator in one sentence:
// "wtf. missing deps should be loud". Before it, the same situation (a uck's
// declared dependency absent from its gitignored node_modules) produced four
// DIFFERENT observable behaviours in this repo, measured on a clean checkout:
//
//   fj           exit 1, names the package and `npm install --prefix fj`   <- the good one
//   gh           throws ERR_MODULE_NOT_FOUND: a module PATH, no remedy     <- 823c66e fixed
//                                                                          fj only
//   vaultwarden  exit 0, "all 5 suites passed", 0 tests skipped            <- SILENT
//   web-access   exit 1 but "live.test.mjs: FAILED" for a missing API key,
//                and fake.test.mjs failed with `1 !== 0` for a missing SDK  <- looks
//                                                                          like broken
//                                                                          tests
//
// The last two are the dangerous ones. A missing dependency that exits 0 is
// invisible; a missing dependency reported as a test failure sends someone
// debugging code that is fine. Both are worse than the raw crash, because the
// raw crash at least names a package.
//
// THE CONTRACT — all four, or the change is not done:
//   (a) names the MISSING DEPENDENCY: which package, which uck needs it;
//   (b) names the EXACT FIX COMMAND: `npm install --prefix <uck dir>`;
//   (c) DISTINGUISHES "not installed" from "test is broken", so nobody chases a
//       fake test failure. This is why MISSING below is its own terminal state
//       and never collapses into FAIL;
//   (d) exits NON-ZERO.
//
// A silent pass, a silent skip, or exit 0 with a dependency absent violates it.
// A SKIP is permitted only for a genuinely OPTIONAL capability — live network,
// credentials, or an oracle that is not part of `npm install` — and only when it
// prints the reason AND the fix. A plain uninstalled package that the suite
// imports is never optional: that is MISSING, and it fails.
//
// Deliberately NOT a shared runtime library. This bucket's CI header says the
// ucks are independent with no shared runtime; that constraint is about the ucks
// at run time. This file is dev-only: nothing under <uck>/index.js imports it,
// so shipping a uck never gains a dependency on the repo root.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Does a suite file import a package and then SWALLOW that import's failure?
 *
 * This is the property (c) hole that a dependency precheck cannot see. Measured:
 *
 *   let DEP=null; try { DEP = await import("not-installed"); } catch {}
 *   test("sanity", () => assert.equal(1,1));
 *   $ node --test a.test.mjs   ->  pass 1, fail 0, exit 0
 *
 * Node's runner reports an unrelated passing test as a clean result, so a suite
 * that conditionally imports a dependency and quietly degrades reports GREEN WITH
 * THE DEPENDENCY ABSENT. vaultwarden/test/crypto.test.mjs is exactly this shape
 * today ("these tests skip silently when it is not installed", with
 * `catch { /* reference impl absent *\/ }`), which is why that uck exited 0 on a
 * clean checkout while its cross-implementation check ran zero tests.
 *
 * Only CROSS-BOUNDARY catches are reported. The in-file `if (!NOBLE)` branches that
 * fall back to hardcoded RFC 5869 vectors are legitimate test design, and a naive
 * "any catch near any import" rule would flag every suite in the repo; what is not
 * legitimate is a catch attached to the import statement itself, because that is
 * where "not installed" becomes invisible. Returns line numbers so the finding
 * points at code rather than describing a mood.
 */
export function importCatchBoundaries(file, source = null) {
  const raw = source ?? fs.readFileSync(file, "utf8");

  // Blank out string/template/comment CONTENTS (preserving offsets) so an
  // `import(` living inside a template literal cannot be mistaken for a real one.
  const src = maskLiteralsAndComments(raw);

  const importLines = [];
  const IMPORT_RE = /(?:\bawait\s+)?\bimport\s*\(|\brequire\s*\(/g;
  for (let m; (m = IMPORT_RE.exec(src)); ) importLines.push(src.slice(0, m.index).split("\n").length);

  const hits = [];
  const tryRe = /\btry\s*\{/g;
  for (let m; (m = tryRe.exec(src)); ) {
    const open = m.index + m[0].length - 1;
    const close = matchBrace(src, open);
    if (close < 0) continue;
    const catchM = src.slice(close + 1).match(/^\s*catch\s*(?:\([^)]*\))?\s*\{/);
    if (!catchM) continue;
    const catchOpen = close + 1 + catchM[0].length - 1;
    const catchClose = matchBrace(src, catchOpen);
    if (catchClose < 0) continue;
    if (src.slice(catchOpen + 1, catchClose).trim() !== "") continue; // real handler

    const firstLine = raw.slice(0, m.index).split("\n").length;
    const lastLine = raw.slice(0, close).split("\n").length;
    const catchLine = raw.slice(0, close + 1).split("\n").length;
    for (const line of importLines) {
      if (line > firstLine && line <= lastLine) {
        hits.push({ line, catchLine, text: raw.split("\n")[line - 1].trim().slice(0, 120) });
      }
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

/** Index of the } matching the { at `open`, or -1 if unbalanced. */
function matchBrace(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/**
 * Replace the CONTENTS of strings, template literals and comments with spaces,
 * keeping every character count so offsets and line numbers still line up with the
 * original file. Without this, orca/test's `node -e` scripts (which contain a
 * literal `import(...)` and a literal `catch (e) {}`) read as code and produce
 * false positives — measured, three of them.
 */
function maskLiteralsAndComments(src) {
  const out = src.split("");
  const blank = (from, to) => {
    for (let i = Math.max(from, 0); i < Math.min(to, out.length); i++) if (out[i] !== "\n") out[i] = " ";
  };
  const n = src.length;
  const regexOk = (idx) => {
    for (let j = idx - 1; j >= 0; j--) {
      const c = src[j];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") continue;
      return /[({[,;:=!&|?+\-*%<>~^]/.test(c);
    }
    return true;
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      let j = i; while (j < n && src[j] !== "\n") j++;
      blank(i, j); i = j; continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      let j = i + 2;
      while (j < n - 1 && !(src[j] === "*" && src[j + 1] === "/")) j++;
      blank(i, Math.min(j + 2, n)); i = j + 2; continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        j++;
      }
      blank(i + 1, j - 1);
      // `${ }` inside a template literal IS code; masking it errs toward NOT
      // reporting, which is the safe direction for a lint like this.
      i = j; continue;
    }
    if (c === "/" && regexOk(i)) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "/" && !inClass) { j++; break; }
        else if (src[j] === "\n") break;
        j++;
      }
      i = j; continue;
    }
    i++;
  }
  return out.join("");
}

/**
 * The environment for a nested `node --test` child.
 *
 * NODE_TEST_CONTEXT / NODE_TEST_WORKER_ID are set by Node's own test runner on its
 * children. When a suite spawns ANOTHER `node --test` — which is what every run-all.mjs
 * in this repo does — the grandchild sees those variables, concludes it is already
 * inside a test file, prints
 *
 *   Warning: node:test run() is being called recursively within a test file. skipping
 *   running files.
 *
 * and runs ZERO tests. Measured on Node 26: `# tests` lines emitted = 0, exit code =
 * 0. So the moment these suites run under a parent runner (which is exactly what the
 * root entry point added for issue #17 does, and what CI will do), every uck reports
 * a clean pass having executed nothing. The warning is the only trace, it goes to
 * stderr, and the exit status is a lie in the most dangerous direction.
 *
 * Deleting them is safe: they describe the CURRENT process's relationship to its
 * parent runner, which has no meaning for a deliberately-nested suite run. This is
 * the only place the whole repo is protected, since every runner goes through here.
 */
export function childTestEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of ["NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID", "NODE_TEST_REPORTER"]) delete env[k];
  return env;
}

/**
 * The recursion warning, spelled out so a suite that somehow still emits it can be
 * failed on the words rather than on a count the reader has to trust.
 */
export const RECURSION_WARNING = /run\(\) is being called recursively within a test file/;

/** State of a dependency precheck. MISSING and SKIP are distinct on purpose. */
export const STATE = {
  OK: "ok",
  MISSING: "missing",
  SKIP: "skip",
};

/**
 * The fix command, spelled for the directory that needs it.
 *
 * fj/test/run-all.mjs set the wording and I did not invent a competing one:
 * callers already print `npm install --prefix <dir>`. The only thing added here
 * is that a path which climbs out of the tree is never printed as relative —
 * running the root suite from /tmp would otherwise emit
 * `npm install --prefix ../../home/kenny/…/fj`, which is technically correct and
 * reads like a bug.
 */
export function installHint(uckDir, cwd = process.cwd()) {
  const rel = path.relative(cwd, uckDir);
  const shown = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : uckDir;
  return { shown, command: `npm install --prefix ${shown}` };
}

/**
 * Can Node actually resolve `pkg` from inside `uckDir`?
 *
 * This measures resolution, not the existence of a directory, for the reason fj
 * documented and I re-verified: core's own installer (store.ts installDepsInTree)
 * keys off `existsSync(<uck>/node_modules)`, so a present-but-partial node_modules
 * is left exactly that way. Testing for the package directory would then blame
 * `npm install` for a tree npm has already been asked about. createRequire +
 * resolve walks the real algorithm from the real location.
 *
 * `subpath` is for packages whose "exports" map hides the file the uck imports.
 * fj's SDK is exactly that: its client helper lives at a subpath absent from
 * package.json "exports", so a bare resolve of the package name succeeds while
 * the uck still cannot load. Pass the subpath and the check tests the file that
 * is really imported.
 */
/**
 * Is `pkg` installed for the uck at `uckDir`?
 *
 * Three measurements, because a single one is provably wrong for at least one
 * uck in this repo. Each was measured with the dependency INSTALLED:
 *
 *   createRequire(index.js).resolve(pkg)            fj=FAIL  gh=FAIL  web-access=ok
 *   await import(pkg)      anchored in the uck      fj=ok    gh=ok    web-access=FAIL
 *   resolve(pkg + "/package.json")                  fj=FAIL  gh=FAIL  web-access=ok
 *
 * `import(pkg)` is the most correct "can the code load it" test — and it fails
 * for `pi-web-access`, which is not importable at all: its package.json declares
 * no "exports" and ships only a bin (dist/mcp-cli.js), which web-access/index.js
 * SPAWNS via node_modules/.bin/pi-web-access-mcp. Meanwhile createRequire is
 * CJS-flavoured and chokes on ESM-only packages with no "main"
 * (@llamaduck/forgejo-ts, @octokit/rest), and `pkg/package.json` is legal but
 * unexported for those same two. Any single choice therefore reports an
 * installed uck as missing — worse than the bug being fixed, because it sends
 * someone to npm for no reason and trains them to ignore the message.
 *
 * So: any arm that passes counts. The "declared package.json on disk" arm is
 * still a real measurement (it is only true after a successful install), and the
 * uck's own run() stays the authority on whether it can do its job — it already
 * prints its own loud install hint, which is why a false OK here is recoverable
 * and a false MISSING is not.
 *
 * `subpath` is for a package whose "exports" map hides the file the uck imports
 * (fj's SDK is exactly that). Passing it checks the file that is really imported.
 */
export function isResolved(uckDir, pkg, subpath = null) {
  if (subpath) {
    return fs.existsSync(path.join(uckDir, "node_modules", ...`${pkg}/${subpath}`.split("/")));
  }

  const req = createRequire(path.join(uckDir, "index.js"));
  const pkgDir = path.join(uckDir, "node_modules", ...pkg.split("/"));
  const declaredOnDisk = fs.existsSync(path.join(pkgDir, "package.json"));

  // A bin dependency is satisfied by the executable, not by a module graph.
  try {
    if (declaredOnDisk) {
      const bin = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).bin;
      const names = bin ? (typeof bin === "string" ? [bin] : Object.values(bin)) : [];
      if (names.some((b) => fs.existsSync(path.join(uckDir, "node_modules", ".bin", b)))) return true;
    }
  } catch {
    /* malformed bin field — fall through to the resolution arms */
  }

  for (const spec of [pkg, `${pkg}/package.json`]) {
    try {
      req.resolve(spec);
      return true;
    } catch {
      /* next arm */
    }
  }

  // Can Node load it the way an ESM caller would? Run from a scratch dir OUTSIDE
  // the repo so the probe's own parent chain contains no node_modules, leaving
  // NODE_PATH (the uck's own) as the only path that can succeed. Measured: the
  // same probe written INSIDE a uck still failed for fj/gh with the package
  // installed, so anchoring the file in the uck does not reproduce a
  // uck-relative bare import.
  if (fs.existsSync(pkgDir)) {
    const r = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import(${JSON.stringify(pkg)}).then(()=>process.exit(0),()=>process.exit(3))`],
      {
        cwd: fs.mkdtempSync(path.join(os.tmpdir(), "fcli-resolve-probe-")),
        env: { ...process.env, NODE_PATH: path.join(uckDir, "node_modules") },
        stdio: ["ignore", "ignore", "ignore"],
        timeout: 30000,
      },
    );
    if (r.status === 0) return true;
  }

  return declaredOnDisk;
}

/**
 * Read the dependency names a uck declares, so a precheck cannot drift from
 * package.json. A hardcoded list goes stale the first time someone adds a dep,
 * and it goes stale silently: the guard keeps passing over a package it never
 * heard of. Passing `declared` explicitly overrides this and is for tests only.
 */
export function declaredDeps(uckDir) {
  const file = path.join(uckDir, "package.json");
  if (!fs.existsSync(file)) return [];
  try {
    const p = JSON.parse(fs.readFileSync(file, "utf8"));
    return Object.keys(p.dependencies || {});
  } catch {
    return [];
  }
}

/**
 * Precheck one uck's declared dependencies.
 *
 * Returns { state, missing, hint, declared, reason } where state is OK or
 * MISSING. Callers print `formatPrecheck()` and exit non-zero.
 *
 * `optional` names packages that are genuinely optional and therefore allowed to
 * skip; each must be listed with its reason in optionalReasons. Optional deps are
 * reported as SKIP, never MISSING, so the root summary can tell "this box cannot
 * check that" apart from "this install is broken".
 */
export function precheckDeps({ uck, uckDir, declared, optional = [], optionalReasons = {}, forceMissing = false }) {
  // `?? []` would turn an explicit empty array into "read package.json", so the
  // two states are tested separately: undefined = infer, [] = genuinely none.
  const pkgs = declared === undefined ? declaredDeps(uckDir) : declared;
  if (declared !== undefined) {
    const missingFromPkg = declared.filter((d) => !pkgs.includes(d));
    if (missingFromPkg.length) {
      throw new Error(
        `${uck}: precheckDeps was told to check ${JSON.stringify(declared)} but package.json does not declare ${JSON.stringify(missingFromPkg)}. A hardcoded list that disagrees with package.json is a guard that passes on a package it never checked.`,
      );
    }
  }
  const optionalSet = new Set(optional);
  const hint = installHint(uckDir);
  const missing = [];
  const skipped = [];
  for (const pkg of pkgs) {
    if (!forceMissing && isResolved(uckDir, pkg)) {
      continue;
    }
    if (optionalSet.has(pkg)) {
      skipped.push({ pkg, reason: optionalReasons[pkg] || "declared optional" });
    } else {
      missing.push(pkg);
    }
  }
  return {
    uck,
    uckDir,
    declared: pkgs,
    missing,
    skipped,
    hint,
    state: missing.length ? STATE.MISSING : skipped.length ? STATE.SKIP : STATE.OK,
  };
}

/**
 * The block a runner prints when a REQUIRED dependency is absent.
 *
 * Order matters for the human: what is missing, that this is not a code problem,
 * then the command — so the command is the last thing on screen and the thing
 * they copy. fj's existing wording is preserved; `ran no suites; exit 1` closes
 * it, because the number of suites that ran is the fact a reader is there for.
 */
export function formatPrecheck({ uck, hint, missing, extra = [] }) {
  const names = missing.map((m) => `'${m}'`).join(", ");
  const plural = missing.length > 1 ? "are" : "is";
  return (
    `${uck}: ${names} ${plural} not installed for this uck, so the suites that import ` +
    `${missing.length > 1 ? "them" : "it"} cannot run.\n` +
    `      This is an install gap, not a test failure.\n\n` +
    `  fix: ${hint.command}\n` +
    `       (or: cd ${hint.shown} && npm install)\n\n` +
    (extra.length ? extra.map((l) => `  ${l}`).join("\n") + "\n" : "") +
    `  deps are per-uck and gitignored, so a bare \`git clone\` never has them;\n` +
    `  f installs them itself when it populates a store bucket (core's\n` +
    `  installDepsInTree), which is why \`f ${uck}\` works where this suite does not.\n` +
    `  ran no suites; exit 1\n`
  );
}

/**
 * The block for an OPTIONAL capability that could not run.
 *
 * Longer than a pass line on purpose. e2e suites here reach a real vault or the
 * public internet, and a machine with no credentials must be able to go green on
 * what it *can* check — but only if the thing it did not check is impossible to
 * miss. A SKIP that is shorter than the pass it replaces is a silent skip with
 * extra words, so this prints the capability, the reason, and the remedy.
 */
export function formatSkip({ uck, label, reason, fix = null }) {
  return (
    `${uck}: SKIPPED — ${label}\n` +
    `      reason: ${reason}\n` +
    (fix ? `      fix: ${fix}\n` : "") +
    `      THIS SUITE RAN ZERO TESTS. A green run that excludes it proves\n` +
    `      nothing about the capability above.\n`
  );
}

/**
 * Can this box reach the npm registry? Used before a bounded bootstrap install,
 * so a sandbox with no egress says "install it" rather than appearing broken.
 */
export function registryReachable(timeoutMs = 12000) {
  const r = spawnSync(
    process.execPath,
    ["-e", "fetch('https://registry.npmjs.org/-/ping',{signal:AbortSignal.timeout(9000)}).then(r=>process.exit(r.ok?0:4),()=>process.exit(5))"],
    { stdio: ["ignore", "ignore", "pipe"], timeout: timeoutMs },
  );
  return r.status === 0;
}

/**
 * Try to install a uck's deps once, quietly, and report whether the package
 * resolved afterwards.
 *
 * This exists because the four-property contract is unprovable without deps
 * installed: property (c) — "distinguishes not-installed from a broken test" —
 * only has meaning when a suite can also be run WITH the dependency. In a bare
 * clone the answer is always MISSING and the guard never exercises its other
 * branch, which is a test that passes without testing anything.
 *
 * It is a bootstrap, not a hidden requirement: bounded, never fatal, and the
 * caller must print what it did. If it fails, the honest outcome is MISSING with
 * the manual command — never a skip dressed as a pass.
 */
export function tryInstall({ uckDir, timeoutMs = 240000 }) {
  const r = spawnSync(
    "npm",
    ["install", "--prefix", uckDir, "--no-audit", "--no-fund", "--loglevel=error"],
    { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs },
  );
  return { ok: r.status === 0, detail: (r.stderr?.toString() || r.stdout?.toString() || "").slice(0, 400) };
}

/**
 * Parse Node's TAP output far enough to know what really ran.
 *
 * Why parse at all: a per-file "ok" line is not acceptance for a runner that can
 * also go quiet. fj's runner already refuses a suite that exits 0 without
 * printing `# tests N`, because that is the shape a swallowed test file has.
 * Extended here for the same reason: `# skipped 0` on a suite whose optional
 * dependency is absent would otherwise be reported as a clean pass.
 *
 * Returns null when no `# tests` line exists — callers treat that as a failure,
 * never as zero tests passed.
 */
/**
 * Parse Node's TAP output far enough to know what really ran.
 *
 * Why parse at all: a per-file "ok" line is not acceptance for a runner that can
 * also go quiet. fj's runner tried to enforce that with /^# tests \d+/m and
 * silently FAILED TO, measured: Node's spec reporter prints `# tests 3` WITH A
 * SPACE, so the intended check ("this suite accounted for its tests") matched a
 * shape it never meant to match, and a hypothetical `# tests3` would satisfy it
 * too. The fix is not to forbid the space — that is the format Node actually
 * emits — it is to accept a count only from a real summary line and to require
 * exactly one summary per suite.
 *
 * Returns null when the suite printed no test-count summary at all, or more than
 * one, either of which means the runner cannot account for what ran. Callers treat
 * null as a FAILURE, never as zero tests passed.
 */
/**
 * Parse Node's TAP output far enough to know what really ran.
 *
 * Why parse at all: a per-file "ok" line is not acceptance for a runner that can
 * also go quiet. fj's runner tried to enforce that with /^# tests \d+/m and
 * silently FAILED TO, measured: Node's spec reporter prints `# tests 3` WITH A
 * SPACE, so the intended check ("this suite accounted for its tests") matched a
 * shape it never meant to match, and a hypothetical `# tests3` would satisfy it
 * too. The fix is not to forbid the space — that is the format Node actually
 * emits — it is to accept a count only from a real summary line and to require
 * exactly one summary per suite.
 *
 * Returns null when the suite printed no test-count summary at all, or more than
 * one, either of which means the runner cannot account for what ran. Callers treat
 * null as a FAILURE, never as zero tests passed.
 */
export function parseTap(text) {
  // Node's test-reporter=tap summary block: `# tests 7`, `# pass 5`, …
  const summary = (key) => text.match(new RegExp(`^#\\s+${key}\\s+(\\d+)$`, "gm")) ?? [];
  const counts = summary("tests");
  if (counts.length !== 1) return null;
  const num = (key) => {
    const m = text.match(new RegExp(`^#\\s+${key}\\s+(\\d+)$`, "m"));
    return m ? Number(m[1]) : null;
  };
  const tests = Number(counts[0].match(/(\d+)/)[1]);
  const pass = num("pass");
  const fail = num("fail");
  if (pass === null || fail === null) return null; // no accounting, no pass
  return {
    tests,
    pass,
    fail,
    skipped: num("skipped") ?? 0,
    todo: num("todo") ?? 0,
    cancelled: num("cancelled") ?? 0,
  };
}

/**
 * A suite-level tally a hand-rolled runner prints for itself.
 *
 * Node runs each test FILE in a child process, so a file that counts its own
 * "rungs" and reports `# 11 passed, 0 failed, 54 skipped of 65` is invisible to the
 * outer TAP: measured, the outer block said `# tests 1 / # skipped 0` for exactly
 * that file. Exit 0 there would be a false green, because 54 checks never ran.
 *
 * Deliberately a DELIMITED marker rather than a grep-able sentence. This repo has been
 * burned twice by a loose pattern matching prose in a comment (fj's /^# tests \d+/,
 * and an indexOf ordering check satisfied by a comment), so the contract is a token
 * only this file emits, parsed by splitting fields — not a regex over arbitrary output.
 * A suite opts in by printing formatRungTally(); nothing here guesses.
 *
 * Two things about its spelling are measured, not stylistic:
 *   - It must NOT start with "#". A test file's own stdout is re-emitted through Node's
 *     TAP reporter, which ESCAPES a leading hash: printing `##FCLI_RUNGS …` appeared in
 *     the parent's output as `# \#\#FCLI_RUNGS …` and a prefix test silently missed it.
 *     A bare `FCLI_RUNGS` was chosen so the token is identical escaped or not.
 *   - A line containing it may not contain a leading "#", because parseTap() requires
 *     exactly one `# tests N` summary and would return null (=> UNRUNNABLE) otherwise.
 *     That makes the token safe to print from inside a TAP suite, verified by the
 *     positive control in test/incomplete-suite.test.mjs.
 */
export const RUNG_TALLY_TOKEN = "FCLI_RUNGS";

/** The one line a suite with internal rungs must print as its last word. */
export function formatRungTally({ pass, fail, skipped }) {
  return `${RUNG_TALLY_TOKEN} passed=${pass} failed=${fail} skipped=${skipped}\n`;
}

/**
 * Read that marker. Returns null when the suite did not emit one (the normal case:
 * most suites have no internal rungs). Malformed or duplicated markers return an
 * `invalid` shape, so a suite cannot escape the check by printing the line twice or
 * half of it.
 */
export function parseRungTally(text) {
  const lines = text.split("\n").filter((l) => l.includes(RUNG_TALLY_TOKEN));
  if (!lines.length) return null;
  if (lines.length !== 1) return { invalid: `emitted ${lines.length} ${RUNG_TALLY_TOKEN} lines; exactly one is allowed` };
  const fields = {};
  for (const part of lines[0].slice(lines[0].indexOf(RUNG_TALLY_TOKEN) + RUNG_TALLY_TOKEN.length).trim().split(/\s+/)) {
    const [k, v] = part.split("=");
    fields[k] = v;
  }
  const nums = ["passed", "failed", "skipped"].map((k) => (/^\d+$/.test(fields[k] ?? "") ? Number(fields[k]) : null));
  if (nums.some((n) => n === null)) return { invalid: `unparseable ${RUNG_TALLY_TOKEN} line: ${lines[0]}` };
  const [passed, failed, skipped] = nums;
  return { passed, failed, skipped, incomplete: skipped > 0, ok: failed === 0 && skipped === 0 };
}
