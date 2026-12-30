// fmt:sequential-inline-comments: 3+ consecutive lines of code with trailing comments flag.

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-inline-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
function write(name, text) {
  const p = path.join(tmp, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}
// Fixtures live here as text, not as committed files: the CI slop gate scans
// added code files, and a committed sloppy fixture would fail it.
const FIXTURES = {
  "inline-three.js": "player.pause()  // stop the stream and hold the position\nplayer.seek(pos)  // resume from where the user left off\nplayer.play()  // start the stream again\nexport const ready = true\n",
  "inline-four.py": "meter = read()  # take the reading before the shift change\nlog.append(meter)  # record it in the log book\nif meter > ceiling:  # flag anything above the limit\n    alert()  # clear the alert on the panel\n",
  "inline-mixed.js": "a = 1  // first step of the setup\nb = 2  // second step of the setup\nconst plain = 3\nc = 4  // a lone trailing note\nd = 5  // and the line after it\n// comment-only line breaks the run above\ne = 6  // first of the next run\nf = 7  // second of the next run\ng = 8  // third of the next run\n",
  "inline-six.js": "step1()  // open the session with the server\nstep2()  // send the subscription request\nstep3()  // wait for the first position report\nstep4()  // store the report for the next run\nstep5()  // retry the request on a timeout\nstep6()  // close the session on a stop\n",
};
const fixture = (name) => FIXTURES[name] ?? fs.readFileSync(path.join(fixtures, name), "utf8");

const { scanText, inlineCommentSeverity, MAX_INLINE_RUN, severityOf, classify, DEFAULT_WARN_AT, DEFAULT_FAIL_AT } = RULES;
const TH = { warnAt: DEFAULT_WARN_AT, failAt: DEFAULT_FAIL_AT };
const RULE = "fmt:sequential-inline-comments";
const hitsOf = (text, file) => scanText(text, { code: true, file }).hits.filter((h) => h.rule === RULE);

// ---- the measurement curve ----------------------------------------------

test("inlineCommentSeverity: 0 at <= 2 lines, ramps 0.625 at 3 to 1.0 at 6", () => {
  for (const n of [0, 1, 2]) assert.equal(inlineCommentSeverity(n), 0, `${n} lines is an aside, not a hit`);
  assert.equal(MAX_INLINE_RUN, 2);
  assert.equal(inlineCommentSeverity(3), 0.625);
  assert.equal(inlineCommentSeverity(4), 0.75);
  assert.equal(inlineCommentSeverity(5), 0.875);
  assert.equal(inlineCommentSeverity(6), 1);
  assert.equal(inlineCommentSeverity(60), 1, "clamped to 1");
  assert.equal(classify(inlineCommentSeverity(3), TH), "warning");
  assert.equal(classify(inlineCommentSeverity(4), TH), "error");
  assert.ok(inlineCommentSeverity(4) > inlineCommentSeverity(3), "longer is worse");
});

test("the severity table floor is below warn-at (the --rules quiet band)", () => {
  assert.equal(severityOf(RULE), 0.17);
  assert.equal(classify(severityOf(RULE), TH), "info");
});

// ---- scanText: hit shape, trigger, run boundaries -------------------------

test("scanText with code:true flags a 3-line inline-comment run at its first line, 0.625, no fix", () => {
  const hits = hitsOf(fixture("inline-three.js"), "inline-three.js");
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].line, 1);
  assert.equal(hits[0].text, "3-line inline-comment run");
  assert.equal(hits[0].action, "flag");
  assert.equal(hits[0].severity, 0.625);
  assert.ok(!("fix" in hits[0]), "a flag must never carry a fix");
});

test("severity climbs with the run's length: 3 -> 0.625, 4 -> 0.75, 6 -> 1.0", () => {
  const sev = (name) => {
    const h = hitsOf(fixture(name), name)[0];
    assert.ok(h, `${name} must flag`);
    return h.severity;
  };
  assert.equal(sev("inline-three.js"), 0.625);
  assert.equal(sev("inline-four.py"), 0.75);
  assert.equal(sev("inline-six.js"), 1);
  assert.equal(hitsOf(fixture("inline-four.py"), "inline-four.py")[0].text, "4-line inline-comment run");
  assert.equal(hitsOf(fixture("inline-six.js"), "inline-six.js")[0].text, "6-line inline-comment run");
});

test("1-2 inline comment lines are silent; a code line with no trailing comment is not inline", () => {
  const two = "a = 1  // one\na = 2  // two\na = 3\na = 4  // lone\nexport default a\n";
  assert.deepEqual(hitsOf(two, "two.js"), [], "two in a row is an aside");
  const plain = "const a = 1\nconst b = 2\nconst c = 3\n";
  assert.deepEqual(hitsOf(plain, "plain.js"), [], "code lines with no trailing comment do not count");
});

test("a code line with no trailing comment, a blank line, or a comment-only line breaks the run", () => {
  // inline-mixed.js: lines 1-2 (run of 2, silent), line 3 plain code splits,
  // lines 4-5 (run of 2, silent), line 6 comment-only splits, lines 7-9 (run of 3, flags).
  const hits = hitsOf(fixture("inline-mixed.js"), "inline-mixed.js");
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].line, 7);
  assert.equal(hits[0].text, "3-line inline-comment run");
  // A blank line splits a run just as a plain code line does.
  const blank = "a()  // one\nb()  // two\n\nc()  // three\nd()  // four\ne()  // five\n";
  const b = hitsOf(blank, "blank.js");
  assert.equal(b.length, 1);
  assert.equal(b[0].line, 4);
});

test("a # language flags too (Python), and a code line with only one # is still inline", () => {
  const hits = hitsOf(fixture("inline-four.py"), "inline-four.py");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 1);
  assert.equal(hits[0].severity, 0.75);
});

test("a 3-line comment-ONLY block still hits fmt:multiline-comment and never the inline rule", () => {
  const text = fixture("three-line.js");
  const all = scanText(text, { code: true, file: "three-line.js" }).hits;
  assert.equal(all.filter((h) => h.rule === "fmt:multiline-comment").length, 1, JSON.stringify(all));
  assert.deepEqual(all.filter((h) => h.rule === RULE), [], "comment-only lines are not inline comments");
});

test("the rule is --code only: no code option, prose files, stdin and unknown files never hit", () => {
  const src = fixture("inline-three.js");
  assert.deepEqual(scanText(src).hits.filter((h) => h.rule === RULE), []);
  assert.deepEqual(scanText(src, { file: "inline-three.js" }).hits.filter((h) => h.rule === RULE), []);
  assert.deepEqual(scanText(src, { code: true, file: "notes.md" }).hits.filter((h) => h.rule === RULE), []);
  assert.deepEqual(scanText(src, { code: true }).hits.filter((h) => h.rule === RULE), [], "no file -> no style");
});

// ---- CLI: verdicts, exit codes, --json, --rules, --help, --fix -----------

test("help text mentions fmt:sequential-inline-comments and its ramp", () => {
  const r = run(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /sequential-inline-comments/, r.out);
  assert.match(r.out, /sequential inline comments in --code/);
});

test("CLI: --code flags the 3-line fixture as a warning (exit 0); --strict and 6 lines fail", () => {
  const three = write("w/inline-three.js", fixture("inline-three.js"));
  const r = run(["--code", three]);
  assert.match(r.out, /fmt:sequential-inline-comments\s+0\.63\s+"3-line inline-comment run"/, r.out);
  assert.match(r.out, /0 errors · 1 warning · 0 info/, r.out);
  assert.equal(r.code, 0, "a warning alone exits 0");
  assert.equal(run(["--code", "--strict", three]).code, 1, "--strict makes the warning fail");
  const six = write("w/inline-six.js", fixture("inline-six.js"));
  const s = run(["--code", six]);
  assert.match(s.out, /1 error/, s.out);
  assert.equal(s.code, 1);
  // Without --code the source file is not in discovery; as prose (.md) it never hits.
  const md = write("w/inline-three.md", fixture("inline-three.js"));
  assert.ok(!run(["--code", md]).out.includes(RULE), "a prose file never hears about it");
});

test("--json carries severity and level for the inline hit, with no fix key", () => {
  const py = write("w/json-inline.py", fixture("inline-four.py"));
  const parsed = JSON.parse(run(["--code", "--json", py]).out);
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

test("--rules lists fmt:sequential-inline-comments as a flag ramp 0.17..1", () => {
  const rows = new Map(run(["--rules"]).out.trim().split("\n").map((l) => [l.split("\t")[0], l.split("\t").slice(1)]));
  assert.deepEqual(rows.get(RULE), ["flag", "0.17..1"]);
});

test("--fix never rewrites a flagged inline run, and prints no arrow for it", () => {
  const src = fixture("inline-three.js");
  const p = write("w/fix-inline.js", src);
  const scan = run(["--code", p]);
  const line = scan.out.split("\n").find((l) => l.includes(RULE));
  assert.ok(line && !line.includes("→"), `a flag must print no arrow: ${line}`);
  const fx = run(["--code", "--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), src, "--fix must leave an inline run byte-identical");
  assert.ok(!fx.out.includes("→ fmt"), fx.out);
  assert.match(fx.out, /0 fixed · 1 not fixed/, fx.out);
});
