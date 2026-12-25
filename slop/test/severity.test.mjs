// Per-rule severity (0..1) and the warn/error thresholds.
//
// WHY THIS FILE EXISTS. `f slop` used to be binary: any hit failed the gate. The
// ask (item 427) is a measurement — every rule emits a severity in [0, 1], two
// customizable thresholds classify it (warning >= warnAt, error >= failAt), and
// a rule without a fix never prints an arrow and is never rewritten. These tests
// pin the measurement curves, the threshold classifier, the config precedence
// and the "no fix field on a flag" contract at the CLI seam.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RULES } from "../index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-sev-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
function write(name, text) {
  const p = path.join(tmp, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

const { scanText, essaySeverity, emphasisSeverity, antithesisSeverity, leadSentenceSeverity, severityOf, classify } = RULES;
const DEFAULT_TH = { warnAt: RULES.DEFAULT_WARN_AT, failAt: RULES.DEFAULT_FAIL_AT };

// ---- measurement curves --------------------------------------------------

test("essaySeverity rises with word count past MAX_BULLET_WORDS and is 0 at or below it", () => {
  assert.equal(essaySeverity(90), 0, "at the limit there is no hit");
  assert.ok(essaySeverity(91) >= 0.5 && essaySeverity(91) < 0.55, `91 words -> ${essaySeverity(91)}`);
  assert.ok(essaySeverity(120) > essaySeverity(100), "longer is worse");
  assert.equal(essaySeverity(90 * 5), 1, "1.0 at four times the limit");
  assert.equal(essaySeverity(10000), 1, "clamped to 1");
  // The defaults put a barely-long bullet in warning and one past the error
  // line in error: 90 + (0.7-0.5)/0.5*270 = 198 words is where the ramp crosses.
  assert.equal(classify(essaySeverity(91), DEFAULT_TH), "warning");
  assert.equal(classify(essaySeverity(188), DEFAULT_TH), "warning", "the corpus firewood bullet is still a warning");
  assert.equal(classify(essaySeverity(200), DEFAULT_TH), "error");
  for (const n of [0, 50, 91, 120, 180, 400, 1000]) {
    const s = essaySeverity(n);
    assert.ok(s >= 0 && s <= 1, `essaySeverity(${n}) out of [0,1]: ${s}`);
  }
});

test("emphasisSeverity rises with bold-span count past 2", () => {
  assert.equal(emphasisSeverity(2), 0);
  assert.ok(emphasisSeverity(3) >= 0.5 && emphasisSeverity(3) < 0.65);
  assert.ok(emphasisSeverity(5) > emphasisSeverity(4));
  assert.equal(emphasisSeverity(6), 1);
  assert.equal(classify(emphasisSeverity(3), DEFAULT_TH), "warning");
  assert.equal(classify(emphasisSeverity(5), DEFAULT_TH), "error");
  for (const n of [0, 2, 3, 4, 5, 6, 50]) assert.ok(emphasisSeverity(n) >= 0 && emphasisSeverity(n) <= 1);
});

test("antithesisSeverity rises with tic count past ANTITHESIS_THRESHOLD", () => {
  const T = RULES.ANTITHESIS_THRESHOLD;
  assert.equal(antithesisSeverity(T), 0);
  assert.ok(antithesisSeverity(T + 1) >= 0.5 && antithesisSeverity(T + 1) < 0.65);
  assert.ok(antithesisSeverity(T + 3) > antithesisSeverity(T + 1));
  assert.equal(antithesisSeverity(T * 2), 1);
  assert.equal(classify(antithesisSeverity(T + 1), DEFAULT_TH), "warning");
  assert.equal(classify(antithesisSeverity(T + 5), DEFAULT_TH), "error");
});

test("leadSentenceSeverity rises with the bold lead's word count past MAX_LEAD_WORDS", () => {
  const L = RULES.MAX_LEAD_WORDS;
  assert.equal(leadSentenceSeverity(L), 0);
  assert.ok(leadSentenceSeverity(L + 1) >= 0.5 && leadSentenceSeverity(L + 1) < 0.6);
  assert.equal(leadSentenceSeverity(L * 3), 1);
  assert.equal(classify(leadSentenceSeverity(L + 1), DEFAULT_TH), "warning");
  assert.equal(classify(leadSentenceSeverity(L * 3), DEFAULT_TH), "error");
});

// ---- fixed severities and the severity field on every hit ---------------

test("every hit from scanText carries a severity in [0, 1]", () => {
  const text = "It leverages it. I hope this helps! ✨\n- The seamless journey is robust.\n- **a** and **b** and **c**\n" +
    "- " + Array.from({ length: 95 }, (_, i) => `word${i}`).join(" ") + "\n";
  const { hits } = scanText(text);
  assert.ok(hits.length >= 5, `expected several hits, got ${hits.length}`);
  for (const h of hits) {
    assert.equal(typeof h.severity, "number", `${h.rule} has no numeric severity`);
    assert.ok(h.severity >= 0 && h.severity <= 1, `${h.rule} severity out of [0,1]: ${h.severity}`);
  }
});

test("deterministic fixes are severity 1.0 and behave identically", () => {
  const { hits, fixed } = scanText("It leverages it. I hope this helps! ✨\n");
  for (const h of hits.filter((x) => x.action === "fix" && !x.immutable)) {
    assert.equal(h.severity, 1, `${h.rule} is a fix and must be 1.0`);
  }
  assert.match(fixed, /It uses it\./);
  assert.ok(!/✨|I hope this helps/.test(fixed), fixed);
});

test("severityOf bands the lexicon: pomp 0.5, hype 0.35, the epistemic adverb 0.25, plain bold-lead 0.2", () => {
  assert.equal(severityOf("pomp:tapestry"), 0.5);
  assert.equal(severityOf("hype:seamless"), 0.35);
  assert.equal(severityOf("narration:first-person-epistemic"), 0.25);
  assert.equal(severityOf("fmt:bold-lead"), 0.2);
  // The family default under the two thresholds: hype is a warning, the adverb
  // is below warn-at (info), and a fix (1.0) is always an error.
  assert.equal(classify(severityOf("pomp:tapestry"), DEFAULT_TH), "warning");
  assert.equal(classify(severityOf("hype:seamless"), DEFAULT_TH), "warning");
  assert.equal(classify(severityOf("narration:first-person-epistemic"), DEFAULT_TH), "info");
  assert.equal(classify(1, DEFAULT_TH), "error");
});

test("scanLine hits carry severity and flags never carry a fix", () => {
  const { hits } = scanText("- The seamless journey is robust.\n");
  const flags = hits.filter((h) => h.action === "flag");
  assert.ok(flags.length >= 2, "the hype words must flag");
  for (const h of flags) {
    assert.ok(!("fix" in h), `${h.rule} is flag-only and must omit fix`);
    assert.ok(typeof h.severity === "number" && h.severity > 0 && h.severity < 1, `${h.rule} severity ${h.severity}`);
  }
});

// ---- threshold classification --------------------------------------------

test("classify draws the boundary at warnAt and failAt: >= fail is error, >= warn is warning, else info", () => {
  const th = { warnAt: 0.3, failAt: 0.7 };
  assert.equal(classify(0.7, th), "error", "equal to failAt is an error");
  assert.equal(classify(0.69, th), "warning");
  assert.equal(classify(0.3, th), "warning", "equal to warnAt is a warning");
  assert.equal(classify(0.29, th), "info");
  // Custom thresholds move the boundary, not the measurement.
  assert.equal(classify(0.5, { warnAt: 0.6, failAt: 0.9 }), "info");
  assert.equal(classify(0.5, { warnAt: 0.2, failAt: 0.4 }), "error");
  assert.equal(classify(1, { warnAt: 1, failAt: 1 }), "error");
});

test("--fail-at / --warn-at move the verdict: a warning becomes an error under a lower fail-at", () => {
  const p = write("warn.md", "This is a seamless integration.\n"); // hype:seamless = 0.35 (warning at defaults)
  const def = run([p]);
  assert.match(def.out, /0 errors · 1 warning/, def.out);
  assert.equal(def.code, 0);
  const low = run(["--fail-at", "0.3", p]);
  assert.match(low.out, /1 error/, low.out);
  assert.equal(low.code, 1);
  // And a warning can be pushed to info when warn-at is raised above it.
  const raise = run(["--warn-at", "0.5", p]);
  assert.match(raise.out, /0 errors · 0 warnings · 1 info/, raise.out);
  assert.equal(raise.code, 0);
});

test("--warn-at above --fail-at is refused as a usage error", () => {
  const r = run(["--warn-at", "0.8", "--fail-at", "0.5", "-"], { stdin: "clean\n" });
  assert.equal(r.code, 2);
  assert.match(r.err, /warn-at.*must not exceed.*fail-at/);
  assert.equal(run(["--fail-at", "2", "-"], { stdin: "x\n" }).code, 2, "thresholds are in [0,1]");
  assert.equal(run(["--warn-at", "abc", "-"], { stdin: "x\n" }).code, 2, "non-numeric rejected");
});

// ---- config and env ------------------------------------------------------

test("slop:{warnAt,failAt} in f.config.json sets the thresholds (project walk-up)", () => {
  // The fixture is walked from a subdirectory so the project walk-up is real.
  const base = path.join(tmp, "cfgproj");
  fs.mkdirSync(path.join(base, "sub"), { recursive: true });
  fs.writeFileSync(path.join(base, "f.config.json"), JSON.stringify({ slop: { warnAt: 0.2, failAt: 0.3 } }));
  const p = path.join(base, "sub", "note.md");
  fs.writeFileSync(p, "This is a seamless integration.\n"); // 0.35 -> error under failAt 0.3
  const r = run([p], { cwd: path.join(base, "sub") });
  assert.match(r.out, /1 error/, r.out);
  assert.equal(r.code, 1);
  // A --fail-at flag beats config: 0.9 puts the same hit back to a warning.
  const over = run(["--fail-at", "0.9", p], { cwd: path.join(base, "sub") });
  assert.match(over.out, /0 errors · 1 warning/, over.out);
  assert.equal(over.code, 0);
});

test("env SLOP_WARN_AT / SLOP_FAIL_AT override config, and a flag overrides env", () => {
  const p = write("env.md", "This is a seamless integration.\n"); // 0.35
  const env = run([p], { env: { SLOP_FAIL_AT: "0.3" } });
  assert.match(env.out, /1 error/, env.out);
  assert.equal(env.code, 1);
  const flag = run(["--fail-at", "0.9", p], { env: { SLOP_FAIL_AT: "0.3" } });
  assert.match(flag.out, /0 errors · 1 warning/, flag.out);
  assert.equal(flag.code, 0);
});

// ---- non-fixable rules are never fixed and never print an arrow ---------

test("a flag-only hit never prints a fix arrow and --fix never rewrites it", () => {
  const src = "The seamless journey is robust.\n";
  const p = write("flagmark.md", src);
  const scan = run([p]);
  const line = scan.out.split("\n").find((l) => l.includes("hype:seamless"));
  assert.ok(line, scan.out);
  assert.ok(!line.includes("→"), `a flag-only hit printed an arrow: ${line}`);
  // --fix leaves the flag-only file byte-identical and still exits 0 (warnings only).
  const fx = run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), src, "a flag-only file must not be rewritten");
  assert.ok(!fx.out.includes("→"), `--fix printed an arrow for a flag: ${fx.out}`);
  assert.equal(fx.code, 0, "warnings only after --fix exit 0");
});

test("a fixable hit prints its arrow and --fix applies it (severity 1.0 >= failAt)", () => {
  const p = write("fixmark.md", "It leverages it.\n");
  const scan = run([p]);
  const line = scan.out.split("\n").find((l) => l.includes("vocab:leverage"));
  assert.ok(line && line.includes("1.00") && line.includes("→"), scan.out);
  run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), "It uses it.\n");
});

// ---- --json --------------------------------------------------------------

test("--json hits carry severity and each file carries its score = max severity", () => {
  const p = write("jsonsev.md", "It leverages it.\nThis is seamless.\n");
  const parsed = JSON.parse(run(["--json", p]).out);
  assert.equal(parsed.length, 1);
  const f = parsed[0];
  for (const h of f.hits) assert.equal(typeof h.severity, "number");
  assert.equal(f.score, Math.max(...f.hits.map((h) => h.severity)), "score is the max severity");
  const lev = f.hits.find((h) => h.rule === "vocab:leverage");
  assert.equal(lev.severity, 1);
  assert.equal(f.score, 1);
  // The flag hit in the same file has no fix field.
  const seam = f.hits.find((h) => h.rule === "hype:seamless");
  assert.ok(seam && !("fix" in seam) && seam.severity === 0.35);
});

// ---- --rules columns -----------------------------------------------------

test("--rules prints name<TAB>action<TAB>severity: fixes 1, flags a band or ramp", () => {
  const rows = new Map(run(["--rules"]).out.trim().split("\n").map((l) => [l.split("\t")[0], l.split("\t").slice(1)]));
  for (const [name, cols] of rows) {
    const [action, range = ""] = cols;
    assert.ok(cols.length === 2 && action && range, `row ${name} must have action and range: ${JSON.stringify(cols)}`);
    if (action === "fix") assert.equal(range, "1", `${name} is a fix and must list severity 1`);
    else {
      assert.ok(/^\d+(\.\d+)?(\.\.1)?$/.test(range), `${name} has a bad range: ${range}`);
      assert.ok(["fix", "flag"].includes(action), `${name} action ${action}`);
    }
  }
  assert.deepEqual(rows.get("vocab:leverage"), ["fix", "1"]);
  assert.deepEqual(rows.get("hype:seamless"), ["flag", "0.35"]);
  assert.deepEqual(rows.get("fmt:essay-in-a-bullet"), ["flag", "0.5..1"]);
  assert.deepEqual(rows.get("fmt:antithesis-tic"), ["flag", "0.58..1"]);
  assert.deepEqual(rows.get("fmt:emphasis-inflation"), ["flag", "0.63..1"]);
  assert.deepEqual(rows.get("fmt:bold-lead-sentence"), ["flag", "0.53..1"]);
});

// ---- --strict and --quiet-info ------------------------------------------

test("--quiet-info hides hits below warn-at without changing the verdict", () => {
  const p = write("info.md", "- **Co-op:** 75 Mill St\nHonestly the better fit.\n");
  const shown = run([p]);
  const quiet = run(["--quiet-info", p]);
  assert.match(shown.out, /info/);
  // The info hits are printed by default, hidden under --quiet-info; the exit
  // stays 0 because there are no errors either way.
  const infoLines = shown.out.split("\n").filter((l) => /fmt:bold-lead|honestly/.test(l));
  assert.ok(infoLines.length >= 1);
  for (const l of infoLines) assert.ok(!quiet.out.split("\n").includes(l), `info line leaked under --quiet-info: ${l}`);
  assert.equal(shown.code, 0);
  assert.equal(quiet.code, 0);
});

test("--strict fails a file whose only hits are warnings", () => {
  const p = write("strict.md", "This is a seamless integration.\n");
  assert.equal(run([p]).code, 0, "warning alone exits 0 without --strict");
  const s = run(["--strict", p]);
  assert.equal(s.code, 1, "--strict makes a warning fail");
});
