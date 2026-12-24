// Offline CLI driver shared by the suites added for item 420.
//
// WHY A CHILD PROCESS AND NOT IN-PROCESS. These ucks call process.exit(1) on every
// refusal (kitchenowl's and grocy's err(), grafana's, ddg's and kuma's fail(),
// pi-models). Surviving that inside a node:test body means throwing past the test's own
// frame, which leaves node's runner waiting on a completion that already happened —
// measured in this repo (slop/test/cli.test.mjs) as a suite sitting at zero CPU until
// something external killed it. A child process is also exactly how `f` invokes an uck:
// a fresh process per command, so the seam is not a compromise.
//
// OFFLINE BY CONSTRUCTION, and the prelude is where that is enforced. The child's
// `globalThis.fetch` is replaced before the uck is imported, so a request cannot leave
// the process; it is recorded and answered from a script the suite supplies. A suite
// that reaches the network therefore fails on a recorded URL instead of quietly reading
// somebody's real Grafana. The recordings are what the request-shaping tests assert
// over — see prelude.mjs for the contract of F_FAKE_RESP / F_FAKE_CREDS.
//
// NO REAL STORE. `HOME` is a scratch directory set in the child's env BEFORE the module
// is imported, because these ucks fix the store path at import time
// (`const F = path.join(process.env.HOME ?? "", ".f")`); mutating it in the parent after
// an import cannot move it — the lesson ha/test/creds-and-socket.test.mjs carries.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PRELUDE = path.join(here, "prelude.mjs");

/**
 * Where scratch goes.
 *
 * Not os.tmpdir(): that honours `TMPDIR`, and on the box these suites were written on
 * TMPDIR is /home/kenny/.cache/maw-work, which sits INSIDE $HOME — so the "scratch HOME
 * must not be the real HOME" guard below would reject every scratch directory, and a
 * guard that always fires is as useless as one that never does. /tmp unless the operator
 * says otherwise with F_TEST_SCRATCH_ROOT.
 */
function SCRATCH_ROOT() {
  const root = process.env.F_TEST_SCRATCH_ROOT || "/tmp";
  assert.ok(
    fs.existsSync(root) && fs.statSync(root).isDirectory(),
    `scratch root ${root} is not a directory (set F_TEST_SCRATCH_ROOT somewhere writable)`,
  );
  return root;
}

/**
 * A scratch HOME, refusing to run against the real one.
 *
 * `TMPDIR` is honoured, so a suite cannot pin its scratch under os.tmpdir(): on this box
 * TMPDIR is /home/kenny/.cache/maw-work, which sits INSIDE the real HOME, so a naive
 * "is it inside $HOME?" guard rejects every scratch directory — and a guard that always
 * fires is as useless as one that never does. The scratch therefore goes in /tmp unless
 * the operator says otherwise with F_TEST_SCRATCH_ROOT.
 */
export function tempHome(prefix = "f-uck-test-") {
  const home = fs.mkdtempSync(path.join(SCRATCH_ROOT(), prefix));
  const real = path.resolve(process.env.HOME ?? "");
  assert.notEqual(home, real, "scratch HOME must not be the real HOME");
  assert.ok(
    !home.startsWith(real + path.sep),
    `scratch HOME ${home} must not live inside the real HOME ${real}`,
  );
  assert.ok(fs.existsSync(home), `scratch HOME ${home} does not exist`);
  return home;
}

/**
 * The environment a child gets: the parent's, minus every credential-shaped variable
 * these ucks read, plus a scratch HOME.
 *
 * Stripping is not tidiness. A child that inherited GRAFANA_TOKEN or GROCY_URL would
 * resolve a real base url and could talk to a live service: a test that passes by
 * writing to production proves nothing. The store-side variables go too, so an uck
 * cannot reach the real ~/.f by accident.
 */
export function sanitizedEnv(home) {
  const e = { ...process.env };
  for (const k of Object.keys(e)) {
    if (/(^|_)(TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|API_TOKEN|CRED|CREDS)$/i.test(k)) delete e[k];
    if (/^(GRAFANA|GROCY|KITCHENOWL|KUMA|HA|MQTT|DDG|BLENDER|BROWSER)_/i.test(k)) delete e[k];
    if (/^F_CREDS/i.test(k)) delete e[k];
  }
  // A nested runner that inherits the parent's runner identity prints
  // "run() is being called recursively within a test file. skipping running files."
  // and exits 0 having run nothing (test/missing-dep-contract.test.mjs).
  for (const k of ["NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID", "NODE_TEST_REPORTER", "FCLI_ROOT_RUN"]) delete e[k];
  if (home) e.HOME = home;
  return e;
}

/**
 * Run one command through the uck's own register().run(), in a child.
 *
 * @param {string} modulePath absolute path to the uck's index.js
 * @param {object} [cfg]
 * @param {string[]} [cfg.argv]      tokens passed as run()'s first argument
 * @param {string[]} [cfg._]         tokens in args._ (defaults to argv — f's default
 *                                   shape, and the reason every one of these ucks has to
 *                                   tokenise argv itself)
 * @param {object}   [cfg.args]      explicit args object, for a suite that wants args.x
 * @param {object}   [cfg.creds]     fake store: name -> value, or name -> {reason,detail}
 * @param {object[]} [cfg.resp]      scripted fetch responses (see prelude.mjs)
 * @param {string}   [cfg.home]      scratch HOME (default: a fresh one)
 * @param {object}   [cfg.env]       extra env for the child
 * @param {boolean}  [cfg.stubChild] intercept child_process (records, returns success)
 * @param {string}   [cfg.body]      driver source that runs after the uck's run()
 * @param {number}   [cfg.timeout]   child timeout, default 45s
 */
export function drive(modulePath, cfg = {}) {
  const argv = cfg.argv ?? [];
  const args = cfg.args ?? { _: cfg._ ?? argv };
  const home = cfg.home ?? tempHome();
  // `credsApi` is spliced in unquoted: it is the prelude's fake object, not data. The
  // ctx shape is f's own (`ctx.registry.creds.credsApi`) because that is where every one
  // of these ucks reaches for it; a wrong shape here means the uck silently takes its
  // "no creds uck in this process" branch and the test asserts the wrong code path.
  const ctx = "{ registry: { creds: { credsApi } } }";
  // The uck namespace is declared BEFORE the module import so a `body` hook can name the
  // uck's own module-private functions (`resolveKitchenowl`, `api`, `pick`, …). Those are
  // `function`/`const` declarations in the eval scope, which is exactly the scope the hook
  // is written into — see kitchenowl/test/creds-and-base.test.mjs.
  const script = [
    // THE BRIDGE, and the reason a private helper can be tested without exporting it. The
    // real module's scope is not reachable from outside, so the functions `run()` itself
    // calls are re-parsed from the same text the module was built from and handed to
    // globalThis. A suite's `body` hook then names them (`resolveKitchenowl`, `api`, …).
    //   - The eval'd text is `strippedSource()`, i.e. the file minus its imports, so what a
    //     probe calls is literally what the shipped file declares. A rename makes the
    //     typeof check below fail by name — never a silent skip.
    //   - The file's top level therefore runs a SECOND time in the child. For these ucks it
    //     is constants plus a `$HOME/.f` string; a uck that grows an import-time request or
    //     write will show up as a duplicate record entry, which is a loud surprise rather
    //     than an invisible one.
    //   - The bridge is built ONLY when a suite asks for it, so an ordinary CLI-driven test
    //     executes exactly the shipped code path with nothing extra in scope.
    cfg.body
      ? `globalThis.__f_uck_scope = async () => {
${probeScope(modulePath, cfg.body, cfg.head ?? "")}
};`
      : "",
    `const { RECORD, credsApi } = await import(${JSON.stringify(pathToFileURL(PRELUDE).href)});`,
    // A suite-supplied in-child fixture, spliced in BEFORE the uck module import. This is
    // required, not tidiness: a fixture server cannot live in the parent, because spawnSync
    // freezes the parent's event loop and the child's connection would never be served. It also
    // must set BLENDER_PORT before the import because the uck reads HOST/PORT at module load.
    // `cfg.fixture` is `(netMod) => { … }` source that binds listen(0), records the port, and
    // assigns process.env.BLENDER_PORT; it is awaited here so the port is set before import.
    cfg.fixture
      ? `{
  const net = await import("node:net");
  const __fx = ${cfg.fixture};
  await __fx(net);
}`
      : "",
    `const { register } = await import(${JSON.stringify(pathToFileURL(modulePath).href)});`,
    "const uck = register({ registry: { creds: { credsApi } } });",
    // f's contract: `run(rest, uck.argv?.(rest) ?? { _: rest }, ctx)`. None of these ucks
    // declares an argv hook, so args is `{ _: argv }` unless a suite overrides it — which
    // is the flag-blindness trap every one of them has to tokenise around.
    `await uck.run(${JSON.stringify(argv)}, ${JSON.stringify(args)}, ${ctx});`,
    cfg.body
      ? `{
  const S = await globalThis.__f_uck_scope();
  for (const [k, v] of Object.entries(S)) globalThis[k] = v;
  globalThis.__f_probe = ${cfg.body};
}`
      : "",
    cfg.body ? "process.stdout.write(JSON.stringify(await globalThis.__f_probe()));" : "",
    "RECORD.env.home = process.env.HOME;",
    // The probe's JSON goes on the RECORD channel, not stdout: stdout is the uck's own
    // output, and interleaving the two would make every probe-driven test parse prose.
    `(async () => {
  const P = globalThis.__f_probe;
  const out = { };
  try { out.probe = await P(); } catch (e) { out.probeError = String(e && e.stack || e); }
  const { commit } = await import(${JSON.stringify(pathToFileURL(PRELUDE).href)});
  await commit(out);
})();`,
  ].filter(Boolean).join("\n");

  const env = {
    ...sanitizedEnv(home),
    ...(cfg.env ?? {}),
    ...(cfg.creds ? { F_FAKE_CREDS: JSON.stringify(cfg.creds) } : {}),
    ...(cfg.resp ? { F_FAKE_RESP: JSON.stringify(cfg.resp) } : {}),
    ...(cfg.stubChild ? { F_FAKE_CHILD_STUB: "1" } : {}),
    F_RECORD_FD: "3",
    F_HARD_TIMEOUT_MS: String(cfg.timeout ?? 20000),
  };

  // FILE-BACKED stdio, and fd 3 for the record.
  //
  // Why not pipes: the record must survive process.exit(1), which is how every refusal in
  // these ucks ends, and node's stdout to a pipe is asynchronous — those bytes are lost on
  // exit. fd 3 to a real file is written synchronously by the prelude. stdout/stderr are
  // files for the same reason plus a second one: it lets the child be spawned WITHOUT
  // NODE_TEST_CONTEXT (so an uck that spawns `node --test` itself still works) while the
  // parent's TAP reporter keeps its own stream untouched.
  const dir = fs.mkdtempSync(path.join(SCRATCH_ROOT(), "f-drive-"));
  const outF = path.join(dir, "out");
  const errF = path.join(dir, "err");
  const recF = path.join(dir, "rec");
  for (const f of [outF, errF, recF]) fs.writeFileSync(f, "");
  let r;
  try {
    r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: (cfg.timeout ?? 20000) + 5000,
      cwd: home,
      env,
      stdio: ["ignore", fs.openSync(outF, "a"), fs.openSync(errF, "a"), fs.openSync(recF, "w")],
    });
    if (r.error) throw r.error;
    const out = fs.readFileSync(outF, "utf8");
    const err = fs.readFileSync(errF, "utf8");
    const raw = fs.readFileSync(recF, "utf8");
    if (r.signal) {
      assert.fail(
        `child killed by ${r.signal} running: ${argv.join(" ")}\nstdout:\n${out}\nstderr:\n${err}`,
      );
    }
    if (!raw) {
      assert.fail(
        `the child wrote no record for: ${argv.join(" ")} (exit ${r.status}).\n` +
          `stdout:\n${out}\nstderr:\n${err}\n` +
          `A missing record means the child died before the prelude's exit handler ran.`,
      );
    }
    // Newline-delimited: the driver tail and process.exit() can both flush, and the last
    // line is the fullest record.
    const lines = raw.split("\n").filter(Boolean);
    assert.ok(lines.length, `no record line in ${JSON.stringify(raw)}`);
    const record = JSON.parse(lines[lines.length - 1]);
    if (record.__pending) {
      assert.fail(
        `${argv.join(" ")}: the probe never settled (the child exited first).\nstderr:\n${err}`,
      );
    }
    if (record.probeError) {
      assert.fail(`${argv.join(" ")}: the probe threw\n${record.probeError}\nstderr:\n${err}`);
    }
    return {
      code: r.status,
      out,
      err,
      record,
      home,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}


/**
 * The uck helpers a `body` probe calls, so the child can refuse to probe a name that no
 * longer exists.
 *
 * The callee position is the only thing inspected, and every callee that is not a JS
 * builtin or something the probe defines itself is required to exist in the uck's own text.
 * That is the whole safety property: a helper that gets renamed makes this throw by name,
 * instead of leaving a suite that quietly asserts nothing (the vacuous-green class this
 * bucket has been bitten by repeatedly).
 */
function privateNames(body) {
  // A comment inside a probe body is prose, not code: `// the same takeFlag call it used`
  // would otherwise contribute a callee and the probe would be rejected for a word.
  const code = body
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");
  const JS_BUILTINS = new Set([
    "await", "async", "const", "let", "var", "function", "return", "if", "else", "for", "while",
    "new", "typeof", "instanceof", "JSON", "Object", "Array", "String", "Number", "Boolean",
    "Math", "Date", "Buffer", "Promise", "URL", "URLSearchParams", "process", "console",
    "globalThis", "credsApi", "RECORD", "register", "fetch",
  ]);
  const calls = [...code.matchAll(/(?:^|[^.\w$?])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)].map((m) => m[1]);
  const defined = new Set(
    [...code.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)].map((m) => m[1]),
  );
  const names = [...new Set(calls)].filter((n) => !JS_BUILTINS.has(n) && !defined.has(n));
  assert.ok(names.length > 0, "a probe body must call at least one uck helper");
  return names;
}

/**
 * The bridge scope for a probe: the uck's own text, plus an existence check on every name
 * the probe calls, plus a tail that hands the helpers out as an object.
 *
 * The check runs HERE, in the parent, so a broken probe is a failure with a file path and a
 * name in it — not a ReferenceError out of a generated child script nobody recognises.
 */
function probeScope(modulePath, body, head = "") {
  const { names, body: uckBody } = declaredNames(modulePath, head);
  const wanted = privateNames(body);
  const missing = wanted.filter((n) => !names.has(n));
  assert.deepEqual(
    missing,
    [],
    `${path.relative(process.cwd(), modulePath)} does not declare ${missing.join(", ")} — ` +
      `this probe would assert nothing, so it fails instead of skipping`,
  );
  return `${uckBody}\nreturn { ${wanted.join(", ")} };`;
}

/** Every helper name in an uck's text, used to check the probe's callees. */
function declaredNames(modulePath, head = "") {
  const { body } = strippedSource(modulePath, head);
  const names = new Set();
  for (const m of body.matchAll(/\b(?:function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) names.add(m[1]);
  for (const m of body.matchAll(/\b(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) names.add(m[1]);
  return { names, body };
}

/**
 * The source of an uck file with its `import` statements and `export` keywords removed.
 *
 * These ucks declare their helpers as plain top-level `function`s with no exports —
 * parseArgv, splitCred, parseDay, realUrl, fmtRow and friends are module-private, which is
 * right for a CLI and leaves nothing for a test to call. Rather than export them for test
 * convenience (which changes the shipped surface), the real file's text is re-evaluated.
 * Two consequences a reader should know:
 *
 *   - The text IS the file's text, so a renamed or deleted helper reddens the loader by
 *     name; a suite can never quietly stop asserting something that moved.
 *   - The file's TOP LEVEL runs when the stripped text is evaluated, which is why
 *     evalUck() asserts the module still exposes `register` — a mangled strip fails loud.
 */
export function strippedSource(modulePath, head = "") {
  const src = fs.readFileSync(modulePath, "utf8");
  // A comment that merely mentions `import` at column 0 would be eaten whole; that shape
  // does not occur in these files, and evalUck()'s register() check catches it if it ever
  // does, because the strip would also have deleted the code after the comment.
  const body = src
    .replace(/^import\s[\s\S]*?from\s+["'][^"']*["'];?[ \t]*$/gm, "")
    .replace(/^import\s+["'][^"']*["'];?[ \t]*$/gm, "")
    // `export default { register };` must go as a whole statement. Dropping only the
    // `export` keyword leaves `default { register };`, which is a SyntaxError that kills
    // the bridge for EVERY uck in this bucket — all eight end their file with that line.
    .replace(/^export\s+default\s+[\s\S]*?;?[ \t]*$/gm, "")
    .replace(/^export\s+/gm, "");
  // A probe head must re-import ONLY specifiers the file itself imports, and must be
  // import-free statements otherwise. Checked by specifier because a head that pulls in a
  // module the uck does not use would give a probe a capability the shipped code does not
  // have — a probe that can reach `node:net` is not an offline test.
  //
  // The head is then turned into dynamic imports, because ES `import` declarations cannot
  // appear inside the bridge's function scope and would be a SyntaxError where the body's
  // bindings are needed.
  const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  for (const spec of [...head.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1])) {
    assert.ok(
      specs.includes(spec),
      `${modulePath}: probe head imports "${spec}", which the uck does not (${specs.join(", ")})`,
    );
  }
  const dyn = head
    .split("\n")
    .map((line) => {
      const named = line.match(/^import\s+\{([^}]*)\}\s+from\s+(["'][^"']+["']);?\s*$/);
      if (named) {
        const binds = named[1]
          .split(",")
          .map((b) => b.trim())
          .filter(Boolean)
          .map((b) => {
            const m = b.match(/^(\S+)\s+as\s+(\S+)$/);
            return m ? `${m[1]}: ${m[2]}` : b;
          });
        return `const { ${binds.join(", ")} } = await import(${named[2]});`;
      }
      const ns = line.match(/^import\s+(\*\s+as\s+\S+)\s+from\s+(["'][^"']+["']);?\s*$/);
      if (ns) return `const ${ns[1].replace(/^\*\s*as\s+/, "")} = await import(${ns[2]});`;
      const def = line.match(/^import\s+(\S+)\s+from\s+(["'][^"']+["']);?\s*$/);
      if (def) return `const ${def[1]} = (await import(${def[2]})).default;`;
      const bare = line.match(/^import\s+(["'][^"']+["']);?\s*$/);
      if (bare) return `await import(${bare[1]});`;
      return line;
    })
    .join("\n");
  return { src, body: dyn + "\n" + body };
}

/**
 * Evaluate an uck's module-private helpers IN PROCESS and hand them back.
 *
 * `head` supplies what the removed `import` lines provided (e.g.
 * `import path from "node:path"`), because the helpers reference those bindings directly.
 * The requested names are asserted present in the source FIRST, so a missing helper is a
 * named failure instead of a syntax error out of a generated file nobody recognises.
 *
 * The `register` check after the import is what makes this safe to use at all: if the
 * strip had eaten real code, the evaluated module would no longer expose the entry point
 * `f` depends on, and that is a red naming the file rather than a suite over a stub.
 *
 * SIDE EFFECTS ARE REAL. The file's top level runs in THIS process, so callers set
 * process.env.HOME to a scratch tree around the call (see kitchenowl/test/plan-dates), and
 * anything with an exit path goes through drive() instead — a helper that can process.exit()
 * cannot be called in-process without killing the runner.
 */
export async function evalUck(modulePath, names, head = "") {
  // evalUck() is called at TOP LEVEL so a helper is loaded once and shared, instead of
  // every concurrent test mutating process.env.HOME around its own load. The evaluated
  // text is an ES module, so its top level may await.
  const { body } = strippedSource(modulePath, head);
  for (const n of names) {
    assert.match(
      body,
      new RegExp(`(^|\\n)\\s*(?:async )?function ${n}\\s*\\(|(^|\\n)\\s*(?:const|let) ${n}\\s*=`),
      `${path.relative(process.cwd(), modulePath)}: ${n} is gone — this suite would silently stop asserting it`,
    );
  }
  const dir = fs.mkdtempSync(path.join(SCRATCH_ROOT(), "f-evaluck-"));
  const file = path.join(dir, `${path.basename(path.dirname(modulePath))}-privates.mjs`);
  // The `export` keyword is stripped along with the import lines, so the names a caller
  // wants are re-exported here — including `register`, which evalUck() then checks to
  // prove the strip did not eat real code.
  fs.writeFileSync(file, `${body}\nexport { ${[...new Set([...names, "register"])].join(", ")} };\n`);
  try {
    const mod = await import(pathToFileURL(file).href);
    // `register` must still be an exported function: if it is missing, the strip deleted
    // real code (a stray `export`-looking line) and the helpers a suite is about to call
    // are not the shipped ones.
    assert.equal(
      typeof mod.register,
      "function",
      `${modulePath}: the evaluated copy no longer exports register() — the strip mangled the file`,
    );
    assert.ok(
      /\bfunction register\s*\(/.test(body) || /\bregister\s*[=(]/.test(body),
      `${modulePath}: register is not defined in the stripped text`,
    );
    for (const n of names) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(mod, n),
        `${path.basename(modulePath)}: ${n} is in the source but not in the evaluated module`,
      );
    }
    return mod;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Read the source of an uck file, for the static gates. */
export function sourceOf(modulePath) {
  return fs.readFileSync(modulePath, "utf8");
}

/** One top-level function's source, so an ordering claim is read off the file. */
export function fnSource(src, name) {
  const m = src.match(new RegExp(`\\n(?:async )?function ${name}\\s*\\(`));
  assert.ok(m, `${name}() not found — renamed?`);
  const start = m.index;
  const rest = src.slice(start + 1);
  const next = rest.search(/\n(?:async )?function /);
  return rest.slice(0, next > -1 ? next + 1 : rest.length);
}
