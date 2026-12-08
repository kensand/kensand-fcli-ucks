# Root test suite

The command that owns "how do I test this repo":

```bash
node test/run-all.mjs              # every uck suite (this is the root command)
node test/run-all.mjs vaultwarden  # one uck, named
node --test test/                  # the regression tests for the command above
node test/run-all.mjs --list       # show the plan without running it
```

## Why there is a directory here at all

GitHub issue #17. `node --test test/` was the command people reached for — and it
had never worked, because there was no `test/` directory. Exit 1, `Could not find
'test/'`, on a perfectly healthy tree. Nothing could notice, because nothing owned
the command and CI never ran it.

It is a runner rather than a `node --test` glob because the suites disagree about how
they must run: vaultwarden's e2e drives a real `f creds` daemon and wants to be the
only process alive, and `node --test` parallelises by default. Upstream fcli-ucks uses
`"test": "node --test creds/test/ config/config.test.js"`, which cannot express that.

## Discovery is derived, never listed

A uck is a directory containing `index.js` — the same predicate
`.github/workflows/check.yml` uses, shared through `./ucks.mjs` and asserted against
the workflow's own text in `test-suite.test.mjs`. A hand-kept list rots silently: the
suite keeps running green and simply stops testing the uck that was added last month.

A uck joins the run by shipping either `<uck>/test/run-all.mjs` (a curated entry point,
for suites with ordering requirements) or `node --test`-compatible `*.test.mjs` files.
A uck with no tests is printed as `UNTESTED`, not counted as passing.

## Dependency-absent is a skip, never a failure

Deps are per-uck and gitignored, so a clean clone has none of them. A suite that exits
1 over a missing dependency is reporting "the code is broken" when it means "this
machine is not set up"; the two are indistinguishable in CI output, and the response is
to ignore the red. So:

**absent dependency → never a bare "broken", always a stated reason.** `web-access/test/live.test.mjs`
does this per-test (`{ skip: installed ? false : "…" }`). For a whole suite that cannot start, the
banner below is the contract `run-all.mjs` recognises and reclassifies as `SKIP`:

```
SKIPPING <uck>/<file> - <what is missing>.
  fix: <the exact command that removes the need to skip>
THIS SUITE TESTED NOTHING. A green run from here does not cover <what it covers>.
```

**The banner is a narrow veto, not the definition of the gate.** `--runnable` selects a suite by
running it and reading its exit code; the banner only explains, and reclassifies, a suite that
already exited 0. So it cannot widen the gate or turn a red suite green, and a suite that signals
unavailability another way still leaves the gate — with a reason, not silently. vaultwarden's e2e
is that case now: since `25db6ed` it bootstraps the bucket through core and skips the creds rungs
**at the rung**, exiting non-zero with `NOT VERIFIED on this box: N of M rungs` rather than printing
`THIS SUITE TESTED NOTHING` — because crypto/write/probe-inprocess (46+12+12 assertions) do run with
no bucket anywhere, and a suite-wide "tested nothing" claim would be false. Both forms are honest;
the invariant this directory guards is that a suite which covered less than it claims must say so,
and must never be reported as `ok`.

`SKIPPING <uck>/<file>` is the prefix `run-all.mjs` recognises, and it carries the uck
name because the runner captures the child's stdout. `fix:` is load-bearing: a skip
that does not say how to un-skip it is a shrug. `TESTED NOTHING` is load-bearing
because a green run must not be readable as coverage — a cross-check that silently
registered zero tests hid, in this repo, that the Bitwarden WASM oracle had never run.

`run-all.mjs` reports such a uck as `SKIP` rather than `ok`, so the hole is visible in
the summary and not just in the scrollback. Only a suite that **exited 0** may be
reclassified, so a suite cannot fail its assertions and then print the magic words.
Nothing here knows which uck is which — a uck opts in by printing the banner, so the
rule is stated once rather than special-cased.

## Do not add an availability probe

Three were built for vaultwarden's dependency; all three measured wrong, in both
directions. The dependency is the fcli **core** `creds` uck *installed in the store*
`f` uses, which is not the core source being on disk, nor the `f` binary being on PATH:

- source-on-disk check → passes on a machine with no bucket; misses it entirely
- `f --version` check → same blind spot, different variable
- end-to-end `f creds status` probe → wrong in the **dangerous** direction. `f` clones
  buckets into an empty `HOME` but not into a real one, so the probe reported "creds
  uck missing" on the one machine that had it, and skipped 64 assertions that pass there

Worse, only 18 of the 40 failures a missing bucket causes mention `unknown uck 'creds'`;
the other 22 are exactly the shape a real bug produces. So "is the dependency present?"
cannot be answered from the suite. The question that *can* be answered is the caller's —
`node test/run-all.mjs vaultwarden` means "run it and tell me the truth", and the
un-argued run reports the suite's own skip. Do not hard-code which uck may be skipped:
that rule goes stale the moment the uck becomes installable, and a stale skip is a hole
that reads as a pass.

## The probe HOME, and `FCLI_CREDS_SRC` — the two inputs that decide what the gate selects

A capability probe is only worth acting on if it reproduces CI, and two inputs decide whether it
_does_. Both were measured wrong first, in the direction that silently shrinks the gate.

**The probe HOME.** Three shapes were tried against vaultwarden's e2e, which is the suite that can
actually tell them apart:

| probe HOME | e2e result | exit | faithful to CI? |
|---|---|---|---|
| empty temp dir | `11 passed, 4 failed, 50 skipped of 65` | 1 | yes — same tally CI reports |
| `$HOME` with `~/.f/ucks` emptied | `11 passed, 4 failed, 50 skipped of 65` | 1 | yes — identical |
| `$HOME` untouched | `66 passed, 0 failed, 0 skipped of 66` | 0 | no — this box, not CI |

The empty dir is used: one `mkdtemp`, and it agrees with the more elaborate second shape. Note what
the third row means — a probe that inherits the operator's HOME reports "runnable" on the single
machine where the dependency exists, and that is the trap the three rejected availability probes
fell into. A copy of the CHECKOUT is also wrong, and differently so: vaultwarden looks for its
bucket source beside the tree it runs in, so a copied tree fails rungs it passes in place and the
reason printed is false.

**`FCLI_CREDS_SRC`** is the one operator variable that changes a suite's needs: the e2e accepts it
as a creds-bucket source, so a box with it set can run rungs no CI runner can. Left alone, the gate
would select vaultwarden here and exclude it there, and neither run could tell. So `run-all.mjs`
**unsets it in every capability probe** — a clean runner has no such variable — and **prints a NOTE
naming it** whenever a human runs with it set. It is never silently honoured and never silently
dropped: opting in to run the e2e for real still works, and the run states what it covered.

**The probe's environment is this process's, with only HOME replaced.** Passing a hand-built env
(the first version did) leaves the child no PATH, so every suite that shells out to `f` or `npm`
dies for a reason unrelated to its own dependencies, the gate selects ZERO suites, and — before the
coverage bound was added — `--runnable` still printed `RESULT: PASS`. That combination is the reason
the PASS line now carries `coverage is N of M suites`.

## Nested test children get the harness variables stripped

`node --test` tells each of its child files that it is a child, via
`NODE_TEST_CONTEXT` / `NODE_TEST_WORKER_ID`. Those are inherited by anything the child
spawns, and node's runner honours them more than one level down — so a nested
`node --test` writes its TAP to the parent's reporting socket instead of stdout.

That is fatal for runners here that decide health by reading a suite's output. Measured
from inside `node --test test/`, with fj's dependencies fully installed:

```
SUITE REPORTED NO "# tests" COUNT: joblogs-e2e.test.mjs
SUITE REPORTED NO "# tests" COUNT: joblogs-flag-values.test.mjs
2 of 2 suites FAILED
```

Both suites had passed. fj's guard is correct to fail on a missing count — a swallowed
test file once reported 1 test of 3 and looked green — but the environment was lying to
it. `./child-env.mjs` strips those variables from every test child; all four runners use
it, and `test-suite.test.mjs` asserts both directions so the helper cannot rot into a
no-op.

## Exit codes

| code | meaning |
|---|---|
| 0 | every planned suite passed or skipped-with-a-banner (a `--runnable` PASS also prints how many suites it left out) |
| 1 | at least one suite genuinely failed |
| 2 | the harness is wrong: unknown uck named, or a uck shipped `test/` with no runnable suite |

The summary restates the verdict *with its exit code in words*. A tally alone can be
read as healthy while something failed — measured elsewhere in this repo, a gate printed
"7/7 … INCOMPLETE" and looked green.

## Measured state at this head (`node --test test/` and the CI gate, both fresh clones)

Both failures this directory used to report as pre-existing are **fixed on main**, which is why the
claims above and in the README are about honesty rather than about two red suites:

- `web-access/test/fake.test.mjs` — issue #23, closed by `1e7c243`. Green installed: 27 pass / 0 fail.
- `vaultwarden/test/e2e.test.mjs` — issue #24, closed by `25db6ed`/`f32f3a7`. Green installed on a
  box with the core bucket: `66 passed, 0 failed, 0 skipped of 66`, exit 0.

| run | exit | counts |
|---|---|---|
| `node --test test/` (bare clone) | 0 | 20 tests, 20 pass, 0 fail |
| `node --test test/` (deps installed) | 0 | 20 tests, 20 pass, 0 fail |
| `node test/run-all.mjs` (installed) | 0 | 5 of 5 uck suites pass |
| `node test/run-all.mjs --runnable` (installed, CI's step) | 0 | 4 pass, vaultwarden NOT RUN with its reason, coverage 4 of 5 |
| `node test/run-all.mjs` (bare clone) | 1 | fj FAILED (SDK absent; its precheck names `npm install --prefix fj`), web-access FAILED, orca/ssh/vaultwarden ok |

What this branch does **not** fix, and what remains open:

- The **install gap itself** is untouched: on a bare clone, `fj`'s declared dependency
  `@llamaduck/forgejo-ts` is absent. What changed on main (`823c66e`) is the *reporting* — the fj
  runner prechecks SDK resolution and stops with `fix: npm install --prefix fj` instead of
  producing 11 identical `ERR_MODULE_NOT_FOUND` failures. The raw `node --test fj/test/` glob still
  yields those failures (25 tests, 18 fail), because the precheck is in the runner and the glob
  bypasses it. The root runner does not hide either shape: `node test/run-all.mjs` on a bare clone
  exits 1 and names fj; `--runnable` excludes it **with the reason**, so a missing dependency is
  reported rather than swallowed. Deliberately out of scope here — #17 owns the root command.
- 11 of 16 ucks still have no tests at all; the runner prints `UNTESTED` for each.

What this directory is responsible for is that the root command exists, discovers the suites,
and reports both facts accurately instead of hiding them.
