---
name: f-fj
description: Call the Forgejo/Gitea API via `f fj` (issues, PRs, pipelines) instead of raw curl or the fj CLI. Uses the token from f creds.
---

# f fj — Forgejo/Gitea API

`f fj` wraps the @llamaduck/forgejo-ts SDK (all 491 /api/v1 endpoints). Run it **inside a clone** of the instance: the base URL is resolved from the git origin, and the token comes from `f creds` under the instance host name.

## Auth (once per machine)

```
f creds unlock            # if locked (daemon holds the scrypt+AES-GCM key)
f creds set forgejo.kensand.net <token>
```

## Commands

```
f fj ls [query]                  list/search endpoint names (491)
f fj call <name> [json]          call a named endpoint; json = {key:val, body:{...}}
f fj call <name> -f file         read params from file
f fj <METHOD> <path> [json]      raw call; the json's body key is the request body
f fj whoami                      userGetCurrent (needs auth)
f fj urls                        show resolved base url + token source
f fj runs [newest|<id>]          list/show action runs
f fj joblogs <id> [grep]         download + grep a run's job logs
f fj pr check [number]           PR + CI status (default: PR of head branch)
f fj pr create [--head b] [--base b] [--title t] [--body text|-|--body-file p]
                                 open a PR. head = current branch, title = its last
                                 commit subject, base = origin/HEAD (else main).
                                 Fails if a PR is already open for the branch.
f fj pr merge [number] [-m s]    merge a PR (squash|merge|rebase, default squash)
f fj pr review [number] <approve|request-changes|comment> [-b text]
f fj pr status <sha|ref>         commit CI status (e.g. HEAD, origin/main)
f fj pr open                     list open PRs of the current repo
```

`runs`, `joblogs`, and `pr` take `--repo <owner>/<repo>` to target a repo other than the current git origin. In `joblogs`/`runs --joblogs`, any leftover bare token is the grep pattern: `--repo`, `--job` and `--out` each consume their value, so a flag value is never mistaken for the pattern.

`--repo` works in either position — `f fj pr --repo o/r open` and `f fj pr open --repo o/r` do the same thing (the global position is what `f fj help` advertises, and it used to push the verb out of its slot and answer with a usage block).

Which INSTANCE a request goes to is decided by what you typed, never by where you happen to be standing. `--repo <host>/<owner>/<repo>` naming the instance this clone already resolves is carried out; naming a DIFFERENT one with no `--url` on the line is refused, because run ids, PR numbers and branch names are per-instance and an operation aimed at one instance and carried out on another is indistinguishable from success. `--url` on the same command line settles it.

`json` arg, on a raw `<METHOD> <path>` call. **The wire contract (item 120, 2026-12-12):
a write body goes out as `application/json`.** Nothing about the payload's shape picks the
encoding any more, and no raw route is form-encoded. Every shortcut here has dropped
somebody's payload, so the rules below are what was measured on the live instance:

```
f fj PATCH repos/<org>/<repo>/issues/1          '{"title":"retitle"}'     # flat key = field (JSON)
f fj PATCH repos/<org>/<repo>/issues/1          title=retitle milestone=3 # key=value = same fields
f fj PATCH repos/<org>/<repo>/issues/1          '{"body":{"title":"x"}}' # body key = payload
f fj POST  repos/<org>/<repo>/issues/1/comments '{"body":"comment text"}'
f fj POST  repos/<org>/<repo>/issues/1/comments -f comment.json          # the file's bytes ARE the body
f fj GET   repos/<org>/<repo>/issues            '{"state":"open"}'        # GET keys = query params
```

- On POST/PUT/PATCH a **flat key is a body field, sent as `application/json`** — never a query
  param. This instance *applies* a query string to a PATCH (`?title=X` with an empty
  body returned 201 and renamed the issue, verified with curl), so the old
  query-string reading did write: by accident, over a transport whose own contract
  says a body may be absent. A query string belongs in the path (`…?foo=bar`).
- A `body` key is the payload and is **never unwrapped**. A `body` key holding a
  **scalar goes out as that named field inside a JSON document** (`{"body":"text"}` →
  `{"body":"text"}` on the wire). It used to travel as the form pair `body=text`;
  re-measured on the comment route for this change (issue 474 of kensand.net/607-infrastructure,
  2026-12-12, comments 51700/51701, created then deleted): the form pair gave 201, the
  JSON field document gave 201, and a **bare** JSON string gave 422
  "cannot unmarshal string into structs.CreateIssueCommentOption". A bare scalar is
  therefore refused; the named field is not.
- **`key=value` arguments still work on the raw path** (they exist because shells mangle
  JSON args) and now ship as the same JSON object: `title=a&b=c milestone=3` →
  `{"title":"a&b=c","milestone":3}`. Which argument form a call is, is decided by the first
  token's **shape** — a token that opens with `{`, `[` or a quote is a JSON document, and only
  a token that could be a field name (`name=value`) is a pair. Never by whether a token
  happens to parse. A non-pair token among pairs is a refusal rather than a silent drop.
- **A `=` in a payload is never a pair separator.** Base64 pads with `=`, so any `content` or
  `sha` field whose plaintext length is not a multiple of 3 carries one, and a token that
  opens with `{` but does not *parse* is a document that broke in transit — not a field name.
  Reading it as one is how `f fj PUT …/contents/<path> '{"content":"<base64>"}'` committed an
  **empty file** and printed a commit SHA (item 145): the field name became `{"content":"<b64`,
  `content` was absent, and `UpdateFileOptions` does not require it. A document-shaped argument
  that fails to parse is exit 1 with zero requests. **For file writes, prefer `-f payload.json`**
  — a file's bytes cannot be mangled by a shell, and `-f` is what to reach for when a JSON
  argument gets refused.
- **An argument that is not a JSON object is refused on a write, and it never goes out
  bodiless.** `'"{"a":1}"'` (a double-encoded payload), `42`, `true`, `[1,2]`, and an
  argument that is not JSON at all used to end the argument parsing and be *dropped*, so the
  request went out with no payload and the instance answered 201 over the unchanged object.
  Now each is exit 1 with the value named, and zero requests.
- **`-f <file>` plus an inline `{...}` is a refusal, not a precedence.** `-f` shipped so a
  file's bytes reach the wire verbatim (and they do: the file's own text is the body, so an
  array document stays an array); whichever source a precedence picked, the other would have been
  dropped from a write and the response would have looked the same. A scalar file and `-f` on
  GET/DELETE are refused for the same family of reason.
- `body` **plus** other keys is a refusal, not a guess: those keys cannot be query
  params (they would apply as fields) and cannot be fields (a body was named).
- **One raw route wants a FLAT body: `POST …/pulls/<n>/merge`** takes
  `{"Do":"merge|squash|rebase"}` at the top level, so `{"body":{"Do":"merge"}}` is not a
  payload there — the route never reads a `body` object and answers `[Do]: Required`,
  which is the same wording a permission refusal uses. `f fj` refuses that shape before
  sending and prints the flat form; it never rewrites the caller's JSON, because
  unwrapping `{body: X}` is the transformation that breaks the comment shape elsewhere.
  This is a SHAPE refusal, not an encoding exception: the flat body goes out as JSON too.
  Every other raw route takes `body:{…}` for its payload.
- **A rejected write exits non-zero, and a write answered with no body exits non-zero
  too.** The error line carries the HTTP status and the raw response body, so a 403
  (you may not) and a 422 (wrong shape) are not the same sentence, and a proxy's HTML
  error page is not reported as `request failed`.
- **A refused READ is reported the same way** (fixed 2026-12-16, item 282). Empty stdout
  means one thing only: the instance answered 2xx and had no rows. A 401/403/404/500 on
  `pr open`, `pr ls`, `pr check`, `pr status` or their CI sub-requests is one `f: API
  error … (HTTP <status>)` line on stderr and exit 1 — it is no longer flattened into
  `list failed` / `not found`, and it can no longer print a healthy-looking header with
  exit 0. So a caller distinguishes the two states by **exit code first** (`$? 0` = the
  answer is on stdout, `$? 1` = the answer is on stderr), and never by whether stdout is
  empty: `f fj pr open` printing `no open PRs` and exit 0 is a real empty result, while
  silence plus exit 1 is a refusal. Until that fix the verbs read a body that
  `makeClient` had deliberately left as a STRING, so a real 200 list answered
  `list failed` (exit 1) and a real 200 status answered `undefined: undefined`
  (exit 0) — both directions of that confusion are pinned by
  `test/read-error-not-empty.test.mjs`.
- **POST/PUT/PATCH with nothing to send is a usage error, not a request.** With no
  argument — or `{}`, `{"body":null}`, `{"body":""}` — the SDK fires the request
  anyway, the instance answers 201 with the UNCHANGED object, and `f fj` exits 0.
  That was reproduced live on the shipped tree on 2026-12-11, and it is why raw curl
  looked like the only safe transport. Whether a body is *required* is the endpoint's
  business (an empty comment POST is answered 201, an empty review POST
  `[Body]: Required`), so `f fj` refuses at the one thing it can know: you named a
  body-taking verb and gave it nothing.

`f fj call` is different and unchanged: there, flat keys are path/query params and
the payload still lives under `body:{…}`.

## Common replacements

| Raw | f fj |
| --- | --- |
| did this PR's CI pass? | `f fj pr check` (no number = PR of your branch) |
| open a PR for the current branch | `f fj pr create` (add `--body-file` for a long description) |
| merge a PR | `f fj pr merge <n>` |
| approve a PR | `f fj pr review <n> approve` |
| CI status of a commit | `f fj pr status HEAD` |
| list open PRs on origin | `f fj pr open` (or `f fj call repoListPullRequests …`) |
| get a PR | `f fj call repoGetPullRequest {owner,repo,number}` |
| create/update an issue | `f fj call issueCreateIssue {owner,repo,body:{title,body}}` |
| list repo issues | `f fj call issueListIssues {owner,repo,state:"all"}` |

Find the exact endpoint name with `f fj ls <word>` when unsure (e.g. `f fj ls pipeline` for CI, `f fj ls issue` for issues).

## Gotchas

- **A dropped body looks like a gate refusal, not like a failure.** `POST …/merge`
  answering `[Do]: Required` is that endpoint's real answer to an *empty* body — the
  caller's `{"Do":"merge"}` never went out, and the two ways that happens are nesting it
  under `body` (rejected locally now, with the flat form printed) and a wrapper that
  cannot serialise it. A *2xx over an empty body* is the worse twin: nothing is refused,
  nothing is written, and the command prints the unchanged object. That half was live in
  this uck until 2026-12-11 (`PATCH` with no body key → 201, object unchanged, exit 0)
  and is what `fj/test/raw-body.test.mjs` refuses at the CLI instead of sending; a write
  whose response carries no body at all now exits non-zero too
  (`fj/test/api-error-report.test.mjs`). If a body cannot be serialised, fail loudly; an
  empty request presented as a completed call is the lie this rule exists to stop.
- **Reviews: the body says `event=APPROVED`, never `APPROVE`.** Approve and request-changes are
  the *same* endpoint — `POST /repos/{owner}/{repo}/pulls/{index}/reviews` (plus
  `.../reviews/{id}` for the two-step submit); there is no approve-only route, and
  the only difference between the two operations is the enum string. This instance
  speaks the Forgejo-native enum (`APPROVED | REQUEST_CHANGES | COMMENT`), not
  GitHub's `APPROVE`, so a raw call that sends `APPROVE` is rejected. The CLI
  argument is case- and separator-insensitive: `approve`, `APPROVED`,
  `request-changes` and `REQUEST_CHANGES` all go out as the right enum. A failed
  review reports the HTTP status it got back — 403 (cannot approve), 409 (a review
  already exists) and 422 (bad enum) do not read alike. Raw call, if you bypass the helper
  (the argument must be valid JSON — see the `json` arg section above):
  `f fj POST /repos/<o>/<r>/pulls/<n>/reviews '{"body":{"event":"APPROVED"}}'`.
- No token: `f fj` fails immediately and says whether creds are locked or unset. Fix with `f creds unlock` / `f creds set <host> <token>`, or pass `--token <tok>`.
- **All creds access goes through `credsApi.resolveCred` — there is one
  interface, and it is not this uck's to reimplement.** `f fj` reads no
  `~/.f/.creds-daemon`, opens no `~/.f/.creds.sock`, and matches no creds error
  text; `resolveToken()` is a few lines that call creds and pass its
  `reason`/`credHint` through. That is the fix for a real split-brain: six ucks
  each kept a copy of creds' lockfile check, `f creds unlock --permanent` stores
  `ttl: null, permanent: true`, every copy tested `!lf.ttl` and declared a
  permanent session "expired at t=0" — so `f fj whoami` said `creds are locked`
  while `f creds status` beside it said `unlocked (permanent)`. If those two
  commands ever disagree again, the bug is that something reads the lockfile
  again; grep for `.creds-daemon` and delete it, do not add a second reader.
  This rule (C0) has no spec document: it is enforced by tests, so cite those.
  `gh/test/creds-permanent-unlock.test.mjs` › `"resolveCreds ORDER: the lockfile
  is not read when a credsApi exists"` asserts the ordering mechanically — it
  locates `resolveCreds()` in `gh/index.js` and fails when
  `credsUnlocked()` is reachable before `credsApi.resolveCred`. Run it with
  `node --test gh/test/`.
- A permanently unlocked store **restarts its own daemon** after a reboot or OOM
  kill. `f fj` triggers that the same way `f creds ls` does, so a fresh boot needs
  no human. It never prompts: a store with no permanent unlock reports `locked`.
- `--url <base>` overrides the git-origin base (e.g. for a repo not on the instance you're standing in).
- `--wait [sec]` blocks until a cred appears (default 300s) — useful in jobs that start before a human unlocks creds.

## Never drop a caller's body (the class rule)

A request-body wrapper that "understands" payloads is a wrapper that drops them.
Two failures measured 2026-12-06 on forgejo.kensand.net had the same shape — the
command answered something that READS as success while the caller's payload never
went out:

- `call repoCreatePullReviewRequests … body:{reviewers:["paw"]}` answered **201
  with `[]` and attached nobody**. The PR sat unreviewed and paw's absence was
  diagnosed as capacity for an hour, because a 201-that-attached-nobody is
  indistinguishable from "paw is slow".
- `POST …/pulls/<n>/merge` answered **`API error [Do]: Required`** — which is that
  endpoint's real answer to an *empty* body. The `{"Do":"merge"}` in the caller's
  hand never went out. A dropped required body looks exactly like a gate refusal.

The rule this uck must keep: **the caller's body is data. Pass it through key for
key, case for case, array for array, nesting for nesting.** The only permitted
transformations are (1) filling `{slot}` templates in a path from the path params in the endpoint usage string,
and (2) parsing a `body` that arrived as a JSON *string*, because a quoted
`'{...}'` from a shell is the caller's intent to send the object. Explicitly
forbidden: case-folded key matching, rebuilding a body from loose keys, and
unwrapping a one-key `{body: X}` to `X` — that last one breaks the comment shape,
which legitimately *is* `{"body":"..."}`, so it came back as `[Body]: Required`
again with a new name. A request the caller gave no body to carries no body: never
dress a payload-less POST in `{}` to look complete. If a body cannot be
serialised, fail loudly; an empty request presented as a completed call is the lie
this rule exists to stop.

Where it can still bite here: the `call <name> key=value` path parses each `k=v`
with `JSON.parse` only when the value looks like JSON, and **silently ignores a
token with no `=`**. It also maps flat keys onto path/query params, so a body key
must arrive inside `body:{…}` and never be inferred from a loose argument. That
parser is the closest thing left to the defective wrapper.

History: fcli core briefly carried a `src/ucks/fj-http.ts` implementing this rule
and asserting the outgoing JSON in 12 cases. It was deleted in fcli@5309a86 —
nothing imported it, no build ever emitted it, and its tests passed anyway because
a vitest alias let them import the module directly. The rule is this section and
this uck's own tests, not a module core cannot change.
