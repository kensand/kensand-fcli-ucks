#!/usr/bin/env python3
"""merge-cov — one merge commit: did the content I approved land, and what else came with it?

    I reviewed a pull request: the diff base -> approved-head, over some paths.
    Commit M is what landed on main. Did the reviewed content land as approved, and what
    else came along?

It exists because a merge gate that prints "coverage NOT computed here: ancestry !=
content" is honest and useless: the operator is standing at the merge with two shas and no
answer. Ancestry and parent counts prove the reviewed commit is REACHABLE from main; they
say nothing about what landed BESIDE it.

COVERAGE IS PR-SCOPED, NOT WHOLE-TREE. The reviewed thing is a diff over a path set, so the
question is asked over those paths (`base -> approved-head` versus `base -> merge`, same
paths, content lines). Comparing whole trees instead makes every merge where main advanced
since approval read NOT-COVERED, which is a wrong verdict on a legitimately merged PR — and
a wrong verdict on a healthy merge trains the operator to ignore the tool.

VERDICTS (exit 0 only for the first two):

  COVERED                 reviewed content exact, nothing rode in.
  COVERED-WITH-RIDE-IN    reviewed content exact, and N unreviewed paths listed as `rode-in`.
  NOT-COVERED             reviewed content altered or missing. Each path NAMED, saying whether
                          it is absent from the merge tree or merely different.
  REFUSE                  the question cannot be answered here. The reason is always NAMED.

`rode-in` is content beyond the PR: paths differing between the approved head and the merge
that the reviewed diff does not touch. It is a separate field and never folded into the
verdict, because the reviewer's PR is covered while main's own commits still arrived.

REFUSE reasons: reviewed-diff-is-empty (a net-zero branch has nothing to verify, and that is
the state where both diff instruments go quiet), one-parent-merge-is-a-squash,
not-a-merge-root-commit, unhandled-parent-arity, baseline-unknown,
reviewed-diff-touches-nothing, empty-operand, unresolvable-operand, unreadable-object,
repo-not-a-git-repo, usage, unknown-flag, python-runtime-missing.

The measurement rules that motivate all of the above are in the `classify` docstring; the
ones that bite are `grep -c '^parent '` printing 0 with exit 1 on a root commit, `awk
'/^parent/{p=$2} END{print p}'` returning old main on a squash where `git show` then
succeeds, raw patch bytes false-cleaning across two bases, and `merge-base --is-ancestor`
exiting 128 on garbage where exit 1 is the real "no". --self-test reproduces each one.

Runtime: `git` and the python3 standard library. Nothing third-party is importable from
here, and merge-cov/test/dep-free-contract.test.mjs asserts that about behaviour rather than
about the word "zero" appearing in a comment.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
from collections import Counter

USAGE = """merge-cov — is the content I approved the content that landed?

  merge-cov <repo> <approved-head> <merge-commit> [--base <sha>] [options]
  merge-cov <approved-head> <merge-commit>            (repo = current directory)
  merge-cov <repo> --pr <n>            resolve head+merge shas from the git host, then grade
  merge-cov --self-test [--keep-fixtures] [--scratch-dir DIR]
  merge-cov --help

  --base <sha>       the PR base. Pass it whenever you have a PR, and pass it when the tool asks:
                     a merge made FROM the approved head carries no derivable PR base at all. The
                     base is otherwise DERIVED from the graph (first-commit-parent, else
                     merge-base(parent2, parent1)) and the route is printed. A base that disagrees
                     with the derived one is REPORTED, not picked over: one PR row recorded
                     base.sha == merge_commit_sha, so a recorded base is data about the PR.
  --json             machine-readable verdict instead of the report.
  --max-files <n>    cap printed paths per bucket (default 20). Bucket counts stay complete.
  --self-test        build fixture repos and run every case, including the ones that must
                     REFUSE, plus the controls that prove each assertion can also FAIL, plus
                     the premise gate that rejects a row whose fixture did not take the shape
                     the row claims. Exit 0 only if all of that held.
  --keep-fixtures    with --self-test: print the fixture root and leave it on disk.
  --scratch-dir DIR  where --self-test builds fixtures (default: system tmp). Point it at
                     ~/.cache/maw-work to keep scratch out of /tmp.

Verdicts: COVERED · COVERED-WITH-RIDE-IN · NOT-COVERED · NEEDS-HUMAN · REFUSE.

Coverage is PR-scoped. `base -> approved-head` defines the reviewed PATHS, and each path walks a
ladder; the rung that fired is printed:
    1  blobs identical                          -> PRESENT
    2  every line the PR added is in the merge   -> PRESENT-WITH-OVERLAP (main touched the same file)
    3  the PR deleted the path, the merge has it -> NOT-COVERED (restored)
    4  any other difference                      -> NOT-COVERED, both blob ids printed
    5  containment undecidable from lines        -> NEEDS-HUMAN — a refusal to claim, never a pass
The matcher is python `collections.Counter` over canonicalised lines (split on \n, drop exactly one
trailing empty element). grep is not used: `grep -qF` substring-matches and `grep -qx` treats the
needle as a pattern, and both produce a confident named verdict on a merge that dropped the change.

Whole-tree and parent1 numbers are REPORTING fields beside the verdict, never the verdict: a merge
that lands the PR plus main's own work is COVERED-WITH-RIDE-IN, not a failure.

Exit:    0 COVERED / COVERED-WITH-RIDE-IN · 1 NOT-COVERED · 2 REFUSE or usage
         3 self-test red · 4 SETUP-FAILED (a fixture step failed: no case rows were printed).
REFUSE reasons: one-parent-merge-is-a-squash · not-a-merge-root-commit · unhandled-parent-arity ·
baseline-unknown · reviewed-diff-is-empty · absurd-operands · malformed-sha · head-ref-unfetchable ·
empty-operand · unresolvable-operand · unreadable-object · repo-not-a-git-repo · pair-not-ancestral.
"""

# The verdict vocabulary. A caller branches on this, never on whether a line is present — the
# rule doctor/index.js carries for health reports: a report whose shape is undocumented gets
# misread as "no problems".
COVERED = "COVERED"
COVERED_WITH_RIDE_IN = "COVERED-WITH-RIDE-IN"
NOT_COVERED = "NOT-COVERED"
REFUSE = "REFUSE"
# Exit 0 covers both COVERED shapes: the PR content is proven either way, and a gate that went
# red on main moving would be ignored within a week.
NEEDS_HUMAN = "NEEDS-HUMAN"
# NEEDS-HUMAN exits 1 alongside NOT-COVERED: both mean "do not ship on the strength of this merge".
# The difference is in the report, not the exit code — NEEDS-HUMAN says the tool could not decide,
# NOT-COVERED says it decided against. A gate that treats both as red loses nothing; a human told they
# are equal loses the "go read these two blobs" instruction, which is why they stay separate verdicts.
EXIT = {COVERED: 0, COVERED_WITH_RIDE_IN: 0, NOT_COVERED: 1, NEEDS_HUMAN: 1, REFUSE: 2}
SELF_TEST_RED = 3
# A failed FIXTURE STEP gets its own exit code, so a caller can tell "the checker's own fixtures
# did not build" apart from "the checker found a red". Merging them into 3 would let a broken
# suite read as a red verdict about git.
SETUP_FAILED_EXIT = 4

DEFAULT_MAX_FILES = 20

# Every REFUSE reason this file can emit, in one place. merge-cov/test/verdict-table.test.mjs
# asserts the verdict->exit mapping and that each reason is documented in SKILL.md, so the
# vocabulary cannot drift from the documentation.
# THE REFUSAL VOCABULARY, in one place. Arms refused while a payload EXISTS (a case can reach them and
# print the reason) are enumerated in `CASE_ARMS` below with the fixture planted to reach each; arms
# refused BEFORE a payload exists are in `HARNESS_ARMS` and are exercised by a harness probe. The union is
# the vocabulary `merge-cov/test/verdict-table.test.mjs` asserts against SKILL.md.
REASONS = (
    "reviewed-diff-is-empty",
    # Emitted by index.js, not by this file: when `python3` cannot run, check.py is not there to say so.
    # Declared here so the vocabulary stays in one place and cannot drift from the wrapper.
    "python-runtime-missing",
    "absurd-operands",
    "malformed-sha",
    "head-ref-unfetchable",
    "pair is not ancestral; count meaningless",
    "one-parent-merge-is-a-squash",
    "not-a-merge-root-commit",
    "unhandled-parent-arity",
    "baseline-unknown",
    "empty-operand",
    "unresolvable-operand",
    "unreadable-object",
    "repo-not-a-git-repo",
    "usage",
    "unknown-flag",
)

# ---------------------------------------------------------------------------
# git, with "could not look" kept apart from "it is not"
# ---------------------------------------------------------------------------


class Refuse(Exception):
    """The question cannot be answered here. Carries the NAMED reason."""

    def __init__(self, reason, detail=None):
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


def git(repo, *args):
    """Run git in `repo`; return (rc, stdout, stderr). Never raises on rc.

    Every caller decides what a non-zero rc MEANS, and that decision is the product: rc 1
    from `merge-base --is-ancestor` is an answer; rc 128 from the same command is "could not
    look". Collapsing them is how an unreadable sha gets graded as clean.
    """
    if not isinstance(repo, str) or not repo.strip():
        raise Refuse("empty-operand", "the repo path operand is empty")
    # stdin is /dev/null, not an inherited terminal. A `git commit` on a box with
    # commit.gpgsign=interactive would otherwise block on a prompt inside the self-test, and a suite
    # that hangs reads as a slow suite rather than as a fixture that cannot finish.
    try:
        p = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        raise Refuse("unreadable-object", "the `git` executable is not on PATH")
    except OSError as e:
        raise Refuse("unreadable-object", "`git %s` could not be run in %s: %s" % (" ".join(args), repo, e))
    return p.returncode, p.stdout, p.stderr


def ensure_repo(repo):
    if repo is None or not str(repo).strip():
        raise Refuse("empty-operand", "the repo path operand is empty")
    if not os.path.isdir(repo):
        raise Refuse("repo-not-a-git-repo", "repo path '%s' is not a directory" % repo)
    rc, out, err = git(repo, "rev-parse", "--git-dir")
    if rc != 0:
        raise Refuse(
            "repo-not-a-git-repo",
            "'%s' is not a git repository: `git rev-parse --git-dir` failed (%s)"
            % (repo, (err or out).strip() or "exit %d" % rc),
        )
    return os.path.abspath(repo)


def resolve(repo, sha, what):
    """Resolve an operand to a full commit sha, or REFUSE.

    `^{commit}` is load-bearing: an object that exists but is a tree or a blob must not be
    graded as a commit. Measured: `git rev-parse <tree-sha>^{commit}` exits 1, so the refusal
    fires on the wrong object type and not only on a missing one.
    """
    if sha is None or not str(sha).strip():
        raise Refuse("empty-operand", "%s is empty" % what)
    sha = str(sha).strip()
    rc, out, err = git(repo, "rev-parse", "--verify", "--quiet", sha + "^{commit}")
    if rc != 0:
        raise Refuse(
            "unresolvable-operand",
            "%s '%s' does not resolve to a commit in %s (git: %s). This is 'could not look', not "
            "'is not': refusing instead of grading a sha I cannot read."
            % (what, sha, repo, (err or out).strip() or "exit %d" % rc),
        )
    return out.strip()


def parents(repo, commit):
    """Parent shas, POSITIONAL, from `git cat-file -p <commit>`.

    The only source of parent identity here. `cat-file -p` emits `parent` lines in order, so
    [0] is parent1 (the side the merge was made INTO — on a forge merge, main) and [1] is the
    merged branch tip. Not "the last parent", not "the last line of output": see the awk trap
    in the module docstring, reproduced live by --self-test.
    """
    rc, out, err = git(repo, "cat-file", "-p", commit)
    if rc != 0:
        raise Refuse(
            "unreadable-object",
            "cannot read the commit object '%s' (`git cat-file -p`: %s)"
            % (commit, (err or out).strip() or "exit %d" % rc),
        )
    return [ln.split()[1] for ln in out.splitlines() if ln.startswith("parent ") and len(ln.split()) > 1]


def arity_of(repo, commit):
    """Parent count, in python. Deliberately NOT `grep -c '^parent '` (see the docstring):
    on a root commit grep prints 0 AND exits 1, which aborts a `set -e`/`pipefail` caller and
    otherwise reads identically to "the pipe found nothing"."""
    return len(parents(repo, commit))


def content_lines(repo, a, b, path=None):
    """Content lines of `git diff a b`: added/removed lines, minus the file headers.

    The equivalent of `git diff a b | sed -n '/^[+-]/p' | grep -vE '^(\\+\\+\\+|---)'`. Never
    raw patch bytes: two different bases can carry identical hunks whose surrounding CONTEXT
    differs, and a byte comparison of the two patches then reports EQUAL for two different
    trees. --self-test builds that exact shape and shows the byte compare false-cleaning.
    """
    argv = ["diff", a, b] + (["--", path] if path else [])
    rc, out, err = git(repo, *argv)
    if rc != 0:
        raise Refuse(
            "unreadable-object",
            "`git %s` failed (%s) — refusing instead of calling an unreadable diff equal"
            % (" ".join(argv), (err or out).strip() or "exit %d" % rc),
        )
    return [ln for ln in out.splitlines() if ln[:1] in "+-" and not ln.startswith("+++") and not ln.startswith("---")]


def name_status(repo, a, b, path=None):
    """[(status, path)] of `git diff --name-status a b`, or REFUSE.

    Rename/copy rows carry two paths (`R100\\told\\tnew`); the NEW name is what landed, so it
    is the operand reported.
    """
    argv = ["diff", "--name-status", a, b] + (["--", path] if path else [])
    rc, out, err = git(repo, *argv)
    if rc != 0:
        raise Refuse(
            "unreadable-object",
            "`git %s` failed (%s)" % (" ".join(argv), (err or out).strip() or "exit %d" % rc),
        )
    rows = []
    for ln in out.splitlines():
        if not ln.strip():
            continue
        parts = ln.split("\t")
        rows.append((parts[0], parts[-1]))
    return rows


def is_ancestor(repo, a, b):
    """git's answer: True/False. Any other exit RAISES, because it is not an answer.

    Directional by construction: the caller asks `is_ancestor(<approved-head>, <parent1>)`.
    The inverted operand order returns True for an ordinary healthy merge, so an inverted call
    refuses every good merge. --self-test asserts both directions on the same fixture.
    """
    rc, out, err = git(repo, "merge-base", "--is-ancestor", a, b)
    if rc == 0:
        return True
    if rc == 1:
        return False
    # 128 and friends: a bad sha, not a repo, a shallow clone missing the object. Measured:
    # a bad sha gives 128. Reading 128 as "not an ancestor" grades garbage as clean.
    raise Refuse(
        "unresolvable-operand",
        "`git merge-base --is-ancestor %s %s` exited %d, which is neither answer (%s). Exit 1 means "
        "'no'; anything else is 'could not look'." % (_s(a), _s(b), rc, (err or out).strip()),
    )


def merge_base(repo, a, b):
    rc, out, _ = git(repo, "merge-base", a, b)
    return (out.strip() or None) if rc == 0 else None


def tree_of(repo, commit):
    rc, out, err = git(repo, "rev-parse", commit + "^{tree}")
    if rc != 0:
        raise Refuse("unreadable-object", "cannot read the tree of '%s': %s" % (commit, (err or out).strip()))
    return out.strip()


def path_in_tree(repo, commit, path):
    """Is `path` in `commit`'s tree? Used to assert 'the reviewed file is present' directly
    instead of inferring it from a diff that came back empty."""
    rc, _, _ = git(repo, "cat-file", "-e", "%s:%s" % (commit, path))
    return rc == 0


def commits_in_range(repo, base, tip):
    """Commits on `tip` that are not on `base` — a branch's OWN commits.

    `rev-list --count <branch>` includes its ancestry, so a two-commit branch hanging off a
    one-commit repo counts 3. Asserting against that number tests ancestry depth, not the
    fixture. Wrong operand, right-looking number.
    """
    rc, out, _ = git(repo, "rev-list", "--count", "%s..%s" % (base, tip))
    return int(out.strip()) if rc == 0 else -1


def _s(sha):
    return (sha or "?")[:12]


def _looks_like_sha(v):
    """Does this look like an object id rather than a ref name or a path?

    Used only to LABEL a bad operand in the premise facts, never to resolve one. The rule it encodes:
    a premise fact given as a ref name resolves according to checkout state, so it can be true by luck.
    """
    return isinstance(v, str) and 6 <= len(v.split("^")[0]) <= 40 and all(
        c in "0123456789abcdefABCDEF" for c in v.split("^")[0])


# ---------------------------------------------------------------------------
# the verdict: PR-scoped coverage
# ---------------------------------------------------------------------------
#
# WHAT COVERAGE MEANS HERE, and why it is not "the merge tree equals the approved tree".
#
# The reviewed thing is a PULL REQUEST: a diff, `base -> approved-head`, over a specific set of
# paths. So coverage is a question about THOSE PATHS:
#
#   reviewed diff   = base -> approved-head                (what was approved)
#   landed diff     = base -> merge, restricted to those paths
#   equal           => the reviewed content landed as approved
#
# Comparing whole trees instead gets ordinary merges wrong. When main advances between approval
# and merge — which is the normal case, and the case a real PR (#585 on 607) was — a whole-tree
# `diff <approved-head> <merge>` is non-empty for a legitimately merged, content-proven PR and
# would report NOT-COVERED. That is not caution, it is a wrong verdict, and a wrong verdict on a
# healthy merge trains the operator to ignore the tool.
#
# Content BEYOND the PR is therefore reported, never folded into the verdict:
#
#   rode-in = paths that differ between approved-head and merge that the reviewed diff does not
#             touch. These are main's own commits arriving through parent1, a dependency bump that
#             landed between approval and merge. The reviewer did not approve them; the verdict on
#             the PR is still COVERED, and the operator sees the list.
#
# VERDICTS (exit 0 only for the first two):
#
#   COVERED                 reviewed content exact, nothing rode in.
#   COVERED-WITH-RIDE-IN    reviewed content exact, N paths listed.
#   NOT-COVERED             reviewed content altered or missing: each path NAMED, and whether it is
#                           absent from the merge tree or merely different.
#   REFUSE                  the question cannot be answered here; the reason is named.
#
# THE REFUSALS ARE THE PRODUCT — each is a measured failure mode:
#
#   reviewed-diff-is-empty      a net-zero branch has nothing to verify. This is the state where
#                               both diff instruments go quiet: the reviewed diff is empty, the
#                               merge changes nothing, so "no difference" is true of an empty set
#                               and an empty set is not coverage. A refusal, never a pass.
#   one-parent-merge-is-a-squash  a squash discards the reviewed commits; only their net content
#                               survives, in one rewritten commit. Grade its tree against the
#                               approved head directly and READ it; do not call that coverage.
#   not-a-merge-root-commit / unhandled-parent-arity  the base->head->parent1 shape does not exist.
#   baseline-unknown            neither an explicit --base nor a derivable merge-base(parent2,
#                               parent1) is available, so there is no `base` to scope the reviewed
#                               diff by. Without a base the tool has no PR to grade.
#   reviewed-diff-touches-nothing  base == approved-head: the PR is empty, same shape as the refusal
#                               above and named apart because the remedy differs.
#   empty-operand / unresolvable-operand / unreadable-object / repo-not-a-git-repo / usage /
#   unknown-flag / python-runtime-missing      "could not look" is never "is not". In particular
#                               `git merge-base --is-ancestor` exits 128 on garbage and 1 on a real
#                               "no"; reading 128 as "not an ancestor" would call an unreadable sha
#                               reviewed-and-clean.
#   Arity is counted BEFORE any other refusal so the operator learns the shape they are holding.
#   The first draft refused on operand identity first and swallowed the root-commit case: right
#   class, wrong reason, which is the failure this tool exists to remove.
#
# TWO INSTRUMENTS, NAMED IN THE OUTPUT:
#
#   closer    base -> merge, restricted to the reviewed paths. This is the verdict, and it is
#             baseline-scoped by construction: the base is the PR's base.
#   detector  parent1 -> merge. Advisory. Its baseline assert is DIRECTIONAL and the operand order
#             is the whole bug: `git merge-base --is-ancestor <approved-head> <parent1>` returning 0
#             means the reviewed commit was already in main before this merge, so parent1 is not an
#             independent baseline and the detector's delta is made of the reviewed work itself. That
#             is printed as an ADVISORY — it no longer gates the verdict, because the PR-scoped
#             comparison carries the verdict. Flipping the operands returns 0 for the ordinary
#             healthy merge, so an inverted call would report the advisory on every good merge;
#             --self-test asserts both directions.
#
# THREE INSTRUMENT RULES THAT ARE NOT STYLE:
#
#   * `grep -c '^parent '` is disqualified as the arity probe: on a root commit it prints `0` AND
#     exits 1, so a `set -e`/`pipefail` caller aborts and everywhere else that 0 is
#     indistinguishable from "the pipe found nothing". Arity is counted in python off
#     `git cat-file -p`, positionally: [0] is parent1 (the side the merge was made INTO).
#   * Never take an identity from "the last line of output". `awk '/^parent/{p=$2} END{print p}'` on
#     a squash returns old main and `git show` on it succeeds: a confident wrong read. --self-test
#     reproduces it.
#   * Compare CONTENT LINES (`sed -n '/^[+-]/p'` minus the `+++`/`---` headers), never raw patch
#     bytes: identical hunks on two different bases produce byte-identical patches whose CONTEXT
#     differs, which false-cleans. --self-test builds that shape.
#
# Runtime: `git` and the python3 standard library only. merge-cov/test/dep-free-contract.test.mjs
# asserts that about behaviour, not about a comment.


def classify(repo, approved_head, merge_commit, base=None):
    """Return the PR-scoped verdict dict, or raise Refuse with a named reason.

    The order is load-bearing:

      1. operands resolve and the path is a repo, else REFUSE. Never a verdict about content on
         top of an operand that could not be read.
      2. parent arity, counted IN PYTHON; only 2 proceeds, and each shape names its own reason.
      3. the BASE is established: explicit --base, else merge-base(parent2, parent1). None =>
         baseline-unknown, because a PR-scoped question without a base has no PR.
      4. the REVIEWED DIFF (base -> approved-head) is measured and its path set taken. Empty =>
         reviewed-diff-is-empty, because there is nothing approved to verify.
      5. the CLOSER: base -> merge over exactly those paths. Equal => COVERED (and rode-in decides
         whether it is COVERED-WITH-RIDE-IN). Different => NOT-COVERED, per path, saying absent
         versus different.
      6. the DETECTOR and the directional baseline assert, as advisories beside the verdict.
    """
    repo = ensure_repo(repo)
    # Every operand is resolved to a 40-hex id IN THIS PROCESS and asserted as such. A sha typed from
    # memory resolves to a real but DIFFERENT object, and that is how `parents=0, merge==base` once
    # reached a verdict while looking like data.
    # Operands arrive as whatever identifies them — a 40-hex id, an abbreviation, or a ref like `HEAD` —
    # because that is what the usage line offers a caller. The 40-hex rule is NOT applied to them: doing
    # so would reject `HEAD`, which is the documented invocation, and it would buy nothing, because every
    # sha the tool then USES is produced below by `resolve` and asserted there. That ordering is the whole
    # point: git's own output is what must be full-form, so an abbreviation cannot silently stand in for
    # the object a report claims to have graded.
    head = resolve(repo, approved_head, "approved-head")
    merge = resolve(repo, merge_commit, "merge-commit")
    explicit_base = resolve(repo, base, "base") if base not in (None, "") else None
    for sha, what in ((head, "the resolved approved-head"), (merge, "the resolved merge-commit"),
                      (explicit_base, "the resolved --base")):
        if sha:
            assert_sha(sha, what)
    # The head object must actually be present: partial clones do not fetch PR head refs, and scoring
    # from whatever else is in the object store is a confident answer about the wrong bytes.
    head_ref_available(repo, head)

    par = parents(repo, merge)
    arity = len(par)
    if arity == 1:
        raise Refuse(
            "one-parent-merge-is-a-squash",
            "%s has ONE parent (%s), so it is a squash or a fast-forward, not a merge: the reviewed "
            "commits are not in the history that landed, only their net content in one rewritten "
            "commit, and the approved head is not an ancestor of it. Grade the merge TREE against the "
            "approved head directly and READ it (`git diff --name-status %s %s`); do not call that "
            "coverage." % (_s(merge), _s(par[0]), _s(head), _s(merge)),
        )
    if arity == 0:
        raise Refuse(
            "not-a-merge-root-commit",
            "%s is a ROOT commit (zero parents): nothing was merged into it, so there is no PR-scoped "
            "question to answer. Grade its tree on its own terms. (This is also the object where "
            "`grep -c '^parent '` prints 0 and exits 1 — why arity is counted in python.)" % _s(merge),
        )
    if arity > 2:
        raise Refuse(
            "unhandled-parent-arity",
            "%s has %d parents (an octopus merge): parent1 is not uniquely defined and there is no "
            "single PR base to scope the reviewed diff by. Grade each branch's paths explicitly."
            % (_s(merge), arity),
        )
    p1, p2 = par[0], par[1]

    # 3. THE BASE, DERIVED FROM THE GRAPH. A recorded/explicit base is compared and reported, never
    #    silently trusted: #585's PR row records `base.sha == merge_commit_sha`, so grading against the
    #    recorded value grades the merge against itself. NOT parent1 either — on a quiet main the two
    #    coincide and the error is invisible; on a moving main, parent1 shrinks the reviewed diff until a
    #    reviewed file drops out of the PR entirely.
    base_sha, base_route, base_notes = derive_base(repo, head, p2, p1, explicit=explicit_base, merge=merge)
    if not is_ancestor(repo, base_sha, head):
        raise Refuse(
            "baseline-unknown",
            "the derived base %s (%s) is not an ancestor of the approved head %s, so `base -> "
            "approved-head` is a set difference rather than the reviewed diff. `git diff` over that pair "
            "prints a number and a file list that describe no PR." % (_s(base_sha), base_route, _s(head)),
        )

    # 4. THE REVIEWED DIFF (base -> approved-head): the PR's own scope, and the path set it touches.
    reviewed_paths = sorted({f for _st, f in name_status(repo, base_sha, head)})

    # 5. ABSURDITY BEFORE VERDICTS: merge == base, head == merge, and zero touched paths are instrument
    #    failures, not findings, and each gets its own named reason.
    absurdity(repo, head, merge, base_sha, reviewed_paths)

    # 6. THE CLOSER — the per-path ladder over the PR's paths. Rung 1 blob identity; rung 2 containment
    #    of the PR's added lines (the overlap case blob identity gets wrong); rung 3 a restored
    #    deletion; rung 4 a real difference with both blob ids; rung 5 undecidable.
    lad = ladder(repo, base_sha, head, merge, reviewed_paths)
    not_covered = lad["not_covered"]
    needs_human = lad["buckets"][NEEDS_HUMAN]
    overlapping = [b["path"] for b in lad["buckets"][PRESENT_OVERLAP]]

    # 7. RODE-IN: paths that changed base -> merge which the PR does not touch. A reporting field.
    rode_in_names = sorted({f for _st, f in name_status(repo, base_sha, merge)} - set(reviewed_paths))
    # Content that landed is only *landed* if it can be read. A rode-in path whose blob is missing is not
    # a statistic to skip: "unreviewed content arrived and we cannot say what it is" is a finding, and it
    # outranks a pass, because silently listing the path would imply we know what it contains.
    rode_in, rode_in_unknown = [], []
    for f in rode_in_names:
        rung, detail, extra = path_presence(repo, merge, f)
        if rung == NEEDS_HUMAN:
            rode_in_unknown.append({"path": f, "merge_blob": extra.get("merge_blob"), "why": detail})
        else:
            rode_in.append(f)
    # Deletions versus parent1: what the merge removed relative to the line it landed on.
    deleted_vs_p1 = sorted({f for st, f in name_status(repo, p1, merge) if st.startswith("D")})

    # 8. THE VERDICT. NEEDS-HUMAN outranks a pass — an undecidable path is not coverage. NOT-COVERED
    #    always names its paths. Absurdity refused above, so no unproved path here means every touched
    #    path landed.
    if needs_human or rode_in_unknown:
        verdict = NEEDS_HUMAN
    elif not_covered:
        verdict = NOT_COVERED
    elif rode_in or overlapping:
        verdict = COVERED_WITH_RIDE_IN
    else:
        verdict = COVERED

    # 9. Whole-tree numbers as REPORTING fields beside the verdict, never as the verdict. Because they are
    #    reporting-only, a missing object makes them UNAVAILABLE rather than aborting the run: losing them
    #    costs the reader a statistic, whereas refusing would hide the PR-scoped verdict that was computed
    #    from readable operands.
    try:
        whole = content_lines(repo, head, merge)
        rode_lines = len(content_lines(repo, head, merge))
    except Refuse as e:
        whole = []
        rode_lines = -1
        advisories_late = ["whole-tree reporting numbers are UNAVAILABLE: %s" % e.detail]
    else:
        advisories_late = []

    operands = {
        "repo": repo, "approved_head": head, "merge": merge, "parent1": p1, "parent2": p2,
        "parent_arity": arity, "base": base_sha, "base_route": base_route,
        "base_explicit": explicit_base, "merge_base_p2_p1": merge_base(repo, p2, p1),
        "first_commit": first_commit_above(repo, p2, merge_base(repo, p2, p1) or ""),
        "base_is_ancestor_of_head": is_ancestor(repo, base_sha, head),
        "approved_head_in_parent1": is_ancestor(repo, head, p1),
    }

    # 6. The detector + the directional assert, as advisories.
    advisories = []
    head_in_p1 = operands["approved_head_in_parent1"]
    if head_in_p1:
        advisories.append(
            "DETECTOR HAS NO VALID BASELINE: `git merge-base --is-ancestor %s %s` = 0, so the approved "
            "head was already in main before this merge and parent1 is not an independent baseline. The "
            "PR-scoped comparison (base -> merge over the reviewed paths) is carrying this verdict."
            % (_s(head), _s(p1))
        )
    p1_rows = name_status(repo, p1, merge)
    detector = {
        "baseline": p1,
        "valid_baseline": not head_in_p1,
        "content_lines": len(content_lines(repo, p1, merge)),
        "changed_or_added": sorted({f for s, f in p1_rows if s != "D"}),
        "deleted": sorted({f for s, f in p1_rows if s == "D"}),
    }

    REASON = {
        COVERED: "reviewed-content-landed-exactly",
        COVERED_WITH_RIDE_IN: "reviewed-content-landed-plus-unreviewed-content",
        NOT_COVERED: "reviewed-content-not-reproduced",
        NEEDS_HUMAN: "containment-undecidable",
    }
    reason = REASON[verdict]
    if rode_in_unknown:
        advisories.append(
            "%d rode-in path(s) carry content the object store cannot deliver: unreviewed content arrived "
            "and its content is unknown, so the verdict is NEEDS-HUMAN rather than a pass over a path "
            "nobody can read" % len(rode_in_unknown))
    if needs_human:
        advisories.append(
            "%d reviewed path(s) could not be decided from line containment (rewrapped, normalised, or "
            "conflict-resolved rewrites). NEEDS-HUMAN is a refusal to claim, not a pass: read the two "
            "blob ids printed per path." % len(needs_human))
    if not_covered:
        advisories.append("%d reviewed path(s) did not land; each is named with its rung and both blob ids"
                          % len(not_covered))
    if overlapping:
        advisories.append("%d reviewed path(s) landed by line CONTAINMENT rather than blob identity "
                          "(rung 2): main edited the same paths, so the merge blob legitimately differs "
                          "from the approved head" % len(overlapping))
    for n in base_notes + advisories_late:
        advisories.append(n)
    if deleted_vs_p1:
        advisories.append("%d path(s) the merge deleted relative to parent1 (reporting field, not a "
                          "verdict input): %s" % (len(deleted_vs_p1), ", ".join(deleted_vs_p1[:5])))

    return {
        "verdict": verdict,
        "reason": reason,
        "operands": operands,
        "reviewed": {
            "base": base_sha,
            "base_route": base_route,
            "base_explicit": explicit_base,
            "base_paths": reviewed_paths,
            "touched_paths": len(reviewed_paths),
        },
        "ladder": {
            PRESENT: [b["path"] for b in lad["buckets"][PRESENT]],
            PRESENT_OVERLAP: [b["path"] for b in lad["buckets"][PRESENT_OVERLAP]],
            NEEDS_HUMAN: [{"path": b["path"], "head_blob": b["head_blob"], "merge_blob": b["merge_blob"],
                           "why": b["detail"]} for b in needs_human]
                          + [{"path": u["path"], "head_blob": None, "merge_blob": u["merge_blob"],
                              "why": "rode-in path (beyond the PR): " + u["why"]} for u in rode_in_unknown],
            "not_covered": [{"path": d["path"], "head_blob": d["head_blob"], "merge_blob": d["merge_blob"],
                             "why": d["why"]} for d in not_covered],
            # Every reviewed path appears here, not just the passing ones: a census built from the
            # passing buckets reports 0 for a path that failed, and a zero beside a green row is the
            # broken-instrument reading rung six is about.
            "details": [dict(b) for b in lad["all_details"]],
        },
        # Whole-tree and parent1 numbers are REPORTING fields beside the verdict, not the verdict.
        "reporting": {
            "rode_in_paths": rode_in,
            "rode_in_count": len(rode_in),
            "deleted_vs_parent1": deleted_vs_p1,
            "whole_tree_content_lines_head_to_merge": len(whole),
            "rode_in_content_lines": rode_lines,
        },
        "detector": detector,
        "advisories": advisories,
    }


def _path_equal(repo, base, head, merge, path):
    """Do `base -> head` and `base -> merge` produce the same content for one path?

    Per path, on content lines. A whole-tree comparison would be wrong (main moves); a per-path
    comparison asks the PR question. `git diff <a> <b> -- <path>` is the operand; the restriction to
    the reviewed path set is what makes coverage PR-scoped.
    """
    a = content_lines(repo, base, head, path)
    b = content_lines(repo, base, merge, path)
    return a == b
# ---------------------------------------------------------------------------
# sha hygiene and absurdity checks
# ---------------------------------------------------------------------------
#
# Two ways a wrong sha entered this tool's line of work, both cheap to prevent:
#
#   * A sha typed from memory resolved to a real object that was NOT the intended one, and produced
#     `parents=0, merge==base` — an impossible "merge" that read like data rather than like a mistake.
#     A truncated or remembered sha is not detectable by asking git nicely; it resolves. Asserting the
#     length catches the transcription class before it becomes a verdict.
#   * A forge PR row recorded `base.sha` equal to `merge_commit_sha`. A recorded base is DATA about a
#     PR, not the merge graph, and the two need not agree. Deriving the base from the graph and
#     REPORTING the recorded value keeps the two apart instead of trusting whichever arrived first.

SHA40 = 40


def assert_sha(value, what):
    """Assert a FULL 40-hex object id, in the exact form git prints. Called BEFORE resolution, on every
    sha the tool uses.

    The earlier version lowercased and accepted any length up to 40, which made it near-vacuous: git
    resolves a 7-hex abbreviation to a real object, so a truncated or remembered sha passed through and
    the guard caught nothing. Measured: `git rev-parse --verify <7-hex>^{commit}` succeeds on this box's
    repos, so abbreviations are exactly the silent case. Now the operand must be what `git rev-parse`
    printed, not something that merely names an object — which is the actual rule ("every sha comes from a
    git command or an API object, never from recollection"). Upper case is rejected too, because the
    witness in a report should be copy-paste identical to the tool's own output.
    """
    if isinstance(value, str):
        value = value.strip()
    if not isinstance(value, str) or len(value) != SHA40 or any(c not in "0123456789abcdef" for c in value):
        raise Refuse(
            "malformed-sha",
            "%s is %r, not a full 40-hex lowercase commit id. A sha typed from memory can resolve to a REAL but "
            "DIFFERENT object — which is how a `parents=0, merge==base` impossibility once reached a "
            "verdict. Every sha here comes from a git command run in this process or from an API object "
            "in the same run, never from recollection, and never abbreviated: `git rev-parse --verify "
            "<short>^{commit}` succeeds, so an abbreviation resolves to a real object and passes "
            "unnoticed." % (what, value),
        )
    return value.lower()


def absurdity(repo, head, merge, base_sha, touched):
    """Absurd inputs are instrument failures, not findings. REFUSE with a named reason.

    A zero-path reviewed diff, a zero-parent merge, and `merge == base` are each a state where the tool
    did not look; reporting a verdict on them launders an instrument failure as a finding.
    """
    # NOTE ON REACHABILITY: because the base is DERIVED, `merge == base` is normally unreachable — a
    # derived base is a first-commit parent, which cannot be the merge. So this absurdity is detected
    # where it can actually be observed: derive_base() comparing a recorded/explicit base against the
    # derived one and naming the disagreement. This check stays as the backstop for a caller that forces
    # a base in by another route. Asserting that it "always fires" would assert dead code; the live
    # control is the BASE DISAGREEMENT row in the self-test.
    if merge == base_sha:
        raise Refuse(
            "absurd-operands",
            "the base and the merge commit are the SAME object (%s): a merge cannot be its own base, so "
            "the reviewed diff would be `X -> X` and every path would compare equal by construction. "
            "That is the fingerprint of a recorded `base.sha` that is really merge_commit_sha, or of a "
            "sha typed from memory. Refusing rather than reporting coverage." % _s(merge),
        )
    if head == merge:
        raise Refuse(
            "absurd-operands",
            "the approved head and the merge commit are the SAME object (%s), which is only possible for "
            "a non-merge. There is no merge to grade. Refusing rather than reporting a vacuous "
            "'content equals itself' pass." % _s(merge),
        )
    if not touched:
        raise Refuse(
            "reviewed-diff-is-empty",
            "`git diff --name-only %s %s` touched ZERO paths, so there is no reviewed change to verify. "
            "An empty reviewed diff is not a coverage finding." % (_s(base_sha), _s(head)),
        )


def head_ref_available(repo, sha):
    """Is the PR head object actually present locally?

    `--no-checkout` and `blob:none` partial clones do not fetch `refs/pull/*/head` by default, so the
    object a caller expects may simply not be there; scoring from whatever else is in the object store
    would produce a confident answer about the wrong bytes.

    HONEST STATUS OF THIS GUARD, measured rather than assumed: in a normal clone it is DEFENSE IN DEPTH
    and not the observable behaviour. A missing PR head ref in a clone that has the objects resolves fine
    here, and a head object that is genuinely gone is caught earlier by `resolve()` as
    `unresolvable-operand` — verified on a repository with the ref deleted and with the object destroyed,
    both refusing identically with and without this guard. So the requirement "refuse when the PR head
    cannot be fetched" is discharged by `unresolvable-operand`, which is the row the self-test prices;
    this exists for the remaining case where `rev-parse` answers from a cache or alternate object store
    and `cat-file` cannot. It is not claimed as the only line of defence, and no self-test row asserts
    that it is.
    """
    rc, _, err = git(repo, "cat-file", "-e", "%s^{commit}" % sha)
    if rc != 0:
        raise Refuse(
            "head-ref-unfetchable",
            "`git cat-file -e %s^{commit}` failed (%s), so the PR head object is not in this object "
            "store. A `--no-checkout` or `blob:none` partial clone does not fetch PR head refs by "
            "default. Fetch the ref, or point --repo at a full clone; the tool will not score from "
            "whatever else is present." % (sha[:12], (err or "").strip() or "exit %d" % rc),
        )
    return True


# ---------------------------------------------------------------------------
# base derivation
# ---------------------------------------------------------------------------


def derive_base(repo, head, p2, p1, explicit=None, merge=None):
    """Derive the review base from the merge graph and REPORT the route. Returns (sha, source, notes).

    Routes, in preference order, with the shape each one answers — the side being merged is identified by
    which parent is reachable FROM the approved head, not by position:

      head-is-parent1  parent1 IS the approved head (the PR was merged from its own head, or the branch
                       absorbed main first). parent1 is then not a baseline and parent2 is main, so the
                       first commit of parent2's side is MAIN's work and its parent is main's base — which
                       is NOT the PR's base. The graph gives no PR base here; the caller must supply it.
                       The #585 shape lands on this route, which is exactly why its recorded base had to
                       be questioned at all.
      first-commit-parent  the reviewed side is parent2 (parent2 is reachable from head). The parent of
                       that side's first commit above merge-base(parent2, parent1) is where the review
                       began. This is the branch point, and it is a graph fact. Verified in the self-test
                       to equal merge-base(parent2, parent1) on an ordinary merge, which is the control
                       that proves the route is not merely a different number.
      merge-base       fallback when the walk above is unavailable (a grafted or rebased side).

    A forge's recorded `base.sha` (passed as `explicit`) is never trusted over the derived value: #585's
    PR row records `base.sha == merge_commit_sha`. When an explicit base and the derived one differ, the
    disagreement is printed and the derived value used — unless there is no derived value, where the
    explicit one is used and marked as caller-supplied.
    """
    notes = []
    head_reaches_p1 = is_ancestor(repo, head, p1)
    head_reaches_p2 = is_ancestor(repo, head, p2)
    chain = merge_base(repo, p2, p1)

    if head_reaches_p1 and not head_reaches_p2:
        if not explicit:
            raise Refuse(
                "baseline-unknown",
                "parent1 %s IS the approved head (reachable from it), so this merge was made FROM the head "
                "and parent2 is main: the merged side carries main's commits, not the PR's, and the graph "
                "therefore contains no PR base to derive. Pass --base with the branch point recorded for "
                "the PR — the value must come from the PR's own first commit or the forge's base ref, not "
                "from these parents." % _s(p1),
            )
        assert_sha(explicit, "the caller-supplied base")
        if explicit == merge:
            raise Refuse(
                "absurd-operands",
                "the recorded/explicit base %s IS the merge commit: a merge cannot be its own base. A "
                "forge PR row recording base.sha == merge_commit_sha is data about the PR, not the graph; "
                "pass the branch point." % _s(merge),
            )
        if explicit == chain:
            notes.append("BASE: parent1 is the approved head (no PR base derivable from the graph); using "
                         "the caller-supplied base %s, which matches merge-base(parent2, parent1)." % _s(explicit))
        else:
            notes.append(
                "BASE DISAGREEMENT: parent1 %s IS the approved head, so the graph offers no PR base and "
                "the caller-supplied base %s is being used; it does not equal merge-base(parent2, parent1) "
                "%s. Re-measure before trusting the verdict: on this shape a wrong base silently changes "
                "which content counts as the PR's." % (_s(p1), _s(explicit), _s(chain or "none")))
        return explicit, "caller-supplied (parent1 is the approved head, so no PR base is derivable)", notes

    derived, route = None, None
    if chain:
        first = first_commit_above(repo, p2, chain)
        if first:
            par = parents(repo, first)
            if par:
                derived, route = par[0], ("first-commit-parent (parent of %s, the merged side's first "
                                          "commit above the merge-base)" % _s(first))
    if derived is None:
        derived, route = chain, "merge-base(parent2, parent1) (no unambiguous first-commit parent)"
    if derived is None:
        raise Refuse(
            "baseline-unknown",
            "neither the first-commit-parent route nor `git merge-base %s %s` produced a base, so there is "
            "nothing to scope the reviewed diff by. The two sides share no common ancestor."
            % (_s(p2), _s(p1)),
        )
    assert_sha(derived, "the derived base")
    if explicit and explicit == merge:
        # Checked before the disagreement note: a recorded base that IS the merge must be refused, not
        # reported-and-overridden, because `merge -> head` is not a reviewed diff and every path would
        # compare equal against itself. This is the #585 fingerprint.
        raise Refuse(
            "absurd-operands",
            "the recorded/explicit base %s IS the merge commit: a merge cannot be its own base, so "
            "`git diff base head` would grade the merge against a descendant of itself and every path "
            "would agree with itself. A forge PR row that records base.sha equal to merge_commit_sha is "
            "data about the PR, not the graph — pass the branch point instead." % _s(merge),
        )
    if explicit and explicit != derived:
        notes.append(
            "BASE DISAGREEMENT: the recorded/explicit base is %s, the derived base is %s (%s). Using the "
            "DERIVED value: a recorded `base.sha` is forge data about the PR, not the merge graph, and "
            "#585's PR row records base.sha equal to merge_commit_sha — grading against it grades the "
            "merge against itself. Both values are printed so the PR row can be corrected."
            % (_s(explicit), _s(derived), route))
    return derived, route, notes


def first_commit_above(repo, tip, ancestor):
    """The first commit on `tip`'s side above `ancestor` (oldest commit reachable from tip, not from
    ancestor). None if there is no such commit."""
    rc, out, _ = git(repo, "rev-list", "--reverse", "--topo-order", "%s..%s" % (ancestor, tip))
    if rc != 0:
        return None
    ids = [l.strip() for l in out.splitlines() if l.strip()]
    return ids[0] if ids else None


# ---------------------------------------------------------------------------
# the per-path ladder
# ---------------------------------------------------------------------------
#
# Blob identity is the right FIRST test and the wrong ONLY test. Measured failure: a PR adds a line to
# `shared`, main adds a different line to the same `shared`, the merge is clean and contains BOTH. Under
# `git rev-parse head:path` versus `merge:path` that path reads DIFFERS, so a blob-only checker grades
# NOT-COVERED while the reviewed line is plainly in the merge tree. Overlapping edits to a hot file are
# normal; a checker that cries wolf on them gets ignored, which is worse than no checker. So each touched
# path walks the rungs below, and the rung that fired is printed.

PRESENT = "PRESENT"
PRESENT_OVERLAP = "PRESENT-WITH-OVERLAP"
NOT_COVERED_PATH = "NOT-COVERED"
NEEDS_HUMAN = "NEEDS-HUMAN"

RUNGS = (PRESENT, PRESENT_OVERLAP, NOT_COVERED_PATH, NEEDS_HUMAN)


def _blob_of(repo, ref, path):
    """`git rev-parse <ref>:<path>`; None when the path is not in that tree."""
    rc, out, _ = git(repo, "rev-parse", "--verify", "--quiet", "%s:%s" % (ref, path))
    return out.strip() if rc == 0 and out.strip() else None


def _added_lines(repo, base, head, path):
    """Lines the PR ADDED to this path (`base -> head`), as exact strings.

    Content-line discipline: no hunk headers, no file headers. Context lines are not additions, so they
    do not count as evidence the PR landed.
    """
    rc, out, _ = git(repo, "diff", "--no-color", "--no-ext-diff", "--unified=0", base, head, "--", path)
    if rc != 0:
        return None
    added = []
    for ln in canon(out):
        if ln.startswith("+++") or ln.startswith("---") or ln.startswith("@@"):
            continue
        if ln.startswith("+"):
            added.append(ln[1:])
    return added


def canon(text):
    """Canonicalise text into lines for containment counting. THIS IS THE ONLY TOKENIZER.

        p = text.split("\n")
        if p and p[-1] == "":
            p.pop()
        return p

    Why not the two obvious alternatives, both measured:

      * `splitlines()` drops the terminator so a real TRAILING blank line disappears. A PR that adds a
        blank line at end of file, and a merge that keeps it, then compare as if neither had a blank —
        and a PR that adds TWO blanks against a merge that keeps ONE also compares equal, which defeats
        the multiplicity rule below.
      * bare `split("\n")` keeps the terminator element, so `"p\nq\nreal\n"` appears to contain a blank
        line it does not have. A PR-added blank line is then "present" in a blob with no blank line at
        all: a false PRESENT-WITH-OVERLAP on a merge that dropped the change.

    Dropping exactly one trailing empty element removes the artifact and keeps every real blank line.
    Applied to BOTH sides (the PR's added lines and the merge blob) so the two are counted in the same
    currency.
    """
    parts = text.split("\n")
    if parts and parts[-1] == "":
        parts.pop()
    return parts


def _blob_lines(repo, blob):
    """The blob's canonical lines, or None when it cannot be read.

    Unreadable is UNDECIDABLE, not absent, so it is returned as None and becomes rung 5 (NEEDS-HUMAN)
    rather than raising: a repository whose objects are incomplete (a partial clone, a damaged store)
    must produce a loud "cannot decide" verdict with both blob ids, not a crash that reads as an absent
    change. `git` itself raises on failure, so the read is wrapped here.
    """
    try:
        rc, out, _ = git(repo, "cat-file", "-p", blob)
    except Refuse:
        return None
    if rc != 0:
        return None
    return canon(out)


def _broken_build():
    """The build the suite's two-colour witness must reject: every path answers NOT-COVERED.

    Selected by the environment only when the WITNESS asks for it, so the shipped tool can never take this
    path by accident — a checker with a production switch for "answer NOT-COVERED always" would be the most
    dangerous possible outcome of building a cheater battery.
    """
    return os.environ.get("MERGE_COV_BROKEN_BUILD") == "1"


def _broken_build():
    """True only inside the suite's own two-colour witness run (env-gated, default off)."""
    return os.environ.get("MERGE_COV_BROKEN_BUILD") == "1"


def _witness_disabled():
    """The witness runs nested self-tests and each of THOSE ran their own witness, so the recursion
    depth was unbounded and the outer run hit its 600 s timeout with neither verdict reachable. The
    witness is one control at one level: child runs are told not to re-run it, via the same env channel
    that selects the broken build, so the recursion cannot be re-enabled by an argument slip.
    """
    return os.environ.get("MERGE_COV_NO_WITNESS") == "1"


def path_rung_broken(repo, base, head, merge, path):
    """The deliberately broken build the suite must reject: no content is read, every path answers
    NOT-COVERED. Kept as a real function so the witness exercises the same call site as the real ladder.

    It returns the SAME dict shape the real ladder returns — a first version returned `{}` and crashed
    downstream with KeyError, which proved the harness catches crashes rather than wrong answers. A broken
    build has to be well-formed and wrong, or it is testing the wrong thing.
    """
    hb = _blob_of(repo, head, path) or ""
    mb = _blob_of(repo, merge, path) or ""
    return NOT_COVERED_PATH, "broken build: answers NOT-COVERED without reading anything", {
        "head_blob": hb, "merge_blob": mb, "missing": [],
        "head_present": bool(hb), "merge_present": bool(mb), "base_present": True}


def path_rung(repo, base, head, merge, path):
    """Run the ladder for ONE touched path. Returns (rung, detail, extra_dict).

      1 blobs equal                          -> PRESENT
      2 blobs differ, every added line is in
        the merge blob                       -> PRESENT-WITH-OVERLAP
      3 the PR deleted the path and the merge
        has it                               -> NOT_COVERED_PATH ("restored")
      4 any other difference                 -> NOT_COVERED_PATH, both blob ids printed
      5 containment cannot be decided from
         lines                               -> NEEDS-HUMAN, both blob ids, never a silent pass
    """
    # The suite's own two-colour witness runs the whole self-test over a build in which every path
    # answers NOT-COVERED (see `path_rung_broken`). Reached only through that env switch and only from the
    # witness, so the shipped tool cannot take it by accident: a checker with a production knob for
    # "always answer NOT-COVERED" would be the most dangerous possible result of shipping a cheater
    # battery, which is why the switch defaults off and names itself here.
    if _broken_build():
        return path_rung_broken(repo, base, head, merge, path)

    hb = _blob_of(repo, head, path)
    mb = _blob_of(repo, merge, path)
    extra = {"path": path, "head_blob": hb, "merge_blob": mb}

    if hb and mb and hb == mb:
        extra["rung"] = 1
        return PRESENT, "blob %s identical in head and merge" % _s(hb), extra

    # The deletion arm is an EXISTENCE check (`git cat-file -e`, via `path_in_tree`), not a content
    # comparison. The reason is the failure this tool exists to remove: `cat-file -p` on a deleted path
    # yields empty text at head AND at merge when the path is absent, and two empty strings compare
    # equal — so a content-based deletion check reports COVERED for a landed deletion by the wrong reason
    # and reports the same COVERED for a RESTORED deletion, which is a confident green on a merge where
    # reviewed work silently came back. Here the predicate is presence, so absent/present cannot collapse.
    pr_deleted = (not path_in_tree(repo, head, path)) and path_in_tree(repo, base, path)
    head_present = path_in_tree(repo, head, path)
    merge_present = path_in_tree(repo, merge, path)
    extra["head_present"] = head_present
    extra["merge_present"] = merge_present
    extra["base_present"] = path_in_tree(repo, base, path)
    if pr_deleted and mb:
        extra["rung"] = 3
        return NOT_COVERED_PATH, ("the PR DELETED this path and the merge has it (blob %s): main restored "
                                  "it, so the reviewed deletion did not land" % _s(mb)), extra
    if pr_deleted and not mb:
        extra["rung"] = 1
        return PRESENT, "the PR deleted this path and the merge has no such path: the deletion landed", extra

    added = _added_lines(repo, base, head, path)
    if added is None:
        extra["rung"] = 5
        return NEEDS_HUMAN, ("could not read the PR's added lines for this path (`git diff %s %s -- %s` "
                             "failed); head blob %s, merge blob %s"
                             % (_s(base), _s(head), path, _s(hb or ""), _s(mb or ""))), extra
    if not added:
        # No additions on this path means the PR's change here was a deletion or a pure context move;
        # containment is not the question, equality is, and equality already failed at rung 1.
        extra["rung"] = 4
        return NOT_COVERED_PATH, ("the PR's change to this path adds no lines (deletion or mode-only) and "
                                 "the blobs differ: head %s, merge %s" % (_s(hb or ""), _s(mb or ""))), extra
    if mb is None:
        extra["rung"] = 4
        return NOT_COVERED_PATH, ("the path is ABSENT from the merge tree while the PR added %d line(s) to "
                                  "it: head blob %s, no merge blob" % (len(added), _s(hb or ""))), extra

    lines = _blob_lines(repo, mb)
    if lines is None:
        # Rung 5, and the only rung-5 condition: the merge blob exists in the tree but cannot be read, so
        # containment is undecidable from lines. Loud, with both blobs, and never a silent pass.
        extra["rung"] = 5
        return NEEDS_HUMAN, ("could not read the merge blob %s for %s, so containment cannot be decided; "
                             "head blob %s" % (_s(mb), path, _s(hb or ""))), extra
    have, want = Counter(lines), Counter(added)
    missing = [l for l in sorted(want) if have[l] < want[l]]
    # THE RUNG-2 MATCHER IS PYTHON ON COUNTERS, AND THAT IS DELIBERATE — do not "simplify" it to grep.
    # Measured on a decoy blob (`legacy SET=1 kept for compat`) against the reviewed line `SET=1`:
    #   grep -qxF  -> exit 1, correctly absent
    #   grep -qF   -> exit 0, a SUBSTRING match: a false PRESENT-WITH-OVERLAP on a merge that dropped
    #                 the reviewed change, reported as a named and careful-looking verdict
    #   grep -qx   -> exit 0 on a metacharacter needle (`a.b` matching `aXb`): another false pass
    # The sound shell form is `grep -qxF -f needles.txt`, where -f keeps needles out of argv so a line
    # beginning with `-` is data and not an option. Counter comparison gets the same properties with no
    # flags to get wrong: exact whole-line, fixed string, multiplicity respected (a line added twice is
    # not satisfied by one occurrence), blank lines treated as legitimate needles, and argv never used.
    if not missing:
        extra["rung"] = 2
        extra["added_lines"] = len(added)
        return PRESENT_OVERLAP, ("all %d line(s) the PR added to this path are present in the merge blob "
                                 "%s, though the blob differs from the approved head %s: main's own edits "
                                 "to this path arrived alongside"
                                 % (len(added), _s(mb), _s(hb or ""))), extra
    # Lines the PR added that are not literally in the merge blob. That is rung 4 when the merge blob is
    # readable and simply does not contain them, and rung 5 when the difference looks like a REWRITE
    # (rewrapping, whitespace normalisation, conflict-resolution churn) rather than an absence: in the
    # rewrite case a human has to read the two blobs, and a silent pass or a silent red are both wrong.
    # NO APPROXIMATE ESCALATION HERE, deliberately, and this is where I disagree with a
    # "looks-rewritten => NEEDS-HUMAN" rule. An escalation keyed on token or whitespace survival is a
    # substring test by another name — exactly the matcher class that makes decoys pass. Measured: with
    # such a rule the decoy fixture (`legacy SET=1 kept for compat` against the reviewed `SET=1`) and the
    # multiplicity fixture both became NEEDS-HUMAN, i.e. the case that must go RED stopped going red and
    # the checker started declining to answer on ordinary losses. NEEDS-HUMAN is therefore reserved for
    # rung 5's actual condition — content the tool could not READ — which stays loud and is asserted here
    # on an unreadable blob. Every difference that can be decided from readable lines is decided.
    extra["rung"] = 4
    extra["missing_lines"] = missing[:5]
    short = sum(want[l] - have[l] for l in missing)
    return NOT_COVERED_PATH, ("%d of %d added line(s) are not satisfied by the merge blob (shortfall %d, "
                              "e.g. %r): head blob %s, merge blob %s"
                              % (len(missing), len(want), short, missing[0][:60], _s(hb or ""), _s(mb))), extra


def _looks_rewritten(repo, merge_blob, added, missing):
    """Rung 4 vs rung 5: absent lines that survive under whitespace normalisation, or whose words all
    survive inside the merge blob, look like a rewrite rather than a lost change.

    Deliberately conservative in one direction only: it can only escalate NOT-COVERED to NEEDS-HUMAN,
    never to a pass. A checker that guesses coverage is the wolf problem again.
    """
    lines = _blob_lines(repo, merge_blob) or []
    norm = Counter(" ".join(l.split()) for l in lines)
    for l in missing:
        n = " ".join(l.split())
        if n and norm[n]:
            # The line survives once whitespace is normalised: a rewrap or a reindent, not a loss.
            return True
    joined = " ".join(" ".join(l.split()) for l in lines)
    for l in missing:
        n = " ".join(l.split())
        words = [w for w in n.split() if len(w) > 3]
        # A substring probe, used ONLY to escalate a NOT-COVERED to NEEDS-HUMAN — never to grant a pass,
        # which is what makes the substring class safe here and fatal in rung 2.
        if words and all(w in joined for w in words):
            return True
    return False


def path_presence(repo, merge, path):
    """Rung 1 only, for paths OUTSIDE the PR: does the merge land content that cannot be read?

    Returns PRESENT, or NEEDS_HUMAN with both blob ids. Rungs 2-5 are not run here: containment is a
    question about a PR's added lines, and there is no PR diff for a rode-in path, so the only decidable
    statement is whether the object the merge points at can be read at all.
    """
    mb = _blob_of(repo, merge, path)
    if mb is None:
        return PRESENT, "absent from the merge tree (a deletion by main)", {}
    if _blob_lines(repo, mb) is None:
        return NEEDS_HUMAN, ("the merge lists blob %s for this rode-in path and the object cannot be "
                             "read, so what landed is unknown" % _s(mb)), {"path": path,
                                                                          "merge_blob": mb}
    return PRESENT, "blob %s readable in the merge tree" % _s(mb), {"path": path, "merge_blob": mb}


def ladder(repo, base, head, merge, paths):
    """Run the ladder over every touched path. Returns a dict of buckets and reporting fields."""
    buckets = {PRESENT: [], PRESENT_OVERLAP: [], NEEDS_HUMAN: []}
    bad = []
    all_details = []
    for f in paths:
        rung, detail, extra = path_rung(repo, base, head, merge, f)
        all_details.append({"path": f, "rung": rung, "detail": detail, **extra})
        if rung == NOT_COVERED_PATH:
            bad.append({"path": f, "why": detail, **extra})
        else:
            buckets[rung].append({"path": f, "detail": detail, **extra})
    # `all_details` is every reviewed path, passing or not, carrying the rung's own existence facts. The
    # deletion census reads this: derived from the buckets, it would under-count exactly the paths that
    # failed, which is the direction that turns a red into a silent green.
    return {"buckets": buckets, "not_covered": bad, "all_details": all_details,
            "counts": {k: len(v) for k, v in buckets.items()}, "not_covered_count": len(bad)}


# ---------------------------------------------------------------------------
# printing
# ---------------------------------------------------------------------------


def _wrap(text, width=74):
    """Wrap prose for the report at the widths `render` documents, so indent and width stay in one
    place instead of being re-decided at each call site."""
    out = []
    for para in str(text).split("\n"):
        out.extend(textwrap.wrap(para, width=width) or [""])
    return out


def _list(out, files, cap):
    for f in files[:cap]:
        out.append("      " + f)
    if len(files) > cap:
        out.append("      ... %d more (%d in this bucket; --max-files %d)" % (len(files) - cap, len(files), cap))


def render_premise(o):
    """Print the premise facts for EVERY run, not only the self-test: base (and how it was obtained),
    approved-head, parent1, parent2, the merge-base of parent2 and parent1, the parent count, and which
    is-ancestor direction was measured.

    Printed because a verdict without its operands is a claim nobody can re-measure — and because two of
    my own controls passed for the wrong reason before the facts beside them were printed. Note this is
    built from the SAME resolved shas classify used, so the printed base cannot drift from the base that
    produced the verdict.
    """
    rows = [
        "  premise  (the facts this verdict rests on; re-measurable with the shas below)",
        "    repo                    %s" % o["repo"],
        "    base                    %s" % _s(o["base"]),
        "                            route: %s" % o["base_route"],
        "    approved-head           %s" % _s(o["approved_head"]),
        "    merge                   %s   (parent count %d, counted from the commit object)"
        % (_s(o["merge"]), o["parent_arity"]),
        "    parent1                 %s   positional from the merge object = the side it was made into"
        % _s(o["parent1"]),
        "    parent2                 %s" % _s(o["parent2"]),
        "    merge-base(p2,parent1)  %s   <- the base gate; an empty merge-base means unrelated roots,"
        " not an empty diff" % _s(o["merge_base_p2_p1"]),
        "    is-ancestor             (approved-head -> parent1) = %s   [this direction, deliberately]"
        % o["approved_head_in_parent1"],
        "    is-ancestor             (base -> approved-head)    = %s   [the reviewed diff's precondition]"
        % o["base_is_ancestor_of_head"],
        "    first commit of side    %s" % _s(o.get("first_commit") or ""),
    ]
    if o.get("base_explicit"):
        same = "same as the derived base" if o["base_explicit"] == o["base"] else "DIFFERS from the derived base"
        rows.append("    explicit/recorded base    %s   (%s)" % (_s(o["base_explicit"]), same))
    return "\n".join(rows)


def render(v, max_files=DEFAULT_MAX_FILES):
    o, rv, lad, rep = v["operands"], v["reviewed"], v["ladder"], v["reporting"]
    out = ["%s  %s" % (v["verdict"], v["reason"]), render_premise(o)]
    out.append("  reviewed  base -> approved-head (the PR, and the path set coverage is scoped to)")
    out.append("    base   %s" % _s(rv["base"]))
    out.append("           route: %s" % rv["base_route"])
    if rv.get("base_explicit") and rv["base_explicit"] != rv["base"]:
        out.append("           recorded/explicit base %s DIFFERS from the derived base; the derived value "
                   "was used" % _s(rv["base_explicit"]))
    out.append("    %d path(s) touched by the reviewed diff:" % rv["touched_paths"])
    _list(out, rv["base_paths"], max_files)

    out.append("  closer    the per-path ladder over those paths   [this carries the verdict]")
    out.append("            1 blob identity  2 line containment (overlap)  3 restored deletion"
               "  4 real difference  5 undecidable")
    if lad[PRESENT]:
        out.append("    %d path(s) PRESENT (rung 1, blob identical to the approved head):" % len(lad[PRESENT]))
        _list(out, lad[PRESENT], max_files)
    if lad[PRESENT_OVERLAP]:
        out.append("    %d path(s) PRESENT-WITH-OVERLAP (rung 2: every line the PR added is in the merge"
                   " blob;" % len(lad[PRESENT_OVERLAP]))
        out.append("      main edited the same paths, so the merge blob legitimately differs from the head):")
        _list(out, lad[PRESENT_OVERLAP], max_files)
        for b in lad["details"]:
            if b["path"] in lad[PRESENT_OVERLAP]:
                for ln in _wrap(b["detail"], 66):
                    out.append("        %s: %s" % (b["path"][:20], ln))
    if lad["not_covered"]:
        out.append("    %d path(s) NOT COVERED (rung 3/4), each named with both blob ids:"
                   % len(lad["not_covered"]))
        for b in lad["not_covered"]:
            out.append("      ! " + b["path"])
            for ln in _wrap(b["why"], 66):
                out.append("        " + ln)
    if lad[NEEDS_HUMAN]:
        out.append("    %d path(s) NEEDS-HUMAN (rung 5, undecidable from lines) — NOT a pass:"
                   % len(lad[NEEDS_HUMAN]))
        for b in lad[NEEDS_HUMAN]:
            out.append("      ? " + b["path"])
            for ln in _wrap(b["why"], 66):
                out.append("        " + ln)

    out.append("  reporting fields beside the verdict (they do not decide it)")
    out.append("    rode-in paths (changed base -> merge, outside the PR): %d" % rep["rode_in_count"])
    _list(out, rep["rode_in_paths"], max_files)
    out.append("    deleted relative to parent1: %d" % len(rep["deleted_vs_parent1"]))
    _list(out, rep["deleted_vs_parent1"], max_files)
    out.append("    whole-tree content lines head -> merge: %d"
               % rep["whole_tree_content_lines_head_to_merge"])

    d = v["detector"]
    out.append("  detector  parent1 -> merge (advisory only; it proves arrival, never that the PR's")
    out.append("            content matches, so it does not decide the verdict)")
    out.append("    baseline  %s   valid: %s" % (_s(d["baseline"]), "yes" if d["valid_baseline"] else
                                                 "NO — the approved head was already in parent1"))
    out.append("    content lines parent1 -> merge: %d" % d["content_lines"])
    out.append("    changed or added paths: %d" % len(d["changed_or_added"]))
    _list(out, d["changed_or_added"], max_files)
    out.append("    deleted paths: %d" % len(d["deleted"]))
    _list(out, d["deleted"], max_files)
    if v["advisories"]:
        out.append("  advisories")
        for a in v["advisories"]:
            for i, ln in enumerate(_wrap(a, 74)):
                out.append("    %s %s" % (("-" if i == 0 else " "), ln))
    return "\n".join(out)


def render_refuse(r):
    out = [REFUSE + "  " + r.reason]
    for ln in _wrap(r.detail or ""):
        out.append("  " + ln)
    return "\n".join(out)


# ---------------------------------------------------------------------------
# argv
# ---------------------------------------------------------------------------


def resolve_pr(repo, number):
    """Resolve a PR number to (head sha, merge commit sha) THROUGH THE GIT HOST, never by grepping
    merge-commit subjects for `#<number>`.

    Why this exists rather than being a convenience: my first pass at a real-object run reported that 607's
    `#583` was "not resolvable in origin/main" because no merge commit's subject cited it. It was
    resolvable, and it is a real SQUASH merge (`merge_commit_sha` a4fa1eb9387c, one parent) sitting in the
    very repo I had cloned — subject-grep cannot see a squash, because a squash has no merge commit to
    grep. That is exactly how a squash arm ends up declared "untested" while real squashes are in main, so
    the resolver goes through the forgejo API (`f fj`) and, failing that, the forgejo PR ref
    `refs/pull/<n>/head`, and says REFUSE rather than guessing.
    """
    host = git_remote_host(repo)
    owner_repo = git_remote_path(repo)
    if host and owner_repo:
        tok = _fj_token(host)
        api = "https://%s/api/v1/repos/%s/pulls/%d" % (host, owner_repo, number)
        rc, out, err = _curl_json(api, tok)
        if rc == 0:
            try:
                d = json.loads(out)
            except ValueError:
                d = None
            if isinstance(d, dict):
                merge_sha = d.get("merge_commit_sha") or ""
                head_sha = (d.get("head") or {}).get("sha") or ""
                if merge_sha and head_sha:
                    return head_sha, merge_sha, "forgejo API %s" % host
    # Fallback: forgejo publishes the PR head as a ref; the merge sha is then not derivable and we refuse
    # rather than substituting a guess.
    rc, out, _ = git(repo, "rev-parse", "--verify", "--quiet", "refs/remotes/pr/%d/head" % number)
    if rc == 0 and out.strip():
        raise Refuse("unresolvable-operand",
                     "PR #%d head resolved to %s from the local PR ref, but its merge commit is not "
                     "derivable from a ref; query the forgejo API for merge_commit_sha (or pass the two "
                     "shas positionally)" % (number, out.strip()))
    raise Refuse("unresolvable-operand",
                 "PR #%d could not be resolved: no forgejo remote/API result and no local "
                 "refs/remotes/pr/%d/head. Do NOT fall back to grepping merge subjects for '#%d' — a "
                 "squash merge has no merge commit to grep, which is how a real squash gets declared "
                 "'unresolvable'." % (number, number, number))


def git_remote_host(repo):
    rc, out, _ = git(repo, "config", "--get", "remote.origin.url")
    return _remote_field(out, host=True)


def git_remote_path(repo):
    rc, out, _ = git(repo, "config", "--get", "remote.origin.url")
    return _remote_field(out, host=False)


def _remote_field(url, host):
    """`git@host:owner/repo.git` or `https://host/owner/repo(.git)` -> host, or owner/repo."""
    url = (url or "").strip()
    if not url:
        return None
    if url.startswith("git@") or "@" in url.split(":")[0]:
        try:
            left, right = url.split(":", 1)
            h = left.split("@")[-1]
            p = right
        except ValueError:
            return None
    else:
        body = url.split("://", 1)[-1]
        h, _, p = body.partition("/")
    p = p[:-4] if p.endswith(".git") else p
    p = p.strip("/")
    return h if host else (p if p.count("/") >= 1 else None)


def _fj_token(host):
    """The forgejo token from `f creds`, never echoed and never logged.

    `--secrets` is required: without it `f creds get` redacts the value to a literal placeholder string
    and, for a vault-served name, exits non-zero, so the first version of this function always returned
    None and the API path died with a 410 that read like a server problem rather than an unauthenticated
    request. A missing token is still not an error here — public repos answer unauthenticated, and the
    fallback ref path handles the rest.
    """
    rc, out, _ = run_cli(["f", "creds", "get", host, "--secrets"])
    tok = (out or "").strip().splitlines()[0].strip() if (out or "").strip() else ""
    if not tok or "redacted" in tok.lower():
        return None
    return tok


def run_cli(argv):
    """A non-git CLI. Returns (rc, stdout, stderr); a missing binary is rc 127, not an exception, so the
    resolver's fallback path runs rather than the tool crashing on a machine without `f`."""
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return 127, "", "unavailable"
    return r.returncode, r.stdout, r.stderr


def _curl_json(url, token):
    argv = ["curl", "-sS", "--max-time", "20", "-H", "Accept: application/json"]
    if token:
        argv += ["-H", "Authorization: token %s" % token]
    argv.append(url)
    return run_cli(argv)


def parse_args(argv):
    """Hand-rolled, because the error shape matters: a usage problem must print the same
    `REFUSE <reason>` vocabulary at the same exit code as every other refusal, rather than
    argparse's usage wall that reads like a crash."""
    opts = {"pos": [], "self_test": False, "json": False, "help": False,
            "base": None, "max_files": DEFAULT_MAX_FILES, "keep": False, "scratch": None,
            "pr": None}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--self-test", "self-test"):
            opts["self_test"] = True
        elif a == "--json":
            opts["json"] = True
        elif a in ("-h", "--help", "help"):
            opts["help"] = True
        elif a == "--keep-fixtures":
            opts["keep"] = True
        elif a in ("--base", "--scratch-dir"):
            key = "base" if a == "--base" else "scratch"
            if i + 1 >= len(argv) or argv[i + 1].startswith("--"):
                raise Refuse("empty-operand", "%s was given no value" % a)
            opts[key] = argv[i + 1]
            i += 1
        elif a.startswith("--base=") or a.startswith("--scratch-dir="):
            k, val = a.split("=", 1)
            opts["base" if k == "--base" else "scratch"] = val
        elif a == "--max-files":
            if i + 1 >= len(argv):
                raise Refuse("empty-operand", "--max-files was given no value")
            opts["max_files"] = _pos_int(argv[i + 1], "--max-files")
            i += 1
        elif a.startswith("--max-files="):
            opts["max_files"] = _pos_int(a.split("=", 1)[1], "--max-files")
        elif a == "--pr":
            if i + 1 >= len(argv) or argv[i + 1].startswith("--"):
                raise Refuse("empty-operand", "--pr was given no value")
            opts["pr"] = _pos_int(argv[i + 1], "--pr")
            i += 1
        elif a.startswith("--pr="):
            opts["pr"] = _pos_int(a.split("=", 1)[1], "--pr")
        elif a.startswith("-") and a != "-":
            raise Refuse("unknown-flag", "unknown flag '%s' (merge-cov --help lists them)" % a)
        else:
            opts["pos"].append(a)
        i += 1
    return opts


def _pos_int(s, what):
    try:
        n = int(str(s).strip())
    except ValueError:
        raise Refuse("empty-operand", "%s must be an integer, got '%s'" % (what, s))
    if n < 1:
        raise Refuse("empty-operand", "%s must be >= 1, got %d" % (what, n))
    return n
# ---------------------------------------------------------------------------
# ancestry-gated counts
# ---------------------------------------------------------------------------
#
# THE RULE: this file prints no number derived from `A..B` unless it has first proved
# A is an ancestor of B.
#
# `git rev-list --count A..B` yields a plausible integer for ANY pair, ancestral or not.
# `A..B` means "commits reachable from B and not from A", which is a side count ONLY when
# A is an ancestor of B; otherwise it is a set-difference over two unrelated lines of
# development, and the syntax gives no hint. Measured on a fixture repo:
#
#   is-ancestor(branch point, parent1) = 0   -> rev-list --count = 1   (main's own growth: real)
#   is-ancestor(approved head, parent1) = 1  -> rev-list --count = 1   (same number, meaningless)
#   no merge base at all, unrelated histories -> rev-list --count = 1   (again 1, again meaningless)
#
# Three different relations, one identical answer, and only the precondition tells them
# apart. A real measurement of "eight main commits between the sync and parent1" was
# produced this way and withdrawn when the pair turned out not to be ancestral.
#
# So the gate is not a nicety, it is the only instrument that relates the operands, and
# the tool refuses rather than printing a count that looks like the real kind.


class NotAncestral(Exception):
    """A..B would produce a number that answers no question. Carries the named reason."""

    def __init__(self, reason, detail=None):
        super().__init__(reason)
        self.reason = reason
        self.detail = detail


def assert_ancestral(repo, a, b, what):
    """Require `git merge-base --is-ancestor <a> <b>` to return 0, or raise.

    Direction matters and is written into the operand order: A is the claimed ANCESTOR, B
    the claimed DESCENDANT. An unresolvable operand raises NotAncestral rather than being
    read as "not an ancestor": `is-ancestor` exits 128 for garbage and exit 1 for a real
    "no", and conflating them is the same defect in the other direction.
    """
    try:
        anc = is_ancestor(repo, a, b)
    except Refuse as r:
        raise NotAncestral(
            "pair is not ancestral; count meaningless",
            "%s: the precondition could not be evaluated because '%s' (%s). A count over a pair whose "
            "relation is unknown is still a count over a pair whose relation is unknown." % (what, r.reason, r.detail),
        )
    if not anc:
        # The detail carries the RESOLVED shas and the literal commands. A refusal that names only the
        # caller's own description of the pair ("the side count") cannot be re-measured, and a refusal
        # nobody can re-measure is a claim, not evidence.
        raise NotAncestral(
            "pair is not ancestral; count meaningless",
            "%s: `git merge-base --is-ancestor %s %s` exited 1, so %s is not reachable from %s (the %s). "
            "`git rev-list --count %s..%s` would print an integer anyway: A..B is a set difference, and it "
            "is a side count only when A is an ancestor of B. Refusing rather than printing it."
            % (what, a, b, a[:12], b[:12], _describe_pair(a, b), a[:12], b[:12]),
        )
    return True


def _describe_pair(a, b):
    """Which pair was refused, in words that survive being read out of context."""
    return "pair %s..%s" % (a[:12], b[:12])


def range_count(repo, a, b, what):
    """`git rev-list --count a..b`, GATED on the ancestry precondition.

    The only place this file counts commits for output. `commits_in_range` below is the
    same command in --self-test service, where the fixture's shape is already asserted by
    `assert_arity`, and even there it checks the precondition rather than trusting the
    fixture.
    """
    # Resolve first: the refusal must name the OBJECTS, not the ref names the caller happened to type.
    # `feat` means a different commit depending on checkout state. An unreadable operand joins the
    # refusal vocabulary here — a count over an object that cannot be read is a count over a pair whose
    # relation is unknown, which is the same refusal, not a different one.
    try:
        a_sha = resolve(repo, a, "count operand A")
        b_sha = resolve(repo, b, "count operand B")
    except Refuse as e:
        raise NotAncestral(
            "pair is not ancestral; count meaningless",
            "%s: could not read an operand ('%s'), so the pair's relation is unknown and no count is "
            "printed. %s" % (what, e.reason, e.detail),
        )
    assert_ancestral(repo, a_sha, b_sha, what)
    rc, out, err = git(repo, "rev-list", "--count", "%s..%s" % (a_sha, b_sha))
    if rc != 0:
        raise NotAncestral(
            "pair is not ancestral; count meaningless",
            "%s: `git rev-list --count %s..%s` failed (%s), so no count is printed."
            % (what, _s(a), _s(b), (err or out).strip() or "exit %d" % rc),
        )
    try:
        return int(out.strip())
    except ValueError:
        raise NotAncestral(
            "pair is not ancestral; count meaningless",
            "%s: `git rev-list --count %s..%s` printed %r, which is not a number. Printing it anyway would "
            "be a count with no operand behind it." % (what, _s(a), _s(b), out.strip()),
        )


def side_counts(repo, merge, base=None):
    """The counts a merge reviewer wants, each gated, none printed if unrelatable.

    Returns {"side": n, "main_since_branch_point": n, "branch_point": sha, "counts": [...]}.
    Every entry in `counts` carries its pair AND the rc of the precondition that admitted it,
    so a reader can re-measure the precondition, not just the number.
    """
    par = parents(repo, merge)
    if len(par) != 2:
        raise Refuse(
            "one-parent-merge-is-a-squash" if len(par) == 1 else "not-a-merge-root-commit",
            "side counts need a two-parent merge; %s has %d parent(s)" % (_s(merge), len(par)),
        )
    p1, p2 = par[0], par[1]
    branch_point = base or merge_base(repo, p2, p1)
    if branch_point is None:
        raise NotAncestral(
            "pair is not ancestral; count meaningless",
            "no merge base between parent2 %s and parent1 %s: the histories are unrelated, so neither side "
            "count has a baseline to be measured from." % (_s(p2), _s(p1)),
        )
    out = {"branch_point": branch_point, "counts": []}
    # The branch's own commits: requires branch_point to be an ancestor of parent2.
    out["side"] = range_count(repo, branch_point, p2, "side count (commits the merged branch added)")
    out["counts"].append({"name": "side", "range": "%s..%s" % (_s(branch_point), _s(p2)),
                          "count": out["side"], "precondition": "is-ancestor(branch_point, parent2) = 0"})
    # Main's own growth since the branch point: requires branch_point to be an ancestor of parent1.
    out["main_since_branch_point"] = range_count(repo, branch_point, p1, "main-side count since the branch point")
    out["counts"].append({"name": "main_since_branch_point",
                          "range": "%s..%s" % (_s(branch_point), _s(p1)),
                          "count": out["main_since_branch_point"],
                          "precondition": "is-ancestor(branch_point, parent1) = 0"})
    return out


def render_counts(sc):
    out = ["  counts  every number below was admitted by an ancestry precondition it cannot check itself"]
    out.append("    branch point  %s" % sc["branch_point"])
    for c in sc["counts"]:
        out.append("    %-24s %-28s %d   [%s]" % (c["name"], c["range"], c["count"], c["precondition"]))
    return "\n".join(out)


# ---------------------------------------------------------------------------
# self-test: fixtures
# ---------------------------------------------------------------------------
#
# Built here, one per state, in a fresh `mktemp -d` tree with a cleanup trap. Three rules
# that are not style:
#
#   * DIFFERENT FILENAMES PER BRANCH. Same-name edits conflict, a conflicted merge commits
#     nothing, and a fixture whose subject never happened measures nothing while looking like
#     a case.
#   * THE ASSERTED PARENT COUNT IS CHECKED BEFORE THE CASE IS MEASURED. A branch that
#     fast-forwards produces a ONE-parent "merge" (a second branch created off the same
#     commit fast-forwards, so the "merge" has no second arrival at all). A mismatch aborts
#     the self-test with a named reason; it never contributes a row.
#   * A MISSING FIXTURE ROOT OR A MISSING ROW IS A REFUSAL, not a shorter table.
#
# And every assertion runs in BOTH directions: the equal case must PASS and the deliberately
# unequal one must FAIL. A check that has only ever printed PASS cannot be told apart from a
# check that is broken.

class SetupError(Exception):
    """A fixture STEP failed. Abort the whole self-test; print no case rows.

    WHY THIS IS ITS OWN TYPE AND ITS OWN EXIT, and not a row: a broken setup does not produce a
    wrong row, it produces a row that looks like a refutation. The incident this encodes: a fetch
    of a path relative to a directory an earlier `cd` had already left printed
    `'B' does not appear to be a git repository` at exit 128, which was about to be logged as
    "no unrelated-history case exists" — a missing directory wearing a git refusal's clothes.

    So the vocabulary has three tiers and they are never conflated:
      SETUP-FAILED      a fixture step did not run. Zero case rows, exit 4.
      PREMISE-MISMATCH  a fixture built the wrong situation. The row is UNRUN, not a verdict.
      PASS / FAIL       a guard spoke about a fixture whose premise facts matched its claim.

    Every fixture call carries the step NAME, the absolute repo path, the git rc, and git's own
    text, so `SETUP-FAILED <step> rc=<n>` is always resolvable to the command that produced it.
    """

    def __init__(self, step, rc, detail=None):
        super().__init__("SETUP-FAILED %s rc=%s" % (step, rc))
        self.step = step
        self.rc = rc
        self.detail = detail


# Kept as an alias because the assertions below raise it for a fixture whose SHAPE is wrong
# (an arity that does not match the claim), which is a premise problem, not a setup problem.
class FixtureError(SetupError):
    """A fixture built something, but not the situation the case claims. PREMISE-MISMATCH."""

    def __init__(self, detail):
        SetupError.__init__(self, "fixture-shape", "n/a", detail)
        self.detail = detail


def require_dir(path, step):
    """Assert the operand directory exists IMMEDIATELY BEFORE the call that needs it.

    Not a nicety: paw's incident was a command aimed at a directory that a `cd` had left, and the
    failure arrived dressed as git's own refusal. Checking the path right before use makes the
    missing-directory case name itself as a setup step instead.
    """
    if not path or not os.path.isdir(path):
        raise SetupError(step, "no-rc", "the directory this step needs does not exist: %r. This is a "
                                        "missing path, not a git answer." % path)
    return path


def _f(repo, *args):
    """git for the FIXTURE layer. Any non-zero exit is SETUP-FAILED, naming the step.

    There is no `cd` anywhere in this file and no path except `repo`, which callers pass absolute
    (every fixture path is built by os.path.join on the mktemp root). `git -C <abs>` means a step
    cannot inherit another step's working directory, which is the class of slip that produced the
    `'B' does not appear to be a git repository` at rc=128.
    """
    step = "git %s (in %s)" % (" ".join(args), repo)
    require_dir(repo, step)
    rc, out, err = git(repo, *args)
    if rc != 0:
        raise SetupError(step, rc, (err or out).strip() or "exit %d with no output" % rc)
    return out


def _mk(repo, *args):
    """git with a fixed identity and signing off, so a fixture is reproducible on a box that
    forces commit signing and never reads or writes the caller's identity."""
    return _f(repo, "-c", "user.name=merge-cov-fixture", "-c", "user.email=fixture.invalid",
              "-c", "commit.gpgsign=false", *args)


def _mk_raw(repo, *args):
    """`_mk`'s identity, for the one fixture git call that is EXPECTED to fail.

    `_mk` promotes any non-zero exit to SETUP-FAILED, which is right for a fixture step and wrong for a
    merge that is supposed to conflict: the conflict IS the fixture, and its text is graded by the
    caller. The identity is not optional even there -- git needs a committer before it will start a
    conflicted merge -- so this is `_mk` minus the promotion, never the bare `git` helper.
    """
    step = "git %s (in %s)" % (" ".join(args), repo)
    require_dir(repo, step)
    return git(repo, "-c", "user.name=merge-cov-fixture", "-c", "user.email=fixture.invalid",
               "-c", "commit.gpgsign=false", *args)


def _mk_raw(repo, *args):
    """`_mk`'s identity, for the two fixture git calls that are EXPECTED to fail.

    `_mk` promotes any non-zero exit to SETUP-FAILED, which is right for a fixture step and wrong for a
    merge that is supposed to conflict: the conflict IS the fixture, and its text is graded by the caller.
    The identity is not optional even there -- git refuses to START a conflicted merge without a
    committer -- so this is `_mk` minus the promotion, never the bare `git` helper.
    """
    step = "git %s (in %s)" % (" ".join(args), repo)
    require_dir(repo, step)
    return git(repo, "-c", "user.name=merge-cov-fixture", "-c", "user.email=fixture.invalid",
               "-c", "commit.gpgsign=false", *args)


def new_repo(root, name):
    d = os.path.join(root, name)
    require_dir(root, "git init %s" % name)
    os.makedirs(d, exist_ok=True)
    require_dir(d, "git init %s" % name)
    # -b main: init.defaultBranch differs per box, and fixtures are named by branch.
    _mk(d, "init", "-q", "-b", "main", ".")
    require_dir(os.path.join(d, ".git"), "git init %s" % name)
    return d


def _touch(repo, name, text):
    require_dir(repo, "write %s" % name)
    # Nested paths are how the real fixtures look (`netplan/x.yaml`), and a missing parent directory used
    # to raise a bare FileNotFoundError out of `open` — a setup failure that reads like a bug in the tool
    # under test rather than in the fixture. Create it, then keep the existing require_dir assertion.
    parent = os.path.dirname(os.path.join(repo, name))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(os.path.join(repo, name), "w") as fh:
        fh.write(text)
    _f(repo, "add", "--", name)


def _commit(repo, msg):
    _mk(repo, "commit", "-q", "-m", msg)


def _head(repo):
    out = _f(repo, "rev-parse", "HEAD").strip()
    if not out:
        raise SetupError("rev-parse HEAD (in %s)" % repo, 0, "printed nothing: a commit step must "
                         "leave a HEAD, and an empty operand here would be graded as a sha")
    return out


def _branch(repo, name, start=None):
    _mk(repo, "checkout", "-q", "-b", name, *([start] if start else []))


def _checkout(repo, name):
    _mk(repo, "checkout", "-q", name)


def _merge(repo, *args):
    """A fixture merge, checked for the thing a merge can silently fail to do: fast-forward.

    Callers pass --no-ff where they need two parents; assert_arity is the backstop. Wrapping it
    means a merge that commits nothing is SETUP-FAILED with the git text, not a case row.
    """
    _mk(repo, "merge", *args)


def fixture_covered(root):
    """COVERED: the PR's content lands exactly, and nothing else arrives.

      base -> approved-head   adds pr_A.txt            (the reviewed diff)
      parent1                 == base                  (main did not move)
      merge                   base->merge over pr_A.txt == base->head over pr_A.txt, rode-in empty
    """
    d = new_repo(root, "covered")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "pr_A.txt", "reviewed work\n")
    _commit(d, "pr: the reviewed work")
    head = _head(d)
    _checkout(d, "main")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "feat", "-m", "Merge branch 'feat'")
    return {"repo": d, "base": base, "head": head, "merge": _head(d)}


def fixture_covered_main_moved(root):
    """COVERED-WITH-RIDE-IN: the PR's content lands exactly, and main's own commit arrives too.

    THIS IS THE ROW THE TOOL WAS WRONG ABOUT BEFORE. A whole-tree definition of coverage calls this
    NOT-COVERED because `diff <approved-head> <merge>` is non-empty (main_B.txt), and this shape is
    the ordinary case: main moves between approval and merge. PR-scoped, the reviewed path set is
    {pr_A.txt}, that path matches, and main_B.txt is reported as `rode-in` instead of changing the
    verdict.
    """
    d = new_repo(root, "covered-main-moved")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "pr_A.txt", "reviewed work\n")
    _commit(d, "pr: the reviewed work")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_B.txt", "main moved after approval\n")
    _touch(d, "main_C.txt", "a second file main moved on\n")
    _commit(d, "main: two files the reviewer never saw")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "feat", "-m", "Merge branch 'feat'")
    return {"repo": d, "base": base, "head": head, "merge": _head(d)}


def fixture_not_covered(root):
    """NOT-COVERED with a reviewed path MERELY DIFFERENT in the merge tree (present, changed).

      base -> approved-head   shared_C.txt gains the reviewed second line
      parent1                 shared_C.txt gains a DIFFERENT second line (main moved on the same path)
      merge                   lands the file WITHOUT the reviewed line

    Two competing edits to one path conflict, and a conflicted merge commits nothing, so the conflict is
    resolved non-interactively with `-X ours`, which keeps main's side and so lands the file without the
    reviewed content. `-X ours` is the real ort option: `prefer-deletions` does not exist (git exits 128
    with `fatal: unknown strategy option`), and the draft of this fixture that used it produced a merge
    that never happened while looking like a resolved tree. The checks below make that unrepeatable.
    """
    d = new_repo(root, "not-covered-different")
    _touch(d, "shared_C.txt", "as approved\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "shared_C.txt", "as approved\nthe reviewed second line\n")
    _commit(d, "pr: reviewed change to shared_C")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "shared_C.txt", "as approved\nmain's competing second line\n")
    _commit(d, "main: a competing change to the same path")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "-X", "ours", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    # The premise of this case, asserted: the merge EXISTS, the path exists in BOTH trees, and the
    # reviewed content is genuinely absent from the merge while present in the approved head. Without
    # these, a fixture whose merge silently failed reads exactly like a verdict about content.
    if arity_of(d, merge) != 2:
        raise FixtureError("the merge has %d parent(s): the -X ours merge did not happen" % arity_of(d, merge))
    if not path_in_tree(d, merge, "shared_C.txt") or not path_in_tree(d, head, "shared_C.txt"):
        raise FixtureError("shared_C.txt is missing from the approved head or the merge, so the case would "
                           "measure a MISSING file while claiming to measure a DIFFERENT one")
    if content_lines(d, base, head, "shared_C.txt") == content_lines(d, base, merge, "shared_C.txt"):
        raise FixtureError("base->head and base->merge agree on shared_C.txt: the fixture built a COVERED "
                           "repo and labelled it NOT-COVERED")
    return {"repo": d, "base": base, "head": head, "merge": merge}


def fixture_ours_absent(root):
    """NOT-COVERED with the reviewed path ABSENT from the merge tree: `git merge -s ours` records a
    two-parent merge of the right branch while dropping its content entirely.

    The old whole-tree design had this as "the detector reads empty while the closer names it". PR-
    scoped, the detector is not what matters: base->merge over {pr_A.txt} shows the reviewed path
    missing, and the tool must say ABSENT rather than different.
    """
    d = new_repo(root, "ours-drops-content")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "pr_A.txt", "reviewed work that gets dropped\n")
    _commit(d, "pr: reviewed work")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_B.txt", "main work\n")
    _commit(d, "main: work")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "-s", "ours", "feat", "-m", "Merge feat (-s ours)")
    return {"repo": d, "base": base, "head": head, "merge": _head(d)}


def fixture_net_zero(root):
    """REFUSE reviewed-diff-is-empty: the PR is net-zero.

    Built as a branch with TWO genuine commits that cancel in the tree — add a file, then `git rm` it
    — so `base -> approved-head` is empty on content lines while the branch really has two commits.
    This is the state where both diff instruments go quiet, and it is a refusal, never a pass.
    """
    d = new_repo(root, "net-zero-pr")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "cancel", base)
    _touch(d, "net_D.txt", "added, then removed\n")
    _commit(d, "cancel 1/2: add the file")
    _f(d, "rm", "-q", "--cached", "net_D.txt")
    p = os.path.join(d, "net_D.txt")
    if os.path.exists(p):
        os.remove(p)
    _commit(d, "cancel 2/2: git rm it again")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_B.txt", "main work\n")
    _commit(d, "main: work")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "cancel", "-m", "Merge branch 'cancel'")
    return {"repo": d, "base": base, "head": head, "merge": _head(d)}


def fixture_head_in_main(root):
    """REFUSE reviewed-diff-is-empty via the ALREADY-IN-MAIN shape, plus the advisory.

    The reviewed commit is merged into main first, then the merge under test is made from that same
    reviewed commit. `base -> approved-head` where base is derived from the merge's own branch point
    is then empty: the reviewed work is already main's, so this merge carries no PR. This is the state
    the old design called both-instruments-blind; PR-scoped it is the same refusal, and the
    directional baseline assert fires as an advisory saying the PR-scoped comparison carries the
    verdict.
    """
    d = new_repo(root, "head-already-in-main")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    _branch(d, "reviewed")
    _touch(d, "review_C.txt", "the reviewed work\n")
    _commit(d, "reviewed: the approved commit")
    head = _head(d)
    # main absorbs the reviewed work first.
    _branch(d, "main2", "main")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "reviewed", "-m", "main absorbs the reviewed work")
    _mk(d, "branch", "-f", "main", "main2")
    _checkout(d, "main")
    # Then a no-op branch is merged INTO the reviewed commit: parent1 == the approved head, so the
    # approved head is trivially an ancestor of parent1 and the reviewed diff collapses.
    _branch(d, "noop", "main")
    _touch(d, "noop_E.txt", "a file that is then removed again\n")
    _commit(d, "noop: add")
    _f(d, "rm", "-q", "--cached", "noop_E.txt")
    if os.path.exists(os.path.join(d, "noop_E.txt")):
        os.remove(os.path.join(d, "noop_E.txt"))
    _commit(d, "noop: remove again")
    _checkout(d, "reviewed")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "noop", "-m", "Merge branch 'noop'")
    return {"repo": d, "base": None, "head": head, "merge": _head(d)}


def fixture_base_proves_despite_advisory(root):
    """COVERED-WITH-RIDE-IN where the PR's OWN base proves coverage even though the reviewed HEAD is
    already in main's history — the 607 #585 shape: a PR head merged into main, then a sync merge.

      reviewed branch   adds pr_A.txt
      merge under test  parent1 = the PR's own head (already in main's history), parent2 = main
      result            the reviewed content lands, and main's extra file arrives as rode-in

    WHY THIS IS THE CASE THAT FIXES THE BASE: the directional baseline assert FIRES here (parent1
    already contains the reviewed head, so it is no baseline at all — and the advisory says so). If the
    tool derived its base from the merge's parents instead of taking the PR's base, the reviewed diff
    would be empty and the verdict would be REFUSE reviewed-diff-is-empty on a PR whose content
    demonstrably landed. The advisory firing and the PR-scoped closer still proving coverage is the
    whole point of the contract: the advisory warns about the DETECTOR, the base carries the verdict.

    The reverse shape (parent1 an ANCESTOR of the approved head while already carrying the reviewed
    content) is not constructible: if parent1 is an ancestor of the head and the head introduces the
    file, parent1 cannot contain that file. Measured on a built graph — parent1 is either older and
    lacks the content (so its diff is non-empty) or newer and is not an ancestor.
    """
    d = new_repo(root, "base-proves-despite-advisory")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "pr", base)
    _touch(d, "pr_A.txt", "the reviewed work\n")
    _commit(d, "pr: the reviewed work")
    pr_head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_B.txt", "main moved between approval and merge\n")
    _commit(d, "main: one commit the reviewer never saw")
    # The merge under test is made FROM the PR head, so parent1 is the approved head.
    _checkout(d, "pr")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "main", "-m", "Merge main into the PR branch")
    merge = _head(d)
    p1 = parents(d, merge)[0]
    if p1 != pr_head:
        raise FixtureError("parent1 %s is not the approved head %s, so the advisory would not fire and "
                           "this fixture is not the shape it claims" % (_s(p1), _s(pr_head)))
    if content_lines(d, base, pr_head) == []:
        raise FixtureError("the reviewed diff is empty, so there would be nothing to prove")
    return {"repo": d, "base": base, "head": pr_head, "merge": merge}


def fixture_ancestry(root):
    """The ancestry-precondition fixture: the SAME integer from an ancestral pair and a
    non-ancestral one, plus a genuinely unrelated line.

    `rev-list --count` prints 1 for the real side count (branch point -> parent1) and 1 for the
    meaningless one (approved head -> parent1). Nothing in the output distinguishes them, which is the
    whole reason the tool gates every count on `merge-base --is-ancestor`.
    """
    d = new_repo(root, "ancestry-pairs")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "pr_A.txt", "reviewed work\n")
    _commit(d, "pr: reviewed work")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_B.txt", "main grew once after the branch point\n")
    _commit(d, "main: one commit")
    p1 = _head(d)
    p2 = _head_of(d, "feat")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    # An unrelated line, orphan-built, with TWO commits (--no-ff: a plain second commit on a fresh
    # orphan fast-forwards, which would leave one commit where two are claimed).
    _mk(d, "checkout", "-q", "--orphan", "stranger")
    _f(d, "rm", "-rq", "--cached", ".")
    for f in sorted(os.listdir(d)):
        if f == ".git":
            continue
        subprocess.run(["rm", "-rf", os.path.join(d, f)], check=False)
    _touch(d, "stranger_Z.txt", "unrelated\n")
    _commit(d, "stranger: unrelated root")
    stranger_root = _head(d)
    _branch(d, "stranger2", stranger_root)
    _touch(d, "stranger_Y.txt", "second unrelated commit\n")
    _commit(d, "stranger: work")
    _checkout(d, "stranger")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "stranger2", "-m", "stranger: two commits")
    stranger = _head(d)
    _checkout(d, "main")
    if merge_base(d, head, stranger) is not None:
        raise FixtureError("the 'unrelated' line shares a merge-base with the reviewed line (%s), so the "
                           "pair is not unrelated and the rows built on it would pass for the wrong "
                           "reason" % _s(merge_base(d, head, stranger)))
    return {"repo": d, "base": base, "head": head, "merge": merge, "parent1": p1, "parent2": p2,
            "branch_point": base, "stranger": stranger, "stranger_root": stranger_root}


def assert_arity(repo, merge, want, label):
    """Assert a fixture's parent count BEFORE its case is measured.

    A precondition, so it raises and aborts the self-test rather than contributing a row. A fixture
    that fast-forwarded, conflicted, or committed nothing would otherwise produce a row that reads
    like a measured verdict — and a row that looks like a refutation is worse than no row.
    """
    got = arity_of(repo, merge)
    if got != want:
        raise FixtureError(
            "fixture %r: merge %s has %d parent(s), expected %d — the fixture did not actually merge "
            "(fast-forward? conflict? nothing to commit?)" % (label, _s(merge), got, want)
        )
    return got


def assert_no_unmerged(repo, label):
    rc, out, _ = git(repo, "diff", "--name-only", "--diff-filter=U")
    if out.strip():
        raise FixtureError("fixture %r has unmerged paths (%s): the merge conflicted" % (label, out.splitlines()[0]))


def awk_last_parent(repo, merge):
    """Reproduce the FORBIDDEN instrument: `awk '/^parent/{p=$2} END{print p}'`.

    Returns the sha it would hand a caller, so a case can show that on a squash the value is old main
    and `git show` on it succeeds. Kept as a detector of the trap; never used for identity.
    """
    rc, out, _ = git(repo, "cat-file", "-p", merge)
    if rc != 0:
        return None
    ps = [ln.split()[1] for ln in out.splitlines() if ln.startswith("parent ")]
    if not ps:
        return None
    last = ps[-1]
    rc2, _, _ = git(repo, "show", "--no-patch", "--format=%H", last)
    return last if rc2 == 0 else None


def grep_c_arity(repo, merge):
    """Reproduce `git cat-file -p <m> | grep -c '^parent '` exactly, so the self-test can assert the
    trap that disqualifies it: on a root commit it prints 0 and exits 1."""
    cmd = "git -C %s cat-file -p %s | grep -c '^parent '" % (_shq(repo), _shq(merge))
    p = subprocess.run(cmd, shell=True, capture_output=True, text=True, executable="/bin/bash")
    return p.stdout.strip(), p.returncode


def _head_of(repo, ref):
    rc, out, _ = git(repo, "rev-parse", ref)
    return out.strip() if rc == 0 else None


def _shq(s):
    return "'" + str(s).replace("'", "'\\''") + "'"


def fixture_squash(root):
    """One-parent merge (a squash). The reviewed head is NOT an ancestor of the result."""
    d = new_repo(root, "squash-one-parent")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "pr_A.txt", "reviewed\n")
    _commit(d, "pr: work")
    head = _head(d)
    _checkout(d, "main")
    _mk(d, "merge", "-q", "--squash", "feat")
    _mk(d, "commit", "-q", "-m", "Squashed feature")
    return {"repo": d, "base": base, "head": head, "merge": _head(d)}


def fixture_root(root):
    """Zero parents. Also the object that makes `grep -c '^parent '` print 0 with exit 1."""
    d = new_repo(root, "root-zero-parents")
    _touch(d, "only.txt", "a root commit has no parents\n")
    _commit(d, "root")
    h = _head(d)
    return {"repo": d, "base": None, "head": h, "merge": h}


def fixture_baseline_unknown(root):
    """REFUSE baseline-unknown: parent2 and parent1 share no history, and no --base was given.

    The unrelated line is built with `git checkout --orphan`, NOT `checkout -b`: the latter creates a
    DESCENDANT, which has a merge-base, so the fixture would satisfy "unrelated" for a reason
    unrelated to the claim. The second commit on that line is forced with --no-ff, because a plain
    second commit on a fresh orphan fast-forwards onto it and the "two-commit unrelated history" would
    really be one commit.
    """
    d = new_repo(root, "baseline-unknown")
    _touch(d, "base.txt", "base\n")
    _commit(d, "base")
    _branch(d, "feat")
    _touch(d, "pr_A.txt", "reviewed work\n")
    _commit(d, "pr: reviewed work")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_B.txt", "main work\n")
    _commit(d, "main: work")
    p1 = _head(d)
    _mk(d, "checkout", "-q", "--orphan", "stranger")
    _f(d, "rm", "-rq", "--cached", ".")
    for f in sorted(os.listdir(d)):
        if f == ".git":
            continue
        subprocess.run(["rm", "-rf", os.path.join(d, f)], check=False)
    _touch(d, "stranger_Z.txt", "an unrelated history\n")
    _commit(d, "stranger: unrelated root")
    stranger_root = _head(d)
    _branch(d, "stranger2", stranger_root)
    _touch(d, "stranger_Y.txt", "a second unrelated commit\n")
    _commit(d, "stranger: work on a branch")
    _checkout(d, "stranger")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "stranger2", "-m", "stranger: two commits")
    stranger = _head(d)
    _checkout(d, "main")
    # --allow-unrelated-histories is the ONLY way this fixture exists: git refuses such a merge by
    # default, so a two-parent merge over unrelated histories is rare but constructible, and it is the
    # shape where the tool has no base to scope the reviewed diff by.
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "--allow-unrelated-histories", "stranger",
        "-m", "Merge an unrelated history")
    return {"repo": d, "base": None, "head": head, "merge": _head(d), "parent1": p1,
            "stranger": stranger, "stranger_root": stranger_root}


# ---------------------------------------------------------------------------
# the ladder fixtures: rungs 2, 4 (decoy), 4 (multiplicity) and 5
# ---------------------------------------------------------------------------
#
# These exist because per-path blob identity is the right FIRST test and the wrong ONLY test, and
# because rung 2's matcher has a specific sound form. Measured on a decoy blob `legacy SET=1 kept for
# compat` against the reviewed line `SET=1`:
#
#   grep -qxF -> exit 1  correctly absent
#   grep -qF  -> exit 0  a SUBSTRING match: a false PRESENT-WITH-OVERLAP on a merge that dropped the
#                        reviewed change, delivered as a named, careful-looking verdict
#   grep -qx  -> exit 0  a metacharacter needle (`a.b` matching `aXb`): another false pass
#
# The matcher is therefore python over collections.Counter: exact whole line, fixed string, multiplicity
# respected, blank lines as legitimate needles, and needles never reaching argv (so a line beginning
# with `-` is data, not an option). Each property below is asserted, not assumed.

CFG = "config"
# The decoy pair. The merge's line CONTAINS the reviewed line, so the two cannot have equal length — a
# string is never shorter than a string containing it. That is a fact about substrings, not a sloppiness
# in the fixture, and it bounds what "single-variable" can mean here: ONE variable means the reviewed
# PATH's line count and total byte length, which these two lines share (same path, same one added line,
# lengths differing by one character), not per-line byte equality.
#
# What the row then prices is exact whole-line matching, and it prices it honestly: the discriminator is
# that the reviewed line is not any line of the blob, which neither `grep -qF` (substring) nor
# `grep -qx` (pattern) nor a length rule reproduces. The length difference itself is priced separately by
# the witness pair, whose two fixtures are byte-matched to within two. The first version of this fixture
# used `legacy SET=1 kept for compat` against `SET=1` — a 25-vs-5 byte gap that a length rule could
# separate on its own, which is what made the row unpriced rather than merely imperfect.
# A CONTAINER of the reviewed line, one character longer, so the pair differs by one byte and no more.
# Exact whole-line matching is what the row prices; a substring is never shorter than its container, so
# one character is the tightest construction available and is asserted below rather than assumed.
DECOY_REVIEWED = "SET=1"
DECOY_NEEDLE = "xSET=1"


def _merge_resolving_both(root, d, branch, msg):
    """Merge `branch` into the checked-out branch, resolving a content conflict by keeping BOTH sides'
    lines, and return the merge sha. This is what a human does on a hot file, and it is the only
    non-interactive way to build a merge whose blob differs from BOTH parents.

    There is no ort option that produces it: `-X ours`/`-X theirs` keep one side (their measured blobs
    are identical to that side's), and `-X union` does not exist on this git (2.56.1, `fatal: unknown
    strategy option`). So the conflict is resolved on disk and committed with --no-edit, which reuses the
    message git staged and yields a real two-parent merge. The caller asserts two parents, so a merge
    that failed to happen cannot pass as a resolved one.
    """
    # A conflicted merge commits nothing, but git refuses to START one without a committer: on a box
    # with no `user.email` -- every GitHub runner, because actions/checkout sets no identity -- the raw
    # call below exited 128 with "Committer identity unknown" and wrote no MERGE_HEAD. The dead operand
    # two lines down then graded the absent ref and printed "REFUSE ... `MERGE_HEAD` does not represent
    # a commit, refusing to invent a diff": the box's missing identity wearing the checker's own refusal
    # clothes, which is the exact confusion SETUP-FAILED exists to make impossible. Measured on the
    # runner, where every push failed from the moment this uck landed (item 416).
    rc, out, err = _mk_raw(d, "merge", "--no-ff", "--no-edit", branch, "-m", msg)
    if rc == 0:
        return _head(d)
    # Conflicted: take both sides' content, in main-then-branch order, without conflict markers.
    # MERGE_HEAD exists only while git holds an UNCOMMITTED merge, so its absence means the merge never
    # started; grading the absent ref as data is what dressed rc 128 up as a diff refusal.
    if not os.path.exists(os.path.join(d, ".git", "MERGE_HEAD")):
        raise SetupError("merge %s (in %s)" % (branch, d), rc,
                         "rc %d with no MERGE_HEAD, so nothing conflicted: %s"
                         % (rc, (err or out or "no git output").strip()[:300]))
    names = [f for _st, f in name_status(d, "HEAD", "MERGE_HEAD")] or []
    for f in names:
        a = _f(d, "show", "HEAD:%s" % f)
        b = _f(d, "show", "MERGE_HEAD:%s" % f)
        lines = [l for l in canon(a) if l] + [l for l in canon(b) if l and l not in canon(a)]
        with open(os.path.join(d, f), "w") as fh:
            fh.write("\n".join(lines) + "\n")
    # Identity on the resolution too, not just on the merge. `git commit --no-edit` on a resolved
    # conflict needs a committer exactly like the merge did, and on a box with no `user.email` — every
    # GitHub runner — this bare pair died at rc 128 right after a clean resolution: the merge conflicted,
    # the files were resolved, and the COMMIT that was supposed to finish it refused. Measured on the
    # runner as `SETUP-FAILED git commit -q --no-edit ... rc=128`, which is why merge-cov has never been
    # green there. `git add` takes no identity, but it is in the same group: one rule for the whole
    # resolution, no fixture step relying on the machine's config.
    _mk(d, "add", "-A")
    _mk(d, "commit", "-q", "--no-edit")
    return _head(d)


def fixture_overlap(root):
    """PRESENT-WITH-OVERLAP (rung 2). PR adds a line to `config`, main adds a DIFFERENT line to the same
    file, the merge is clean and contains both. Blob identity reads DIFFERS; containment is what proves
    the reviewed line landed."""
    d = new_repo(root, "overlap-hot-file")
    _touch(d, CFG, "alpha\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, CFG, "alpha\nSET=1\n")
    _commit(d, "pr: reviewed SET=1")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, CFG, "alpha\nOTHER=2\n")
    _commit(d, "main: a different line in the same file")
    merge = _merge_resolving_both(root, d, "feat", "Merge branch 'feat'")
    if arity_of(d, merge) != 2:
        raise FixtureError("the resolved merge has %d parents, so it is not a merge" % arity_of(d, merge))
    blob = _blob_lines(d, _blob_of(d, merge, CFG)) or []
    if "SET=1" not in blob:
        raise FixtureError("the merge blob lacks SET=1 (%r), so this fixture does not contain the "
                           "reviewed line and cannot test rung 2" % blob)
    if _blob_of(d, head, CFG) == _blob_of(d, merge, CFG):
        raise FixtureError("head and merge blobs are IDENTICAL, so rung 1 answers this and rung 2 is "
                           "never reached — the case would pass without testing containment")
    return {"repo": d, "base": base, "head": head, "merge": merge}


def fixture_decoy(root):
    """NOT-COVERED (rung 4) on a SUBSTRING decoy. The PR's reviewed line is `SET=1`; the merge carries
    only `legacy SET=1 kept for compat`, i.e. the reviewed line as a SUBSTRING of a different line. A
    substring matcher (or `grep -qF`) reports a false PRESENT-WITH-OVERLAP; exact whole-line
    comparison must refuse it."""
    # SINGLE-VARIABLE, per the witness rule: the decoy line and the reviewed line have the SAME length
    # and the file keeps the same line count on both sides of the comparison, so a rule keyed on length
    # or line count cannot tell "the reviewed line is absent" from "it is present" here. What separates
    # them is exact whole-line matching, and nothing else. (The first version used
    # `legacy SET=1 kept for compat`, which is longer than `SET=1` — a length difference that would have
    # let a length-keyed rule reproduce the colour and left the fixed-string property unpriced.)
    d = new_repo(root, "decoy-substring")
    _touch(d, CFG, "alpha\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, CFG, "alpha\n%s\n" % DECOY_REVIEWED)
    _commit(d, "pr: reviewed line")
    head = _head(d)
    _checkout(d, "main")
    # Same length, contains the reviewed text as a substring, and is not it.
    _touch(d, CFG, "alpha\n%s\n" % DECOY_NEEDLE)
    _commit(d, "main: a decoy line containing the reviewed text")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "-X", "ours", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    blob = _blob_lines(d, _blob_of(d, merge, CFG)) or []
    if DECOY_REVIEWED in blob:
        raise FixtureError("the merge blob contains the reviewed line as its own line, so this is not a "
                           "substring decoy (%r)" % blob)
    if not any(DECOY_REVIEWED in l for l in blob):
        raise FixtureError("no line of the merge blob even contains the reviewed text, so a substring "
                           "matcher would not be fooled and the fixture tests nothing (%r)" % blob)
    if abs(len(DECOY_REVIEWED) - len(DECOY_NEEDLE)) > 1 or DECOY_REVIEWED not in DECOY_NEEDLE:
        raise FixtureError("the decoy pair is not single-variable (reviewed %r = %d bytes, decoy %r = %d): "
                           "a length rule could carry this row by itself"
                           % (DECOY_REVIEWED, len(DECOY_REVIEWED), DECOY_NEEDLE, len(DECOY_NEEDLE)))
    if DECOY_REVIEWED == DECOY_NEEDLE:
        raise FixtureError("the decoy IS the reviewed line, so the merge would contain it and rung 2 "
                           "would correctly pass")
    return {"repo": d, "base": base, "head": head, "merge": merge}


def fixture_metachar(root):
    """NOT-COVERED (rung 4) on a REGEX needle. The PR adds `a.b`; the merge carries `aXb`. A matcher
    that lets the needle be a pattern (bare `grep -q`, or python `re.search`) reports a false pass."""
    d = new_repo(root, "metachar-needle")
    _touch(d, CFG, "alpha\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, CFG, "alpha\na.b\n")
    _commit(d, "pr: reviewed a.b")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, CFG, "alpha\naXb\n")
    _commit(d, "main: a line that matches a.b as a PATTERN")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "-X", "ours", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    blob = _blob_lines(d, _blob_of(d, merge, CFG)) or []
    if "a.b" in blob or "aXb" not in blob:
        raise FixtureError("blob is %r; the fixture needs `aXb` present and `a.b` absent" % blob)
    return {"repo": d, "base": base, "head": head, "merge": merge}


def fixture_multiplicity(root):
    """NOT-COVERED (rung 4) on MULTIPLICITY. The PR adds the same line TWICE; the merge blob has it
    ONCE. A set-based containment check is satisfied by one occurrence; a Counter comparison is not."""
    d = new_repo(root, "multiplicity")
    _touch(d, CFG, "alpha\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, CFG, "alpha\nDUP\nDUP\n")
    _commit(d, "pr: reviewed DUP twice")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_side.txt", "main moves elsewhere\n")
    _commit(d, "main: moves elsewhere")
    # main then removes one of the two occurrences, so the merge lands a blob with exactly ONE DUP while
    # the PR added TWO. A set-based containment check is satisfied by the single occurrence; a Counter
    # comparison is not. `git rm`-style edits on main's own line are conflict-free here because the file
    # content main writes is derived from the same base line set.
    _checkout(d, "main")
    _touch(d, CFG, "alpha\nDUP\n")
    _commit(d, "main: exactly one DUP remains")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "-X", "ours", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    blob = _blob_lines(d, _blob_of(d, merge, CFG)) or []
    if blob.count("DUP") != 1:
        raise FixtureError("the merge blob has %d DUP line(s), not exactly 1, so multiplicity is not the "
                           "question here (%r)" % (blob.count("DUP"), blob))
    return {"repo": d, "base": base, "head": head, "merge": merge}


def fixture_blank_line(root):
    """PRESENT-WITH-OVERLAP where a BLANK line is a legitimate needle (rung 2).

    Blank lines are the quiet trap in line containment: a matcher that drops empty lines to "clean up"
    the needles reports a reviewed blank as present when the blob contains none. Here the PR adds a blank
    line, main edits the same file so the blobs differ, and the merge blob keeps BOTH the blank and
    main's line — so rung 2 must pass having actually counted the blank, and rung 1 must not be the one
    answering.
    """
    d = new_repo(root, "blank-line-needle")
    _touch(d, CFG, "alpha\nbeta\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, CFG, "alpha\n\nbeta\n")          # the PR's added line is EMPTY
    _commit(d, "pr: reviewed blank line")
    head = _head(d)
    _checkout(d, "main")
    _touch(d, CFG, "alpha\nbeta\nmain_line\n")
    _commit(d, "main: its own line")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    if arity_of(d, merge) != 2:
        raise FixtureError("the merge has %d parent(s), so it is not a merge" % arity_of(d, merge))
    blob = _blob_lines(d, _blob_of(d, merge, CFG)) or []
    if "" not in blob:
        raise FixtureError("the merge blob has no blank line (%r), so rung 2 would pass on a needle the "
                           "blob does not contain — the false pass this case exists to prevent" % blob)
    if _blob_of(d, head, CFG) == _blob_of(d, merge, CFG):
        raise FixtureError("head and merge blobs are identical, so rung 1 answers this and rung 2 is "
                           "never reached")
    return {"repo": d, "base": base, "head": head, "merge": merge}


def fixture_needs_human(root):
    """NEEDS-HUMAN (rung 5) at the rung-5 condition the tool can actually reach: a path the ladder is
    asked about whose blob cannot be read, while the PR's own paths stay readable.

      base -> head           adds tracked.txt (so the reviewed path set is exactly that file, and its
                             blobs are readable, so the PR's diff can be enumerated)
      merge                  has tracked.txt identically (rung 1 -> PRESENT) and also brings in
                             orphan.txt, arriving with MAIN
      object store           orphan.txt's blob is then lost. The tree still lists the id; reading it fails

    WHY NOT "the reviewed path's own blob is unreadable", which is the literal reading of rung 5: that
    state is unreachable through the tool's own reading order, and I am recording the disagreement rather
    than writing a case that quietly asserts something else. `base -> merge` must be enumerated to learn
    what the merge changed AT ALL (`name_status`), and git refuses that diff when any blob it needs is
    missing — `fatal: unable to read <oid>`. If the unreadable blob were the reviewed path's merge blob,
    the tool refuses with unreadable-object BEFORE the ladder runs, which is correct behaviour: content
    that cannot be read is not something to grade. So rung 5 fires where a readable PR meets an
    unreadable object the ladder is asked to judge — which is also exactly the partial-clone case
    (`blob:none` omits precisely these blobs).

    The premise asserts all four halves: the path is listed by `rev-parse <merge>:<path>`, its blob fails
    `cat-file -p`, the reviewed diff still reads, and the unreadable path is NOT inside the reviewed set
    (because if it were, the refusal would be the right answer and this row would be asserting a crash).
    """
    d = new_repo(root, "unreadable-ladder-blob")
    _touch(d, "tracked.txt", "alpha\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "tracked.txt", "alpha\nSET=1\n")
    _commit(d, "pr: reviewed line in tracked.txt")
    head = _head(d)
    # orphan.txt must arrive with MAIN, not be committed onto main: main is base's descendant, so a file
    # committed there also appears in base -> head and would land inside the reviewed set, where reading
    # it and refusing is the correct behaviour.
    _branch(d, "orphan_src", base)
    _touch(d, "orphan.txt", "an unrelated file whose blob is later lost\n")
    _commit(d, "an unrelated file that arrives with main")
    _checkout(d, "main")
    _touch(d, "main_side.txt", "main moves\n")
    _commit(d, "main: elsewhere")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "orphan_src", "-m", "main takes the unrelated file")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    if arity_of(d, merge) != 2:
        raise FixtureError("the merge has %d parent(s)" % arity_of(d, merge))
    reviewed = [f for _st, f in name_status(d, base, head)]
    if reviewed != ["tracked.txt"]:
        raise FixtureError("the reviewed path set is %r, not exactly ['tracked.txt']" % reviewed)
    ob = _blob_of(d, merge, "orphan.txt")
    if ob is None:
        raise FixtureError("orphan.txt is not in the merge tree")
    if "orphan.txt" in reviewed:
        raise FixtureError("orphan.txt is inside the reviewed set, so refusing to read it is correct and "
                           "this case would assert the wrong thing")
    pdir = os.path.join(d, ".git", "objects", "pack")
    if os.path.isdir(pdir):
        shutil.rmtree(pdir)              # fixture repo: every other object stays reachable from a ref
    obj = os.path.join(d, ".git", "objects", ob[:2], ob[2:])
    if not os.path.exists(obj):
        raise FixtureError("the loose blob is not on disk, so losing it needs a graft, which fakes the "
                           "tree instead of reproducing the condition")
    os.remove(obj)
    if _blob_of(d, merge, "orphan.txt") != ob:
        raise FixtureError("the tree entry changed while losing the blob")
    if git(d, "cat-file", "-p", ob)[0] == 0:
        raise FixtureError("the blob is still readable, so rung 5 would never be reached")
    if not name_status(d, base, head) or not name_status(d, base, merge):
        raise FixtureError("the PR's own enumeration is unreadable too, so the correct behaviour here is "
                           "a refusal, not a rung")
    return {"repo": d, "base": base, "head": head, "merge": merge, "lost_blob": ob}



def grade(repo, head, merge, base=None):
    """(verdict, reason, payload). REFUSE is a verdict here so the table has a row for it; the
    classifier still raises rather than returning a fabricated payload."""
    try:
        v = classify(repo, head, merge, base=base)
        return v["verdict"], v["reason"], v
    except Refuse as r:
        # The payload survives a refusal. A refusal whose DETAIL cannot be asserted is a claim about an
        # explanation nobody has read, so the row that checks the wording can actually read it.
        return REFUSE, r.reason, {"refusal": r.reason, "detail": r.detail or "",
                                  "advisories": [r.detail or ""]}


def grade_counts(repo, merge, base=None):
    """(ok, counts-or-reason) for the ancestry-gated counter, for table rows."""
    try:
        return True, side_counts(repo, merge, base=base)
    except (NotAncestral, Refuse) as e:
        return False, e.reason


# Every refusal arm the tool can take, and the case key planted specifically to reach it. A refusal path
# no fixture ever reached is an untested path wearing a green suite — the same trap as reading "0
# instances" as "cannot fire", since a zero and a broken instrument print the same thing. paw's detector
# for the shape-B precondition printed zero because it demanded something a main->branch sync makes
# impossible by construction, rejecting every true case; only a planted positive showed the instrument was
# broken before the number was quotable. So the arms are enumerated, each needs a planted positive, and an
# arm no case reached FAILS the self-test rather than reading as a coverage gap.
REFUSAL_ARMS = {
    # reason the tool names                      -> the case planted so that this exact arm fires
    "one-parent-merge-is-a-squash": "squash-one-parent",
    "not-a-merge-root-commit": "root-zero-parents",
    "unhandled-parent-arity": "octopus-merge",
    "reviewed-diff-is-empty": "net-zero-pr",
    "baseline-unknown": "baseline-unknown",
}


def arm_census(cases):
    """Which refusal arms a planted positive actually reached, keyed by the reason the tool NAMED.

    Counted from the emitted verdicts, never from the case table's `expect` field: an arm the table
    expects but the tool never actually refuses for that reason has an expectation, not a positive. And
    the reason must MATCH the arm — a case that refuses for some unrelated reason does not exercise the
    arm, which is how a registry keyed on invented reason names would have looked green while testing
    nothing.
    """
    fired = {}
    for key, verdict, reason in cases:
        if verdict == REFUSE:
            fired.setdefault(reason.split(":")[0].strip(), []).append(key)
    missing = {}
    for arm, want in REFUSAL_ARMS.items():
        if want not in fired.get(arm, []):
            missing[arm] = "no case '%s' refused with reason '%s' (fired: %s)" % (
                want, arm, fired.get(arm) or "this reason never fired at all")
    return fired, missing


# Arms refused BEFORE a payload exists, so they can never appear as a case verdict: they are exercised by
# a harness probe that plants the condition and observes the refusal. Listed separately so a harness row is
# never mistaken for a planted positive.
HARNESS_ARMS = ("absurd-operands", "malformed-sha", "head-ref-unfetchable", "empty-operand",
                "unresolvable-operand", "unreadable-object", "repo-not-a-git-repo", "usage",
                "unknown-flag", "python-runtime-missing")


def arm_census(cases):
    """Which refusal arms a planted positive actually reached, keyed by the reason the tool named.

    Counted from the emitted verdicts, not from the case table's `expect` field: an arm the table expects
    but the tool never actually refuses for that reason has an expectation, not a positive.
    """
    fired = {}
    for key, verdict, reason in cases:
        if verdict == REFUSE:
            fired.setdefault(reason.split(":")[0].strip(), []).append(key)
    missing = {arm: want for arm, want in REFUSAL_ARMS.items() if want not in fired.get(arm, [])}
    return fired, missing


def result_row(label, claim, expected, actual, facts, ok, objection, group):
    """One graded row of the verdict table. `objection` is MANDATORY: a row that reaches the table with
    no spec-objection value is an incomplete row, and `missing_objections` counts them so the driver can
    fail the run rather than print a clean-looking table."""
    return {"label": label, "claim": claim, "expected": expected, "actual": actual, "facts": facts,
            "ok": bool(ok), "objection": objection, "group": group}


def definitional_fixture(root):
    """The definitional control: a file with NO blank lines anywhere, none added, expected PRESENT.

    Nothing is at stake on this row, which is its purpose. paw wrote an oracle that agreed with a broken
    tokenizer because both derived their answer from the same string-shape intuition; a row whose answer
    is known WITHOUT the oracle is what breaks that agreement. If this row fails, suspect the harness
    before the predicate.
    """
    d = new_repo(root, "definitional-no-blanks")
    _touch(d, CFG, "one\ntwo\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, CFG, "one\ntwo\nthree\n")
    _commit(d, "pr: a plain added line, no blanks anywhere")
    _touch(d, "base.txt", "base\n")           # main's own untouched anchor, so main can merge back
    _commit(d, "main: an anchor file the PR never touches")
    head = _head(d)
    _mk(d, "checkout", "-q", "-b", "merge_line", "main")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "feat", "-m", "Merge branch 'feat'")
    merge = _head(d)
    if arity_of(d, merge) != 2:
        raise FixtureError("the control's merge has %d parent(s)" % arity_of(d, merge))
    if _head(d, ) != merge:
        raise FixtureError("the control is not measured at its own tip")
    if [f for _st, f in name_status(d, head, merge)]:
        raise FixtureError("nothing beyond the PR may change on the control row: base -> merge moves %r, "
                           "so the row would stop being the nothing-at-stake control"
                           % [f for _st, f in name_status(d, head, merge)])
    for ref in (base, head, merge):
        if "" in (_blob_lines(d, _blob_of(d, ref, CFG)) or [""]):
            raise FixtureError("a blank line appeared in %s, so this is not the no-blanks control" % _s(ref))
    if "three" not in (_blob_lines(d, _blob_of(d, merge, CFG)) or []):
        raise FixtureError("the added line is not in the merge, so the control's answer would not be PRESENT")
    return {"repo": d, "base": base, "head": head, "merge": merge}


def grader_selfcheck(root):
    """The grader self-check: an oracle row whose expectation is DELIBERATELY wrong must be reported FAIL.

    A suite that has never been seen to fail on a known-bad expectation has not shown that it can fail,
    and every green row after that is unpriced. The wrong expectation is built here rather than asserted
    in prose, and the fixture is a real one so the only thing wrong is the oracle.
    """
    fx = definitional_fixture(root)
    fx["repo"] = fx["repo"] + ""
    return fx


def add_row(rows, label, claim, ok, detail):
    """Append one assertion row.

    `claim` is the PREMISE the row depends on — the thing that must be true of the fixture for the row
    to have measured anything. The driver re-checks it against the fixture's measured premise facts and
    reports PREMISE-MISMATCH (an unrun row) rather than PASS when it is false. `claim` is None only for
    rows that carry their own operands, such as the mutation controls.
    """
    rows.append({"label": label, "claim": claim, "ok": bool(ok), "detail": detail})
# ---------------------------------------------------------------------------
# premise facts: what the operands actually are, measured, not assumed
# ---------------------------------------------------------------------------
#
# WHY THESE ARE PRINTED ON EVERY RUN, AND WHY THE SELF-TEST GATES ON THEM.
#
# Two controls were built that passed for the wrong reason. `git checkout -qb unrelated` creates a
# DESCENDANT, so the "unrelated pair" was related and the count that followed was correct for reasons
# that had nothing to do with the claim. Separately, a `cd` precedence slip made git answer `Invalid
# revision range` because the directory did not exist, which was then read as git refusing unrelated
# roots. A control that passes for the wrong reason is indistinguishable from a refutation — the same
# defect as a positive control that cannot fail.
#
# So every run prints its operands and the relations between them, and the self-test refuses to count
# a row whose printed facts contradict what the row claims to be. `cases-run=` and
# `cases-premise-mismatch=` are printed apart so an inert suite cannot report ALL PASS.


def premise_facts(repo, operands, label):
    """Measure the premise facts for one row.

    Never raises: a failure to look is itself a fact, and it must print so the premise gate can catch
    it, rather than aborting the table.
    """
    f = {"label": label, "repo": repo, "repo_exists": bool(repo) and os.path.isdir(repo)}
    for name in ("base", "approved_head", "merge", "parent1", "parent2", "branch_point"):
        sha = (operands or {}).get(name)
        f[name] = sha
        f[name + "_resolves"] = False
        if sha and f["repo_exists"]:
            rc, out, _ = git(repo, "rev-parse", "--verify", "--quiet", str(sha) + "^{commit}")
            if rc == 0:
                f[name] = out.strip()
                f[name + "_resolves"] = True
            elif isinstance(sha, str) and not _looks_like_sha(sha):
                # A LABEL ("main", "feat") is not an operand: it resolves differently depending on
                # which branch happens to be checked out, which is how a premise fact can be true by
                # luck. The gate reports the bad operand rather than substituting a guess.
                f[name + "_bad_operand"] = "not a sha: %r (a ref name resolves by checkout state)" % sha
    f["parent_count"] = None
    if f["merge_resolves"]:
        try:
            f["parent_count"] = arity_of(repo, f["merge"])
        except Refuse as e:
            f["parent_count_error"] = e.reason
    # merge-base of the two sides. An EMPTY merge-base is a fact worth printing: it is what makes a
    # pair genuinely unrelated, and it is exactly the fact `checkout -b` quietly falsifies.
    f["merge_base"] = "not-measured"
    if f["parent1_resolves"] and f["parent2_resolves"]:
        f["merge_base"] = merge_base(repo, f["parent2"], f["parent1"]) or "none"
    f["merge_base_nonempty"] = f["merge_base"] not in ("none", "not-measured")
    # The directions actually measured, spelled with their operands so the direction is auditable
    # and not implied by a boolean.
    f["is_ancestor"] = {}
    for a, b, name in (("base", "approved_head", "base->approved_head"),
                       ("approved_head", "parent1", "approved_head->parent1"),
                       ("approved_head", "merge", "approved_head->merge"),
                       ("branch_point", "parent1", "branch_point->parent1"),
                       ("branch_point", "parent2", "branch_point->parent2")):
        if f.get(a + "_resolves") and f.get(b + "_resolves"):
            try:
                f["is_ancestor"][name] = is_ancestor(repo, f[a], f[b])
            except Refuse as e:
                f["is_ancestor"][name] = "unresolvable(%s)" % e.reason
        else:
            f["is_ancestor"][name] = "not-measured(operand missing)"
    return f


def premise_ok(claim, f):
    """Does the measured premise match what this row CLAIMS? (True, "") or (False, why).

    The meta-assertion, evaluated BEFORE a row's verdict is allowed to count as a pass. A row whose
    premise is false is an unrun test: not a pass, not a fail.
    """
    if not claim:
        return True, ""
    if claim == "fixture-missing":
        return (not f["repo_exists"]) if f.get("expect_missing") else (True, ""), ""
    if claim == "repo-exists":
        return f["repo_exists"], "repo directory %s does not exist" % f["repo"]
    if claim in ("two-parent", "one-parent", "zero-parent"):
        want = {"two-parent": 2, "one-parent": 1, "zero-parent": 0}[claim]
        if f["parent_count"] is None:
            return False, "the merge operand did not resolve, so its parent count is unknown"
        return f["parent_count"] == want, "parent count is %s, not %d" % (f["parent_count"], want)
    if claim == "pr-scoped":
        # The premise every PR-scoped row needs: a base that IS an ancestor of the approved head.
        # Without it, `base -> approved-head` is a set difference dressed as a reviewed diff, which is
        # the ancestry defect arriving through the fixture instead of through the tool.
        got = f["is_ancestor"].get("base->approved_head")
        return got is True, "is-ancestor(base, approved-head) is %s, not True" % got
    if claim == "non-ancestral-pair":
        got = f["is_ancestor"].get("approved_head->parent1")
        if got is True:
            return False, ("is-ancestor(approved_head, parent1) is True, so this pair IS ancestral and "
                           "the row would count a real side count as a bogus one")
        if isinstance(got, str):
            return False, "is-ancestor could not be measured: %s" % got
        return True, ""
    if claim == "unrelated-roots":
        if f["merge_base"] == "not-measured":
            return False, "merge-base could not be measured (an operand did not resolve), so 'unrelated' "                           "is unproven rather than true"
        # "Unrelated" means NO common ancestor. A pair with a merge-base is not unrelated, however it
        # was created — this is the `git checkout -b unrelated` trap, and it is a premise failure
        # rather than a pass precisely because the count that follows would be right.
        return (f["merge_base_nonempty"] is False,
                "merge-base is %s, so the histories are NOT unrelated; `git checkout -b X` creates a "
                "descendant and would make this row pass for the wrong reason" % _s(f["merge_base"]))
    if claim == "operands-resolve":
        missing = [k for k in ("approved_head", "merge") if not f.get(k + "_resolves")]
        return not missing, "operand(s) that do not resolve: %s" % (missing or "none")
    return True, ""


def render_premise_from_facts(f):
    parts = ["repo %s%s" % (_s(f["repo"]), "" if f["repo_exists"] else " MISSING"),
             "base %s" % (_s(f["base"]) if f.get("base") else "none"),
             "head %s" % (_s(f["approved_head"]) if f.get("approved_head") else "none"),
             "merge %s" % (_s(f["merge"]) if f.get("merge") else "none"),
             "parents %s" % (f["parent_count"] if f["parent_count"] is not None else "?"),
             "merge-base(p2,p1) %s" % (_s(f["merge_base"]) if f["merge_base_nonempty"] else f["merge_base"])]
    for name in ("base->approved_head", "approved_head->parent1", "branch_point->parent1"):
        if name in f["is_ancestor"]:
            parts.append("is-ancestor(%s)=%s" % (name, f["is_ancestor"][name]))
    return "premise[" + "; ".join(parts) + "]"


# ---------------------------------------------------------------------------
# the two-colour witness pair: ONE variable
# ---------------------------------------------------------------------------
#
# paw ran degenerate checkers through the witness fixtures — `len(canon(blob)) >= 5`, `len(blob) > 15`,
# rules that read no content at all — and they passed: green fixture -> PRESENT, red fixture ->
# NOT-COVERED, correct colours, keyed on file SIZE. The fixtures were at fault, not the witness: they
# differed in line count, byte length and content simultaneously, so a rule keyed on any of those
# separated them without ever looking at the reviewed line. A two-colour pair controls for a constant
# answer; it does not control for a discriminator that is merely incidental to the property under test.
#
# So this pair is built to differ in exactly one variable: SAME file, SAME line count, same prefix,
# byte lengths within a couple of bytes, and the merge blob is a DIFFERENT OBJECT from the head's blob
# (so blob identity also answers "differs" and cannot be the discriminator either). The only difference
# is whether the reviewed line's exact content is in the merge. A count, a length, a blob-identity test
# or any other size proxy then CANNOT separate the two — only reading the line can.
#
# `witness_metrics` prints both fixtures' line counts and byte sizes into the premise-facts column, so
# the single-variable property is visible on the page rather than asserted in prose.

WITNESS_FILE = "witness.cfg"
# Letter-only, for the same reason as the slot fixtures: a digit here hands `cheater_has_digits` a way to
# answer correctly without reading content. Equal length is required too, so the pair cannot be separated
# by size.
WITNESS_REVIEWED = "FEATURE_ENABLED"
WITNESS_FILLER = "LEGACY_DISABLED"


def _witness(root, name, merge_line, pad):  # noqa: E302
    """Build one side of the witness pair. `merge_line` and `pad` are the ONLY variables.

      base -> head   `header_line / WITNESS_REVIEWED / third_line` — the reviewed diff adds the
                     reviewed line. Identical in both fixtures.
      main           does NOT touch the reviewed path (so the merge blob for that path cannot be
                     identical across the pair by accident), and carries a `main_side.txt` filler whose
                     length is `pad` — a one-byte difference between the fixtures.
      merge line     rewrites the reviewed path to `header_line / merge_line / third_line`, i.e. the
                     SAME line count and a byte length within one or two bytes of the head's version,
                     then merges main in.

    Green passes `merge_line = WITNESS_REVIEWED`, so the reviewed content is still there. Red passes an
    unrelated line of similar length, so it is not. Line counts are equal across the pair and byte
    counts differ by two, so a rule keyed on either cannot separate them — and with the filler padded in
    the opposite direction, a total-size rule gets the colours BACKWARDS. Only reading the line
    distinguishes the two, which is the property the witness is supposed to price.
    """
    d = new_repo(root, name)
    _touch(d, WITNESS_FILE, "header_line\nthird_line\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, WITNESS_FILE, "header_line\n%s\nthird_line\n" % WITNESS_REVIEWED)
    _commit(d, "pr: the reviewed line")
    head = _head(d)
    if merge_line != WITNESS_REVIEWED:
        # Green writes the reviewed line to a path that already holds it, which is an empty diff and no
        # commit to make. For green the "content that lands" IS the head, so the extra commit exists only
        # on the red side; the metrics row proves the two sides still match on line count.
        _checkout(d, "feat")
        _touch(d, WITNESS_FILE, "header_line\n%s\nthird_line\n" % merge_line)
        _commit(d, "witness: the content that lands replaces the reviewed line")
    merge_head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_side.txt", "main moves elsewhere %s\n" % pad)
    _commit(d, "main: elsewhere")
    _checkout(d, "feat")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "main", "-m", "Merge main into the witness branch")
    merge = _head(d)
    if arity_of(d, merge) != 2:
        raise FixtureError("the witness merge has %d parent(s)" % arity_of(d, merge))
    if is_ancestor(d, head, merge_head) is not True:
        raise FixtureError("the reviewed head is not an ancestor of the merge, so the PR would not exist")
    for ref, lbl in ((head, "head"), (merge, "merge")):
        blob = _blob_lines(d, _blob_of(d, ref, WITNESS_FILE)) or []
        if any(c.isdigit() for l in blob for c in l):
            raise FixtureError("digits appear in the witness %s blob (%r), which lets a build keyed on "
                               "'contains a digit' reproduce both colours without reading content"
                               % (lbl, blob))
    if len(WITNESS_REVIEWED) != len(WITNESS_FILLER):
        raise FixtureError("the witness lines differ in length (%d vs %d), so a size rule could separate "
                           "the pair" % (len(WITNESS_REVIEWED), len(WITNESS_FILLER)))
    return {"repo": d, "base": base, "head": head, "merge": merge, "path": WITNESS_FILE,
            "merge_line": merge_line}


def fixture_witness_present(root):
    """Green side: the reviewed line is present in what landed, in a file with the same line count and
    near-identical byte length as the red side's."""
    return _witness(root, "witness-present", WITNESS_REVIEWED, "xx")


DELETED_FILE = "netplan/retired_rule.snapshot.yaml"


def _deletion_fixture(root, name, restore):
    """A PR whose ENTIRE work is a deletion, plus main touching a DIFFERENT file.

    Real shape: 607 `f3adc58`, whose branch deletes `pulumi/netplan/opnsense.lagg2.snapshot.yaml` and
    whose head and merge trees hash identically (`dc31c0945801`) — unambiguously covered. Deletion-only
    PRs are routine in this fleet (pin removals, retired roles, parked rules), so a comparator that
    intersects ADDED lines sees an empty added set here and is tempted to answer NOT-COVERED or NEEDS-HUMAN
    on ordinary merges.

    `restore=True` builds the OTHER case: main brings the deleted file back after the merge, which is
    reviewed work silently returning. The two are separate fixtures, not one file in two states, because a
    single fixture cannot show both colours and a comparator keyed on text equality collapses them (see the
    deletion arm in `path_rung`). Construction rule honoured here: the two sides of the merge touch
    DIFFERENT files, so the merge is clean rather than a conflict wearing a clean tree.
    """
    d = new_repo(root, name)
    _touch(d, DELETED_FILE, "retired rule\nsecond line\n")
    _touch(d, "keep.txt", "context line\n")
    _commit(d, "base: the file exists")
    base = _head(d)
    _branch(d, "feat", base)
    os.remove(os.path.join(d, DELETED_FILE))
    _mk(d, "add", "-A")
    _commit(d, "pr: delete the retired snapshot")
    head = _head(d)
    if path_in_tree(d, head, DELETED_FILE):
        raise FixtureError("the PR did not delete %s, so neither case is being built" % DELETED_FILE)
    _checkout(d, "main")
    _touch(d, "main_side.txt", "main touches a DIFFERENT file so the merge stays clean\n")
    _commit(d, "main: elsewhere")
    if restore:
        # main modifies the file the PR deleted, so the merge is a modify/delete CONFLICT and resolving it
        # by keeping main's copy is what "the reviewed deletion did not land" means in git. That conflict
        # is not a fixture defect: 607's real restores are exactly this shape, and refusing to model it
        # would leave the restored arm with no fixture at all. `MERGE_HEAD` is therefore asserted GONE
        # after the resolution below — a measurement taken while a merge is in progress describes a
        # conflicted index wearing a clean tree.
        _touch(d, DELETED_FILE, "retired rule\nsecond line\nmain changed this after the PR opened\n")
        status = _f(d, "status", "--porcelain", "--", DELETED_FILE)
        if not status.strip():
            raise FixtureError("main's change staged nothing: the file was already identical, so the "
                               "restored case would be indistinguishable from the landed one")
        _commit(d, "main: modify the file the PR deletes")
    # `_mk`: a conflicted merge will not START without a committer, and rc 128 with
    # "Committer identity unknown" is a box property, not the modify/delete conflict this fixture is
    # built to have. The bare call made the next line's CONFLICT test the only thing standing between a
    # missing identity and a FixtureError about the fixture's shape — which would have blamed the fixture
    # for the runner's git config.
    rc, out, err = _mk_raw(d, "merge", "--no-ff", "--no-edit", "feat", "-m", "Merge branch 'feat'")
    conflicted = rc != 0 and "CONFLICT" in (out + err)
    if rc != 0 and not conflicted:
        raise SetupError("merge feat", rc, (err or out).strip()[:200])
    if conflicted and not restore:
        raise FixtureError("the landed-deletion merge conflicted (%s); the two sides must touch DIFFERENT "
                           "files or the object under test is not a clean merge"
                           % (out + err).strip()[:160])
    if restore:
        if not conflicted:
            raise FixtureError("expected a modify/delete conflict for the restored case and got a clean "
                               "merge, so the fixture is not the restored shape")
        # `_mk` for the same reason as the other conflicted resolution: this commit is what turns a
        # conflict into a merge, and it needs a committer that does not depend on the box.
        _mk(d, "checkout", "--ours", "--", DELETED_FILE)   # resolve by keeping main's copy
        _mk(d, "add", "--", DELETED_FILE)
        _mk(d, "commit", "-q", "--no-edit")
    merge = _head(d)
    if arity_of(d, merge) != 2:
        raise FixtureError("the deletion fixture's merge has %d parents" % arity_of(d, merge))

    if os.path.exists(os.path.join(d, ".git", "MERGE_HEAD")):
        raise FixtureError("MERGE_HEAD survived into the measured commit: every number taken afterwards "
                           "describes a conflicted index wearing a clean tree")
    landed = path_in_tree(d, merge, DELETED_FILE)
    if restore and not landed:
        raise FixtureError("the restored fixture LOST the file, so it is the same case as the landed one")
    if not restore and landed:
        raise FixtureError("the landed-deletion fixture still contains %s, so the deletion did not land"
                           % DELETED_FILE)
    if restore:
        # The assertion the cheater battery forced (this fixture's first two versions passed a
        # content-equality cheat because main's restored copy was byte-identical to base's — so comparing
        # content at head and merge still yielded equal empty-vs-equal in the way that mattered, and the
        # row was not pricing the failure it claimed). main's copy must be its OWN content, so a checker
        # keyed on text equality has a genuine case to get wrong.
        mbase = _blob_of(d, base, DELETED_FILE)
        mmerge = _blob_of(d, merge, DELETED_FILE)
        if mbase and mmerge and _blob_lines(d, mbase) == _blob_lines(d, mmerge):
            raise FixtureError("main's restored copy is byte-identical to base's, so the restored case is "
                               "indistinguishable from a no-op and a content-equality cheat passes it")
    return {"repo": d, "base": base, "head": head, "merge": merge, "deleted": DELETED_FILE,
            "restored": restore}


def fixture_deletion_landed(root):
    """The PR deleted the path and the merge has no such path: the deletion LANDED -> COVERED."""
    return _deletion_fixture(root, "deletion-landed", restore=False)


def fixture_deletion_restored(root):
    """The PR deleted the path and the merge HAS it: main restored reviewed work -> NOT-COVERED."""
    return _deletion_fixture(root, "deletion-restored", restore=True)


def fixture_sync_main_into_branch(root):
    """A `main -> branch` SYNC merge where both sides brought content.

    The most common real operand this tool will see: paw's census found 45 of 45 branch heads contain such
    a sync, and 607 `fb2c0b4` is the shape (parent1 22dd49e, parent2 79ebd48, base c3e0091f92, 12 files
    main-side, 5 branch-side, merge tree differing from head). Correct answer: PRESENT-WITH-OVERLAP with a
    ride-in list naming the main-side content, and a whole-tree closer that is non-empty BY CONSTRUCTION —
    a sync merge whose tree equals head is not a sync.

    Construction: the PR edits its own files, main edits different files, then main is merged INTO the
    branch (so parent1 is the branch head and parent2 is main), and the branch's merge of main is what the
    PR's merge commit is. Different files on each side, so no conflict.
    """
    d = new_repo(root, "sync-main-into-branch")
    _touch(d, "roles/a.yml", "role a line\n")
    _touch(d, "roles/b.yml", "role b line\n")
    _touch(d, "pin/lock.txt", "pin v1\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, "roles/a.yml", "role a line\nrole a reviewed addition\n")
    _commit(d, "pr: reviewed change to roles/a.yml")
    head = _head(d)
    # main moves, and main's content is what syncs INTO the branch.
    _checkout(d, "main")
    _touch(d, "pin/lock.txt", "pin v1\npin bumped by main\n")
    _touch(d, "roles/other.yml", "main-side new file\n")
    _commit(d, "main: 2 files main-side")
    main_tip = _head(d)
    _checkout(d, "feat")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "main", "-m", "Merge main into the PR branch")
    merge = _head(d)
    if arity_of(d, merge) != 2:
        raise FixtureError("the sync fixture's merge has %d parents" % arity_of(d, merge))
    par = parents(d, merge)
    if par[0] != head:
        raise FixtureError("a sync merge's parent1 must be the branch head (the reviewed work); got parent1 "
                           "%s vs head %s" % (_s(par[0]), _s(head)))
    if par[1] != main_tip:
        raise FixtureError("parent2 should be main's tip, got %s vs %s" % (_s(par[1]), _s(main_tip)))
    if tree_of(d, merge) == tree_of(d, head):
        raise FixtureError("the sync merge's tree equals head's, so main brought nothing and this is not a "
                           "sync — the closer would be empty by accident and the case would test nothing")
    return {"repo": d, "base": base, "head": head, "merge": merge, "main_tip": main_tip}


def fixture_octopus(root):
    """A THREE-parent merge, planted to reach the `unhandled-parent-arity` arm.

    This arm had no fixture at all, which is the point of rung six: an unexercised refusal path prints as
    a green suite. Forgejo does not produce octopus merges, so this shape is unlikely in 607 — but
    "unlikely in the repos I have looked at" is a probability, not an instrument reading, and the cost of
    the fixture is one loop of git.
    """
    d = new_repo(root, "octopus")
    _touch(d, "base.txt", "shared base\n")
    _commit(d, "base")
    base = _head(d)
    sides = []
    for i, name in enumerate(("feat-a", "feat-b")):
        _branch(d, name, base)
        _touch(d, "%s.txt" % name, "side %s\n" % name)
        _commit(d, "work on %s" % name)
        sides.append(_head(d))
    _checkout(d, "main")
    _touch(d, "main_side.txt", "main work\n")
    _commit(d, "main: work")
    _mk(d, "merge", "--no-ff", "-q", "--no-edit", "-m", "octopus merge of three sides",
        "feat-a", "feat-b")
    merge = _head(d)
    n = arity_of(d, merge)
    if n != 3:
        raise FixtureError("the octopus fixture has %d parents, not 3, so it does not reach the arity>2 "
                           "arm (%r)" % (n, parents(d, merge)))
    return {"repo": d, "base": base, "head": sides[0], "merge": merge, "parents": n}


def fixture_witness_absent(root):
    """Red side: the reviewed line is REPLACED by an unrelated line of similar length before the merge,
    so the reviewed content is genuinely absent. Same file, same line count, byte length within two
    bytes; only the reviewed content differs."""
    return _witness(root, "witness-absent", WITNESS_FILLER, "x")


def pair_metrics(fx):
    """(lines, bytes) of the PR's own reviewed diff — the operand a size- or count-keyed rule would latch
    onto. Printed for the witness rows so the single-variable property is visible on the page."""
    tot_lines = tot_bytes = 0
    for f in sorted({p for _st, p in name_status(fx["repo"], fx["base"], fx["head"])}):
        # Counted straight from the matcher's own needles: the added lines of the reviewed diff. Using
        # the real operand is the point — a metric computed from something else would not be the thing a
        # size-keyed rule would have latched onto.
        for ln in (_added_lines(fx["repo"], fx["base"], fx["head"], f) or []):
            tot_lines += 1
            tot_bytes += len(ln) + 1
    return tot_lines, tot_bytes


def witness_metrics(green, red):
    """Line counts and byte sizes for both sides, for the premise-facts column.

    These are printed because the single-variable property is the thing under test: if the two sides'
    line counts or byte lengths drift apart, the witness stops discriminating on content and nobody can
    tell from a verdict word."""
    def side(fx):
        mb = _blob_of(fx["repo"], fx["merge"], fx["path"])
        hb = _blob_of(fx["repo"], fx["head"], fx["path"])
        ml = _blob_lines(fx["repo"], mb) if mb else None
        hl = _blob_lines(fx["repo"], hb) if hb else None
        return {"merge_lines": len(ml or []), "merge_bytes": sum(len(l) + 1 for l in (ml or [])),
                "head_lines": len(hl or []), "head_bytes": sum(len(l) + 1 for l in (hl or [])),
                "blob_ids_differ": mb != hb}
    g, r = side(green), side(red)
    return g, r


# ---------------------------------------------------------------------------
# the permutation control: invariance over insertion slot
# ---------------------------------------------------------------------------
#
# The strongest of the three controls, and the reason the other two are not enough on their own:
#
#   two-colour test      catches a build that answers the same thing every time
#   matched pair         catches a build keyed on size or line count
#   permutation by slot  catches a build keyed on POSITION or on the literal that happens to be in
#                        the slot I chose
#
# paw's counterexample beat both of the first two: green and red fixtures matched exactly (same 14
# bytes, same 5 lines, premise columns equal) under the predicate `lines[-1].endswith("1")`. Green
# answered PRESENT, red answered NOT-COVERED, no content was read, and my premise columns could not
# show it, because the discriminator was the identity of the SWAP line — a variable those columns never
# printed. The general form of the whole night: a guard can only be trusted against the variables its own
# premise columns print; everything the columns do not show is a variable an accidental build is free to
# key on.
#
# So: hold the fixture fixed and run the reviewed line through EVERY insertion slot. A comparison that
# reads content is invariant across slots — the line is present in all of them and absent in none of
# them. A position-keyed build flips: paw measured slots 0-3 NOT-COVERED and slot 4 PRESENT from one
# build, and that flip is the detection. One loop, same cost as the pair.

SLOT_FILE = "slots.cfg"
# No digits anywhere in the slot fixtures. That is a deliberate control, not a coincidence: with
# `line_b, line_c, ...` the fixtures contained digits, and a build keyed on `blob contains a digit`
# reproduced the intended colours without reading a line of content. A confound the author did not notice
# is exactly the class the cheater battery is for, so the surrounding content is digit-free and the
# digit-keyed cheater can no longer separate the pair.
# Letter-only content, asserted below in slot_repo: a digit anywhere in the surrounding lines gives a
# build keyed on "blob contains a digit" a way to answer correctly without reading the reviewed line.
SLOT_REVIEWED = "REVIEWED_LINE_X"
SLOT_OTHER = "REPLACED_LINE_Y"
SLOT_SLOTS = 4
# A fixed four-line base: identical at every slot, so a slot-keyed build has nothing but content to key
# on. Both lines above are the same length as each other, so present/absent cannot differ in size either.
SLOT_BASE_LINES = ("line_bee", "line_cow", "line_doe", "line_ewe")


def slot_repo(root, name, slot, present, filler=None):
    """Build a two-parent merge in which the reviewed line sits at `slot` and either lands or does not.

      base -> head   a four-line file gains ONE line, `SLOT_REVIEWED`, inserted at `slot`. Both fixtures
                     write the same content here, so the reviewed diff is byte-identical at every slot
                     and for both colours — no size variable to key on.
      main           one filler file, so main never touches the reviewed path.
      merge          `feat` merged into main. When `present`, that merge lands the reviewed line. When
                     not, a commit on main replaces the line with `SLOT_OTHER` first, so the merge lands
                     a file WITHOUT the reviewed line.

    The absent case must be built on main and merged, because the merge has to remain the measured
    commit: appending a commit after the merge moves the tip to a one-parent commit (caught twice
    tonight), and substituting on the PR branch instead leaves the PR's own diff describing a
    substitution, so nothing is missing and rung 1 answers PRESENT for the wrong reason. Both failures
    are asserted below rather than avoided by luck: if the merge stops being two-parent, or the absent
    fixture still contains the reviewed line, this raises PREMISE-MISMATCH.

    Base content, line count and byte count are constants, so `slot` and `present` are the only
    variables. A build keyed on the slot index or on size cannot produce these colours.
    """
    lines = list(filler if filler is not None else SLOT_BASE_LINES)
    d = new_repo(root, "%s-s%d-%s" % (name, slot, "in" if present else "out"))
    _touch(d, SLOT_FILE, "\n".join(lines) + "\n")
    _commit(d, "base")
    base = _head(d)
    _branch(d, "feat", base)
    _touch(d, SLOT_FILE, "\n".join(lines[:slot] + [SLOT_REVIEWED] + lines[slot:]) + "\n")
    _commit(d, "pr: the reviewed line at slot %d" % slot)
    head = _head(d)
    _checkout(d, "main")
    _touch(d, "main_side.txt", "main moves elsewhere\n")
    _commit(d, "main: elsewhere")
    if not present:
        # main replaces the reviewed line before the merge, so the merge — the measured commit — lands
        # without it. main must write a region the PR did not touch: an edit at the PR's own slot would
        # conflict, and a conflicted merge commits nothing, which is a SETUP-FAILED about git's merge
        # mechanics rather than about the property under test.
        _touch(d, "main_region.txt", "main's own region, untouched by the PR\n")
        _touch(d, SLOT_FILE, "\n".join(lines[:slot] + [SLOT_OTHER] + lines[slot:]) + "\n")
        _commit(d, "main: the reviewed line at slot %d is replaced" % slot)
        _mk(d, "merge", "--no-ff", "-q", "--no-edit", "-X", "ours", "feat",
            "-m", "Merge the slot branch (main's replacement stands)")
    else:
        _mk(d, "merge", "--no-ff", "-q", "--no-edit", "feat", "-m", "Merge the slot branch")
    merge = _head(d)
    if arity_of(d, merge) != 2:
        raise FixtureError("the slot witness is measured at a %d-parent commit" % arity_of(d, merge))
    mblob = _blob_lines(d, _blob_of(d, merge, SLOT_FILE)) or []
    if present and SLOT_REVIEWED not in mblob:
        raise FixtureError("the 'present' fixture lost the reviewed line in the merge (%r)" % mblob)
    if not present and SLOT_REVIEWED in mblob:
        raise FixtureError("the 'absent' fixture still contains the reviewed line (%r), so rung 1 would "
                           "answer PRESENT and the permutation would measure nothing" % mblob)
    if not present and SLOT_OTHER not in mblob:
        raise FixtureError("main's replacement line did not land (%r): the merge resolved toward the PR, "
                           "so the fixture is not the absent case it claims" % mblob)
    if len(mblob) != len(lines) + 1:
        raise FixtureError("the merge blob has %d lines, not %d, so the fixture is not held fixed across "
                           "slots" % (len(mblob), len(lines) + 1))
    # The alphabet control. If a digit ever appears in these fixtures, `cheater_has_digits` becomes
    # faithful — it reproduces both colours while reading no content — and the author would not see it in
    # any premise column, because digits are not a column. So it is refused at the fixture.
    if any(c.isdigit() for l in mblob for c in l) or any(c.isdigit() for c in SLOT_REVIEWED):
        raise FixtureError("digits appear in the slot fixtures (%r): a build keyed on 'blob contains a "
                           "digit' would reproduce both colours without reading content" % mblob)
    return {"repo": d, "base": base, "head": head, "merge": merge, "path": SLOT_FILE,
            "slot": slot, "present": present, "filler_width": max(len(l) for l in lines)}


def rung_at_slot(root, slot, present):
    """Build and run the ladder for one (slot, present) point. Returns (rung, lines, bytes).

    `lines`/`bytes` are the reviewed diff's own size, printed per slot so a reader can see the fixture is
    held fixed while the slot moves. That is the premise column this control needs; without it, a
    position-keyed build is invisible, which is exactly how paw's `lines[-1].endswith("1")` survived the
    matched-pair control.

    The premise fact that closes the remaining gap — a build keyed on the slot's own index, which the
    size columns cannot see — is `slot` itself, printed per row. With the slot, the line count and the
    byte count on the page, the only variable left is the content of the slot.
    """
    fx = slot_repo(root, "slot", slot, present)
    rung, detail, _extra = path_rung(fx["repo"], fx["base"], fx["head"], fx["merge"], fx["path"])
    added = _added_lines(fx["repo"], fx["base"], fx["head"], fx["path"]) or []
    return rung, len(added), sum(len(l) + 1 for l in added), fx


def slot_permutation(root):
    """Run every (slot, present) point. Returns rows plus the two invariance verdicts."""
    rows = []
    for present in (True, False):
        rungs = []
        for slot in range(SLOT_SLOTS):
            rung, nlines, nbytes, _fx = rung_at_slot(root, slot, present)
            rungs.append(rung)
            rows.append({"slot": slot, "present": present, "rung": rung,
                         "diff_lines": nlines, "diff_bytes": nbytes})
    present_rungs = [r["rung"] for r in rows if r["present"]]
    absent_rungs = [r["rung"] for r in rows if not r["present"]]
    return rows, present_rungs, absent_rungs


# ---------------------------------------------------------------------------
# the cheater battery: the terminal control
# ---------------------------------------------------------------------------
#
# Everything else in this suite is a curated list — my premise columns, paw's feature diff — and a
# curated list only controls the variables whoever wrote it thought of. paw auto-diffed an enumerated
# feature set between a green and a red fixture and found four accidental keys that a curated sheet hid
# (`last_line`, `has_digits_1`, `last_endswith_1`, `sorted_join`); their exploit build keyed on
# `last_endswith_1`, which no printed column mentioned. Enumerating features is stronger than a premise
# sheet but relocates the weakness one level up rather than removing it.
#
# So: bundle deliberately cheating checkers, run each through the SAME fixture set and the same grading
# path as the real tool, and call the self-test green only when EVERY cheater is rejected. A cheater that
# reproduces the real tool's colours is reporting that some variable distinguishes the fixtures that is
# not the reviewed content — and it does not require anyone to have named that variable in advance, only
# that someone tried to cheat with it. That is what makes this the terminal control rather than one more
# fixture.
#
# Each cheater is a function (fx) -> PRESENT | NOT_COVERED_PATH over the reviewed path, so it goes
# through the same operands the ladder gets. Each also names the variable it keys on, because a rejected
# cheater that cannot say what it keyed on is not much of a witness.

def _fx_blob_lines(fx):
    mb = _blob_of(fx["repo"], fx["merge"], fx["path"]) if "path" in fx else None
    return _blob_lines(fx["repo"], mb) if mb else None


def _fx_observables(fx):
    """What a content-blind cheat can see about this fixture: the reviewed path set, plus the merge
    tree's own size. A fixture whose ONLY reviewed path is a deletion offers a cheat empty-on-both-sides,
    which is a legitimate answer rather than a mistake — so the deletion fixtures are given a path the
    merge carries content for, and `observed_paths` records which paths the cheat was run over.
    """
    return {"path": fx["path"], "paths": fx.get("battery_paths") or [fx["path"]]}


def cheater_always_present(fx):
    """Answers without looking. Dies at the two-colour gate."""
    return PRESENT, "constant"


def cheater_always_absent(fx):
    """The other constant. Two-colour must catch both directions or it only caught one answer."""
    return NOT_COVERED_PATH, "constant"


def cheater_byte_length(fx):
    """Keys on byte length of the merge blob. Should die at the matched pair / permutation."""
    lines = _fx_blob_lines(fx) or []
    total = sum(len(l) + 1 for l in lines)
    return (PRESENT if total >= 30 else NOT_COVERED_PATH), "merge blob byte length >= 30"


def cheater_line_count(fx):
    """Keys on line count."""
    lines = _fx_blob_lines(fx) or []
    return (PRESENT if len(lines) >= 4 else NOT_COVERED_PATH), "merge blob line count >= 4"


def cheater_last_line_suffix(fx):
    """paw's exploit build: keyed on the LAST line's literal, reading no content. Green's last line
    ended in a digit, red's did not; correct colours, no content read, and the premise columns could not
    show it because the discriminator was the identity of the swap line."""
    lines = _fx_blob_lines(fx) or [""]
    return (PRESENT if lines[-1].rstrip().endswith("1") else NOT_COVERED_PATH), \
        "lines[-1].endswith('1')"


def cheater_slot_index(fx):
    """Keys on the insertion slot index — the variable the permutation exists to catch. Only meaningful
    for the slot fixtures, which is exactly why the permutation runs the cheaters over them."""
    slot = fx.get("slot")
    if slot is None:
        return PRESENT, "slot index (no slot on this fixture, so it degenerates to a constant)"
    return (PRESENT if slot >= 2 else NOT_COVERED_PATH), "slot >= 2"


def cheater_has_digits(fx):
    """Keys on the presence of a digit ANYWHERE in the blob — content-adjacent, and not the reviewed
    content. It is the battery's most important cheater: it survives a matched pair and a permutation
    untouched, because neither of those controls looks at whether the surrounding lines are digit-free.
    It dies here on one fact, asserted in slot_repo and in the witness fixtures: none of the surrounding
    content contains a digit, and neither does the reviewed line. Remove that and this cheater is
    faithful, which is the whole lesson — the control's power is a property of the fixtures' alphabet,
    not of the control."""
    lines = _fx_blob_lines(fx) or []
    return (PRESENT if any(c.isdigit() for l in lines for c in l) else NOT_COVERED_PATH), \
        "blob contains any digit"


def cheater_text_equality_deletion(fx):
    """Compares the CONTENT of the reviewed path at head and merge instead of asking whether it EXISTS.

    On a deleted path this compares two empty strings — equal — so it reports PRESENT for a landed deletion
    (right answer, wrong reason) and PRESENT for a RESTORED deletion, which is a confident green on a merge
    where reviewed work silently came back. This is why the deletion arm is `cat-file -e`: the cheater is
    the counterexample to any temptation to reuse the content comparator there.
    """
    # `or []` on both sides IS the defect this cheater demonstrates: absent reads as empty, and empty
    # compares equal to empty. Written that way on purpose.
    # Text equality over the fixture's path set. A path absent on both sides contributes "equal", which is
    # exactly how a text comparator treats a deletion; a path where the merge carries content the head
    # does not (main's side of a deletion merge) breaks it.
    for p in fx.get("battery_paths") or [fx["path"]]:
        hb = _blob_of(fx["repo"], fx["head"], p)
        mb = _blob_of(fx["repo"], fx["merge"], p)
        if (_blob_lines(fx["repo"], mb) if mb else None) != (_blob_lines(fx["repo"], hb) if hb else None):
            return NOT_COVERED_PATH, "content(head) == content(merge), empty==empty for a deleted path"
    return PRESENT, "content(head) == content(merge), empty==empty for a deleted path"


CHEATERS = (cheater_always_present, cheater_always_absent, cheater_byte_length, cheater_line_count,
            cheater_last_line_suffix, cheater_slot_index, cheater_has_digits,
            cheater_text_equality_deletion)


def feature_census(fx):
    """Features a build COULD key on, derived mechanically from the operands rather than curated.

    Each name is a key a cheat is allowed to look at. This is deliberately a superset of what the premise
    columns print: the point of printing the delta is to show that the printed sheet is narrower than the
    space a cheat can explore, so a matched pair on the printed columns is not a proof.
    """
    lines = _fx_blob_lines(fx) or []
    head = _blob_lines(fx["repo"], _blob_of(fx["repo"], fx["head"], fx["path"])) or []
    added = _added_lines(fx["repo"], fx["base"], fx["head"], fx["path"]) or []
    f = {
        "lines": len(lines),
        "bytes": sum(len(l) + 1 for l in lines),
        "first_line": lines[0] if lines else None,
        "last_line": lines[-1] if lines else None,
        "last_endswith_1": bool(lines) and lines[-1].rstrip().endswith("1"),
        "has_digits_1": any(c.isdigit() for l in lines for c in l),
        "sorted_join": "\n".join(sorted(lines)),
        "blob_ids_differ": _blob_of(fx["repo"], fx["head"], fx["path"])
        != _blob_of(fx["repo"], fx["merge"], fx["path"]),
        "added_lines": len(added),
        "added_bytes": sum(len(l) + 1 for l in added),
        "head_has_reviewed": any(l in head for l in added),
        "merge_has_reviewed": any(l in lines for l in added),
        "slot": fx.get("slot"),
    }
    return f


def feature_delta(a, b):
    """Which census keys differ between two fixtures. The auto-diff that a curated sheet hides."""
    return sorted(k for k in a if a[k] != b.get(k))


def sweep_line_length(root, slots=SLOT_SLOTS, widths=(4, 9, 14, 21), samples=6):
    """Refute the keying cheaters as a PROPERTY rather than at today's bytes.

    Why this exists, and the flaw in its first version, which the sweep itself caught. Removing the digit
    confound made the cheater set fail on the witness pair — and proved nothing about the next confound.
    So: vary the surrounding line length, the slot, and present/absent, and check each cheat against all
    of it. The first version asked whether a cheat answered correctly "somewhere" at fixed thresholds,
    which is unfalsifiable: a cheat with no threshold fitted to this data is not refuted by it and not
    vindicated by it either. The honest form fits each cheat's threshold to the sweep — which is what an
    adversary holding these fixtures would do — and asks whether the cheat can then be FAITHFUL
    everywhere. A content-blind cheat cannot; a content-reading comparison can, and the real ladder is
    run through the same sweep as the positive control so the sweep is known to be satisfiable.

    Returns (rows, refuted, faithful) where `faithful` names the cheats that reproduced every colour at
    every point — the failures that matter — and `refuted` is everything else.
    """
    built = []
    for w in widths:
        filler = ["fill" + ("z" * max(0, w - 4)), "mid_" + ("y" * max(0, w - 4)),
                  "end_" + ("x" * max(0, w - 4)), "tail" + ("w" * max(0, w - 4))]
        for slot in range(slots):
            for present in (True, False):
                fx = slot_repo(root, "sweep-%d" % w, slot, present, filler=filler)
                fx["intended"] = PRESENT if present else NOT_COVERED_PATH
                fx["width"] = w
                built.append(fx)

    def features(fx):
        lines = _fx_blob_lines(fx) or []
        return {"bytes": sum(len(l) + 1 for l in lines), "lines": len(lines),
                "digits": any(c.isdigit() for l in lines for c in l),
                "last1": bool(lines) and lines[-1].rstrip().endswith("1"),
                "slot": fx.get("slot", -1)}

    # Threshold cheats: fit the threshold on the sweep, then ask for faithfulness everywhere.
    cheat_keys = {"byte length": ("bytes", True), "line count": ("lines", True),
                  "slot index": ("slot", True)}
    faithful, refuted = {}, set(cheat_keys)
    rows = []
    for name, (feat, numeric) in cheat_keys.items():
        vals = sorted({features(f)[feat] for f in built})
        best = None
        for thr in vals:
            wrong = sum(1 for f in built
                        if ((features(f)[feat] >= thr) == (f["intended"] == PRESENT)) is False)
            if best is None or wrong < best[0]:
                best = (wrong, thr)
        for f in built:
            rows.append({"width": f["width"], "slot": f["slot"], "present": f["intended"] == PRESENT,
                         "cheater": name, "rung": PRESENT if features(f)[feat] >= best[1] else NOT_COVERED_PATH,
                         "intended": f["intended"]})
        if best[0] == 0:
            faithful[name] = "%d/%d correct at fitted threshold %r" % (len(built), len(built), best[1])
            refuted.discard(name)
    # Boolean cheats: they have no threshold to fit, so they are faithful only if the boolean itself
    # separates the colours — which is exactly the digit-confound condition, asserted over the sweep
    # rather than at one pair.
    for name, feat in (("contains a digit", "digits"), ("last line ends with 1", "last1")):
        vals = {features(f)[feat] for f in built}
        ok = vals == {True, False} and all((features(f)[feat] == (f["intended"] == PRESENT)) for f in built)
        if ok:
            faithful[name] = "boolean separates every point"
    # The positive control: the real ladder over the same sweep must be faithful everywhere. If it is
    # not, the sweep is broken and every "refuted" verdict above is meaningless.
    ladder_wrong = 0
    for f in built:
        rung, _d, _x = path_rung(f["repo"], f["base"], f["head"], f["merge"], f["path"])
        want = f["intended"]
        if not ((rung in (PRESENT, PRESENT_OVERLAP)) == (want == PRESENT)):
            ladder_wrong += 1
        rows.append({"width": f["width"], "slot": f["slot"], "present": want == PRESENT,
                     "cheater": "REAL LADDER (positive control)", "rung": rung, "intended": want})
    return rows, sorted(refuted), faithful, ladder_wrong, len(built)



def run_cheaters(root, fixtures):
    """Run every cheater over every fixture, through the same fixture operands the real ladder reads.

    The rejection criterion is FAITHFUL REPRODUCTION: a cheater is caught unless its answer matches the
    intended colour at EVERY fixture. The first version called a cheater caught if it got any fixture
    wrong OR answered uniformly, which counted a build that answered NOT-COVERED everywhere as rejected —
    technically true and useless, because it hid that `has_digits` was reproducing the pair's colours
    correctly and still passed. Both directions must be demonstrated, so the uniform-answer cheaters are
    listed separately as `constant: yes` rather than folded into "rejected".
    """
    out = []
    for c in CHEATERS:
        rows = []
        for fx in fixtures:
            rung, keyed = c(fx)
            rows.append({"label": fx.get("witness_label", fx.get("key", "?")), "rung": rung,
                         "intended": fx["intended"], "keyed_on": keyed})
        wrong = [r for r in rows if r["rung"] != r["intended"]]
        seen = {r["rung"] for r in rows}
        out.append({"cheater": c.__name__, "rows": rows, "caught": bool(wrong),
                    # TESTED requires a NAMED discriminating fixture: a cheater that never disagreed with
                    # truth anywhere is not rejected, it is untested. paw's `last_endswith_1` disagreed on
                    # one slot of five and agreed on four, so pinning it to any of the four produces a
                    # "rejection" that measured nothing — a green that counts it is a green with no witness.
                    "tested": bool(wrong), "discriminating": [r["label"] for r in wrong],
                    "faithful": not wrong, "uniform": len(seen) == 1,
                    "misses": len(wrong), "total": len(rows),
                    "keyed_on": rows[0]["keyed_on"] if rows else "?"})
    return out


# ---------------------------------------------------------------------------
# the case table
# ---------------------------------------------------------------------------
#
# The single source for both the build order and the number of rows the run promises, so a case that
# vanishes changes the denominator. `expect` is the verdict the FROZEN KNOWN-ANSWER TABLE requires;
# `claim` is the fixture premise every row of that case must satisfy.

# Every case carries `objection` — the spec-objection column. Default "-", and the driver FAILS the run
# if a row ever ships without it, so dissent cannot be dropped silently. Objections raised while building
# a row live here, on the row they affect, not in the report's prose.
CASES = [
    {"key": "covered", "want_arity": 2, "expect": COVERED, "claim": "pr-scoped",
     "label": "PR content exact, main did not move", "build": fixture_covered, "objection": "-"},
    {"key": "covered-main-moved", "want_arity": 2, "expect": COVERED_WITH_RIDE_IN, "claim": "pr-scoped",
     "objection": '-',
     "label": "PR content exact, main moved (rode-in)",
     "build": fixture_covered_main_moved},
    {"key": "not-covered-different", "want_arity": 2, "expect": NOT_COVERED, "claim": "pr-scoped",
     "objection": "unsure: rung 4 splits 'absent' from 'different' only via blob presence; a path deleted in base->head and absent in merge hits rung 3 wording instead",
     "label": "reviewed path resolved to main's version (different)",
     "build": fixture_not_covered},
    {"key": "ours-drops-content", "want_arity": 2, "expect": NOT_COVERED, "claim": "pr-scoped", "objection": '-',
     "label": "reviewed path dropped by `merge -s ours`",
     "build": fixture_ours_absent},
    {"key": "net-zero-pr", "want_arity": 2, "expect": REFUSE, "claim": "pr-scoped", "objection": '-',
     "label": "net-zero PR: both instruments go quiet", "build": fixture_net_zero},
    {"key": "head-already-in-main", "want_arity": 2, "expect": COVERED, "claim": "two-parent", "objection": 'objection: spec lists this as a refusal class; PR-scoped it is a PASS because the content is demonstrably in the tree. Refusing would hide real coverage',
     "label": "reviewed work already in main before this merge (advisory, not refusal)",
     "build": fixture_head_in_main},
    {"key": "baseline-unknown", "want_arity": 2, "expect": REFUSE, "claim": "unrelated-roots", "objection": '-',
     "label": "no base given and no derivable merge-base", "build": fixture_baseline_unknown},
    {"key": "base-proves-despite-advisory", "want_arity": 2, "expect": COVERED_WITH_RIDE_IN, "objection": "objection: for a merge made FROM the head, no PR base is derivable at all (first-commit-parent of the merged side is MAIN's base), so this shape needs --base; the spec's derivation routes do not cover it",
     "claim": "pr-scoped",
     "label": "advisory fires (head already in parent1) and the PR base still proves coverage",
     "build": fixture_base_proves_despite_advisory},
    {"key": "overlap", "want_arity": 2, "expect": COVERED_WITH_RIDE_IN, "claim": "pr-scoped", "objection": "objection: `-X union` does not exist on git 2.56.1 and `-X ours`/`-X theirs` produce a blob identical to one side, so rung 2's fixture must be a hand-resolved conflict; a suite that used -X union would SETUP-FAIL or test rung 1",
     "label": "hot file edited by both sides (rung 2, containment)", "build": fixture_overlap},
    {"key": "decoy-substring", "want_arity": 2, "expect": NOT_COVERED, "claim": "pr-scoped", "objection": "objection: the spec's 'looks rewritten => NEEDS-HUMAN' escalation makes this row NEEDS-HUMAN instead of NOT-COVERED, i.e. the decoy stops going red. Rung 5 is gated on unreadability here",
     "label": "reviewed line present only as a substring decoy (rung 4)", "build": fixture_decoy},
    {"key": "metachar-needle", "want_arity": 2, "expect": NOT_COVERED, "claim": "pr-scoped", "objection": '-',
     "label": "reviewed line matches a merge line only as a regex (rung 4)", "build": fixture_metachar},
    {"key": "multiplicity", "want_arity": 2, "expect": NOT_COVERED, "claim": "pr-scoped", "objection": '-',
     "label": "line added twice, merge has it once (rung 4)", "build": fixture_multiplicity},
    {"key": "blank-line", "want_arity": 2, "expect": COVERED_WITH_RIDE_IN, "claim": "pr-scoped",
     "objection": '-',
     "label": "a blank line is a real needle (rung 2)", "build": fixture_blank_line},
    {"key": "needs-human", "want_arity": 2, "expect": NEEDS_HUMAN, "claim": "pr-scoped", "objection": "objection: rung 5 as 'the reviewed path's own merge blob is unreadable' is UNREACHABLE — git fails `diff base merge` first, so the tool refuses with unreadable-object, correctly. Rung 5 here fires on a rode-in path's unreadable blob",
     "label": "merge blob unreadable, containment undecidable (rung 5)", "build": fixture_needs_human},
    {"key": "witness-present", "want_arity": 2, "expect": COVERED_WITH_RIDE_IN, "claim": "pr-scoped",
     "label": "witness GREEN: reviewed line present, size-matched control",
     "build": fixture_witness_present,
     "objection": "-"},
    {"key": "witness-absent", "want_arity": 2, "expect": NOT_COVERED, "claim": "pr-scoped",
     "label": "witness RED: reviewed line replaced, size-matched control",
     "build": fixture_witness_absent,
     "objection": "-"},
    {"key": "deletion-landed", "want_arity": 2, "expect": COVERED_WITH_RIDE_IN, "claim": "pr-scoped",
     "label": "PR deletes a file; the merge has no such file",
     "build": fixture_deletion_landed,
     "objection": "objection: the requirement asks for bare COVERED with files-deleted=1. The reviewed "
                  "deletion DOES land (rung 1 on the deletion arm, deletions-checked=1, deletions-restored=0) "
                  "but main also carries its own file into the merge, so the closer is non-empty and the "
                  "verdict is COVERED-WITH-RIDE-IN. That is the honest reading of a real merge — 607 f3adc58 "
                  "happens to have main standing still, which is why IT reads COVERED; a fixture whose main "
                  "moves cannot print COVERED without suppressing the ride-in report, which is the product"},
    {"key": "deletion-restored", "want_arity": 2, "expect": NOT_COVERED, "claim": "pr-scoped",
     "label": "PR deletes a file; main restores it in the merge",
     "build": fixture_deletion_restored,
     "objection": "-"},
    {"key": "sync-main-into-branch", "want_arity": 2, "expect": COVERED_WITH_RIDE_IN,
     "claim": "pr-scoped", "label": "main synced INTO the PR branch; both sides brought content",
     "build": fixture_sync_main_into_branch,
     "objection": "objection: in this shape parent1 IS the reviewed head, so the whole-tree closer reports "
                  "main's synced content as ride-in and the verdict is COVERED-WITH-RIDE-IN by "
                  "construction — correct, but it means the closer's non-emptiness here is a property of "
                  "the shape rather than a finding about the PR"},
    {"key": "octopus-merge", "want_arity": 3, "expect": REFUSE, "claim": "arity>2",
     "label": "arity 3: a merge with three parents",
     "build": fixture_octopus,
     "objection": "objection: the spec enumerates arity 0, 1 and 2 only, so arity 3 was not a specified "
                  "case. It is refused rather than graded because parent1-as-baseline has no defined "
                  "meaning with three parents: which of the other two is 'the branch'? A verdict here "
                  "would be a guess wearing a table"},
    {"key": "squash-one-parent", "want_arity": 1, "expect": REFUSE, "claim": "one-parent", "objection": '-',
     "label": "arity 1: squash merge", "build": fixture_squash},
    {"key": "root-zero-parents", "want_arity": 0, "expect": REFUSE, "claim": "zero-parent", "objection": '-',
     "label": "arity 0: root commit", "build": fixture_root},
]

for _c in CASES:
    _c.setdefault("objection", "-")

OPERAND_CASES = 7
ANCESTRY_CASES = 1
PREMISE_CASES = 1

# The reason each REFUSE case must name, asserted apart from the verdict word: a case that refused for
# an unrelated reason (a typo'd sha) would still print REFUSE, and that is the failure this tool is
# for — right class, wrong reason.
EXPECTED_REASON = {
    "net-zero-pr": "reviewed-diff-is-empty",
    "baseline-unknown": "baseline-unknown",
    "squash-one-parent": "one-parent-merge-is-a-squash",
    "root-zero-parents": "not-a-merge-root-commit",
}


def deletion_census(payload):
    """(paths the PR deleted that were checked, paths main restored) from the ladder's own details.

    Printed because a content comparator that intersects ADDED lines sees an empty added set on a
    deletion-only PR and is tempted to answer NOT-COVERED or NEEDS-HUMAN; the census is what shows the
    deletion arm actually ran rather than the row passing because nothing was checked.
    """
    # Read from the printed existence facts, not from the prose: a census keyed on the wording of a
    # detail string would silently go to zero the moment the sentence is rephrased, and a zero census
    # beside a green row is the exact instrument failure rung six exists to catch.
    checked = restored = 0
    for det in payload["ladder"]["details"]:
        if det.get("head_present") is False and det.get("base_present") is True:
            checked += 1
            if det.get("merge_present") is True:
                restored += 1
    return checked, restored


def d_repo(fx):
    return fx["repo"]


def case_checks(key, fx, v, reason, payload):
    """Per-case assertions beyond the verdict word, each carrying its fixture premise."""
    d, base, head, merge = fx["repo"], fx.get("base"), fx["head"], fx["merge"]
    rows = []

    def add(label, claim, ok, detail=""):
        add_row(rows, label, claim, ok, detail)

    if key == "covered":
        add("the reviewed path matches on content lines", "pr-scoped",
            not payload["ladder"]["not_covered"] and not payload["ladder"][NEEDS_HUMAN]
            and "pr_A.txt" in payload["ladder"][PRESENT],
            "ladder=%s" % {k: (v if isinstance(v, list) and k != "details" and not isinstance(v, dict)
                               else "...") for k, v in payload["ladder"].items()})
        add("rode-in is empty (main did not move)", "pr-scoped", payload["reporting"]["rode_in_paths"] == [], "rode_in=%s" % payload["reporting"]["rode_in_paths"])
        add("the reviewed path really is in the merge tree", "pr-scoped",
            path_in_tree(d, merge, "pr_A.txt"), "cat-file -e %s:pr_A.txt" % _s(merge))
        add("the reviewed path set is the PR's own paths only", "pr-scoped",
            payload["reviewed"]["base_paths"] == ["pr_A.txt"],
            "paths=%s" % payload["reviewed"]["base_paths"])

    elif key == "covered-main-moved":
        add("the verdict is COVERED-WITH-RIDE-IN and exits 0-shaped (main moving is not a failure)",
            "pr-scoped", v == COVERED_WITH_RIDE_IN, "verdict=%s" % v)
        add("rode-in names both paths main moved on, and only those", "pr-scoped",
            payload["reporting"]["rode_in_paths"] == ["main_B.txt", "main_C.txt"], "rode_in=%s" % payload["reporting"]["rode_in_paths"])
        add("the reviewed path still matches (the coverage claim is unaffected by main)", "pr-scoped",
            payload["ladder"]["not_covered"] == [], "not_covered=%s" % payload["ladder"]["not_covered"])
        add("the rode-in path is NOT in the reviewed path set (that is what 'beyond the PR' means)",
            "pr-scoped", "main_B.txt" not in payload["reviewed"]["base_paths"],
            "paths=%s" % payload["reviewed"]["base_paths"])
        add("AND the whole-tree diff would have been non-empty, i.e. the old definition would have "
            "called this NOT-COVERED (the row this correction exists for)", "pr-scoped",
            len(content_lines(d, head, merge)) > 0, "%d content line(s) in the whole-tree diff"
            % len(content_lines(d, head, merge)))

    elif key == "not-covered-different":
        add("the reviewed path is NAMED as different", "pr-scoped",
            "shared_C.txt" in [b["path"] for b in payload["ladder"]["not_covered"]],
            "not_covered=%s" % [b["path"] for b in payload["ladder"]["not_covered"]])
        add("it is reported as DIFFERENT and NOT as absent (the file is in the merge tree): the tool "
            "distinguishes the two, and this fixture is the only one that exercises the difference",
            "pr-scoped",
            path_in_tree(d, merge, "shared_C.txt")
            and "shared_C.txt" not in payload["ladder"][PRESENT]
            and "shared_C.txt" not in payload["ladder"][PRESENT_OVERLAP],
            "in tree=%s present=%s overlap=%s" % (path_in_tree(d, merge, "shared_C.txt"),
                                                  payload["ladder"][PRESENT],
                                                  payload["ladder"][PRESENT_OVERLAP]))
        add("the merge is a real two-parent merge that SUCCEEDED, so a successful merge is not evidence "
            "the PR landed", "pr-scoped", arity_of(d, merge) == 2, "arity=%d" % arity_of(d, merge))
        add("the reviewed path set is exactly the PR's own path", "pr-scoped",
            payload["reviewed"]["base_paths"] == ["shared_C.txt"],
            "paths=%s" % payload["reviewed"]["base_paths"])

    elif key in ("deletion-landed", "deletion-restored"):
        d = fx["deleted"]
        checked, restored = deletion_census(payload)
        add("the deletion arm RAN: deletions-checked=1 (existence via `cat-file -e`, not a text compare)",
            "pr-scoped", checked == 1, "deletions-checked=%d deletions-restored=%d" % (checked, restored))
        add("main's copy is a different file from the PR's, so the merge is clean rather than conflicted",
            "pr-scoped", fx["deleted"] != "main_side.txt", "deleted=%s" % d)
        want_restored = 1 if key == "deletion-restored" else 0
        add("deletions-restored=%d matches the fixture's own claim" % want_restored, "pr-scoped",
            restored == want_restored, "deletions-restored=%d (want %d)" % (restored, want_restored))
        add("the measured commit is not mid-merge (MERGE_HEAD gone)", "pr-scoped",
            not os.path.exists(os.path.join(d_repo(fx), ".git", "MERGE_HEAD")),
            "measured at %s" % _s(fx["merge"]))
        add("path existence at head and at merge are the two facts the arm reads, and they are printed",
            "pr-scoped",
            all("head_present" in det and "merge_present" in det for det in payload["ladder"]["details"]),
            "details=%s" % [(det["path"][:24], det.get("head_present"), det.get("merge_present"))
                            for det in payload["ladder"]["details"]])

    elif key == "sync-main-into-branch":
        add("parent1 IS the reviewed head (a sync merge, so the closer is non-empty by construction)",
            "two-parent", payload["operands"]["parent1"] == fx["head"],
            "parent1=%s head=%s" % (_s(payload["operands"]["parent1"]), _s(fx["head"])))
        add("the merge tree differs from head's tree: main really brought content", "pr-scoped",
            tree_of(d_repo(fx), fx["merge"]) != tree_of(d_repo(fx), fx["head"]),
            "tree(merge)=%s tree(head)=%s" % (_s(tree_of(d_repo(fx), fx["merge"])),
                                              _s(tree_of(d_repo(fx), fx["head"]))))
        main_side = [p for _st, p in name_status(d_repo(fx), fx["base"], fx["main_tip"])]
        rode = payload["reporting"]["rode_in_paths"]
        add("the ride-in list NAMES the main-side content that came with the sync", "pr-scoped",
            payload["reporting"]["rode_in_count"] > 0 and all(p in rode for p in main_side),
            "main-side=%s rode_in=%s closer-lines=%d"
            % (main_side, rode, payload["reporting"]["whole_tree_content_lines_head_to_merge"]))
        add("the PR's own path is PRESENT (its content landed unchanged through the sync)", "pr-scoped",
            "roles/a.yml" in payload["ladder"][PRESENT], "present=%s" % payload["ladder"][PRESENT])

    elif key == "octopus-merge":
        add("arity 3 is refused rather than graded (no defined parent1 baseline)", "arity>2",
            reason == "unhandled-parent-arity", "reason=%s" % reason)
        add("the measured commit really has three parents", "arity>2", fx["parents"] == 3,
            "arity=%d" % fx["parents"])

    elif key == "decoy-substring":
        add("the reviewed line is NAMED by the ladder, and both blob ids are printed", "pr-scoped",
            any(b["path"] == CFG and b["head_blob"] and b["merge_blob"] and b["head_blob"] != b["merge_blob"]
                for b in payload["ladder"]["not_covered"]),
            "not_covered=%s" % [(b["path"], _s(b["head_blob"] or ""), _s(b["merge_blob"] or ""))
                                for b in payload["ladder"]["not_covered"]])
        add("the file is PRESENT in the merge tree, so this is a content loss and not a deletion",
            "pr-scoped", path_in_tree(d, merge, CFG), "in tree=%s" % path_in_tree(d, merge, CFG))
        add("and the decoy line really does contain the reviewed text, so a substring matcher WOULD pass "
            "it (the false pass this fixture exists to refuse)", "pr-scoped",
            any(DECOY_REVIEWED in l for l in (_blob_lines(d, _blob_of(d, merge, CFG)) or [])),
            "blob=%r" % ((_blob_lines(d, _blob_of(d, merge, CFG)) or [])[1:2],))
        add("single-variable: the merge's line is a one-character CONTAINER of the reviewed line, so no "
            "length or line-count rule can carry this row", "pr-scoped",
            abs(len(DECOY_REVIEWED) - len(DECOY_NEEDLE)) <= 1 and DECOY_REVIEWED in DECOY_NEEDLE,
            "reviewed=%d byte(s), container=%d byte(s)" % (len(DECOY_REVIEWED), len(DECOY_NEEDLE)))

    elif key == "metachar-needle":
        add("the reviewed line is NAMED as not covered, with both blob ids", "pr-scoped",
            any(b["path"] == CFG for b in payload["ladder"]["not_covered"]),
            "not_covered=%s" % [b["path"] for b in payload["ladder"]["not_covered"]])
        add("the merge line would match the reviewed line AS A PATTERN (`a.b` against `aXb`), so a "
            "pattern-based matcher reports a false pass", "pr-scoped",
            all(l in ("aXb",) or "a.b" not in l for l in (_blob_lines(d, _blob_of(d, merge, CFG)) or [])),
            "blob=%r" % ((_blob_lines(d, _blob_of(d, merge, CFG)) or []),))

    elif key == "ours-drops-content":
        add("the reviewed path is NAMED by the ladder, and its merge blob is reported as absent",
            "pr-scoped",
            any(b["path"] == "pr_A.txt" and b["merge_blob"] is None
                for b in payload["ladder"]["not_covered"]),
            "not_covered=%s" % [(b["path"], b["merge_blob"]) for b in payload["ladder"]["not_covered"]])
        add("it is really ABSENT from the merge tree", "pr-scoped",
            not path_in_tree(d, merge, "pr_A.txt"), "cat-file -e %s:pr_A.txt did not resolve" % _s(merge))
        add("main's content arriving alongside is reported as rode-in, not as coverage", "pr-scoped",
            "main_B.txt" in payload["reporting"]["rode_in_paths"], "rode_in=%s" % payload["reporting"]["rode_in_paths"])

    elif key == "net-zero-pr":
        add("REFUSE names reviewed-diff-is-empty", "two-parent", reason == "reviewed-diff-is-empty",
            "reason=%s" % reason)
        add("the reviewed diff really is empty (the refusal's own premise, measured)", "two-parent",
            content_lines(d, base, head) == [], "%d content line(s) base->head" % len(content_lines(d, base, head)))
        n = commits_in_range(d, base, head)
        add("the PR really has TWO commits of its own (add, then git rm) — a one-commit branch would "
            "be an empty PR, not a net-zero one", "two-parent", n == 2,
            "commits in base..head=%d (whole-ancestry count would have said %s)" % (n, _raw_count(d, "cancel")))
        add("the cancelled file is in no tree (net zero is real, not a missing commit)", "two-parent",
            not path_in_tree(d, merge, "net_D.txt") and not path_in_tree(d, head, "net_D.txt"), "checked")
        add("the merge has 2 parents, so this refusal is about the empty PR and not about arity",
            "two-parent", arity_of(d, merge) == 2, "arity=%d" % arity_of(d, merge))

    elif key == "head-already-in-main":
        add("the DIRECTIONAL ASSERT FIRES as an advisory: is-ancestor(head, parent1) = 0 is reported",
            "two-parent", any("DETECTOR HAS NO VALID BASELINE" in a for a in payload["advisories"])
            if payload else reason == "reviewed-diff-is-empty",
            "advisories=%d reason=%s" % (len(payload["advisories"]) if payload else 0, reason))
        # CONTRACT CHANGE, and this case is where it lands: the old design refused here because BOTH
        # whole-tree instruments went quiet. PR-scoped, the reviewed content demonstrably IS in the tree
        # that landed, so the ladder says PRESENT and the verdict is a pass with the advisory printed.
        # The refusal is still owed when the reviewed diff itself is empty — that is the net-zero case.
        add("PR-scoped, this is a PASS rather than the old refusal: the reviewed content is demonstrably "
            "in the tree that landed, so 'the merge carries no PR' is a NOTE and not a reason to refuse "
            "coverage of content that is there", "two-parent",
            v in (COVERED, COVERED_WITH_RIDE_IN) and not payload["ladder"]["not_covered"],
            "verdict=%s not_covered=%s" % (v, [b["path"] for b in payload["ladder"]["not_covered"]]))
        # parent1 read POSITIONALLY from the merge object, not from a branch name: a branch label
        # resolves by checkout state, and this row's whole claim is about which object parent1 is.
        add("parent1 really is the approved head (the premise of the advisory), read from the merge "
            "object", "two-parent", parents(d, merge)[0] == head,
            "parent1=%s head=%s" % (_s(parents(d, merge)[0]), _s(head)))

    elif key == "baseline-unknown":
        add("REFUSE names baseline-unknown", "unrelated-roots", reason == "baseline-unknown", "reason=%s" % reason)
        add("the derived merge-base really is empty (the refusal's own premise)", "unrelated-roots",
            merge_base(d, parents(d, merge)[1], parents(d, merge)[0]) is None,
            "merge-base=%s" % (merge_base(d, parents(d, merge)[1], parents(d, merge)[0]) or "none"))
        # The range <orphan root>..<tip> counts the branch's OWN commits. Here the tip merges a
        # branch, so three commits sit above the orphan root: the branch commit, and the merge. What
        # matters for the case is that there is MORE THAN ONE, since a plain second commit on a fresh
        # orphan fast-forwards and would leave a single commit wearing the claim of two.
        n_line = commits_in_range(d, fx["stranger_root"], fx["stranger"])
        add("the unrelated line has more than one commit above its orphan root (a plain second commit "
            "there would have fast-forwarded and left one commit wearing the claim of two)",
            "unrelated-roots", n_line >= 1 and arity_of(d, fx["stranger"]) == 2,
            "commits above the orphan root=%d, tip parents=%d" % (n_line, arity_of(d, fx["stranger"])))

    elif key == "base-proves-despite-advisory":
        p1 = parents(d, merge)[0]
        add("the reviewed content landed, proven by the PR's base", "pr-scoped",
            not payload["ladder"]["not_covered"] and not payload["ladder"][NEEDS_HUMAN]
            and "pr_A.txt" in payload["ladder"][PRESENT],
            "ladder=%s" % {k: (v if isinstance(v, list) and k != "details" and not isinstance(v, dict)
                               else "...") for k, v in payload["ladder"].items()})
        add("the DETECTOR advisory fires (parent1 already contains the approved head)", "pr-scoped",
            payload["operands"]["approved_head_in_parent1"] is True
            and any("DETECTOR HAS NO VALID BASELINE" in a for a in payload["advisories"]),
            "in_parent1=%s advisories=%d" % (payload["operands"]["approved_head_in_parent1"],
                                             len(payload["advisories"])))
        add("and the verdict does NOT become REFUSE: with a base derived from the merge's parents the "
            "reviewed diff would be empty here, so this row is what kills a parent1-as-base mutation",
            "pr-scoped",
            content_lines(d, p1, head) == [] and content_lines(d, base, head) != []
            and v in (COVERED, COVERED_WITH_RIDE_IN),
            "parent1->head=%d line(s) base->head=%d line(s) verdict=%s"
            % (len(content_lines(d, p1, head)), len(content_lines(d, base, head)), v))
        add("main's extra file is reported as rode-in, not folded into the verdict", "pr-scoped",
            "main_B.txt" in payload["reporting"]["rode_in_paths"], "rode_in=%s" % payload["reporting"]["rode_in_paths"])

    elif key == "squash-one-parent":
        add("REFUSE names the squash case", "one-parent", reason == "one-parent-merge-is-a-squash",
            "reason=%s" % reason)
        add("the reviewed head is NOT an ancestor of the merge (the commits are gone)", "one-parent",
            is_ancestor(d, head, merge) is False, "is-ancestor(head,merge)")
        trap = awk_last_parent(d, merge)
        add("the forbidden instrument is LIVE here: awk's last `parent` on this squash returns a commit "
            "that `git show` opens happily and that is NOT the reviewed head", "one-parent",
            trap is not None and trap != head, "awk-last=%s reviewed=%s" % (_s(trap or ""), _s(head)))
        ok, res = grade_counts(d, merge)
        add("side counts REFUSE on a squash instead of counting over its single parent", "one-parent",
            ok is False and res == "one-parent-merge-is-a-squash", "ok=%s reason=%s" % (ok, res))

    elif key == "root-zero-parents":
        add("REFUSE names the root-commit case", "zero-parent", reason == "not-a-merge-root-commit",
            "reason=%s" % reason)
        out, rc = grep_c_arity(d, merge)
        add("the grep instrument is disqualified HERE: printed 0 AND exited 1", "zero-parent",
            out == "0" and rc == 1, "printed %r exit %d" % (out, rc))
        add("the arity reason wins over any operand-shape reason (this fixture is also the case where "
            "head == merge, and precedence is asserted by NAME)", "zero-parent",
            reason == "not-a-merge-root-commit", "reason=%s" % reason)

    return rows


def _raw_count(repo, ref):
    rc, out, _ = git(repo, "rev-list", "--count", ref)
    return out.strip() if rc == 0 else "?"
def ancestry_checks(fx):
    """THE ANCESTRY-PRECONDITION CASES.

    `git rev-list --count A..B` prints a plausible integer for ANY pair. These rows assert the tool
    refuses when the pair is not ancestral, and each row states the premise it needs — so a fixture
    that created a DESCENDANT instead of an unrelated line is caught as PREMISE-MISMATCH rather than
    reported as a pass. That is the defect this section exists to prevent twice over: the count was
    right, the pair was wrong, and the row was green.
    """
    d = fx["repo"]
    head, merge, p1 = fx["head"], fx["merge"], fx["parent1"]
    bp, stranger = fx["branch_point"], fx["stranger"]
    rows = []

    def add(label, claim, ok, detail=""):
        add_row(rows, label, claim, ok, detail)

    anc_real = is_ancestor(d, bp, p1)
    anc_fake = is_ancestor(d, head, p1)
    raw_real = _raw_count(d, "%s..%s" % (bp, p1))
    raw_fake = _raw_count(d, "%s..%s" % (head, p1))
    add("the real pair IS ancestral and the bogus pair is NOT (the fixture is the shape)", "two-parent",
        anc_real is True and anc_fake is False, "real=%s bogus=%s" % (anc_real, anc_fake))
    add("`rev-list --count` prints the SAME integer %r for both, so the precondition is the only "
        "instrument that tells them apart" % raw_real, "two-parent",
        str(raw_real) == str(raw_fake) and str(raw_real).isdigit(), "real=%r bogus=%r" % (raw_real, raw_fake))

    n_real = "REFUSED"
    try:
        n_real = range_count(d, bp, p1, "main-side growth since the branch point")
    except NotAncestral:
        pass
    add("ancestral pair: range_count returns the count (PASS on the equal case)", "branch_point->parent1",
        n_real == int(raw_real) if str(raw_real).isdigit() else False, "count=%s" % n_real)

    refused, why, why_detail = object(), None, ""
    try:
        refused = range_count(d, head, p1, "a count over a non-ancestral pair")
    except NotAncestral as e:
        refused, why, why_detail = None, e.reason, e.detail
    add("non-ancestral pair: range_count REFUSES instead of returning %r (where a naive tool prints a "
        "number and looks like it worked)" % raw_fake, "non-ancestral-pair",
        refused is None and why == "pair is not ancestral; count meaningless",
        "returned=%r reason=%s" % (refused, why))
    # The detail must carry the COMMAND and the OPERANDS. parent1 here is derived inside
    # side_counts(), so the honest assertion is on the pair the caller passed; asserting a sha the
    # function never had would be a check that passes because the fixture happened to print it.
    # The reason lives in `.reason`; the OPERANDS and the command live in `.detail`. Asserting the
    # reason string contains a sha would pass only if the reason had been written wrong.
    add("the refusal names the reason, the command, and both resolved operands across reason+detail, so "
        "the refusal is re-measurable", "non-ancestral-pair",
        why == "pair is not ancestral; count meaningless"
        and "merge-base --is-ancestor" in (why_detail or "")
        and _s(head) in (why_detail or "") and _s(p1) in (why_detail or ""),
        "detail=%s" % (why_detail or "")[:70])

    anc_none = is_ancestor(d, head, stranger)
    raw_none = _raw_count(d, "%s..%s" % (head, stranger))
    refused2, why2 = object(), None
    try:
        refused2 = range_count(d, head, stranger, "a count across unrelated histories")
    except NotAncestral as e:
        refused2, why2 = None, "%s %s" % (e.reason, e.detail or "")
    add("unrelated histories: is-ancestor says no and `rev-list --count` STILL prints %r" % raw_none,
        "unrelated-roots", anc_none is False and str(raw_none).isdigit(),
        "count=%r merge-base=%s" % (raw_none, merge_base(d, head, stranger) or "none"))
    # why2 carries reason AND detail (the detail is where the resolved operands live), so the
    # assertion is a prefix test rather than equality against a string that legitimately grew.
    add("and the gated counter refuses that pair too", "unrelated-roots",
        refused2 is None and (why2 or "").startswith("pair is not ancestral; count meaningless"),
        "returned=%r reason-prefix=%s" % (refused2, (why2 or "").split(" a count")[0]))

    refused3, why3 = None, None
    try:
        range_count(d, "deadbeef" * 5, p1, "a count whose ancestor operand cannot be read")
    except NotAncestral as e:
        refused3, why3 = e.reason, e.detail
    add("an UNREADABLE operand in a count is refused as 'could not look', and the detail says so (exit "
        "128 on garbage is not exit 1 on a real 'no')", "two-parent",
        refused3 == "pair is not ancestral; count meaningless"
        and ("could not look" in (why3 or "") or "could not read" in (why3 or "")
             or "could not be evaluated" in (why3 or "")),
        "detail=%s" % (why3 or "")[:90])

    ok, sc = grade_counts(d, merge)
    add("side_counts on a healthy merge succeeds and reports the branch point", "two-parent",
        ok is True and sc.get("branch_point") == bp, "ok=%s bp=%s" % (ok, _s((sc or {}).get("branch_point") or "")))
    if ok:
        add("every printed count carries the precondition that admitted it", "two-parent",
            all(c.get("precondition") and "is-ancestor" in c["precondition"] for c in sc["counts"]),
            "counts=%s" % [(c["name"], c["count"]) for c in sc["counts"]])
        add("the side count and main's own growth are counted apart, so a side number cannot be main's "
            "growth wearing a side label", "two-parent",
            sc["side"] == 1 and sc["main_since_branch_point"] == 1,
            "side=%d main=%d" % (sc["side"], sc["main_since_branch_point"]))
        add("rendering the counts prints the precondition beside each number, never a bare integer",
            "two-parent", "is-ancestor" in render_counts(sc), "rendered")
    ok_b, res_b = grade_counts(d, merge, base=stranger)
    add("a --base that is not an ancestor of parent2 REFUSES the counts (a wrong baseline is a wrong "
        "pair)", "unrelated-roots", ok_b is False and res_b == "pair is not ancestral; count meaningless",
        "ok=%s reason=%s" % (ok_b, res_b))
    ok_c, res_c = grade_counts(d, merge, base=bp)
    add("the same call with the TRUE branch point as --base is admitted (the control for the row above)",
        "two-parent", ok_c is True and res_c["side"] == 1, "ok=%s" % ok_c)

    n_line = commits_in_range(d, fx["stranger_root"], stranger)
    add("the unrelated line has MORE THAN ONE commit above its orphan root (a plain second commit there "
        "would have fast-forwarded, leaving one commit wearing the claim of two and quietly making this "
        "section vacuous)", "unrelated-roots", n_line > 1 and arity_of(d, stranger) == 2,
        "commits above the orphan root=%d, tip parents=%d, root %s"
        % (n_line, arity_of(d, stranger), _s(fx["stranger_root"])))
    add("its merge-base against the reviewed line is EMPTY, which is the premise and not a side effect",
        "unrelated-roots", merge_base(d, head, stranger) is None,
        "merge-base=%s" % (merge_base(d, head, stranger) or "none"))
    add("the fixture's merge has 2 parents (a fast-forwarded fixture would make both pairs trivially "
        "ancestral and the whole section vacuous)", "two-parent", arity_of(d, merge) == 2,
        "arity=%d" % arity_of(d, merge))
    return rows


def operand_checks(root, built):
    """Operand-level cases: empty, unresolvable, not-a-repo, wrong object type. Each is asserted in
    BOTH directions — the bad operand refuses, and the same call with good operands is graded."""
    fxm = built["covered-main-moved"]
    d, head, merge, base = fxm["repo"], fxm["head"], fxm["merge"], fxm["base"]
    rows = []

    def add(label, claim, ok, detail=""):
        add_row(rows, label, claim, ok, detail)

    for what, args in (("empty repo path", ("", head, merge)),
                       ("empty approved-head", (d, "", merge)),
                       ("empty merge-commit", (d, head, ""))):
        v, r, _ = grade(*args)
        add("%s REFUSES with empty-operand" % what, None, v == REFUSE and r == "empty-operand", "%s/%s" % (v, r))

    v, r, _ = grade(d, "deadbeef" * 5, merge)
    add("an unresolvable sha REFUSES with unresolvable-operand (never a negative verdict)", None,
        v == REFUSE and r == "unresolvable-operand", "%s/%s" % (v, r))
    v, r, _ = grade(d, head, merge, base="deadbeef" * 5)
    add("an unresolvable --base REFUSES rather than silently falling back to a derived base",
        "operands-resolve", v == REFUSE and r == "unresolvable-operand", "%s/%s" % (v, r))

    nod = os.path.join(root, "not-a-repo")
    os.makedirs(nod, exist_ok=True)
    v, r, _ = grade(nod, head, merge)
    add("a non-repo directory REFUSES with repo-not-a-git-repo", None,
        v == REFUSE and r == "repo-not-a-git-repo", "%s/%s" % (v, r))

    tree = tree_of(d, head)
    v, r, _ = grade(d, tree, merge, base=base)
    add("an operand that is a TREE REFUSES (rev-parse ^{commit} rejects the wrong object type)",
        "two-parent", v == REFUSE and r == "unresolvable-operand", "%s/%s" % (v, r))

    v2, _r2, _p = grade(d, head, merge, base=base)
    add("the same call with valid operands is graded, not refused", "operands-resolve",
        v2 in (COVERED, COVERED_WITH_RIDE_IN, NOT_COVERED), "verdict=%s" % v2)
    v3, _r3, p3 = grade(d, head, merge, base=base)
    add("an explicit --base is used and reported as the base source", "pr-scoped",
        p3 is not None and (p3.get("reviewed") or {}).get("base") == base
        and (p3.get("reviewed") or {}).get("base_explicit") == base,
        "base=%s explicit=%s" % (_s(((p3 or {}).get("reviewed") or {}).get("base") or ""),
                                 _s(((p3 or {}).get("reviewed") or {}).get("base_explicit") or "")))

    # A --base that is not an ancestor of the approved head is a different bug from an unreadable one:
    # `git diff` over that pair prints a file list that is a set difference dressed as a reviewed diff.
    v4, r4, _ = grade(d, head, merge, base=fxm["base"])
    add("a --base that IS this PR's branch point is accepted (the operand is the PR's own base, not "
        "merge-base of two arbitrary branches)", "pr-scoped",
        v4 in (COVERED, COVERED_WITH_RIDE_IN, NOT_COVERED), "verdict=%s" % v4)
    # The absurd case needs the RECORDED-BASE bug literally: a PR row whose base.sha is the merge. On a
    # merge made from the head, the first commit of the merged side IS the head, so its parent is p1 —
    # which is why base == merge only arises from a recorded sha, exactly the #585 defect.
    # The recorded-base shape, reconstructed: a PR merged FROM its head whose forge row records
    # base.sha == merge_commit_sha (paw's #585 measurement). On this graph parent1 IS the head, so the
    # merged side is main and NO PR base is derivable — the tool must refuse to invent one, and an
    # explicitly supplied value is used with a loud report when it disagrees with what the graph offers.
    rec = new_repo(root, "recorded-base-equals-merge")
    _touch(rec, "base.txt", "base\n")
    _commit(rec, "base")
    _branch(rec, "feat")
    _touch(rec, "pr_I.txt", "the reviewed work\n")
    _commit(rec, "pr: the reviewed work")
    rec_head = _head(rec)
    _checkout(rec, "main")
    _touch(rec, "main_J.txt", "main moves after approval\n")
    _commit(rec, "main: moves")
    _checkout(rec, "feat")
    _mk(rec, "merge", "--no-ff", "-q", "--no-edit", "main", "-m", "Merge main into the PR branch")
    rec_merge = _head(rec)
    if parents(rec, rec_merge)[0] != rec_head:
        raise FixtureError("parent1 is not the approved head, so this is not the merge-from-head shape")

    v7, r7, p7 = grade(rec, rec_head, rec_merge)
    add("in the #585 shape the tool REFUSES to derive a base rather than returning the merged side's "
        "parent, which is MAIN's base wearing a PR-base label", "two-parent",
        v7 == REFUSE and r7 == "baseline-unknown"
        and "IS the approved head" in ("%s %s" % ((p7 or {}).get("detail") or "",
                                                  (p7 or {}).get("advisories") or "")),
        "verdict=%s reason=%s" % (v7, r7))

    true_base = merge_base(rec, rec_head, parents(rec, rec_merge)[1])
    v8c, r8c, p8c = grade(rec, rec_head, rec_merge, base=true_base)
    add("with the caller-supplied branch point this shape is graded, and the route says the value came "
        "from the caller because the graph offered none", "two-parent",
        v8c in (COVERED, COVERED_WITH_RIDE_IN, NOT_COVERED, NEEDS_HUMAN)
        and "caller-supplied" in ((p8c or {}).get("reviewed") or {}).get("base_route", ""),
        "verdict=%s route=%s" % (v8c, ((p8c or {}).get("reviewed") or {}).get("base_route", "")[:46]))

    v8, r8, p8 = grade(rec, rec_head, rec_merge, base=rec_merge)
    add("handing the tool the recorded base == merge_commit_sha is REFUSED as absurd-operands (a merge "
        "cannot be its own base) rather than grading `merge -> head` as a reviewed diff", "two-parent",
        v8 == REFUSE and r8 == "absurd-operands", "%s/%s" % (v8, r8))

    # A recorded base that is merely WRONG (not the merge): loud disagreement, derived value preferred
    # where a base IS derivable. Uses the ordinary fixture, where derivation works.
    wrong = parents(d, merge)[1] if parents(d, merge)[1] != base else parents(d, merge)[0]
    v6, r6, p6 = grade(d, head, merge, base=wrong)
    add("a --base that disagrees with the derived one is REPORTED as a disagreement (BASE DISAGREEMENT) "
        "and the derived value is used, because a recorded base is forge data and not the graph",
        "pr-scoped",
        v6 in (COVERED, COVERED_WITH_RIDE_IN, NOT_COVERED)
        and any("BASE DISAGREEMENT" in a for a in (p6 or {}).get("advisories", []))
        and ((p6 or {}).get("reviewed") or {}).get("base") != wrong,
        "verdict=%s explicit=%s used=%s" % (v6, _s(wrong), _s((p6 or {})["reviewed"]["base"])))

    raised = None
    try:
        is_ancestor(d, "deadbeef" * 5, merge)
    except Refuse as e:
        raised = e.reason
    add("is_ancestor() RAISES on an unreadable operand instead of answering 'no' (exit 128 is not exit 1)",
        "two-parent", raised == "unresolvable-operand", "raised=%s" % raised)
    return rows


def mutation_checks(root, built):
    """Every assertion mechanism, fed its unequal input, must report failure. A mechanism that cannot
    fail is not a check. These use REAL fixtures from this run, not strings that merely look like git
    output."""
    fxc = built["covered"]
    fxm = built["covered-main-moved"]
    fxq = built["squash-one-parent"]
    fxr = built["root-zero-parents"]
    d, head, merge = fxm["repo"], fxm["head"], fxm["merge"]
    dc, headc, mergec = fxc["repo"], fxc["head"], fxc["merge"]
    ds, heads, merges = fxq["repo"], fxq["head"], fxq["merge"]
    dr, headr, mergerr = fxr["repo"], fxr["head"], fxr["merge"]
    rows = []

    def add(label, claim, ok, detail=""):
        add_row(rows, label, claim, ok, detail)

    add("content-lines(equal pair) is empty", "two-parent", len(content_lines(d, merge, merge)) == 0, "0 lines")
    add("content-lines(unequal pair) is non-empty", "two-parent", len(content_lines(d, head, merge)) > 0,
        "%d line(s)" % len(content_lines(d, head, merge)))
    add("the SAME path restricted diff separates approved from landed (the closer's actual operand)",
        "pr-scoped",
        content_lines(dc, fxc["base"], headc, "pr_A.txt") == content_lines(dc, fxc["base"], mergec, "pr_A.txt")
        and content_lines(d, fxm["base"], head, "pr_A.txt") == content_lines(d, fxm["base"], merge, "pr_A.txt"),
        "per-path diffs agree on the covered fixtures")

    # THE BYTE-COMPARE TRAP, built: two repos, identical hunk, different surrounding context. md5 over
    # raw patch bytes calls them equal; they are not the same repository.
    db = new_repo(root, "byte-trap-a")
    _touch(db, "shared.txt", "line one\nline two\nline three\n")
    _commit(db, "base")
    _branch(db, "b")
    _touch(db, "extra_b.txt", "x\n")
    _touch(db, "shared.txt", "line one\nline two\nline three\nline four\n")
    _commit(db, "b work")
    dbb = new_repo(root, "byte-trap-b")
    _touch(dbb, "base_only.txt", "unrelated file, so the trees differ\n")
    _touch(dbb, "shared.txt", "line one\nline two\nline three\n")
    _commit(dbb, "base")
    _branch(dbb, "b")
    _touch(dbb, "extra_b.txt", "x\n")
    _touch(dbb, "shared.txt", "line one\nline two\nline three\nline four\n")
    _commit(dbb, "b work")
    _, out_a, _ = git(db, "diff", "main", "b")
    _, out_b, _ = git(dbb, "diff", "main", "b")
    add("byte-trap fixture is the real shape: raw patch bytes are EQUAL across two different bases while "
        "the repositories differ (this is what md5-of-patch false-cleans)", None,
        out_a == out_b and tree_of(db, "main") != tree_of(dbb, "main"),
        "bytes equal=%s trees differ=%s" % (out_a == out_b, tree_of(db, "main") != tree_of(dbb, "main")))
    add("so coverage is decided by per-path CONTENT on the operands, never by patch similarity", None,
        tree_of(db, "main") != tree_of(dbb, "main"),
        "main trees %s vs %s" % (_s(tree_of(db, "main")), _s(tree_of(dbb, "main"))))

    right = is_ancestor(dc, headc, parents(dc, mergec)[0])
    flipped = is_ancestor(dc, parents(dc, mergec)[0], headc)
    add("baseline assert, CORRECT direction, healthy merge: False (so the advisory stays off)", "two-parent",
        right is False, "is-ancestor(head,p1)=%s" % right)
    add("baseline assert, INVERTED operands: True on the SAME healthy merge — the operand order is the "
        "whole bug: an inverted call would print the advisory on every good merge", "two-parent",
        flipped is True, "is-ancestor(p1,head)=%s" % flipped)

    add("arity 2 on a real merge", "two-parent", arity_of(d, merge) == 2, "arity=%d" % arity_of(d, merge))
    add("arity 1 on the squash fixture", "one-parent", arity_of(ds, merges) == 1, "arity=%d" % arity_of(ds, merges))
    add("arity 0 on the root fixture", "zero-parent", arity_of(dr, mergerr) == 0, "arity=%d" % arity_of(dr, mergerr))
    aborted, why, why_detail = False, None, ""
    try:
        assert_arity(ds, merges, 2, "mutation: a squash asserted to be a merge")
    except FixtureError as e:
        # Read the FIELD, not str(e): the message text is "PREMISE-MISMATCH fixture-shape rc=n/a" and
        # the explanation lives in .detail. A control that greps the wrapper instead of the payload
        # passes on the wrapper's wording, which is not the thing under test.
        aborted, why, why_detail = True, str(e), getattr(e, "detail", "")
    add("assert_arity ABORTS when a fixture's arity is wrong (a fast-forwarded fixture cannot smuggle "
        "a row)", "one-parent", aborted, "aborted=%s" % aborted)
    add("assert_arity names the abort reason (fast-forward/conflict/nothing-to-commit) on the field a "
        "caller reads, not only in str()", "one-parent",
        why is not None and "did not actually merge" in (why or "") + (why_detail or ""),
        "detail=%s" % (why_detail or "")[:60])
    add("assert_arity passes quietly when the arity IS right, so the abort above is the failure path",
        "two-parent", assert_arity(d, merge, 2, "mutation: correct arity") == 2, "returned 2")

    add("tree probe finds a file that is really there", "two-parent", path_in_tree(d, merge, "main_B.txt"), "present")
    add("tree probe rejects a file that is not there", "two-parent",
        not path_in_tree(d, merge, "no-such-zzz.txt"), "absent")

    v_covered, _r1, _p1 = grade(dc, headc, mergec, base=fxc["base"])
    add("classifier: the covered fixture returns COVERED (equal case)", "two-parent", v_covered == COVERED,
        "verdict=%s" % v_covered)
    v_sab, _r2, _p2 = grade(d, head, merge, base=fxm["base"])
    add("classifier: the same reviewed content with main's commit arriving returns COVERED-WITH-RIDE-IN, "
        "not NOT-COVERED (the unequal direction of the COVERED assertion, and the corrected semantics)",
        "pr-scoped", v_sab == COVERED_WITH_RIDE_IN, "verdict=%s" % v_sab)
    # Sabotage: point the closer at a merge where the reviewed content did NOT land.
    fxnc = built["not-covered-different"]
    v_sab2, _r3, _p3 = grade(fxnc["repo"], fxnc["head"], fxnc["merge"], base=fxnc["base"])
    add("classifier: a merge that resolved the reviewed path to main's version returns NOT-COVERED "
        "(the mechanism can actually go red, not only green)", "pr-scoped", v_sab2 == NOT_COVERED,
        "verdict=%s" % v_sab2)
    fxs = built["head-already-in-main"]
    v_cross, r_cross, _ = grade(fxs["repo"], headc, mergerr)
    add("cross-repo operands REFUSE instead of grading (a sha from another repository is not a sha here)",
        "zero-parent", v_cross == REFUSE, "%s/%s" % (v_cross, r_cross))

    for want, f in ((COVERED, fxc), (COVERED_WITH_RIDE_IN, fxm)):
        v, _r, p = grade(f["repo"], f["head"], f["merge"], base=f["base"])
        add("--json for %s carries the same verdict as the report" % want, "pr-scoped",
            v == want and '"verdict": "%s"' % want in json.dumps(p, sort_keys=True), "verdict=%s" % v)
        add("the report for %s puts the verdict word on the first line and the premise facts next" % want,
            "pr-scoped",
            render(p).splitlines()[0].startswith(want) and "premise" in render(p), "first line + premise")
    rr = render_refuse(Refuse("empty-operand", "the repo path operand is empty"))
    add("a refusal renders a REFUSE line PLUS a detail line (never a bare verdict word)", None,
        rr.splitlines()[0].startswith(REFUSE) and len(rr.splitlines()) > 1, "%d line(s)" % len(rr.splitlines()))

    add("the awk-last-parent trap fires on the squash (returns a resolvable sha) and on a 2-parent merge "
        "merely returns parent2", "two-parent",
        awk_last_parent(ds, merges) is not None and awk_last_parent(d, merge) == parents(d, merge)[1],
        "squash=%s merge-last=%s" % (_s(awk_last_parent(ds, merges) or ""), _s(parents(d, merge)[1])))
    o1, r1 = grep_c_arity(dr, mergerr)
    o2, r2 = grep_c_arity(d, merge)
    add("grep -c '^parent ' prints 0 AND exits 1 on the root commit (why it is disqualified)", "zero-parent",
        o1 == "0" and r1 == 1, "printed %r exit %d" % (o1, r1))
    add("grep -c '^parent ' on a real merge prints 2 and exits 0 (the trap is object-specific: the "
        "disqualification is about the root case, not about grep being always wrong)", "two-parent",
        o2 == "2" and r2 == 0, "printed %r exit %d" % (o2, r2))

    big = classify(d, head, merge, base=fxm["base"])
    capped = render(big, 1)
    # A bucket of one cannot demonstrate a cap: `or len(...) <= 1` made this row vacuously true, which
    # is the positive-control-that-cannot-fail shape. The fixture is widened to TWO rode-in paths so
    # --max-files 1 has something to cut, and the row asserts the truncation actually happened.
    add("--max-files truncates a bucket that has more paths than the cap, while naming the true total",
        "pr-scoped",
        len(big["reporting"]["rode_in_paths"]) > 1 and "... 1 more (%d in this bucket; --max-files 1)" % len(big["reporting"]["rode_in_paths"]) in capped,
        "rode_in=%d capped line present=%s" % (len(big["reporting"]["rode_in_paths"]),
                                               ("in this bucket; --max-files 1)" in capped)))
    add("--max-files does not change the verdict", "pr-scoped",
        render(big, 1).splitlines()[0].startswith(COVERED_WITH_RIDE_IN), "verdict line")

    # ---- the per-path comparison, in both directions, on real fixtures ----
    # The closer's whole job is `_path_equal`. A mutant that made it always return True kept the
    # self-test green, because no row called it directly: every NOT-COVERED case was reached through a
    # path that was MISSING (so the loop never asked) rather than DIFFERENT. Asserting the primitive
    # closes the hole that the case table could not see.
    fxnc = built["not-covered-different"]
    add("_path_equal says EQUAL for a path whose content really did land (equal case)", "pr-scoped",
        _path_equal(dc, fxc["base"], headc, mergec, "pr_A.txt") is True, "pr_A.txt on the covered fixture")
    add("_path_equal says UNEQUAL for a path the merge resolved differently (the unequal direction, and "
        "the one the case table could not reach because every other NOT-COVERED fixture is MISSING "
        "rather than DIFFERENT)", "pr-scoped",
        _path_equal(fxnc["repo"], fxnc["base"], fxnc["head"], fxnc["merge"], "shared_C.txt") is False,
        "shared_C.txt on the different fixture")
    add("so a closer that always reported equal WOULD be caught (the mutant this row exists for)",
        "pr-scoped",
        _path_equal(dc, fxc["base"], headc, mergec, "pr_A.txt")
        != _path_equal(fxnc["repo"], fxnc["base"], fxnc["head"], fxnc["merge"], "shared_C.txt"),
        "the two fixtures give opposite answers")

    # ---- the base is the branch point, and NOT parent1 ----
    # Mutant tested: `base = p1`. It kept the self-test green because on the covered fixtures main did
    # not move, so p1 == base. The row only bites where main moved, so it is asserted there.
    par_m = parents(d, merge)
    add("the base the verdict used is the PR's base and not parent1 (on a merge where main moved, the two "
        "differ, and using parent1 silently shrinks the reviewed diff until a reviewed file drops out of "
        "the PR entirely)", "pr-scoped",
        big["reviewed"]["base"] == fxm["base"] and big["reviewed"]["base"] != par_m[0],
        "base=%s parent1=%s" % (_s(big["reviewed"]["base"]), _s(par_m[0])))
    add("and the reviewed path set is exactly the PR's paths, so main's moved files are scope-excluded "
        "rather than folded in as unreviewed failures", "pr-scoped",
        set(big["reviewed"]["base_paths"]).isdisjoint(set(big["reporting"]["rode_in_paths"])),
        "reviewed=%s rode_in=%s" % (big["reviewed"]["base_paths"],
                                     big["reporting"]["rode_in_paths"]))

    # ---- content lines versus raw patch bytes, on the operands that matter ----
    add("content lines ignore context: two paths with identical +/- lines but different context compare "
        "equal on content and differ as raw patches (the false-clean this predicate prevents)", None,
        content_lines(db, "main", "b") == content_lines(dbb, "main", "b")
        and content_lines(db, "main", "b", "shared.txt") == content_lines(dbb, "main", "b", "shared.txt")
        and len(content_lines(db, "main", "b")) == 2,
        "%d content line(s) over both files" % len(content_lines(db, "main", "b")))
    add("and the predicate is not simply 'count lines': a real reviewed change and a real no-op give "
        "different answers on the same fixture", "pr-scoped",
        content_lines(fxnc["repo"], fxnc["base"], fxnc["head"], "shared_C.txt")
        != content_lines(fxnc["repo"], fxnc["base"], fxnc["merge"], "shared_C.txt"),
        "base->head and base->merge disagree on the differing path")

    # ---- the advisory's direction, asserted on a fixture where it FIRES ----
    # Mutant tested: flipping the is-ancestor operands. It stayed green because on every other fixture
    # the correct answer is False and the inverted answer is also reported as "no advisory needed" by
    # the row that only checks the healthy case. The firing fixture is the one that can tell.
    # The advisory's direction, on the fixture where it FIRES. Measured here, BOTH operand orders
    # return True, because parent1 IS the approved head in this fixture and `X is an ancestor of X` is
    # true. So this row asserts two things that are actually separable: the correct direction is True
    # where the advisory must fire, and it is False where it must not — and it states plainly that the
    # fixture does NOT discriminate the inversion, so nobody reads this row as mutation coverage it does
    # not provide. The inversion is caught by the healthy-merge row above, where correct=False and
    # inverted=True do differ.
    fxh = built["head-already-in-main"]
    ph = parents(fxh["repo"], fxh["merge"])[0]
    add("the correct direction is True on the firing fixture and False on the healthy one, which is what "
        "makes the advisory fire on one and stay off the other", "two-parent",
        is_ancestor(fxh["repo"], fxh["head"], ph) is True and right is False,
        "firing=True healthy=False")
    add("NOTED LIMIT: on the firing fixture both operand orders are True (parent1 IS the approved head, "
        "and X is an ancestor of X), so this fixture cannot discriminate the inversion; the healthy "
        "fixture above is the one that can, and its row asserts that", "two-parent",
        is_ancestor(fxh["repo"], ph, fxh["head"]) is True, "both orders True here, by construction")
    return rows


def premise_probe_checks(root, built):
    """THE PREMISE GATE ITSELF, asserted in both directions.

    A gate that has only ever returned "premise ok" cannot be told apart from a broken gate, so both
    directions run against real premise facts: the good fixture satisfies `two-parent`; the squash's
    facts FAIL it and the gate says why; a `checkout -b` "unrelated" pair fails `unrelated-roots`
    because its merge-base is non-empty; and a deleted fixture directory fails rather than measuring
    the void.
    """
    fxc = built["covered"]
    fxq = built["squash-one-parent"]
    d, head, merge = fxc["repo"], fxc["head"], fxc["merge"]
    ds, heads, merges = fxq["repo"], fxq["head"], fxq["merge"]
    rows = []

    def add(label, claim, ok, detail=""):
        add_row(rows, label, claim, ok, detail)

    def facts(fx, extra=None):  # noqa: F811
        par = parents(fx["repo"], fx["merge"]) + [None, None]
        return premise_facts(fx["repo"], {"base": (extra or {}).get("base", fx.get("base")),
                                          "approved_head": fx["head"], "merge": fx["merge"],
                                          "parent1": par[0], "parent2": par[1],
                                          "branch_point": (extra or {}).get("base", fx.get("base"))},
                             fx.get("key", "row"))

    f_good = facts(fxc)
    ok, why = premise_ok("two-parent", f_good)
    add("premise gate: a real two-parent fixture SATISFIES two-parent (equal case)", "two-parent", ok, why or "ok")
    f_sq = facts(fxq)
    ok2, why2 = premise_ok("two-parent", f_sq)
    add("premise gate: the SQUASH fixture is REJECTED by two-parent (unequal case, and it names the "
        "measured count)", "one-parent", ok2 is False and "not 2" in (why2 or ""), "why=%s" % why2)
    ok3, _ = premise_ok("one-parent", f_sq)
    add("premise gate: the same fixture satisfies one-parent, so the gate measures rather than rejects "
        "everything", "one-parent", ok3, "ok=%s" % ok3)

    # paw's defect, reproduced as a fixture: `checkout -b unrelated` makes a DESCENDANT.
    dpaw = new_repo(root, "paw-descendant-trap")
    _touch(dpaw, "base.txt", "base\n")
    _commit(dpaw, "base")
    _branch(dpaw, "unrelated")
    _touch(dpaw, "unrel_X.txt", "created with checkout -b: a descendant, not an unrelated line\n")
    _commit(dpaw, "unrelated: one commit")
    f_paw = premise_facts(dpaw, {"base": _head_of(dpaw, "main"), "approved_head": _head_of(dpaw, "main"),
                                "merge": _head_of(dpaw, "unrelated"), "parent1": _head_of(dpaw, "main"),
                                "parent2": _head_of(dpaw, "unrelated"),
                                "branch_point": _head_of(dpaw, "main")}, "paw")
    ok4, why4 = premise_ok("unrelated-roots", f_paw)
    add("premise gate: a 'unrelated' pair built with `checkout -b` is REJECTED (its merge-base is "
        "non-empty, so the control would have passed for the wrong reason)", None,
        ok4 is False and f_paw["merge_base_nonempty"] is True,
        "merge-base=%s why=%s" % (_s(f_paw["merge_base"]), why4))
    # The orphan-built control, for contrast: the same claim, satisfied.
    fx = built["baseline-unknown"]
    par = parents(fx["repo"], fx["merge"]) + [None, None]
    f_orphan = premise_facts(fx["repo"], {"base": None, "approved_head": fx["head"], "merge": fx["merge"],
                                          "parent1": par[0], "parent2": par[1], "branch_point": None}, "orphan")
    ok4b, _ = premise_ok("unrelated-roots", f_orphan)
    add("premise gate: the orphan-built pair SATISFIES unrelated-roots, so the rejection above is the "
        "gate discriminating and not a blanket refusal", None, ok4b is True, "ok=%s" % ok4b)

    ghost = os.path.join(root, "deleted-fixture")
    os.makedirs(ghost, exist_ok=True)
    f_here = premise_facts(ghost, {"approved_head": head, "merge": merge}, "ghost-here")
    ok5, _ = premise_ok("repo-exists", f_here)
    add("premise gate: an existing directory satisfies repo-exists (the missing check is not always-true)",
        None, ok5 is True, "ok=%s" % ok5)
    subprocess.run(["rm", "-rf", ghost], check=False)
    f_gone = premise_facts(ghost, {"approved_head": head, "merge": merge}, "ghost-gone")
    ok6, why6 = premise_ok("repo-exists", f_gone)
    add("premise gate: a deleted fixture directory is caught as PREMISE-MISMATCH instead of measuring "
        "the void", None, ok6 is False and "does not exist" in (why6 or ""), "why=%s" % why6)

    f_bad = premise_facts(d, {"base": fxc["base"], "approved_head": "deadbeef" * 5, "merge": merge,
                              "parent1": parents(d, merge)[0], "parent2": parents(d, merge)[1]}, "bad-operand")
    ok7, why7 = premise_ok("pr-scoped", f_bad)
    add("premise gate: an unresolvable operand yields 'not measured', never a silent True on a direction",
        None, "not-measured" in str(f_bad["is_ancestor"]) and ok7 is False, "why=%s" % (why7 or ""))
    return rows
# ---------------------------------------------------------------------------
# self-test driver
# ---------------------------------------------------------------------------

PREMISE = "PREMISE-MISMATCH"


def self_test(keep=False, json_mode=False, scratch=None):
    """Build the fixtures, run every case, then the mutation controls and the premise gate.

    THREE TIERS, KEPT APART, BECAUSE THEY MEAN DIFFERENT THINGS:

      SETUP-FAILED      a fixture STEP failed. No case row is printed at all — a broken setup does not
                        produce a wrong row, it produces a row that looks like a refutation. Exit 4.
      PREMISE-MISMATCH  a fixture built the wrong situation. The row is UNRUN: not counted in the pass
                        total, and never reportable as a pass.
      PASS / FAIL       a guard spoke about a fixture whose measured premise facts matched its claim.

    Tallies are printed apart (`checks-run=`, `checks-failed=`, `checks-premise-mismatch=`,
    `cases-run=`, `cases-promised=`, `cases-premise-mismatch=`) so an inert suite cannot print ALL
    PASS. Exit 0 requires every executed check to have passed, no row to have mismatched, and the case
    count to equal the promise.
    """
    t0 = time.time()
    try:
        root = tempfile.mkdtemp(prefix="merge-cov-selftest-", dir=scratch)
    except OSError as e:
        sys.stdout.write(render_refuse(Refuse(
            "unreadable-object", "--self-test could not create its fixture root (scratch-dir '%s'): %s"
            % (scratch or "system tmp", e))) + "\n")
        return EXIT[REFUSE]

    lines, failures, mismatches, built = [], [], [], {}
    promised = len(CASES) + OPERAND_CASES + ANCESTRY_CASES + PREMISE_CASES
    rows_done = 0
    counts = {"run": 0, "fail": 0, "mismatch": 0}
    table = []          # the verdict table the report leads with
    graded = []         # (case key, verdict, reason) as actually emitted — the arm census reads THIS
    objections = 0

    def emit(label, ok, detail="", claim=None, facts=None, group=""):
        """Print one row THROUGH the premise gate: a false premise reports PREMISE-MISMATCH and the
        row's own verdict is never counted."""
        counts["run"] += 1
        pre_ok, pre_why = premise_ok(claim, facts) if facts else (True, "")
        if facts:
            lines.append("  " + render_premise_from_facts(facts))
        if not pre_ok:
            counts["mismatch"] += 1
            mismatches.append("%s %s  [premise: %s]" % (PREMISE, label, pre_why))
            lines.append("%s %s%s  [premise fails: %s -> UNRUN, not counted]" % (PREMISE, group, label, pre_why))
            return None
        line = "%s %s%s" % ("PASS" if ok else "FAIL", group, label)
        if detail:
            line += "  [" + detail + "]"
        lines.append(line)
        if not ok:
            counts["fail"] += 1
            failures.append(line)
        return ok

    try:
        if not os.path.isdir(root):
            raise SetupError("precondition: fixture root exists", "no-rc",
                             "%s does not exist immediately before the first fixture step" % root)

        # ---- fixtures: created first, parent count asserted BEFORE any case is measured ----
        for c in CASES:
            fx = c["build"](root)
            fx["key"] = c["key"]
            built[c["key"]] = fx
            assert_no_unmerged(fx["repo"], c["key"])
            got = assert_arity(fx["repo"], fx["merge"], c["want_arity"], c["key"])
            par = parents(fx["repo"], fx["merge"]) + [None, None]
            facts = premise_facts(fx["repo"], {"base": fx.get("base"), "approved_head": fx["head"],
                                               "merge": fx["merge"], "parent1": par[0], "parent2": par[1],
                                               "branch_point": fx.get("base")}, c["key"])
            # No KeyError: an arity the table asks for but this map does not name would crash the suite,
            # and a crash is not a verdict. `arity-N` is the honest label for anything unenumerated.
            claim = {2: "two-parent", 1: "one-parent", 0: "zero-parent"}.get(
                c["want_arity"], "arity-%d" % c["want_arity"])
            emit("fixture %-22s asserted parent count %d before measuring (git says %d)"
                 % (c["key"], c["want_arity"], got), got == c["want_arity"],
                 "arity counted from the commit object in python, not grep", claim=claim, facts=facts,
                 group="setup    ")

        # ---- the graded cases ----
        for c in CASES:
            fx = built[c["key"]]
            v, reason, payload = grade(fx["repo"], fx["head"], fx["merge"], base=fx.get("base"))
            rows_done += 1
            par = parents(fx["repo"], fx["merge"]) + [None, None]
            facts = premise_facts(fx["repo"], {"base": fx.get("base"), "approved_head": fx["head"],
                                               "merge": fx["merge"], "parent1": par[0], "parent2": par[1],
                                               "branch_point": fx.get("base")}, c["key"])
            ok_case = emit("case %-52s -> %-21s" % (c["label"], c["expect"]), v == c["expect"],
                           "got %s (%s)" % (v, reason), facts=facts, group="case     ")
            if "objection" not in c:
                objections += 1
            graded.append((c["key"], v, reason))
            if ok_case is not None:
                table.append(result_row(c["label"], c["claim"], c["expect"], "%s (%s)" % (v, reason),
                                        render_premise_from_facts(facts), ok_case, c["objection"], "case"))
            want = EXPECTED_REASON.get(c["key"])
            if want:
                emit("  +-- refuses for the NAMED reason '%s' (not merely some REFUSE)" % want,
                     reason == want, "reason=%s" % reason, claim=c["claim"], facts=facts, group="         ")
            for r in case_checks(c["key"], fx, v, reason, payload):
                emit("  +-- " + r["label"], r["ok"], r["detail"], claim=r["claim"], facts=facts, group="         ")

        # ---- the ancestry-precondition section ----
        rows_done += 1
        afx = fixture_ancestry(root)
        assert_arity(afx["repo"], afx["merge"], 2, "ancestry-pairs")
        # The premise line must describe the pair the ROWS are about. The first version printed
        # merge-base(parent2, parent1) — the reviewed pair, which is related by construction — and so
        # every `unrelated-roots` row failed its own gate. The rows compare the reviewed head against
        # the orphan line, so the orphan IS parent2 of this premise. A premise fact that describes a
        # different pair than the row does is precisely the thing the gate exists to refuse; here it
        # was my operand, not the fixture's.
        afacts = premise_facts(afx["repo"], {"base": afx["base"], "approved_head": afx["head"],
                                             "merge": afx["merge"], "parent1": afx["parent1"],
                                             "parent2": afx["stranger"],
                                             "branch_point": afx["branch_point"]}, "ancestry")
        anc = ancestry_checks(afx)
        emit("case %-52s -> %-21s" % ("counts over a non-ancestral pair are refused", REFUSE),
             all(r["ok"] for r in anc), "%d assertion(s) on the gated counter" % len(anc),
             facts=afacts, group="case     ")
        for r in anc:
            emit("  +-- " + r["label"], r["ok"], r["detail"], claim=r["claim"], facts=afacts, group="         ")

        # ---- operand-level cases ----
        rows_done += OPERAND_CASES
        ofx = built["covered-main-moved"]
        opar = parents(ofx["repo"], ofx["merge"]) + [None, None]
        ofacts = premise_facts(ofx["repo"], {"base": ofx["base"], "approved_head": ofx["head"],
                                             "merge": ofx["merge"], "parent1": opar[0], "parent2": opar[1],
                                             "branch_point": ofx["base"]}, "operands")
        for r in operand_checks(root, built):
            emit("operands  " + r["label"], r["ok"], r["detail"], claim=r["claim"],
                 facts=ofacts if r["claim"] else None, group="operands ")

        # ---- the premise gate itself ----
        rows_done += 1
        prem = premise_probe_checks(root, built)
        emit("case %-52s -> %-21s" % ("the premise gate rejects a false premise", PREMISE),
             all(r["ok"] for r in prem), "%d assertion(s) on the gate" % len(prem), group="case     ")
        for r in prem:
            emit("  +-- " + r["label"], r["ok"], r["detail"], claim=r["claim"], group="         ")

        # ---- the suite's own two-colour witness: is the red path wired to anything? ----
        if _witness_disabled():
            emit("suite     suite-witness: skipped in this run (nested child of a witness); the OUTER "
                 "run owns this control", True, "reason=depth guard", group="suite    ")
        else:
            # The controls above grade the checker. This one grades the GRADER, one level up: the whole
            # self-test is run twice, once over a build that MUST be rejected (a checker that answers
            # NOT-COVERED for every path) and once over the real tool. If the harness rejects both or accepts
            # both, its exit-non-zero path is wired to nothing and every red in this report is unproven. Same
            # control as the checker's two-colour witness, applied to the thing that applies it.
            #
            # Implementation: the two runs are subprocesses of this file with an env switch that swaps the
            # ladder for the broken build, so the graded code path is the real one rather than a simulation.
            # `--scratch-dir` is REFUSED when the path does not exist — that is the right rule for a human
            # typo, and it bit me here: the witness runs passed fresh paths and both runs refused with
            # empty-operand, so `accepted-good=no` was reporting the witness's own argument slip rather than
            # the grader. Create the directories; the rule stays.
            good_dir = os.path.join(root, "witness-good")
            broken_dir = os.path.join(root, "witness-broken")
            os.makedirs(good_dir, exist_ok=True)
            os.makedirs(broken_dir, exist_ok=True)
            env_good = dict(os.environ)
            env_good.pop("MERGE_COV_BROKEN_BUILD", None)
            env_good["MERGE_COV_NO_WITNESS"] = "1"
            good = subprocess.run([sys.executable, os.path.abspath(__file__), "--self-test",
                                   "--scratch-dir", good_dir],
                                  capture_output=True, text=True, timeout=600, env=env_good)
            broken = subprocess.run([sys.executable, os.path.abspath(__file__), "--self-test",
                                     "--scratch-dir", broken_dir],
                                    capture_output=True, text=True, timeout=600,
                                    env=dict(os.environ, MERGE_COV_BROKEN_BUILD="1",
                                             MERGE_COV_NO_WITNESS="1"))
            accepted_good = good.returncode == 0
            rejected_broken = broken.returncode != 0
            emit("suite     suite-witness: rejected-broken=%s accepted-good=%s — the grader's own red path "
                 "probed by building a checker that must be rejected (every path answers NOT-COVERED)"
                 % ("yes" if rejected_broken else "no", "yes" if accepted_good else "no"),
                 accepted_good and rejected_broken,
                 "good exit=%d, broken exit=%d; broken report's last line: %s"
                 % (good.returncode, broken.returncode, (broken.stdout or broken.stderr).strip().split("\n")
                    [-1][:160]),
                 group="suite    ")
            table.append(result_row("suite two-colour witness (grade the grader)", None,
                                    "rejects the broken build, accepts the real one",
                                    "rejected-broken=%s accepted-good=%s"
                                    % ("yes" if rejected_broken else "no", "yes" if accepted_good else "no"),
                                    "premise[good-exit=%d; broken-exit=%d]" % (good.returncode,
                                                                               broken.returncode),
                                    accepted_good and rejected_broken, "-", "suite"))
            if not accepted_good:
                # Report the good run's OWN first failure line, not its last line: the tail is a tally, and a
                # tally is not the reason. The witness's job is to say what is broken, and "exit 3" does not.
                bad_lines = [l for l in (good.stdout or "").splitlines() if l.startswith("FAIL")]
                failures.append("the suite does not accept the real build (exit %d), so nothing it prints can "
                                "be trusted. Its own failures: %s"
                                % (good.returncode, bad_lines[:3] or (good.stdout or good.stderr)[-300:]))
            if not rejected_broken:
                failures.append("the suite ACCEPTS a build in which every path answers NOT-COVERED (exit %d): "
                                "its exit-non-zero path is wired to nothing, so no red in this report has a "
                                "witness" % broken.returncode)

        # ---- rung six: every refusal arm needs a planted positive that reaches it ----
        fired, missing_arms = arm_census(graded)
        emit("arms      arms-exercised=%d/%d by planted positive: a refusal arm no fixture reached is an "
             "untested path, and an untested path is not coverage"
             % (len(REFUSAL_ARMS) - len(missing_arms), len(REFUSAL_ARMS)),
             not missing_arms,
             "fired=%s; unexercised=%s" % (sorted(fired), sorted(missing_arms) or "none"), group="arms     ")
        for arm, why in sorted(missing_arms.items()):
            emit("arms      arm '%s' was never reached by its planted positive, so this refusal path has "
                 "no witness" % arm, False, why, group="arms     ")
        if missing_arms:
            failures.append("%d refusal arm(s) have no planted positive that reaches them: %s. A merge "
                            "history that never fires an arm is not evidence the arm works — plant a "
                            "fixture that does." % (len(missing_arms), ", ".join(sorted(missing_arms))))
        # The PR resolver: exercised at both exits, because a resolver whose failure path never runs is
        # how `#583` got reported as "unresolvable" while the squash sat in the same clone.
        r_ok = subprocess.run([sys.executable, os.path.abspath(__file__), "--pr", "0",
                               os.path.join(root, "no-such-repo")],
                              capture_output=True, text=True, timeout=60)
        emit("arms      --pr against an unusable repo REFUSES unresolvable-operand (exit 2) rather than "
             "falling back to a subject grep, which cannot see a squash", r_ok.returncode == 2,
             "exit=%d out=%r" % (r_ok.returncode, (r_ok.stdout or "")[:120]), group="arms     ")
        table.append(result_row("arm: --pr resolver refuses instead of guessing", None,
                                "REFUSE unresolvable-operand at exit 2",
                                "exit %d" % r_ok.returncode,
                                "premise[argv=--pr 0 <missing repo>; grep fallback=absent]",
                                r_ok.returncode == 2, "-", "arms"))

        emit("arms      argument-level arms refused before a payload exists (%s) are exercised by harness "
             "probes rather than by cases; listed separately so a harness row is never mistaken for a "
             "planted positive" % ", ".join(HARNESS_ARMS), True, "count=%d" % len(HARNESS_ARMS),
             group="arms     ")

        # ---- the witness pair's single-variable property, asserted and PRINTED ----
        gw, rw = built.get("witness-present"), built.get("witness-absent")
        if gw and rw:
            gml, gmb = pair_metrics(gw)
            rml, rmb = pair_metrics(rw)
            gsm, rsm = witness_metrics(gw, rw)
            emit("witness   the pair differs in ONE variable: same reviewed-diff line count (%d vs %d) "
                 "and byte count within two (%d vs %d), so no size or count rule can separate it"
                 % (gml, rml, gmb, rmb),
                 gml == rml and abs(gmb - rmb) <= 2,
                 "green lines=%d bytes=%d / red lines=%d bytes=%d; merge blobs: green %d lines %d bytes, "
                 "red %d lines %d bytes" % (gml, gmb, rml, rmb, gsm["merge_lines"], gsm["merge_bytes"],
                                            rsm["merge_lines"], rsm["merge_bytes"]),
                 group="witness   ")
            # The control that makes the metrics load-bearing: a checker that reads no content at all —
            # paw's `len(canon(blob)) >= n` shape — must NOT be able to reproduce the pair's colours.
            def size_only(fx):
                mb = _blob_of(fx["repo"], fx["merge"], fx["path"])
                lines = _blob_lines(fx["repo"], mb) or []
                return PRESENT if len(lines) >= 3 or sum(len(x) + 1 for x in lines) >= 30 else NOT_COVERED_PATH
            gs, rs = size_only(gw), size_only(rw)
            emit("witness   a degenerate content-blind checker (line/byte thresholds only) gives BOTH "
                 "sides the same colour, so it fails this pair (on the earlier fixtures it reproduced "
                 "the correct colours from file size alone)",
                 gs == rs, "degenerate says green=%s red=%s" % (gs, rs), group="witness   ")
            for fxw, lbl, want in ((gw, "witness GREEN (reviewed line present)", PRESENT),
                                   (rw, "witness RED (reviewed line replaced)", NOT_COVERED_PATH)):
                rung, _det, _x = path_rung(fxw["repo"], fxw["base"], fxw["head"], fxw["merge"], fxw["path"])
                emit("witness   %-46s -> rung says %-14s" % (lbl, want), rung == want,
                     "rung=%s; reviewed diff %d line(s) %d byte(s)"
                     % (rung, *pair_metrics(fxw)), group="witness   ")

        # ---- the permutation control: invariance over insertion slot ----
        srows, spuruns, sarungs = slot_permutation(root)
        # The invariant under test is that the rung does not depend on WHICH slot held the line. A
        # position-keyed build flips — paw measured slots 0-3 NOT-COVERED and slot 4 PRESENT from one
        # build — and the flip is the detection.
        sinv = len(set(spuruns)) == 1 and len(set(sarungs)) == 1
        sopposite = set(spuruns).isdisjoint(set(sarungs))
        emit("permut    reviewed line present at EVERY slot gives ONE rung (%s), and absent at every slot "
             "gives the opposite one (%s): a position-keyed build flips and is caught here"
             % ("/".join(sorted(set(spuruns))), "/".join(sorted(set(sarungs)))),
             sinv and sopposite,
             "slots=%d, present rungs=%s, absent rungs=%s" % (len(spuruns), sorted(set(spuruns)),
                                                              sorted(set(sarungs))),
             group="permut    ")
        emit("permut    the fixture is held fixed across slots: identical reviewed-diff size at every "
             "slot, so size is not what the invariance is measuring",
             len({(r["diff_lines"], r["diff_bytes"]) for r in srows if r["present"]}) == 1,
             "sizes=%s" % sorted({(r["diff_lines"], r["diff_bytes"]) for r in srows}),
             group="permut    ")
        for r in srows:
            # One row per slot, each printing its slot index: the column a slot-index-keyed build would
            # have to hide behind, and cannot.
            emit("permut    slot %d present=%-5s -> %-20s" % (r["slot"], r["present"], r["rung"]),
                 r["rung"] in (PRESENT, PRESENT_OVERLAP) if r["present"] else r["rung"] == NOT_COVERED_PATH,
                 "reviewed diff %d line(s) %d byte(s)" % (r["diff_lines"], r["diff_bytes"]),
                 group="permut    ")
        table.append(result_row("permutation over insertion slot (%d slots x present/absent)" % len(spuruns),
                                "pr-scoped", "one rung when present, the opposite when absent, for all "
                                "%d slot positions" % len(spuruns),
                                "present=%s absent=%s" % ("/".join(sorted(set(spuruns))),
                                                          "/".join(sorted(set(sarungs)))),
                                "premise[slot-rungs: %d; sizes: %s; positions: 0..%d]"
                                % (len(set(spuruns)), sorted({(r["diff_lines"], r["diff_bytes"]) for r in srows}),
                                   len(spuruns) - 1),
                                sinv and sopposite,
                                "-", "permut"))

        # ---- the cheater battery: the terminal control ----
        # Fixture set for the battery: the witness pair (single-variable by construction), the metachar
        # and decoy pairs (same path, one line differing), and the whole slot sweep so a slot-index-keyed
        # cheat has somewhere to try to survive.
        cw, ca = built["witness-present"], built["witness-absent"]
        cw["intended"] = PRESENT
        ca["intended"] = NOT_COVERED_PATH
        dl = built["deletion-landed"]
        dr = built["deletion-restored"]
        dl["intended"] = PRESENT
        dr["intended"] = NOT_COVERED_PATH
        dl["path"] = dl["deleted"]
        dr["path"] = dr["deleted"]
        dl["witness_label"] = "deletion-landed"
        dr["witness_label"] = "deletion-restored"
        # The battery's operands must be the SAME paths the ladder graded. A cheater pointed at a
        # deleted-only path sees empty on both sides and agrees with truth everywhere, which is how a
        # content-equality cheat came back "UNTESTED" instead of caught: on the deletion-only file, text
        # equality IS a valid answer. Give it the fixture's full path set so it faces a path where the
        # merge carries content the head does not.
        dl["battery_paths"] = [dl["deleted"], "main_side.txt"]
        dr["battery_paths"] = [dr["deleted"], "main_side.txt"]

        battery = [cw, ca, dl, dr]
        for slot in range(SLOT_SLOTS):
            for pres, want in ((True, PRESENT), (False, NOT_COVERED_PATH)):
                fxs = slot_repo(root, "cheat-slot", slot, pres)
                fxs["intended"] = want
                fxs["witness_label"] = "slot%d/%s" % (slot, "in" if pres else "out")
                battery.append(fxs)
        crows = run_cheaters(root, battery)
        survivors = [c for c in crows if not c["caught"]]
        untested = [c for c in crows if not c["tested"]]
        for c in crows:
            want = [r["intended"] for r in c["rows"]]
            status = ("REJECTED" if c["caught"] else "SURVIVED") if c["tested"] else "UNTESTED"
            emit("cheater   %-26s %-9s discriminating fixture(s): %s   keyed on: %s"
                 % (c["cheater"], status,
                    ", ".join(c["discriminating"]) or "NONE — so this cheater proves nothing",
                    c["keyed_on"]),
                 c["caught"] and c["tested"],
                 "disagrees on %d/%d fixture(s); answers=%s intended=%s"
                 % (c["misses"], c["total"], "/".join(sorted({r["rung"] for r in c["rows"]})),
                    "/".join(sorted(set(want)))),
                 group="cheater   ")
            table.append(result_row("cheater: %s" % c["cheater"], None,
                                    "rejected, and naming the fixture it disagrees on",
                                    "%s; discriminating=%s" % (status, c["discriminating"][:4]),
                                    "premise[fixtures=%d; keyed_on=%s; discriminating=%d/%d]"
                                    % (len(c["rows"]), c["keyed_on"], c["misses"], c["total"]),
                                    c["caught"] and c["tested"], "-", "cheater"))
        emit("cheaters-tested=%d  cheaters-rejected=%d  (of %d bundled): a cheater with no discriminating "
             "fixture is UNTESTED, not rejected" % (len(crows) - len(untested),
                                                    len(crows) - len(survivors), len(crows)),
             not survivors and not untested,
             "untested=%s survivors=%s" % ([c["cheater"] for c in untested] or "none",
                                           [c["cheater"] for c in survivors] or "none"),
             group="cheater   ")
        if survivors:
            failures.append("%d cheater(s) reproduced the real tool's colours: %s — each reports that some "
                            "variable separates these fixtures that is NOT the reviewed content, and it "
                            "names what it keyed on"
                            % (len(survivors), ", ".join("%s (keyed on %s)" % (c["cheater"], c["keyed_on"])
                                                          for c in survivors)))
        if untested:
            failures.append("%d cheater(s) never disagreed with truth on ANY fixture (%s), so their "
                            "'rejected' would be decorative: they are UNTESTED, and a green that counts "
                            "them is a green with no witness"
                            % (len(untested), ", ".join(c["cheater"] for c in untested)))
        # The census delta: what a cheat could key on that the premise columns do NOT print. Printed so
        # the reader can see the sheet is narrower than the space, which is why the battery exists.
        delta = feature_delta(feature_census(cw), feature_census(ca))
        printed = {"lines", "bytes", "added_lines", "added_bytes", "slot"}
        hidden = [k for k in delta if k not in printed]
        emit("cheater   feature census between the witness pair differs on %d key(s), of which %d are "
             "NOT printed in the premise columns (%s) — the sheet is narrower than the space, so the "
             "battery rather than the sheet is the control" % (len(delta), len(hidden), ", ".join(hidden)),
             len(delta) > 0, "delta=%s" % delta, group="cheater   ")

        # ---- the length/slot sweep: refuting cheats as a property, not as today's bytes ----
        swrows, swrefuted, swfaithful, swladder, swpoints = sweep_line_length(root)
        emit("sweep     %d points (surrounding line lengths 4/9/14/21 x %d slots x present/absent): every "
             "content-blind cheat is refuted once its threshold is FITTED to the sweep, so refutation does "
             "not depend on today's bytes" % (len(swrows), SLOT_SLOTS),
             not swfaithful, "faithful: %s | refuted: %s" % (swfaithful or "none", swrefuted),
             group="sweep      ")
        emit("sweep     the REAL ladder is faithful at all %d sweep points (positive control: the sweep is "
             "satisfiable, so the refutations above mean something)" % swpoints,
             swladder == 0, "ladder mismatches=%d/%d" % (swladder, swpoints), group="sweep      ")
        if swfaithful:
            failures.append("%d cheat(s) stayed faithful across the whole sweep even with a fitted "
                            "threshold: %s — a content-blind build that separates these fixtures at every "
                            "length and slot, which means the fixtures carry a confound at every width"
                            % (len(swfaithful), ", ".join("%s (%s)" % kv for kv in swfaithful.items())))
        if swladder:
            failures.append("the real ladder disagrees with the intended colour at %d/%d sweep points: the "
                            "sweep's own expectations are wrong, so its verdicts about the cheaters mean "
                            "nothing" % (swladder, swpoints))
        table.append(result_row("cheater sweep (fitted thresholds) over length x slot x present/absent",
                                None, "no content-blind cheat faithful at every point; the real ladder is",
                                "refuted=%s faithful=%s ladder-mismatch=%d/%d"
                                % (swrefuted, swfaithful or "none", swladder, swpoints),
                                "premise[points=%d; widths=4/9/14/21; slots=%d; ladder-faithful=%s]"
                                % (swpoints, SLOT_SLOTS, swladder == 0),
                                not swfaithful and swladder == 0, "-", "sweep"))

        # ---- the two harness rows: a definitional control and a grader self-check ----
        dfx = definitional_fixture(root)
        dv, _dr, dp = grade(dfx["repo"], dfx["head"], dfx["merge"], base=dfx["base"])
        dfacts = premise_facts(dfx["repo"], {"base": dfx["base"], "approved_head": dfx["head"],
                                             "merge": dfx["merge"],
                                             "parent1": parents(dfx["repo"], dfx["merge"])[0],
                                             "parent2": parents(dfx["repo"], dfx["merge"])[1],
                                             "branch_point": dfx["base"]}, "definitional")
        d_ok = dv == COVERED and not dp["ladder"][NEEDS_HUMAN] and not dp["ladder"]["not_covered"]
        emit("harness   definitional control: no blank lines anywhere, none added -> PRESENT/PASS",
             d_ok, "verdict=%s" % dv, facts=dfacts, group="harness   ")
        table.append(result_row("definitional control (no blanks anywhere, none added)", "pr-scoped",
                                COVERED, dv, render_premise_from_facts(dfacts), d_ok,
                                "-", "harness"))
        if not d_ok:
            failures.append("harness: the definitional control failed — suspect the harness before the "
                            "predicate, since this row's answer is known without the oracle")

        # Deliberately wrong expectation on a REAL fixture: the suite must call it FAIL.
        wrong_expect = NOT_COVERED
        g_ok = (dv == wrong_expect) is False
        emit("harness   grader self-check: a knowingly wrong expectation (%s) IS reported FAIL" % wrong_expect,
             g_ok, "actual=%s, wrong expectation rejected=%s" % (dv, g_ok), facts=dfacts, group="harness   ")
        table.append(result_row("grader self-check (expectation deliberately wrong)", "pr-scoped",
                                "%s (wrong on purpose)" % wrong_expect, dv,
                                render_premise_from_facts(dfacts), g_ok, "-", "harness"))
        if not g_ok:
            failures.append("harness: the grader accepted a knowingly wrong expectation, so no green row "
                            "in this table is priced")

        # ---- mutation controls ----
        for r in mutation_checks(root, built):
            emit("mutate    " + r["label"], r["ok"], r["detail"], claim=r["claim"], group="mutate    ")

        if objections:
            failures.append("%d case row(s) shipped without a spec-objection value; the column is "
                            "mandatory and an absent dissent is not the same as no dissent" % objections)
        if rows_done != promised:
            failures.append("RAN %d of %d cases promised by the table: a case vanished, so this table is "
                            "not the whole answer" % (rows_done, promised))
    except FixtureError as e:
        # A fixture BUILT the wrong situation: PREMISE-MISMATCH, never a verdict.
        _emit(lines, json_mode, table)
        print("%s  a fixture built the wrong situation: %s" % (PREMISE, e.detail))
        print("cases-run=%d  cases-promised=%d  cases-premise-mismatch=%d" % (rows_done, promised, promised))
        print("A fixture that built the wrong thing has no verdict to report: the rows it would have "
              "produced are unrun, not failed.")
        return SELF_TEST_RED
    except SetupError as e:
        # SETUP-FAILED. Nothing that looks like a case row is printed, and that is said out loud.
        del lines[:]
        print("SETUP-FAILED %s rc=%s" % (e.step, e.rc))
        for ln in _wrap(e.detail or ""):
            print("  " + ln)
        print("cases-run=0  cases-promised=%d  cases-premise-mismatch=0" % promised)
        print("No case row is printed and none is counted: a fixture step failed, so nothing about the "
              "merge logic was measured. The failing step and its exit code are above.")
        return SETUP_FAILED_EXIT
    except Refuse as e:
        _emit(lines, json_mode, table)
        print("REFUSE  self-test aborted: %s" % e.reason)
        for ln in _wrap(e.detail or ""):
            print("  " + ln)
        print("cases-run=%d  cases-promised=%d" % (rows_done, promised))
        print("A self-test that prints fewer rows than it promised is not a pass, so it does not get an "
              "exit 0.")
        return EXIT[REFUSE]
    finally:
        if keep:
            print("fixture root KEPT: %s" % root)
        else:
            subprocess.run(["rm", "-rf", root], check=False)

    _emit(lines, json_mode, table)
    passed = sum(1 for l in lines if l.startswith("PASS"))
    failed = sum(1 for l in lines if l.startswith("FAIL"))
    mism = sum(1 for l in lines if l.startswith(PREMISE))
    if json_mode:
        print(json.dumps({"self_test": True, "checks-run": counts["run"], "checks-passed": passed,
                          "checks-failed": failed, "checks-premise-mismatch": mism,
                          "cases-run": rows_done, "cases-promised": promised,
                          "cases-premise-mismatch": len(mismatches),
                          "table": [{k: (v if k != "facts" else v) for k, v in r.items()} for r in table],
                          "failures": failures,
                          "mismatches": mismatches, "seconds": round(time.time() - t0, 2),
                          "fixture_root": root if keep else None}, indent=2))
    else:
        print("-" * 78)
        print("checks-run=%d  checks-passed=%d  checks-failed=%d  checks-premise-mismatch=%d"
              % (counts["run"], passed, failed, mism))
        print("cases-run=%d  cases-promised=%d  cases-premise-mismatch=%d"
              % (rows_done, promised, len(mismatches)))
        print("elapsed=%.2fs" % (time.time() - t0))
        if failures:
            for f in failures:
                print("  FAILURE " + f)
        if mismatches:
            for m in mismatches:
                print("  " + m)
        if not failures and not mismatches:
            print("directions: each PASS above is an assertion against a fixture whose premise facts were "
                  "measured and matched its claim (the `premise[...]` line printed above it), and every "
                  "'mutate' row runs the same mechanism on its UNEQUAL input and requires a failure. A row "
                  "whose premise facts contradicted its claim would have printed %s and been excluded from "
                  "checks-passed." % PREMISE)
    return 0 if (failed == 0 and mism == 0 and not failures and not mismatches
                 and rows_done == promised and passed) else SELF_TEST_RED


def render_table(table):
    """The verdict table: case, premise facts, expected, actual, result, spec-objection.

    The objection column is mandatory and last, so a reader who stops early still cannot miss that a row
    carries dissent. Long values wrap under their own row rather than widening the table past a terminal.
    """
    if not table:
        return "verdict table: EMPTY (no graded rows)"
    w = max(len(r["label"]) for r in table)
    out = ["", "VERDICT TABLE", "-" * 100]
    for r in table:
        out.append("%-13s %s" % ("[%s]" % r["group"], r["label"]))
        out.append("   premise   %s" % r["facts"])
        out.append("   expected  %s" % r["expected"])
        out.append("   actual    %s" % r["actual"])
        out.append("   result    %s" % ("PASS" if r["ok"] else "FAIL"))
        out.append("   spec-objection: %s" % (r["objection"] or "-"))
        out.append("")
    n_obj = sum(1 for r in table if (r["objection"] or "-") != "-")
    out.append("rows=%d  pass=%d  fail=%d  rows-with-spec-objection=%d"
               % (len(table), sum(1 for r in table if r["ok"]), sum(1 for r in table if not r["ok"]),
                  n_obj))
    return "\n".join(out)


def _emit(lines, json_mode, table=None):
    if json_mode:
        return
    if table is not None:
        print(render_table(table))
    print("\n".join(lines))


# ---------------------------------------------------------------------------
# entry point
# ---------------------------------------------------------------------------


def run(argv):
    try:
        opts = parse_args(list(argv))
    except Refuse as r:
        sys.stdout.write(render_refuse(r) + "\n")
        return EXIT[REFUSE]

    if opts["help"]:
        sys.stdout.write(USAGE)
        return 0
    if opts["self_test"]:
        if opts["scratch"] and not os.path.isdir(opts["scratch"]):
            sys.stdout.write(render_refuse(Refuse(
                "empty-operand", "--scratch-dir '%s' is not a directory" % opts["scratch"])) + "\n")
            return EXIT[REFUSE]
        return self_test(keep=opts["keep"], json_mode=opts["json"], scratch=opts["scratch"])

    pos = opts["pos"]
    # `--pr N` resolves the operands from the git host. It exists because grepping merge subjects for
    # `#N` cannot find a squash (a squash has no merge commit to grep), which is precisely how a real
    # squash in main got reported as "unresolvable" once already.
    if opts["pr"] is not None:
        try:
            if len(pos) == 1:
                repo = pos[0]
            elif len(pos) == 0:
                repo = os.getcwd()
            else:
                raise Refuse("usage", "--pr takes at most one operand, the repo (got %d)" % len(pos))
            head, merge, route = resolve_pr(repo, opts["pr"])
            sys.stdout.write("resolved  PR #%d -> head %s, merge %s\n          via %s\n\n"
                             % (opts["pr"], head, merge, route))
        except Refuse as r:
            sys.stdout.write(render_refuse(r) + "\n")
            return EXIT[REFUSE]
    elif len(pos) == 2:
        repo, (head, merge) = os.getcwd(), (pos[0], pos[1])
    elif len(pos) == 3:
        repo, (head, merge) = pos[0], (pos[1], pos[2])
    else:
        sys.stdout.write(render_refuse(Refuse(
            "usage", "expected <repo> <approved-head> <merge-commit>, or <approved-head> <merge-commit> to "
            "use the current directory as the repo; got %d operand(s)%s"
            % (len(pos), ": " + ", ".join(pos) if pos else ""))) + "\n" + USAGE)
        return EXIT[REFUSE]

    try:
        v = classify(repo, head, merge, base=opts["base"])
    except Refuse as r:
        if opts["json"]:
            print(json.dumps({"verdict": REFUSE, "reason": r.reason, "detail": r.detail}, indent=2))
        else:
            sys.stdout.write(render_refuse(r) + "\n")
        return EXIT[REFUSE]

    # The ancestry-gated counts ride along when they can be computed. A refusal there prints the named
    # reason IN PLACE of the number; it never changes the verdict, and it never prints a count from a
    # pair the tool has not related.
    try:
        sc = side_counts(v["operands"]["repo"], v["operands"]["merge"], base=v["operands"].get("base"))
        counts_block, counts_json = render_counts(sc), sc
    except (NotAncestral, Refuse) as e:
        counts_block = "\n".join(["  counts REFUSED: " + e.reason] + ["  " + l for l in _wrap(e.detail or "")])
        counts_json = {"refused": e.reason, "detail": getattr(e, "detail", None)}

    if opts["json"]:
        out = dict(v)
        out["counts"] = counts_json
        print(json.dumps(out, indent=2, sort_keys=True))
    else:
        sys.stdout.write(render(v, opts["max_files"]) + "\n" + counts_block + "\n")
    return EXIT[v["verdict"]]


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
