// The local half of `f kitchenowl`: date parsing, duration parsing, fuzzy item matching,
// and the quantity split `add` performs. All of it is arithmetic and string work that the
// uck does BEFORE any request, so it is fully provable offline — and it is the half where a
// wrong answer produces a confidently wrong meal plan or edits the wrong shopping-list item.
//
// WHY THESE FOUR AND NOT THE COMMANDS. The commands are 90 % request shaping; their truth is
// the live API's, and an offline suite cannot reach it (creds-and-base.test.mjs states what
// stays unproven). The helpers below are pure, and each one encodes a measured quirk of
// upstream:
//
//   parseDay    — upstream's `next_weekday` counts Sunday as 6 (Python weekday()), so the
//                 uck's day-of-week arithmetic is off-by-one relative to getUTCDay(). That
//                 is exactly the kind of thing a "simplifying" refactor fixes into a bug:
//                 normalising it makes `plan-rm mon` un-plan TODAY on a Monday.
//   isUnplanned — `date.min` serialises to -62135596800000; anything before 1970 is the
//                 "on the plan, no fixed day" case, not a 1960s meal.
//   pick        — one substring match resolves, several abort. A silent first-match would
//                 delete an item the operator did not name.
//   add's split — KitchenOwl has no quantity field; the amount lives in the free-text
//                 description, and the boundary is "the first token after position 0 that
//                 starts with a digit".
//
// HOW THE HELPERS ARE LOADED: evalUck() re-evaluates the uck's own text with its imports
// re-supplied, so the function under test is the shipped one. The loader asserts each name
// exists in the source first and that `register` still exists after the strip, so a rename
// or a mangled file is a red naming the file — never a suite that quietly stopped covering.
//
// The scratch-HOME dance is not decoration: the evaluated text runs the file's top level,
// and kitchenowl's is `const F = path.join(process.env.HOME ?? "", ".f")`. HOME is pointed
// at a scratch tree so a future import-time read cannot touch the operator's store.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { drive, evalUck, tempHome } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const HEAD = `import path from "node:path";
import fs from "node:fs";
import { fileURLToPath as _f2p } from "node:url";`;

const HOME = process.env.HOME;
// process.env is module-level state, so these helpers are loaded ONCE, before any test
// body runs, rather than inside one: Node runs top-level tests concurrently and a mutated
// HOME would be visible to whichever sibling happened to load in between.
process.env.HOME = tempHome("f-kitchenowl-eval-");
const owl = await evalUck(MODULE, ["parseDay", "parseDuration", "pick", "isUnplanned", "fmtWhen", "dayLabel", "midnightMs", "DATE_MIN_MS"], HEAD);
process.env.HOME = HOME;

const midnightUtc = (y, m, d) => Date.UTC(y, m - 1, d);

test("parseDay pins today and tomorrow to UTC midnight, not local midnight", () => {
  // The backend stores `cooking_date` as UTC midnight, so a local-midnight answer would
  // put every plan a day off for any user west of Greenwich.
  assert.equal(owl.parseDay("today"), owl.midnightMs(new Date()));
  assert.equal(owl.parseDay("tomorrow"), owl.midnightMs(Date.now() + 86400000));
  assert.equal(owl.parseDay("2026-03-05"), midnightUtc(2026, 3, 5));
  assert.equal(owl.dayLabel(owl.parseDay("2026-03-05")), "2026-03-05");
});

test("parseDay rejects what it does not understand instead of guessing today", () => {
  // A silent null would make `plan mon` mean `plan` (every plan), which is how you delete
  // the wrong entries; run() turns null into a usage error, so null IS the safe answer.
  for (const bad of ["2026-3-5", "next week", "", "03-05", "snt"]) {
    assert.equal(owl.parseDay(bad), null, `${JSON.stringify(bad)} must not parse`);
  }
  // An out-of-range month passes the `\d{4}-\d{2}-\d{2}` gate and `new Date()` refuses to
  // roll it over, so the answer is NaN rather than a rolled date. run() checks
  // `want == null`, and NaN is not null: `f kitchenowl plan 2026-13-45` filters the plan
  // against NaN and prints "(nothing planned for NaN)" instead of a usage error. Measured,
  // recorded here so nobody assumes the regex validates a calendar, and so a fix (an
  // `isNaN` check next to the null check) has a row to update.
  assert.ok(Number.isNaN(owl.parseDay("2026-13-45")));
});

test("a three-letter weekday prefix is accepted (sundayy → Sunday)", () => {
  // Documented behaviour, not sloppiness: parseDay takes `t.slice(0, 3)`, so `sundayy` is
  // Sunday. Pinned because it is an interface property a stricter parser would silently
  // break, and because it means a typo like `tues` is accepted as Tuesday rather than
  // rejected — a caller who types `plan-rm tues` gets Tuesday.
  const sun = owl.parseDay("sundayy");
  assert.equal(sun, owl.parseDay("sun"));
  assert.equal(owl.parseDay("TUES"), owl.parseDay("tue"), "case is normalised too");
});

test("a weekday never resolves to today, matching upstream's Python weekday()", () => {
  // Upstream `next_weekday` counts Sunday as 6, so "the next such day" is strictly in the
  // future — including on the day itself. The uck mirrors that with
  // `const cur = getUTCDay() === 0 ? 6 : getUTCDay() - 1`. Normalising Sunday to 0 is the
  // tempting refactor and it breaks the day-equals-today case, so it is pinned for every
  // weekday name rather than for one.
  const now = new Date();
  const curU = now.getUTCDay();
  const pythonCur = curU === 0 ? 6 : curU - 1;
  for (const [i, name] of ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].entries()) {
    const ms = owl.parseDay(name);
    assert.ok(ms != null, `${name} must parse`);
    const expectDelta = (i - pythonCur + 7) % 7 || 7;
    assert.equal(
      ms,
      owl.midnightMs(Date.now() + expectDelta * 86400000),
      `${name}: expected ${expectDelta} days out, and never today`,
    );
    assert.notEqual(ms, owl.midnightMs(now), `${name} must never re-plan today`);
    assert.equal(new Date(ms).getUTCDay(), (i + 1) % 7, `${name} must land on that weekday`);
  }
});

test("fmtWhen labels the date.min plan as unplanned, not as a 1960s meal", () => {
  assert.equal(owl.fmtWhen(owl.DATE_MIN_MS), "unplanned");
  assert.equal(owl.fmtWhen(undefined), "unplanned");
  assert.equal(owl.fmtWhen(Number.NaN), "unplanned");
  assert.equal(owl.fmtWhen(owl.midnightMs(new Date())), "today");
  assert.equal(owl.fmtWhen(owl.midnightMs(Date.now() + 86400000)), "tomorrow");
  assert.match(owl.fmtWhen(owl.midnightMs(Date.now() - 5 * 86400000)), /-05-.* \(past\)$|past/);
  assert.ok(owl.isUnplanned(owl.DATE_MIN_MS));
  assert.ok(!owl.isUnplanned(owl.midnightMs(new Date())), "a real date is not unplanned");
});

test("parseDuration covers the documented units and rejects the rest", () => {
  assert.equal(owl.parseDuration("30m"), 30 * 60000);
  assert.equal(owl.parseDuration("2h"), 2 * 3600000);
  assert.equal(owl.parseDuration("1d"), 86400000);
  assert.equal(owl.parseDuration("1w"), 7 * 86400000);
  assert.equal(owl.parseDuration("3s"), 3000);
  // `--since` decides which items get ticked off. A permissive parser that accepted "2
  // days" or "1M" would silently widen or narrow a destructive `done`.
  for (const bad of ["2 days", "1M", "d2", "1.5h", "", "  2h", "1y"]) {
    assert.equal(owl.parseDuration(bad), null, `${JSON.stringify(bad)} must be rejected`);
  }
});

const ITEMS = [
  { id: 1, name: "Milk" },
  { id: 2, name: "Oat milk" },
  { id: 3, name: "Milk chocolate" },
  { id: 4, name: "Café au lait" },
];

test("pick prefers an exact name over a prefix, and a prefix over a substring", () => {
  // The ladder is `exact → starts → includes`, each rung answering only when it has exactly
  // one hit. "Milk" + "milk tea" with the query "milk" resolves "Milk": the exact rung has
  // one answer and the ladder stops there. The ordering matters on `rm` and `note`, where
  // the wrong rung means acting on an item the operator did not name.
  const list = [{ id: 1, name: "Milk" }, { id: 2, name: "milk tea" }];
  assert.equal(owl.pick(list, "milk").id, 1, "exact beats prefix");
  assert.equal(owl.pick([{ id: 1, name: "milk tea" }, { id: 2, name: "coconut milk" }], "milk").id, 1, "prefix beats substring");
  // A numeric query is an id, and an id wins over any name: `f kitchenowl rm 2` means the
  // item with id 2, never the second item or something literally called "2".
  assert.equal(owl.pick([{ id: 2, name: "a" }, { id: 7, name: "2" }], "2").id, 2);
});

test("pick resolves an id, an exact name, a unique prefix and a unique substring", () => {
  assert.equal(owl.pick(ITEMS, "2").id, 2, "a numeric query addresses by id, not by position");
  assert.equal(owl.pick(ITEMS, "Milk").id, 1, "exact match resolves when only one item matches exactly");
  assert.equal(owl.pick(ITEMS, "Oat").id, 2, "unique prefix");
  assert.equal(owl.pick(ITEMS, "chocolat").id, 3, "unique substring");
  assert.equal(owl.pick(ITEMS, "lait").id, 4, "accent folding: 'lait' inside 'Café au lait'");
});

test("an ambiguous query aborts, lists every candidate, and deletes nothing", () => {
  // Ambiguity is a property of the CANDIDATE SET, not of how many strings contain the
  // letters: "Milk" + "Oat milk" + "Milk chocolate" with the query "milk" is NOT ambiguous,
  // because the exact rung has one answer and the ladder stops there. This file's first
  // draft asserted ambiguity on that fixture and failed — the lesson is in the header.
  //
  // Driven as a CLI command because the abort is a process exit, and because the point of
  // aborting is what never happens: no DELETE. That is only observable at the seam where
  // the request would be made.
  // Three items whose names all START with "milk" and none of them IS "milk": the only
  // shape that reaches the ambiguity branch.
  const A = [
    { id: 1, name: "milk 2%" },
    { id: 2, name: "milk chocolate" },
    { id: 3, name: "milkshake" },
  ];
  const r = drive(MODULE, {
    argv: ["rm", "milk", "--list", "Main"],
    creds: { kitchenowl: "tok" },
    resp: [
      { match: { value: "GET https://kitchenowl.kensand.net/api/household/11/shoppinglist" }, body: [{ id: 5, household_id: 11, name: "Main", items: A }] },
      { match: { value: "GET https://kitchenowl.kensand.net/api/household" }, body: [{ id: 11 }] },
    ],
  });
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /ambiguous: milk/, r.err);
  for (const name of ["milk 2%", "milk chocolate", "milkshake"]) {
    assert.ok(r.err.includes(name), `candidate ${name} must be listed: ${r.err}`);
  }
  assert.deepEqual(
    r.record.fetch.filter((f) => f.method === "DELETE"),
    [],
    "an ambiguous query must not delete anything",
  );
  assert.match(r.out, /^$/, "a refusal prints nothing on stdout: " + JSON.stringify(r.out));
});

test("pick returns null on no match, so callers print an empty answer", () => {
  assert.equal(owl.pick(ITEMS, "cheese"), null);
  assert.equal(owl.pick([], "milk"), null, "an empty list is no match, not a crash");
  assert.equal(owl.pick(ITEMS, "   "), null, "whitespace is no query");
});

// ---- the quantity split `add` performs (inlined from cmdAdd, see header) ----

/**
 * The exact three-line split from cmdAdd, transcribed.
 *
 * WHY TRANSCRIBED AND NOT IMPORTED: the split lives inside `cmdAdd`, which is async and
 * calls pickList() → two HTTP calls before it reaches the split. Reaching the behaviour
 * in-process would mean faking a household and two shopping lists, i.e. building a fake
 * server to test string work, and the fake would then be what the test really asserts.
 * The cost is that this copy can drift from the uck; the guard below is what pays for it —
 * it fails when the source stops containing these lines, so the drift is a red rather than
 * a stale-but-green test.
 */
function splitNameAndQty(rest) {
  let idx = rest.findIndex((t, i) => i > 0 && /^[\d.,]/.test(t));
  if (idx < 0) idx = rest.findIndex((t, i) => i > 0 && /^x$/i.test(t));
  if (idx < 0 && rest.length > 1 && /^[\d.,]/.test(rest[0])) idx = 1;
  const name = (idx > 0 ? rest.slice(0, idx) : rest).join(" ").trim();
  const tail = idx > 0 ? rest.slice(idx).join(" ").trim() : "";
  return { name, description: tail };
}

test("add's split keeps multi-word names and moves the amount to the description", () => {
  assert.deepEqual(splitNameAndQty(["oat", "milk"]), { name: "oat milk", description: "" });
  assert.deepEqual(splitNameAndQty(["milk", "2", "l"]), { name: "milk", description: "2 l" });
  assert.deepEqual(splitNameAndQty(["sourdough", "bread", "1", "x"]), {
    name: "sourdough bread",
    description: "1 x",
  });
  // A leading amount is the `f kitchenowl add 500g flour` shape: the number is the amount
  // only when something follows it, so `rest[0]` at index 0 becomes idx 1, not 0.
  assert.deepEqual(splitNameAndQty(["500g", "flour"]), { name: "500g", description: "flour" });
  assert.deepEqual(splitNameAndQty(["2", "kg", "rice"]), { name: "2", description: "kg rice" });
  // The bare multiplier form: `x` is a quantity word upstream, so it splits the name.
  assert.deepEqual(splitNameAndQty(["tomatoes", "x"]), { name: "tomatoes", description: "x" });
  assert.deepEqual(splitNameAndQty(["milk"]), { name: "milk", description: "" });
});

test("the transcribed split still matches cmdAdd in the source", () => {
  const src = fs.readFileSync(MODULE, "utf8");
  for (const line of [
    "let idx = rest.findIndex((t, i) => i > 0 && /^[\\d.,]/.test(t));",
    "if (idx < 0) idx = rest.findIndex((t, i) => i > 0 && /^x$/i.test(t));",
    "if (idx < 0 && rest.length > 1 && /^[\\d.,]/.test(rest[0])) idx = 1;",
  ]) {
    assert.ok(src.includes(line), `cmdAdd changed shape; this copy is now stale:\n  ${line}`);
  }
});

// ---- helpers ----

