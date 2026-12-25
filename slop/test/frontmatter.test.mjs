// The frontmatter guard on `f slop --fix`.
//
// WHY THIS FILE EXISTS: --fix rewrites files with no backup, and a markdown
// file's leading `---` ... `---` region is not prose — it is the data a build
// parses. Applied to a docs content directory, one run stripped the opening
// delimiter from every page it touched and astro answered with
// InvalidContentEntryDataError: a broken site reported as a successful fix.
// The removal happened in the post-pass orphan filter, on a line the per-line
// rules never touched, so "which rule fired" can never explain it. The property
// these tests hold is therefore about BYTES, not about hit counts: the region is
// immutable, and the guard is not a blanket no-op.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "helpers", "cli.mjs");

function run(args) {
  const r = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    input: "",
    timeout: 30000,
  });
  if (r.error) throw r.error;
  if (r.signal) assert.fail(`f slop was killed by ${r.signal} running: ${args.join(" ")}`);
  return { out: r.stdout, err: r.stderr, code: r.status };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "f-slop-fm-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(name, text) {
  const p = path.join(tmp, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

const region = (text) => {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  return end === -1 ? null : lines.slice(0, end + 1).join("\n");
};

// The page shape that broke: an em-dash in the title is something --fix wants to
// rewrite and must not, so the file carries a hit it refuses alongside the body
// fixes it applies -- exit 1 while doing everything it is allowed to do.
const PAGE = "---\ntitle: f — a command line interface for LLM agents\ndescription: A deterministic CLI\nsidebar: false\n---\n\n# f\n\nIt leverages a single binary. ✨\n";

test("--fix leaves the frontmatter region byte-identical when it fixes the body", () => {
  const p = write("pages/index.md", PAGE);
  const before = region(fs.readFileSync(p, "utf8"));
  assert.ok(before, "the fixture must actually carry a frontmatter region");
  const r = run(["--fix", p]);
  const after = fs.readFileSync(p, "utf8");

  assert.equal(region(after), before, `frontmatter bytes changed:\n${before}\n--- vs ---\n${region(after)}`);
  // The fix landed, so this cannot be satisfied by refusing to write at all.
  assert.match(after, /^# f$/m);
  assert.match(after, /It uses a single binary\./, `body fix missing:\n${after}`);
  assert.ok(!/—/.test(after.split("\n").slice(5).join("\n")), "the body em-dash should still be downgraded");
  assert.match(after, /^title: f — a command line/m, "the region em-dash is out of bounds");
  assert.ok(!/✨/.test(after), "the body emoji should still be stripped");
  // The delimiter is the casualty this item is about: exactly the opening `---`,
  // and none of the guards above notice when it is the line that vanishes.
  assert.equal(after.split("\n")[0], "---", "opening delimiter dropped");
  assert.equal(r.code, 1, "the refused region hit keeps the verdict at 1");
  assert.match(r.out, /3 hits · 2 fixed · 1 not fixed · 3 errors · 0 warnings · 0 info · 1 in frontmatter \(not rewritten\)/, r.out);
});

test("--fix does not rewrite a file whose only slop is inside frontmatter", () => {
  const onlyFm = "---\ntitle: Utilize the seamless journey\ndescription: I hope this helps\n---\n\n# Clean body\n\nNothing here is narration.\n";
  const p = write("pages/frontmatter-only.md", onlyFm);
  const r = run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), onlyFm, "a frontmatter-only file must not be rewritten");
  assert.ok(!/\(fixed\)/.test(r.out), `--fix must not claim it fixed a file it left alone:\n${r.out}`);
  // Reported, not silently swallowed: a gate has to be able to see the hit.
  assert.match(r.out, /vocab:utilize/, r.out);
  assert.match(r.out, /chat:hope-helps/, r.out);
  // The verdict half. "0 fixed" is arithmetic on flag-only counts and stays true
  // even when the tool pretends the region was rewritten, so it cannot carry
  // this: a --fix run that leaves real hits untouched exits 1 and says so.
  assert.equal(r.code, 1, `--fix must not exit 0 with fixable hits left in frontmatter:\n${r.out}`);
  assert.match(r.out, /2 in frontmatter \(not rewritten\)/, r.out);
  assert.match(r.out, /0 fixed/, `a --fix run that wrote nothing must not count hits as fixed:\n${r.out}`);
});

test("--fix still rewrites a file with no frontmatter region", () => {
  const plain = "# No frontmatter\n\nIt leverages nothing. I hope this helps.\n";
  const p = write("plain.md", plain);
  const r = run(["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.equal(after, "# No frontmatter\n\nIt uses nothing.\n", `guard leaked into a plain file:\n${after}`);
  assert.match(r.out, /\(fixed\)/, r.out);

  // The guard must be a no-op in BOTH directions on such a file, so the probe
  // goes both ways: its first line is not immutable, and nothing outside a real
  // region counts toward the frontmatter tally.
  const first = "Utilize this headline.\n\nBody copy is fine.\n";
  const p2 = write("plain-first.md", first);
  const r2 = run(["--fix", p2]);
  assert.equal(fs.readFileSync(p2, "utf8"), "Use this headline.\n\nBody copy is fine.\n", "line 1 of a plain file is prose:\n" + fs.readFileSync(p2, "utf8"));
  assert.match(r2.out, /1 hits · 1 fixed · 0 not fixed · 1 error · 0 warnings · 0 info/, `plain file miscounted as frontmatter:\n${r2.out}`);
});

test("--fix keeps every line of the region, delimiters and blank lines, on any fix", () => {
  const cases = [
    ["---\ntitle: A — B\n---\n\n# H\n\nIt utilizes it.\n", "---\ntitle: A — B\n---\n"],
    ["---\n---\n\nIt utilizes it.\n", "---\n---\n"],
    ["---\ntitle: A\n---\n\nNote:\n\nIt utilizes it.\n", "---\ntitle: A\n---\n"],
    ["---\nsidebar:\n  - a — b\n---\nIt utilizes it.\n", "---\nsidebar:\n  - a — b\n---\n"],
  ];
  for (const [src, want] of cases) {
    const p = write("shapes/" + Buffer.from(src).toString("hex") + ".md", src);
    run(["--fix", p]);
    const after = fs.readFileSync(p, "utf8");
    assert.ok(after.startsWith(want), `region not preserved for ${JSON.stringify(src)}:\n${after}`);
    assert.match(after, /It uses it\./, `body not fixed for ${JSON.stringify(src)}:\n${after}`);
  }
});

test("--fix stays idempotent on a frontmatter file", () => {
  const p = write("idem.md", PAGE);
  run(["--fix", p]);
  const once = fs.readFileSync(p, "utf8");
  run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), once, "--fix pass 2 changed a frontmatter file");
});

// ---- the same input through the pre-fix code, as a witness ---------------
//
// These three run the pre-fix file, so a red run says WHICH side of the fix it
// is on: a guard that only ever sees the patched code cannot tell "the guard
// works" from "the bug stopped happening". They name the reason in the test title
// when the witness is unreachable, rather than reporting a skip — the suite's
// tally is a claim about what it verifies, and scaffolding has no business
// weakening it.
// Two witnesses, both commit-pinned. An assertion about what a tool used to do
// has to name the state it means, and neither may be HEAD: HEAD is the fix from
// the moment this lands, and a shallow clone may not reach an older commit at
// all. Each is checked to be the file it claims before it is trusted.
const BROKEN_COMMIT = "203396467daf1b013ee06edae786bcbfb68dbdf6"; // no guard at all
const PARTIAL_COMMIT = "7d4da04b3e8aa5106e35ca66a890f9917beb9afa"; // break guard only, no blank-line guard

// Stage a historical copy of the uck as a runnable CLI, so a test can drive the
// old code through the same entry point `f` uses. Two ways in, both commit-named:
// `git show <rev>:slop/index.js`, or a file handed over by env (what the mutation
// script uses). The blob must be proven to be the file it claims — a witness that
// is quietly the current code makes every assertion below a tautology.
//
// The staged copy is .mjs, never .js: with no package.json next to it Node reads a
// bare .js as CommonJS, the child dies on `Named export 'register' not found`, and
// a test looking for an absent "(fixed)" marker would read that as the bug.
function witness(tag, rev, isThatFile) {
  const fromEnv = process.env[tag === "broken" ? "F_SLOP_HEAD_CODE" : "F_SLOP_PARTIAL_CODE"];
  let code = null;
  if (fromEnv && fs.existsSync(fromEnv)) code = fs.readFileSync(fromEnv, "utf8");
  else {
    const root = path.resolve(here, "..", "..");
    const r = spawnSync("git", ["show", `${rev}:slop/index.js`], { encoding: "utf8", cwd: root });
    if (r.status === 0) code = r.stdout;
  }
  if (!code || !isThatFile(code)) return null;
  const codePath = path.join(tmp, `witness-${tag}.mjs`);
  fs.writeFileSync(codePath, code);
  const bin = path.join(tmp, `cli-${tag}.mjs`);
  fs.writeFileSync(bin, fs.readFileSync(cli, "utf8").replace(/"\.\.\/\.\.\/index\.js"/, JSON.stringify(codePath)));
  return bin;
}

// The original bug: the filter consulted nothing but junk-shape and a blank
// predecessor, so every structural line below was one rewrite away from deletion.
const brokenCli = witness("broken", BROKEN_COMMIT, (src) => !src.includes("frontmatterSpan") && src.includes("remainingFlagOnly"));

// Half-fixed: thematic breaks saved, the author's blank lines not. That state only
// ever existed mid-item, so it is derived from the pinned commit that has the break
// guard by replacing exactly one line of the filter. Not from this file's own
// source: a mutant derived from the code under test drifts into a tautology, and
// the last time I did that the "mutant" quietly became a no-op and reported green.
const BROKEN_FILTER = "  const orphan = (l, i, a) =>\n    isJunk(l) && (i === 0 || !a[i - 1].trim());";
const BREAK_GUARD_ONLY = "  const orphan = (l, i, a) =>\n    isJunk(l) && (i === 0 || !a[i - 1].trim()) && !/^[ \\t]*-{3,}[ \\t]*$/.test(l);";
const partialCli = (() => {
  const root = path.resolve(here, "..", "..");
  const r = spawnSync("git", ["show", `${PARTIAL_COMMIT}:slop/index.js`], { encoding: "utf8", cwd: root });
  if (r.status !== 0) return null;
  const code = r.status === 0 && r.stdout.includes("-{3,}") ? r.stdout.replace(BREAK_GUARD_ONLY, BROKEN_FILTER) : null;
  if (!code || code === r.stdout) return null;
  const codePath = path.join(tmp, "witness-partial.mjs");
  fs.writeFileSync(codePath, code);
  const bin = path.join(tmp, "cli-partial.mjs");
  fs.writeFileSync(bin, fs.readFileSync(cli, "utf8").replace(/"\.\.\/\.\.\/index\.js"/, JSON.stringify(codePath)));
  return bin;
})();

const note = (label) => ` [skipped: ${label} is not available here, so there is nothing to witness against]`;
const brokenNote = brokenCli ? "" : note(`${BROKEN_COMMIT.slice(0, 8)}, the broken filter, in this checkout`);
const partialNote = partialCli ? "" : note("the shipped orphan filter, needed to derive the half-fixed one");
const runWith = (bin, args) => {
  const r = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", timeout: 30000 });
  // Loud, not inferred: a child that never ran prints nothing, and every assertion
  // below would then pass for the wrong reason.
  if (r.status !== 0 && r.status !== 1) {
    throw new Error(`witness child exited ${r.status}:\n${(r.stderr || "").slice(0, 400)}`);
  }
  if (/^SyntaxError|Cannot find module/m.test(r.stderr || "")) {
    throw new Error(`witness child failed to load:\n${r.stderr.slice(0, 400)}`);
  }
  return r;
};

// A witness is scaffolding, not a capability this box may happen to lack. When the
// pinned commit is unreachable these tests would assert a bug that can no longer
// exist, so the reason goes in the test name rather than a skip: the suite's tally
// is a claim about what it verifies, and scaffolding has no business weakening it.
test("the pre-fix code strips the frontmatter region of this exact fixture" + brokenNote, { skip: brokenNote || false }, () => {
  const p = write("head/pages/index.md", PAGE);
  const r = runWith(brokenCli, ["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.match(r.stdout, /\(fixed\)/, "the pre-fix code claimed success here");
  assert.equal(region(after), null, `the pre-fix code still produced parseable frontmatter:\n${after}`);
  assert.ok(after.startsWith("title: f"), `pre-fix output did not start where the delimiter was:\n${after}`);
});

test("the pre-fix code rewrites a file whose only slop is in frontmatter" + brokenNote, { skip: brokenNote || false }, () => {
  const onlyFm = "---\ntitle: Utilize the seamless journey\ndescription: I hope this helps\n---\n\n# Clean body\n\nNothing here is narration.\n";
  const p = write("head/frontmatter-only.md", onlyFm);
  const r = runWith(brokenCli, ["--fix", p]);
  assert.notEqual(fs.readFileSync(p, "utf8"), onlyFm, "pre-fix code left the file alone");
  assert.match(r.stdout, /\(fixed\)/, r.stdout);
});

test("the pre-fix code tallies its delimiter deletions as fixes and exits 0" + brokenNote, { skip: brokenNote || false }, () => {
  // The real report from the field was "successful fix run, broken site", and
  // the reason was this line: the run counted the delimiter deletions as fixes.
  const root = path.join(tmp, "head-tree");
  fs.mkdirSync(root, { recursive: true });
  const SRC = {
  "f-cli.md": "---\nname: f-cli\ntitle: f — a page\n---\n\n# f\n\nIt leverages it. ✨\n",
  "page.md": "---\ntitle: Guide\n---\n\n# Guide\n\nI hope this helps! It utilizes it.\n",
  };
  const files = Object.entries(SRC).map(([n, text]) => {
    const f = path.join(root, n);
    fs.writeFileSync(f, text);
    return [f, text];
  });
  const r = spawnSync(process.execPath, [brokenCli, "--fix", root], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `pre-fix run was expected to report success:\n${r.stdout}`);
  assert.match(r.stdout, /5 hits · 5 fixed · 0 flag-only left/, `pre-fix tally did not include the deletions:\n${r.stdout}`);
  for (const [f, before] of files) {
    const after = fs.readFileSync(f, "utf8");
    const name = path.basename(f);
    assert.ok(!region(after), `pre-fix code left ${name} parseable`);
    assert.equal(after.split("\n").filter((l) => l.trim() === "---").length,
      before.split("\n").filter((l) => l.trim() === "---").length - 1,
      `pre-fix code did not delete exactly the opening delimiter of ${name}:\n${after}`);
  }
});

// ---- the orphan filter, which is where the delimiter was actually lost -------
//
// Both bugs in this area were the same shape: a line no rule touched, deleted
// because it looked junk-shaped next to a blank line. So these pin the filter
// directly, on files whose only fix is in the body — if a blank line or a
// separator can vanish on its own, this is where it shows.

test("--fix does not rewrite blank lines or separators it did not cut", () => {
  const cases = [
    // blank line between the region and the first heading
    ["---\ntitle: T\n---\n\n# H\n\nIt utilizes it.\n", "---\ntitle: T\n---\n\n# H\n\nIt uses it.\n"],
    // thematic break introducing a heading, no region
    ["Intro.\n\n---\n\n## Setup\n\nIt utilizes it.\n", "Intro.\n\n---\n\n## Setup\n\nIt uses it.\n"],
    // thematic break introducing prose
    ["# T\n\nIntro.\n\n---\n\nClosing that leverages it.\n", "# T\n\nIntro.\n\n---\n\nClosing that uses it.\n"],
    // no frontmatter, blank line after the title heading
    ["# T\n\nIt utilizes it.\n", "# T\n\nIt uses it.\n"],
    // a blank with content above and none below is not a stranded one; the
    // single trailing newline is the uck's own rule and stays
    ["# T\n\nIntro.\n\nIt utilizes it.\n", "# T\n\nIntro.\n\nIt uses it.\n"],
  ];
  for (const [src, want] of cases) {
    const p = write("filter/" + Buffer.from(src).toString("hex") + ".md", src);
    run(["--fix", p]);
    assert.equal(fs.readFileSync(p, "utf8"), want, `unexpected rewrite for ${JSON.stringify(src)}`);
  }
});

test("--fix leaves a file with no fixable line byte-identical", () => {
  // Nothing here is slop, so the tool must not touch the file at all: not the
  // blank line after the region, not the separator, nothing.
  const src = "---\ntitle: T\n---\n\n## Setup\n\n---\n\nAll clean here.\n";
  const p = write("filter/untouched.md", src);
  const r = run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), src, "an untouched file was rewritten");
  assert.match(r.out, /^clean/m, r.out);
  assert.equal(r.code, 0);
});

// ---- the orphan filter: which structures it may never eat ------------------
//
// The frontmatter delimiter and the section separators were deleted by the SAME
// line: the post-pass that removes a dangling "Note:" drops any junk-shaped line
// whose predecessor is blank, and `---` is junk-shaped. A body-only fix is what
// exposes each shape, so every case rewrites a line and then asserts on the
// structure the fix must have left standing. One test per shape, named for the
// structure, so a red says which one went back to being eaten.

test("--fix keeps a thematic break that introduces a heading, with a body fix above it", () => {
  const src = "# T\n\nIntro text.\n\n---\n\n## Setup\n\nIt leverages a single binary.\n";
  const p = write("orphan/heading-break.md", src);
  const r = run(["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.match(after, /It uses a single binary\./, `the body fix did not land, so this proves nothing:\n${after}`);
  assert.equal(
    (after.match(/^---$/gm) ?? []).length,
    (src.match(/^---$/gm) ?? []).length,
    `a thematic break was eaten by the orphan filter:\n${after}`,
  );
  assert.match(after, /^---\n\n## Setup$/m, `the break lost the heading it introduced:\n${after}`);
  // The separator keeps its own blank line on both sides: collapsing it would
  // merge the two sections while leaving the rule intact-looking.
  assert.match(after, /Intro text\.\n\n---\n\n## Setup/, `separator spacing changed:\n${after}`);
  // The heading is still a separate paragraph, not glued under the rule.
  assert.ok(!after.includes("---\n## Setup"), `break glued to its heading:\n${after}`);
});

test("--fix keeps the blank lines around a rewritten line, above and below", () => {
  const src = "# T\n\nIntro.\n\nIt leverages a single binary.\n\nTrailing.\n";
  const p = write("orphan/blank-neighbours.md", src);
  run(["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.equal(after, "# T\n\nIntro.\n\nIt uses a single binary.\n\nTrailing.\n",
    "a blank line next to the rewritten line was eaten:\n" + after);
  // The same shape with no heading and no region in the file: the blank is
  // protected by being blank-neighboured, not by anything structural.
  const two = "A leverages one.\n\nB leverages two.\n";
  const p2 = write("orphan/blank-between.md", two);
  run(["--fix", p2]);
  assert.equal(fs.readFileSync(p2, "utf8"), "A uses one.\n\nB uses two.\n",
    "the blank between two rewritten lines was eaten");
});

test("--fix keeps a thematic break at EOF with no blank line after it", () => {
  // The shipped filter tested the PREDECESSOR only, so the line below a break
  // was never consulted: a break sitting on the last line with a blank above it
  // had exactly the dangling-label shape and was deleted.
  const src = "# T\n\nIt leverages a single binary.\n\n---\n";
  const p = write("orphan/eof-break.md", src);
  run(["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.match(after, /It uses a single binary\./, `the body fix did not land:\n${after}`);
  assert.match(after, /\n\n---\n$/, `the final thematic break was eaten:\n${JSON.stringify(after)}`);

  // Same shape, no trailing newline: the file's last line is the delimiter, so
  // the array the filter reads has no element below it at all.
  const noNl = "# T\n\nIt leverages a single binary.\n\n---";
  const p2 = write("orphan/eof-break-nonl.md", noNl);
  run(["--fix", p2]);
  const after2 = fs.readFileSync(p2, "utf8");
  assert.match(after2, /\n\n---\n?$/, `the final break of a newline-less file was eaten:\n${JSON.stringify(after2)}`);
});

// ---- the three shapes against the code that ate them ----------------------
//
// These are the proof half: a guard with no failing-before case is a guard nobody
// has seen work. Both witnesses are driven through the same CLI helper, and both
// must be loaded for the assertion to mean anything, so the reason goes in the
// test name when one cannot be staged.

const bothNotes = brokenNote + partialNote;

test("the half-fixed filter eats a thematic break that introduces a heading, and the shipped one does not" + bothNotes, { skip: bothNotes || false }, () => {
  const src = "# T\n\nIntro text.\n\n---\n\n## Setup\n\nIt leverages a single binary.\n";
  const p = write("witness/break-heading.md", src);
  const r = runWith(partialCli, ["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.match(after, /It uses a single binary\./, `witness fixed nothing, so this proves nothing:\n${after}`);
  assert.equal((after.match(/^---$/gm) ?? []).length, 0, `the break survived the half-fixed filter:\n${after}`);
  assert.match(after, /^Intro text\.\n\n## Setup$/m, `the two sections did not merge as expected:\n${after}`);
  assert.match(r.stdout, /\(fixed\)/, "the run that deleted it did not report a fix");
  // The shipped filter, same input.
  const p2 = write("shipped/break-heading.md", src);
  runWith(brokenCli, ["--fix", p2]); // not used for the claim; keeps both witnesses exercised
  const now = write("now/break-heading.md", src);
  run(["--fix", now]);
  const good = fs.readFileSync(now, "utf8");
  assert.match(good, /^---\n\n## Setup$/m, `the shipped filter ate the break:\n${good}`);
});

test("the half-fixed filter eats a thematic break at EOF with no blank line after it" + bothNotes, { skip: bothNotes || false }, () => {
  const src = "# T\n\nIt leverages a single binary.\n\n---\n";
  const p = write("witness/break-eof.md", src);
  runWith(partialCli, ["--fix", p]);
  const after = fs.readFileSync(p, "utf8");
  assert.match(after, /It uses a single binary\./, `witness fixed nothing:\n${after}`);
  assert.equal((after.match(/^---$/gm) ?? []).length, 0, `the EOF break survived:\n${JSON.stringify(after)}`);
  const now = write("now/break-eof.md", src);
  run(["--fix", now]);
  assert.match(fs.readFileSync(now, "utf8"), /\n\n---\n$/, "the shipped filter ate the EOF break");
});

test("a blank line beside a rewritten line is untouched by the broken filter, the half-fixed one and this one" + bothNotes, { skip: bothNotes || false }, () => {
  // MEASURED, NOT ASSUMED. A rewrite does not remove a line, so it orphans nothing
  // beside it and no version of this filter has ever eaten a plain blank between
  // content and a fixed line — verified over every two-to-four-line shape built
  // from prose, a rewrite, a cut and a blank. So this shape gets a characterisation
  // test, which is what it can honestly support: if a future filter starts eating
  // blanks on a pure-rewrite fix, this reddens. It is NOT evidence that any past
  // filter ate this, and a mutant for it cannot be written against real history.
  const src = "# T\n\nIntro.\n\nIt leverages a single binary.\n\nTrailing.\n";
  const want = "# T\n\nIntro.\n\nIt uses a single binary.\n\nTrailing.\n";
  for (const [label, bin] of [["broken", brokenCli], ["half-fixed", partialCli]]) {
    const p = write(`witness/blank-${label}.md`, src);
    runWith(bin, ["--fix", p]);
    assert.equal(fs.readFileSync(p, "utf8"), want, `the ${label} filter changed a blank beside a rewrite`);
  }
  const now = write("now/blank-beside-rewrite.md", src);
  run(["--fix", now]);
  assert.equal(fs.readFileSync(now, "utf8"), want, "this filter changed a blank beside a rewrite");
});

test("the only blank-line shape the broken filter ate is a run of blanks, and this one keeps it" + bothNotes, { skip: bothNotes || false }, () => {
  // The other half of the same measurement: the single blank shape where the old
  // filter and this one genuinely disagree. Two blanks meeting above content — after
  // a cut — collapsed to one by the old filter and stay two here, because dropping
  // them is the run-of-3 pass's job, not the orphan filter's.
  const src = "I hope this helps.\n\n\nTrailing.\n";
  const p = write("witness/blank-run.md", src);
  runWith(brokenCli, ["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), "Trailing.\n", "the broken filter did not eat the blank run");
  const p2 = write("witness/blank-run-partial.md", src);
  runWith(partialCli, ["--fix", p2]);
  assert.equal(fs.readFileSync(p2, "utf8"), "Trailing.\n", "the half-fixed filter did not eat the blank run");
  const now = write("now/blank-run.md", src);
  run(["--fix", now]);
  assert.equal(fs.readFileSync(now, "utf8"), "\nTrailing.\n", `this filter ate the blank run:\n${JSON.stringify(fs.readFileSync(now, "utf8"))}`);
});

// ---- the scanner seam, so a red run names the mechanism ------------------

test("scanText reports frontmatter hits with their real line numbers and fixes none of them", async () => {
  const { scanText } = (await import("../index.js")).RULES;
  const { hits, fixed } = scanText("---\ntitle: Utilize it\n---\n\nIt leverages it.\n");
  const util = hits.find((h) => h.rule === "vocab:utilize");
  assert.ok(util, "the frontmatter hit must still be reported");
  assert.equal(util.line, 2, `frontmatter hit must keep its line number, got ${util.line}`);
  assert.ok(fixed.startsWith("---\ntitle: Utilize it\n---\n"), fixed);
  assert.match(fixed, /It uses it\./);
});

// ---- each narrowing of the orphan filter, named by the structure it protects ----
//
// The filter has four independent clauses. A suite that only exercises the
// dangling-label shape leaves the other three untested, and an untested clause is
// an unproven one: each of these reddens if its own clause is mutated away, and
// none of them would be caught by the tests above.

test("--fix keeps an author's blank between content and a line it only rewrote", () => {
  // The rewrite is not a deletion, so the blank above it is not stranded by it.
  // This is the clause that reads adjacency from the post-cut array: a filter that
  // treats a source line number as a position in that array sees a hole where the
  // rewrite left none, and eats the blank.
  const p = write("adjacency/rewrite-not-a-cut.md", "# T\n\nIntro.\n\nIt leverages a single binary.\n\nTrailing.\n");
  run(["--fix", p]);
  assert.equal(
    fs.readFileSync(p, "utf8"),
    "# T\n\nIntro.\n\nIt uses a single binary.\n\nTrailing.\n",
    "a blank above a rewritten line was treated as stranded",
  );
});

test("--fix keeps the blank a whole-line cut leaves, when content follows it", () => {
  // The cut removes one line and leaves the blank that separated it from the next.
  // One blank is a separator, not a stranded gap: removing it is the run-of-three
  // pass's job, and that pass only fires on three. A filter that deletes the cut's
  // own residue collapses paragraphs the author wrote apart.
  const p = write("adjacency/cut-residue-kept.md", "Plain content.\nI hope this helps.\n\nPlain content.\n");
  run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), "Plain content.\n\nPlain content.\n");
});

test("--fix drops the blank above a cut when nothing but blanks follow it", () => {
  // The mirror of the one above, so the previous test cannot be satisfied by a
  // blanket "never remove a blank": with only blanks below, the cut has orphaned
  // the gap and it goes.
  const p = write("adjacency/cut-residue-dropped.md", "Heading.\n\nI hope this helps.\n\n");
  run(["--fix", p]);
  assert.equal(fs.readFileSync(p, "utf8"), "Heading.\n");
});

test("--fix keeps a blank between two paragraphs neither of which it touched", () => {
  // No cut at all near this blank: pure characterisation that the filter's idea of
  // "stranded" does not include ordinary paragraph spacing.
  const p = write("adjacency/untouched-spacing.md", "First paragraph.\n\nSecond paragraph.\n");
  const before = fs.readFileSync(p, "utf8");
  const r = run([p]);
  assert.match(r.out, /^clean — no slop in 1 file$/m, r.out);
  assert.equal(fs.readFileSync(p, "utf8"), before, "a file with nothing to fix lost a blank line");
});
