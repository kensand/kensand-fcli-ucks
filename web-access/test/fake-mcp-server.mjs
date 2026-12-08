#!/usr/bin/env node
// A FAKE pi-web-access MCP server, for offline tests of the `f web-access` uck.
//
// Speaks just enough MCP over stdio to exercise the real client path: the
// initialize/initialized handshake, tools/list, and tools/call. Written to the
// SDK's behaviour as measured in 1.32.1 (it requires the initialized
// notification before it will serve tools/call), so the uck cannot pass by
// talking to a server the SDK would reject.
//
// Behaviour is steered by env so a test can pin a shipped symptom exactly:
//   FAKE_TOOL_ERROR=1        answer tools/call with isError + text (provider failure)
//   FAKE_RENAME=1            drop web_search from tools/list (renamed/removed tool)
//   FAKE_BAD_ARGS=1          echo the received arguments back as JSON on stderr
//   FAKE_HANG_MS=<n>         never answer tools/call (timeout path)
//   FAKE_SPAWN_FAIL=1        exit non-zero immediately (server cannot start)
//   FAKE_STDERR_ECHO=1       repeat the tool name on stderr (diagnostics plumbing)

const TOOLS = [
  {
    name: "web_search",
    description: "Search the web. Full results are stored for retrieval.",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
  {
    name: "fetch_content",
    description: "Fetch web pages, PDFs, and GitHub repos.",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
  },
  {
    name: "get_search_content",
    description: "Page through stored content by responseId.",
    inputSchema: { type: "object", properties: { responseId: { type: "string" } } },
  },
  {
    name: "source_check",
    description: "Gather cited passages for a claim.",
    inputSchema: { type: "object", properties: { claim: { type: "string" } } },
  },
];

const tools = process.env.FAKE_RENAME
  ? TOOLS.filter((t) => t.name !== "web_search")
  : TOOLS;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

if (process.env.FAKE_SPAWN_FAIL) {
  process.stderr.write("fake: cannot bind\n");
  process.exit(3);
}

let initialized = false;

process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));
process.once("SIGTERM", () => process.exit(0));

function handle(msg) {
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "pi-web-access", version: "0.48.0-fake" },
      },
    });
    return;
  }
  if (msg.method === "notifications/initialized") {
    initialized = true;
    return;
  }
  if (msg.method === "tools/list") {
    if (!initialized) {
      // The SDK's own rule; asserted so a test cannot pass against a server the
      // real SDK would refuse.
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "not initialized" } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
    return;
  }
  if (msg.method === "tools/call") {
    if (!initialized) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "not initialized" } });
      return;
    }
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    // The arguments echo goes on STDOUT as extra text blocks, not on stderr:
    // the uck deliberately shows server stderr only when a call fails, so a
    // stderr echo would be invisible to a green run. These tools already return
    // one text block, so appending another stays inside the real content shape.
    const echo = process.env.FAKE_BAD_ARGS
      ? { type: "text", text: "ARGS " + JSON.stringify(args) }
      : null;
    if (process.env.FAKE_STDERR_ECHO) process.stderr.write(`fake: serving ${name}\n`);

    if (Number(process.env.FAKE_HANG_MS || 0) > 0) return; // never answer

    if (process.env.FAKE_TOOL_ERROR) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "all search providers are unavailable" }],
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [
          {
            type: "text",
            text: `**Provider:** fake\n\nresult for ${JSON.stringify(
              args.query ?? args.url ?? args.claim ?? args.responseId ?? "",
            )}`,
          },
          ...(echo ? [echo] : []),
        ],
        structuredContent: { responseId: "resp-fake-1" },
      },
    });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
}
