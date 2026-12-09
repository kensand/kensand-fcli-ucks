// gh's missing dependency must name the install command, not a module path.
//
// This is the shape 823c66e established for fj, applied to the uck that was still
// doing it wrong. Measured on this box with gh/node_modules moved away, BEFORE the
// try/catch in octokitCtor() existed:
//
//   f gh whoami -> THREW Error: Cannot find package '@octokit/rest' imported from
//                  /abs/path/gh/index.js          (an error object, no remedy)
//
// The package name appears in that string by accident. Nothing in it tells the
// operator what to do, and the sibling form — `Cannot find module '<path>'`, which
// means the package IS installed and a file inside it is not — looks nearly identical
// while `npm install --prefix` cannot fix it. Distinguishing those two is the whole
// point, and it is why there are two tests below rather than one.
//
// Why it spawns a copy instead of just deleting node_modules: the state under test is
// "this index.js has no node_modules beside it", which must not be simulated by
// mutating a real install that other suites and the operator's own `f gh` depend on.
// Same temp-dir shape as fj/test/missing-deps.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const UCK = path.join(here, "..");
const RAW_TRACE = /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package|Error: /;

function runUck(dir, userArgs) {
  const url = pathToFileURL(path.join(dir, "index.js")).href;
  const code = `
    import { register } from ${JSON.stringify(url)};
    const uck = register({ registry: {}, self: "gh", ucks: {} });
    try {
      const c = await uck.run([], { _: ${JSON.stringify(userArgs)} }, { registry: {} });
      process.exit(typeof c === "number" ? c : 0);
    } catch (e) {
      process.stderr.write("UNCAUGHT " + (e && e.message) + "\\n");
      process.exit(2);
    }
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (status) => resolve({ status, out, err }));
  });
}

function uckWithoutDeps(tag) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `f-gh-noinstall-${tag}-`));
  const dst = path.join(dir, "gh");
  mkdirSync(dst, { recursive: true });
  cpSync(path.join(UCK, "index.js"), path.join(dst, "index.js"));
  cpSync(path.join(UCK, "package.json"), path.join(dst, "package.json"));
  // Asserted at dst, not at dir: Node walks <dst>/node_modules then <dir>/node_modules,
  // so a stub placed only in dir would make "this uck has no deps" false. The broken-
  // install test below writes its stub at dst for exactly that reason.
  assert.ok(!existsSync(path.join(dst, "node_modules")), `fixture must have no node_modules: ${dst}`);
  assert.ok(!existsSync(path.join(dir, "node_modules")), `parent dir must have no node_modules either: ${dir}`);
  return { dir, dst };
}

test("an uninstalled @octokit/rest names the install command and exits non-zero", async () => {
  const { dir, dst } = uckWithoutDeps("missing");
  try {
    const r = await runUck(dst, ["whoami"]);
    // (d) non-zero.
    assert.equal(r.status, 1, `expected a refusal, got exit ${r.status}; stdout: ${r.out.slice(0, 200)}`);
    // (a) names the package.
    assert.match(r.err, /@octokit\/rest/, `must name the dependency:\n${r.err}`);
    // (b) names the fix command, pointing at THIS uck.
    assert.match(r.err, /npm install --prefix \S*gh/, `must name the install command for gh:\n${r.err}`);
    // (c) says this is an install gap and not a code bug, by saying plainly it is not
    // installed. A raw stack trace would say neither.
    assert.match(r.err, /is not installed for this uck/, `must call it an install gap:\n${r.err}`);
    // …and must NOT hand back the module path it measured.
    assert.doesNotMatch(r.err, RAW_TRACE, `must not surface a raw module path or throw:\n${r.err}`);
    assert.equal(r.out.trim(), "", `must print no results:\n${r.out.slice(0, 200)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("register() works with no deps, so CI's contract step still passes", async () => {
  // CI imports every uck's index.js on a clean checkout to assert register() exposes
  // {name, desc, run}. Importing must therefore stay dependency-free: the octokit check
  // belongs in run(), not at module load. If that split breaks, the register() step goes
  // red for a reason unrelated to the code under review.
  const { dir, dst } = uckWithoutDeps("register");
  try {
    const r = await runUck(dst, ["help"]);
    assert.doesNotMatch(
      r.err,
      /is not installed for this uck/,
      `help must not require the dependency:\n${r.err}`,
    );
    // Measured, not assumed: usage() is implemented with err(), which writes to STDERR
    // and calls process.exit(1). So usage arrives on stderr with exit 1 — my first draft
    // of this assertion demanded non-empty stdout / exit 0 and was simply wrong about the
    // uck. Assert the usage text wherever the uck chooses to print it, and assert the
    // thing that actually matters here: that it is usage, not an install refusal.
    const printed = r.out + r.err;
    assert.match(printed, /usage: f gh <cmd>/, `help must print the usage block (exit ${r.status}):\n${printed.slice(0, 300)}`);
    assert.doesNotMatch(printed, /Cannot find package|ERR_MODULE_NOT_FOUND/, `help must never reach the import:\n${printed.slice(0, 300)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an install that is PRESENT BUT BROKEN is not blamed on a missing dependency", async () => {
  // The other half of (c), and the reason the two error forms are separated in
  // index.js. Here @octokit/rest is on disk and its package.json points at a file that
  // is not there. Node reports `Cannot find module '<path>'`, not `Cannot find package`.
  // A guard that prints "not installed, run npm install" here is lying: the package IS
  // installed, and `npm install --prefix` will not resurrect a renamed file, so the
  // operator follows correct-looking advice into a dead end.
  const dir = mkdtempSync(path.join(os.tmpdir(), "f-gh-partial-"));
  const dst = path.join(dir, "gh");
  try {
    mkdirSync(dst, { recursive: true });
    cpSync(path.join(UCK, "index.js"), path.join(dst, "index.js"));
    cpSync(path.join(UCK, "package.json"), path.join(dst, "package.json"));
    const stub = path.join(dst, "node_modules", "@octokit", "rest");
    mkdirSync(stub, { recursive: true });
    writeFileSync(
      path.join(stub, "package.json"),
      JSON.stringify({
        name: "@octokit/rest",
        version: "22.0.0",
        type: "module",
        main: "./dist/definitely-not-here.js",
        exports: { ".": { import: "./dist/definitely-not-here.js" } },
      }),
    );
    // The premise of THIS test, asserted rather than assumed. The stub is installed
    // beside dst/index.js (so it is the tree Node actually walks) and its package.json
    // points at a file that does not exist. Without the two checks below this fixture
    // could silently degrade into "no node_modules at all" — which is test 1's state,
    // not this one — and the test would still pass while proving nothing about a
    // partial install. Measured on the previous version of this file: the stub was
    // written at dir/node_modules while index.js sat in dir/gh/, so nothing resolved
    // from it and the suite only ever exercised the fully-absent path.
    assert.ok(existsSync(path.join(stub, "package.json")), "broken stub must be ON DISK");
    assert.ok(
      !existsSync(path.join(stub, "dist", "definitely-not-here.js")),
      "the file its package.json points at must genuinely be absent, or this is not a broken install",
    );

    const r = await runUck(dst, ["whoami"]);
    assert.equal(r.status, 1, `a broken install must still be a refusal, got ${r.status}`);
    assert.match(r.err, /incomplete/, "must call the install incomplete", );
    assert.doesNotMatch(
      r.err,
      /is not installed for this uck/,
      `the package IS installed here; blaming the install is a lie:\n${r.err}`,
    );
    assert.match(
      r.err,
      /NOT a missing dependency|cannot restore a renamed file/,
      `must say npm install would not fix this:\n${r.err}`,
    );
    assert.doesNotMatch(r.err, /Cannot find module|ERR_MODULE_NOT_FOUND/, `must explain, not dump:\n${r.err}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
