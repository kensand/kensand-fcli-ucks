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
f slop --code            also scan source files (comments)
f slop --json            machine-readable hits
f slop --rules           list rule names (fix|flag)
```

Exit codes: 0 clean · 1 slop found (or flag-only left after `--fix`) · 2
usage error — usable as a pre-commit/CI gate.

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
  args bypass the filter. Binaries and files >2 MB are skipped.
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
