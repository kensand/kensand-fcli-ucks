// doctor: the argument contract and the verdict rules, offline.
//
// WHAT `f doctor` IS, and therefore what is worth testing. It answers "is this tool/uck actually
// alive?" — a question whose failure mode is a healthy-looking answer from a check that never ran.
// Its own source documents three such accidents: `f doctor --json` once resolved "--json" as a UCK
// NAME and printed a fabricated `MISSING --json` row at exit 0; a creds gate whose target list
// parsed to empty printed nothing and looked like a clean pass; and a `--version` probe that
// reports OK on any exit code, so a tool that prints nothing needs its own state (SILENT). Those
// are the classes this file pins. They are contract/verdict bugs, visible without touching a live
// service, which is the only kind of test doctor can honestly have: a full layer probe runs
// `f creds ls`, `git status` in three buckets and `getent` on four hosts.
//
// WHAT IS PROVEN OFFLINE, and how:
//   - The flag contract. doctor declares no argv hook, so f hands it `args = {_: rawArgv}` and
//     `--json`/`--all` are POSITIONALS. It reads the raw argv itself and ORs three sources. Every
//     flag row here asserts both halves: the flag changed the OUTPUT SHAPE, and no flag token
//     appears in any row.
//   - The verdict vocabulary and the exit-code coupling (OK/INFO never degrade; anything else
//     makes exit 1), and the rule the SKILL states: branch on `.state`, never on a row's presence.
//   - `--all`'s bucket walk, against a scratch HOME containing ucks I wrote — including a
//     deliberately broken one, so the gate is shown to reject, not just to accept.
//   - A named uck that is not in any bucket, and one whose register() lies, from the same fixture.
//   - "a probe that cannot run must never report healthy", via the uck's own documented
//     diagnostic-injection seam (F_CREDS_LOCK_DIAG / F_VW_FIXTURE_FILE — see below).
//
// THE TWO INJECTION SEAMS ARE THE UCK'S, NOT MINE. F_CREDS_LOCK_DIAG substitutes the execFile
// rejection that a LOCKED store produces; F_VW_FIXTURE_FILE feeds captured `vaultwarden status`
// text to the decision code so the vault branch can be exercised without a login attempt (a
// repeated 400 can lock the account). Neither is set by any production path. Using them is the
// difference between proving a FAIL branch and asserting its comment.
//
// WHAT IS NOT PROVEN, stated so nobody mistakes the count for coverage: the real layer probe
// (it would shell out to `f`, `git` and `getent` against this machine's live config), the patrol
// name-resolution block, the mirror-shape gate, and the bare `f <uck>` CLI probe inside
// `--all`/named-uck mode — the driver stubs child_process, so that probe sees an empty stdout and
// every uck would report "printed nothing". A green run here therefore says nothing about whether
// THIS machine is healthy; it says the rules that decide health are still the documented ones.
// The rows that would need the live layer are marked with the reason instead of faked.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drive, strippedSource, tempHome } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const LIVE = "needs the real layer: it runs `f`, `git` and `getent` against this machine, and the driver stubs child_process (a stubbed answer would be a fabricated health report)";

/**
 * A scratch HOME laid out the way doctor expects a real one: three bucket dirs (two of which it
 * must skip), a fake installed `f`, and ucks whose source is written from the case.
 *
 * WHY A FAKE `f` ON PATH. doctor probes named commands with `command -v <cmd>` then `<cmd>
 * --version`, so the tool rows are decided by PATH contents — which a test can own. The script
 * answers `--version` with the text named by FAKE_VERSION, and exits 127 on nothing else, so a
 * MISSING/FAIL/SILENT row can be manufactured by writing three lines of shell instead of
 * installing and breaking real tools on the operator's box.
 */
function doctorHome({ ucks = {}, buckets = ["kensand-fcli-ucks"], bin = {} } = {}) {
  const home = tempHome("f-doctor-");
  for (const b of buckets) {
    const root = path.join(home, ".f/ucks", b);
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(path.join(root, ".git"), { recursive: true }); // a bucket is a git dir to doctor
    for (const [name, src] of Object.entries(ucks)) {
      fs.mkdirSync(path.join(root, name), { recursive: true });
      fs.writeFileSync(path.join(root, name, "index.js"), src);
    }
  }
  const bindir = path.join(home, ".bin");
  fs.mkdirSync(bindir, { recursive: true });
  for (const [cmd, spec] of Object.entries(bin)) {
    const body =
      spec === "silent"
        ? "#!/bin/sh\nexit 0\n"
        : spec === "fail"
          ? "#!/bin/sh\nexit 3\n"
          : `#!/bin/sh\ncase "$1" in --version) echo "${spec}";; esac\n`;
    fs.writeFileSync(path.join(bindir, cmd), body, { mode: 0o755 });
  }
  return { home, bindir };
}

/** A uck that passes every static gate: name matches, run is a function, no flag blindness. */
const goodUck = (name) =>
  `export function register() {
  return { name: ${JSON.stringify(name)}, desc: "d", run: (argv) => { if (argv.includes("--json")) process.stdout.write("{}\\n"); } };
}
`;

function doctor(tokens, { home, env = {}, stub = true, ...rest } = {}) {
  const h = home ?? doctorHome().home;
  return drive(MODULE, {
    argv: tokens, // doctor's run() reads the RAW argv as its first argument
    args: { _: tokens },
    home: h,
    // stub=false is what the tool-probe rows below need, and it is SAFE here for a specific
    // reason: doctor's own header commits to read-only probes — `command -v`, `--version`, `git
    // status --porcelain`, `getent ahosts`, and `f creds <ls|get|has>` (never set/delete). So
    // letting execFile reach the scratch bin/ only runs the shell scripts this fixture wrote.
    // Everything else stays stubbed: drive() still points HOME at the scratch directory and the
    // real `f` is shadowed by the fake one at the front of PATH.
    stubChild: stub,
    env: { PATH: process.env.PATH, ...env },
    ...rest,
  });
}

const rowsOf = (out) => {
  const doc = JSON.parse(out);
  return doc.rows ?? [];
};

// ---- the flag contract, which is the reason this uck has its own war story ----

test("--json yields one JSON document, and the flag is never a target name", () => {
  // The regression, in its original shape: `--json` was stripped from the TARGET list but not
  // consumed as a flag, so doctor resolved it as a uck name and printed
  // `MISSING --json  no index.js in any bucket` — a fabricated row, at exit 0, about a flag.
  const r = doctor(["--json"], { env: { F_CREDS_LOCK_DIAG: "1" } });
  const doc = JSON.parse(r.out);
  assert.equal(doc.mode, "layer", r.out);
  assert.ok(Array.isArray(doc.rows) && doc.rows.length > 0, "a layer report always has rows: " + r.out);
  assert.ok(!r.out.includes("--json"), "a flag token must never appear in the payload: " + r.out);
  assert.doesNotMatch(r.out, /no index\.js in any bucket/, "that row would be about the flag, not a uck");
  // Exit code is asserted where the vocabulary rule is asserted (see below): the default layer
  // report on a scratch HOME legitimately contains MISSING rows, so exit 1 is correct here and
  // asserting 0 would have been me wanting a green rather than reading the report.
  assert.equal(r.code, 1, "a scratch HOME has missing dirs, so DEGRADED is the honest verdict");
});

test("--all walks the buckets and the JSON carries a mode the caller can branch on", () => {
  const { home } = doctorHome({ ucks: { alpha: goodUck("alpha") } });
  const r = doctor(["--all", "--json"], { home });
  const doc = JSON.parse(r.out);
  assert.equal(doc.mode, "ucks", "`--all` is a different report and must say so: " + r.out.slice(0, 120));
  assert.ok(doc.rows.some((x) => x.cmd === "alpha"), "the fixture uck must appear: " + r.out);
  assert.ok(!r.out.includes("--all"), r.out);
  for (const k of ["health", "ok", "total", "rows"]) assert.ok(k in doc, `${k} missing from the machine contract`);
});

test("the layer report is the default mode; --json is what switches it to JSON", () => {
  // The two ways to ask the same question, and the mode is the only thing that differs. Both are
  // asserted because the earlier bug was in exactly this seam: a flag that was recognised for one
  // purpose and leaked into the target list for another.
  const json = doctor(["--json"], { env: { F_CREDS_LOCK_DIAG: "1" } });
  const doc = JSON.parse(json.out);
  assert.equal(doc.mode, "layer");
  assert.match(json.out, /"home":/);
  assert.match(json.out, /"generatedAt":/);
  assert.ok(path.isAbsolute(doc.home), "the report names the HOME it audited: " + doc.home);

  const text = doctor([], { env: { F_CREDS_LOCK_DIAG: "1" } });
  assert.equal(text.code, 1, "a scratch HOME cannot be healthy; see the exit-code row below");
  assert.doesNotMatch(text.out, /^\{/, "without --json the answer is prose rows, not JSON");
  assert.deepEqual(
    new Set(rowsOf(json.out).map((r) => r.cmd)),
    // The summary line is `HEALTHY\t3/17 checks ok — …`, which also contains a tab: drop any
    // line whose second field is not a cmd-shaped token, or the comparison grades my parser.
    new Set(
      text.out
        .trim()
        .split("\n")
        .filter((l) => /^(OK|INFO|RISK|FAIL|MISSING|SILENT)\t/.test(l))
        .map((l) => l.split("\t")[1]),
    ),
    "--json and the text form must be the SAME rows, differently printed",
  );
});

test("the text form is one STATE-prefixed row per line, so a human can grep the verdict", () => {
  const r = doctor([], { env: { F_CREDS_LOCK_DIAG: "1" } });
  const lines = r.out.trim().split("\n");
  const bad = lines.filter((l) => /^(OK|INFO|RISK|FAIL|MISSING|SILENT)\t/.test(l));
  assert.ok(bad.length >= 3, "the report is tab-separated STATE\\tcmd\\tdetail: " + r.out.slice(0, 200));
  assert.match(lines.at(-1), /^(HEALTHY|DEGRADED)\t\d+\/\d+ checks ok/, "the summary is the last line: " + lines.at(-1));
});

test("--help prints usage on stdout at exit 0 and runs no probe", () => {
  const r = doctor(["--help"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /usage: f doctor \[--all\] \[--json\] \[uck \.\.\.\]/);
  assert.match(r.out, /branch on \.state, never on a row's presence/, "the vocabulary rule belongs in the usage text");
  assert.match(r.out, /exit: 0 healthy, 1 anything degraded/);
  assert.equal(r.record.child.length, 0, "help must not probe the machine: " + JSON.stringify(r.record.child));
});

// ---- the verdict vocabulary and its coupling to the exit code ----

test("exit code is derived from `.state`, and INFO never degrades the layer", () => {
  // The rule the SKILL states and the JSON contract depends on: `state` IS the verdict. INFO rows
  // (mirror-shape notes, resolved-host counts) are observations, not faults — raising them to
  // DEGRADED would make doctor exit 1 forever on a healthy box and train everyone to ignore the
  // code. Asserted against the uck's own rule rather than a fixture, because a fixture that
  // produced one INFO row would need the live creds store.
  const { src } = strippedSource(MODULE);
  assert.match(src, /rows\.filter\(\(r\) => r\.state !== "OK" && r\.state !== "INFO"\)/);
  assert.match(src, /process\.exitCode = bad\.length \? 1 : 0/);
  assert.match(src, /const health = bad\.length \? "DEGRADED" : "HEALTHY"/);
  // A UCK report uses the same rule; the two must not drift.
  assert.match(src, /const bad = uckRows\.filter\(\(r\) => r\.state !== "OK"\)/);
});

test("every state in the vocabulary is reachable, and each is documented", () => {
  // A consumer branches on state. If a state exists in code but not in the docs, that branch is
  // guesswork; if it is in the docs but not produced, a consumer waits for a row that never comes.
  const { src } = strippedSource(MODULE);
  const produced = [...new Set([...src.matchAll(/state: "([A-Z]+)"/g)].map((m) => m[1]))].sort();
  for (const s of ["OK", "INFO", "RISK", "FAIL", "MISSING", "SILENT"]) {
    assert.ok(produced.includes(s), `${s} is documented but never produced`);
  }
  assert.ok(produced.includes("RISK"), "the half-degraded vocabulary is the point of this uck");
});

test("SILENT is a distinct state, because exit 0 with no output is not health", async () => {
  // The trap the uck exists for, manufactured with three lines of shell: a fake `jq` on PATH that
  // exits 0 and prints nothing. A probe that only checks the exit code calls that OK.
  const { home, bindir } = doctorHome({ bin: { f: "f 0.0.0-test", qmd: "silent", node: process.version, git: "git 2.0", jq: "jq-1.7" } });
  const r = doctor(["--json"], {
    home,
    stub: false,
    env: { PATH: `${bindir}:${process.env.PATH}`, F_CREDS_LOCK_DIAG: "1" },
  });
  // Two things had to be true for this row to measure anything, and both were wrong first:
  // PATH must be overridden EXPLICITLY (the child otherwise inherits the parent's PATH, so the
  // scratch bin/ is invisible and every tool row reads MISSING), and child_process must NOT be
  // stubbed (the stub answers "" for every command, which is also MISSING). Both failures looked
  // identical from the report — an instrument printing a true verdict about the wrong thing.
  const rows = rowsOf(r.out);
  const silent = rows.find((x) => x.cmd === "qmd");
  assert.ok(silent, "the tool rows come from PATH, which this fixture owns: " + r.out.slice(0, 300));
  assert.equal(silent.state, "SILENT", "exit 0 + empty --version is its own verdict: " + JSON.stringify(silent));
  assert.match(silent.detail, /exit 0, empty --version @ /, silent.detail);
  const ok = rows.find((x) => x.cmd === "jq");
  assert.equal(ok.state, "OK");
  assert.match(ok.detail, /jq-1\.7 @ /, "an OK row names the version AND the path: " + ok.detail);
  assert.equal(r.code, 1, "a SILENT tool must degrade the report: " + r.code);
});

test("a command missing from PATH is MISSING, not FAIL", async () => {
  const { home, bindir } = doctorHome({ bin: { f: "f 0.0.0-test", node: process.version, git: "git 2.0", jq: "jq-1.7" } });
  const r = doctor(["--json"], { home, stub: false, env: { PATH: bindir, F_CREDS_LOCK_DIAG: "1" } });
  const qmd = rowsOf(r.out).find((x) => x.cmd === "qmd");
  assert.equal(qmd.state, "MISSING");
  assert.equal(qmd.detail, "not on PATH");
  assert.equal(r.code, 1);
});

test("a probe that cannot run is a ROW, never a silent pass", () => {
  // The documented accident: an early `return` in that branch skipped every remaining gate, so a
  // LOCKED creds store printed no row at all and the layer looked clean. The fix pushes a FAIL
  // into the shared accumulator. F_CREDS_LOCK_DIAG is the uck's own injection point for exactly
  // this branch, so the FAIL direction is proven rather than asserted from its comment.
  const r = doctor(["--json"], { env: { F_CREDS_LOCK_DIAG: "1" } });
  const rows = rowsOf(r.out);
  const redaction = rows.find((x) => x.cmd === "creds-redaction");
  assert.ok(redaction, "a could-not-read verdict must exist as a row: " + r.out.slice(0, 300));
  assert.equal(redaction.state, "FAIL");
  assert.match(redaction.detail, /NOT checked at\s*?all|NOT checked at all/, redaction.detail);
  assert.match(redaction.detail, /COULD-NOT-READ/, "it must not be misread as 'no creds configured': " + redaction.detail);
  assert.match(redaction.detail, /injected: store unreadable/, "the fixture announces itself: " + redaction.detail);
  assert.equal(r.code, 1, "a check that did not run cannot be a pass");
});

test("an empty probe set is a FAIL row, not an empty report", () => {
  // "A gate whose target list is silently empty prints byte-identical output to one that checked
  // everything and found nothing" — the uck's own words about an earlier version of itself. Two
  // guards exist; both are asserted so neither can be "simplified" away.
  const { src } = strippedSource(MODULE);
  assert.match(src, /if \(rows\.length === 0\) \{[\s\S]{0,200}no checks ran — cannot claim the layer is healthy/);
  assert.match(src, /localNames\.length === 0/);
  assert.match(src, /A probe that cannot run must never report a healthy layer/);
});

// ---- the --all / named-uck audit, against ucks I wrote ----

test("a named uck that exists nowhere is a FAIL row, not an invented MISSING", () => {
  const { home } = doctorHome({ ucks: { alpha: goodUck("alpha") } });
  const r = doctor(["no-such-uck", "--json"], { home });
  const rows = rowsOf(r.out);
  assert.equal(rows.length, 1, r.out);
  assert.deepEqual(rows[0], { state: "FAIL", cmd: "no-such-uck", detail: "no index.js in any bucket" });
  assert.equal(r.code, 1);
});

test("register() is imported and its shape is checked, not assumed", () => {
  const cases = [
    { src: `export function register() { return { name: "wrong", desc: "d", run: () => {} }; }`, want: /register\(\) name is "wrong"/ },
    { src: `export function register() { return { name: "beta", desc: "d", run: "nope" }; }`, want: /run is string, not a function/ },
    { src: `export default {};`, want: /register is not a function/ },
    { src: `export function register() { throw new Error("boom at import"); }`, want: /import: boom at import/ },
  ];
  for (const [i, c] of cases.entries()) {
    const { home } = doctorHome({ ucks: { beta: c.src } });
    const r = doctor(["beta", "--json"], { home });
    const row = rowsOf(r.out)[0];
    assert.equal(row.state, "FAIL", `case ${i}: ${JSON.stringify(row)}`);
    assert.match(row.detail, c.want, `case ${i}: ${row.detail}`);
  }
});

test("a uck that reads args.<flag> without tokenising argv is reported as flag-blind", () => {
  // The check that fired on doctor itself. Written as a fixture because the only way to test a
  // static gate is a source that violates it: this uck documents --json and reads args.json, with
  // no argv hook and no `=== "--json"` comparison anywhere, so the flags are always undefined.
  const blind = `export function register() {
  return {
    name: "blind",
    desc: "usage: f blind --json",
    run: (_argv, args) => { if (args.json) process.stdout.write(JSON.stringify({}) + "\\n"); },
  };
}
`;
  const { home } = doctorHome({ ucks: { blind } });
  const r = doctor(["blind", "--json"], { home });
  const row = rowsOf(r.out)[0];
  assert.equal(row.state, "FAIL", JSON.stringify(row));
  assert.match(row.detail, /reads args\.json but declares no argv hook and never tokenises raw argv/, row.detail);
});

test("a uck that documents --json with no serializer on stdout is reported", () => {
  const mute = `export function register() {
  return { name: "mute", desc: "usage: f mute --json", run: (argv) => { if (argv.includes("--json")) console.log("here are your results"); } };
}
`;
  const { home } = doctorHome({ ucks: { mute } });
  const r = doctor(["mute", "--json"], { home });
  const row = rowsOf(r.out)[0];
  assert.equal(row.state, "FAIL", JSON.stringify(row));
  assert.match(row.detail, /documents --json but has no JSON serializer on stdout/, row.detail);
});

test("an audit row states what it did NOT verify", () => {
  // `--all` runs ONE bare invocation per uck, so a --json path is matched statically and never
  // executed. The OK row carries `verified` and `jsonMode` to say so; an OK row that a consumer
  // reads as "every flag works" is the next fabrication.
  const { home } = doctorHome({ ucks: { alpha: goodUck("alpha") } });
  const { src } = strippedSource(MODULE);
  assert.match(src, /verified: "bare invocation \+ static source gates"/);
  assert.match(src, /jsonMode: src \? \/\--json\/\.test\(src\) : null/);
  // And the CLI probe itself is unreachable offline, so the row that WOULD assert it is explicit.
  const r = doctor(["alpha", "--json"], { home });
  const row = rowsOf(r.out)[0];
  assert.ok(
    row.state === "FAIL" && /no JSON serializer|printed nothing/.test(row.detail),
    "with child_process stubbed the bare `f alpha` probe sees empty stdout — so this suite cannot certify any uck as OK: " + JSON.stringify(row),
  );
});

test("--all finds only directories that contain index.js, in every bucket that exists", () => {
  const { home } = doctorHome({
    buckets: ["kensand-fcli-ucks", "ucks"],
    ucks: { alpha: goodUck("alpha"), },
  });
  const root = path.join(home, ".f/ucks", "ucks");
  fs.mkdirSync(path.join(root, "not-a-uck"), { recursive: true }); // a directory that is not a uck
  fs.mkdirSync(path.join(root, "gamma"), { recursive: true });
  fs.writeFileSync(path.join(root, "gamma", "index.js"), goodUck("gamma"));
  const doc = JSON.parse(doctor(["--all", "--json"], { home }).out);
  const names = doc.rows.map((r) => r.cmd);
  assert.ok(names.includes("alpha") && names.includes("gamma"), "both buckets are walked: " + names.join(","));
  assert.ok(!names.includes("not-a-uck"), "a directory without index.js is not a uck: " + names.join(","));
});

// ---- what an offline harness must not pretend to cover ----

test("the live-layer calls are still there, so this suite's scope notes are not stale", () => {
  // The scope note in this header is only true while those calls exist. Asserting the note's own
  // wording would be a vacuous assertion (I wrote it, so it passes), so the row asserts the real
  // thing instead: the four live calls are present in the uck. If one disappears, the offline
  // claim above has to be re-derived rather than left standing on its own text.
  const { src } = strippedSource(MODULE);
  for (const live of [
    'await run("f", ["creds", "ls", "--all"]',
    "await run(\"f\", [name]",
    'run("getent", ["ahosts", host]',
    '"status", "--porcelain=v1", "--branch"',
  ]) {
    assert.ok(src.includes(live), `the live call disappeared — this file's scope notes are stale:\n  ${live}`);
  }
});

test("the vault branch is reachable through the uck's own fixture seam", () => {
  // F_VW_FIXTURE_FILE exists so a captured `vaultwarden status` can drive the decision code
  // without a login attempt (a repeated 400 risks lockout). Offline the `status` CALL itself is
  // stubbed, so what is provable here is the branch logic's source contract: refused-login and
  // transport are DIFFERENT verdicts, because they have different fixes and only one of them must
  // never be retried.
  const { src } = strippedSource(MODULE);
  assert.match(src, /const refused = \/token refresh failed\|session failed\|HTTP 400\//);
  assert.match(src, /const transport = \/ECONNREFUSED\|ENOTFOUND\|ETIMEDOUT\|EAI_AGAIN\|fetch failed\/i/);
  assert.match(src, /Do not retry a login \(lockout risk\)/);
  assert.match(src, /process.env\.F_VW_FIXTURE_FILE/, "the seam is still there; the row above is why it exists");
});
