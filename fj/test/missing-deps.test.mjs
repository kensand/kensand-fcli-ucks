// A missing dependency must be REPORTED, not wrapped in a module path.
//
// Why this file is separate and why it spawns: the state it tests cannot be
// simulated in-process without lying. fj's SDK path is derived from
// import.meta.url, so "no installed deps" means "index.js living somewhere with
// no node_modules" — which is exactly what a bare `git clone` is, and is what
// the copy into a temp dir reproduces. (web-access/test/fake.test.mjs
// "a missing dependency says how to install it, and never silently borrows one"
// is the precedent for this shape and for the temp-dir copy; the two ucks now
// report the same way.)
//
// What was measured in a bare clone of main BEFORE the fix, per command:
//   f fj version   -> exit 1, "f: Cannot find module
//                     '<abs>/fj/node_modules/@llamaduck/forgejo-ts/dist/index.mjs'"
//   node fj/index.js version
//                  -> exit 0, NO OUTPUT AT ALL
// Both came from the same uncaught ERR_MODULE_NOT_FOUND. The second one is the
// reason this suite exists: a command that prints nothing and reports success is
// the failure mode no one looks for. It is fixed here rather than by adding a
// CLI dispatcher, because `node <uck>/index.js <cmd>` was never the entry point
// (core strips the uck name and calls register().run()), so a bare invocation
// has no argv contract to honour — but it must never look like a pass.
//
// A copy of index.js alone has no package.json next to it, so Node would resolve
// it as CommonJS and die with a different error (core writes that marker itself;
// see ensureModuleMarkers). Both files are therefore copied, like web-access does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const UCK = path.join(here, "..");

/**
 * Run the uck's real entry point with cwd = dir, which has no node_modules.
 * Mirrors core's call: cli.ts does `const [name, ...rest] = argv` then
 * uck.run(rest, …), so argv[0] is the first ARGUMENT, not the uck name.
 */
function runUckWithoutDeps(dir, userArgs) {
  const url = pathToFileURL(path.join(dir, "index.js")).href;
  const code = `
    import { register } from ${JSON.stringify(url)};
    const uck = register(null);
    await uck.run(${JSON.stringify(userArgs)}, { _: ${JSON.stringify(userArgs)} }, { registry: {} });
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (status) => resolve({ status, out, err }));
  });
}

/** Copy the uck's tracked files into a dir with no node_modules. */
async function uckWithoutDeps(tag) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `f-fj-noinstall-${tag}-`));
  cpSync(path.join(UCK, "index.js"), path.join(dir, "index.js"));
  cpSync(path.join(UCK, "package.json"), path.join(dir, "package.json"));
  // Belt against the other false green: if a previous run or a hoisted install
  // left a resolvable package here, the test below would be asserting the
  // happy path while claiming to assert the missing one.
  assert.ok(
    !existsSync(path.join(dir, "node_modules")),
    `the temp tree must have no node_modules: ${dir}`,
  );
  return dir;
}

/**
 * The remedy, or nothing — never a module path.
 *
 * Asserting the install command AND the absence of "Cannot find module" is what
 * makes this a guard rather than a description: the pre-fix output technically
 * mentioned node_modules (inside the path) while telling the caller nothing they
 * could type.
 */
const REMEDY = /npm install --prefix \S/;
const RAW_TRACE = /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package/;

test("an uninstalled SDK names the install command and exits non-zero (no raw module path)", async () => {
  const dir = await uckWithoutDeps("version");
  try {
    // --url is required to reach the SDK: resolveBaseUrl() runs first and this
    // temp dir is not a git clone, so without it the honest answer is "no base
    // url" and the SDK is never touched. Naming the instance is the shortest
    // legitimate path to the code under test.
    const r = await runUckWithoutDeps(dir, ["version", "--url", "http://127.0.0.1:9"]);
    assert.equal(r.status, 1, `expected a refusal, got exit ${r.status}; stdout: ${r.out.slice(0, 200)}`);
    // The VALUE is what must be present (an install command + the package name),
    // not a specific path spelling: the uck prints `--prefix <path-relative-to-cwd>`
    // and web-access deliberately lets that collapse to `.` when cwd is the uck
    // dir. Requiring the literal "fj" there would assert a string, not the remedy.
    assert.match(r.err, REMEDY, `must name an install command:\n${r.err}`);
    assert.match(r.err, /@llamaduck\/forgejo-ts/, `must name the SDK:\n${r.err}`);
    assert.doesNotMatch(r.err, RAW_TRACE, `must not hand back a module path:\n${r.err}`);
    assert.equal(r.out.trim(), "", `must print no results:\n${r.out.slice(0, 200)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loading the uck with no deps installed cannot masquerade as a working command", async () => {
  // register() itself must still SUCCEED with no deps (CI's register() contract
  // step imports index.js on a clean checkout precisely to prove that), so the
  // dependency check is deferred to run(), not module load. That split is the
  // contract: import/register = structural, run() = "I cannot answer anything
  // without the SDK", and never a silent success.
  const dir = await uckWithoutDeps("register");
  try {
    // (a) register() must work and expose the contract even with no node_modules.
    const reg = await new Promise((resolve) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", `
        import { register } from ${JSON.stringify(pathToFileURL(path.join(dir, "index.js")).href)};
        const u = register(null);
        process.stdout.write(JSON.stringify({ name: u.name, run: typeof u.run }));
      `], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", (s) => resolve({ s, o }));
    });
    assert.equal(reg.s, 0, `register() must not need deps:\n${reg.o}`);
    assert.match(reg.o, /"name":"fj"/, "register() contract broken without deps");

    // (b) the moment a command actually runs, it names the remedy instead of
    //     going silent (the pre-fix exit 0 / empty-output lie).
    const r = await runUckWithoutDeps(dir, ["version", "--url", "http://127.0.0.1:9"]);
    assert.ok(
      r.status !== 0 || r.out.trim() !== "",
      "run() with no SDK must not look like a successful command",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the honest install is not blamed: a tree WITH deps does not say 'not installed'", async (t) => {
  // The other half of the contract. A guard that fires whenever it cannot find
  // something sends an already-installed user to npm and teaches them to ignore
  // the message. It can only be checked where the SDK IS installed, so a bare
  // clone skips it (with the remedy in the skip reason) rather than failing: an
  // install gap is not a test failure (same skip-not-fail shape as
  // web-access/test/run-all.mjs, whose live suite skips when its server is absent
  // so the skip is visible instead of an omission).
  if (!existsSync(path.join(UCK, "node_modules", "@llamaduck", "forgejo-ts"))) {
    t.skip("no installed SDK here; run: npm install --prefix fj, then this test asserts a healthy tree is not blamed");
    return;
  }
  const r = await runUckWithoutDeps(UCK, ["version", "--url", "http://127.0.0.1:9"]);
  assert.doesNotMatch(
    r.err,
    /is not installed for this uck/,
    `the SDK IS installed here; blaming the install is a lie:\n${r.err}`,
  );
});

test("the runner prechecks the SDK and says so instead of failing 11 tests", async () => {
  // run-all.mjs is the entry point a contributor reaches for, and the one that
  // produced "2 of 3 suites FAILED" over 22 identical module paths. Its contract
  // is: name the remedy, run nothing, exit non-zero.
  //
  // This used to be asserted by grepping run-all.mjs's SOURCE for
  // /npm install --prefix/ and /process\.exit\(1\)/ and by comparing the character
  // index of "sdkResolves" with the index of the spawn call. Both were VACUOUS, and
  // the first one was caught red-handed by this very change: rewriting run-all.mjs
  // into a three-line call to the shared harness left those regexes satisfied by
  // PROSE IN THE HEADER COMMENT while the file itself contained no such code. A
  // guard that passes because someone wrote a sentence about it is the failure mode
  // this repo says it rejects hardest, so the assertions below now drive the real
  // function and observe what it does.
  const mod = await import(path.join(here, "..", "..", "test", "lib", "run-suite.mjs"));
  const { runSuiteMain, hooks } = mod;

  const realSpawn = hooks.spawnSync;
  const calls = [];
  const realExit = process.exit;
  const written = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  try {
    hooks.spawnSync = (cmd, argv, opts) => {
      void opts;
      calls.push([cmd, ...argv].join(" "));
      return { status: 0, signal: null, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
    };
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };

    // (a) With the SDK unresolvable: refuse, print the fix, spawn NOTHING, exit 1.
    //     fj has no node_modules in a bare clone, which is the state under test and
    //     the state this suite is running in whenever it skips test 3 above.
    const code = runSuiteMain({
      uck: "fj",
      here,
      // Force the missing-dep branch regardless of whether this box has the SDK
      // installed, so the guard is exercised in both worlds instead of silently
      // asserting nothing on a machine that happens to be fully installed.
      deps: ["@llamaduck/forgejo-ts"],
      forceMissingForTest: true,
    });
    const out = written.join("");
    assert.equal(code, 1, `a missing SDK must exit 1, got ${code}`);
    assert.match(out, /npm install --prefix \S/, "must print the install command");
    assert.match(out, /@llamaduck\/forgejo-ts/, "must name the missing package");
    assert.match(out, /install gap, not a test failure/, "must say it is NOT a test failure");
    assert.deepEqual(calls, [], `must run no suites when a dependency is missing, ran:\n${calls.join("\n")}`);
  } finally {
    hooks.spawnSync = realSpawn;
    process.stderr.write = realWrite;
    process.exit = realExit;
  }
});

test("the runner refuses to call a suite green when it reports no test summary", async () => {
  // The other half: a suite that exits 0 having accounted for zero tests must not
  // be tallied as a pass. Driven through the same seam, with fake suites that look
  // perfectly healthy on exit code alone.
  const { runSuiteMain, hooks } = await import(path.join(here, "..", "..", "test", "lib", "run-suite.mjs"));
  const realSpawn = hooks.spawnSync;

  // Both shapes matter and they are different bugs: a suite that prints NO summary
  // line, and a suite that prints a well-formed summary declaring zero tests. The
  // second one initially survived mutation testing against this file — disabling the
  // `tap.tests === 0` branch left the run green — because this test only fed it the
  // first shape. A guard tested against one of the two states it exists to catch is
  // the same false confidence as a guard tested against none.
  const shapes = [
    { name: "no summary at all", stdout: "ok 1 - everything is fine\n", want: /NO USABLE TEST SUMMARY/ },
    {
      name: "a well-formed summary reporting zero tests",
      stdout: "# tests 0\n# pass 0\n# fail 0\n# skipped 0\n# todo 0\n",
      want: /RAN ZERO TESTS/,
    },
  ];

  for (const shape of shapes) {
    const stdoutChunks = [];
    const realWrite = process.stdout.write.bind(process.stdout);
    try {
      hooks.spawnSync = () => ({ status: 0, signal: null, stdout: shape.stdout, stderr: "" });
      process.stdout.write = (c) => {
        stdoutChunks.push(String(c));
        return true;
      };
      const code = runSuiteMain({
        uck: "fj",
        here,
        deps: [],
        suites: [`synthetic-${shape.name.replace(/\W+/g, "-")}.test.mjs`],
      });
      const out = stdoutChunks.join("");
      assert.equal(code, 1, `suite shape "${shape.name}": must fail the run, got exit ${code}`);
      assert.match(out, shape.want, `suite shape "${shape.name}": must name the reason, printed:\n${out}`);
    } finally {
      hooks.spawnSync = realSpawn;
      process.stdout.write = realWrite;
    }
  }
});
