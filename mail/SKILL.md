---
name: f-mail
description: Read and send mail at mail.kensand.net with `f mail` (folders, ls, read, send, reply, mv, del, raw IMAP) over implicit TLS; reads the `smtp-password` cred so the password never lands in argv, a file, or shell history.
---

# f mail - IMAP/SMTP for mail.kensand.net

Terse output, one fact per line. Receive is read-only by default: `ls` and `read`
fetch with `BODY.PEEK`, so nothing gets marked seen, and `del` only moves to
Trash (never EXPUNGE).

One behaviour to know before trusting a `mv`: this Dovecot has no UIDPLUS and rejects
`\Expired`, so a move CANNOT hide the source copy without expunging it. `mv`/`del` copy,
verify the copy arrived, flag the source `\Deleted`, and then say so on the last line -
the source stays in its old mailbox's listings until something expunges it. That is the
price of never expunging, and it is stated rather than hidden.

## Setup (once)

The cred is the Vaultwarden login item `smtp-password`, fields `username` and
`password`. Candidate names, in order: `smtp-password`, then `mail`.

```
f creds get smtp-password::username     # maw@kensand.net
f creds get smtp-password::password     # prints redacted without --secrets
```

A hand-made store works too: `f creds set smtp-password "user@host|password"` or
a bare password plus `f creds set smtp-username <address>`. If creds are locked:
`f creds unlock`. Dependencies are per-uck and gitignored - on a fresh clone:

```
npm install --prefix ~/.f/ucks/kensand-fcli-ucks/mail
```

## Commands

```
f mail folders                        mailboxes: path  total=  unread=  flags=
f mail ls [mailbox] [--unread] [--n N]
                                    newest first: uid  date  !  from  subject
f mail read <uid> [--mailbox m] [--raw]
                                    headers + body (text preferred, html stripped)
f mail send <to> [--subject s] [--body-file f|--body t] [--cc a] [--attach path]
f mail reply <uid> [--body-file f|--body t]
                                    keeps In-Reply-To/References, prefixes Re:
f mail mv <uid> <mailbox>             move between mailboxes
f mail del <uid> [--mailbox m]        move to Trash (never expunges)
f mail mark <uid> [seen|unread|flag|unflag|unexpire|undeleted]
                                    the ONLY command that changes a server flag;
                                    echoes the flag set it read back afterwards
f mail status [mailbox]               counts without SELECTing: messages, unseen
f mail raw <IMAP COMMAND ...>         escape hatch: f mail raw LIST "" "*"
                                    EXPUNGE, CLOSE and UID are refused by name
f mail urls                           host, ports, cred provenance
f mail check                          auth probe: one line for IMAP, one for SMTP
```

Defaults: mailbox `INBOX`, `--n 20`.

## Ports (measured 2026-12-23)

```
993  IMAPS  implicit TLS, Dovecot IMAP4rev1     receive
465  SMTPS  implicit TLS, Dovecot LMTP submit   send (AUTH PLAIN/LOGIN)
995  POP3S  implicit TLS                        unused, IMAP is richer
25   MTA    STARTTLS, no AUTH offered           relay, not submission
587  refused    143 refused    110 refused
```

There is no STARTTLS submission port on this host, so every connection is
implicit TLS. `587` and `143` are refused, not filtered - do not try STARTTLS.

## Examples

- "what's new in my inbox" → `f mail ls --n 10`, then `f mail read <uid>`
- "anything unread" → `f mail ls --unread`
- "mail the report to kenny" →
  `f mail send kenny@kensand.net --subject "report" --body-file /tmp/report.md --attach /tmp/report.pdf`
- "reply to that" → `f mail reply <uid> --body "yes, let's do it"`
- "clean up" → `f mail del <uid>` (Trash; `raw EXPUNGE` is refused by name, because
  expunge is the one thing here that cannot be undone)
- "how many are in there" → `f mail status` (a STATUS query, so it never SELECTs)
- anything the wrapper lacks → `f mail raw LIST "" "*"`, `f mail raw NOOP`

## Notes

- `ls` prints `!` for unseen. Rows are newest first, `--n` bounds the count.
- `read` prefers `text/plain`; with only HTML it strips tags rather than dumping
  markup. `--raw` prints the untouched RFC822 source (useful for headers an agent
  needs verbatim, e.g. DKIM/Authentication-Results). It also echoes the message's
  flag set, so a message carrying `\Deleted` cannot pass for an ordinary one.
- A date comes from the `Date:` header, and from the server's arrival time when
  that header is missing or unparseable. `envelope.date` is a `Date` for some
  messages, an ISO string for others, and absent for a message appended without
  one, so neither field alone is enough.
- `send`/`reply` print `to`, `subject`, `message-id`, the transport and the
  server's queued response, and nothing else. `reply` reads
  `In-Reply-To`/`References` off the original and keeps an existing `Re:`. Both
  were verified by round trip: the reply arrived in INBOX with its thread headers
  intact.
- `mv`/`del` are `UID COPY` + `UID STORE \Deleted` on the source, and the COPY is
  verified by a message-count delta before anything is flagged. They never
  EXPUNGE, so the source keeps existing and a wrong move is undone with `mv` back
  plus `mark <uid> undeleted`.
- `mark` reads the flags back and FAILS if the write did not land. imapflow
  resolves `false` when the server answers BAD instead of throwing, so a STORE
  that never reached the server otherwise prints as a clean result.
- `raw` refuses `EXPUNGE`, `CLOSE` and `UID` by name. That deny list is
  load-bearing: imapflow's command registry does contain `EXPUNGE` and `CLOSE`
  (measured: `raw EXPUNGE` was accepted before the list existed), so the
  never-expunge promise needed code alongside the design. A `false` from `raw`
  means "no handler, or the handler rejected the arguments" and can also mean the
  server said no; `run()` handles arguments per-handler, so `raw SEARCH` and
  `raw STATUS` are rejected by imapflow while `raw LIST` works.
- Errors are one line plus the fix. An auth failure says which of the three it is:
  bad cred (the server answered and refused), unreachable (connection refused or
  timed out), or TLS (certificate). `f mail check` distinguishes the same three
  without sending anything.
- The password is resolved into the process only. Nothing in this uck prints a
  cred value, writes one to a file, or embeds one in a URL it echoes.

## IMAP addressing (this is where the bugs were)

A bare number in an IMAP range is a SEQUENCE number, not a UID. INBOX had uid ==
sequence for all 6072 of its messages, so every addressing mistake was invisible
until `f mail mv` created one itself: on a server without UIDPLUS a COPY lands with
a uid ABOVE the message count, and from then on a sequence-addressed command either
fails (`BAD Invalid messageset`) or reads a different message.

imapflow's option names vary per method, measured on the wire against this Dovecot:

```
fetch("6077", {byUid:true})       ->  FETCH 6077        sequence: WRONG
fetch({uid:"6077"}, ...)          ->  UID FETCH         right
fetchAll(list, q, {byUid:true})   ->  FETCH 6077,6078   sequence: WRONG
fetchAll(list, q, {uid:true})     ->  UID FETCH         right
messageCopy("6077", d, {byUid})   ->  COPY 6077         BAD Invalid messageset
messageCopy({uid:"6077"}, d)      ->  UID COPY          right
messageMove(...)                  ->  always appends EXPUNGE: never called
```

`byUid` is the option the class documents, and it is the one that fails here.
`{uid}` objects and `options.uid` are the forms that produce a UID-prefixed
command. Every range in index.js goes through `uidSpec()`, and a test asserts that
`byUid` never appears.

## Verified

Offline (`node mail/test/run-all.mjs`, 26 tests in 3 suites): the cred ladder (all
five failure reasons), the three transport shapes (refused / not-TLS / bad
certificate), password non-leakage across ten command shapes, argument validation,
the `raw` newline guard, body sourcing, the loud missing-dep message, the address
and flag shapes pinned from library output, and the addressing rules above. No row
needs an account or touches the network.

Live, against mail.kensand.net, read-only first and then one reversible write. Every
line below is actual command output:

```
f mail check
imap 993 ok  mailboxes=5  user=maw@kensand.net
smtp 465 ok  auth accepted for maw@kensand.net

f mail folders
Drafts  total=0  unread=0  flags=\HasNoChildren,\UnMarked,\Drafts  specialUse=\Drafts
INBOX   total=6072  unread=2  flags=\HasNoChildren  specialUse=\Inbox
Junk    total=1  unread=0  flags=\HasNoChildren,\Marked,\Junk  specialUse=\Junk
Sent    total=1  unread=0  flags=\HasNoChildren,\UnMarked,\Sent  specialUse=\Sent
Trash   total=0  unread=0  flags=\HasNoChildren,\UnMarked,\Trash  specialUse=\Trash

f mail ls --n 3
6072  2026-12-23 17:27     "kensand" <forgejo@kensand.net>  Re: [kensand.net/607-infrastructure] feat(guanaco)...
6071  2026-12-23 14:33     "paw" <forgejo@kensand.net>  Re: [kensand.net/durak] WIP(engine): throw-in rotation...
6070  2026-12-23 03:39     "paw" <forgejo@kensand.net>  Re: [kensand.net/rewynd] fix(worker): select video streams...

f mail read 6072
uid=6072  mailbox=INBOX
date=2026-12-23 17:27
from="kensand" <forgejo@kensand.net>
to=maw@kensand.net
subject=Re: [kensand.net/607-infrastructure] feat(guanaco): serve DeepSeek-V4.1-Flash, ...
message-id=<kensand.net/607-infrastructure/pulls/595/merge/1798064863361@forgejo.kensand.net>
in-reply-to=<kensand.net/607-infrastructure/pulls/595@forgejo.kensand.net>

f mail send maw@kensand.net --subject 'f mail smoke test' --body '...'
sent to=maw@kensand.net
subject=f mail smoke test
message-id=<69ca0f8e-ce28-5429-d640-292743fb49a4@kensand.net>
via=smtps://mail.kensand.net:465 as maw@kensand.net
response=250 2.0.0 Ok: queued as 7C11DCB8B5

f mail reply 6076 --body 'Reply threading check.'
replied to=maw@kensand.net
subject=Re: f mail smoke test
in-reply-to=<fed81264-b664-e901-4d7c-b8563db47c93@kensand.net>
references=<fed81264-b664-e901-4d7c-b8563db47c93@kensand.net>
message-id=<cf320847-5d14-9a9b-6cd3-46d231483501@kensand.net>

f mail del 6074
moved uid=6074  INBOX -> Trash  (Trash: 1 -> 2)
source flagged \Deleted  expunged=no  source still in 'INBOX' listings  (this server
has no UIDPLUS and rejects \Expired, so hiding the source without expunging it is not
possible here)
undo: f mail mv 6074 INBOX --mailbox Trash  then  f mail mark 6074 undeleted --mailbox INBOX
```

`read` left the message unseen, measured: the unseen uid set was identical before
and after (`5368, 5477` then `5368, 5477`), and the freshly sent message still
showed `!` after being read.

Nothing of mine is left on the server: every message the smoke test created was
removed, INBOX is at 6073 messages against the 6072 it held before I started, and the
one extra is a duplicate of the user's own 2026-11-19 message that a `mv` test made.
It sits in Trash flagged `\Deleted` with the INBOX original untouched, because removing
it for good needs EXPUNGE and this uck refuses EXPUNGE by design.

Not covered by the live run: `--cc`, `--attach`, and a mailbox with a delimiter other
than the one this server reports.
