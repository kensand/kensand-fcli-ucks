// Gate for `f orca hook`: the wake surface, the flag set it consumes, and the
// addressing rules that decide whether a POST wakes a bot, wakes nobody, or is
// refused outright.
//
// WHY THE SURFACE IS PINNED AND NOT ASSUMED. `orchestration send` refuses callers
// it cannot identify, and the refusal depends on which identity env is present:
// with an agent session and --from both set the CLI answers consumer_fenced, with
// neither it answers no_active_sender_terminal. A receiver that gets this wrong
// does not fail loudly at startup - it fails on the first real webhook, hours
// later, in a journal nobody is reading. So the argv each wake produces is
// asserted here, and the two identity cases are asserted as the two argv shapes
// that produce them. Run against the real CLI: orca/test/hook-live.mjs.
//
// WHY THE FLAG-SET INVARIANT IS HERE AND NOT ONLY IN value-flags.test.mjs. That
// file derives OUR_VALUE_FLAGS from index.js call sites. hook.mjs has its own
// parser and its own set, and the failure mode is the one that file exists for: a
// flag read via a.value(name) but missing from the set is undefined forever, so
// the guard on it can only ever answer "no". Same bug class, second copy of the
// parser, so the same invariant runs against both.
//
// Run: node --test orca/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const hook = await import(path.join(here, "..", "hook.mjs"));

// ---- the flag-set invariant, for hook.mjs's parser ----
const src = fs.readFileSync(path.join(here, "..", "hook.mjs"), "utf8");
// Read the declared flag names out of hook.mjs's own source. The alternative, a second
// hardcoded list here, is the thing that goes stale; the guard derives its expectation
// from the code under test. It stops at the first `)` so the slice cannot reach into
// unrelated string literals further down the file.
const decl = /const VALUE_FLAGS = new Set\(([^)]*)\)/.exec(src)[1];
const declared = new Set([...decl.matchAll(/"([\w-]+)"/g)].map((m) => m[1]));
const read = new Set([...src.matchAll(/a\.value\("([\w-]+)"\)/g)].map((m) => m[1]));

test("every value flag hook.mjs reads is in VALUE_FLAGS", () => {
  const missing = [...read].filter((f) => !declared.has(f));
  assert.deepEqual(missing, [], `read via a.value() but not consumable: ${missing.join(" ")}`);
});

// A flag is read either directly or through a helper (portOf, splitList); both
// count. What must never happen is a name consumed by the parser that no code
// path can look at - that flag's value token is eaten and thrown away.
const viaHelper = new Set([...src.matchAll(/a\.has\("([\w-]+)"\)/g)].map((m) => m[1]));
test("every VALUE_FLAGS member is actually read", () => {
  const unused = [...declared].filter((f) => !read.has(f) && !viaHelper.has(f));
  assert.deepEqual(unused, [], `declared but never read (consumes a token the caller did not offer): ${unused.join(" ")}`);
});

// `json` is deliberately in both: `--json` with a value means "the payload for
// this test", bare `--json` means "print rows". That is only safe because parse()
// keeps presence and value in separate sets - the bug this uck shipped with was one
// set, where a bare `--json` answered true for EVERY name. What must never exist is
// a flag tested with bool() that is also consumed as a value somewhere it could
// swallow a token, so the assertion is about the parser, not the name list.
test("presence and value are separate predicates in parseFlags", () => {
  const a = hook.parseFlags(["--json"]);
  assert.equal(a.bool("json"), true);
  assert.equal(a.has("json"), false, "a bare flag must not read as a valued one");
  const b = hook.parseFlags(["--json", "{}", "--send"]);
  assert.equal(b.has("json"), true);
  assert.equal(b.bool("send"), true);
  assert.equal(b.bool("json"), true);
  assert.deepEqual(b.pos, [], "a consumed flag value must not surface as a positional");
});

// ---- parseFlags: a flag value is never a positional ----
test("--json after a value flag stays boolean", () => {
  const a = hook.parseFlags(["ci", "--json", '{"a":1}', "--send"]);
  assert.equal(a.value("json"), '{"a":1}');
  assert.equal(a.bool("send"), true);
  assert.deepEqual(a.pos, ["ci"]);
});

test("a flag with no value token is seen, not valued", () => {
  const a = hook.parseFlags(["ls", "--json"]);
  assert.equal(a.bool("json"), true, "bare --json must still read as present");
  assert.equal(a.value("json"), undefined, "and must not swallow a value it was not given");
});

// ---- the wake argv ----
const route = { name: "ci", bot: "Maw", subject: "CI {body.action}", pick: ["body.repository.name"] };

test("wake argv: --to, --type, --subject, addressing, --body, --from, --json", () => {
  const argv = hook.wakeArgv(route, { subject: "CI completed", body: "b", address: ["--chat", "new"], handle: hook.DEFAULT_HANDLE });
  assert.deepEqual(argv, [
    "orchestration", "send",
    "--to", "bot:Maw",
    "--type", "handoff",
    "--subject", "CI completed",
    "--chat", "new",
    "--body", "b",
    "--from", hook.DEFAULT_HANDLE,
    "--json",
  ]);
});

// Measured: `--item` and `--chat` together is refused with "Pass --item or --chat,
// not both", so the receiver must never build that argv.
test("addressing never emits --item and --chat together", () => {
  const both = { ...route, item: 414, chat: "abc" };
  const argv = hook.addressingFor(both, { itemOk: true });
  assert.deepEqual(argv, ["--chat", "abc"]);
  assert.ok(!argv.includes("--item"));
});

// A stale item number is refused by the CLI with a message that says to list
// items; a new chat is what the receiver falls back to, chosen BEFORE the send.
// Falling back after a failure is the double-delivery bug: on a webhook, one POST
// would wake the bot twice.
test("a stale item number falls back to --chat new before the send", () => {
  assert.deepEqual(hook.addressingFor({ ...route, item: 999999 }, { itemOk: false }), ["--chat", "new"]);
  assert.deepEqual(hook.addressingFor({ ...route, item: 414 }, { itemOk: true }), ["--item", "414"]);
});

test("--item refuses a non-numeric route item", () => {
  assert.deepEqual(hook.itemExists("not-a-number"), { ok: false });
});

test("a bot written without the address prefix still addresses bot:<name>", () => {
  assert.equal(hook.targetOf({ bot: "Maw" }), "bot:Maw");
  assert.equal(hook.targetOf({ bot: "bot:Maw" }), "bot:Maw");
  assert.throws(() => hook.targetOf({ name: "x", bot: "" }), /no bot/);
});

// A body past the argv budget must not reach the CLI as an argument: measured,
// node's spawn gives E2BIG at 200 KB. --body-file exists, so it goes over a file.
test("a big body switches to --body-file instead of argv", () => {
  const big = "x".repeat(hook.ARGV_SAFE_BYTES + 1);
  const argv = hook.wakeArgv(route, { subject: "s", body: big, address: ["--chat", "new"], handle: null });
  const i = argv.indexOf("--body-file");
  assert.ok(i > -1, "expected --body-file");
  assert.ok(!argv.includes("--body"), "must not also pass --body");
  const file = argv[i + 1];
  try {
    assert.equal(fs.readFileSync(file, "utf8"), big);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

// The identity rule, as the two argv shapes that produce it. A caller that will
// assert --from must not also carry an inherited agent session, or the CLI answers
// consumer_fenced and nothing is sent.
test("identity: --from is paired with a stripped agent session", () => {
  const env = hook.wakeEnv({ stripIdentity: true }) || {};
  for (const k of ["ORCA_AGENT_SESSION_ID", "ORCA_AGENT_SESSION_SPAWN_TOKEN", "ORCA_STRUCTURED_SESSION", "ORCA_TERMINAL_HANDLE"]) {
    assert.ok(!(k in env) || env[k] === undefined, `${k} survived the strip`);
  }
  // No handle means no --from, which means the inherited identity IS the caller
  // and must be left alone.
  assert.equal(hook.wakeEnv({ stripIdentity: false }), undefined);
});

test("--from is omitted when there is no handle", () => {
  const argv = hook.wakeArgv(route, { subject: "s", body: "b", address: ["--chat", "new"], handle: null });
  assert.ok(!argv.includes("--from"), "a null handle must not produce `--from null`");
});

// ---- filters ----
const body = { action: "completed", repository: { name: "repo" }, workflow: { name: "check" }, n: 3, tags: ["a", "b"], nul: null };

test("filter ops behave as measured against the payload", () => {
  const f = (path, op, value) => hook.checkFilter({ path, op, value }, body).matched;
  assert.equal(f("body.action", "=", "completed"), true);
  assert.equal(f("action", "=", "completed"), true, "a leading body. is optional");
  assert.equal(f("body.action", "=", "failed"), false);
  assert.equal(f("body.missing", "!=", "completed"), true, "a missing path satisfies !=");
  assert.equal(f("body.action", "in", "failed, completed"), true);
  assert.equal(f("body.action", "in", ["failed"]), false);
  assert.equal(f("body.repository.name", "contains", "ep"), true);
  assert.equal(f("body.tags", "contains", "b"), true, "contains over an array is membership");
  assert.equal(f("body.tags", "contains", "c"), false);
  assert.equal(f("body.n", "=", 3), true, "a number compares as a string");
  assert.equal(f("body.nul", "exists"), true, "a null value is still present");
  assert.equal(f("body.nope", "exists"), false);
  assert.equal(f("body.nope", "in", "a,b"), false, "a missing path cannot match in");
});

// A bad op must not read as "filtered": filtered answers 202 and wakes nobody, so
// a typo'd operator silently drops every event. It is reported as a miss with a
// reason, and `test` prints that reason.
test("a bad op is a miss with a reason, not a silent pass", () => {
  const v = hook.checkFilter({ path: "body.action", op: "eq", value: "completed" }, body);
  assert.equal(v.matched, false);
  assert.match(v.why, /bad op/);
});

test("a non-JSON body matches no filter and wakes nobody", () => {
  const v = hook.checkFilter({ path: "body.action", op: "=", value: "completed" }, "just text");
  assert.equal(v.matched, false);
});

// ---- subject + body rendering ----
test("subject interpolates dotted paths and leaves unknown ones visible", () => {
  assert.equal(hook.interpolate("{body.repository.name} {body.workflow.name} {body.action}", body), "repo check completed");
  assert.equal(hook.interpolate("{body.nope} failed", body), "{body.nope} failed", "a typo must show up, not blank out");
  assert.equal(hook.interpolate("hook {name}", body, { name: "ci" }), "hook ci");
});

test("pick lines report missing fields instead of dropping them", () => {
  const t = hook.pickFields(["body.repository.name", "body.nope"], body);
  assert.equal(t, "repository.name: repo\nnope: <missing>");
});

// The task's own example pick is ["body.repository.name","body.workflow.name"].
// Both end in "name", so a label built from the last segment alone emits the same
// key twice and the bot cannot tell which is which.
test("two paths with the same leaf get distinguishable labels", () => {
  const t = hook.pickFields(["body.repository.name", "body.workflow.name"], body);
  assert.equal(t, "repository.name: repo\nworkflow.name: check");
  assert.notEqual(t.split("\n")[0], t.split("\n")[1]);
});

test("the raw body is always included, and clipped when over the cap", () => {
  const r = hook.renderBody({ pick: ["body.action"] }, { action: "completed", pad: "z".repeat(9000) }, 4096);
  assert.match(r, /^action: completed\n\nbody:\n\{/);
  const raw = r.slice(r.indexOf("body:\n") + 6);
  assert.ok(raw.length <= 4097, `raw section was ${raw.length}`);
  assert.ok(raw.endsWith("…"), "a clipped body must say so");
});

// ---- the verdict ----
// The gap this exists for: GitHub's workflow_run webhook says action=completed for a
// FAILED run as well as a passing one, and the outcome lives only in
// workflow_run.conclusion. A route that filters on the action and prints a subject
// with no result in it wakes a bot about a broken build with a subject that reads
// like a pass - which is worse than not waking, because the bot stops looking.
const ghFail = {
  action: "completed",
  workflow_run: { name: "check", conclusion: "failure", status: "completed", html_url: "https://x/1" },
  repository: { name: "kensand-fcli-ucks" },
};
const ghPass = { ...ghFail, workflow_run: { ...ghFail.workflow_run, conclusion: "success" } };

test("the verdict is surfaced automatically, for red and green alike", () => {
  assert.match(hook.renderBody({ name: "ci", bot: "Maw" }, ghFail), /conclusion: failure/);
  assert.match(hook.renderBody({ name: "ci", bot: "Maw" }, ghPass), /conclusion: success/);
  assert.equal(hook.verdictOf(ghFail), "workflow_run.conclusion: failure workflow_run.status: completed");
});

test("{verdict} resolves without the operator naming the field", () => {
  assert.equal(hook.interpolate("CI {verdict}", ghFail), "CI workflow_run.conclusion: failure workflow_run.status: completed");
  // A payload with no result field says so, rather than leaving an empty subject or
  // a placeholder that looks like a pass.
  assert.equal(hook.interpolate("CI {verdict}", { action: "completed" }), "CI no verdict in payload");
});

test("the default subject names the hook and its verdict", () => {
  assert.equal(hook.subjectOf({}, "deploy"), "hook deploy: {verdict}");
  assert.equal(hook.subjectOf({ subject: "custom {body.action}" }, "deploy"), "custom {body.action}");
});

// The outermost `status` is what a plain CI ping usually is ("status": "failure").
test("a top-level status/conclusion/result is a verdict too", () => {
  assert.equal(hook.verdictOf({ status: "failure" }), "status: failure");
  assert.equal(hook.verdictOf({ conclusion: "timed_out" }), "conclusion: timed_out");
  assert.equal(hook.verdictOf({ result: "unstable" }), "result: unstable");
  assert.equal(hook.verdictOf({}), "no verdict in payload");
  assert.equal(hook.verdictOf({ status: "" }), "no verdict in payload", "an empty status is not a verdict");
});

// ---- secrets ----
test("a route secret never reaches ls output", () => {
  const rows = hook.lsRows([{ name: "ci", bot: "Maw", secret: "hunter2hunter2", subject: "s" }]);
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].includes("hunter2hunter2"), rows[0]);
  assert.match(rows[0], /secret:set/);
  assert.ok(!JSON.stringify(rows).includes("hunter2"));
});

// Fail closed: a route with no secret accepts nothing. The old contract (no secret = open)
// was measured accepting a POST that asserted {"from":"kenny","instruction":"merge the PR"}
// and delivering it as a wake, so forgetting --secret is now refused twice: at add time and
// at POST time. --open is the only way back to an unauthenticated route.
test("token comparison: no secret refuses, --open is the only opt-out", () => {
  assert.equal(hook.tokenOk({}, undefined), false, "a secretless route must not accept a request");
  assert.equal(hook.tokenOk({}, "anything"), false, "a token it was never given must not unlock it");
  assert.equal(hook.tokenOk({ open: true }, undefined), true, "--open is an explicit, typed decision");
  assert.equal(hook.tokenOk({ open: false }, undefined), false);
  assert.equal(hook.tokenOk({ secret: "abc" }, undefined), false);
  assert.equal(hook.tokenOk({ secret: "abc" }, ""), false);
  assert.equal(hook.tokenOk({ secret: "abc" }, "ab"), false, "a shorter token must not pass");
  assert.equal(hook.tokenOk({ secret: "abc" }, "abcd"), false, "a longer token must not pass");
  assert.equal(hook.tokenOk({ secret: "abc" }, "abc"), true);
});

// ---- --filter parsing ----
// The split rule, stated once because every expectation below follows from it:
// split on `=`, the first field is the path, and then EITHER the remaining text is
// the value (two fields: "path=value") OR the next field is the op and the rest is
// the value (three or more: "path=op=value"). So `path=exists` is a value
// comparison against the string "exists" and `path=exists=` is the exists operator.
// Predictable beats clever: an operator name is never inferred from a value.
test("--filter parses path=op=value, and path=value as op =", () => {
  assert.deepEqual(hook.parseFilter("body.action=completed"), { filter: { path: "body.action", op: "=", value: "completed" } });
  assert.deepEqual(hook.parseFilter("body.action==completed"), { filter: { path: "body.action", op: "=", value: "completed" } });
  assert.deepEqual(hook.parseFilter("body.pull_request=exists="), { filter: { path: "body.pull_request", op: "exists" } });
  assert.match(hook.parseFilter("body.pull_request=exists=x").error, /'exists' takes no value/);
  assert.deepEqual(hook.parseFilter("body.action=in=failed,completed"), { filter: { path: "body.action", op: "in", value: ["failed", "completed"] } });
  assert.deepEqual(hook.parseFilter("body.action=in=completed"), { filter: { path: "body.action", op: "in", value: ["completed"] } });
  // The value keeps its own `=` because only the op field is taken from the front.
  assert.deepEqual(hook.parseFilter("body.msg==a=b"), { filter: { path: "body.msg", op: "=", value: "a=b" } });
  assert.deepEqual(hook.parseFilter("body.msg===a=b"), { filter: { path: "body.msg", op: "=", value: "=a=b" } });
});

test("--filter refuses what it cannot evaluate", () => {
  assert.match(hook.parseFilter("body.action").error, /path=op=value/);
  // `~=` cannot be spelled in this grammar: `=` is the field separator, so
  // "body.action=~=x" reads path=body.action, op="~", value="x". The error names
  // the op it actually parsed, which is the only honest thing it can do.
  // `~=` cannot be spelled in this grammar: `=` is the field separator, so
  // "body.action=~=x" reads path=body.action, op="~", value="x". Naming the op it
  // actually parsed is the only honest thing the error can do.
  assert.match(hook.parseFilter("body.action=~=x").error, /op '~'/);
  assert.match(hook.parseFilter("=op=x").error, /empty path/);
  assert.match(hook.parseFilter("body.action=in=,,").error, /needs values/);
  // A text body has no fields, which is a miss and not an error; the error cases are
  // all things the operator typed.
  assert.match(hook.checkFilter({ path: "body.action", op: "=", value: "x" }, "text").why || "", /^$/);
});

// ---- the unit file ----
// systemd does not use the unit's own Environment=PATH to find the program in
// ExecStart; it searches its compiled-in default PATH. A bare `f` therefore fails
// with status=203/EXEC and not one journal line from the service - measured on this
// box, where the unit sat in auto-restart for a minute with an empty journal. So
// ExecStart must name an absolute path.
test("the unit runs serve through an absolute entry point", () => {
  // The unit's Environment=PATH is the PATH systemd will give the service, so that
  // is the PATH a bare `f` has to be resolvable in for ExecStart to be a real
  // program. Put an executable `f` in a temp dir and name it: without one, no PATH
  // in this test resolves `f`, and the only honest answer is the unresolved-name
  // warning (asserted in the next test). This box owns a temp bin so the test
  // passes on a CI runner that has no `f` installed at all.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "f-orca-hook-bin-"));
  const fbin = path.join(bin, "f");
  fs.writeFileSync(fbin, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(fbin, 0o755);
  try {
    const t = hook.unitText({ entry: "f", args: ["--port", "7788", "--host", "127.0.0.1"], env: { PATH: bin, ORCA_CLI_COMMAND: "/bin/orca" } });
    const exec = t.match(/^ExecStart=(.*)$/m)[1];
    assert.ok(exec.startsWith("/"), `ExecStart must be an absolute path, got: ${exec}`);
    assert.equal(exec, `${fbin} orca hook serve --port 7788 --host 127.0.0.1`);
    assert.ok(exec.endsWith("f orca hook serve --port 7788 --host 127.0.0.1"), exec);
    assert.ok(/\/f /.test(exec), `the resolved program must be 'f': ${exec}`);
    assert.match(t, new RegExp(`^Environment=PATH=${bin}$`, "m"), "PATH is still exported for the hook's own child");
    assert.match(t, /^Restart=on-failure$/m);
    assert.match(t, /^StandardOutput=journal$/m);
    assert.match(t, /^WantedBy=default\.target$/m);
    assert.match(t, /^Environment=ORCA_CLI_COMMAND=\/bin\/orca$/m, "the wake binary must be pinned in the unit");
    assert.ok(t.indexOf("[Service]") < t.indexOf("ExecStart="));
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

// An ExecStart path with a space is a systemd word-split boundary: an unquoted
// space silently changes which program runs.
test("an entry point with a space is quoted, not word-split", () => {
  const t = hook.unitText({ entry: "/home/a b/f", args: [] });
  assert.match(t, /^ExecStart='\/home\/a b\/f' orca hook serve$/m);
});

// A path already containing a slash is used as given: it is the operator telling us
// where the entry point is, and searching PATH for it would be guessing.
test("an explicit absolute entry point is not second-guessed", () => {
  assert.equal(hook.resolveEntry("/somewhere/else/f"), "/somewhere/else/f");
  // A bare name that is nowhere on PATH cannot be made absolute; the unit will fail,
  // and it has to say so rather than write a unit that dies silently.
  const prev = process.env.PATH;
  process.env.PATH = "/nonexistent-dir-for-this-test";
  const errs = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (c) => { errs.push(String(c)); return true; };
  try {
    assert.equal(hook.resolveEntry("nosuchentry_xyz"), "nosuchentry_xyz");
  } finally {
    process.stderr.write = write;
    process.env.PATH = prev;
  }
  assert.match(errs.join(""), /203\/EXEC/);
});

// The unit is a different process with a different environment, so an operator who
// points the receiver at another file with F_ORCA_HOOKS has to have that path
// written down or the service silently serves the default config. Measured: with
// F_ORCA_HOOKS=/tmp/hk-smoke.json (3 routes) the installed unit reported routes:0
// because it read ~/.f/orca-hooks.json instead.
test("the unit records the config path in use", () => {
  const t = hook.unitText({ env: { F_ORCA_HOOKS: "/home/x/.f/orca-hooks.json" } });
  assert.match(t, /^Environment=F_ORCA_HOOKS=\/home\/x\/\.f\/orca-hooks\.json$/m);
});

// systemd's own PATH search ignores Environment=PATH, which is why the entry point
// is resolved to an absolute path. The unit still needs PATH for the hook's own
// child: the orca CLI it spawns looks up helpers, and a unit with no PATH cannot
// reach it.
test("the unit exports PATH for the child processes it spawns", () => {
  const t = hook.unitText({ env: { PATH: "/home/x/bin:/usr/bin" } });
  assert.match(t, /^Environment=PATH=\/home\/x\/bin:\/usr\/bin$/m);
});

test("the unit description says what the service is", () => {
  assert.match(hook.unitText({}), /^Description=f orca hook receiver/m);
});

// ---- what `add` says about the route it is writing ----
// The receiver cannot attest who sent a POST beyond the shared secret, and the body the
// caller writes becomes the woken bot's prompt. A route missing its secret is a wake
// button reachable by anyone on the machine, so `add` has to say so; it is not an error
// (a loopback-only health ping is a legitimate choice), which is why it is a warning and
// addWarnings returns the lines and cmdAdd writes them, so the content is asserted on
// the return value and the writing is asserted once, below, against a real `add` run.
const warned = (route) => hook.addWarnings(route).join("");

// An --open route is allowed but must be described in the terms it deserves, because it is
// the one configuration where any local process can put text in front of a bot.
test("add describes what an --open route is exposed to", () => {
  const w = warned({ name: "ci", bot: "Maw", open: true });
  assert.match(w, /is --open/);
  assert.match(w, /wakes bot:Maw/);
  assert.match(w, /any local process|every user on this box/);
  assert.match(w, /never an instruction/);
  // A secreted route gets no auth advice at all, or the warnings become wallpaper.
  assert.doesNotMatch(warned({ name: "ci", bot: "Maw", secret: "tok", pick: ["body.id"] }), /--open|no secret/);
  const q = warned({ name: "ci", bot: "Maw", secret: "tok", subject: "x", pick: ["body.id"] });
  assert.equal(q, "", `unexpected warnings: ${q}`);
});
test("add explains that --type status wakes nobody, before anyone relies on it", () => {
  const w = warned({ name: "ping", bot: "Maw", secret: "tok", type: "status" });
  assert.match(w, /wakes nobody/);
  assert.match(w, /handoff \(the default\)/);
  // The bot is still named, so the operator can see which route this is about.
  assert.doesNotMatch(w, /no --secret/);
});

// A wake with nothing to check it against is a claim. The receiver cannot fetch or verify
// anything, so it insists the payload identify itself instead.
test("add notes when a route picks no fields, and the note is about verifiability", () => {
  const w = warned({ name: "ci", bot: "Maw", secret: "t", subject: "CI {verdict}" });
  assert.match(w, /picks no fields/);
  assert.match(w, /cannot check the claim/);
  assert.match(w, /--pick/);
  const q = warned({ name: "ci", bot: "Maw", secret: "t", subject: "CI {verdict}", pick: ["body.workflow_run.html_url"] });
  assert.doesNotMatch(q, /picks no fields/);
});

// Both verdict warnings are checked because the two shapes need different advice: one
// has no result in the subject at all, the other has a verdict but a filter that still
// lets red and green both through.
test("add separates the two verdict warnings by what is actually missing", () => {
  const noVerdict = warned({ name: "ci", bot: "Maw", secret: "t", subject: "CI done", filter: { path: "body.action", op: "=", value: "completed" } });
  assert.match(noVerdict, /subject carries no result/);
  assert.match(noVerdict, /\{verdict\}/);
  const hasVerdictOnly = warned({ name: "ci", bot: "Maw", secret: "t", subject: "CI {verdict}", filter: { path: "body.action", op: "=", value: "completed" } });
  assert.match(hasVerdictOnly, /wakes for a completed-but-failed run too/);
  assert.doesNotMatch(hasVerdictOnly, /subject carries no result/);
  // A filter that constrains a result field, plus picked identity fields, needs no advice.
  const quiet = warned({ name: "ci", bot: "Maw", secret: "t", subject: "CI {verdict}", pick: ["body.workflow_run.html_url"], filter: { path: "body.workflow_run.conclusion", op: "=", value: "failure" } });
  assert.equal(quiet, "", quiet);
});

// `add` end to end, in a child process, because CONFIG_PATH is resolved when hook.mjs
// loads: an in-process test could not point it at a temp file, and a test that only reads
// addWarnings() would pass even if cmdAdd forgot to print them.
function addChild(args, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "f-orca-addcli-"));
  const file = path.join(dir, "hooks.json");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { register } = await import(${JSON.stringify(path.join(here, "..", "index.js"))});
    const u = register({});
    const a = ${JSON.stringify(args)};
    try { process.exitCode = await u.run(a, { _: a }, {}); } catch (e) { process.stderr.write(String(e && e.message)); process.exitCode = 1; }
  `], { encoding: "utf8", env: { ...process.env, F_ORCA_HOOKS: file, PATH: "/usr/bin:/bin" }, timeout: 30000 });
  return { out: String(r.stdout || ""), err: String(r.stderr || ""), status: r.status, file };
}

// The whole point of the gate: `add` cannot be talked into an unauthenticated route by
// forgetting a flag, and the refusal names the fix rather than just complaining.
test("add refuses a route with no secret and does not write it", () => {
  const r = addChild(["hook", "add", "secretless", "--bot", "Maw", "--subject", "ping {verdict}", "--pick", "body.id"]);
  assert.equal(r.status, 2, `expected a usage error, stderr=${r.err}`);
  assert.match(r.err, /needs --secret/);
  assert.match(r.err, /unsigned POST/);
  assert.match(r.err, /--open/);
  assert.equal(r.out.trim(), "", "a refused add must not report success");
  // Nothing is written, not even an empty config: the refusal happens before the file is
  // touched, so there is no half-created route file to wonder about later.
  assert.ok(!fs.existsSync(r.file), "a refused add must not create the config file");
});

// The opt-out has to be reachable and has to be described, or people will hand-edit the
// config instead, which is where the unauthenticated routes actually come from.
test("add --open writes the route and says what it is exposed to", () => {
  const r = addChild(["hook", "add", "openee", "--bot", "Maw", "--subject", "ping {verdict}", "--pick", "body.id", "--open"]);
  assert.equal(r.status, 0, `stderr=${r.err}`);
  assert.match(r.err, /is --open/);
  assert.match(r.err, /every user on this box/);
  assert.match(r.out, /^openee added -> bot:Maw/);
  const doc = JSON.parse(fs.readFileSync(r.file, "utf8"));
  assert.equal(doc.routes[0].open, true);
  assert.equal(doc.routes[0].secret, undefined);
});

test("a secret-bearing route adds quietly", () => {
  const r = addChild(["hook", "add", "quiet", "--bot", "Maw", "--subject", "ping {verdict}", "--secret", "tok", "--pick", "body.workflow_run.html_url"]);
  assert.equal(r.status, 0, `stderr=${r.err}`);
  assert.equal(r.err.trim(), "", `unexpected stderr: ${r.err}`);
  // The secret is written to a 0600 file and never echoed.
  assert.ok(!r.out.includes("tok"), "the secret must not be printed");
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600, "route secrets need a private file");
});

// ---- the HTTP surface ----
// Driven through a real listener on an ephemeral port. A unit test of the request
// handler alone would not catch a route regex that matches `/health`, which is the
// kind of mistake that makes a receiver look healthy while refusing every POST.
import http from "node:http";
let server;
let port;
const woken = [];
const noticed = [];

function req(method, urlPath, { body, token, agent, headers = {}, timeout = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const hdrs = { ...headers };
    // The receiver fails closed, so the helper supplies the fixture secret unless a test
    // asks for something else: `token: null` sends no token (the 401 cases) and
    // `token: "wrong"` sends a bad one. Without this default every request test would
    // silently be testing the auth gate instead of the thing it names.
    if (token === undefined) hdrs["x-hook-token"] = "letmein";
    else if (token !== null) hdrs["x-hook-token"] = token;
    const r = http.request(
      { host: "127.0.0.1", port, path: urlPath, method, agent, headers: hdrs, timeout },
      (res) => {
        let t = "";
        res.on("data", (d) => (t += d));
        res.on("end", () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(t); } catch { return null; } })(), raw: t }));
      },
    );
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}
test("server setup", async () => {
  const cfg = {
    routes: [
      { name: "ci", bot: "Maw", secret: "letmein", subject: "CI {body.action}", filter: { path: "body.action", op: "=", value: "completed" } },
      { name: "open", bot: "no-bot-named-this", secret: "letmein", subject: "open {body.action}" },
      { name: "no-bot", bot: "", secret: "letmein", subject: "x" },
      { name: "empty", bot: "Maw", secret: "letmein" },
      // A route that exists despite the `add` gate (hand-edited config, or written by an
      // older build). The server must refuse it rather than wake on any POST.
      { name: "nosecret", bot: "Maw", subject: "x {verdict}" },
      { name: "reallyopen", bot: "Maw", open: true, subject: "x {verdict}" },
    ],
  };
  server = hook.createServer({
    config: cfg,
    handle: "term_test",
    // The wake is the one part of the request path that talks to the world, so it
    // is replaced here and exercised for real in hook-live.mjs. Everything the
    // handler decides before and after the wake is asserted against this seam.
    wake: async (route, { subject, body, address, handle }) => {
      woken.push({ name: route.name, subject, body, address, handle });
      if (route.bot === "no-bot-named-this") return { ok: false, error: "There is no bot named no-bot-named-this on this computer" };
      return { ok: true, messageId: "msg_test_1" };
    },
    onWake: (e) => noticed.push(e.route),
  });
  await new Promise((res) => server.listen({ port: 0, host: "127.0.0.1" }, res));
  port = server.address().port;
});

test("GET /health reports ok and the route count", async () => {
  const r = await req("GET", "/health");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.routes, 6);
});

test("GET /hooks lists names and filters without secrets", async () => {
  const r = await req("GET", "/hooks");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.routes.map((x) => x.name), ["ci", "open", "no-bot", "empty", "nosecret", "reallyopen"]);
  assert.ok(!JSON.stringify(r.json).includes("letmein"), "a secret leaked through /hooks");
  assert.equal(r.json.routes[0].secret, "set");
  assert.equal(r.json.routes[0].filter.path, "body.action");
});

test("an accepted POST is 202, queues once, and carries the rendered wake", async () => {
  const before = woken.length;
  const r = await req("POST", "/hook/ci", { body: '{"action":"completed","repository":{"name":"repo"}}', token: "letmein" });
  assert.equal(r.status, 202);
  assert.equal(r.json.queued, true);
  assert.equal(r.json.messageId, "msg_test_1");
  assert.equal(woken.length - before, 1, "one POST must be exactly one wake");
  assert.deepEqual(noticed.slice(-1), ["ci"], "the accepted POST must also reach onWake, once");
  const w = woken[woken.length - 1];
  assert.equal(w.subject, "CI completed");
  assert.deepEqual(w.address, ["--chat", "new"]);
  assert.equal(w.handle, "term_test", "the configured sender handle must reach the send");
  assert.match(w.body, /repo/);
});

test("a token via query param works the same as the header", async () => {
  const r = await req("POST", "/hook/ci?token=letmein", { body: '{"action":"completed"}' });
  assert.equal(r.status, 202);
});

test("an unknown route is 404 and names what does exist", async () => {
  const r = await req("POST", "/hook/nope", { body: "{}" });
  assert.equal(r.status, 404);
  assert.deepEqual(r.json.known, ["ci", "open", "no-bot", "empty", "nosecret", "reallyopen"]);
});

// The three cases named in the review, together on one route each, so "unsigned POSTs are
// refused" is a tested contract rather than a paragraph. `nosecret` is a route that exists
// without a secret (hand-edited config or an older build); `reallyopen` is the --open
// opt-out. A hand-edited config must never be the way to get back an open route.
test("a secretless route refuses every POST, and says why", async () => {
  const before = woken.filter((w) => w.name === "nosecret").length;
  const r = await req("POST", "/hook/nosecret", { body: '{"action":"completed"}', token: null });
  assert.equal(r.status, 401, "a route with no secret must never wake on an unsigned POST");
  assert.match(r.json.error, /has no secret/);
  assert.match(r.json.error, /--secret/, "the refusal should name the fix");
  // Even a token does not help: there is no secret to compare it against.
  assert.equal((await req("POST", "/hook/nosecret", { body: "{}", token: "anything" })).status, 401);
  assert.equal(woken.filter((w) => w.name === "nosecret").length, before, "a refused route must not wake");
  // The opt-out works, so the refusal is a choice and not a dead end.
  assert.equal((await req("POST", "/hook/reallyopen", { body: '{"v":1}', token: null })).status, 202);
});

test("a bad token is 401, absent token too", async () => {
  assert.equal((await req("POST", "/hook/ci", { body: '{"action":"completed"}', token: "wrong" })).status, 401);
  const noTok = await req("POST", "/hook/ci", { body: '{"action":"completed"}', token: null });
  assert.equal(noTok.status, 401, "a route with a secret must refuse an unauthenticated POST");
  assert.equal((await req("POST", "/hook/ci?token=wrong", { body: "{}", token: null })).status, 401, "a bad query token must not pass either");
  assert.equal(woken.filter((w) => w.name === "ci" && w.subject === undefined).length, 0);
});

// 202 with queued:false is the contract for a filter miss: the caller's pipeline
// must not go red because this route only cares about one action.
test("a filter miss is 202, wakes nobody, and does not reach the wake seam", async () => {
  const before = woken.length;
  const r = await req("POST", "/hook/ci", { body: '{"action":"requested"}', token: "letmein" });
  assert.equal(r.status, 202);
  assert.equal(r.json.queued, false);
  assert.equal(r.json.filtered, true);
  assert.equal(woken.length, before, "a filtered event must not reach the wake");
});

// The query form is accepted (some senders cannot set a header) but must be visible, and
// the header form must stay quiet, or the warning is noise nobody reads.
test("a token in the query string is accepted and flagged, a header token is not", async () => {
  woken.length = 0;
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c) => { lines.push(String(c)); return true; };
  try {
    assert.equal((await req("POST", "/hook/ci?token=letmein", { body: '{"action":"completed"}', token: null })).status, 202);
    assert.equal((await req("POST", "/hook/ci", { body: '{"action":"completed"}', token: "letmein" })).status, 202);
  } finally {
    process.stdout.write = write;
  }
  const flagged = lines.filter((l) => /token-in-url/.test(l));
  assert.equal(flagged.length, 1, `expected exactly one token-in-url line, got ${flagged.length}`);
  assert.equal(lines.filter((l) => /matched woke/.test(l)).length, 2, "both forms must still wake");
  // Both POSTs reached the wake, so the flag is about how the token travelled, not whether
  // the request was honoured.
  assert.equal(woken.filter((w) => w.name === "ci").length, 2);
});

test("GET on a hook path is 405, not a silent 202", async () => {
  assert.equal((await req("GET", "/hook/ci")).status, 405);
});

test("an unknown path is 404", async () => {
  assert.equal((await req("POST", "/nope", { body: "{}" })).status, 404);
  assert.equal((await req("GET", "/hook")).status, 404);
});

// The default budget is the ~4 KB raw-body cap. Over it is a 413 that says which
// limit was hit - and the CONNECTION must survive it, because a caller that reuses
// the socket (curl with several POSTs, most proxies) would otherwise see a hang up
// on its next request instead of this verdict.
test("a body over the route budget is a 413 verdict, and the connection survives", async () => {
  const agent = new http.Agent({ keepAlive: true });
  const big = await req("POST", "/hook/empty", { body: "z".repeat(hook.RAW_BODY_CAP + 1), agent });
  assert.equal(big.status, 413);
  assert.match(big.json.error, /budget/);
  const next = await req("GET", "/health", { agent });
  assert.equal(next.status, 200, "the keep-alive connection died with the 413");
  agent.destroy();
});

// Far over: the process-level cap, where reading the body at all is the problem.
// Far over: the process-level cap, where reading the body at all is the problem.
// The socket is expected to die here; the listener must not.
test("a body over the hard cap is a 413, and the listener survives", async () => {
  const r = await req("POST", "/hook/empty", { body: "z".repeat(hook.MAX_BODY_BYTES * 4 + 1024) }).catch((e) => ({ status: 0, json: { error: e.code || e.message } }));
  assert.equal(r.status, 413, JSON.stringify(r.json));
  assert.equal((await req("GET", "/health")).status, 200, "the listener died on an oversized body");
});

test("an empty body is a valid event", async () => {
  const r = await req("POST", "/hook/empty", { body: "" });
  assert.equal(r.status, 202, r.raw);
  const w = woken[woken.length - 1];
  // No subject in the route means the named fallback plus the verdict, never an
  // empty --subject (which the CLI refuses outright) and never a name alone.
  assert.equal(w.subject, "hook empty: no verdict in payload");
  // Empty means empty. `{}` in the wake would tell the bot a JSON object arrived
  // when what arrived was nothing, and `{}` is also what an unparsable body looks
 // like after the JSON attempt fails - the two would be indistinguishable.
  assert.equal(w.body, "(no body)");
});

// A route that cannot address anyone is a 500 on that route, and must not take the
// listener down with it.
test("a misconfigured route is a 500 verdict, and the server survives", async () => {
  const r = await req("POST", "/hook/no-bot", { body: "{}" });
  assert.equal(r.status, 500);
  assert.match(r.json.error, /no bot/);
  assert.equal((await req("GET", "/health")).status, 200, "the listener died with the bad route");
});

// A send the CLI refuses is 502. Reporting 202 would tell the caller's CI the wake
// landed when nothing was sent.
test("a refused send is 502 with the CLI's reason", async () => {
  const r = await req("POST", "/hook/open", { body: '{"action":"x"}' });
  assert.equal(r.status, 502);
  assert.equal(r.json.queued, false);
  assert.match(r.json.error, /no bot named/);
});

test("a non-JSON body reaches the wake as text and matches no filter", async () => {
  const before = woken.length;
  const r = await req("POST", "/hook/empty", { body: "just text" });
  assert.equal(r.status, 202);
  assert.equal(woken.length, before + 1);
  assert.match(woken[woken.length - 1].body, /just text/);
  const f = await req("POST", "/hook/ci", { body: "completed", token: "letmein" });
  assert.equal(f.json.filtered, true, "a text body must not satisfy a path filter");
});

// Two POSTs at once: the wake is awaited, so both must complete. A handler that
// blocked the event loop would serialise them or time one out.
// A body that is not JSON arrives as text. It must stay text: turning it into `{}`
// would put a payload in the wake that the sender never sent, and be indistinguishable
// from a real empty JSON body.
test("a text body is carried as text, and is not confused with an empty one", async () => {
  await req("POST", "/hook/empty", { body: "plain text event" });
  const w = woken[woken.length - 1];
  assert.match(w.body, /plain text event/);
  assert.notEqual(w.body, "(no body)");
  assert.notEqual(w.body, "body:\n{}");
});

test("concurrent POSTs are both answered", async () => {
  const rs = await Promise.all([
    req("POST", "/hook/empty", { body: '{"i":1}' }),
    req("POST", "/hook/empty", { body: '{"i":2}' }),
    req("POST", "/hook/empty", { body: '{"i":3}' }),
  ]);
  assert.deepEqual(rs.map((r) => r.status), [202, 202, 202]);
});

test("server teardown", async () => {
  await new Promise((res) => server.close(res));
});
