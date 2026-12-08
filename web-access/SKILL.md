---
name: f-web-access
description: Web search, page/PDF/GitHub fetch and claim checking from the CLI via the pi-web-access MCP server (`f web-access`) instead of curling search engines or scraping HTML — 20+ search providers, keyless Exa by default, results stored for retrieval by responseId.
---

# f web-access — web search / fetch, driven by pi-web-access

`f web-access` is a **driver**, not a re-implementation. It spawns
[`pi-web-access`](https://github.com/nicobailon/pi-web-access) (MIT) as an MCP stdio
server, speaks MCP through `@modelcontextprotocol/sdk`, and prints the result. All
search and extraction behaviour belongs to that package: this uck is ~450 lines and
owns argument parsing, exit status, and rendering — nothing else.

Why a driver and not a port: pi-web-access is a Pi **extension**
(`export default function (pi: ExtensionAPI)`) with no CLI surface. `npm i -g`
installs `pi-web-access-mcp`, an MCP server, not commands. So the CLI seam it
publishes is MCP, and re-implementing 20 providers plus readability extraction would
be a fork that drifts on their next release.

## Setup (once)

```
cd web-access && npm install
```

Deps are **per-uck and untracked** — a fresh clone has no `web-access/node_modules`,
and `f web-access` says so rather than falling back to some other copy. Needs Node
**>= 22.14** for f and **>= 22.19** for pi-web-access.

Verify what you got:

```
f web-access tools          # 4 tools + the server version you are actually talking to
```

## Commands

```
f web-access search <query...>        search (one query; --queries for several angles)
f web-access fetch <url>              readable text for a page, PDF, or GitHub repo
f web-access check <claim>            cited passages for a claim, for manual review
f web-access get <responseId>         read a stored result — SAME invocation only
f web-access tools                    server's tool names (--json for full schemas)
```

```
f web-access search "forgejo vs gitea" --n 5
f web-access search --queries "forgejo licensing" --queries "forgejo federation"
f web-access fetch https://fcli.dev --mode raw
f web-access check "fcli requires Node 22" --fetch
f web-access get mxe5ljryz0fpir --find "response time" --find-mode fuzzy
```

Flags: `--n <k>` · `--provider <p>` (`all` searches every allowed provider) ·
`--recency day|week|month|year` · `--domain <d>` (repeatable, `-d` prefix excludes) ·
`--proxy <url>` · `--timeout <sec>` (default 120) · `--json` for the raw MCP envelope.
`--urls` is repeatable/comma-separated for multi-fetch; `--mode readable|raw|answer`
for fetch; `--find`/`--find-mode` for `get`.

## The responseId does not survive an invocation

The server's own output says *"stored as responseId … use get_search_content"*. That
advice is written for the **Pi extension**, which persists results into the session
journal with `pi.appendEntry`. The standalone MCP server has no session: results live
in that process's memory and **only the fetch cache is on disk**. Measured: the same
process retrieves a result fine; a new process answers `No stored results`.

Each `f web-access` call starts a fresh server, so `get` is effectively unreachable in
normal use. The uck says so on stderr instead of advertising a command that cannot
work. If you need the full page, read it from the **same** call:

```
f web-access search "topic" --json | jq -r '.content[].text'   # full text of THIS search
f web-access fetch https://example.org --mode raw              # whole page, one call
f web-access search "topic" --n 20                             # more results, not more paging
```

If cross-call retrieval ever matters, the fix belongs upstream (an MCP-side disk
journal) — not in a uck that would have to reimplement the store.

## Where keys live — and why not in `f creds`

Provider keys are **pi-web-access's** business. It reads `~/.pi/agent/web-search.json`
and can reuse Pi's Codex subscription auth:

```json
{ "braveApiKey": "BSA_…", "exaApiKey": "exa-…", "geminiApiKey": "AIza…" }
```

This uck does **not** read, write, or forward that file, and does not consult `f
creds`. Zero keys are needed for the default path (keyless Exa MCP). Moving keys into
the creds store would mean writing pi-web-access's config file from here, which is a
cross-tool write this uck should not own — if you want that, it is a deliberate
follow-up, not a side effect.

## Failure semantics worth knowing

- **Provider failure is a tool error, not a protocol error.** `isError: true` is how
  pi-web-access says "all providers unavailable". The uck turns that into **exit 1**
  with the server's text. `--json` prints the envelope instead, so `isError` is
  visible to a script.
- **A server that dies at startup is reported with its own stderr.** The SDK's
  message is `MCP error -32000: Connection closed`, which names none of the real
  reasons, so the child's stderr is captured and appended.
- **`--server` is not a fallback.** If the path you gave does not exist, the uck fails;
  it will not quietly run the bundled server and give you a green answer about a
  different binary.
- Every call pays a server spawn (~200-300 ms). One process per invocation, and
  `close` ends the child's stdin — asserted by the suite, because a regression there
  leaks a node process per call.

## Tests

```
node web-access/test/run-all.mjs
```

Two suites, and the split is the point:

- `test/fake.test.mjs` — 26 tests against `test/fake-mcp-server.mjs`. Offline: no
  network, no creds, no dependency install. Drives `register().run()` (what `f`
  actually calls) and asserts **real exit status** from a child process. Pins protocol
  behaviour, argv handling, and every exit path.
- `test/live.test.mjs` — 7 tests against the real server. **Skips** rather than fails
  when the dependency is absent, so a fresh clone reads as unconfigured rather than
  broken.

Bugs the suite caught, all of which were in the uck rather than the dependency:
positionals were spread into parallel searches, so `search uck contract` issued **two**
queries; `--server` silently fell back to the bundled server; a `../node_modules`
lookup resolved `/tmp/node_modules` and drove a stranger's install with exit 0; and the
`responseId` was read from a `structuredContent` field the real server does not send
(it is inside the text). `pgrep -f pi-web-access` also matches its own shell, which
made the leak test fail on a machine with nothing running.

One thing that is **upstream**, not a bug here: `fetch https://fcli.dev` failed 1 time
in 6 identical runs with pi-web-access's own `fetch failed`. The live suite therefore
asserts the uck's contract (text on success, exit 1 plus the server's reason on
failure) rather than that a URL always loads — a test that blamed this repo for a
provider's bad minute would just train everyone to ignore it.
