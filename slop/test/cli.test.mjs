// The CLI contract of `f slop`, driven as a child process through
// test/helpers/cli.mjs, which calls the same register().run() that `f` calls.
//
// WHY A CHILD PROCESS AND NOT IN-PROCESS: this uck ends every scan with
// process.exit(). Surviving that inside a test body means throwing past the
// test's own frame, and that leaves the node test runner waiting on a completion
// that already happened — measured on 2026-12-13 as a suite sitting for 16
// minutes at zero CPU until something external killed it. A child process is
// also how the real `f` invokes this, so the seam is not a compromise.
//
// WHY THESE PROPERTIES AND NOT MORE: the uck's value is that it is a CI gate, so
// what a caller depends on is the exit code (0 clean · 1 slop · 2 usage), and a
// `--fix` that converges. Idempotency is the headline because --fix rewrites
// files with no backup: the narration rules both delete sentences and shorten
// lines, so a cut can leave a bare bullet that a second pass would collapse
// again, and a tool that changes the file again on pass 2 is oscillating over
// the author's prose.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");
const cli = path.join(here, "helpers", "cli.mjs");

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    input: opts.stdin ?? "",
    timeout: 30000,
    cwd: opts.cwd,
  });
  if (r.error) throw r.error;
  if (r.signal) assert.fail(`f slop was killed by ${r.signal} running: ${args.join(" ")}`);
  return { out: r.stdout, err: r.stderr, code: r.status };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-test-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(name, text) {
  const p = path.join(tmp, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

// ---- exit codes ----------------------------------------------------------

test("exit 0 and the word clean on a hand-cleaned card", () => {
  const p = write("clean.md", fs.readFileSync(path.join(fixtures, "clean", "vermont_trip_2026_12_27.md"), "utf8"));
  const r = run([p]);
  assert.match(r.out, /^clean — no slop in 1 file$/m, r.out);
  assert.equal(r.code, 0);
});

test("exit 1 when a file has narration slop, and the rule name is printed", () => {
  const p = write("slop.md", "**I am retracting my own \"30-45 minutes\" figure - I had no source for it.**\n");
  const r = run([p]);
  assert.equal(r.code, 1);
  assert.match(r.out, /narration:first-person-epistemic/);
});

test("a flagged hit below fail-at is a WARNING: printed, exit 0, and --strict fails it", () => {
  // An 11-word bolded sentence: past MAX_LEAD_WORDS (8), so the rule fires, but
  // the ramp puts it at 0.5 + 0.5*(3/16) = 0.59 — a warning under the defaults
  // (warn 0.3 / fail 0.7), not an error. This is the graded verdict Kenny asked
  // for: a single mild tell no longer reddens the gate on its own.
  const p = write("flag.md", "- **The fireplace does not work at all this winter.** Plan the evenings around the stove.\n");
  const r = run([p]);
  assert.match(r.out, /fmt:bold-lead-sentence/, r.out);
  assert.match(r.out, /\d+\.\d\d/, "the hit line prints the severity");
  assert.match(r.out, /0 errors · 1 warning/, r.out);
  assert.equal(r.code, 0, "a warning alone does not fail the run");
  const strict = run(["--strict", p]);
  assert.match(strict.out, /fmt:bold-lead-sentence/, strict.out);
  assert.equal(strict.code, 1, "--strict makes a warning fail");
  // The same hit with a fail threshold it clears is an error and fails by default.
  const low = run(["--fail-at", "0.5", p]);
  assert.match(low.out, /1 error/, low.out);
  assert.equal(low.code, 1);
});

test("a strong tell is an error at the defaults and fails the run", () => {
  // A long bolded sentence (26 words): 0.5 + 0.5*(18/16) -> clamped 1.0.
  const sentence = Array.from({ length: 26 }, (_, i) => "word" + i).join(" ");
  const p = write("strong.md", "- **" + sentence + "** rest.\n");
  const r = run([p]);
  assert.match(r.out, /fmt:bold-lead-sentence/, r.out);
  assert.match(r.out, /1 error/, r.out);
  assert.equal(r.code, 1);
});

test("exit 2 on usage errors, with the problem named on stderr", () => {
  assert.equal(run(["--max", "0"]).code, 2);
  assert.equal(run(["--max"]).code, 2);
  assert.equal(run(["no-such-file.md"]).code, 2);
  const r = run(["--fix", "-"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /--fix cannot rewrite stdin/);
});

// ---- --rules -------------------------------------------------------------

test("--rules lists every new rule with the label the spec asks for", () => {
  const rows = new Map(run(["--rules"]).out.trim().split("\n").map((l) => l.split("\t")));
  const want = {
    "narration:provenance": "fix",
    "narration:first-person-epistemic": "fix",
    "narration:meta-lesson": "fix",
    "narration:decision-theatre": "flag",
    "leak:agent-note-syntax": "flag",
    "fmt:bold-lead-sentence": "flag",
    "fmt:emphasis-inflation": "flag",
    "fmt:antithesis-tic": "flag",
    "fmt:essay-in-a-bullet": "flag",
  };
  for (const [rule, kind] of Object.entries(want)) {
    assert.equal(rows.get(rule), kind, `--rules must list ${rule} as ${kind}, got ${rows.get(rule)}`);
  }
  // No rule may appear twice or with a blank label: --rules is how a reviewer
  // learns what the scan does, and a duplicated row reads as two rules.
  const names = run(["--rules"]).out.trim().split("\n").map((l) => l.split("\t")[0]);
  assert.equal(new Set(names).size, names.length, `duplicate rows: ${names.filter((n, i) => names.indexOf(n) !== i).join(", ")}`);
  assert.ok(names.every((n) => /^[a-z]+:[\w-]+$/.test(n)), `malformed rule name: ${names.filter((n) => !/^[a-z]+:[\w-]+$/.test(n)).join(", ")}`);
});

// ---- --fix ---------------------------------------------------------------

test("--fix is idempotent on every fixture", () => {
  const files = [];
  const walk = (d, rel = "") => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name), path.join(rel, e.name));
      else files.push(path.join(rel, e.name));
    }
  };
  walk(fixtures);
  assert.ok(files.length >= 4, `expected the fixture tree to be walked, found ${files.length}`);
  for (const rel of files) {
    const work = write("idem" + rel.replace(/\//g, "_"), fs.readFileSync(path.join(fixtures, rel), "utf8"));
    run(["--fix", work]);
    const once = fs.readFileSync(work, "utf8");
    run(["--fix", work]);
    assert.equal(fs.readFileSync(work, "utf8"), once, `--fix pass 2 changed ${rel}: not idempotent`);
  }
});

test("--fix collapses a line reduced to a bare bullet or a dangling Note:", () => {
  const p = write("collapse.md", "- I hope this helps! Let me know if you need more.\nNote:\n- Feel free to reach out.\n");
  run(["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.ok(!/-\s*$/m.test(after), `a bare bullet survived:\n${after}`);
  assert.ok(!/I hope this helps|Feel free/.test(after), after);
  // The dangling label is the interesting half: it is only removable because
  // the line *before* it collapsed, so the file has to end with no orphan
  // heading rather than with one intact line.
  assert.ok(!/^Note:\s*$/m.test(after), `a dangling Note: survived:\n${after}`);
});

test("--fix does not stop a cut at a period that belongs to a quoted sentence", () => {
  // The spanner used to treat every [.!?] as a boundary, which meant the chat
  // sentence in `- The listing says: "…at this time." I hope this helps!`
  // resolved to "I hope this helps!" and left `- The listing says: "…time."` —
  // a stub that still reads as a sentence about nothing.
  const stub = '- The listing says: *"While the pictures show a fireplace, it is not working at this time."* I hope this helps!\n';
  const p = write("quote.md", stub);
  run(["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.ok(!/I hope this helps/.test(after), after);
  assert.ok(!/The listing says/.test(after), `a quote stub was left behind:\n${after}`);

  // The other half of the same boundary: a quote that carries the information,
  // followed by slop the author meant as an aside, keeps the quoted content
  // because the quote itself is real prose and not punctuation.
  const keep = '- The host wrote: *"the dog can stay"*. I hope this helps!\n';
  const p2 = write("keep.md", keep);
  run(["--fix", p2]);
  const after2 = fs.readFileSync(p2, "utf8");
  assert.match(after2, /the dog can stay/, `quoted substance was deleted:\n${after2}`);
  assert.ok(!/I hope this helps/.test(after2), after2);
});

test("--fix leaves quoted human speech alone in the decision-theatre family", () => {
  const line = '- His call, 13 Dec, verbatim: *"the dog can stay just fine in a car with a blanket for 2 hrs"*.\n';
  const p = write("speech.md", line);
  const before = run([p]);
  assert.match(before.out, /narration:decision-theatre/, before.out);
  run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), line, "a quoted human decision must never be auto-deleted");
});

test("--fix never touches agent note syntax inside a bot memory tree", () => {
  const note = "Closed the token mystery. Detail: memory/vaultwarden.md · also [[auth-strategy]] #vaultwarden #fixed\nStatus: done · from: maw\nNO_REPLY\n";
  const inside = write(".orca/bots/maw/memory/daily.md", note);
  const outside = write("notes/daily.md", note);
  const rInside = run(["--fix", inside]);
  assert.match(rInside.out, /^clean/m, `a memory file must not be policed:\n${rInside.out}`);
  assert.equal(fs.readFileSync(inside, "utf8"), note, "nothing may be rewritten under a memory tree");
  const rOutside = run([outside]);
  assert.match(rOutside.out, /leak:agent-note-syntax/, `the same lines outside a memory tree must report:\n${rOutside.out}`);
});

// ---- --json / stdin / --max ---------------------------------------------

test("--json emits parseable per-file results and stays silent about clean files", () => {
  const clean = write("jsonclean.md", "# Quiet card\n\nNothing here is narration.\n");
  const dirty = write("jsondirty.md", "**I am retracting my own figure - I had no source.**\n");
  const parsed = JSON.parse(run(["--json", dirty, clean]).out);
  assert.equal(parsed.length, 1, "clean files must not appear");
  assert.equal(path.basename(parsed[0].name), "jsondirty.md");
  assert.ok(parsed[0].hits.every((h) => typeof h.line === "number" && typeof h.rule === "string" && h.action));
});

test("stdin is scanned and reported as <stdin>", () => {
  const r = run(["-"], { stdin: "**I am retracting my own figure - I had no source.**\n" });
  assert.match(r.out, /<stdin>/);
  assert.match(r.out, /narration:first-person-epistemic/);
  assert.equal(r.code, 1);
  const clean = run(["-"], { stdin: "# Quiet card\n\nNothing here.\n" });
  assert.match(clean.out, /^clean/m);
  assert.equal(clean.code, 0);
});

test("--max caps printed hits without changing the verdict", () => {
  // 30 lines of hype words (0.35 each: warnings, not errors), so the verdict
  // has to come from a real error to be distinguishable from "capped": one
  // long bolded sentence (severity 1.0) supplies it.
  const longLead = "- **" + Array.from({ length: 26 }, (_, i) => "word" + i).join(" ") + "** rest.";
  const p = write("many.md", longLead + "\n" + Array.from({ length: 30 }, (_, i) => `- item ${i} is seamless and robust`).join("\n") + "\n");
  const capped = run(["--max", "3", p]);
  // 30 lines × 2 hype words + 1 lead, minus the 3 printed: the cap reports what
  // it hid, and the verdict must not depend on the cap.
  assert.match(capped.out, /\+58 more/);
  assert.equal(capped.code, 1);
  assert.equal(run(["--max", "300", p]).code, 1);
});
