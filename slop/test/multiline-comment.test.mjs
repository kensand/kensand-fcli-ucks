// The multiline-comment rule: `fmt:multiline-comment` for --code source files.
//
// WHAT IT IS. A comment block is a stack of comment-only lines: `//` runs
// (js/ts/go/rs/c), `#` runs (py/sh/rb/yaml) or a `/* ... */` block. Kenny's
// spec note is "multi-line comment warnings rank by length": the rule is a
// measured FLAG, never a fix, with a severity ramp on the block's line count.
// One or two lines is a note and does not hit; three lines is a warning
// (0.625); six or more is an error (1.0). It applies only on the --code path —
// a prose file (and stdin) never hears about it.
//
// These tests pin: the ramp (exact scores), the CLI verdicts through --code,
// that a 1-line comment and a clean source file are silent, that --fix never
// rewrites a flagged comment, that --rules lists the rule with its range, and
// that --json carries the severity and level.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RULES } from "../index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures", "comments");
const cli = path.join(here, "helpers", "cli.mjs");

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    input: opts.stdin ?? "",
    timeout: 30000,
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  if (r.error) throw r.error;
  if (r.signal) assert.fail(`f slop was killed by ${r.signal} running: ${args.join(" ")}`);
  return { out: r.stdout, err: r.stderr, code: r.status };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-mlc-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
function write(name, text) {
  const p = path.join(tmp, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}
const fixture = (name) => fs.readFileSync(path.join(fixtures, name), "utf8");

const { scanText, multilineCommentSeverity, MAX_COMMENT_LINES, severityOf, classify, DEFAULT_WARN_AT, DEFAULT_FAIL_AT } = RULES;
const TH = { warnAt: DEFAULT_WARN_AT, failAt: DEFAULT_FAIL_AT };

// ---- the measurement curve ----------------------------------------------

test("multilineCommentSeverity: 0 at <= 2 lines, ramps 0.625 at 3 to 1.0 at 6", () => {
  for (const n of [0, 1, 2]) assert.equal(multilineCommentSeverity(n), 0, `${n} lines is a note, not a hit`);
  assert.equal(MAX_COMMENT_LINES, 2);
  assert.equal(multilineCommentSeverity(3), 0.625);
  assert.equal(multilineCommentSeverity(4), 0.75);
  assert.equal(multilineCommentSeverity(5), 0.875);
  assert.equal(multilineCommentSeverity(6), 1);
  assert.equal(multilineCommentSeverity(60), 1, "clamped to 1");
  assert.ok(multilineCommentSeverity(4) > multilineCommentSeverity(3), "longer is worse");
  assert.equal(classify(multilineCommentSeverity(3), TH), "warning");
  assert.equal(classify(multilineCommentSeverity(4), TH), "error");
  for (const n of [0, 2, 3, 4, 5, 6, 100]) {
    const s = multilineCommentSeverity(n);
    assert.ok(s >= 0 && s <= 1, `multilineCommentSeverity(${n}) out of [0,1]: ${s}`);
  }
});

test("the two-line band in the severity table is the --rules floor, below warn-at", () => {
  assert.equal(severityOf("fmt:multiline-comment"), 0.17);
  assert.equal(classify(severityOf("fmt:multiline-comment"), TH), "info");
});

// ---- scanText: the hit shape and the trigger -----------------------------

test("scanText with code:true and a .js file flags a 3-line // run at 0.625 and ignores a 1-line comment", () => {
  const three = scanText(fixture("three-line.js"), { code: true, file: "three-line.js" });
  const hits = three.hits.filter((h) => h.rule === "fmt:multiline-comment");
  assert.equal(hits.length, 1, JSON.stringify(three.hits));
  assert.equal(hits[0].line, 1);
  assert.equal(hits[0].action, "flag");
  assert.equal(hits[0].severity, 0.625);
  assert.ok(!("fix" in hits[0]), "a flag must never carry a fix");
  const one = scanText(fixture("one-line.js"), { code: true, file: "one-line.js" });
  assert.deepEqual(one.hits.filter((h) => h.rule === "fmt:multiline-comment"), [], "one comment line is not a block");
});

test("severity climbs with the block's line count: 3 -> 0.625, 4 -> 0.75, 6 -> 1.0", () => {
  const sev = (name, file) => {
    const h = scanText(fixture(name), { code: true, file }).hits.find((h) => h.rule === "fmt:multiline-comment");
    assert.ok(h, `${name} must flag`);
    return h.severity;
  };
  assert.equal(sev("three-line.js", "three-line.js"), 0.625);
  assert.equal(sev("four-line.py", "four-line.py"), 0.75);
  assert.equal(sev("six-line.js", "six-line.js"), 1);
  assert.ok(sev("six-line.js", "six-line.js") > sev("four-line.py", "four-line.py"));
  assert.ok(sev("four-line.py", "four-line.py") > sev("three-line.js", "three-line.js"));
});

test("a /* ... */ block flags (C) and a # run flags (Python)", () => {
  for (const [name, lines, sev] of [["block.c", 4, 0.75], ["four-line.py", 4, 0.75], ["three-line.js", 3, 0.625]]) {
    const h = scanText(fixture(name), { code: true, file: name }).hits.find((x) => x.rule === "fmt:multiline-comment");
    assert.ok(h, `${name} must flag`);
    assert.equal(h.severity, sev, name);
    assert.match(h.text, new RegExp(`^${lines}-line comment block$`));
  }
});

test("a /* inside a string literal (a glob such as **/*.ts) does not open a comment block", () => {
  // Regression: blockOpen used to match /\*\// anywhere on a line, so a glob
  // string opened a "comment block" that ran until a line ending in */ or EOF.
  const src = [
    "const ts = ['**/*.ts', '**/*.tsx'];",
    "const other = '**/*.mjs';",
    "const a = 1;",
    "const b = 2;",
    "const c = 3;",
    "export default [ts, other, a, b, c];",
    "",
  ].join("\n");
  const hits = scanText(src, { code: true, file: "eslint.config.mjs" }).hits.filter((h) => h.rule === "fmt:multiline-comment");
  assert.deepEqual(hits, [], "a glob in a string is not a comment block");
  // A real /* ... */ block still flags (block.c is the positive control).
  const real = scanText(fixture("block.c"), { code: true, file: "block.c" }).hits.find((h) => h.rule === "fmt:multiline-comment");
  assert.ok(real, "a real /* ... */ block must still flag");
});

test("the rule is --code only: no code option, and prose files, never hit", () => {
  const src = fixture("three-line.js");
  assert.deepEqual(scanText(src).hits.filter((h) => h.rule === "fmt:multiline-comment"), [], "no code option -> no comment rule");
  assert.deepEqual(scanText(src, { file: "three-line.js" }).hits.filter((h) => h.rule === "fmt:multiline-comment"), []);
  // A prose file never hears about it, even with code:true (extension gate).
  assert.deepEqual(scanText(src, { code: true, file: "notes.md" }).hits.filter((h) => h.rule === "fmt:multiline-comment"), []);
  assert.deepEqual(scanText(src, { code: true }).hits.filter((h) => h.rule === "fmt:multiline-comment"), [], "no file -> no style");
});

// ---- CLI: verdicts, exit codes, --json, --rules, --fix -------------------

test("CLI: --code flags the 3-line fixture as a warning (exit 0), and a .md copy is silent", () => {
  const js = write("w/three-line.js", fixture("three-line.js"));
  const r = run(["--code", js]);
  assert.match(r.out, /fmt:multiline-comment\s+0\.63\s+"3-line comment block"/, r.out);
  assert.match(r.out, /0 errors · 1 warning · 0 info/, r.out);
  assert.equal(r.code, 0, "a warning alone exits 0");
  // Without --code the same source file is not scanned (unchanged behaviour).
  const plain = run([js]);
  assert.ok(!plain.out.includes("multiline-comment"), plain.out);
  // As prose (.md) even --code does not flag it.
  const md = write("w/three-line.md", fixture("three-line.js"));
  const m = run(["--code", md]);
  assert.ok(!m.out.includes("multiline-comment"), m.out);
});

test("CLI: --code errors (exit 1) on a 6-line block and --strict fails the 3-line warning", () => {
  const six = write("w/six-line.js", fixture("six-line.js"));
  const r = run(["--code", six]);
  assert.match(r.out, /1 error/, r.out);
  assert.equal(r.code, 1);
  const three = write("w/three-strict.js", fixture("three-line.js"));
  assert.equal(run(["--code", three]).code, 0);
  assert.equal(run(["--code", "--strict", three]).code, 1, "--strict makes the warning fail");
});

test("CLI: a clean source file with a 1-line comment exits 0 and prints clean", () => {
  const p = write("w/clean.js", fixture("clean.js"));
  const r = run(["--code", p]);
  assert.match(r.out, /^clean — no slop in 1 file$/m, r.out);
  assert.equal(r.code, 0);
  const one = write("w/one-line.js", fixture("one-line.js"));
  const o = run(["--code", one]);
  assert.match(o.out, /^clean — no slop in 1 file$/m, o.out);
  assert.equal(o.code, 0);
});

test("--json carries severity and level for the comment hit, with no fix key", () => {
  const py = write("w/json-four.py", fixture("four-line.py"));
  const parsed = JSON.parse(run(["--code", "--json", py]).out);
  assert.equal(parsed.length, 1);
  const f = parsed[0];
  assert.equal(f.score, 0.75);
  const h = f.hits.find((x) => x.rule === "fmt:multiline-comment");
  assert.ok(h, JSON.stringify(f));
  assert.equal(h.severity, 0.75);
  assert.equal(h.level, "error");
  assert.equal(h.action, "flag");
  assert.ok(!("fix" in h), "a flag hit must omit fix");
});

test("--rules lists fmt:multiline-comment as a flag ramp 0.17..1", () => {
  const rows = new Map(run(["--rules"]).out.trim().split("\n").map((l) => [l.split("\t")[0], l.split("\t").slice(1)]));
  assert.deepEqual(rows.get("fmt:multiline-comment"), ["flag", "0.17..1"]);
});

test("--fix never rewrites a flagged comment block, and prints no arrow for it", () => {
  const src = fixture("three-line.js");
  const p = write("w/fixme.js", src);
  const scan = run(["--code", p]);
  const line = scan.out.split("\n").find((l) => l.includes("fmt:multiline-comment"));
  assert.ok(line && !line.includes("→"), `a flag must print no arrow: ${line}`);
  const fx = run(["--code", "--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), src, "--fix must leave a comment block byte-identical");
  assert.ok(!fx.out.includes("→ fmt"), fx.out);
  assert.match(fx.out, /0 fixed · 1 not fixed/, fx.out);
});
