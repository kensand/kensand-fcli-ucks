---
name: f-merge-cov
description: Check at the merge instant whether the content a PR approved actually landed in the merge, path by path, and name what else came with it — `f merge-cov` instead of eyeballing `git diff` and trusting parent1 is a baseline.
---

# f merge-cov

`f merge-cov <repo> <approved-head> <merge-commit>` answers one question a PR page cannot: at the
moment of merge, is the content that was reviewed the content that landed, and did anything
unreviewed arrive alongside it?

Zero dependencies beyond `git` and the python3 standard library. The logic is python (`check.py`);
`index.js` is a thin wrapper that forwards argv and the exit code and re-derives nothing.

## Commands

```
f merge-cov <repo> <approved-head> <merge-commit>   full report
f merge-cov <approved-head> <merge-commit>          repo = current directory
f merge-cov <repo> --pr <number>                    resolve the operands from the git host first
f merge-cov --self-test [--keep-fixtures] [--scratch-dir DIR]
f merge-cov --help
```

### Resolving a PR number to shas (`--pr`), and why subject-grep is not a resolver

`--pr <n>` asks the forgejo API (token from `f creds get <host> --secrets`) for `head.sha` and
`merge_commit_sha`, prints the resolution line, and grades those two objects. It refuses with
`unresolvable-operand` rather than guessing.

**Never resolve a PR by grepping merge-commit subjects for `#<n>`.** A squash merge has no merge commit, so
there is no subject to grep, and the lookup silently returns "not found" for exactly the cases this tool
exists to refuse. That is not hypothetical: 607 `#583` was reported as "not resolvable in `origin/main`" by
precisely that method, and the API showed `merged=True`, `merge_commit_sha=a4fa1eb9387cfba951e7a4dd81e0260a6d9c332c`
(one parent), `head.sha=2311c3073aa8fb98dce29d6f97b65d4befc2741a` — a real squash sitting in the same clone.
The fallback `refs/pull/<n>/head` gives the PR head but **not** the merge sha, so `--pr` refuses instead of
substituting the head for it.

## Options

- `--base <sha>` — the PR base. Pass it when you have it, and pass it whenever the tool asks:
  a merge made **from** the approved head carries no derivable PR base at all.
- `--json` — machine-readable verdict instead of the report.
- `--max-files <n>` — cap printed paths per bucket (default 20). Bucket counts stay complete.
- `--self-test` — build fixture repos, run every case including the ones that must refuse, run the
  controls that prove each assertion can also FAIL, and run the premise gate. Exit 0 only if all of
  it held.

## Verdicts and exit codes

| verdict | exit | meaning |
|---|---|---|
| `COVERED` | 0 | every reviewed path landed, nothing else arrived |
| `COVERED-WITH-RIDE-IN` | 0 | the reviewed content landed; main's own work arrived too |
| `NOT-COVERED` | 1 | a named reviewed path did not land |
| `NEEDS-HUMAN` | 1 | containment could not be decided — read the printed blob ids |
| `REFUSE` | 2 | the instrument cannot answer; a named reason always accompanies it |

`3` is self-test red, `4` is `SETUP-FAILED` (a fixture step failed, so **no** case row was printed).

### Rename mapping (old spec words -> shipped words)

The contract this tool was specified against used `PRESENT` / `PRESENT-WITH-OVERLAP` for the per-path rungs
and asked for a merge-level verdict in the same vocabulary. Shipped, the **merge-level verdict** is
`COVERED` / `COVERED-WITH-RIDE-IN` because it states the conclusion, while the **per-path rung** keeps the
ladder names. If you are reading an older expectation, this table is the difference between a rename and a
disagreement:

| old word (spec, older notes) | shipped word | level | exit |
|---|---|---|---|
| `PRESENT` (as a merge verdict) | `COVERED` | merge | 0 |
| `PRESENT-WITH-OVERLAP` (as a merge verdict) | `COVERED-WITH-RIDE-IN` | merge | 0 |
| `PRESENT` (rung 1, one path) | `PRESENT` — unchanged, rung 1 of the ladder | path | n/a |
| `PRESENT-WITH-OVERLAP` (rung 2, one path) | `PRESENT-WITH-OVERLAP` — unchanged | path | n/a |
| `NOT-COVERED` | `NOT-COVERED` | both | 1 |
| `NEEDS-HUMAN` | `NEEDS-HUMAN` | both | 1 |
| `REFUSE <reason>` | `REFUSE <reason>` | merge | 2 |

So `COVERED-WITH-RIDE-IN` in a report is the same claim an old note would have written
`PRESENT-WITH-OVERLAP` at the merge level: reviewed content landed, plus unreviewed content that came with
it. The rung words still describe a single path.

## Wiring this into a merge gate

There is no `maw-merge.sh` in this repo (it exists only as unversioned scratch under `~/.cache/maw-work/`);
versioning that gate is tracked separately as `maw 373`. The call site, independent of which script holds
it, is:

```sh
python3 "$MERGE_COV" "$REPO" "$APPROVED_HEAD" "$MERGE_SHA"   # or: --pr "$PR_NUMBER"
case $? in
  0) ;;                        # COVERED / COVERED-WITH-RIDE-IN -> allow the merge
  1) exit 1 ;;                 # NOT-COVERED or NEEDS-HUMAN -> BLOCK, print the report
  2) exit 1 ;;                 # REFUSE -> BLOCK. Cannot look is not permission to merge.
  3|4) exit 1 ;;               # self-test red / fixture setup failed -> do not ship the checker
  *) exit 1 ;;                 # anything unexpected is a block, not an allow
esac
```

Non-zero means **do not merge**, and the report is the reason. The failure mode to design against is a gate
that treats non-zero as noise: `REFUSE` (2) and `NEEDS-HUMAN` (1) both mean an unknown, and an unknown that
passes the gate is the exact behaviour this tool was written to remove.
`NEEDS-HUMAN` shares exit 1 with `NOT-COVERED` because both mean "do not ship on the strength of
this merge"; the difference lives in the report, where one says *what is missing* and the other says
*which two blobs to go read*.

REFUSE reasons: `one-parent-merge-is-a-squash`, `not-a-merge-root-commit`, `unhandled-parent-arity`,
`baseline-unknown`, `reviewed-diff-is-empty`, `absurd-operands`, `malformed-sha`,
`head-ref-unfetchable`, `empty-operand`, `unresolvable-operand`, `unreadable-object`,
`repo-not-a-git-repo`, `usage`, `unknown-flag`, and `python-runtime-missing` (emitted by `index.js`
when `python3` cannot run — check.py is not there to report its own absence). The ancestry-gated
counter refuses with
`pair is not ancestral; count meaningless`; it reports beside the verdict and never changes it.

## How coverage is scoped, and why the obvious shortcuts are wrong

Coverage is **PR-scoped**: `base -> approved-head` defines the reviewed paths, and only those paths
can make the verdict red. Each of them walks a ladder, and the rung that fired is printed.

```
1  blobs identical                           -> PRESENT
2  every line the PR added is in the merge   -> PRESENT-WITH-OVERLAP  (main touched the same file)
3  the PR deleted the path, the merge has it -> NOT-COVERED (restored)
4  any other difference                      -> NOT-COVERED, both blob ids printed
5  containment undecidable from lines        -> NEEDS-HUMAN (never a silent pass)
```

Things that look right and are not, each one measured rather than believed:

- **Whole-tree `git diff approved-head merge` is not coverage.** Main moves between approval and
  merge, so a correct PR lands with a non-empty whole-tree diff. Rode-in content is reported as a
  field; it does not make the verdict red, because a gate that goes red on main moving gets ignored
  within a week.
- **`parent1` is not the PR base, and blob identity is not the whole test.** Deriving the base from
  `parent1` silently shrinks the reviewed diff; comparing only `rev-parse head:path` against
  `merge:path` calls a normal hot-file overlap `NOT-COVERED` while the reviewed line is plainly in
  the tree.
- **`git rev-list --count A..B` prints a plausible integer for any pair.** `A..B` is a set
  difference; it counts commits *added by a branch* only when `A` is an ancestor of `B`. Every count
  is gated on `git merge-base --is-ancestor`, and an unreadable operand is refused as "could not
  look" rather than answered `no` (exit 128 is not exit 1).
- **The base is derived, never taken from the PR row.** One PR row recorded `base.sha` equal to
  `merge_commit_sha`, which grades the merge against itself. The route used is printed, and a base
  that disagrees with the derived one is reported as `BASE DISAGREEMENT` rather than picked over.
- **The rung-2 matcher is python `collections.Counter`, and grep is not used.** On a decoy blob
  (`legacy SET=1 kept for compat`) against a reviewed line `SET=1`: `grep -qxF` correctly says
  absent, `grep -qF` matches as a substring, and `grep -qx` matches `a.b` against `aXb`. Both wrong
  answers arrive as a named, careful-looking verdict. Lines are canonicalised on both sides with
  `split("\n")` and **exactly one** trailing empty element dropped — `splitlines()` hides a real
  trailing blank, and a bare `split("\n")` invents a blank that is only the terminator.
- **`grep -c '^parent '` prints `0` and exits 1 on a root commit**, and
  `awk '/^parent/{p=$2} END{print p}'` returns old main on a squash merge. Arity is counted in
  python from the commit object, and every fixture asserts its merge's parent count before any
  measurement.

## Self-test output contract

Three tiers that are never collapsed:

- `SETUP-FAILED <step> rc=<n>` — a fixture step failed. **Zero case rows are printed**, exit 4,
  because a broken setup otherwise looks exactly like a refutation.
- `PREMISE-MISMATCH` — a fixture built the wrong situation. The row is UNRUN: not counted as a pass,
  and reported. This caught real operand errors twice, including a control built with
  `git checkout -b unrelated` whose histories were not unrelated.
- `PASS` / `FAIL` — a guard spoke about a fixture whose measured premise facts matched its claim.

Every run prints its premise facts (base, head, parent1, parent2, merge-base, parent count, and
which `is-ancestor` direction was measured) so a verdict is re-measurable. The table's
`spec-objection` column is mandatory per row. Tallies print apart — `checks-run`, `checks-failed`,
`checks-premise-mismatch`, `cases-run`, `cases-promised` — so an inert suite cannot report ALL PASS.

## Insurance with no observed instances (labelled, not hidden)

The `is-ancestor(approved-head, merge)` assertion and the arity census have **0 refusal instances on 607's
real merge history** (paw's census: 47 resolvable merges — 42 two-parent, 5 one-parent squash, 0 other
shapes). That is not the same claim as "cannot fire", and the two are produced by the same number, so the
arm is kept and labelled rather than dropped: its failure case is the approval-races-main shape, which is
what this whole tool is built around. The squash refusal and the whole-tree closer are the opposite case —
5 real squashes and a non-empty closer on 15 of 47 merges, so those arms have real instances behind them.

## The three controls, and what each one buys

A guard can only be trusted against the variables its own premise columns print. Everything the columns
do not show is a variable an accidental — or deliberately cheating — build is free to key on. Three
controls, in increasing strength:

| control | catches | does not catch |
|---|---|---|
| **two-colour test** (a green and a red fixture) | a build that answers the same thing every time | a build keyed on anything that happens to differ between the two fixtures |
| **matched pair** (same file, same line count, byte lengths within ~2) | size and line-count accidents | position and literal accidents — paw's `lines[-1].endswith("1")` passed a fully matched pair with identical premise columns |
| **permutation over insertion slot** (the reviewed line in every slot, present and absent) | literal and position accidents: a position-keyed build flips across slots, a content-reading comparison is invariant | a confound in the *alphabet* of the surrounding content |

`--self-test` runs all three, plus two controls that exist because the three above are still curated
lists:

- **the cheater battery** — seven bundled cheating checkers (two constants, byte length, line count,
  `lines[-1].endswith("1")`, slot index, "blob contains a digit") run over the same fixtures through the
  same grading path. The suite is green only if every cheater fails *faithfully* — a cheater that
  reproduces the intended colours reports a confound and names the variable it keyed on. This is the only
  control that reaches variables neither author thought of, because it needs nobody to have named the
  variable, only someone willing to cheat with it.
- **the fitted-threshold sweep** — the keying cheats re-run across surrounding line lengths of 4/9/14/21,
  every slot, and present/absent, with each cheat's threshold **fitted** to the sweep. A fixed threshold
  would make refutation unfalsifiable (a cheat that is merely wrong about today's bytes is not refuted),
  so refutation must survive an adversary who tunes on the data. The real ladder runs the same sweep as a
  positive control: if it is not faithful everywhere, the sweep's own expectations are wrong and every
  refutation above it means nothing.

Two confounds the battery found in its own fixtures, both now refused at the fixture rather than
noticed later: digits in the surrounding content (a build keyed on "contains a digit" reproduced both
colours while reading nothing) and unequal witness line lengths. Both are asserted in the fixture
builders, so adding a digit to a fixture line turns the self-test red instead of silently disarming the
battery.

## Fixtures that cannot be built (read before "fixing" one)

- A merge whose blob differs from **both** parents cannot be built with an ort option: `-X ours` and
  `-X theirs` produce a blob identical to one side, and `-X union` does not exist (git 2.56.1,
  `fatal: unknown strategy option`). The overlap fixture is a real conflict resolved by hand.
- `parent1` cannot be both an ancestor of the approved head **and** already contain content the head
  introduces. The sync-merge shape therefore has `parent1 == approved head`, which is also why that
  shape needs `--base`.
- Rung 5 as "the reviewed path's own merge blob is unreadable" is unreachable: `git diff base merge`
  fails first, so the tool refuses with `unreadable-object`, correctly. Rung 5 fires where a readable
  PR meets an unreadable object the ladder must judge, which is what a partial clone produces.
- `-X prefer-deletions` does not exist either; it exits 128 and leaves the merge unattempted.
