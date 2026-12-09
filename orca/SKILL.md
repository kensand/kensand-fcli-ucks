---
name: f-orca
description: Drive Orca (bots, items, workers, worktrees, automations) from the CLI with `f orca` — terse one-fact-per-line rows plus faithful raw passthrough, instead of re-reading the 433-command `orca --help` surface.
---

# f orca — the Orca CLI, terse

`orca` is enormous (433 commands, several pages of help per verb) and its human
output is long prose. This uck is a thin front end: the handful of verbs an agent
calls constantly get reshaped into one-fact-per-line rows, and **everything else
is raw passthrough**, so nothing in Orca is unreachable. Zero deps, no
credentials — it talks to the same runtime `orca` does.

Binary: `$ORCA_CLI_COMMAND` if set, else `orca` on PATH. Requires a running Orca
runtime (`orca status` to check).

## Commands

```
f orca who                          bot / agent / workspace / session / server
f orca bots                         bots: name, agent, state, id address, purpose
f orca chats [--bot <n>] [--all]    chats: id, home/open, title, last asked, last said
f orca status [--raw]               one screen: server, bots, open items, live work
f orca item [ls|new|show|set|done|cancel|comment]
f orca work [ls] [--bot <n>]        work a bot started: state, PR, age, source
f orca worker <start|send|list>     `orca orchestration worker-start|send|worker-list`
f orca connectors [--offer <svc>]   which tool each service uses, who it acts as
f orca ps [--since <age>] [--limit <n>]
                                    worktrees + each open agent and what it was asked
f orca automations <verb>           ls|show|create|edit|remove|run|runs|cancel-run|
                                    watch-pr|trigger-options (flags verbatim)
f orca <anything else>              raw passthrough to `orca ...`
```

`--json` on any reshaped command prints the CLI's **own** payload instead of the
terse rows. Exit codes: `0` the CLI answered · `1` it refused or failed · `2`
usage — see "Two exit-code rules" below.

## What each one actually gave me (real output, this machine)

```
$ f orca who
bot: Maw  address: bot:Maw  id: bot:144dfe6f-2942-4f16-849c-7bd448278f48
agent: pi
workspace: searobin  branch: agent/searobin  path: /home/kenny/orca/workspaces/kensand-fcli-ucks/searobin
orca session: orca_session_id:2025ff84-…  live: true
server: local  runtime: 01067454-…  appVersion: 1.4.299  state: ready

$ f orca bots
bot:Maw  pi  active  bot:144dfe6f-…  chats:1
  Maw: Maw is kenny's primary bot: he spots work across kenny's projects…

$ f orca item ls --bot Maw --all
#1  in_progress  Add an f orca uck to kensand-fcli-ucks  for:Maw  links:1  7m
counts: 1 in_progress

$ f orca work ls --bot Maw
ctx_0907038ac880  working  Add f orca uck  pi  wt:searobin  from:Home  7m

$ f orca status
server: local  runtime ready  app running pid 2658437  v1.4.299
this session: orca_session_id:2025ff84-…  live: true
bots: 1 (Maw)
my items: 1 open
  #1  in_progress  Add an f orca uck to kensand-fcli-ucks  7m
live work: 1
  ctx_0907038ac880  working  Add f orca uck  searobin  7m
workers live: 1
  ctx_0907038ac880  ready/in_progress  pi  local
worktrees: 5 (2 with live agents)
  cichlid  active  32m
  searobin  bot:Maw  working  7m
```

## Gotchas worth knowing (all measured, not inferred)

- **Two exit-code rules, and both are deliberate.** A reshaped command exits
  `0` when the CLI answered (`ok: true`) and `1` when it refused. Upstream is not
  that consistent: `orca bot item show 1 --bot Maw` and `orca bot connectors`
  both **exit 1 while returning a complete, successful payload**, so copying the
  CLI's status would report a good answer as a failure. Raw passthrough keeps the
  CLI's own exit code instead, since there you asked for that command.
- **`--bot <name>` is required unless the CLI already knows whose chat this is.**
  `orca bot item list` / `bot work list` / `bot chats` refuse with
  `Name the bot with --bot, or run this from the bot's chat.` from a plain
  terminal. `f orca status` fills it in when exactly one bot exists.
- **`item new` / `item set` / `item done` only work from a bot's own chat.**
  From a worker terminal the CLI answers `Only a bot writes items, from one of its
  own chats.` — that is the CLI's authorisation rule, not a bug here; the uck
  passes it through verbatim so you see the real reason.
- **`f orca who` does not trust `orca worktree current`.** Run from a directory
  that is not an Orca workspace, `worktree current` still returns *some*
  worktree instead of failing, so `who` matches `process.cwd()` against
  `worktree ps` paths and says `workspace: not Orca-managed (<cwd>)` when
  nothing contains it.
- **`ps` tells you which hosts it did NOT look at.** A paired server listed under
  `hosts NOT covered` may still have workspaces; an empty answer is not evidence
  of absence. The row cap is shared across hosts.
- Item statuses are `planned|in-progress|waiting|needs-you|done|canceled`.
  `--status open` is rejected by the CLI; pass the names.
- `f orca` with no args prints usage and exits `2`. Errors are always ONE line
  beginning `f orca: ` — never a usage wall.

## Passthrough: what is reshaped and what is not

Reshaped (from the CLI's own `--json`, never from prose): `who`, `bots`, `chats`,
`status`, `item ls`, `item show`, `work ls`, `ps`, `connectors`, `automations ls`.

Everything else — `artifacts`, `repo`, `terminal`, `tab`, `plugin`, `gmail`,
`automations create|watch-pr`, `orchestration check|task-*|worker-show`, and all
~400 other verbs — is `spawnSync(orca, argv, { stdio: "inherit" })`: byte-exact
output, the CLI's exit code, no injected defaults. That is deliberate: mirroring
433 commands here would be stale before it shipped, and any reshape of a TTY
writer or of output a caller parses is a place to lose bytes.

`f orca worker start|send|list` and `f orca automations <verb>` forward your
flags **verbatim** and do no validation of their own — the CLI's own error is
what you get, which is the error that is actually true.

## Why it forces `--json` on the reshaped verbs

The terse rows are built from the machine-readable payload. Reading the prose
help instead yields an *empty* result rather than an error, and an empty result
on a discovery command reads as "there is nothing" — the first build of this uck
printed `no bots on this server` right next to an `orca bot list` that had just
printed a bot. So a reshape always asks for `--json`; `--json` from you means
"print that payload instead of my rows".

## Tests

`node --test orca/test/` — 13 tests, offline: a fake `orca` records the argv the
uck forwards, which is what pins flag fidelity (`--json` reaches the CLI, a value
flag never lights up an unrelated boolean flag, passthrough is untouched) and
what fails when those regress.

## Provider routing (two pi providers, same model)

`~/.pi/agent/models.json` defines both, model id `ai` on each, 256k context, same weights:

- **fennec** — `10.1.0.6:8000`, radiance, **tensor-parallel across 4 cards** (~31 GiB each). Fast,
  power hungry. Exposes reasoning efforts `none|minimal|low|medium|xhigh`.
- **guanaco** — `10.1.0.7:8000`, sglang, single server. Slower, energy efficient. Exposes **no**
  capability/effort list, so do not assume an `--effort` value works there.

Providers were consolidated on 2026-12-09 into ONE provider, `llm.kensand.net`, whose model ids
*encode the machine*: `fennec-ai` and `guanaco-ai`. So the switch is the model id, not the provider —
`--model llm.kensand.net/guanaco-ai` runs a worker on the efficient box,
`--model llm.kensand.net/fennec-ai` on the fast one. Bare `fennec/ai` and `guanaco/ai` no longer
resolve; `settings.json` `defaultProvider`/`defaultModel` now read `llm.kensand.net` / `fennec-ai`.
Omitting `--model` inherits the launching session's model, which is the fennec (expensive) box.

## Flag handling: `bool` and `value` are not synonyms

`a.bool(n)` means "flag n was seen"; `a.value(n)` returns a value only for flags in
`OUR_VALUE_FLAGS`. The first version kept one set for both, so `--bot Maw` answered true for
`--all` and silently dropped the flag on every guarded branch. **Any new value-taking flag must be
added to `OUR_VALUE_FLAGS`** or it reads as a boolean.

That last rule is true ONLY for a flag a reshaped verb consumes, and following it as a blanket
command breaks the other half of the uck. A raw-passthrough verb (`item add`, `item done`,
`item cancel`) must NOT list its flags: parse() would eat the value token out of an argv the uck
does not own. That leaves raw-path flags with a trap no `bool`/`value` pair can escape, measured
against `orca bot item add --title …`:

- `a.value("title")` is permanently `undefined` — so a guard on it is UNSATISFIABLE and can only
  ever answer "no".
- `a.has("title")` is **not** the fix. It is defined as `vals[n] !== undefined`, which is exactly
  `value(n) !== undefined`, so on an unlisted flag it is `undefined` too. Swapping one for the
  other is a no-op.
- `a.bool("title")` reads `seen`, so it is `true` for every case including the broken ones.

So on a raw path, test presence on the token stream with `flagHasValue(tokens, name)`, which also
handles the two forms `parse()` cannot see at all: inline `--title=x` (upstream accepts it; a
space-only parser would wrongly refuse a valid call) and `--title -` / `-file` (a single short dash
IS a value upstream, while a following LONG flag is not). Do not "fix" a dead `a.value()` read by
adding the flag to `OUR_VALUE_FLAGS` — that is the lever that silently rewrites the forwarded argv.

Source-shape tests must scan code with line comments stripped: this file's comments quote the very
patterns they document, so a raw-file scan reads a paragraph about a defect as a live defect.

## Orca CLI quirks worth knowing (all measured)

- `bot item cancel` requires `--reason`; `bot item set --comment` only applies **with** `--status`
  (to comment alone, use `bot item comment`).
- `orca automations create` has **no `--prompt-file`** (unlike `bot reply --text-file`): long prompts
  go in as `--prompt "$(cat file)"`.
- `bot item|work|chats` need `--bot <name>` outside a bot chat; `bot item add` is refused for non-bot
  callers.
- `--status` takes `planned|in-progress|waiting|needs-you|done|canceled` (not `open`).
- `item show --json` puts `version` deep in the payload — grep for `"version"`, do not assume line
  order when scripting `--expected-version`.

## Secrets and credentials (rules learned the expensive way, 2026-12-08)

A leaked credential cannot be un-leaked by deleting the file that held it, so the job here is to never
print one, and to identify one **by hash** when you must tell secrets apart.

**Never read a credential file with a field split or a `cat`.** `~/.git-credentials` is one
`https://USER:TOKEN@host/path` per line, so `awk -F: '{print $3}'` prints a live token plus the host, and
an off-by-one field index is how a real PAT ended up in a chat transcript today. The safe shapes are:

```sh
# BAD - prints a whole credential
awk -F: '{print $3}' ~/.git-credentials
cat ~/.git-credentials

# GOOD - host and a truncated prefix only
python3 - <<'PY'
import re
for i, l in enumerate(open('/home/kenny/.git-credentials'), 1):
    host = re.search(r'@([^/]+)', l)
    tok  = re.search(r':([A-Za-z0-9_\-]{40,})@', l)
    if tok: print(i, host.group(1), tok.group(1)[:8] + '...', 'len', len(tok.group(1)))
PY
```

**Tell secrets apart by digest, never by printing them.** `sha256(value)[:12]` answers "is the leaked
string the same as creds entry X?" with zero exposure. That is how today's leak was identified as the
`gh-fcli` value without ever echoing it.

**Never interpolate a secret into argv, a URL, or a committed file.** `git push` with an inline token puts
it in the process list and the shell history. Use a per-invocation helper instead:

```sh
git -c credential.helper=/path/to/helper.sh push   # helper prints protocol/host/username/password
```

**`f creds get --raw` still REDACTS.** Without `--secrets` it returns a placeholder, so a comparison done
without it silently compares a fake string and yields a confident wrong verdict.

**GitHub credentials are ORG-scoped, not read/write.** `gh-token` writes `kensand/*` and is 403 on
`fclidev/*`; `gh-fcli` writes `fclidev/*` and is 403 on `kensand/*`. Both authenticate as `kensand`.
`f gh` defaults to `gh-token`, so a write to `fclidev` needs `--token` with `gh-fcli`. A 403 from a
fine-grained PAT is a **scope** signal, not a "read-only token" signal.

**A permission field is not enforcement, and neither is one transcript.** `permissions: {admin:true, push:true}` and a readable
`branches/main/protection` describe the ROLE your token appears to have, not what the server lets you do.
The decisive test for git write is `push --dry-run <remote> <sha>:refs/heads/<branch>` (or a throwaway
branch you then delete); the decisive test for protection is tripping it. Two wrong "it can/would bypass X"
claims today both came from reading a field instead of the wire.

**The cheap, non-mutating way to ask "can this PAT act on this repo?"** is a `DELETE` on a ref that does
not exist. The reply distinguishes a scope refusal from a missing object, and it cannot change anything:

```
gh-token  kensand/kensand-fcli-ucks  422 Reference does not exist      <- can act here
gh-token  fclidev/fcli               403 Resource not accessible ...   <- cannot see this repo
gh-fcli   kensand/kensand-fcli-ucks  403 Resource not accessible ...   <- cannot see this repo
gh-fcli   fclidev/fcli               422 Reference does not exist      <- can act here
```

Use it instead of guessing from a `permissions` block or from a git-side 403: **GitHub's git-over-HTTPS 403
names a PRINCIPAL ("denied to kensand"), not a credential**, and every one of your PATs authenticates as
`kensand` — so a git 403 can never tell you *which* token failed. Attribute a failure only to something you
can observe.
