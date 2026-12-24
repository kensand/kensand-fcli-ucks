---
name: f-mail
description: Read and send mail at mail.kensand.net with `f mail` (folders, ls, read, send, reply, mv, del, raw IMAP) over implicit TLS; reads the `smtp-password` cred so the password never lands in argv, a file, or shell history.
---

# f mail - IMAP/SMTP for mail.kensand.net

Terse output, one fact per line. Receive is read-only by default: `ls` and `read`
fetch with `BODY.PEEK`, so nothing gets marked seen, and `del` only moves to
Trash (never EXPUNGE).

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
f mail mark <uid> [seen|unread|flag|unflag]
                                    the ONLY command that changes a server flag
f mail raw <IMAP COMMAND ...>         escape hatch: f mail raw LIST "" "*"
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
- "clean up" → `f mail del <uid>` (Trash; `f mail raw UID EXPUNGE 1:<n>` is
  deliberately not wrapped, because expunge is not reversible)
- anything the wrapper lacks → `f mail raw STATUS INBOX "(UIDNEXT UNSEEN)"`

## Notes

- `ls` prints `!` for unseen. Rows are newest first, `--n` bounds the count.
- `read` prefers `text/plain`; with only HTML it strips tags rather than dumping
  markup. `--raw` prints the untouched RFC822 source (useful for headers an
  agent needs verbatim, e.g. DKIM/Authentication-Results).
- `send`/`reply` print exactly `to`, `subject`, `message-id` and the transport,
  and nothing else. `reply` reads `In-Reply-To`/`References` off the original and
  keeps an existing `Re:`.
- `mv`/`del` are `UID COPY` + `UID STORE \Deleted` on the source. The source copy
  stays until something expunges it, so a wrong move is undone by `mv` back.
- Errors are one line plus the fix, and an auth failure says which of the three
  it is: bad cred (the server answered and refused), unreachable (connection
  refused/timed out), or TLS (certificate). `f mail check` distinguishes the same
  three without sending anything.
- The password is resolved into the process only. Nothing in this uck prints a
  cred value, writes one to a file, or embeds one in a URL it echoes.

## Verified

Offline (`node mail/test/run-all.mjs`, 21 tests in 2 suites): the cred ladder (all five
failure reasons), the three transport shapes (refused / not-TLS / bad certificate),
password non-leakage across ten command shapes, argument validation, the `raw` newline
guard, body sourcing, and the loud missing-dep message. No row needs an account or
touches the network.

Live, the service side is confirmed and the account side is not:

```
f mail check
  -> IMAP rejected the credentials (993): 2 NO [AUTHENTICATIONFAILED] Authentication failed.
```

Measured with raw TLS (no library in the path) and with `f mail`: 993 answers `Dovecot
ready`, 465 answers `Dovecot ready` and offers `AUTH PLAIN LOGIN`, 25 answers `Postfix
ESMTP` offering `STARTTLS` with no `AUTH`, 587/143/110 are refused. The pair
`maw@kensand.net` + `smtp-password::password` is refused by IMAP, SMTP and POP3 alike, so
the uck reaches live services with the wrong secret, or the mailbox is named something
else. Until that is settled, `folders`/`ls`/`read`/`send`/`reply`/`mv`/`del` have not been
run against a real message, and "read does not mark a message seen" rests on imapflow's
`BODY.PEEK` fetch mode rather than on observation.
