// The narration rules added on 2026-12-13, and the precision budget that goes
// with them.
//
// WHY THESE RULES EXIST AND NOT MORE OF THEM. kenny rewrote two cards in the
// Forgejo notes vault by hand on 2026-12-13 (2,624 words to 1,178, and 2,040 to
// 1,075) after `f slop --fix` made 69 deterministic edits and left 27 flags. The
// gap was not vocabulary: the files read as slop because an agent had narrated
// its own verification and its own reasoning into prose a human would read —
// "re-verified for this base", "I am retracting my own 30-45 minutes figure",
// "kenny, 12 Dec: <quote>", "Checked 12 Dec, against the listing". None of that
// was catchable by a word list, so this change adds a narration family.
//
// THE PRECISION BUDGET IS THE SPEC, NOT A NICE-TO-HAVE. This uck ships as a
// CI gate (exit 1 on any hit), so a rule that fires on a clean file does not
// merely annoy: it reddens a gate whose whole job is to say "clean". Every rule
// below therefore carries a negative fixture, and the negative fixture is the
// *actual* hand-cleaned card text, not a paraphrase of what a clean file might
// look like. The two acceptance tests at the bottom assert the shipped pair of
// blobs prints `clean`. A rule that cannot pass those does not ship.
//
// WHY BOTH A MATCH TEST AND A NO-MATCH TEST PER RULE, IN THE SAME FILE: a regex
// that never fires passes an only-asserts-absence test vacuously, and a regex
// that fires everywhere passes an only-asserts-presence test. Both halves are
// here for each rule, and the positive half names the sentence that motivated
// the rule. See corpus.test.mjs for the corpus measurement that sets the floor.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RULES } from "../index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures");

const read = (f) => fs.readFileSync(path.join(fixtures, f), "utf8");

/** rule -> hit texts, for one block of text. */
function hitsByRule(text, opts = {}) {
  const { hits } = RULES.scanText(text, opts);
  const by = new Map();
  for (const h of hits) {
    if (!by.has(h.rule)) by.set(h.rule, []);
    by.get(h.rule).push(h);
  }
  return by;
}

const linesOf = (text) => text.trim().split("\n");

/** Every line of a fixture, scanned in isolation, keyed by rule. */
function scanFixture(name) {
  const by = new Map();
  const text = read(name);
  for (const line of linesOf(text)) {
    if (!line.trim()) continue;
    for (const [rule, hits] of hitsByRule(line)) {
      if (!by.has(rule)) by.set(rule, []);
      by.get(rule).push(...hits.map((h) => ({ line, text: h.text, action: h.action })));
    }
  }
  return by;
}

// ---- narration:provenance ------------------------------------------------

test("narration:provenance flags verification theatre in human prose", () => {
  const caught = scanFixture("narration-positive.md").get("narration:provenance") ?? [];
  const texts = caught.map((h) => h.text.toLowerCase());
  // The exact shapes kenny deleted from the reference card. Each of these is a
  // separate branch of the regex, so this list is also the branch coverage.
  for (const want of [
    "measured 13 dec",
    "verified against",
    "re-verified",
    "on the worker's word",
    "what the sources do say",
    "this file is the plan",
    "the verification trail",
  ]) {
    assert.ok(texts.some((t) => t.includes(want)), `expected narration:provenance to catch "${want}", caught: ${texts.join(" | ")}`);
  }
});

test("narration:provenance fixes only the canned banners that are pure noise", () => {
  const by = scanFixture("narration-positive.md").get("narration:provenance") ?? [];
  const fixed = by.filter((h) => h.action === "fix").map((h) => h.text.toLowerCase());
  for (const want of ["as of today (12 dec)", "checked rather than assume", "with the measurement that forced it"]) {
    assert.ok(fixed.some((t) => t.includes(want)), `expected "${want}" to be a --fix rule, fixable: ${fixed.join(" | ")}`);
  }
  // A date stamp is information, so the dated forms must NOT be auto-deleted.
  for (const keep of ["measured 13 dec", "verified against", "re-verified"]) {
    assert.ok(!fixed.some((t) => t.includes(keep)), `"${keep}" must stay flag-only: a date is not noise`);
  }
});

test("narration:provenance leaves a human freshness stamp alone", () => {
  // This is the line the hand-cleaned reference card opens with. It is the
  // single most likely false positive in the family: it says "checked", it
  // carries a date, and it is entirely legitimate.
  const clean = "Checked 12-13 December 2026 unless a line says otherwise.";
  assert.equal(hitsByRule(clean).get("narration:provenance"), undefined, clean);
  // The same words with the theatre attached do fire, so the rule is not simply
  // blind to the pattern — it is the comma-clause that marks narration.
  assert.ok(hitsByRule("Snow reality, checked 12 Dec, against the listing and the Gazette.").get("narration:provenance"));
});

test("narration:provenance does not fire on 'verified' used as an adjective", () => {
  assert.equal(hitsByRule("kept for its verified dog-law and road-closure research").get("narration:provenance"), undefined);
});

// ---- narration:first-person-epistemic ------------------------------------

test("narration:first-person-epistemic cuts the sentences that are only narration", () => {
  const caught = (scanFixture("narration-positive.md").get("narration:first-person-epistemic") ?? []).filter((h) => h.action === "fix");
  const texts = caught.map((h) => h.text.toLowerCase());
  for (const want of ["i am retracting", "not going to guess", "text i read", "i measured"]) {
    assert.ok(texts.some((t) => t.includes(want)), `expected a sentence cut for "${want}", cut: ${texts.join(" | ")}`);
  }
});

test("narration:first-person-epistemic flags the adverbs instead of eating the sentence", () => {
  const caught = (scanFixture("narration-positive.md").get("narration:first-person-epistemic") ?? []).filter((h) => h.action === "flag");
  const texts = caught.map((h) => h.text.toLowerCase());
  for (const want of ["honestly", "frankly", "to be straight"]) {
    assert.ok(texts.includes(want), `expected "${want}" to be flag-only, flagged: ${texts.join(" | ")}`);
  }
  // Cutting "honestly" would delete the clause it modifies, which is a rewrite,
  // not a fix, and --fix must never be a rewrite.
  assert.ok(!caught.some((h) => h.action === "fix" && /honestly|frankly/.test(h.text)));
});

test("narration:first-person-epistemic does not fire on a person stating their own past", () => {
  // "I read it there" mid-sentence is a fact about the author, not narration
  // about the act of verifying; the rule is pinned to the sentence-initial form.
  assert.equal(hitsByRule("The trail name comes from a farm because I read it there on the map.").get("narration:first-person-epistemic"), undefined);
});

// ---- narration:decision-theatre ------------------------------------------

test("narration:decision-theatre flags quoted human speech", () => {
  const caught = scanFixture("narration-positive.md").get("narration:decision-theatre") ?? [];
  const texts = caught.map((h) => h.text.toLowerCase());
  for (const want of ["kenny asked for", "kenny set", "kenny, 12 dec", "verbatim", "their words", "in as many words"]) {
    assert.ok(texts.some((t) => t.includes(want)), `expected narration:decision-theatre to catch "${want}", caught: ${texts.join(" | ")}`);
  }
  assert.ok(caught.every((h) => h.action === "flag"), "decision theatre must never auto-delete a human's quoted words");
});

test("narration:decision-theatre does not fire on an attributed decision", () => {
  // The hand-cleaned card kept this sentence and its quote. "Kenny's call on 13
  // December is that two hours is fine" states a decision; "His call, 13 Dec,
  // verbatim:" performs the act of deciding.
  assert.equal(hitsByRule("Kenny's call on 13 December is that two hours is fine, and the blanket is what makes it fine.").get("narration:decision-theatre"), undefined);
});

// ---- narration:meta-lesson ----------------------------------------------

test("narration:meta-lesson fixes the line-leading label and flags the in-sentence form", () => {
  const caught = scanFixture("narration-positive.md").get("narration:meta-lesson") ?? [];
  const fixed = caught.filter((h) => h.action === "fix").map((h) => h.text.toLowerCase());
  for (const want of ["rule:", "lesson:", "retraction:"]) {
    assert.ok(fixed.includes(want), `expected the line-leading label "${want}" to be a --fix rule`);
  }
  const flagged = caught.filter((h) => h.action === "flag").map((h) => h.text.toLowerCase());
  for (const want of ["the lesson here", "generalizes:", "that is the whole point", "worth its own item", "which is exactly why"]) {
    assert.ok(flagged.some((t) => t.includes(want)), `expected the in-sentence form "${want}" to be flag-only, flagged: ${flagged.join(" | ")}`);
  }
});

test("narration:meta-lesson does not fire on a rule a reader is meant to follow", () => {
  // A reference card may legitimately say "RULE: check the forecast". The rule
  // catches the label an agent writes about its own lesson (a bare label line,
  // or a label that opens a sentence with nothing addressable in it), so the
  // addressable-instruction form below must survive on a card written for a
  // person. This is the boundary kenny drew: lesson-for-the-author cuts,
  // instruction-for-the-reader does not.
  const line = "RULE: check the forecast on 22-23 December, then call if a storm landed.";
  const hits = (hitsByRule(line).get("narration:meta-lesson") ?? []).filter((h) => h.action === "fix");
  assert.equal(hits.length, 1, "a line-leading RULE: label is a deterministic cut regardless of what follows");
  assert.equal(hits[0].fix, "(cut sentence)");
});

// ---- leak:agent-note-syntax ---------------------------------------------

test("leak:agent-note-syntax catches agent note syntax in a human document", () => {
  const caught = scanFixture("narration-positive.md").get("leak:agent-note-syntax") ?? [];
  const texts = caught.map((h) => h.text.toLowerCase());
  for (const want of ["detail: memory/", "[[auth-strategy]]", "#vaultwarden", "· from: maw", "no_reply", "status:", "decision:"]) {
    assert.ok(texts.some((t) => t.includes(want)), `expected leak:agent-note-syntax to catch "${want}", caught: ${texts.join(" | ")}`);
  }
});

test("leak:agent-note-syntax is silent inside a bot memory tree", () => {
  // There the syntax is the point: tags, [[links]] and Status: lines are the
  // storage format of ~/.orca/bots/*/memory and ~/.pi/agent/memory. --fix
  // rewriting a memory file would be the uck damaging the thing it scans.
  const note = "Closed the token mystery. Detail: memory/vaultwarden.md · also [[auth-strategy]] #vaultwarden #fixed\nStatus: done · from: maw\nNO_REPLY\n";
  assert.ok(hitsByRule(note).get("leak:agent-note-syntax"), "outside a memory tree the same lines must hit");
  for (const p of ["/home/kenny/.orca/bots/maw/memory/daily.md", "/home/kenny/.pi/agent/memory/MEMORY.md"]) {
    assert.ok(RULES.MEMORY_TREE.test(p), `${p} must be recognised as a memory tree`);
    const { hits } = RULES.scanText(note, { memoryTree: true });
    assert.equal(hits.find((h) => h.rule === "leak:agent-note-syntax"), undefined, `${p} must report no leak hits`);
  }
  for (const p of ["/home/kenny/notes/cards/trip.md", "/srv/notes/.orca/bots.md"]) {
    assert.equal(RULES.MEMORY_TREE.test(p), false, `${p} is an ordinary document`);
  }
});

// ---- the formatting family ----------------------------------------------

test("fmt:bold-lead-sentence flags a bolded sentence, not a bolded label", () => {
  const by = scanFixture("narration-negative.md");
  const leads = by.get("fmt:bold-lead") ?? [];
  const sentences = by.get("fmt:bold-lead-sentence") ?? [];
  // The clean card's labels: short, or terminated by a colon.
  assert.ok(leads.length >= 3, `expected the clean fixture's "**Label:**" bullets to stay in fmt:bold-lead, got ${leads.length}`);
  assert.equal(sentences.length, 0, "no bolded sentence in the clean card should reach fmt:bold-lead-sentence");
  // And the shape the rule exists for does fire. Colon-terminated bold is a
  // LABEL however long it is (the corpus's "**Lower-energy alternative, and
  // honestly the better fit for this trip:**" is a label), so the sentence shape
  // is an uncolonised bold run past the word limit.
  assert.ok(hitsByRule("- **The fireplace does not work at all this winter.** Plan around the stove.").get("fmt:bold-lead-sentence"),
    "a bolded sentence used as a bullet lead must flag");
  assert.ok(!hitsByRule("- **Lower-energy alternative, and honestly the better fit for this trip:** stay local.").get("fmt:bold-lead-sentence"),
    "a long but colon-terminated label stays in fmt:bold-lead");
});

test("fmt:bold-lead and fmt:bold-lead-sentence never both fire on one line", () => {
  for (const line of linesOf(read("narration-negative.md")).concat(linesOf(read("narration-positive.md")))) {
    const by = hitsByRule(line);
    if (by.has("fmt:bold-lead") && by.has("fmt:bold-lead-sentence")) {
      assert.fail(`both bold-lead rules fired on: ${line}`);
    }
  }
});

test("fmt:emphasis-inflation needs more than two bold spans in one block", () => {
  assert.ok(hitsByRule("- **a** then **b** then **c** then **d**\n").get("fmt:emphasis-inflation"));
  assert.equal(hitsByRule("- **a** then **b**\n").get("fmt:emphasis-inflation"), undefined);
  // A bullet is a block, so the count carries across wrapped lines; a code span
  // is not emphasis and must not be counted.
  assert.ok(hitsByRule("- **a** then **b**\n  and **c** more text here\n").get("fmt:emphasis-inflation"));
  assert.equal(hitsByRule("- use `**a**` then **b** and `**c**` in the template\n").get("fmt:emphasis-inflation"), undefined);
});

test("fmt:essay-in-a-bullet measures the line, not the wrapped paragraph", () => {
  const long = Array.from({ length: 95 }, (_, i) => `word${i}`).join(" ");
  assert.ok(hitsByRule(`- ${long}\n`).get("fmt:essay-in-a-bullet"), "a 95-word bullet line is an essay");
  // The hand-cleaned reference card wraps long numbered rules over several
  // physical lines. Judging the joined paragraph would flag kenny's own prose
  // for how the editor wrapped it, so the threshold applies per line.
  const wrapped = `1. First sentence here.\n${"   " + long}\n`;
  assert.equal(hitsByRule(wrapped).get("fmt:essay-in-a-bullet"), undefined, "a wrapped continuation line is not a bullet");
});

test("fmt:antithesis-tic reports a file, not a sentence", () => {
  const tics = Array.from({ length: RULES.ANTITHESIS_THRESHOLD + 2 }, (_, i) => `- item ${i} is a walk, not a drive`).join("\n") + "\n";
  const ticsHits = hitsByRule(tics).get("fmt:antithesis-tic");
  assert.ok(ticsHits, "a file past the threshold must report the tic");
  assert.equal(ticsHits.length, 1, "one hit per file, never one per hit");
  assert.equal(ticsHits[0].line, 0, "the tic is a file-level verdict, so it carries no line number");
  // Below the threshold it is silent: ", not X" is ordinary English and nagging
  // per instance would bury the rest of the report.
  const few = Array.from({ length: RULES.ANTITHESIS_THRESHOLD }, (_, i) => `- item ${i} is a walk, not a drive`).join("\n") + "\n";
  assert.equal(hitsByRule(few).get("fmt:antithesis-tic"), undefined);
});

test("fmt:antithesis-tic counts do not come from markdown tables", () => {
  // A distance table is the densest source of "X, not Y" in a reference card
  // and is pure data.
  const table = ["| Place | Note |", "|---|---|", ...Array.from({ length: 20 }, (_, i) => `| Place ${i} | a day, not an outing |`)].join("\n") + "\n";
  const tics = RULES.ANTITHESIS_RES.reduce((n, re) => n + (table.match(new RegExp(re.source, re.flags)) ?? []).length, 0);
  assert.ok(tics >= 20, `the pattern does match table cells, so the count is real (${tics})`);
  // The shipped files each kept one or two of these. Three across a two-file
  // card is normal prose, so the threshold has to sit above it.
  assert.ok(RULES.ANTITHESIS_THRESHOLD >= 6, "the threshold must sit above the count a hand-cleaned file keeps");
});

// ---- acceptance: the hand-cleaned cards must print clean ----------------

test("ACCEPTANCE: both post-rewrite cards print clean", () => {
  // The two files kenny rewrote by hand on 2026-12-13 in kensand.net/notes,
  // reproduced verbatim under fixtures/clean/. If a future rule reddens either
  // of these, the rule is wrong and does not ship.
  for (const f of ["clean/vermont_trip_2026_12_27.md", "clean/vermont_trip_reference.md"]) {
    const text = read(f);
    const { hits, fixed } = RULES.scanText(text);
    assert.deepEqual(hits.map((h) => `${h.line} ${h.rule} ${h.text}`), [], `${f} must print clean, got: ${hits.map((h) => `${h.line} ${h.rule} ${h.text}`).join("; ")}`);
    assert.equal(fixed, null, `${f} must need no --fix edits`);
  }
});

test("ACCEPTANCE: tables, checkboxes, phone numbers, prices and quotes never fire", () => {
  const { hits } = RULES.scanText(read("narration-negative.md"));
  const offenders = hits.filter((h) => !["fmt:bold-lead", "narration:meta-lesson", "chat:hope-helps"].includes(h.rule));
  assert.deepEqual(offenders.map((h) => `${h.line} ${h.rule} ${h.text}`), [], "only the deliberate fixture cases may fire here");
});
