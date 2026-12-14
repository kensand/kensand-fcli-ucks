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
  assert.match(r.out, /2 fixed · 0 flag-only left · 1 in frontmatter \(not rewritten\)/, r.out);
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
  assert.match(r2.out, /1 hits · 1 fixed · 0 flag-only left/, `plain file miscounted as frontmatter:\n${r2.out}`);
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
// The pre-fix file to witness against: F_SLOP_HEAD_CODE if set, else the commit
// whose slop/index.js still has the buggy filter. The commit is pinned because
// these tests assert what a tool used to do, and an assertion about a past state
// has to name that state — otherwise a rebase turns it into a red about the
// wrong thing, which is the failure these tests would cause on landing.
const PRE_FIX_COMMIT = "203396467daf1b013ee06edae786bcbfb68dbdf6";

function headCode() {
  const fromEnv = process.env.F_SLOP_HEAD_CODE;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const root = path.resolve(here, "..", "..");
  const show = (rev) => {
    const r = spawnSync("git", ["show", `${rev}:slop/index.js`], { encoding: "utf8", cwd: root });
    return r.status === 0 ? r.stdout : null;
  };
  // Must still be the buggy file. A ref that already carries the fix would make
  // these tests assert a bug that cannot happen.
  const buggy = (src) => !!src && !src.includes("frontmatterSpan") && src.includes("remainingFlagOnly");
  for (const rev of [PRE_FIX_COMMIT, "HEAD", "HEAD^1"]) {
    const src = show(rev);
    if (!buggy(src)) continue;
    const dest = path.join(tmp, "head-index.js");
    fs.writeFileSync(dest, src);
    return dest;
  }
  return null;
}

const HEAD_CODE = headCode();
let headCli = null;
if (HEAD_CODE) {
  headCli = path.join(os.tmpdir(), "f-slop-fm-head-cli.mjs");
  fs.writeFileSync(
    headCli,
    fs.readFileSync(cli, "utf8").replace(/"\.\.\/\.\.\/index\.js"/, JSON.stringify(HEAD_CODE)),
  );
}
// A pre-fix witness is scaffolding, not a capability this box may happen to lack.
// When the buggy version is unreachable these tests would assert a bug that can no
// longer exist, so the reason goes in the test name rather than a skip: the suite's
// tally is a claim about what it verifies, and scaffolding has no business
// weakening it.
const headNote = headCli ? "" : ` [skipped: ${PRE_FIX_COMMIT.slice(0, 8)}, the buggy file, is not reachable here, so there is nothing to witness against]`;
test("the pre-fix code strips the frontmatter region of this exact fixture" + headNote, { skip: headNote || false }, () => {
  const p = write("head/pages/index.md", PAGE);
  const r = spawnSync(process.execPath, [headCli, "--fix", p], { encoding: "utf8", timeout: 30000 });
  const after = fs.readFileSync(p, "utf8");
  assert.match(r.stdout, /\(fixed\)/, "the pre-fix code claimed success here");
  assert.equal(region(after), null, `the pre-fix code still produced parseable frontmatter:\n${after}`);
  assert.ok(after.startsWith("title: f"), `pre-fix output did not start where the delimiter was:\n${after}`);
});

test("the pre-fix code rewrites a file whose only slop is in frontmatter" + headNote, { skip: headNote || false }, () => {
  const onlyFm = "---\ntitle: Utilize the seamless journey\ndescription: I hope this helps\n---\n\n# Clean body\n\nNothing here is narration.\n";
  const p = write("head/frontmatter-only.md", onlyFm);
  const r = spawnSync(process.execPath, [headCli, "--fix", p], { encoding: "utf8", timeout: 30000 });
  assert.notEqual(fs.readFileSync(p, "utf8"), onlyFm, "pre-fix code left the file alone");
  assert.match(r.stdout, /\(fixed\)/, r.stdout);
});

test("the pre-fix code tallies its delimiter deletions as fixes and exits 0" + headNote, { skip: headNote || false }, () => {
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
  const r = spawnSync(process.execPath, [headCli, "--fix", root], { encoding: "utf8", timeout: 30000 });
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
