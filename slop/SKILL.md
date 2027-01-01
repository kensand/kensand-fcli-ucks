---
name: f-slop
description: Catch and repair LLM-generated slop in prose with `f slop` (scan files/dirs/git changes, --fix deterministic rewrites) instead of eyeballing "delve" and "I hope this helps".
---
# f slop

`f slop` finds model-generated prose tells — pompous filler ("in today's
fast-paced world"), chatbot residue ("I hope this helps!"), hype vocabulary
("seamless", "robust", "leverage"), **narration** (an agent reporting its own
verification or its own reasoning into a human document), decorative emoji,
em-dash piles, bold-lead bullets — and repairs the deterministic ones.

The word-level rules catch vocabulary. The narration rules catch the thing a
word list cannot: prose that is factually fine and still reads as generated
because the writer kept explaining that it had checked, retracted, or refused
to guess.

## Usage

```
f slop [paths...]        scan files/dirs; no paths = git-changed text files
f slop -                 scan stdin
f slop --fix [paths...]  apply deterministic fixes in place
f slop --all             whole repo (git ls-files), not just changed files
f slop --code            also scan source files (comments, and comment blocks)
f slop --json            machine-readable hits (each hit carries severity)
f slop --rules           list rule names (action and severity range)
f slop --warn-at t       warn threshold 0..1 (default 0.3)
f slop --fail-at t       error threshold 0..1 (default 0.7)
f slop --strict          warnings fail the run too (exit 1)
f slop --quiet-info      hide hits below warn-at
f slop --staged [--code] gate the staged text files whole, as staged
f slop --diff [base]     gate only the lines a change ADDS (--code adds sources)
f slop --base ref        the ref --diff judges against (same as --diff ref)
f slop --uck dir         the kensand-fcli-ucks checkout whose scanner a gate runs
```

Exit codes: 0 clean (or warnings only) · 1 an error hit (>= fail-at), or any
remaining after `--fix` · 2 usage error — usable as a pre-commit/CI gate.

## Gating a change: `--diff` and `--staged`

The gate lives in the uck, not in a per-repo copy: one `f slop` call replaces the
270-line `tools/slop-gate.mjs` + 63-line `.githooks/pre-commit` that six repos
carried verbatim.

- **`f slop --staged [--code]`**  -  the pre-commit gate. Scans the staged text
  files (`git diff --cached --name-only --diff-filter=ACMR`, filtered by the same
  extension lists: prose always, sources with `--code`) WHOLE, as staged, through
  the ordinary scan path  -  so its output is the scan's (`  <line>  <rule>
  <severity>  "<text>"` plus `N errors · M warnings · K info in F files`) and
  its exit is the scan's: 1 when any hit is error-level (>= fail-at), 0
  otherwise. No `SLOP_SKIP` handling: that is the hook's escape and the uck
  never reads it. `--fix` is refused (an index listing is not a file to rewrite
  in place).
- **`f slop --diff [base] [--code]`**  -  the CI gate. Judges only the lines a
  change ADDS, so a tree that already carries error-level hits on its default
  branch still passes a clean PR. Base resolution, first hit wins:
  `--diff <base>` / `--base <ref>` → `FORGEJO_EVENT_PATH` (pull_request.base.sha,
  push `before`, `base_sha`) → `GITHUB_EVENT_PATH` (same shape) → the merge-base
  of `origin/HEAD` | `origin/main` | `origin/master`. An all-zero sha (a
  new-branch push) is skipped, never used.
- **Scoping** (both modes, and the part the copies got wrong): a hit counts only
  when its line is one the diff added. `fmt:multiline-comment` and
  `fmt:sequential-inline-comments` are reported at the run's FIRST line with
  its length in the text, so ANY line of the block or run being added counts.
  `fmt:long-comment-line` is one hit at the long line itself, so it counts when
  that line is added. A `fileLevel` hit (`fmt:antithesis-tic`, the one-per-file
  tic) counts only for a **NEW** file  -  an existing file can already carry it on
  main.
- **Output / exit** (same contract as the copies): per-hit
  `<file>` / `  <line>  <rule>  [error 1.00]  "<text>"` plus
  `slop-gate: N errors · M warnings on added lines (F files, T text files in
  diff <merge-base>..<head>, fail-at 0.7)`. `--json` prints
  `{base, head, files, hits}` (or `[]` when nothing changed). Exit 1 on an
  error-level hit, 0 clean, 2 on a broken base or usage  -  2 never reads as a
  pass.
- **`--uck <checkout>`**  -  the kensand-fcli-ucks checkout whose scanner `--diff`
  runs (default: this uck). A CI runner has node and no `f`, so the six repos
  clone the uck and call the built-in from that clone:
  `node <clone>/slop/test/helpers/cli.mjs --diff --code` (or name the clone with
  `--uck <clone>`). The gate runs the scanner in a child process through
  `slop/test/helpers/cli.mjs` with stdout to a file, because the scanner ends on
  `process.exit()` and a piped stdout truncates at 64 KiB.

Typical hook (five lines, the whole `.githooks/pre-commit`):

```sh
[ -n "${SLOP_SKIP:-}" ] && [ "$SLOP_SKIP" != 0 ] && exit 0
cd "$(git rev-parse --show-toplevel)" || exit 0
f slop --staged --code || { echo "fix the slop above, or commit with SLOP_SKIP=1" >&2; exit 1; }
```

No `f` on PATH: the hook warns and passes (never make a commit impossible); set
`SLOP_CMD` to a checkout's `slop/test/helpers/cli.mjs` to run the uck without f.

## Severity, and the two thresholds

Every hit carries a measurement in **[0, 1]** — a rule is not a boolean any
more. A **fix** is a hard one: severity **1.0**, applied exactly as it always
was. A **flag** is measured, so the gate can tell a strong tell from a mild one.
The thresholds classify the hit:

| severity | class | effect |
|---|---|---|
| `>= failAt` (0.7) | **error** | fails the run (exit 1) |
| `>= warnAt` (0.3) | **warning** | printed, exit 0 by itself |
| `< warnAt` | **info** | printed by default; hidden by `--quiet-info` |

Resolution order for each threshold: `--warn-at` / `--fail-at` flag → env
`SLOP_WARN_AT` / `SLOP_FAIL_AT` → `slop: { warnAt, failAt }` in `f.config.json`
(project walk-up from cwd, then `~/.f/f.config.json`) → default (0.3 / 0.7). A
`warnAt` above `failAt` is refused as a usage error. `--strict` makes warnings
fail (exit 1); without it a warning-only file exits 0.

### Severity table (defaults)

| rule | action | severity | by default (warn .3 / fail .7) |
|---|---|---|---|
| every SUB/DEL/emoji fix | fix | 1.0 | error |
| `pomp:*` lexicon flags | flag | 0.5 | warning |
| `hype:*` | flag | 0.35 | warning |
| `narration:*` flags (`provenance`, `decision-theatre`, `meta-lesson`) | flag | 0.5 | warning |
| `narration:first-person-epistemic` (the adverb half: honestly/frankly) | flag | 0.25 | info |
| `leak:agent-note-syntax` | flag | 0.5 | warning |
| `fmt:bold-lead` (a label: short or colon-terminated) | flag | 0.2 | info |
| `fmt:bold-lead-sentence` | flag | 0.53..1 (by words) | warning at 9 words, error past 14 |
| `fmt:emphasis-inflation` | flag | 0.63..1 (by bold spans) | warning at 3, error at 4+ bold spans |
| `fmt:essay-in-a-bullet` | flag | 0.5..1 (by words) | warning at 91 words, error at ~200 |
| `fmt:antithesis-tic` | flag | 0.58..1 (by count past 6) | warning at 7, error at 9+ tics |
| `fmt:multiline-comment` (`--code` source only) | flag | 0.625..1 (by block lines; 1–2 lines no hit) | warning at 3 lines, error at 6+ lines |
| `fmt:sequential-inline-comments` (`--code` source only) | flag | 0.625..1 (by run lines; 1–2 lines no hit) | warning at 3 lines, error at 6+ lines |
| `fmt:long-comment-line` (`--code` source only) | flag | 0.5..1 (by comment-text chars; ≤120 no hit) | warning at 121 chars, error at ~253 |

The measured curves each rise from a floor at the trigger to 1.0 at the top of
its span (`essaySeverity`, `emphasisSeverity`, `antithesisSeverity`,
`leadSentenceSeverity`, `multilineCommentSeverity`, `inlineCommentSeverity`,
`longCommentSeverity` in `index.js`), so a hit just
over the line is a warning and a gross one tips into an error. The
multiline-comment ramp starts at 3 lines (0.625), so its `--rules` floor (0.17)
is the quiet band below the trigger, not a score any hit carries. The
long-comment-line ramp starts at 121 characters (0.50) and reaches 1.0 at three
times the limit (360); with the default thresholds the error line is about 253
characters.

Note the deliberate default shift from the old binary gate: a single mild flag
(hype 0.35, a pomp word 0.5) is now a **warning**, not an error, and exits 0 by
itself; a fix (1.0) and any gross measurement are **errors** (exit 1). This is
the graded behaviour the ticket asked for — pass `--strict` to restore "any
flag fails".

`--fix` applies only an **action=fix** hit whose severity is `>= failAt`. Every
deterministic rewrite is 1.0, so it always applies and behaves identically to
before. A flag has no `fix` field at all: it never prints a `→` arrow and is
never rewritten, in scan or in `--fix`. A fixable hit below `failAt` (none exist
today — all fixes are 1.0) would be reported, left in place, and counted as
`not fixed`.

### Output shape

- each hit line: `  <line>  <rule>  <severity>  "<text>"` (plus ` → <fix>` only
  for an action=fix hit the scan would apply); severity shown to 2dp, e.g.
  `fmt:essay-in-a-bullet  1.00  "…"` or `hype:seamless  0.35  "seamless"`.
- scan summary: `N errors · M warnings · K info in F files · X fixable (--fix)`.
- `--fix` summary: `T hits · A fixed · U not fixed · N errors · M warnings · K info`
  (plus `· Y in frontmatter (not rewritten)` when the region held hits).
- `--json`: each file object has `name`, `fixed`, `score` (= max hit severity),
  and `hits`; each hit carries `severity` and `level` (`error|warning|info`), and
  a flag hit has no `fix` key.
- `--rules`: `name<TAB>action<TAB>severity` — action `fix` with `1`, or `flag`
  with a band (`0.35`) or a ramp (`0.5..1`).

## What --fix does (deterministic)

- **Substitutions:** utilize→use, leverage→use, delve→dig, furthermore/
  moreover/additionally→also, "in order to"→"to", "a wide range of"→"many",
  "due to the fact that"→"because", belt-and-braces→redundant (hyphenated
  adjectival use only), etc. Case is preserved.
- **Em-dash downgrade:** every `—` becomes ` - ` — spaced pairs, unspaced
  joins ("Moscow—Berlin"), and dash-attribution lines. En-dash ranges
  (2020–2024), table separators, and setext underlines are untouched.
- **Sentence cuts:** chatbot residue ("I hope this helps", "Feel free to
  reach out", "Certainly!", "As an AI", "Whether you're…") and the narration
  that reads the same way — first-person epistemic ("I am retracting my own
  30-45 figure", "I had no source", "I'm not going to guess", "not
  re-litigating", "the listing text I read"), the line-leading labels
  (`RULE:` / `Lesson:` / `Retraction:`), `generalizes:`, and the canned
  provenance banners ("as of today (12 Dec)", "checked rather than assume",
  "with the measurement that forced it", "the verification trail"). The whole
  enclosing sentence is deleted; lines that collapse to a bare bullet, a
  punctuation stub, or a dangling "Note:" are dropped.
- **Emoji strip:** decorative ✨🚀🔥💡🌟🎉🤖👋🎯⚡ only; status glyphs (✅❌)
  are kept.

## What --fix may not touch

A leading `---` ... `---` region is never rewritten. Those lines are data a
build parses, not prose: one `--fix` run over a docs content directory stripped
the opening delimiter from every page it touched and `astro build` answered
`InvalidContentEntryDataError`. Hits inside the region are still **reported**,
with their line numbers, so a gate sees them; they are counted as `N in
frontmatter (not rewritten)`, the file is marked `(frontmatter: not rewritten)`
rather than `(fixed)` when nothing else changed, and the run exits 1 because the
slop is still there. A file whose only slop is a `title:` stays byte-identical
on purpose: the fix is a human editing the title, not a tool editing the header.

The same run also dropped blank lines and `---` section separators it had not
been asked to cut, whenever a line the rules *did* change left them orphaned.
A separator that still has a heading below it is not an orphan and stays, and
so is a blank the cut did not strand: adjacency is measured after the cut, so a
line that was only **rewritten** orphans nothing beside it. Two exceptions, both
narrow. A blank at the head of a file with nothing but blanks below it is the
residue of the cut above it and goes — that is the dangling stub the pass exists
to clean, and the one place a blank below a blank is removed. A blank at the end
of a file that has no blank above it is not stranded by a rewrite and stays,
which the pre-fix filter got wrong in the other direction: it read the line
above from the pre-cut array, so a hole counted as a blank and an unterminated
file lost its final separator.

A cut never stops at a period inside a quoted sentence, and a line whose
remaining characters are all punctuation is dropped rather than left behind —
that is what makes it safe to cut a chatbot sentence out of a bullet that also
carries a human quote.

## Flag-only (human decides)

- **Hype vocabulary:** seamless, robust, elevate, empower, foster, tapestry,
  "game-changer", "cutting-edge", "final/ultimate boss", "crucial role",
  "journey toward/embark", unhyphenated "belt and braces/suspenders" (noun
  use — rewrite by hand: "redundant"). Often legitimate; read before rewriting.
- **`narration:provenance`** — verification theatre: `measured 13 Dec`,
  `verified against`, `re-verified`, `taken on the worker's word`, "what the
  sources do say". Flagged rather than cut because a date stamp is information:
  `Checked 12-13 December unless a line says otherwise` is how a reference card
  says when a fact was true, and it must stay.
- **`narration:decision-theatre`** — quoted human speech: `kenny's call,
  verbatim: *"…"*`, `his words:`, `kenny, 12 Dec: *"…"*`, "their words", "in as
  many words". **Never auto-deleted**: those are somebody's actual words, and a
  rule that eats them is never safe to run unattended. Note the boundary the
  rule draws — "His call, 13 Dec, verbatim:" performs the deciding and flags;
  "Kenny's call on 13 December is that two hours is fine" states a decision and
  does not.
- **`narration:meta-lesson`** — the in-sentence forms ("the lesson here",
  "which is exactly why", "that is the whole point", "worth its own item").
  The label forms cut; these are flagged so you rewrite the sentence instead of
  losing it. "honestly" and "frankly" are flagged for the same reason: the adverb
  is noise, but the clause it sits in is not.
- **`leak:agent-note-syntax`** — agent note syntax in a human document:
  `Detail: memory/<x>.md`, trailing `#tag #tag` runs, `[[wikilink]]`,
  `· from: <agent>`, `Status:` / `Decision:` lines, stray `NO_REPLY`.
- **`fmt:bold-lead` / `fmt:bold-lead-sentence`** — a bullet opening with a bolded
  run. A colon-terminated or short run is a label (`- **Co-op:** 75 Mill St`)
  and is normal; an uncolonised run past eight words is a sentence wearing a
  label's clothes. The two rules split these and never both fire.
- **`fmt:emphasis-inflation`** — more than two `**bold**` spans in one block.
- **`fmt:essay-in-a-bullet`** — a bullet line past about 90 words. Measured per
  source line, not per wrapped paragraph, so the rule flags prose rather than
  how your editor wrapped it.
- **`fmt:antithesis-tic`** — the `, not X` / `not X — Y` contrast tic, reported
  once per file past a threshold instead of once per hit. Every instance reads
  fine alone; the pile is the tell. Table rows are excluded, because a distance
  table says "a day, not an outing" twenty times and that is data.
- **`fmt:multiline-comment`** — a comment block in a source file (`--code`
  only): a `//` run (js/ts/tsx/jsx/mjs/cjs/go/rs/c/h), a `#` run
  (py/sh/zsh/rb/yaml/yml), or a `/* ... */` block. One or two lines is a note and
  does not hit; three lines flags as a warning (0.625), four at 0.75, and six or
  more at 1.0 (error). Severity is measured in lines, not words, because a
  comment block is written one line at a time. Comment *content* is still
  scanned by the ordinary rules; this rule adds one hit at the block's first
  line. Prose files and stdin never hit it.
- **`fmt:sequential-inline-comments`** - prose moved onto the ends of code
  lines, one trailing comment per line, to dodge the block rule. A line with
  code AND a trailing comment (`code // ...`, `code # ...`) is an inline
  comment; 3+ consecutive ones flag (3 = 0.625, 4 = 0.75, 6+ = 1.0), one hit
  per run at its first line, never rewritten. A blank, plain code, or
  comment-only line breaks the run; 1-2 in a row is silent. `--code` only.
- **`fmt:long-comment-line`** - a single comment line past 120 characters of
  comment text, the length counterpart that closes the reflow loophole in
  `fmt:multiline-comment` (six lines of prose become one 290-character line and
  the block rule sees a one-line note). Measured on the comment TEXT alone:
  the marker, leading indent and a leading `*` gutter are stripped, and URLs,
  `` `code` `` spans and a markdown link's target are removed before counting,
  so a long line that is one URL or one code span is not a run-on. Covers a
  `//` / `#` / `/* ... */` / `<!-- -->` comment line and a trailing inline
  comment (`code // ...`), never a string literal. 120 is just past the p99 of
  a clean tree (rewynd main before its reflow pass: p95 112, p99 119; this uck:
  p95 90, p99 98). 121 characters is 0.50 (warning), 2× 0.75, 3× 1.0 (error);
  one hit at the line itself, never rewritten. `--code` only.

## Agent memory trees are never policed

`leak:agent-note-syntax` is **silent** for files under `~/.orca/bots/*/memory/`,
`~/.pi/agent/memory/` and `~/.claude/memory/`. There the syntax is the point —
tags, `[[links]]` and `Status:` lines are the storage format — and `--fix`
rewriting them would mean the tool damaging the thing it scans. Everything else
is scanned and rewritten as normal.

## Typical flows

- Reviewing AI-drafted docs before committing:
  `f slop docs/ --fix && f slop docs/` (second pass shows flag-only).
- Gating your own agent output: `f slop --all || true` before a PR; keep
  CI red on flag-only only if the project wants that rigor.
- Quick check of pasted text: `pbpaste | f slop -`.

## Notes

- Only `.md/.markdown/.txt/.rst/.org/.adoc` are auto-scanned; explicit file
  args bypass the filter. `--code` adds the source extensions
  (js/ts/tsx/jsx/mjs/cjs/py/go/rs/c/h/rb/sh/zsh/yaml/yml) and is what turns on
  `fmt:multiline-comment`, `fmt:sequential-inline-comments` and
  `fmt:long-comment-line`. Binaries and files >2 MB are skipped.
- `--fix` rewrites files with no backup — run it in a git tree (default
  target discovery already assumes one). It is idempotent: pass 2 changes
  nothing, which is what makes `f slop --fix` safe in a loop.
- Sentence-cut spans from the previous sentence end to the next one. A period
  inside a quote, after `e.g.`/`St.`/`No.`, or inside a number (`3.5`) is not a
  sentence end. That is intentional: half-cut sentences still read like slop,
  and a cut that ate a quote destroyed information.
- The narration family was derived from a real hand-cleaning pass rather than
  from a notion of AI tone, and `slop/test/corpus.test.mjs` keeps it honest: the
  rules must fire on the sentences that motivated them, and the post-cleaning
  files must still print `clean`. If you widen a narration regex until it reddens
  a clean document, that test is the one to argue with.
