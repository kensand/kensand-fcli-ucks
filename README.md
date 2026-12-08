# kensand-fcli-ucks

Personal ucks for f. Each uck is a `<name>/index.js` module (plus any
supporting files). This repo is a source in `~/.f/f.config.json`; f installs
every uck dir here into `~/.f/ucks/kensand-fcli-ucks/<name>/`.

## Ucks in here

| uck | what it does |
|---|---|
| `f vaultwarden` | read secrets from a Vaultwarden vault; a credential provider for `f creds`. Zero-dep native client. See [`vaultwarden/README.md`](./vaultwarden/README.md). |
| `f fj` | Forgejo/Gitea API (issues, PRs, pipelines) |
| `f gh` | GitHub API (repos, issues, PRs, releases, search) |
| `f ha` | Home Assistant (states, service calls, scenes, calendars, automations, WebSocket helpers). See [`ha/SKILL.md`](./ha/SKILL.md). |
| `f mqtt` | MQTT broker (retained topics, live subscribe, current value, HA discovery configs). See [`mqtt/SKILL.md`](./mqtt/SKILL.md). |
| `f ssh` | ssh/scp/rsync with a private key from the creds store; loads it into ssh-agent so it never hits disk. See [`ssh/SKILL.md`](./ssh/SKILL.md). |
| `f ddg` | Search DuckDuckGo from the CLI (web + image results, `--json`), zero deps, via the no-JS html/lite endpoints. See [`ddg/SKILL.md`](./ddg/SKILL.md). |

## Testing

```
node test/run-all.mjs              # every uck suite, one command
node --test test/                  # the root suite's own regression tests
node test/run-all.mjs vaultwarden  # one uck (an explicitly named uck is run in full)
```

The root command is a runner rather than a `node --test` glob because the suites
disagree about how they must run: vaultwarden's e2e drives a real creds daemon and
wants to be the only process alive, and `node --test` parallelises by default.
Discovery is derived — every directory with an `index.js` is a uck, the same
predicate `.github/workflows/check.yml` uses — so adding a uck cannot leave a
hand-kept list silently untested.

**A missing dependency must never read as a broken uck.** Dependencies are per-uck and gitignored,
so a clean clone has none of them; a suite that exits 1 over that reports "the code is broken" where
it means "this machine is not set up", and the two are indistinguishable in CI output. Two runners
say the same thing in two shapes, both with a command the reader can run:

- `fj/test/run-all.mjs` prechecks the Forgejo SDK before spawning anything and stops (main, `823c66e`).
- a suite that cannot start at all prints `SKIPPING <uck>/<file> - <reason>` plus `fix:` and exits 0,
  which the root runner reports as `SKIP` rather than `ok`.

Either way the run says out loud what it did not cover. To install what the suites can use:
`npm install --prefix fj` (likewise `gh`, `mqtt`, `web-access`).

What is deliberately NOT here: a root runner that turns a missing dependency into a pass. `node
test/run-all.mjs` on a bare clone exits 1 and names fj, because a hole in the install story is a
fact a contributor needs, not noise to suppress — the reason it prints the reason is so the reader
can tell which of the two it is looking at. `--runnable` (CI's form) is the one that scopes by
runnability, and it prints a coverage bound so a narrowed gate cannot be read as full coverage.

Two things the root suite cannot cover, both stated rather than hidden:

- `vaultwarden/test/e2e.test.mjs` needs the **fcli core** `creds` uck installed in
  the store `f` uses, plus the `f` CLI — neither installable from this repo. The suite
  bootstraps the bucket through core when it can; where it cannot, the creds-dependent
  rungs skip **at the rung**, each printing why, and the run exits non-zero with a
  `NOT VERIFIED on this box: N of M rungs` line — because a run that covered 15 of 65
  rungs is not a green run. It never guesses at availability; see
  [`test/README.md`](./test/README.md) for the three probes that were built and measured
  wrong, and [`vaultwarden/README.md`](./vaultwarden/README.md) for `FCLI_CREDS_SRC`.
- The fj suite needs `npm install --prefix fj`, and on a bare clone it says so and exits 1 rather
  than emitting 11 `ERR_MODULE_NOT_FOUND` rows (`823c66e`). The raw `node --test fj/test/` glob still
  produces those 18 failures — the precheck lives in the runner, not in the test files — which is the
  argument for `node test/run-all.mjs` over a glob, and why that command stays red on an uninstalled
  tree instead of hiding it. Tracked separately (the install gap itself, not its reporting).
- 11 of 16 ucks have no tests at all. The runner prints `UNTESTED` for each instead
  of counting them as passes.

## Adding a uck

```
myuck/
  index.js
```

```js
// myuck/index.js
export function register(_ctx) {
  return {
    name: "myuck",
    desc: "what it does (terse)",
    run: (_argv, args) => {
      console.log("hello", args._.join(" "));
    },
  };
}
export default { register };
```

Then `git push` and `f up` (or it loads on next run).

## Running a uck's tests from a clone

Deps are **per-uck** and `node_modules/` is gitignored, so a bare `git clone`
has no installed dependencies and the suites that call them cannot run. `f`
installs them itself: core's `installDepsInTree()` runs `npm i` in every uck dir
that has a `package.json` and no `node_modules`, on both the first clone into a
store bucket and every `f up`. That path only fires through `f`, though — a
hand-made `git clone` never goes through it, which is why `f fj` works from the
store while `node --test fj/test/` in a fresh clone fails.

Two commands, in order:

```
f up                              # installs each uck's deps into ~/.f/ucks/... (or: npm install --prefix fj)
node fj/test/run-all.mjs          # then run the suite
```

A uck with deps that is missing them says so and names the exact command rather
than throwing a bare `ERR_MODULE_NOT_FOUND` — `fj/test/run-all.mjs` prechecks the
Forgejo SDK before spawning any suite, and `fj` itself reports the install remedy
when its SDK cannot load. Same rule `web-access` already follows.
