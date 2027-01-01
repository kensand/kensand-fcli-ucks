// The comment-length rule: `fmt:long-comment-line` for --code source files.

// fmt:multiline-comment counts comment LINES (3+ in a row flags), so flooding
// six lines into one 290-char line dodges it: the rule sees a one-line note.

// This rule measures each comment line's own text against MAX_COMMENT_CHARS
// (120): 121 is a warning (0.50), 2x (240) 0.75, 3x (360) 1.0 (error).

// The limit sits just past the p99 of a clean tree (rewynd main before its
// reflow pass: p95 112, p99 119; this uck: p95 90, p99 98).

// These tests pin the ramp and the boundaries (at 120 silent, 121 flags, 2x/3x).

// They also pin the URL / `code span` exemptions, the comment forms
// (`/* */`, `*` gutter, `#`, one-liner), a trailing inline comment, and that

// a string literal is NOT counted; the rule is --code only, --rules lists it,
// and --json carries severity/level with no fix key.

// Fixtures are inline strings, not committed files: the CI gate scans added
// code files and a committed sloppy fixture would fail it.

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-cl-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
function write(name, text) {
  const p = path.join(tmp, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}
const fixture = (name) => fs.readFileSync(path.join(fixtures, name), "utf8");
// A 282-char comment line (253 after the two `code spans` are stripped) that
// reaches the error band: a reflowed block, as one line, as an inline string.
const LONG_FIXTURE = "// The playlist state layer: paging, the server-shaped permission answer, and what the mutations write back into the store. Runs on `node`, driving the slice and its thunks through the real store with a recording fake for HttpClient; the screens are covered in `playlistView.test.tsx`.\nexport const ready = true;\n";

const { scanText, longCommentSeverity, MAX_COMMENT_CHARS, measuredCommentLength, severityOf, classify, DEFAULT_WARN_AT, DEFAULT_FAIL_AT } = RULES;
const TH = { warnAt: DEFAULT_WARN_AT, failAt: DEFAULT_FAIL_AT };
const RULE = "fmt:long-comment-line";
const hitsOf = (text, file) => scanText(text, { code: true, file }).hits.filter((h) => h.rule === RULE);
// A comment line whose TEXT is exactly n 'x' chars (marker + space excluded).
const line = (n, marker = "//") => `${marker} ${"x".repeat(n)}\n`;

// ---- the measurement curve ----------------------------------------------

test("longCommentSeverity: 0 at <= 120 chars, ramps 0.50 at 121 to 1.0 at 3x (360)", () => {
  assert.equal(MAX_COMMENT_CHARS, 120);
  for (const n of [0, 60, 120]) assert.equal(longCommentSeverity(n), 0, `${n} chars is not a hit`);
  assert.ok(Math.abs(longCommentSeverity(121) - 0.5020833333333333) < 1e-9, `121 -> ${longCommentSeverity(121)}`);
  assert.equal(longCommentSeverity(240), 0.75, "2x the limit");
  assert.equal(longCommentSeverity(360), 1, "3x the limit");
  assert.equal(longCommentSeverity(1000), 1, "clamped to 1");
  assert.ok(longCommentSeverity(140) > longCommentSeverity(121), "longer is worse");
  assert.equal(classify(longCommentSeverity(121), TH), "warning");
  assert.equal(classify(longCommentSeverity(240), TH), "error");
  for (const n of [0, 120, 121, 240, 360, 1000]) {
    const s = longCommentSeverity(n);
    assert.ok(s >= 0 && s <= 1, `longCommentSeverity(${n}) out of [0,1]: ${s}`);
  }
});

test("the severity-table floor is the quiet --rules band, below warn-at", () => {
  assert.equal(severityOf(RULE), 0.17);
  assert.equal(classify(severityOf(RULE), TH), "info");
});

// ---- measuredCommentLength: markers, indent, exemptions -------------------

test("measuredCommentLength strips a marker, indent and gutter; exempts URLs and code spans", () => {
  assert.equal(measuredCommentLength(" " + "x".repeat(121)), 121, "leading space is not counted");
  assert.equal(measuredCommentLength(" " + "x".repeat(120)), 120);
  const url = " see https://example.com/" + "a".repeat(200);
  assert.ok(measuredCommentLength(url) <= MAX_COMMENT_CHARS, "a bare URL is not a run-on");
  assert.equal(measuredCommentLength("call `" + "x".repeat(200) + "` here"), "call  here".trim().length, "a `code span` is removed before the count");
  assert.equal(measuredCommentLength("[label](https://example.com/" + "x".repeat(200) + ")"), "[label]".length, "a link target is removed");
});

// ---- scanText: hit shape, boundaries, forms -------------------------------

test("scanText with code:true flags a 121-char comment line at 0.50 and leaves a 120-char one silent", () => {
  const over = hitsOf(line(121), "over.js");
  assert.equal(over.length, 1, JSON.stringify(over));
  assert.equal(over[0].line, 1);
  assert.equal(over[0].action, "flag");
  assert.equal(over[0].text, "121-char comment line");
  assert.ok(Math.abs(over[0].severity - longCommentSeverity(121)) < 1e-9);
  assert.ok(!("fix" in over[0]), "a flag must never carry a fix");
  assert.deepEqual(hitsOf(line(120), "at.js"), [], "exactly at the limit is silent");
  assert.deepEqual(hitsOf(fixture("clean.js"), "clean.js"), [], "the existing clean fixture is silent");
});

test("severity climbs with the comment line: 121 warning, 240 0.75, 360 1.0", () => {
  const sev = (n) => {
    const h = hitsOf(line(n), `n${n}.js`)[0];
    assert.ok(h, `${n} must flag`);
    return h.severity;
  };
  assert.equal(sev(121), longCommentSeverity(121));
  assert.equal(sev(240), 0.75);
  assert.equal(sev(360), 1);
  assert.ok(sev(360) > sev(240) && sev(240) > sev(121));
});

test("a single long line is NOT silent (the anti-gaming point): one 400-char line flags at 1.0", () => {
  const h = hitsOf(line(400), "gaming.js");
  assert.equal(h.length, 1, "one long line must flag, it must not dodge the block rule by being one line");
  assert.equal(h[0].severity, 1);
  assert.equal(classify(h[0].severity, TH), "error");
});

test("a /* ... */ block, its * continuation line, a one-liner and a # line all flag", () => {
  const oneLiner = `/* ${"x".repeat(121)} */\nint main(void) { return 0; }\n`;
  const c = hitsOf(oneLiner, "one.c");
  assert.equal(c.length, 1);
  assert.equal(c[0].line, 1);
  const cont = `/*\n * short\n * ${"x".repeat(121)}\n */\nint main(void) { return 0; }\n`;
  const b = hitsOf(cont, "block.c");
  assert.equal(b.length, 1, JSON.stringify(b));
  assert.equal(b[0].line, 3, "the long * continuation line is measured, not the opener");
  const py = hitsOf(line(121, "#"), "long.py");
  assert.equal(py.length, 1);
  assert.equal(py[0].severity, longCommentSeverity(121));
});

test("a trailing inline comment counts too (a long // after code is the same tell)", () => {
  const h = hitsOf(`const a = 1  // ${"x".repeat(121)}\n`, "inline.js");
  assert.equal(h.length, 1, JSON.stringify(h));
  assert.equal(h[0].text, "121-char comment line");
  const py = hitsOf(`x = 1  # ${"x".repeat(121)}\n`, "inline.py");
  assert.equal(py.length, 1, JSON.stringify(py));
});

test("a URL or `code span` in a long comment line is exempt: the line is not flagged", () => {
  const url = `// see https://example.com/${"a".repeat(200)}\n`;
  assert.deepEqual(hitsOf(url, "url.js"), [], "a long line that is one URL is not a run-on");
  const code = "// calls `" + "x".repeat(200) + "` here\n";
  assert.deepEqual(hitsOf(code, "code.js"), [], "a long `code span` is removed before the count");
});

test("a string literal is never measured: a comment marker inside quotes does not flag", () => {
  const src = `const s = "player.pause()  // ${"x".repeat(200)}";\nexport const y = 1;\n`;
  // A trailing comment after a string still measures only the comment text.
  assert.deepEqual(hitsOf(src, "string.js"), [], "a marker inside a string literal is not a trailing comment");
  const mixed = `const s = "// short"  // ${"x".repeat(121)}\n`;
  const h = hitsOf(mixed, "mixed.js");
  assert.equal(h.length, 1, JSON.stringify(h));
});

test("the rule is --code only: no code option, prose files and no file never hit", () => {
  const src = line(400);
  assert.deepEqual(scanText(src).hits.filter((h) => h.rule === RULE), [], "no code option -> no comment rule");
  assert.deepEqual(scanText(src, { file: "x.js" }).hits.filter((h) => h.rule === RULE), []);
  assert.deepEqual(scanText(src, { code: true, file: "notes.md" }).hits.filter((h) => h.rule === RULE), [], "extension gate");
  assert.deepEqual(scanText(src, { code: true }).hits.filter((h) => h.rule === RULE), [], "no file -> no style");
});

// ---- CLI: verdicts, exit codes, --json, --rules, --fix -------------------

test("help text mentions fmt:long-comment-line and its limit", () => {
  const r = run(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /long-comment-line/, r.out);
  assert.match(r.out, /120 characters/, r.out);
});

test("CLI: --code flags a long comment line as an error (exit 1); a 120-char line is silent", () => {
  const p = write("w/long-line.js", LONG_FIXTURE);
  const r = run(["--code", p]);
  assert.match(r.out, /fmt:long-comment-line\s+0\.78\s+"253-char comment line"/, r.out);
  assert.match(r.out, /1 error/, r.out);
  assert.equal(r.code, 1);
  const ok = write("w/at-limit.js", line(120));
  assert.equal(run(["--code", ok]).code, 0, "a comment at exactly the limit is silent");
  // Without --code the source file is not in discovery.
  const plain = run([p]);
  assert.ok(!plain.out.includes("long-comment-line"), plain.out);
  // As prose (.md) even --code does not flag it.
  const md = write("w/long-line.md", LONG_FIXTURE);
  assert.ok(!run(["--code", md]).out.includes("long-comment-line"));
});

test("CLI: --strict fails a single 121-char warning", () => {
  const p = write("w/warn.js", line(121));
  assert.equal(run(["--code", p]).code, 0, "warning alone exits 0");
  assert.equal(run(["--code", "--strict", p]).code, 1, "--strict makes the warning fail");
});

test("--json carries severity and level for the comment-length hit, with no fix key", () => {
  const p = write("w/json-long.js", line(240));
  const parsed = JSON.parse(run(["--code", "--json", p]).out);
  assert.equal(parsed.length, 1);
  const f = parsed[0];
  assert.equal(f.score, 0.75);
  const h = f.hits.find((x) => x.rule === RULE);
  assert.ok(h, JSON.stringify(f));
  assert.equal(h.severity, 0.75);
  assert.equal(h.level, "error");
  assert.equal(h.action, "flag");
  assert.ok(!("fix" in h), "a flag hit must omit fix");
});

test("--rules lists fmt:long-comment-line as a flag ramp 0.17..1", () => {
  const rows = new Map(run(["--rules"]).out.trim().split("\n").map((l) => [l.split("\t")[0], l.split("\t").slice(1)]));
  assert.deepEqual(rows.get(RULE), ["flag", "0.17..1"]);
});

test("--fix never rewrites a flagged long comment line, and prints no arrow for it", () => {
  const src = line(400);
  const p = write("w/fix-long.js", src);
  const scan = run(["--code", p]);
  const hit = scan.out.split("\n").find((l) => l.includes(RULE));
  assert.ok(hit && !hit.includes("→"), `a flag must print no arrow: ${hit}`);
  const fx = run(["--code", "--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), src, "--fix must leave the line byte-identical");
  assert.match(fx.out, /0 fixed · 1 not fixed/, fx.out);
});
