// f web-access — web search, page fetching and claim checking, driven through
// the pi-web-access MCP server (github.com/nicobailon/pi-web-access, MIT).
//
// WHY IT IS SHAPED LIKE THIS
//
// pi-web-access is a Pi *extension*: its entry point exports
// `default function (pi: ExtensionAPI)` and registers four tools against Pi's
// agent loop. There is no CLI to exec — `npm i -g` gives you `pi-web-access-mcp`,
// which is an MCP stdio server, not commands. So this uck is a *driver*, in the
// same shape as `f blender` (which drives a headless Blender over TCP): it spawns
// `pi-web-access-mcp`, speaks MCP, renders the result. Nothing here re-implements
// search or extraction; one dependency does all of that, and its behaviour is
// whatever version `web-access/node_modules` holds.
//
// The protocol is `@modelcontextprotocol/sdk`'s Client + StdioClientTransport —
// the same library pi-web-access's own server is built on (it is already in that
// package's dependency tree). Do not hand-roll framing/handshake here: the SDK is
// the thing that knows the spec, and a private client would silently drift from
// every server it talks to.
//
// That choice is deliberate and it has a cost worth stating: every call pays a
// server spawn (~300ms) and the tool result is provider-formatted text, not the
// tidy records an in-process port could hand back. In return the uck stays ~250
// lines instead of vendoring a 1800-line core, and a pi-web-access release is
// picked up by `npm update` rather than by a port.
//
// RESOLVED DEPENDENCY, NOT A SYSTEM BINARY
//
// The server is resolved from THIS uck's own node_modules (see resolveServer()):
// a per-uck dependency, exactly like gh's @octokit/rest and fj's
// @llamaduck/forgejo-ts. It is never looked up on PATH, so `f web-access` cannot
// silently drive a different pi-web-access than the one this uck was tested with.
//
// SECRETS
//
// pi-web-access reads its own provider keys from ~/.pi/agent/web-search.json and
// can reuse Pi's Codex subscription auth. This uck does not read, write, or
// forward that file, and does not consult `f creds`: search providers are
// pi-web-access's business. If you want keys managed by the creds store, that is
// a follow-up (see SKILL.md "Where keys live").
//
// Commands:
//   f web-access search <query...>      search (repeatable --query for several angles)
//   f web-access fetch <url>            readable text for a page/PDF/GitHub repo
//   f web-access check <claim>          cited passages for a claim, for manual review
//   f web-access get <responseId>       read a stored result (SAME call only; see below)
//   f web-access tools                  list the server's tools (+ --json schemas)
//
// Options:
//   --json                 machine output (MCP result envelope) instead of prose
//   --n <k>                result count (search/check)
//   --provider <p>         force a provider (search/check); `all` searches every allowed one
//   --queries <q>          repeatable; several varied angles in one call (search)
//   --urls <u>             repeatable; fetch several URLs at once (fetch)
//   --mode <m>             readable (default) | raw (fetch)
//   --recency <r>          day | week | month | year (search/check)
//   --domain <d>           domain filter, prefix - to exclude (search/check)
//   --proxy <url>          outbound proxy for this call
//   --timeout <sec>        per-call deadline (default 120)
//   --server <path>        explicit pi-web-access-mcp entry (development escape hatch)

import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const USAGE =
  "usage: f web-access <cmd>\n" +
  "  search <query...>       search the web (--queries for several angles)\n" +
  "  fetch <url>             readable text for a page, PDF, or GitHub repo (--urls for many)\n" +
  "  check <claim>           cited passages for a claim (--fetch pulls full pages)\n" +
  "  get <responseId>        read a stored result — SAME invocation only, the result\n" +
  "                            store is per-server-process (--find for passages)\n" +
  "  tools                   list the server's tools (--json for schemas)\n" +
  "  --json                  machine output instead of prose\n" +
  "  --n <k> | --provider <p> | --recency <r> | --domain <d> | --proxy <url>\n" +
  "  --timeout <sec> (default 120) | --server <path> (development)\n" +
  "  e.g. f web-access search \"uck contract\" --n 5\n" +
  "       f web-access fetch https://fcli.dev --mode raw\n" +
  "       f web-access check \"fcli needs Node 22\" --fetch\n";

function err(msg) {
  process.stderr.write("f web-access: " + msg + "\n");
}

function fail(msg, hint) {
  err(msg);
  if (hint) err("  " + hint);
  process.exit(1);
}

/**
 * Resolve the pi-web-access MCP entry point.
 *
 * --server, when given, is the whole answer: it either exists or the uck fails.
 * Falling back to the bundled server there would run a *different* server than
 * the one the caller named, silently — the same class of lie as a PATH lookup.
 *
 * Otherwise the bundled copy is resolved from THIS uck's own node_modules.
 * Deliberately not PATH: a PATH lookup would let an unrelated global install
 * answer `f web-access`, and the per-uck node_modules is the one place this uck's
 * dependency version is actually pinned.
 *
 * The package ships no "exports"/"main", so the path is written out. The bin
 * symlink is listed first because that is what `npm install` creates.
 *
 * Exactly two locations are tried, both inside this uck. A `../node_modules`
 * fallback was removed after it was measured doing harm: installed alongside the
 * uck dir there is no repo-root node_modules, so the only thing it can ever find
 * is an unrelated parent tree's copy (from a temp dir that is /tmp/node_modules,
 * which `npm i` in any /tmp subdir hoists there) — so a uck with no installed
 * dependency silently drove somebody else's pi-web-access instead of reporting
 * that it had none.
 */
function resolveServer(explicit) {
  if (explicit !== undefined) {
    const p = path.resolve(process.cwd(), explicit);
    if (existsSync(p)) return p;
    fail(`--server does not exist: ${p}`);
  }
  const candidates = [
    path.join(here, "node_modules", ".bin", "pi-web-access-mcp"),
    path.join(here, "node_modules", "pi-web-access", "dist", "mcp-cli.js"),
  ];
  for (const p of candidates) if (existsSync(p)) return p;
  fail(
    "pi-web-access is not installed for this uck",
    `npm install --prefix ${path.relative(process.cwd(), here) || "."}\n` +
      `  (needs Node >= 22.19; the server is ${path.join("node_modules", "pi-web-access", "dist", "mcp-cli.js")})`,
  );
}

/**
 * Open one MCP session against the server over stdio, using the official SDK
 * client. The SDK owns framing, the initialize/initialized handshake and
 * timeout/cancel plumbing; this uck only picks the entry point.
 *
 * Returns the connected client plus the transport (whose `stderr` stream carries
 * the server's diagnostics — pi-web-access sends everything but JSON-RPC there).
 */
async function startSession(target, timeoutMs) {
  // Always run a JS entry point through this same node binary. The npm bin
  // symlink has no extension and IS executable; a hand-written or test server is
  // `.mjs`/`.ts` and is NOT — spawning one directly is EACCES. So the rule keys on
  // "is it JavaScript", not on "does it lack an extension".
  const isJs = /\.[cm]?js$/i.test(target);
  const transport = new StdioClientTransport({
    command: isJs ? process.execPath : target,
    args: isJs ? [target] : [],
    env: { ...process.env },
    stderr: "pipe",
  });
  const client = new Client({ name: "f-web-access", version: "1.0.0" });
  const stderr = [];
  transport.stderr?.on("data", (chunk) => {
    stderr.push(String(chunk));
    // Keep it bounded: a chatty server must not grow the parent's heap.
    let total = stderr.reduce((n, s) => n + s.length, 0);
    while (total > 64_000 && stderr.length > 1) total -= stderr.shift().length;
  });
  // A server that dies during startup shows up as an SDK McpError whose message
  // ("MCP error -32000: Connection closed") names none of the real reasons. The
  // child's own stderr does, and it is otherwise lost inside connect(): read it
  // first, then rethrow with it attached so the catch in run() stays one-liner.
  try {
    await withTimeout(client.connect(transport), timeoutMs, "server start");
  } catch (e) {
    const detail = stderrTail(stderr);
    throw new Error(
      `could not start ${path.basename(target)}: ${e instanceof Error ? e.message : e}` +
        (detail ? `\n  ${detail.split("\n").join("\n  ")}` : ""),
    );
  }
  return { client, transport, stderr };
}

function stderrTail(stderr, lines = 4) {
  return stderr
    .join("")
    .split("\n")
    .filter(Boolean)
    .slice(-lines)
    .join("\n")
    .slice(0, 2000);
}

/** Reject after `ms`; the underlying promise is not cancellable, so say so. */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

// ---- arg parsing -----------------------------------------------------------
// Hand-rolled, like the other ucks here: the value is that `--flag <value>` and
// `--flag=<value>` both work and that flag VALUES are never mistaken for
// positionals. `f fj` had that bug (a grep pattern swallowing `--repo o/r`), so
// the repeatable flags below declare their arity explicitly.

const VALUED = new Set([
  "n",
  "provider",
  "queries",
  "urls",
  "mode",
  "recency",
  "domain",
  "proxy",
  "timeout",
  "server",
  "find",
  "find-mode",
  "limit",
  "offset",
]);

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = (eq === -1 ? a.slice(2) : a.slice(2, eq)).replace(/^-+/, "");
      if (VALUED.has(name)) {
        let value;
        if (eq !== -1) value = a.slice(eq + 1);
        else {
          value = argv[i + 1];
          // A missing or flag-looking value is a usage error, not a positional:
          // swallowing the next flag is the exact defect fj fixed.
          if (value === undefined || value.startsWith("--"))
            fail(`--${name} needs a value`, USAGE);
          i++;
        }
        if (name === "queries" || name === "urls" || name === "domain") {
          flags[name] = (flags[name] || []).concat(splitList(value));
        } else flags[name] = value;
      } else {
        flags[name] = true;
      }
      continue;
    }
    rest.push(a);
  }
  return { flags, rest };
}

function splitList(value) {
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---- rendering -------------------------------------------------------------

/**
 * MCP results are a content array. pi-web-access returns one text block holding
 * provider-formatted markdown, so prose mode prints it verbatim: re-flowing it
 * would be a second parser for a format this uck does not own, and it would
 * drift on their next release.
 */
function contentText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const parts = blocks.filter((b) => b?.type === "text").map((b) => b.text ?? "");
  const nonText = blocks.filter((b) => b?.type && b.type !== "text");
  return { text: parts.join("\n").trimEnd(), nonText };
}

function printResult(result, wantJson) {  if (result?.isError) {
    const { text } = contentText(result);
    // Provider failures arrive as isError, not as a protocol error, so this is
    // the only place they can be turned into a non-zero exit.
    fail(text || "tool reported an error", "run `f web-access tools` to see what the server offers");
  }
  if (wantJson) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
  const { text, nonText } = contentText(result);
  if (text) process.stdout.write(text + "\n");
  for (const b of nonText) {
    if (b.type === "image") err(`[image content: ${b.mimeType || "unknown"}]`);
    else err(`[${b.type} content not rendered; use --json]`);
  }
  if (!text && !nonText.length) err("empty result");
}

/**
 * Warn about a responseId the caller cannot use in a later command.
 *
 * pi-web-access stores search results in the server process's memory (the Pi
 * extension persists them into the session journal via `pi.appendEntry`; the
 * standalone MCP server has no session, so nothing survives the process — measured:
 * same process retrieves fine, a new process answers "No stored results"). The
 * server's own text still tells the caller to use `get_search_content`, so leave
 * that misleading advice standing and say what is actually true.
 */
function warnUnusableResponseId(result) {
  const id = responseIdOf(result);
  if (!id) return;
  err(
    `note: responseId ${id} is only valid inside THIS call — each f web-access run\n` +
      `      starts a fresh server and the result store is in-memory. To keep going,\n` +
      `      use --json and read the full content from it, or re-run with --n higher.`,
  );
}

/**
 * Pull the responseId out of a tool result.
 *
 * Two shapes are accepted because the server is the only authority and it has
 * changed once already: a structured `responseId` (checked first) or the id in
 * the prose (`stored as responseId "<id>"`), which is what pi-web-access 0.48
 * actually emits.
 */
function responseIdOf(result) {
  const structured = result?.structuredContent?.responseId;
  if (typeof structured === "string" && structured) return structured;
  const { text } = contentText(result);
  const m = text.match(/responseId\s+["“']?([A-Za-z0-9_-]{4,})/);
  return m ? m[1] : null;
}

function positiveInt(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) fail(`${label} must be a positive integer`);
  return n;
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value))
    fail(`${label} must be one of: ${allowed.join(", ")} (got ${JSON.stringify(value)})`);
  return value;
}

/** Common search/check options, mapped onto the MCP schema. */
function searchOpts(flags, extra) {
  const args = { ...extra };
  if (flags.n !== undefined) args.numResults = positiveInt(flags.n, "--n");
  if (flags.provider !== undefined) args.provider = flags.provider;
  if (flags.recency !== undefined)
    args.recencyFilter = oneOf(flags.recency, ["day", "week", "month", "year"], "--recency");
  if (flags.domain) {
    const domains = flags.domain.flat();
    if (domains.length) args.domainFilter = domains;
  }
  if (flags.proxy !== undefined) args.proxy = flags.proxy;
  return args;
}

export function register() {
  return {
    name: "web-access",
    desc: "web search, page/PDF/GitHub fetch, claim check via pi-web-access (MCP)",
    usage: USAGE,
    async run(argv, args, _ctx) {
      // f calls run(rest, uck.argv?.(rest) ?? { _: rest }, ctx) where argv was
      // already destructured as `const [name, ...rest]` (cli.ts:110) — so argv[0]
      // here is the first ARGUMENT, not the uck name. Proven against core's
      // source, because slicing on a wrong belief silently eats the query: the
      // first version of this line did exactly that and every search came back
      // with an empty query.
      const all = Array.isArray(argv) && argv.length ? argv : (args?._ ?? []);
      const { flags, rest } = parseArgs(all);
      const pos = [...rest];
      const cmd = pos.shift();

      if (!cmd || cmd === "help" || cmd === "--help" || flags.help) {
        process.stdout.write(USAGE);
        return;
      }

      const timeoutSec = flags.timeout === undefined ? 120 : Number(flags.timeout);
      if (!Number.isFinite(timeoutSec) || timeoutSec < 1)
        fail("--timeout must be a number of seconds >= 1");
      const timeoutMs = Math.round(timeoutSec * 1000);

      // Build the call arguments BEFORE spawning: a usage error should not pay a
      // server spawn, and must not leave a child running behind it.
      let tool;
      let callArgs;
      if (cmd === "search") {
        // A query is ONE thing: `f web-access search uck contract` means the query
        // "uck contract", not two parallel searches for "uck" and "contract".
        // Positionals join into one query; only repeated --queries runs angles
        // concurrently (that is the plural form's documented meaning).
        const positionalQuery = pos.join(" ").trim();
        const extra = flags.queries || [];
        const all = positionalQuery ? [positionalQuery, ...extra] : extra;
        if (!all.length) fail("search needs a query", USAGE);
        tool = "web_search";
        callArgs = searchOpts(flags, all.length > 1 ? { queries: all } : { query: all[0] });
        if (flags.content) callArgs.includeContent = true;
      } else if (cmd === "fetch") {
        // A URL with spaces is not two URLs: join positionals, split only the
        // repeatable/comma-separated flag.
        const url = pos.join(" ").trim();
        const urls = url ? [url, ...(flags.urls || [])] : (flags.urls || []);
        if (!urls.length) fail("fetch needs a URL", USAGE);
        tool = "fetch_content";
        callArgs = urls.length > 1 ? { urls } : { url: urls[0] };
        if (flags.mode !== undefined)
          callArgs.mode = oneOf(flags.mode, ["readable", "raw", "answer"], "--mode");
        if (flags.proxy !== undefined) callArgs.proxy = flags.proxy;
        if (flags.clone) callArgs.forceClone = true;
      } else if (cmd === "check") {
        const claim = pos.join(" ").trim();
        if (!claim) fail("check needs a claim", USAGE);
        tool = "source_check";
        callArgs = searchOpts(flags, { claim });
        if (flags.fetch) callArgs.fetchContent = true;
      } else if (cmd === "get") {
        const id = pos.shift();
        if (!id) fail("get needs a responseId (from --json output of THIS call)", USAGE);
        // Reachable only inside one call (see warnUnusableResponseId): say so up
        // front instead of letting the server answer "No stored results" and have
        // the caller assume a bug or a typo.
        err(
          "note: get can only resolve a responseId from the SAME invocation —\n`      each f web-access run starts a fresh server with an empty in-memory store.",
        );
        tool = "get_search_content";
        callArgs = { responseId: id };
        if (flags.find) callArgs.findText = flags.find;
        if (flags["find-mode"])
          callArgs.findMode = oneOf(
            flags["find-mode"],
            ["exact", "case-insensitive", "fuzzy"],
            "--find-mode",
          );
        if (flags.limit !== undefined) callArgs.limit = positiveInt(flags.limit, "--limit");
        if (flags.offset !== undefined) callArgs.offset = positiveInt(flags.offset, "--offset");
        if (pos.length) callArgs.query = pos.join(" ");
      } else if (cmd === "tools") {
        tool = null; // answered from tools/list
      } else {
        err(`unknown command '${cmd}'`);
        process.stdout.write(USAGE);
        process.exit(1);
      }
      // Everything above this line is argument validation: fail() exits(1) on its
      // own, so nothing reaching here is a usage error and no bad argv pays a
      // server spawn.

      const { client, transport, stderr } = await startSession(
        resolveServer(flags.server),
        timeoutMs,
      );
      let exit = 0;
      try {
        const listed = await withTimeout(client.listTools(), timeoutMs, "tools/list");
        const tools = listed.tools ?? [];
        const names = tools.map((t) => t.name);

        if (tool === null) {
          if (flags.json) {
            process.stdout.write(JSON.stringify(tools, null, 2) + "\n");
          } else {
            for (const t of tools)
              process.stdout.write(`${t.name}\t${(t.description || "").split(".")[0]}\n`);
            process.stdout.write(`\n${names.length} tool(s) from pi-web-access`);
            const ver = client.getServerVersion?.()?.version;
            if (ver) process.stdout.write(` ${ver}`);
            process.stdout.write("\n");
          }
          return;
        }

        // Fail loud and early if the pinned dependency renamed a tool: a stale
        // uck should say so, not surface an opaque MCP "unknown tool".
        if (!names.includes(tool))
          fail(
            `server does not provide '${tool}' (has: ${names.join(", ") || "none"})`,
            "pi-web-access changed its tool names — check the pinned version",
          );

        const result = await withTimeout(
          client.callTool({ name: tool, arguments: callArgs }),
          timeoutMs,
          `${tool} call`,
        );
        if (result?.isError) {
          printResult(result, flags.json); // exits(1)
          return;
        }
        printResult(result, flags.json);
        // A responseId is NOT retrievable from a later invocation, so do not offer
        // `get` as a follow-up (measured: same-process get_search_content succeeds,
        // a new process answers "No stored results"). Results live in that server
        // process's memory; only the fetch cache is on disk. Surfacing the id with
        // a `f web-access get <id>` hint would advertise a command that cannot work.
        if (!flags.json) warnUnusableResponseId(result);
      } catch (e) {
        err(e instanceof Error ? e.message : String(e));
        const detail = stderrTail(stderr);
        if (detail) err(detail.split("\n").map((l) => "  | " + l).join("\n"));
        exit = 1;
      } finally {
        // close() closes the transport, which ends the child's stdin — its
        // documented exit path. Bounded so a stuck child cannot hang the CLI.
        try {
          await withTimeout(client.close(), 5_000, "server close");
        } catch {
          transport.close?.().catch?.(() => {});
        }
      }
      if (exit) process.exit(exit);
    },
  };
}

export default { register };