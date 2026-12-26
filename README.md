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
| `f merge-cov` | did the content approved in a PR actually land in the merge, path by path, and what else came with it. PR-scoped ladder (`COVERED` / `COVERED-WITH-RIDE-IN` / `NOT-COVERED` / `NEEDS-HUMAN` / `REFUSE`), squash and non-merge shapes refuse, `--pr <n>` resolves operands from the git host. Self-grades against 31 fixtures plus a cheater battery. See [`merge-cov/SKILL.md`](./merge-cov/SKILL.md). |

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

## f slop gate

`f slop` (the `slop` uck in this repo) scans prose and, with `--code`,
source-comment blocks for LLM slop. Every hit carries a severity in 0..1; the
default thresholds are warn-at 0.3 and fail-at 0.7. Two gates here run it:

- **pre-commit hook** (`.githooks/pre-commit`). Enable it once per clone:

  ```sh
  git config core.hooksPath .githooks
  ```

  It runs `f slop --staged --code` on the staged text files and refuses the commit on
  error-level hits; warnings print and the commit passes. `SLOP_SKIP=1 git
  commit ...` skips it once. A box without `f` on PATH prints a warning and
  passes, so a missing tool never makes a commit impossible; `SLOP_CMD="node
  /path/to/kensand-fcli-ucks/slop/test/helpers/cli.mjs"` runs the gate without
  `f`. The hook scans the whole staged file, not just your diff: pre-existing
  hits in a file you touch are reported too.
- **CI** (`.github/workflows/check.yml`, job `slop`). It runs
  `node tools/slop-gate.mjs --uck . --code`: a thin shim that calls this repo's
  built-in `f slop --diff --code` through `slop/test/helpers/cli.mjs`. The gate
  judges ONLY the lines the change adds: the tree already carries error-level hits on main (measured 2026-12-26,
  `f slop --all --code`: 2865 errors in 150 files), so a PR is not blamed for
  slop that sat on main before it. Warnings print and pass.

Before pushing: run `f slop --code` on your changed text files; fix or justify
errors. `f slop --fix --code` applies the deterministic rewrites (em-dashes,
phrase substitutions, chatbot residue, emoji). The rest is flag-only.

