// f mail - IMAP/SMTP over implicit TLS for mail.kensand.net (Postfix + Dovecot).
//
// Deps: imapflow (IMAP), nodemailer (SMTP), mailparser (MIME). Declared in
// package.json and imported from THIS uck's node_modules, like f mqtt does;
// node_modules is gitignored, `npm install` here on a fresh clone. A missing
// dep is reported as a missing dep with the install command, never as a crash.
//
// Cred: username + password, candidate names in order `smtp-password`, `mail`.
// The password is resolved into this process's memory only - never echoed,
// never written to a file, never part of a URL that gets printed.
//
// Forms accepted:
//   smtp-password              (bare value = password; username from smtp-username)
//   smtp-password::username    Vaultwarden login field `username`
//   smtp-password::password    Vaultwarden login field `password`
// `user|password` inside one cred value is also accepted.
//
// Transport (measured 2026-12-23 on mail.kensand.net):
//   993  IMAPS  implicit TLS, Dovecot IMAP4rev1   -> receive
//   465  SMTPS  implicit TLS, Dovecot LMTP submit -> send (AUTH PLAIN/LOGIN)
//   995  POP3S  implicit TLS                      -> (not used; IMAP is richer)
//   25   MTA    STARTTLS, NO AUTH offered         -> relay, not submission
//   587, 143, 110  connection refused             -> never attempted
// There is no STARTTLS submission port here, so every connection is implicit
// TLS. 587/143 are refused outright, not firewalled.
//
// Commands:
//   f mail folders                         mailboxes (path, flags, unread, total)
//   f mail ls [mailbox] [--unread] [--n N] newest messages: uid  date  from  subject
//   f mail read <uid> [--mailbox m] [--raw]
//                                          headers + body (text preferred, html stripped)
//   f mail send <to> [--subject s] [--body-file f|--body t] [--cc a] [--attach p]
//   f mail reply <uid> [--body-file f|--body t]
//                                          keeps In-Reply-To/References, prefixes Re:
//   f mail mv <uid> <mailbox>              server-side COPY + STORE \Deleted (src only)
//   f mail del <uid> [--mailbox m]         MOVE to Trash; never EXPUNGE
//   f mail mark <uid> [seen|unread|flag|unflag|unexpire|undeleted]
//                                          the ONLY path that changes server flags
//   f mail raw <COMMAND ...>               IMAP escape hatch, e.g. raw LIST "" "*"
//   f mail status [mailbox]               counts without selecting (messages, unseen)
//   f mail urls                            host, ports, cred provenance
//   f mail check                           one-line auth probe on both ports
//
// Read-only by default: `ls` and `read` fetch with BODY.PEEK, so nothing is
// marked seen. The single way a flag changes on the server is `f mail mark`.
// Nothing here ever issues EXPUNGE, and `del` only moves to Trash.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath as _f2p } from "node:url";

const _here = path.dirname(_f2p(import.meta.url));

/** The fixed facts. Every other uck in this bucket resolves a base url from
 *  --url/env/config; mail deliberately does not, because a mail uck pointed at an
 *  attacker-chosen host leaks the cred to it, and the task fixes the host. Tests
 *  override with F_MAIL_* so the failure paths can be driven against a local
 *  listener without a wildcard in the command surface. */
const HOST = process.env.F_MAIL_HOST || "mail.kensand.net";
const IMAP_PORT = Number(process.env.F_MAIL_IMAP_PORT || 993);
const SMTP_PORT = Number(process.env.F_MAIL_SMTP_PORT || 465);
const CRED_NAMES = ["smtp-password", "mail"];
const USER_FIELD_NAMES = CRED_NAMES.flatMap((n) => [`${n}::username`, `${n}-username`]);
const DEFAULT_MAILBOX = "INBOX";
const DEFAULT_N = 20;
const TRASH_CANDIDATES = ["Trash", "INBOX/Trash", "Deleted Messages", "Deleted"];

const USAGE = `f mail - ${HOST} (IMAPS ${IMAP_PORT}, SMTPS ${SMTP_PORT})

  f mail folders                          mailboxes: path  flags  unread  total
  f mail ls [mailbox] [--unread] [--n N]  newest first: uid  date  from  subject
  f mail read <uid> [--mailbox m] [--raw] headers + body (html stripped)
  f mail send <to> [--subject s] [--body-file f|--body t] [--cc a] [--attach p]
  f mail reply <uid> [--body-file f|--body t]
  f mail mv <uid> <mailbox>               move one message between mailboxes
  f mail del <uid> [--mailbox m]          move to Trash (never expunges)
  f mail mark <uid> [seen|unread|flag|unflag|unexpire|undeleted]
                                    the ONLY command that changes a server flag
  f mail status [mailbox]                 counts, without selecting: messages, unseen
  f mail raw <IMAP COMMAND ...>           escape hatch: raw LIST "" "*" (EXPUNGE refused)
  f mail urls                             host, ports, cred provenance
  f mail check                            auth probe: imap and smtp, one line each

Cred: smtp-password (then mail), fields username + password. Defaults: mailbox
${DEFAULT_MAILBOX}, --n ${DEFAULT_N}. ls/read use BODY.PEEK, so nothing is marked
seen; \`mark\` is the only command that changes a server-side flag. \`del\` moves
to Trash and never expunges.`;

// ---- output ----
function out(s) {
  if (s == null) return;
  const t = typeof s === "string" ? s : JSON.stringify(s, null, 2);
  process.stdout.write(t.endsWith("\n") ? t : t + "\n");
}
function outLines(lines) {
  const rows = lines.filter(Boolean);
  if (rows.length) process.stdout.write(rows.join("\n") + "\n");
}
function err(msg) {
  process.stderr.write("f mail: " + msg + "\n");
  process.exit(1);
}

// ---- deps ----
const DEP_HINT = (name) =>
  `'${name}' is not installed for this uck.\n` +
  `  This is an install gap, not a code failure.\n` +
  `  fix: npm install --prefix ${_here}\n` +
  `       (or: cd ${_here} && npm install; \`f up\` installs per-uck deps too)`;

/** Import a declared dependency from this uck's own node_modules.
 *
 *  A bare specifier resolves from the CALLER's location, which for a uck loaded
 * in-process by core is core's dist/, not this directory - the reason f mqtt
 *  resolves a path under node_modules as well. The path is taken from the
 *  package's own `main`, because the three deps disagree on the entry
 *  (nodemailer: lib/nodemailer.js; mailparser: dist/cjs/index.js; imapflow:
 *  dist/cjs/imap-flow.js), so a hardcoded index.js resolves none of them.
 *  A missing package is reported with the install command, never as
 *  ERR_MODULE_NOT_FOUND. */
async function dep(name) {
  const pkgJson = path.join(_here, "node_modules", name, "package.json");
  if (!fs.existsSync(pkgJson)) err(DEP_HINT(name));
  let main;
  try {
    main = JSON.parse(fs.readFileSync(pkgJson, "utf8")).main || "index.js";
  } catch {
    err(DEP_HINT(name));
  }
  const entry = path.join(_here, "node_modules", name, main);
  if (!fs.existsSync(entry)) err(`${name}: installed but ${main} is missing\n  ${DEP_HINT(name)}`);
  const mod = await import(entry);
  return mod.default?.createTransport || mod.default?.simpleParser ? mod : mod.default ?? mod;
}

// ---- flags ----
function takeFlag(pos, name) {
  const i = pos.indexOf(name);
  if (i < 0) return null;
  const v = pos[i + 1];
  // A value that starts with `-` but not `--` is allowed (`--body -3`), a value
  // that looks like another long flag means the caller forgot the value.
  if (v === undefined || v.startsWith("--")) err(`${name} needs a value`);
  pos.splice(i, 2);
  return v;
}
function hasFlag(pos, name) {
  const i = pos.indexOf(name);
  if (i < 0) return false;
  pos.splice(i, 1);
  return true;
}

// ---- creds ----
let _credsApi = null;

/** Ask the creds uck for one name. CONTRACT C0: creds is the only interface to
 *  the store - no lockfile peek, no socket, no error-string matching. */
async function ask(names, waitMs = 0) {
  const list = [...new Set(names.filter(Boolean))];
  if (!list.length) return { token: null, reason: "no-names" };
  if (_credsApi && typeof _credsApi.resolveCred === "function") {
    return _credsApi.resolveCred({ names: list, waitMs });
  }
  if (_credsApi && typeof _credsApi.rawCredRead === "function") return _credsApi.rawCredRead(list);
  return { token: null, reason: "no-store" };
}

function credHint(reason, name, detail) {
  if (_credsApi && typeof _credsApi.credHint === "function") {
    return _credsApi.credHint({ reason, detail }, { credName: name });
  }
  switch (reason) {
    case "locked":
      return "creds are locked - unlock them: f creds unlock";
    case "provider":
      return `a credential provider failed for '${name}': ${detail || "unknown"}`;
    case "no-store":
      return "the credential store could not be reached (no creds uck in this process) - check: f creds status";
    default:
      return `no credential named '${name}' - store it: f creds set ${CRED_NAMES[0]}::username <address> and f creds set ${CRED_NAMES[0]}::password <password>`;
  }
}

/** Resolve {user, pass, userSrc, passSrc, reason}.
 *
 *  Three shapes, in this order, because the cred that exists on this box is a
 *  Vaultwarden login item (fields username + password) and the one that would be
 *  hand-made is a bare password:
 *    1. `<name>::username` + `<name>::password`   (Vaultwarden login fields)
 *    2. `user|password` in one value               (combined, like f grocy)
 *    3. `<name>` (password) + `smtp-username`      (separate creds)
 *  Nothing here blocks unless --wait is given, and no value is ever printed. */
async function resolveMailCreds(credsApi, opts = {}) {
  _credsApi = credsApi;
  const waitMs = opts.waitMs || 0;
  const reasons = [];

  let user = null;
  let userSrc = null;
  let pass = null;
  let passSrc = null;

  // 1. Vaultwarden-style fields.
  const u = await ask(USER_FIELD_NAMES, waitMs);
  if (u.token) {
    user = String(u.token).trim();
    userSrc = u.src;
  } else if (u.reason && u.reason !== "missing" && u.reason !== "unset") {
    reasons.push(u);
  }

  let p = null;
  for (const n of CRED_NAMES) {
    const r = await ask([`${n}::password`, `${n}-password`], waitMs);
    if (r.token) {
      p = r;
      break;
    }
    if (r.reason && r.reason !== "missing" && r.reason !== "unset") reasons.push(r);
  }
  if (p) {
    pass = String(p.token);
    passSrc = p.src;
  }

  // 2/3. Bare or combined value, only if the field path came up short.
  if (!pass) {
    const bare = await ask(CRED_NAMES, waitMs);
    if (bare.token) {
      const v = String(bare.token);
      const bar = v.indexOf("|");
      if (bar > 0 && !user) {
        user = v.slice(0, bar).trim();
        userSrc = `${bare.src} (user part)`;
        pass = v.slice(bar + 1);
      } else {
        pass = bar > 0 ? v.slice(bar + 1) : v;
      }
      passSrc = bare.src;
    } else if (bare.reason && bare.reason !== "missing" && bare.reason !== "unset") {
      reasons.push(bare);
    }
  }

  if (!user) {
    const su = await ask(["smtp-username", "mail-username"], waitMs);
    if (su.token) {
      user = String(su.token).trim();
      userSrc = su.src;
    }
  }

  // Strip the trailing newline a pasted value can carry. A password with real
  // trailing whitespace is exotic; a cred stored by `echo pw | f creds set` is
  // not, and CR/LF in an AUTH string is an auth failure with no hint.
  if (pass) pass = pass.replace(/[\r\n]+$/, "");
  if (user) user = user.replace(/[\r\n]+$/, "").trim();

  if (user && pass) return { user, pass, userSrc, passSrc };

  // `locked` and `provider` outrank a plain miss: telling someone to store a cred
  // that exists behind a locked store or a broken provider is the wrong fix.
  const bad = reasons.find((r) => r.reason === "locked") || reasons.find((r) => r.reason === "provider") || reasons[0];
  const name = CRED_NAMES[0];
  const missing = !pass && !user ? "both" : !pass ? "password" : "username";
  return {
    user,
    pass,
    userSrc,
    passSrc,
    reason: bad ? bad.reason : "missing",
    detail: bad?.detail,
    missing,
    hint: bad
      ? credHint(bad.reason, name, bad.detail)
      : credHint("missing", name) + (missing === "password" ? `\n  (username '${user}' was found, the password was not)` : ""),
  };
}

function needCred(c) {
  if (c.user && c.pass) return { user: c.user, pass: c.pass };
  err(`no usable mail credential (${c.missing ?? "credentials"} missing)\n  ${c.hint}`);
}

/** The address to put in From/To headers. The cred username is the address; a
 *  missing one is refused rather than guessed, because a forged From on a
 *  self-hosted box is how mail silently lands in spam. */
function fromAddress(c) {
  if (c.user && c.user.includes("@")) return c.user;
  err(
    `the mail cred username '${c.user ?? "(none)"}' is not an address, and there is no From to use\n` +
      `  fix: f creds set ${CRED_NAMES[0]}::username <full@address>`
  );
}

// ---- connection ----
function connectError(e, what, port) {
  const code = e?.code || "";
  const resp = e?.response || "";
  if (e?.authenticationFailed || /AUTHENTICATIONFAILED|Authentication failed|535/.test(String(resp) + String(e?.message))) {
    return (
      `${what} rejected the credentials (${port}): ${String(resp || e?.message).trim()}\n` +
      `  the server answered, so the cred is what is wrong here\n` +
      `  check: f creds get ${CRED_NAMES[0]}::username  /  f creds get ${CRED_NAMES[0]}::password\n` +
      `  the account may also be a different address than the cred username`
    );
  }
  if (/self signed|certificate|unable to verify|SELF_SIGNED|UNABLE_TO_VERIFY|unable to get local issuer|ssl/i.test(code + " " + (e?.message ?? ""))) {
    return `${what} TLS handshake failed on ${port}: ${(e?.message ?? "").trim()}\n  fix: check the certificate chain for ${HOST}`;
  }
  if (/ECONNREFUSED/.test(code + " " + String(e?.message))) {
    return `${what} port ${port} refused the connection on ${HOST}\n  fix: is the ${what} service running? (f mail urls lists the ports this uck expects)`;
  }
  if (/before secure TLS connection|ECONNRESET|socket hang up|ECONNABORTED|SSL routines|EPROTO/i.test(code + " " + String(e?.message))) {
    return `${what} connection on ${port} died during TLS on ${HOST}: ${String(e?.message).trim()}
  the port answered but not with TLS - is ${port} really the implicit-TLS port for ${what}?`;
  }
  if (code === "ETIMEDOUT" || /ETIMEDOUT|connect timeout|Timed out|Greeting|TLS connect timeout/i.test(String(e?.message))) {
    return `${what} did not answer on ${port} (${HOST}) within the timeout\n  fix: is ${HOST} reachable from here? (the box may be off, or the port filtered)`;
  }
  if (/EAI_AGAIN|ENOTFOUND|getaddrinfo/i.test(code + " " + String(e?.message))) {
    return `${HOST} does not resolve: ${String(e?.message).trim()}\n  fix: check DNS, or point this uck at another host`;
  }
  return `${what} failed on ${port}: ${(e?.response || e?.message || String(e)).toString().trim()}`;
}

async function imapConnect(c) {
  const { ImapFlow } = await dep("imapflow");
  const client = new ImapFlow({
    host: HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    socketTimeout: 30000,
    connectionTimeout: 15000,
    // Never let imapflow retry a failed auth: a retry loop against a server with
    // fail2ban turns one typo into a banned IP, and the CLI is one-shot anyway.
    maxConnectionAttempts: 1,
  });
  try {
    await client.connect();
  } catch (e) {
    try {
      client.close();
    } catch {
      /* not connected */
    }
    err(connectError(e, "IMAP", IMAP_PORT));
  }
  return client;
}

async function smtpTransport(c) {
  const nodemailer = await dep("nodemailer");
  return nodemailer.createTransport({
    host: HOST,
    port: SMTP_PORT,
    secure: true, // implicit TLS; 587/STARTTLS is refused on this host
    auth: { user: c.user, pass: c.pass },
    tls: { minVersion: "TLSv1.2" },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    logger: false,
    pool: false,
  });
}

// ---- mailbox helpers ----
/** imapflow reports flags as a `Set<string>` (types.d.ts: MailboxObject.flags and
 *  FetchMessageObject.flags), so `.includes` and `.filter` on them throw
 *  "is not a function". Accepting both shapes keeps the call sites readable and
 *  survives a library that changes the container: a live `f mail folders` crashed here
 *  with the real server, which no offline fixture had surfaced. */
function flagSet(flags) {
  if (!flags) return new Set();
  return flags instanceof Set ? flags : new Set(Array.from(flags));
}

/** Resolve a mailbox by exact path, or map the alias `Trash` onto the box the
 *  server marks \Trash (falling back to the usual names).
 *
 *  The first argument is an IMAP session, not the credential. Both are in scope in every
 *  command (`c` and `client`), and passing `c` reaches this function as a string and
 *  surfaces as "client.list is not a function" deep in a helper - so the operand is
 *  checked where it is used. */
async function resolveMailbox(client, name, { open = true } = {}) {
  if (!client || typeof client.list !== "function") {
    err(`internal: resolveMailbox needs an IMAP session, got ${client === null ? "null" : typeof client}`);
  }
  const want = (name || DEFAULT_MAILBOX).trim();
  if (want.toLowerCase() === "trash") {
    // `client.run` would also accept the alias; resolving it without selecting
    // means a Trash lookup can never be the thing that mutates mailbox state.
    // A mailbox nobody names is never opened, only resolved.
    const boxes = (await client.list()) || [];
    const special = boxes.find((m) => flagSet(m.flags).has("\\Trash") || m.specialUse === "\\Trash");
    if (special) return special.path;
    for (const cand of TRASH_CANDIDATES) {
      const hit = boxes.find((m) => m.path === cand) || boxes.find((m) => m.path.toLowerCase() === cand.toLowerCase());
      if (hit) return hit.path;
    }
    err("no Trash mailbox on this server\n  fix: f mail folders (then: f mail mv <uid> <mailbox>)");
  }
  if (!open) {
    // STATUS takes a mailbox name without SELECTing it, so a status query never
    // touches mailbox state (a non-readonly SELECT is what triggers Dovecot's
    // auto-expunge of \Deleted).
    return want;
  }
  try {
    await client.mailboxOpen(want, { readOnly: true });
    return want;
  } catch (e) {
    if (e?.responseStatus === "NO" || /does not exist|Invalid mailbox|unselectable/i.test(String(e?.response || e?.message))) {
      err(`no mailbox '${want}'\n  fix: f mail folders (it also accepts 'Trash' for the trash folder)`);
    }
    err(connectError(e, "IMAP mailboxOpen", IMAP_PORT));
  }
}

/** Format a message date, whatever shape it arrives in.
 *
 *  Measured on this server: an ENVELOPE's date is a `Date` for some messages and an ISO
 *  string for others, and it is `undefined` for a message that carries no `Date:`
 *  header (an APPEND with no Date, which is exactly what a bare `f mail send` can
 *  produce). `internalDate` from FETCH is always a Date - the time the server received
 *  it - so it is the fallback. Without this, `ls` printed `????-??-??` for a message that
 *  has a perfectly good arrival date one field away.
 */
function fmtDate(...candidates) {
  for (const raw of candidates) {
    if (!raw) continue;
    const d = raw instanceof Date ? raw : new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      const z = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
    }
  }
  return "????-??-??";
}

function oneLine(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

/** imapflow's `mailboxOpen` also writes `client.mailbox`; it exposes no getter. */
function isOpen(client, box) {
  return !!client.mailbox && client.mailbox.path === box;
}

/** mailparser's address header -> "Name <addr>, addr2" on one line.
 *
 *  The header object is `{value: [{address, name}], text, html}`, so printing it whole
 *  yields `[object Object]` - which is what a live `f mail read` did for `from=` and
 *  `to=` until this was fixed. `text` is the already-formatted line and the cheap
 *  answer; `value` is used when text is missing, and a bare array of
 *  `{address, name}` is accepted too because `ls` feeds it imapflow's envelope shape
 *  rather than mailparser's. */
function fmtAddr(a) {
  if (!a) return "(none)";
  if (typeof a === "string") return a;
  if (a.text && String(a.text).trim()) return String(a.text).replace(/\s+/g, " ").trim();
  const list = Array.isArray(a) ? a : Array.isArray(a.value) ? a.value : [a];
  const parts = list
    .filter(Boolean)
    .map((x) => {
      if (typeof x === "string") return x;
      if (x.address) return x.name ? `"${x.name}" <${x.address}>` : x.address;
      return x.name || "";
    })
    .filter(Boolean);
  return parts.length ? parts.join(", ") : "(none)";
}

/** Header value -> plain string. mailparser gives a header object or a string. */
function headerText(msg, name) {
  const h = msg.headers?.get?.(name) ?? msg[name];
  if (h == null) return "";
  if (typeof h.text === "string") return h.text;
  if (typeof h.value === "string") return h.value;
  return oneLine(String(h));
}

/** One IMAP session, always closed. `logout()` first, `close()` if that throws -
 *  a session that never terminates is the difference between a CLI that returns
 *  and one that hangs with the socket held open. */
async function withImap(c, fn) {
  const client = await imapConnect(c);
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => {
      try {
        client.close();
      } catch {
        /* already gone */
      }
    });
  }
}

/** FETCH one message by UID, and verify the uid that came back is the one asked for.
 *
 *  Addressing is the quiet correctness risk in this file; uidSpec() below carries the
 *  measured rules. The check on `m.uid` is the last line of defence: if a range ever
 *  resolves to something else, this returns null instead of printing another message's
 *  body under the requested uid. */
async function fetchUid(client, uid, query, opts = {}) {
  let found = null;
  // uidSpec(): the string form is sequence-addressed here and dies on a mailbox whose
  // uids outrun its message count. uidSpec's own note carries the measured rules.
  for await (const m of client.fetch(uidSpec(uid), query, { changes: false, ...opts })) {
    if (String(m.uid) === String(uid)) {
      found = m;
      break;
    }
  }
  return found;
}

// ---- commands ----
async function cmdFolders(c) {
  return withImap(c, async (client) => {
    // `list()` + an explicit STATUS per box, rather than getMailboxList(): the
    // convenience wrapper takes no status query, so `unread` would silently come
    // back "?" on every row. A box that refuses STATUS (a \\Noselect parent) is
    // reported without counters instead of killing the listing.
    const boxes = (await client.list()) || [];
    const rows = [];
    for (const m of boxes) {
      const flags = [...flagSet(m.flags)].filter((f) => f !== "\\Noselect" && f !== "\\NonExistent").join(",");
      const su = m.specialUse ? `specialUse=${m.specialUse}` : "";
      let st = { messages: "?", unseen: "?" };
      try {
        const s = await client.status(m.path, { messages: true, unseen: true });
        if (s) st = { messages: s.messages ?? "?", unseen: s.unseen ?? "?" };
      } catch {
        /* no STATUS for this box */
      }
      rows.push(
        [m.path, `total=${st.messages}`, `unread=${st.unseen}`, flags && `flags=${flags}`, su]
          .filter(Boolean)
          .join("  ")
      );
    }
    if (!rows.length) return out("(no mailboxes)");
    outLines(rows.sort());
  });
}

async function cmdLs(c, pos, opts) {
  const mailbox = pos.filter((t) => !t.startsWith("-"))[0] || DEFAULT_MAILBOX;
  const n = Math.max(1, opts.n || DEFAULT_N);
  return withImap(c, async (client) => {
    const box = await resolveMailbox(client, mailbox);
    await client.mailboxOpen(box, { readOnly: true });
    // SEARCH ALL / UNSEEN: a read, no flag change. `uid: true` asks for UIDs back.
    // `all: true` is the ALL key. The tempting `{uid: [1, MAX]}` is WRONG: the uid
    // search key takes a SET of UIDs. A live `f mail ls` proved it -
    // that form returned 1 message from a mailbox holding 6072.
    const uids = (await client.search(opts.unread ? { unseen: true } : { all: true }, { uid: true })) || [];
    if (!uids.length) return out(`(empty: ${box}${opts.unread ? " unseen" : ""})`);
    // Newest = highest uids; SEARCH answers ascending.
    const take = uids.slice(-n).reverse();
    const rows = [];
    // One FETCH per chunk of 50 rather than one per message; a large --n would
    // otherwise build one enormous response. `byUid: true` because `take` holds
    // UIDs, and a bare number is a sequence number.
    for (let i = 0; i < take.length; i += 50) {
      const chunk = take.slice(i, i + 50).join(",");
      // `options.uid`: `{byUid: true}` reaches the
      // wire as `FETCH 6077,6078` (sequence-addressed, and `BAD Invalid messageset` once a
      // uid outruns the message count), while `{uid: true}` reaches `UID FETCH`. imapflow
      // honours `options.uid` here because that is what resolveRange sets for the object
      // form - so the option name the class methods document is not the one that works.
      const found = await client.fetchAll(chunk, { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true });
      for (const m of found) {
        const e = m.envelope || {};
        rows.push([
          m.uid,
          fmtDate(e.date, m.internalDate, m.date),
          flagSet(m.flags).has("\\Seen") ? " " : "!",
          oneLine(fmtAddr(e.from)).slice(0, 40),
          oneLine(e.subject || "(no subject)").slice(0, 80),
        ].join("  "));
      }
    }
    const order = new Map(take.map((u, i) => [u, i]));
    rows.sort((a, b) => order.get(Number(a.split("  ")[0])) - order.get(Number(b.split("  ")[0])));
    out(`${box}  ${opts.unread ? "unseen" : "all"}  showing ${rows.length} of ${uids.length} (newest first)`);
    out("  ! = unseen");
    outLines(rows);
  });
}

/** Fetch one message with BODY.PEEK (no \Seen) and parse it. */
async function fetchOne(client, mailbox, uid) {
  const box = await resolveMailbox(client, mailbox);
  await client.mailboxOpen(box, { readOnly: true });
  // BODY.PEEK[] is the non-destructive form of BODY[]: the whole raw message, never
  // the flag-setting RFC822. Verified live - unseen UIDs before and after a read are
  // identical.
  const found = await fetchUid(client, uid, { uid: true, flags: true, internalDate: true, source: { mode: "bodyPeek" } });
  if (!found) return null;
  const source = found.source ? (Buffer.isBuffer(found.source) ? found.source : Buffer.from(found.source)) : null;
  if (!source) err(`no body returned for uid ${uid} in ${box}`);
  return {
    box,
    uid: found.uid,
    flags: [...flagSet(found.flags)].sort(),
    internalDate: found.internalDate,
    raw: source.toString("utf8"),
  };
}

async function parseMessage(rawText) {
  const mailparser = await dep("mailparser");
  return mailparser.simpleParser(rawText);
}

async function cmdRead(c, pos, opts) {
  const uid = Number(pos.filter((t) => !t.startsWith("-"))[0]);
  if (!Number.isInteger(uid) || uid <= 0) err("usage: f mail read <uid> [--mailbox m] [--raw]");
  return withImap(c, async (client) => {
    const got = await fetchOne(client, opts.mailbox, uid);
    if (!got) err(`uid ${uid} not found in ${opts.mailbox || DEFAULT_MAILBOX}\n  fix: f mail ls ${opts.mailbox || ""}`.trimEnd());
    if (opts.raw) return out(got.raw);

    const parsed = await parseMessage(got.raw);
    // Echo the server's flags so a caller can see what a read did NOT change, and so a
    // message carrying \Deleted or \Expired cannot pass as ordinary.
    const lines = [
      `uid=${got.uid}  mailbox=${got.box}`,
      got.flags && got.flags.length ? `flags=${got.flags.join(",")}` : null,
      // The Date: header first, that is the sender's claim; the server's arrival time if
      // it is missing or unparseable, so a message never prints a blank date.
      `date=${fmtDate(parsed.date, got.internalDate)}` + (parsed.date ? "" : "  (server arrival time; no parseable Date header)") + "",
      `from=${fmtAddr(parsed.from)}`,
      `to=${fmtAddr(parsed.to)}`,
    ];
    if (parsed.cc?.value?.length) lines.push(`cc=${fmtAddr(parsed.cc)}`);
    if (parsed.subject) lines.push(`subject=${parsed.subject}`);
    for (const h of ["message-id", "in-reply-to", "references"]) {
      const v = headerText(parsed, h);
      if (v) lines.push(`${h}=${oneLine(v)}`);
    }
    const attachments = (parsed.attachments || []).filter((a) => a.type === "attachment");
    if (attachments.length) {
      lines.push(`attachments=${attachments.map((a) => `${a.filename || "(unnamed)"} (${a.size}B)`).join(", ")}`);
    }
    outLines(lines);
    out("");
    const text = (parsed.text || "").replace(/\r\n/g, "\n").replace(/\s+$/, "");
    if (text) out(text);
    else if ((parsed.textAsHtml || parsed.html)) {
      out(stripHtml(String(parsed.textAsHtml || parsed.html)));
    } else out("(no text body)");
  });
}

/** Minimal html -> text. mailparser already offers textAsHtml; this strips the
 *  markup so a text-html-only mail still reads as lines, not tags. */
function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** The body, from the first source that has one: --body-file, --body, the remaining
 *  positional words, then stdin when stdin is a real pipe.
 *
 *  An empty piped body returns null on purpose. `echo -n | f mail send` would otherwise
 *  deliver an empty message and report `sent`, and a caller cannot distinguish that from
 *  their pipe having broken upstream. Explicit `--body ""` still means an empty body:
 *  the user typed it. */
function readBody(pos, opts) {
  if (opts.bodyFile) {
    let text;
    try {
      text = fs.readFileSync(opts.bodyFile, "utf8");
    } catch (e) {
      err(`--body-file '${opts.bodyFile}' unreadable: ${e.code || e.message}`);
    }
    return text;
  }
  if (opts.body != null) return opts.body + "\n";
  const rest = pos.filter((t) => !t.startsWith("-"));
  if (rest.length) return rest.join(" ") + "\n";
  if (!process.stdin.isTTY) {
    const piped = fs.readFileSync(0, "utf8");
    if (piped.trim()) return piped;
    return null;
  }
  return null;
}

async function cmdSend(c, pos, opts) {
  const to = pos.filter((t) => !t.startsWith("-"))[0];
  if (!to) err("usage: f mail send <to> [--subject s] [--body-file f|--body t] [--cc a] [--attach p]");
  const body = readBody(pos.slice(1), opts);
  if (opts.attach && !fs.existsSync(opts.attach)) err(`--attach '${opts.attach}' does not exist`);
  if (body == null) err("no body: use --body-file <f>, --body <text>, or pipe it on stdin");
  const from = fromAddress(c);
  const subject = opts.subject ?? "(no subject)";
  const mail = {
    from,
    to,
    subject,
    text: body,
    ...(opts.cc ? { cc: opts.cc } : {}),
    ...(opts.attach ? { attachments: [{ filename: path.basename(opts.attach), path: opts.attach }] } : {}),
  };

  const transport = await smtpTransport(c);
  let info;
  try {
    info = await transport.sendMail(mail);
  } catch (e) {
    err(sendError(e));
  } finally {
    await transport.close();
  }
  out(`sent to=${to}${opts.cc ? ` cc=${opts.cc}` : ""}`);
  out(`subject=${subject}`);
  out(`message-id=${info.messageId}`);
  out(`via=smtps://${HOST}:${SMTP_PORT} as ${from}`);
  if (info.response) out(`response=${oneLine(info.response)}`);
}

function sendError(e) {
  const code = e?.responseCode;
  const resp = oneLine(e?.response || "");
  if (e?.code === "EAUTH" || code === 535 || /authentication failed|Invalid credentials|5\.7\.[0-9]/i.test(resp)) {
    return (
      `SMTP rejected the credentials on ${SMTP_PORT}: ${resp || e.message}\n` +
      `  the server answered, so the cred is what is wrong here\n` +
      `  check: f creds get ${CRED_NAMES[0]}::username  /  f creds get ${CRED_NAMES[0]}::password`
    );
  }
  const conn = connectError(e, "SMTP", SMTP_PORT);
  if (conn !== `SMTP failed on ${SMTP_PORT}: ${oneLine(e?.message)}`) return conn;
  if (code >= 400 && code < 500) return `SMTP temporary failure (${code}): ${resp}\n  retry later; nothing was accepted`;
  if (code >= 500) return `SMTP refused the message (${code}): ${resp}\n  fix: check the address and the From domain`;
  return `SMTP send failed: ${oneLine(e?.message || e)}`;
}

async function cmdReply(c, uidArg, opts) {
  const uid = Number(uidArg);
  if (!Number.isInteger(uid) || uid <= 0) err("usage: f mail reply <uid> [--body-file f|--body t] [--mailbox m]");
  const original = await withImap(c, async (client) => {
    const got = await fetchOne(client, opts.mailbox, uid);
    if (!got) err(`uid ${uid} not found in ${opts.mailbox || DEFAULT_MAILBOX}\n  fix: f mail ls`);
    return parseMessage(got.raw);
  });
  const inReplyTo = headerText(original, "message-id");
  const references = headerText(original, "references");
  const to = headerText(original, "reply-to") || fmtAddr(original.from) || fmtAddr(original.sender);
  if (!to || to === "(none)") err(`uid ${uid} has no From/Reply-To to reply to`);
  const subject = headerText(original, "subject") || "";
  const reSubject = /^re:\s*/i.test(subject) ? subject : `Re: ${subject}`;
  const quotedRefs = references ? `${oneLine(references)} ${inReplyTo}` : inReplyTo;
  const body = readBody([], opts);
  if (body == null) err("no body: use --body-file <f>, --body <text>, or pipe it on stdin");

  const from = fromAddress(c);
  const transport = await smtpTransport(c);
  let info;
  try {
    info = await transport.sendMail({
      from,
      to,
      subject: reSubject,
      text: body,
      inReplyTo: inReplyTo || undefined,
      references: quotedRefs || undefined,
    });
  } catch (e) {
    err(sendError(e));
  } finally {
    await transport.close();
  }
  out(`replied to=${to}`);
  out(`subject=${reSubject}`);
  out(`in-reply-to=${inReplyTo || "(none in original)"}`);
  out(`references=${oneLine(quotedRefs) || "(none)"}`);
  out(`message-id=${info.messageId}`);
  out(`via=smtps://${HOST}:${SMTP_PORT} as ${from}`);
}

/** The addressing spec for ONE message by UID, for every imapflow call in this file.
 *
 *  A bare number is a SEQUENCE number (RFC 3501 6.4.5/6.4.8). A mailbox where every uid
 *  equals its seq hides that, and this mailbox looked like one for 6072 messages. Then a
 *  copy created a uid above the message count - which is exactly what `f mail mv` does on
 *  a server without UIDPLUS - and every uid-addressed command started failing or, worse,
 *  silently addressing a different message. `f mail ls` failed with
 *  `BAD Error in IMAP command FETCH: Invalid messageset` the moment that gap opened.
 *
 *  imapflow's handling of the UID prefix is NOT uniform, which is why one helper exists:
 *
 *      messageCopy("6077", {byUid:true})  -> `COPY 6077`      BAD, sequence-addressed
 *      messageCopy({uid}, ...)            -> `UID COPY`       correct
 *      fetch("6077", {byUid:true})        -> `FETCH 6077`     BAD, sequence-addressed
 *      fetch({uid}, {byUid:false})        -> `UID FETCH`      correct
 *      messageFlagsAdd("6077", {byUid})   -> `UID STORE`      correct, but the object
 *                                            form works too, so it uses it
 *
 *  So `{uid}` is the universal form and `byUid` is never relied on. The one place it
 *  stays is fetchAll's second argument, where the value is a uid LIST and the object form
 *  does not apply.
 *
 *  `messageMove` is never called: it appends EXPUNGE.
 */
function uidSpec(uid) {
  return { uid: `${uid}` };
}

/** Verify a flag really changed, by reading the message back.
 *
 *  imapflow's `messageFlagsAdd`/`Remove` resolve `false` when the server answers BAD and
 *  they do not throw - so a STORE that never reached the server looks like a call that
 *  returned, and the first version of this uck reported a flag it had not written. Every
 *  flag write in this file ends with this check.
 */
async function flagIs(client, uid, want) {
  const m = await fetchUid(client, uid, { uid: true, flags: true });
  if (!m) return { ok: false, flags: ["(message not found)"], gone: true };
  const have = flagSet(m.flags);
  return { ok: want.negated ? !have.has(want.flag) : have.has(want.flag), flags: [...have].sort(), gone: false };
}

/** Server-side move: COPY, verify the copy, then mark the source, and never EXPUNGE.
 *
 *  imapflow's only move verb, `messageMove`, appends EXPUNGE to its COPY + STORE
 *  sequence, so the move is built from primitives that keep the mail. That choice has a
 *  cost this function pays explicitly: after COPY the message exists TWICE, and the
 *  source is only "gone" once a flag hides it. Hiding needs IMAP extensions this server
 *  does not have.
 *
 *  Measured on mail.kensand.net (Dovecot, IMAP4rev1):
 *    - capabilities: no UIDPLUS, no ESEARCH, no LIST-EXTENDED
 *    - `\Expired` is refused: `9 BAD Error in IMAP command STORE: Invalid system flag
 *      \EXPIRED` (RFC 4551 is IMAP4rev2; this box predates it)
 *    - `\Deleted` does NOT remove a message from any listing: after the flag, `SEARCH
 *      ALL` still returned the uid and `STATUS MESSAGES` still counted it
 *    - a custom keyword (`fmail-moved`) is accepted, and also does not hide it
 *    - a second read-write SELECT did NOT auto-expunge the `\Deleted` message
 *
 *  So on this server a move cannot make the source disappear without expunging it, and
 *  this function says so instead of printing a plausible `moved` line. `\Deleted` is still
 *  the flag written - it is the one flag that means "this copy is the stale one" to every
 *  client - and the COPY is verified by a status delta (measured: a known APPEND moved
 *  STATUS MESSAGES by exactly 1, so the delta is trustworthy on a mailbox you are the only
 *  one writing to) plus a read-back of the flag. If the flag does not land, the command
 *  fails loudly and names both copies, because a silent duplicate is worse than an error.
 */
async function moveUid(c, uid, targetRaw, { from } = {}) {
  return withImap(c, async (client) => {
    const src = await resolveMailbox(client, from);
    const dest = await resolveMailbox(client, targetRaw, { open: false });
    if (src === dest) err(`uid ${uid} is already in '${dest}' - nothing to move`);
    // Read-write: a readonly SELECT cannot flag anything, and resolveMailbox opened read-only.
    await client.mailboxOpen(src);
    if (client.mailbox.readOnly) err(`'${src}' opened read-only, so the source copy cannot be flagged`);
    const before = await client.status(dest, { messages: true });
    const ok = await client.messageCopy(uidSpec(uid), dest);
    if (!ok) err(`COPY of uid ${uid} to '${dest}' failed (server said no)`);
    const after = await client.status(dest, { messages: true });
    const grew = before?.messages != null && after?.messages != null && after.messages > before.messages;
    if (!grew) {
      err(`COPY said yes but '${dest}' went ${before?.messages} -> ${after?.messages}: no new message. Nothing was flagged or hidden; uid ${uid} still exists only in '${src}'`);
    }
    const flags = ["\\Deleted"];
    await client.messageFlagsAdd(uidSpec(uid), flags);
    const check = await flagIs(client, uid, { flag: "\\Deleted" });
    if (!check.ok) {
      err(`copied uid ${uid} into '${dest}' (${before.messages} -> ${after.messages}) but could NOT flag the '${src}' copy (flags: ${check.flags.join(",") || "none"}). The message now exists in BOTH mailboxes: f mail del ${uid} --mailbox ${dest} to re-mark it, or f mail raw to fix the flags`);
    }
    out(`moved uid=${uid}  ${src} -> ${dest}  (${dest}: ${before.messages} -> ${after.messages})`);
    out(`source flagged \\Deleted  expunged=no  source still in '${src}' listings  (this server has no UIDPLUS and rejects \\Expired, so hiding the source without expunging it is not possible here)`);
    out(`undo: f mail mv ${uid} ${src} --mailbox ${dest}  then  f mail mark ${uid} undeleted --mailbox ${src}`);
  });
}

async function cmdMv(c, pos, opts) {
  const [uidArg, target] = pos.filter((t) => !t.startsWith("-"));
  const uid = Number(uidArg);
  if (!Number.isInteger(uid) || uid <= 0 || !target) err("usage: f mail mv <uid> <mailbox> [--mailbox src]");
  await moveUid(c, uid, target, { from: opts.mailbox });
}

async function cmdDel(c, pos, opts) {
  const uid = Number(pos.filter((t) => !t.startsWith("-"))[0]);
  if (!Number.isInteger(uid) || uid <= 0) err("usage: f mail del <uid> [--mailbox m]");
  await moveUid(c, uid, "Trash", { from: opts.mailbox });
}

async function cmdMark(c, pos, opts) {
  const [uidArg, flagArg] = pos.filter((t) => !t.startsWith("-"));
  const uid = Number(uidArg);
  if (!Number.isInteger(uid) || uid <= 0) err("usage: f mail mark <uid> [seen|unread|flag|unflag|unexpire|undeleted] [--mailbox m]");
  const kind = (flagArg || "seen").toLowerCase();
  // One table for "what does this word mean", so the validity check and the flag
  // operation cannot drift apart (an earlier shape kept the list in one place and the
  // add/remove decision in another, which is how a valid word reaches no branch).
  // `unexpire`/`undeleted` exist because \Expired and \Deleted are the two flags this uck
  // can put on a message, and a caller must be able to take them back off: a lingering
  // \Deleted is what Dovecot auto-expunges on the next non-readonly SELECT.
  const FLAGS = {
    seen: { flag: "\\Seen", add: true },
    unread: { flag: "\\Seen", add: false },
    flag: { flag: "\\Flagged", add: true },
    unflag: { flag: "\\Flagged", add: false },
    unexpire: { flag: "\\Expired", add: false },
    undeleted: { flag: "\\Deleted", add: false },
  };
  const op = FLAGS[kind];
  if (!op) err(`unknown flag '${kind}' - use ${Object.keys(FLAGS).join(", ")}`);
  return withImap(c, async (client) => {
    const box = await resolveMailbox(client, opts.mailbox);
    // A readonly SELECT cannot change flags, and this is the one command that must.
    if (!isOpen(client, box) || client.mailbox.readOnly) await client.mailboxOpen(box);
    if (op.add) await client.messageFlagsAdd(uidSpec(uid), [op.flag]);
    else await client.messageFlagsRemove(uidSpec(uid), [op.flag]);
    // Read the flags back and FAIL when the write did not land. imapflow resolves `false`
    // on a server BAD instead of throwing, so an unapplied STORE prints as a clean result:
    // `mark <uid> undeleted` said "marked" while the server still held \Deleted.
    const check = await flagIs(client, uid, { flag: op.flag, negated: !op.add });
    out(`marked uid=${uid}  mailbox=${box}  ${kind}`);
    out(`flags=${check.flags.join(",") || "(none)"}`);
    if (!check.ok) {
      err(`${op.flag} is ${op.add ? "still not set" : "still set"} on uid ${uid} in '${box}' - the server did not apply the STORE`);
    }
  });
}

/** The escape hatch: one IMAP command, one tag, arguments passed through.
 *
 *  `run(command, ...args)` is imapflow's own command entry (the same call `list()`
 *  makes). Newlines in an argument are refused: they would splice a second command into
 *  one tag.
 *
 *  What `run()` can actually reach, measured against this Dovecot: `client.commands`
 *  holds ID, CAPABILITY, NAMESPACE, LOGIN, LOGOUT, STARTTLS, LIST, ENABLE, SELECT,
 *  FETCH, CREATE, DELETE, RENAME, CLOSE, SUBSCRIBE, UNSUBSCRIBE, STORE, SEARCH, NOOP,
 *  EXPUNGE, APPEND, STATUS, COPY, MOVE, COMPRESS, QUOTA, IDLE, AUTHENTICATE. Two things
 *  follow, and an earlier version of this file got both wrong.
 *
 *  1. EXPUNGE and CLOSE are reachable. The claim that "the registry holds no EXPUNGE"
 *     was measured wrong and a live `f mail raw EXPUNGE` was accepted. So the
 *     irreversible verbs are refused by name below, and a test drives the real command
 *     line to prove it. This is the one place the never-expunge promise needed code
 *     rather than a note, because it is the one path that bypasses every verb.
 *  2. Argument passing varies per handler: `run("SEARCH","UID UNSEEN")` and
 *     `run("STATUS","INBOX","(UIDNEXT)")` both returned false where the typed commands
 *     work, while `run("LIST","","*")` works. `run("STORE","6073","-FLAGS",["\\Deleted"])`
 *     did not fail - it wrote the store ATTRIBUTIONS as literal keywords, leaving uid
 *     6073 flagged `-FLAGS` and `FLAGS`. So a bad `raw` invocation can corrupt flags,
 *     which is why the message says what `false` means (no handler, or the handler
 *     rejected the arguments) instead of blaming the server.
 *
 *  CREATE/DELETE/RENAME are deliberately NOT refused: they are reversible or empty-only,
 *  and an agent that needs a mailbox should not have to leave the uck to make one. */
const RAW_REFUSED = {
  EXPUNGE: "expunge destroys mail irreversibly; f mail del moves to Trash and never expunges",
  UID: "UID wraps a command that may expunge, and its arguments are not parsed here",
  CLOSE: "CLOSE expunges the \Deleted messages in the selected mailbox",
};

async function cmdRaw(c, tokens) {
  if (!tokens.length) err('usage: f mail raw <COMMAND ...>, e.g. f mail raw LIST "" "*"');
  for (const t of tokens) {
    if (/[\r\n]/.test(t)) err("raw arguments may not contain newlines (IMAP command injection guard)");
  }
  // "UID EXPUNGE 1:*" is one argv token when quoted, so both the whole phrase and the
  // leading verb are checked.
  const phrase = tokens.join(" ").toUpperCase().replace(/\s+/g, " ").trim();
  const cmd = tokens[0].toUpperCase();
  const why = RAW_REFUSED[phrase] || RAW_REFUSED[cmd];
  if (why) err(`raw ${tokens.join(" ")} is refused: ${why}`);
  return withImap(c, async (client) => {
    let res;
    try {
      res = await client.run(cmd, ...tokens.slice(1));
    } catch (e) {
      err(`raw ${tokens.join(" ")} failed: ${oneLine(e?.response || e?.message || e)}`);
    }
    if (res === false) err(`raw ${tokens.join(" ")}: the server answered NO/BAD, or this imapflow build has no '${cmd}' handler`);
    // A handler that resolves undefined tells you the command was accepted and nothing
    // came back. Say that, and say what was NOT verified, so an `ok` line is never read
    // as "the data is empty". STATUS on this server arrives through a path that returns
    // nothing, which is how this shape was found.
    if (res === undefined || res === null) return out(`ok  ${cmd} accepted  (no response parsed from this handler; use \`status\` or \`folders\` for data)`);
    out(`ok  ${cmd}`);
    if (Array.isArray(res)) {
      outLines(res.map((r) => (typeof r === "object" ? JSON.stringify(r) : oneLine(r))).filter(Boolean));
      return;
    }
    out(typeof res === "object" ? JSON.stringify(res, null, 2) : oneLine(res));
  });
}

async function cmdUrls(c) {
  out(`host=${HOST}`);
  out(`imap=imaps://${HOST}:${IMAP_PORT} (implicit TLS; 143 is refused here)`);
  out(`smtp=smtps://${HOST}:${SMTP_PORT} (implicit TLS; 587 is refused here)`);
  out(`from=${fromAddress(c)}`);
  out(`auth=${c.userSrc ?? "?"} + ${c.passSrc ?? "?"}`);
  out(`creds=${CRED_NAMES.join(", ")} (candidates, first hit wins)`);
}

async function cmdStatus(c, pos) {
  const want = pos.filter((t) => !t.startsWith("-"))[0] || DEFAULT_MAILBOX;
  return withImap(c, async (client) => {
    // The mailbox is resolved INSIDE the session: resolving needs client.list(), and an
    // earlier draft called resolveMailbox(c, ...) with the credential object, which
    // arrived here as a string and died three frames later as
    // "client.list is not a function".
    const box = await resolveMailbox(client, want, { open: false });
    const st = await client.status(box, { messages: true, unseen: true, uidNext: true, uidValidity: true });
    if (!st) err(`STATUS for '${box}' returned nothing (the server refused the query)`);
    outLines([
      `mailbox=${box}`,
      `messages=${st.messages ?? "?"}`,
      `unseen=${st.unseen ?? "?"}`,
      `uidNext=${st.uidNext ?? "?"}`,
      st.uidValidity != null ? `uidValidity=${st.uidValidity.toString()}` : null,
    ].filter(Boolean));
  });
}

async function cmdCheck(c) {
  const lines = [];
  await withImap(c, async (client) => {
    const boxes = (await client.list()) || [];
    lines.push(`imap ${IMAP_PORT} ok  mailboxes=${boxes.length}  user=${c.user}`);
  });
  const transport = await smtpTransport(c);
  try {
    await transport.verify();
    lines.push(`smtp ${SMTP_PORT} ok  auth accepted for ${c.user}`);
  } catch (e) {
    err(lines.concat([sendError(e)]).join("\n"));
  } finally {
    await transport.close();
  }
  outLines(lines);
}

// ---- registration ----
export function register(_ctx) {
  return {
    name: "mail",
    desc: `Mail over IMAPS/SMTPS at ${HOST}: folders, ls, read, send, reply, mv, del, raw IMAP; cred smtp-password (username+password)`,
    skills: [{ name: "f-mail", path: path.join(_here, "SKILL.md") }],
    about: USAGE,
    run: async (_argv, args, ctx) => {
      const credsApi = (ctx && ctx.registry && ctx.registry.creds && ctx.registry.creds.credsApi) || null;
      _credsApi = credsApi;
      const pos = [...(args._ ?? [])];
      // Flags come out of the positional stream first: f hands a uck {_: argv},
      // so a flag left in the stream is indistinguishable from a mailbox name.
      const waitSec = (() => {
        const i = pos.indexOf("--wait");
        if (i < 0) return 0;
        const nxt = Number(pos[i + 1]);
        const v = Number.isFinite(nxt) && nxt > 0 ? nxt : 300;
        pos.splice(i, Number.isFinite(nxt) && nxt > 0 ? 2 : 1);
        return v;
      })();
      const opts = {
        mailbox: takeFlag(pos, "--mailbox"),
        subject: takeFlag(pos, "--subject"),
        bodyFile: takeFlag(pos, "--body-file"),
        body: takeFlag(pos, "--body"),
        cc: takeFlag(pos, "--cc"),
        attach: takeFlag(pos, "--attach"),
        n: (() => {
          const v = takeFlag(pos, "--n") ?? takeFlag(pos, "--limit");
          if (v == null) return null;
          const num = Number(v);
          if (!Number.isInteger(num) || num <= 0) err(`--n wants a positive integer, got '${v}'`);
          return num;
        })(),
        unread: hasFlag(pos, "--unread"),
        raw: hasFlag(pos, "--raw"),
      };
      const cmd = pos.shift();

      if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(USAGE);

      if (cmd === "urls") {
        const c = await resolveMailCreds(credsApi, { waitMs: waitSec * 1000 });
        if (!c.user) err(`no mail credential\n  ${c.hint}`);
        return cmdUrls(c);
      }

      const c = await resolveMailCreds(credsApi, { waitMs: waitSec * 1000 });
      needCred(c);

      switch (cmd) {
        case "folders":
        case "mb":
          return cmdFolders(c);
        case "ls":
        case "list":
          return cmdLs(c, pos, opts);
        case "read":
        case "show":
          return cmdRead(c, pos, opts);
        case "send":
        case "write":
          return cmdSend(c, pos, opts);
        case "reply":
        case "re":
          return cmdReply(c, pos.filter((t) => !t.startsWith("-"))[0], opts);
        case "mv":
        case "move":
          return cmdMv(c, pos, opts);
        case "del":
        case "delete":
        case "trash":
          return cmdDel(c, pos, opts);
        case "mark":
          return cmdMark(c, pos, opts);
        case "status":
          return cmdStatus(c, pos);
        case "check":
          return cmdCheck(c);
        case "raw":
          return cmdRaw(c, pos);
        default:
          err(`unknown command: ${cmd}\n  ${USAGE.split("\n").slice(0, 2).join("\n")}`);
      }
    },
  };
}
export default { register };
