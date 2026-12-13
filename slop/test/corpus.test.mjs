// The corpus test: the rules must fire on the sentences that motivated them.
//
// WHY THIS FILE EXISTS SEPARATELY. A rule written from a general idea of "AI
// slop" and then tested against fixtures written to match it is decoration: it
// can never fail to fire, because both sides were invented together. The real
// evidence is a before/after pair — kenny rewrote two cards in the Forgejo notes
// vault `kensand.net/notes` by hand on 2026-12-13, and the sentences that
// disappeared between the blobs ARE the specification for this rule family.
//
// MEASURED, from the two before-blobs (`cards/vermont_trip_2026_12_27.md` at
// 2bb483fc, `cards/vermont_trip_reference.md` at aa719b96), against the after-
// blobs (8ca0a9cb, 493d64ff):
//
//   file                                 words    existing rules   narration
//   vermont_trip_2026_12_27.md         2624→1178      46 hits        —
//   vermont_trip_reference.md          2040→1075      50 hits       15 hits
//
// The 15 narration/leak-family hits are the gap `f slop --fix` could not close
// (69 deterministic edits, 27 flags left, and the files still read as slop). The
// floor below is that count. fixtures/corpus.md reproduces the sentences that
// produced them verbatim, so if a future refactor narrows a regex until it can
// no longer match the sentence that motivated it, this test goes red instead of
// the rule quietly becoming a no-op.
//
// WHY A CURATED EXCERPT AND NOT THE WHOLE BLOB: the blobs are kenny's trip
// details — phone numbers, an Airbnb listing id, a booking. They belong in the
// vault, not in a public uck repo. The sentences are the evidence; the trip data
// around them is not, so fixtures/corpus.md carries the narration sentences and
// the structural slop (essay bullets, bold-span piles) and drops the personal
// details. fixtures/clean/ keeps the hand-cleaned after-blobs, which contain no
// contact details and are what the acceptance test needs.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RULES } from "../index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = fs.readFileSync(path.join(here, "fixtures", "corpus.md"), "utf8");

// Measured hits on the real before-blobs, per family. `narrationFloor` is the
// 15 hits counted above; the per-rule floors are the counts that family
// contributed, minus one only where a sentence was reworded to remove personal
// data (the excerpt keeps every distinct trigger phrase).
const FLOOR = {
  "narration:provenance": 5,
  "narration:first-person-epistemic": 4,
  "narration:decision-theatre": 4,
  "narration:meta-lesson": 1,
  "leak:agent-note-syntax": 1,
};
const NARRATION_FLOOR = 14;

const { hits } = RULES.scanText(corpus);
const countOf = (rule) => hits.filter((h) => h.rule === rule).length;
const narration = hits.filter((h) => /^(narration|leak):/.test(h.rule));

test("corpus: the sentences that motivated the rules actually fire", () => {
  for (const [rule, floor] of Object.entries(FLOOR)) {
    assert.ok(countOf(rule) >= floor, `${rule} fired ${countOf(rule)}× on the corpus, floor is ${floor}`);
  }
  assert.ok(narration.length >= NARRATION_FLOOR, `narration family fired ${narration.length}, floor is ${NARRATION_FLOOR}`);
});

test("corpus: every deleted narration sentence names a rule that fires on it", () => {
  // Spot-check the specific prose kenny removed, so a green count above cannot
  // be earned by five hits on one repeated line.
  const removed = [
    "The verification trail behind the itinerary",
    "as of today (12 Dec)",
    "re-verified for this base",
    "honestly the better fit for this trip",
    "I am retracting my own",
    "I had no source for it",
    "I'm not going to guess for a farm with horses",
    "the listing text I read",
    "kenny asked for on the sleigh ride",
    "kenny set on 12 Dec",
    "kenny, 12 Dec",
    "kenny has ruled on how long she can wait",
    "their words",
    "checked 12 Dec,",
    "This file is the plan now",
  ];
  const missing = removed.filter((needle) => {
    const line = corpus.split("\n").find((l) => l.includes(needle));
    if (!line) return true;
    return !RULES.scanText(line).hits.some((h) => /^(narration|leak):/.test(h.rule));
  });
  assert.deepEqual(missing, [], "these corpus sentences produced no narration hit");
});

test("corpus: the structural slop that the old rules already caught still counts", () => {
  // The essay bullets and bold-span piles in the before-blob are what the
  // fmt:family is for; the corpus excerpt keeps two of them so a regression
  // there is visible next to the narration numbers.
  assert.ok(countOf("fmt:essay-in-a-bullet") >= 1, "the 188-word firewood bullet must still flag");
  assert.ok(countOf("fmt:emphasis-inflation") >= 2, "the bold-span piles must still flag");
});
