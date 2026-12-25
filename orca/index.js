// f orca — the Orca CLI (bots, items, workers, worktrees, automations) without
// the prose wall.
//
// The `orca` CLI is enormous (433 commands, several pages of help per verb) and
// its human output is long prose. This uck is a THIN, TERSE front end: one fact
// per line, and everything else goes through raw passthrough so nothing is
// unreachable. It holds no state and needs no credentials — it talks to the
// Orca runtime the same way `orca` does.
//
// Binary: $ORCA_CLI_COMMAND if set, else `orca` on PATH.
//
// Commands:
//   f orca who                      who this chat runs as + this server
//   f orca bots                     list bots: name, agent, purpose, id address
//   f orca chats [--bot <n>]        chats: title + last ask/answer
//   f orca status [--raw]           one screen: server, bots, open items, live work
//   f orca item [ls|new|show|set|done|cancel|comment]
//   f orca work [ls]                the work a bot started
//   f orca worker <start|send|list> orchestration passthrough, flags verbatim
//   f orca connectors [--offer <svc>]
//   f orca ps [--since <age>]       worktrees + open agents
//   f orca automations <verb>       ls|show|create|edit|remove|run|runs|cancel-run|watch-pr|trigger-options
//   f orca hook <verb>              local webhook receiver -> wakes a bot (hook.mjs)
//   f orca <anything else>          raw passthrough to the orca CLI (stdio inherit)
//
// Output shape: reshaped ONLY from the CLI's own `--json`, never from prose. The
// verbs behind the reshape are the ones whose --json was verified (see SKILL.md).
// Anything whose --json was not verified is passed through verbatim.
//
// Zero deps: node builtins only. Exit codes: 0 ok · 1 the wrapped command
// failed · 2 usage error.

import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = process.env.ORCA_CLI_COMMAND || "orca";
// Cap for the captured (reshape) calls only. Measured on this machine: each
// runtime call answers in well under a second; six chained calls still finish
// in a blink, so this only ever fires on a genuinely stuck runtime.
const TIMEOUT_MS = 30000;

const USAGE =
  "f orca — the orca CLI, terse\n" +
  "\n" +
  "usage: f orca <cmd>\n" +
  "  who                          this chat's bot/agent/session + this server\n" +
  "  bots                         bots: name, agent, purpose, id address\n" +
  "  chats [--bot <n>] [--all]    chats: title, last asked, last said\n" +
  "  status [--raw]               one screen: server, bots, open items, live work\n" +
  "                               --raw = \`orca status\` verbatim\n" +
  "  item [ls|new|show|set|done|cancel|comment]\n" +
  "                               ls [--all] [--status <s>] [--bot <n>]\n" +
  "                               new --title <t> [--done-means <t>] [--description <md>]\n" +
  "                               show <n> · set <n> ... · done <n> · cancel <n> --reason <t>|--reason-file <path>\n" +
  "                               comment <n> --text <t>\n" +
  "  work [ls] [--bot <n>]        work a bot started: state, PR, age, source\n" +
  "  worker <start|send|list> ... passthrough to `orca orchestration ...`\n" +
  "  connectors [--offer <svc>]   which tool each service uses, who it acts as\n" +
  "  ps [--since <age>] [--limit <n>]\n" +
  "                               worktrees: bot, branch, PR, agent state, age\n" +
  "  automations <verb> ...       ls|show|create|edit|remove|run|runs|cancel-run|\n" +
  "                               watch-pr|trigger-options (flags verbatim)\n" +
  "  hook <verb> ...              local webhook receiver: POST /hook/<name> wakes a bot\n" +
  "                               serve|add|rm|ls|test|install|uninstall|status\n" +
  "  <anything else> ...          raw passthrough to `" + BIN + " ...`, stdio inherit\n" +
  "\n" +
  "  --bot <name> picks the bot for item/work/chats; unset and not in a bot chat -> error\n" +
  "  --json on any reshaped cmd prints the CLI's own payload instead of the terse rows\n" +
  "exit: 0 ok · 1 wrapped command failed · 2 usage\n";

// ---- output ----
// Exit-code contract, chosen deliberately: `f orca` exits 0 when the wrapped verb
// ANSWERED (ok:true) and 1 when it REFUSED (ok:false / transport failure). That
// is stricter than upstream, and on purpose — measured, `orca bot item show 1
// --bot Maw` and `orca bot connectors` both exit 1 while returning a complete
// successful payload, so copying the CLI's status would make a good answer look
// like a failure. `f orca <raw passthrough>` keeps the CLI's own status verbatim
// instead, because there the caller asked for that command, not for this uck's
// verdict.
function out(s) {
  if (s == null || s === "") return;
  process.stdout.write(String(s).endsWith("\n") ? String(s) : String(s) + "\n");
}
function outLines(lines) {
  if (lines.length) process.stdout.write(lines.join("\n") + "\n");
}
// Errors are ALWAYS one line: a usage wall on stderr turns a failed call into a
// re-read of the whole surface. `f orca` with no args is the only usage printer.
function usageErr(msg) {
  process.stderr.write("f orca: " + msg + " — see: f orca\n");
  process.exit(2);
}
function fail(msg) {
  process.stderr.write("f orca: " + msg + "\n");
  process.exit(1);
}

// ---- orca invocation ----
// `raw` is for anything whose bytes matter: TTY writers and output the caller
// parses. stdio inherit means exit code and both streams are the CLI's own,
// untouched — no reshape, no swallowing.
function raw(argv) {
  const r = spawnSync(BIN, argv, { stdio: "inherit" });
  if (r.error) {
    if (r.error.code === "ENOENT")
      fail(`${BIN} not found (set $ORCA_CLI_COMMAND or put \`orca\` on PATH)`);
    fail(`${BIN}: ${r.error.message.split("\n")[0]}`);
  }
  process.exit(r.status == null ? 1 : r.status);
}

// `cap` captures for reshaping. An envelope error is folded into one line: the
// CLI prints its own `error: code: msg` to stderr AND the JSON envelope to
// stdout, so an uncaptured run shows the caller the same failure twice.
function cap(argv) {
  // A timeout is mandatory here: every reshaped command chains SEVERAL cap()
  // calls (`status` makes six), and a hung runtime would otherwise hang the uck
  // forever with no output. `raw` deliberately has no timeout — an interactive
  // or long-running wrapped verb must be allowed to take as long as it needs.
  const r = spawnSync(BIN, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: TIMEOUT_MS });
  if (r.error && r.error.code === "ENOENT") {
    fail(`${BIN} not found (set $ORCA_CLI_COMMAND or put \`orca\` on PATH)`);
  }
  if (r.error && !/ETIMEDOUT/i.test(String(r.error.message || ""))) {
    fail(`${BIN}: ${r.error.message.split("\n")[0]}`);
  }
  // ETIMEDOUT arrives as r.error (with a non-null status of its own on some
  // platforms) and as r.signal on others — check both, or a hung runtime hangs
  // the uck anyway and the timeout is decoration.
  if (r.error && /ETIMEDOUT/i.test(String(r.error.message || ""))) {
    return { ok: false, argv, error: `timed out after ${TIMEOUT_MS}ms (is the Orca runtime up? \`f orca status --raw\`)` };
  }
  if (r.status === null && r.signal) {
    return { ok: false, argv, error: `${BIN} killed by ${r.signal} after ${TIMEOUT_MS}ms (is the Orca runtime up? \`f orca status --raw\`)` };
  }
  let env = null;
  try {
    env = JSON.parse(String(r.stdout || "").trim());
  } catch {
    /* not the envelope: the verb printed plain text, or nothing */
  }
  if (env && typeof env === "object" && env.ok === false) {
    return {
      ok: false,
      argv,
      error: (env.error && (env.error.message || env.error.code)) || "command failed",
    };
  }
  if (env && typeof env === "object" && env.ok === true) {
    return { ok: true, argv, result: env.result == null ? {} : env.result };
  }
  if (r.status !== 0) {
    const errLine = String(r.stderr || "").split("\n").find((l) => l.trim());
    const outLine = String(r.stdout || "").split("\n").find((l) => l.trim());
    return { ok: false, argv, error: errLine || outLine || `exit ${r.status}` };
  }
  return { ok: true, argv, plain: String(r.stdout || "") };
}

function needResult(r, what) {
  if (!r.ok) fail(`${what}: ${r.error}`);
  return r.result || {};
}

// ---- arg helpers ----
// Flags are consumed by name so a user flag never becomes a positional. A value
// is consumed WITH its flag — but only for the flags this uck reshapes. For any
// other flag the next token is not ours to consume: `f orca item ls --title
// --all` must still forward `--all`, not eat it as --title's value.
//
// `seen` and `value` are kept SEPARATE on purpose, and `has()` is not a
// synonym for `value()`. The first version of this helper recorded every flag in
// one set, so `--bot Maw` answered `has("bot") === true` AND `has("all") ===
// true` for any other flag name — and every reshaped verb then silently dropped
// the `--json`/`--all` the user asked for and reshaped PROSE into an empty
// result. Measured: `f orca bots` printed "no bots on this server" while
// `orca bot list` one line earlier printed a bot. A reshape that reports
// "nothing" when there is something is the worst possible failure for a
// discovery command, so: `has(x)` means "x was given a value", never "some flag
// was present".
// A flag is a member here ONLY because a reshaped verb in this file calls
// `a.value(name)` — a flag this uck does not consume must stay out so its value
// is forwarded verbatim instead of being eaten as ours. Measured against the
// `a.value(...)` call sites: `reason` was advertised by the usage line
// (`cancel <n> --reason <t>`) and guarded on at `item cancel`, but absent here,
// so `a.value("reason")` was always undefined and the guard refused EVERY
// `item cancel` — including the correctly-supplied one — before raw passthrough
// could reach the CLI. The member `cursor` is the opposite error: nothing reads
// it, so it consumed a value token the caller had not offered to us. Kept in
// sync by orca/test/value-flags.test.mjs, which derives the set from this file's
// own call sites and checks every advertised `--flag <value>` in USAGE against it.
// `reason` is NO LONGER read through a.value(): the cancel guard now decides on the
// raw token stream (flagValue), because a.value() cannot tell `--reason ''` (present,
// empty) from absent and cannot see the inline `--reason=` form at all. A set member
// nothing reads still consumes a value token the caller did not offer us, so `reason`
// is gone from here — and so is its sibling `--reason-file`, which the cancel path
// forwards VERBATIM (never consumed). Both are kept in sync by value-flags.test.mjs.
const OUR_VALUE_FLAGS = new Set(["bot", "status", "limit", "after", "since", "offer", "workspace"]);
function parse(tokens) {
  const vals = {};
  const seen = new Set();
  const pos = [];
  // After `--`, every token is positional by definition (`--text --foo`).
  const stop = tokens.indexOf("--");
  const head = stop === -1 ? tokens : tokens.slice(0, stop);
  for (let i = 0; i < head.length; i++) {
    const t = head[i];
    if (!t.startsWith("--")) {
      pos.push(t);
      continue;
    }
    const name = t.slice(2);
    seen.add(name);
    if (!OUR_VALUE_FLAGS.has(name)) continue;
    const next = head[i + 1];
    // A value flag with no value token is left as seen-without-value: the
    // wrapped CLI reports the missing argument, we never invent one.
    if (next !== undefined && !next.startsWith("--")) vals[name] = head[++i];
  }
  return {
    vals,
    seen,
    pos,
    // "was THIS flag given, and with what value" — false for a bare `--all`.
    has: (n) => vals[n] !== undefined,
    value: (n) => vals[n],
    // "was THIS flag token present at all" — for boolean flags.
    bool: (n) => seen.has(n),
    // Flags the user typed that this command does not consume, so a caller can
    // forward them instead of swallowing them.
    unknown: (ours) => [...seen].filter((n) => !ours.has(n)),
  };
}
// A reshaped command ALWAYS asks the CLI for `--json`: the reshape reads the
// machine-readable payload, and parsing the prose help wall instead yields an
// EMPTY result rather than an error — which is how `f orca bots` came to print
// "no bots on this server" while `orca bot list` one line earlier had printed a
// bot. So: force `--json` for every reshape, and drop the user's own `--json`
// token so it is not forwarded twice (the CLI rejects a duplicate flag).
const JSON_FLAG = ["--json"];
// "Was this flag given a VALUE on the raw token stream?" — the predicate the raw
// passthrough guards need, and the one `parse()` cannot give them.
//
// WHY THIS EXISTS WHEN `has()` DOES. parse() only assigns values to flags listed in
// OUR_VALUE_FLAGS, and a raw-path verb must NOT list its flags there (consuming a
// value token would rewrite an argv this uck does not own — see the comment on that
// set). So for a raw-path flag `a.value(n)` is undefined forever, and `a.has(n)` is
// not a fix either: it is defined as `vals[n] !== undefined`, which is exactly
// `value(n) !== undefined`, so it is undefined too. A guard built on either can only
// ever answer "no" — which is how `item new --title` ended up validated by a regex
// that matched the bare token instead of the value. `a.bool(n)` is the other wrong
// tool: it reads `seen`, so it is true for every one of those cases, good and broken
// alike, and the comment atop parse() exists precisely because `seen` means "a flag
// token appeared", never "this flag got a value".
//
// So the answer comes from the tokens themselves. What counts as a value was measured
// against `orca bot item add --title …` (the auth wall is DOWNSTREAM of flag parsing,
// so reaching "Only a bot writes items" proves the value was accepted):
//   --title=x            accepted   → an inline `=` form is a value
//   --title=             "Missing required --title" → an empty inline form is not
//   --title -            accepted   → a single short dash IS a value
//   --title -file        accepted   → ditto (every text flag has a -file twin)
//   --title -x           accepted   → ditto
//   --title --done-means "--title requires a value; it was passed with none." → a
//                          following LONG flag is not a value; it is the shipped bug
//   --title --           "Unknown flag --" → the end-of-flags marker is not a value
function flagHasValue(tokens, name) {
  const long = `--${name}`;
  const inline = `${long}=`;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === long) {
      const next = tokens[i + 1];
      // A value is anything that is not another long flag (and not bare `--`).
      if (next !== undefined && !(next.startsWith("--") && next.length > 2)) return true;
    } else if (t.startsWith(inline) && t.length > inline.length) {
      return true;
    }
  }
  return false;
}
// The value a flag ACTUALLY carries on the raw token stream, and whether it carries
// a NON-EMPTY one. flagHasValue() above answers "did a value token follow?" — which
// is true for `--reason ''` (the shell hands us an empty argv element) and for the
// inline `--reason=`? No: inline `--reason=` has length == inline, so flagHasValue is
// false there — but a plain `--reason ''` IS a value token, so flagHasValue says yes
// and the empty string sails through to the CLI.
//
// Measured on orca 1.4.299: the CLI's value reader accepts "" as SUCCESS and ships
// `reason: ""`; the server rejects it two layers later with "Canceling needs a
// reason: --reason '...'" — naming the flag the caller just passed. Empty stdin via
// `--reason-file /dev/stdin` behaves the same. Both are the same boundary: an EMPTY
// value is not a reason. `--reason ' '` (whitespace) is NOT rejected by upstream (it
// clears flag parsing and reaches the auth wall), so only a truly empty value is.
// Return: { given: bool (the flag token appeared), text: string|undefined (its value
// as argv carries it, inline `=` form included), nonEmpty: bool (given AND text !== "").
function flagValue(tokens, name) {
  const long = `--${name}`;
  const inline = `${long}=`;
  let given = false;
  let text;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === long) {
      given = true;
      const next = tokens[i + 1];
      if (next !== undefined && !(next.startsWith("--") && next.length > 2)) {
        text = next;
      } else {
        text = undefined;
      }
    } else if (t.startsWith(inline)) {
      given = true;
      // `--reason=` is the inline EMPTY form: text === "" -> not a reason.
      text = t.slice(inline.length);
    }
  }
  return { given, text, nonEmpty: given && text !== undefined && text !== "" };
}
// `--json` means "give me the payload". cap() already folded an envelope error
// into one `f orca: ` line. What it captured is the CLI's own `result` object, so
// it is printed straight from the parent — no re-invocation, no re-serialization
// of the whole envelope. (An earlier version spawned the CLI a SECOND time to
// echo its stdout: that doubled every call, which for a mutating verb would mean
// running it twice.)
function echoPayload(r) {
  if (!r.ok) fail(r.error);
  process.stdout.write(JSON.stringify(r.result ?? null, null, 2) + "\n");
}
function botFlag(a) {
  return a.value("bot") ? ["--bot", a.value("bot")] : [];
}
function age(ms) {
  if (!ms) return "-";
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "0m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
function clip(s, n) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
// Upstream help is reached only in-process: `f <uck> --help` is routed to
// `f help <uck>` by f itself, so it never arrives here as a command.
function isHelp(t) {
  return t === "-h" || t === "--help" || t === "help";
}

// ---- who ----
// `orca status` caller field is this agent's session, when Orca resolved one;
// the worktree's botOwner is which bot owns the workspace this command runs in.
// Both are facts from the runtime, not guesses from env var names.
function cmdWho(a) {
  const st = needResult(cap(["status", ...JSON_FLAG]), "status");
  // `who` composes four calls, so --json prints the composed object rather than
  // one CLI payload; that is the one place this uck re-serializes.
  if (a.bool("json")) {
    out(JSON.stringify(st, null, 2));
    return;
  }
  // WHY process.cwd() AND NOT `orca worktree current`: measured, `worktree
  // current` does NOT resolve the calling directory — run from /tmp it answered
  // with the searobin worktree, so "which bot am I under" came back wrong. It
  // also takes no --worktree flag ("Unknown flag --worktree for command: worktree
  // current"). `worktree ps --json` DOES key each row by `path`, so matching
  // process.cwd() against it is the only lookup that answers about the caller.
  const wt = cap(["worktree", "ps", "--limit", "500", ...JSON_FLAG]);
  const here2 = process.cwd();
  const rows = wt.ok ? wt.result.worktrees || [] : [];
  // Longest matching path wins: a workspace nested inside another would otherwise
  // answer with the outer one.
  let w = null;
  for (const x of rows) {
    if (!x.path) continue;
    if (x.path === here2 || here2.startsWith(x.path + "/")) {
      if (!w || x.path.length > w.path.length) w = x;
    }
  }
  // A bot's Home Chat runs in the bot's own folder-workspace, which is not an
  // ancestor of anything; fall back to `worktree current` only when cwd matched
  // nothing, and say which lookup produced the answer.
  const wtCur = w ? null : cap(["worktree", "current", ...JSON_FLAG]);
  if (!w && wtCur.ok) w = wtCur.result.worktree || null;
  const bots = cap(["bot", "list", ...JSON_FLAG]);
  // `ps` labels the bot with a NAME (`bot`), and Home folders have no botOwner at
  // all; resolve through the name first, then through botOwner.botId.
  const byName = bots.ok ? (bots.result.bots || []).find((b) => w && b.name === w.bot) : null;
  const byId = bots.ok && w && w.botOwner && w.botOwner.botId
    ? (bots.result.bots || []).find((b) => b.id === w.botOwner.botId)
    : null;
  const bot = byName || byId || null;
  const rt = st.runtime || {};
  const lines = [];
  if (bot) lines.push(`bot: ${bot.name}  address: bot:${bot.name}  id: bot:${bot.id}`);
  else if (w && w.botOwner) lines.push(`bot: (id ${w.botOwner.botId}, not in \`f orca bots\`)`);
  else lines.push("bot: none (no bot owns this workspace; pass --bot <name>)");
  // The AGENT that answers is the agent of the open agent session in this
  // workspace, which is what `worktree ps` reports per agent; a bot's Home Chat
  // may be served by a different agent than a worktree spawned under it.
  const agents = (w && w.agents) || [];
  const agent = agents.length ? agents[agents.length - 1].agentType : bot ? bot.agent || "?" : "?";
  lines.push(`agent: ${agent}${agents.length > 1 ? ` (+${agents.length - 1} more open)` : ""}`);
  if (w) lines.push(`workspace: ${w.displayName || "-"}  branch: ${String(w.branch || "-").replace("refs/heads/", "")}  path: ${w.path || "-"}`);
  if (st.caller) lines.push(`orca session: ${st.caller.orcaSessionId}  live: ${st.caller.live === true}`);
  else lines.push("orca session: unresolved (not running as an Orca agent session)");
  lines.push(`server: ${st.target && st.target.kind ? st.target.kind : "?"}  runtime: ${rt.runtimeId || "-"}  appVersion: ${rt.appVersion || "-"}  state: ${rt.state || "-"}`);
  if (!wt.ok) lines.push(`workspace: unknown — ${wt.error}`);
  else if (!w) lines.push(`workspace: not Orca-managed (${here2})`);
  outLines(lines);
}

// ---- bots ----
// ---- status ----
// One screen: server, bots, my items, live work. Each section is independent and
// a section that cannot answer prints WHY rather than looking empty — an empty
// section that is really an error is the failure mode this whole uck exists to
// avoid. `--raw` hands the whole thing to `orca status` instead.
function cmdStatus(a, rest) {
  if (a.bool("json")) {
    const parts = {
      status: cap(["status", ...JSON_FLAG]),
      bots: cap(["bot", "list", ...JSON_FLAG]),
      items: cap(["bot", "item", "list", ...botFlag(a), ...JSON_FLAG]),
      work: cap(["bot", "work", "list", ...botFlag(a), ...JSON_FLAG]),
      workers: cap(["orchestration", "worker-list", ...JSON_FLAG]),
      worktrees: cap(["worktree", "ps", ...JSON_FLAG]),
    };
    const out2 = {};
    for (const [k, r] of Object.entries(parts)) out2[k] = r.ok ? r.result : { error: r.error };
    out(JSON.stringify(out2, null, 2));
    return;
  }
  const st = cap(["status", ...JSON_FLAG]);
  const rt = st.ok ? st.result || {} : {};
  const app = rt.app || {};
  const run = rt.runtime || {};
  const lines = [];
  lines.push(
    st.ok
      ? `server: ${rt.target?.kind || "?"}  runtime ${run.state || "?"}  app ${app.running ? "running pid " + app.pid : "not running"}  v${run.appVersion || "?"}`
      : `server: unreachable — ${st.error}`,
  );
  if (rt.graph && rt.graph.state !== "ready") lines.push(`graph: ${rt.graph.state}`);
  if (rt.degraded) lines.push(`degraded: ${clip(rt.degraded, 150)}`);
  if (rt.caller) lines.push(`this session: ${rt.caller.orcaSessionId}  live: ${rt.caller.live === true}`);

  const botsR = cap(["bot", "list", ...JSON_FLAG]);
  const bots = botsR.ok ? botsR.result.bots || [] : null;
  lines.push(bots === null ? `bots: unknown — ${botsR.error}` : `bots: ${bots.length}${bots.length ? " (" + bots.map((b) => b.name).join(", ") + ")" : ""}`);

  // Items and work need a bot; without one the CLI refuses, so name the fix.
  const botArgs = botFlag(a);
  const named = a.value("bot") || (bots && bots.length === 1 ? bots[0].name : null);
  const itemArgs = botArgs.length ? botArgs : named ? ["--bot", named] : [];
  const itemsR = cap(["bot", "item", "list", ...itemArgs, ...JSON_FLAG]);
  if (!itemsR.ok) lines.push(`items: ${itemsR.error}`);
  else {
    const items = (itemsR.result.items || []).filter((i) => i.status !== "done" && i.status !== "canceled");
    lines.push(`items: ${items.length} open`);
    for (const i of items.slice(0, 8)) lines.push(`  #${i.number}  ${i.status}  ${clip(i.title, 60)}  ${age(i.updatedAt)}`);
    if (items.length > 8) lines.push(`  +${items.length - 8} more (f orca item ls)`);
  }
  const workR = cap(["bot", "work", "list", ...itemArgs, ...JSON_FLAG]);
  if (!workR.ok) lines.push(`live work: ${workR.error}`);
  else {
    const live = (workR.result.items || []).filter((w) => !["done", "succeeded", "failed", "cancelled", "abandoned"].includes(String(w.state)));
    lines.push(`live work: ${live.length}`);
    for (const w of live.slice(0, 8)) lines.push(`  ${w.dispatchId}  ${w.state}  ${clip(w.title, 45)}  ${w.workspace || ""}  ${age(w.startedAt)}`);
  }
  const workersR = cap(["orchestration", "worker-list", ...JSON_FLAG]);
  if (workersR.ok) {
    const ws = (workersR.result.workers || []).filter((w) => w.liveness === "live");
    lines.push(`workers live: ${ws.length}`);
    for (const w of ws.slice(0, 8)) lines.push(`  ${w.dispatchId}  ${w.state}/${w.outcome || "-"}  ${w.agent}  ${w.host || ""}`);
  }
  const psR = cap(["worktree", "ps", ...JSON_FLAG]);
  if (psR.ok) {
    const rows = psR.result.worktrees || [];
    const active = rows.filter((w) => w.liveTerminalCount > 0 || w.status === "active" || w.status === "working");
    lines.push(`worktrees: ${rows.length} (${active.length} with live agents)`);
    for (const w of active.slice(0, 8)) lines.push(`  ${w.displayName || w.path}  ${w.bot ? "bot:" + w.bot + "  " : ""}${w.status}  ${age(w.lastActivityAt)}`);
    const omitted = psR.result.hostScope?.omittedHostIds;
    if (omitted && omitted.length) lines.push(`  hosts NOT covered: ${omitted.join(", ")}`);
  } else lines.push(`worktrees: ${psR.error}`);
  outLines(lines);
}
// Flags this uck consumes for `status`, so --raw does not forward a uck-only flag.
function stripFlags(tokens) {
  return tokens.filter((t) => t !== "--raw");
}

function cmdBots(a) {
  const r = cap(["bot", "list", ...JSON_FLAG]);
  if (a.bool("json")) return echoPayload(r);
  const res = needResult(r, "bot list");
  const bots = res.bots || [];
  const lines = bots.map((b) => {
    const parts = [`bot:${b.name}`, b.agent || "?", b.paused ? "paused" : "active", `bot:${b.id}`];
    if (b.chats && b.chats.count != null) parts.push(`chats:${b.chats.count}`);
    return parts.join("  ");
  });
  bots.forEach((b) => {
    if (b.specialty) lines.push(`  ${b.name}: ${clip(b.specialty, 110)}`);
    if (b.linked && b.linked.length) lines.push(`  ${b.name} linked: ${b.linked.map((l) => l.name || l.kind || l).join(", ")}`);
  });
  for (const u of res.unreachable || []) lines.push(`unreachable: ${u.name || u.id || JSON.stringify(u)}`);
  if (!bots.length) out("no bots on this server");
  else outLines(lines);
}

// ---- chats ----
function cmdChats(a) {
  const r = cap(["bot", "chats", ...botFlag(a), ...(a.bool("all") ? ["--all"] : []), ...JSON_FLAG]);
  if (a.bool("json")) return echoPayload(r);
  const res = needResult(r, `bot chats${a.value("bot") ? " --bot " + a.value("bot") : ""}`);
  const chats = res.chats || [];
  outLines(
    chats.map((c) =>
      [
        c.id,
        c.home ? "home" : c.self ? "this" : "-",
        c.closed ? "closed" : "open",
        clip(c.title, 40),
        `last: asked "${clip(c.lastAsked, 60)}" said "${clip(c.lastSaid, 60)}"`,
        age(c.lastActivityAt),
      ].join("  "),
    ),
  );
  if (!chats.length) out(`no chats${res.bot ? " for " + res.bot : ""}`);
}

// ---- item ----
const ITEM_STATES = "planned|in-progress|waiting|needs-you|done|canceled";
function itemRows(items) {
  return (items || []).map((i) =>
    [
      `#${i.number}`,
      i.status,
      clip(i.title, 70),
      i.assignee && i.assignee.name ? `for:${i.assignee.name}` : "",
      i.question ? "ASKS-YOU" : "",
      i.links && i.links.length ? `links:${i.links.length}` : "",
      age(i.updatedAt || i.lastActivityAt),
    ]
      .filter(Boolean)
      .join("  "),
  );
}
function cmdItem(a, rest, tokens) {
  const sub = rest[0];
  if (!sub || sub === "ls") {
    const flags = [];
    if (a.bool("all")) flags.push("--all");
    if (a.value("status")) flags.push("--status", a.value("status"));
    if (a.value("limit")) flags.push("--limit", a.value("limit"));
    if (a.bool("here")) flags.push("--here");
    const r = cap(["bot", "item", "list", ...botFlag(a), ...flags, ...JSON_FLAG]);
    if (a.bool("json")) return echoPayload(r);
    const res = needResult(r, `item ls${a.value("bot") ? " --bot " + a.value("bot") : ""}`);
    outLines(itemRows(res.items));
    if (!res.items || !res.items.length) out(`no items${a.value("status") ? " with status " + a.value("status") : " (try: f orca item ls --all)"}`);
    const counts = res.counts || {};
    const summary = Object.keys(counts).map((k) => `${counts[k]} ${k}`);
    if (summary.length) out(`counts: ${summary.join(", ")}`);
    return;
  }
  if (sub === "new" || sub === "add") {
    const body = tokens.slice(1);
    // THE DEFECT WAS AN UNSATISFIABLE GUARD, NOT A WRONG PREDICATE.
    // Upstream's contract is `orca bot item add --title <text> [...]`, so the flag is
    // satisfied only by a VALUE, and a valueless `--title` is a usage error this uck
    // should own (exit 2) rather than forward for the CLI to reject (exit 1 — the
    // wrong layer, with the wrong exit code for a usage error). The old guard could
    // never see that difference: `title` is deliberately absent from OUR_VALUE_FLAGS
    // because these verbs are raw passthrough, so `a.value("title")` was dead code and
    // only the `/--title(\s|$)/` branch ran — and that pattern matches a BARE
    // `--title`, so it checked the token, not the value its own message demands.
    // Measured on the broken build: `f orca item new --title --done-means x` was waved
    // through and the operator got upstream's "--title requires a value; it was passed
    // with none." Swapping in `a.has("title")` — the fix this bug was reported with —
    // changes nothing, because has() ≡ value() ≠ undefined; it would also newly REJECT
    // `--title=x`, which upstream accepts. See flagHasValue() for the measured truth
    // table this guard now implements.
    if (!flagHasValue(body, "title"))
      usageErr("item new needs --title <text> (optional --done-means <text>, --description <markdown>)");
    raw(["bot", "item", "add", ...body]);
    return;
  }
  if (sub === "show") {
    if (!rest[1]) usageErr("item show needs <n>");
    const flags = a.value("after") ? ["--after", a.value("after")] : [];
    const r = cap(["bot", "item", "show", rest[1], ...flags, ...JSON_FLAG]);
    if (a.bool("json")) return echoPayload(r);
    const res = needResult(r, `item show ${rest[1]}`);
    const i = res.item;
    if (!i) {
      out(JSON.stringify(res, null, 2));
      return;
    }
    outLines([
      `#${i.number}  ${i.status}  ${i.title}`,
      `owner: ${i.owner && i.owner.name ? i.owner.name : "-"}`,
      `assignee: ${i.assignee && i.assignee.name ? i.assignee.name + " (" + (i.assignee.kind || "?") + ")" : "-"}`,
      `done-means: ${clip(i.doneMeans, 200) || "-"}`,
      `description: ${clip(i.description, 400) || "-"}`,
      `chat: ${i.chat ? `${i.chat.title} (${i.chat.id})` : "-"}`,
      `links: ${(i.links || []).map((l) => `${l.kind}:${l.ref}${l.state ? "/" + l.state : ""}${l.pr ? " pr:" + l.pr : ""}`).join(", ") || "none"}`,
      `question: ${i.question ? clip(i.question.text || i.question, 200) : "none"}`,
      `close-note: ${clip(i.closeNote, 200) || "-"}`,
      `updated: ${age(i.updatedAt)} ago  version: ${i.version}`,
    ]);
    const events = res.events || res.activity || [];
    if (events.length) out(`events: ${events.length} (latest ${events[events.length - 1].id || "?"}) — full: f orca item show ${rest[1]} --json`);
    return;
  }
  if (sub === "done") {
    if (!rest[1]) usageErr("item done needs <n>");
    raw(["bot", "item", "done", ...tokens.slice(1)]);
    return;
  }
  if (sub === "cancel") {
    if (!rest[1]) usageErr("item cancel needs <n>");
    // A REASON IS ONE OF TWO THINGS: `--reason <text>` or `--reason-file <path>`.
    // Measured on orca 1.4.299, the CLI's own rules (reached before the auth wall):
    //   --reason 'x'                       accepted
    //   --reason ' ' (whitespace)          accepted
    //   --reason ''                        REJECTED at the server: "Canceling needs a reason"
    //   --reason=                          REJECTED at the server, same message
    //   --reason (no value token)          "--reason requires a value; it was passed with none."
    //   --reason-file <non-empty file>     accepted
    //   --reason-file <empty file>         REJECTED at the server, same message as --reason ''
    //   --reason-file (no value token)     "--reason-file requires a value; it was passed with none."
    //   --reason x --reason-file f         "Use either --reason or --reason-file, not both"
    //
    // The old guard was `if (!a.value("reason"))` — it knew only --reason, so a
    // CORRECT `--reason-file /path` call was refused by this uck (exit 2, no argv),
    // and `--reason ''` got the same "needs --reason" message blaming a flag the
    // caller HAD passed. Both are the boundary this guard owns:
    //   - BOTH flags present: forward verbatim; the CLI's "not both" refusal (exit 1)
    //     is the right layer. (Only reject here if the pair is also empty — the
    //     CLI still names the pair, so forwarding keeps its message.)
    //   - --reason given: it must carry a NON-EMPTY value; empty or valueless is a
    //     usage error (exit 2) naming --reason, so the caller is never sent to a
    //     server message that says "...--reason '...'" after they passed it.
    //   - --reason-file given: it is forwarded; the CONTENT lives in the file, so
    //     whether the file is empty is the CLI/server's call (measured: an empty
    //     file is rejected upstream with the same "Canceling needs a reason"). We
    //     do not read the file here — forwarding is the back-compat contract, and a
    //     file that changes between check and forward is not ours to own.
    //   - NEITHER given: usage error (exit 2), as before.
    // Nothing is added to OUR_VALUE_FLAGS for reason-file: it is forwarded verbatim
    // and must not have its value token consumed/rewritten by parse().
    const reason = flagValue(tokens.slice(1), "reason");
    const reasonFile = flagValue(tokens.slice(1), "reason-file");
    if (reason.given && reasonFile.given) {
      // Both supplied: upstream owns the conflict. Forward so its one-line refusal
      // survives, exactly as the old code did when a.value("reason") was set.
      raw(["bot", "item", "cancel", ...tokens.slice(1)]);
      return;
    }
    if (reason.given) {
      if (!reason.nonEmpty) usageErr("item cancel needs --reason with a non-empty value, not '' (or use --reason-file <path>)");
      raw(["bot", "item", "cancel", ...tokens.slice(1)]);
      return;
    }
    if (reasonFile.given) {
      // Forward verbatim; an empty --reason-file value token (a bare flag) is
      // forwarded too — the CLI's own "--reason-file requires a value; it was passed
      // with none." is the measured message and names the right flag.
      raw(["bot", "item", "cancel", ...tokens.slice(1)]);
      return;
    }
    usageErr("item cancel needs --reason <text> or --reason-file <path> (the CLI requires one)");
    return;
  }
  if (sub === "comment" || sub === "set" || sub === "link" || sub === "reassign") {
    if (!rest[1]) usageErr(`item ${sub} needs <n>`);
    raw(["bot", "item", sub, ...tokens.slice(1)]);
    return;
  }
  raw(["bot", "item", ...tokens]);
}

// ---- work ----
function cmdWork(a, rest, tokens) {
  const sub = rest[0];
  if (sub && sub !== "ls" && sub !== "list") {
    // `orca bot work forget` and any later verb stay reachable verbatim.
    raw(["bot", "work", ...tokens]);
    return;
  }
  const r = cap(["bot", "work", "list", ...botFlag(a), ...JSON_FLAG]);
  if (a.bool("json")) return echoPayload(r);
  const res = needResult(r, `work ls${a.value("bot") ? " --bot " + a.value("bot") : ""}`);
  const items = res.items || [];
  outLines(
    items.map((w) =>
      [
        w.dispatchId,
        w.state,
        w.outcome ? `outcome:${w.outcome}` : "",
        clip(w.title, 50),
        w.agent || "",
        w.workspace ? `wt:${w.workspace}` : "",
        w.pr ? `pr:${w.pr}` : "",
        w.source && w.source.title ? `from:${clip(w.source.title, 24)}` : "",
        age(w.startedAt),
      ]
        .filter(Boolean)
        .join("  "),
    ),
  );
  if (!items.length) out(`no work listed${res.botName ? " for " + res.botName : ""}`);
}

// ---- worker / orchestration ----
const ORCH_ALIAS = { list: "worker-list", start: "worker-start", ls: "worker-list" };
function cmdWorker(tokens) {
  const sub = tokens[0];
  if (!sub) usageErr("worker needs start|send|list (f orca worker list)");
  if (isHelp(sub)) {
    out(USAGE);
    return;
  }
  if (sub === "send") {
    raw(["orchestration", "send", ...tokens.slice(1)]);
    return;
  }
  if (sub === "start") {
    raw(["orchestration", "worker-start", ...tokens.slice(1)]);
    return;
  }
  if (sub === "list" || sub === "ls") {
    raw(["orchestration", "worker-list", ...tokens.slice(1)]);
    return;
  }
  // Anything else is an orchestration verb name, verbatim: the surface is large
  // and inventing a mapping here would be the first thing to go stale.
  const verb = ORCH_ALIAS[sub] || sub;
  raw(["orchestration", verb, ...tokens.slice(1)]);
}

// ---- ps ----
function cmdPs(a) {
  const flags = [];
  if (a.value("since")) flags.push("--since", a.value("since"));
  if (a.value("limit")) flags.push("--limit", a.value("limit"));
  const r = cap(["worktree", "ps", ...flags, ...JSON_FLAG]);
  if (a.bool("json")) return echoPayload(r);
  const res = needResult(r, "ps");
  const wts = res.worktrees || [];
  const lines = [];
  for (const w of wts) {
    lines.push(
      [
        w.displayName || w.path || w.worktreeId,
        w.bot ? `bot:${w.bot}${w.botHome ? " (home)" : ""}` : "",
        w.repo || "",
        String(w.branch || "").replace("refs/heads/", "") || "",
        w.status || w.workspaceStatus || "",
        w.liveTerminalCount ? `live:${w.liveTerminalCount}` : "",
        w.unread ? "unread" : "",
        w.linkedPR ? `pr:${w.linkedPR}` : "",
        w.hostId ? `host:${w.hostId}` : "",
        age(w.lastActivityAt),
      ]
        .filter(Boolean)
        .join("  "),
    );
    for (const ag of w.agents || []) {
      lines.push(
        `  agent ${ag.agentType || "?"} ${ag.state || "?"}${ag.mainAgent && ag.mainAgent.outcome ? "/" + ag.mainAgent.outcome : ""}  ${ag.address || ""}  asked "${clip(ag.prompt, 60)}"`,
      );
      if (ag.lastAssistantMessage) lines.push(`    said "${clip(ag.lastAssistantMessage, 90)}"`);
    }
  }
  if (!wts.length) out("no worktrees in this page");
  else outLines(lines);
  if (res.truncated) out(`page: ${wts.length}/${res.totalCount} (raise with --limit <n>)`);
  const omitted = res.hostScope && res.hostScope.omittedHostIds;
  if (omitted && omitted.length) out(`hosts NOT covered by this answer: ${omitted.join(", ")} — empty rows here are not evidence those hosts have nothing`);
}

// ---- connectors ----
function cmdConnectors(a) {
  const flags = [];
  if (a.value("offer")) flags.push("--offer", a.value("offer"));
  if (a.value("workspace")) flags.push("--workspace", a.value("workspace"));
  const r = cap(["bot", "connectors", ...flags, ...JSON_FLAG]);
  if (a.bool("json")) return echoPayload(r);
  const res = needResult(r, "connectors");
  // Shape is per-runtime; print one line per service, and fall back to the
  // payload rather than guessing at keys.
  const list = res.connectors || res.services || res.items || null;
  if (!Array.isArray(list)) {
    out(JSON.stringify(res, null, 2));
    return;
  }
  outLines(
    list.map((c) =>
      [c.service || c.name, c.tool || c.command || "", c.signedIn === false ? "SIGNED OUT" : "signed in", c.actsAs ? `as:${clip(c.actsAs, 40)}` : "", c.needsOwner ? "owner-action" : ""]
        .filter(Boolean)
        .join("  "),
    ),
  );
}

// ---- automations ----
const AUTO_ALIAS = { ls: "list", list: "list", rm: "remove", watchpr: "watch-pr", "watch-pr": "watch-pr" };
function cmdAutomations(a, tokens) {
  const sub = tokens[0];
  if (!sub) {
    raw(["automations", "list"]);
    return;
  }
  if (isHelp(sub)) {
    out(USAGE);
    return;
  }
  if (sub === "ls" || sub === "list") {
    const r = cap(["automations", "list", ...JSON_FLAG]);
    if (a.bool("json")) return echoPayload(r);
    const res = needResult(r, "automations ls");
    const items = res.automations || res.items || [];
    outLines(
      items.map((x) =>
        [x.id, x.name || "-", x.enabled === false ? "disabled" : "enabled", x.trigger || x.triggerKind || "", x.bot ? `bot:${x.bot}` : "", x.schedule || x.cron || ""].filter(Boolean).join("  "),
      ),
    );
    if (!items.length) out("no automations");
    return;
  }
  // Everything else: verbatim, so create/edit/watch-pr flags stay exactly the
  // CLI's own.
  raw(["automations", AUTO_ALIAS[sub] || sub, ...tokens.slice(1)]);
}

export function register(_ctx) {
  return {
    name: "orca",
    desc: "Orca CLI, terse: bots/chats/items/work/workers/worktrees/automations/hook receiver + raw passthrough",
    skills: [{ name: "f-orca", path: path.join(here, "SKILL.md") }],
    run: async (rawArgv, args) => {
      // f calls `uck.run(rest, uck.argv?.(rest) ?? { _: rest }, ctx)`. This uck
      // declares no `argv:` hook, so `args` is literally `{ _: rawArgv }` and
      // every `--flag` is a POSITIONAL there. Read the raw argv as authoritative
      // and `args._` only as a fallback for a harness that pre-parses.
      const tokens = (Array.isArray(rawArgv) ? rawArgv : (args?._ ?? []).map(String)).map(String);
      if (!tokens.length) {
        process.stdout.write(USAGE);
        process.exit(2);
      }
      const cmd = tokens[0];
      if (isHelp(cmd)) {
        // Reached only in-process; `f orca --help` is answered by f itself.
        process.stdout.write(USAGE);
        return;
      }
      const rest = tokens.slice(1);
      const a = parse(rest);
      // Positional tokens only, so a flag value can never be read as an item number.
      const posOf = (t) => parse(t).pos;

      switch (cmd) {
        case "who":
          return cmdWho(a);
        case "bot":
        case "bots": {
          // Only a POSITIONAL is a subcommand. `f orca bots --json` is the bot
          // list with a flag; reading the first token after `bots` as a verb made
          // `--json` a subcommand name and failed the plainest command in the uck.
          const sub = posOf(rest)[0];
          if (sub) return cmdBotSub(a, sub, rest);
          return cmdBots(a);
        }
        case "chats":
          return cmdChats(a);
        case "status":
          // `f orca status --raw` is `orca status` verbatim; the default is the
          // one-screen roll-up below.
          if (a.bool("raw")) return raw(["status", ...stripFlags(rest)]);
          return cmdStatus(a, rest);
        case "item":
        case "items":
          return cmdItem(a, posOf(rest), rest);
        case "work":
        case "works":
          return cmdWork(a, posOf(rest), rest);
        case "worker":
        case "workers":
          return cmdWorker(rest);
        case "connectors":
          return cmdConnectors(a);
        case "ps":
          return cmdPs(a);
        case "automation":
        case "automations":
          return cmdAutomations(a, rest);
        case "hook": {
          // hook.mjs holds the receiver: it needs an event loop (index.js is
          // one-shot and spawnSync-based), so the wake call there is async spawn.
          // It returns a status instead of calling process.exit so `serve` can
          // install signal handlers and the tests can drive it in-process.
          const { runHook } = await import("./hook.mjs");
          const code = await runHook(rest);
          if (code) process.exit(code);
          return;
        }
        default:
          // Raw passthrough: the whole argv, unchanged. This is what makes
          // `f orca artifacts ls` reach `orca artifacts ls`.
          return raw(tokens);
      }
    },
  };
}

// `f orca bots` lists bots. A subcommand of `bot` is either forwarded verbatim
// (it is the CLI's own surface) or refused in one line; `f orca bots --offer x`
// is a bot PROPOSAL, so it is never silently rewritten.
function cmdBotSub(a, sub, rest) {
  if (isHelp(sub)) {
    out(USAGE);
    return;
  }
  if (sub === "connectors") return cmdConnectors(a);
  if (sub === "chats") return cmdChats(a);
  if (sub === "item" || sub === "items") return cmdItem(a, parse(rest).pos.slice(1), rest.slice(rest.indexOf(sub) + 1));
  if (sub === "work" || sub === "works") return cmdWork(a, parse(rest).pos.slice(1), rest.slice(rest.indexOf(sub) + 1));
  if (["create", "reply", "tools", "import", "google-setup", "composio"].includes(sub)) {
    raw(["bot", ...rest]);
    return;
  }
  fail(`'bots' takes no subcommand '${sub}' — use: f orca ${sub === "ls" ? "bots" : "<orca verb>"} ... (f orca for the list)`);
}

export default { register };
