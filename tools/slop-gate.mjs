#!/usr/bin/env node
// Pass-through to the built-in `f slop --diff` gate (added lines only) in the
// slop uck; CI has node, not f, so it runs the uck driver from --uck <checkout>.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const USAGE =
  "usage: node tools/slop-gate.mjs --uck <kensand-fcli-ucks checkout> [--code]\n" +
  "         [--base <ref>] [--fail-at 0.7] [--warn-at 0.3] [--json]\n";
const fail = (msg) => { process.stderr.write("slop-gate: " + msg + "\n"); process.exit(2); };

const argv = process.argv.slice(2);
let uck = null;
const pass = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--uck") { uck = argv[++i]; continue; }
  if (a === "-h" || a === "--help") { process.stdout.write(USAGE); process.exit(0); }
  pass.push(a);
}
if (uck === null) fail(`--uck <kensand-fcli-ucks checkout> is required\n${USAGE}`);

// The built-in gate: the uck's own driver, `--diff` is the added-lines mode.
const driver = path.resolve(uck, "slop", "test", "helpers", "cli.mjs");
if (!existsSync(driver)) fail(`no slop uck at ${driver}: pass --uck pointing at a kensand-fcli-ucks checkout`);
const r = spawnSync(process.execPath, [driver, "--diff", ...pass], { stdio: "inherit" });
if (r.error) fail(String(r.error.message));
process.exit(r.status ?? 2);
