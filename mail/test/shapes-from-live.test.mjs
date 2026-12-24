// The address/flag shapes, pinned from what a LIVE server actually returned.
//
// Three defects in `f mail` were found only by running it against mail.kensand.net, and
// none of them was reachable from the offline fixtures:
//
//   1. `ls` listed 1 message from a mailbox holding 6072. The uid search key takes a SET
//      of uids, not a range, so `{uid: [1, MAX]}` matched the single message with uid 1.
//   2. `read` printed `from=[object Object]`. A mailparser address header is
//      `{value: [{address, name}], text, html}`, not an array.
//   3. `folders` crashed: `(m.flags || []).filter is not a function`. imapflow returns
//      `Set<string>` for mailbox and message flags (types.d.ts), not an array.
//
// Every one is a shape assumption about a library, and each is asserted here against the
// library's real output rather than a fixture's guess at it. The rows that call
// mailparser do so with the declared dependency; the imapflow rows assert against the
// library's own type declarations, because a mailbox listing needs a server.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The uck's executable text, with block comments and line comments stripped.
 *
 *  Every assertion in this file is a regex over index.js, and the first draft of the
 *  uid-range guard matched the COMMENT that explains why a uid range is wrong. That is
 *  the failure mode this repo has already documented twice (fj's /^# tests \d+/, an
 *  indexOf ordering check satisfied by a comment), so the strip happens here, once, and
 *  the guards see code. */
function codeOnly(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "").replace(/([^:])\/\/[^\n]*/g, "$1");
}

const SRC = fs.readFileSync(path.join(HERE, "..", "index.js"), "utf8");
const CODE = codeOnly(SRC);

/** Pull one top-level function out of the uck source and evaluate it standalone.
 *
 *  `fmtAddr` is pure, and the alternative to extracting it is to reach it through `read`,
 *  which needs a live mailbox - the exact dependency this file exists to avoid. The
 *  extraction is anchored on the declaration so a deleted or renamed function fails the
 *  row instead of evaluating a stale copy. */
function loadFn(name) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name}() is gone from index.js; this row would pass against code that no longer exists`);
  const open = SRC.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  assert.notEqual(end, -1, `${name}() has unbalanced braces`);
  const oneLiners = ["oneLine"];
  const deps = oneLiners.map((d) => loadFnText(d)).join("\n");
  return new Function(`${deps}\n${SRC.slice(start, end)}\nreturn ${name};`)();
}

function loadFnText(name) {
  const start = SRC.indexOf(`function ${name}(`);
  if (start < 0) return "";
  const open = SRC.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) return SRC.slice(start, i + 1);
  }
  return "";
}

const fmtAddr = loadFn("fmtAddr");
const flagSet = loadFn("flagSet");

/* ----------------------- 2. the mailparser address shape ----------------------- */

test("a mailparser address header prints as addresses, never [object Object]", async () => {
  // The real library output, captured from a live message: simpleParser gives
  // {value:[{address,name}], text, html} for from/to/cc.
  const mp = await import(path.join(HERE, "..", "node_modules", "mailparser", "dist", "cjs", "index.js"));
  const raw =
    "From: Kenny <kenny@example.test>\r\nTo: maw@kensand.net\r\n" +
    "Cc: a@x.test, b@y.test\r\nSubject: t\r\n\r\nbody\r\n";
  const p = await mp.simpleParser(raw);

  for (const key of ["from", "to", "cc"]) {
    const v = fmtAddr(p[key]);
    assert.ok(v, `${key}: empty`);
    assert.doesNotMatch(v, /object Object/, `${key} printed an object: ${v}`);
  }
  assert.equal(fmtAddr(p.from), '"Kenny" <kenny@example.test>');
  assert.equal(fmtAddr(p.to), "maw@kensand.net");
  assert.equal(fmtAddr(p.cc), "a@x.test, b@y.test");
  // The cc line is gated on the shape too: `parsed.cc?.length` on a header OBJECT is
  // always undefined, so a cc would have been silently dropped from the output.
  assert.equal(p.cc.length, undefined, "sanity: a cc header has no .length, so the gate must look at .value");
  assert.equal(p.cc.value.length, 2);
});

test("imapflow's envelope shape (array of {address,name}) still formats", () => {
  // `ls` feeds this shape, `read` feeds mailparser's. Both go through fmtAddr, so a fix
  // aimed only at one would break the other - and `ls` has no live-independent test.
  assert.equal(fmtAddr([{ address: "a@x.test", name: "A" }]), '"A" <a@x.test>');
  assert.equal(fmtAddr([{ address: "a@x.test", name: "" }, { address: "b@y.test", name: "" }]), "a@x.test, b@y.test");
  assert.equal(fmtAddr(undefined), "(none)");
  assert.equal(fmtAddr([]), "(none)");
});

/* --------------------------- 3. imapflow flags are Sets --------------------------- */

test("imapflow mailbox and message flags are Sets, and flagSet accepts both shapes", async () => {
  // Asserted against the library's own published types, not against a fixture that
  // guesses: the crash was `(m.flags || []).filter is not a function` on a real LIST.
  const types = fs.readFileSync(path.join(HERE, "..", "node_modules", "imapflow", "dist", "esm", "types.d.ts"), "utf8");
  const mailbox = types.match(/interface MailboxObject \{[\s\S]*?\n\}/);
  const message = types.match(/interface FetchMessageObject \{[\s\S]*?\n\}/);
  assert.ok(mailbox && message, "imapflow's type declarations changed shape; re-read them before trusting the flag code");
  assert.match(mailbox[0], /flags: Set<string>;/, "MailboxObject.flags is no longer documented as a Set");
  assert.match(message[0], /flags\?: Set<string>/, "FetchMessageObject.flags is no longer documented as a Set");

  const set = new Set(["\\Seen", "\\Flagged"]);
  assert.equal(flagSet(set).has("\\Seen"), true);
  assert.equal(flagSet(set).has("\\Deleted"), false);
  assert.equal(flagSet(["\\Seen"]).has("\\Seen"), true, "an array must still work, in case a future version changes back");
  assert.equal(flagSet(undefined).size, 0);
  // The call sites must go through flagSet, not assume an array.
  assert.doesNotMatch(CODE, /\.flags \|\| \[\]\)\.(includes|filter)/, "a flag list is treated as an array again");
});

/* ------------------- 1. the uid search key is a set, not a range ------------------- */

test("ls asks SEARCH for ALL, not for a uid range", () => {
  // `{uid: [1, MAX]}` is not "all uids in range" - the key is a SET of uids, and the
  // server matched the one message holding uid 1. Measured on 6072 messages: that form
  // returned a single uid, `{all: true}` returned 6072. A `ls` that quietly lists one
  // message is worse than one that errors, because it reads as an empty mailbox.
  assert.doesNotMatch(CODE, /uid:\s*\[1,/, "ls is back to a uid RANGE search, which matches a set of literal uids");
  assert.match(CODE, /search\(opts\.unread \? \{ unseen: true \} : \{ all: true \}/, "ls must use the ALL search key");
});

test("every range reaching the wire is UID-addressed the way THIS server requires", () => {
  /*
   * A bare number is a SEQUENCE number (RFC 3501 6.4.5/6.4.8). This mailbox hid that for
   * 6072 messages where uid == seq, and then `f mail mv` itself broke the coincidence: on
   * a server without UIDPLUS a COPY lands with a uid ABOVE the message count, and every
   * sequence-addressed command either fails (`BAD Invalid messageset`, which is the loud
   * outcome) or reads a different message (the silent one).
   *
   * imapflow's option name is NOT uniform, measured on the wire against Dovecot:
   *    fetch("6077", {byUid:true})      -> FETCH 6077        (sequence: WRONG)
   *    fetch({uid:"6077"}, ...)         -> UID FETCH         (right)
   *    fetchAll(list, q, {byUid:true})  -> FETCH 6077,6078   (sequence: WRONG)
   *    fetchAll(list, q, {uid:true})    -> UID FETCH         (right)
   *    messageCopy("6077", d, {byUid})  -> COPY 6077         (sequence: WRONG)
   *    messageCopy({uid}, d)            -> UID COPY          (right)
   * So `{uid: ...}` objects and `options.uid` are the only forms that work, and `byUid`
   * is the seductive one that does not. These assertions hold the line.
   */
  const fetches = CODE.match(/client\.fetch\(/g) ?? [];
  assert.equal(fetches.length, 1, "single-message fetches must all go through fetchUid(); a second client.fetch() re-opens the seq/uid question");
  assert.match(CODE, /client\.fetch\(uidSpec\(uid\), query, \{ changes: false/, "fetchUid must pass the {uid} object form");
  assert.match(CODE, /fetchAll\(chunk,[\s\S]{0,240}?, \{ uid: true \}\)/, "ls must fetchAll with options.uid, not byUid");

  const byUidUses = CODE.match(/byUid:\s*true/g) ?? [];
  assert.equal(byUidUses.length, 0, `byUid is not the option that produces UID FETCH/COPY/STORE on this server; found ${byUidUses.length} use(s)`);

  const ranges = CODE.match(/client\.message(Copy|FlagsAdd|FlagsRemove|FlagsSet)\([^)]*\)/g) ?? [];
  assert.ok(ranges.length >= 4, "expected COPY plus the move and two mark STORE calls, found " + ranges.length);
  for (const call of ranges) {
    assert.match(call, /uidSpec\(uid\)|\{ uid:/, `a message range must be the {uid} object form: ${call}`);
  }
  // messageMove appends EXPUNGE. If anyone reintroduces it, the never-expunge promise dies.
  assert.doesNotMatch(CODE, /messageMove\(/, "messageMove appends EXPUNGE; build a move from COPY + STORE instead");
});
