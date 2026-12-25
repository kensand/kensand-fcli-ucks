#!/usr/bin/env bash
# The credential helper `f uck push` needs, plus the shape that fails silently.
#
# The ticket is `f uck push <name> -> 403 Permission denied`, and the fix asked for
# is "make the git transport authenticate with the `gh-token` cred". A credential
# helper is the only supported way to hand git a password over https, and git parses
# a helper's answer as `key=value` lines. A helper that prints the bare value, which
# is what `f creds lookup --raw` prints, is not an answer:
#
#   warning: invalid credential line: github_pat_11…
#   fatal: could not read Username for 'https://github.com': No such device or address
#
# Those two lines are from this box, measured against the real remote. They are the
# reason this file is a script rather than a paragraph: the remedy is two
# environment variables and the wrong shape sits one substitution away from them.
#
# The helper is scoped to one host and one invocation through GIT_CONFIG_*, so
# applying it never edits ~/.gitconfig and never changes how any other git call
# authenticates. The value comes from `f creds lookup`, the machine-facing channel.
# `f creds get` is not it: without `--secrets` it prints a 37-character placeholder
# whose length reads like a real token, so a helper built on it would authenticate
# with the word `redacted`. See test/creds-redaction-not-a-value.test.mjs.
#
# An unresolvable credential makes this exit non-zero and name what it tried.
# Emitting nothing and exiting 0 is the silent case: git falls back to prompting for
# a username and an unattended push dies on "could not read Username" without ever
# mentioning the credential store.
#
# Usage
#   push-git-credential.sh              as git's helper: print username=/password=
#   push-git-credential.sh --probe      say whether a credential resolves (no value)
#   push-git-credential.sh --apply      print the GIT_CONFIG_* pair for one host
set -uo pipefail

host="${GITHUB_HOST:-github.com}"
self="$(cd -- "$(dirname -- "$0")" && pwd)/$(basename -- "$0")"

# Names to try, in order: a host-scoped name so a box with more than one forge can
# point at its own, then the generic names this bucket's API ucks use (`gh/index.js`
# tries `gh-token`, `github-token`, `gh`).
#
# THE GENERIC NAMES BELONG TO GITHUB AND ARE ONLY APPENDED FOR GITHUB. They are the
# API ucks' convention, not a per-host fact, so a caller that asks for another host's
# credential must never be answered with GitHub's: a helper that falls through that
# way authenticates a push as an identity nobody chose, which is the same class of
# failure as the 403 in the ticket. A non-github host gets its scoped name and its
# domain form only.
# GITHUB_CRED_NAMES replaces the whole chain for a box that names creds otherwise.
if [ -n "${GITHUB_CRED_NAMES:-}" ]; then
  # Word-split on purpose: the value is a space-separated list of cred names.
  names=($GITHUB_CRED_NAMES)
elif [ "$host" = "github.com" ]; then
  names=("gh-host-token" "gh-token" "github-token" "gh")
else
  names=("${host%%.*}-host-token" "$host-token")
fi

if [ "${1:-}" = "--apply" ]; then
  # TWO variables, and the empty one is not decoration. Git concatenates every
  # `credential.helper` in scope and tries them in order, so a host-scoped helper
  # added on its own does not replace ~/.gitconfig's `credential.helper = store`; it
  # joins the chain behind it. GIT_TRACE=1 on this box, pushed with one variable:
  #
  #   run_command: 'git credential-store get'
  #   run_command: '!.../push-git-credential.sh get'
  #
  # The store answers first. On a box whose ~/.git-credentials holds a read-only or
  # wrong-scoped token, which is the ticket's case, the push is still authenticated
  # by that token and the `gh-token` cred is never consulted: the fix would be
  # present and inert. An empty value is what clears inherited helpers, and it is
  # documented for this.
  printf '%s\n' \
    "GIT_CONFIG_COUNT=2" \
    "GIT_CONFIG_KEY_0=credential.helper" \
    "GIT_CONFIG_VALUE_0=" \
    "GIT_CONFIG_KEY_1=credential.https://${host}.helper" \
    "GIT_CONFIG_VALUE_1=!${self}"
  printf '%s\n' "" "# then, for one invocation only:"
  # A heredoc, because the backslash that ends a shell continuation line cannot be
  # written inside a double-quoted printf argument without doubling: the first form
  # of this block printed `\\\\` and the block was no longer pasteable, which defeats
  # the reason it is printed at all.
  cat <<EOF
#   GIT_CONFIG_COUNT=2 \\
#   GIT_CONFIG_KEY_0=credential.helper \\
#   GIT_CONFIG_VALUE_0= \\
#   GIT_CONFIG_KEY_1=credential.https://${host}.helper \\
#   GIT_CONFIG_VALUE_1='!${self}' \\
#   git -C <work-clone> push
EOF
  exit 0
fi

# RESOLVED ONE NAME AT A TIME, WHICH IS A MEASURED REQUIREMENT AND NOT A STYLE
# CHOICE. `f creds lookup a b --raw` is documented as "names in argv order, first hit
# wins" and does not behave that way. Measured on this box:
#
#   f creds lookup gh-token github-token --raw       -> the value, rc 0
#   f creds lookup github-host-token gh-token --raw  -> rc 1,
#       "f: no such cred: github-host-token, gh-token"
#
# One absent name fails the whole call even though a later name exists. A helper
# written against the documented behaviour would report "no credential" on a box
# where the credential is present, which is this ticket's bug shipped inside the fix.
value=""
found=""
for n in "${names[@]}"; do
  v="$(f creds lookup "$n" --raw 2>/dev/null)" || continue
  if [ -n "$v" ]; then value="$v"; found="$n"; break; fi
done

if [ -z "$value" ]; then
  # The remediation has to match the host that was asked about. Telling someone to
  # `f creds set gh-token` when the call was for another forge sends them off to
  # authorise the wrong identity, which is the accident this helper exists to keep
  # from happening.
  if [ "$host" = "github.com" ]; then
    set_hint="f creds set gh-token <github token>"
  else
    set_hint="f creds set ${host%%.*}-host-token <token>"
  fi
  {
    echo "f uck push: no credential for ${host}"
    echo "  tried, in order: ${names[*]}"
    echo "  the store answered for none of them"
    echo "  locked store?  f creds status   then  f creds unlock"
    echo "  not set up?    ${set_hint}"
  } >&2
  exit 1
fi

if [ "${1:-}" = "--probe" ]; then
  # Length only. This is a credential; its bytes belong on git's answer channel and
  # nowhere else, including a terminal that pipes to a log.
  printf 'ok: credential resolved for %s from %s (%d bytes)\n' "$host" "$found" "${#value}"
  exit 0
fi

printf 'username=x-access-token\n'
printf 'password=%s\n' "$value"
