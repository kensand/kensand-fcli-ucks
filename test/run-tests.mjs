// Entry point for the REPO-ROOT guards (test/*.test.mjs).
//
// This exists so the root suite has a row in the root summary. The first draft of
// test/missing-dep-contract.test.mjs asserted "every uck must appear as a row" and
// passed — while the file asserting it, and the guards inside it, appeared nowhere.
// discoverUcks() correctly excludes test/ (there is no test/index.js, it is not a
// uck); testableDirs() adds it back for exactly this purpose.
//
// These guards are the ones that would otherwise be weakest: they are the only
// proof that the missing-dependency contract holds ACROSS ucks, that the root
// summary cannot go hollow, and that no suite swallows an import failure into a
// false green. Making them a silent omission is the failure mode this whole change
// is aimed at, so they are run and counted like any other suite.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "./lib/run-suite.mjs";

const thisDir = path.dirname(fileURLToPath(import.meta.url));

main({
  uck: "test",
  here: thisDir,
  // The root suite's "uck" is the repo root, not this directory's parent, and its
  // repo root is this directory — see the comment on uckDir in lib/run-suite.mjs.
  uckDir: path.join(thisDir, ".."),
  repoRoot: thisDir,
  // The root guards import nothing beyond node: and ./lib, so there is no install
  // gap possible here and no suite that may skip.
  deps: [],
});
