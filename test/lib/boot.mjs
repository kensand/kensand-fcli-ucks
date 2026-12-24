// Boot a uck and check the shape `f` requires of it — register(ctx) -> {name, desc, run}.
//
// Why this is in test/lib and not copy-pasted per uck: the eight suites that first used
// it each needed the same four lines, and the interesting part is not the assertions, it
// is the two ways the naive version asserts nothing.
//
//   1. A missing `main` in package.json is not a failure — it is the DEFAULT ENTRY
//      falling back to index.js. Asserting `pkg.main === "index.js"` would call blender,
//      kitchenowl and pi-models broken while `f` loads them fine. So this takes an
//      optional expected entry and defaults to "whatever resolves"; the uck that HAS a
//      `main` is covered by the entry-exports guard in test/package-entry-exports, which
//      fails when a declared `main` names a file that does not exist or exports no
//      register.
//
//   2. `desc` and `skills` are what `f help <uck>` prints, and doctor's own uck audit
//      reports `skills: Array.isArray(r?.skills) ? r.skills.length : 0` — a non-array
//      skills list reads as "zero skills" rather than "wrong type". Both are typed here
//      so a uck cannot lose its help text quietly.
//
// Dev-only: no uck imports this at run time, same boundary test/lib/missing-deps.mjs keeps.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * @param {string} root   absolute path to the uck directory
 * @param {object} [cfg]
 * @param {string} [cfg.name]   expected register().name (the directory name, normally)
 * @param {string} [cfg.entry]  expected package.json "main", when the uck declares one
 */
export async function bootUck(root, cfg = {}) {
  const pkgPath = path.join(root, "package.json");
  assert.ok(fs.existsSync(pkgPath), `${root}: no package.json — f's loader requires one`);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  assert.ok(
    cfg.entry === undefined || pkg.main === cfg.entry,
    `${root}: package.json main is ${JSON.stringify(pkg.main)}, expected ${JSON.stringify(cfg.entry)}`,
  );

  const entry = path.join(root, pkg.main ?? "index.js");
  assert.ok(
    fs.existsSync(entry),
    `${root}: entry ${path.relative(root, entry)} does not exist — register() is unimportable`,
  );

  const mod = await import(pathToFileURL(entry).href);
  assert.equal(typeof mod.register, "function", `${root}: no exported register() function`);

  const r = mod.register({});
  const name = cfg.name ?? path.basename(root);
  assert.equal(r.name, name, `${root}: register().name must be ${JSON.stringify(name)} — f routes by it`);
  assert.equal(typeof r.desc, "string", `${root}: register().desc must be a string (f help prints it)`);
  assert.ok(r.desc.length > 0, `${root}: register().desc is empty — \`f help ${name}\` would print nothing`);
  assert.equal(typeof r.run, "function", `${root}: register().run must be a function`);
  assert.ok(Array.isArray(r.skills), `${root}: register().skills must be an array (a non-array reads as zero skills)`);
  for (const s of r.skills) {
    assert.equal(typeof s.name, "string", `${root}: a skill needs a name`);
    assert.ok(
      fs.existsSync(s.path),
      `${root}: skill ${s.name} points at ${s.path}, which does not exist`,
    );
  }
  return { pkg, module: mod, uck: r, entry };
}
