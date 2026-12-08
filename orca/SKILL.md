# f orca — the Orca CLI, terse

An uck that wraps the `orca` CLI so an agent can drive bots, items, workers, worktrees and
automations without re-deriving a huge `--help` surface every call. Reshaped commands read the
CLI's OWN `--json` output, never its prose. Anything not reshaped is byte-exact raw passthrough.

## Commands

```
f orca who                          this chat's bot/agent/session + this server
f orca bots                         bots: name, agent, purpose, id address
f orca chats [--bot <n>] [--all]    chats: title, last asked, last said
f orca status [--raw]               one screen: server, bots, open items, live work
f orca item [ls|new|show|set|done|cancel|comment|link|reassign]
f orca work [ls] [--bot <n>]        work a bot started: state, PR, age, source
f orca worker <start|send|list>     wraps `orca orchestration ...`
f orca connectors [--offer <svc>]
f orca ps [--since <age>] [--limit <n>]
f orca automations <verb> ...       ls|show|create|edit|remove|run|runs|cancel-run|
                                    watch-pr|trigger-options
f orca <anything else>              raw passthrough (433 commands stay reachable)
```

## The exit-code contract (this is the important part)

**The upstream `orca` CLI's exit codes do not describe its results.** Measured:
`orca bot item show <n>` and `orca bot connectors` exit **1 while returning `ok: true` payloads**.

So:

- **Reshaped commands** (`who`, `bots`, `chats`, `status`, `item ls|show`, `work`, `ps`, ...) exit
  `0` when the payload says `ok: true`, and non-zero only when the payload actually failed or could
  not be parsed. Do not "fix" this to mirror the CLI.
- **Raw passthrough keeps the CLI's own exit status**, byte for byte, because a caller piping
  passthrough output expects the CLI's semantics.

Practical rule when using plain `orca` by hand: **read the payload, never the status code.**

## Flags are split into two kinds, on purpose

`has(flag)` (aka `bool`) means "was seen"; `value(flag)` returns the value only for flags the uck
treats as value-taking (`OUR_VALUE_FLAGS`). One set for both made `--bot Maw` answer true for
`--all`, silently dropping flags on every guarded branch. If you add a value-taking flag, add it to
`OUR_VALUE_FLAGS` or it will read as a boolean.

## Orca exit codes that are normal-but-confusing

- `bot item show` / `bot connectors`: exit 1, `ok: true` (see above).
- `bot item|work|chats` need `--bot <name>` outside a bot chat; `bot item add` is refused for
  non-bot callers.
- `bot item cancel` requires `--reason`.
- `bot item set --comment` only applies **with** `--status`; to add a comment alone use
  `bot item comment`.

## Provider routing (two pi providers, same model)

`~/.pi/agent/models.json` defines both, model id `ai` on each, 256k context, same weights:

- **fennec** — `10.1.0.6:8000`, radiance, **tensor-parallel across 4 cards** (~31 GiB each). Fast,
  power hungry. Exposes reasoning efforts `none|minimal|low|medium|xhigh`.
- **guanaco** — `10.1.0.7:8000`, sglang, single server. Slower, energy efficient. Does **not**
  expose a capability/effort list, so do not assume an effort flag works there.

Because the model id is identical, `--model` is what switches machines: pass `--model guanaco/ai`
to run a worker on guanaco, `--model fennec/ai` for fennec. Omitting it inherits the launching
session's provider — which is fennec for Maw's own chat today, so "default" is the expensive box.
