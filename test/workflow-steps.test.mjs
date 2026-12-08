// The step reader is only trustworthy if it agrees with a real YAML parser, so it is
// cross-checked against one rather than asserted against my reading of YAML. Six versions
// of the reader were written before one matched; the last bug (a block scalar's content
// column is the key's indent PLUS TWO) produced six correct step names with silently empty
// `run:` bodies, which every name-only assertion would have blessed.
//
// The oracle is python3 + PyYAML, because python3 is present wherever this runs and needs
// no install into a bucket that has no node_modules of its own. If it is genuinely absent
// the test SKIPS with the reason, per the dependency contract in test/README.md — it never
// fails for "not installed", and it never passes by doing nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { workflowSteps } from "./workflow-steps.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

// Probe once. A missing interpreter or module is a dependency that is absent, not a failure.
const probe = spawnSync(
  "python3",
  ["-c", "import yaml,sys;print('ok')"],
  { encoding: "utf8", timeout: 30000 },
);
const HAVE_YAML = probe.status === 0;
const SKIP_WHY = HAVE_YAML
  ? false
  : `python3/PyYAML unavailable, so the step reader cannot be cross-checked against a real parser (${
      probe.error ? probe.error.code || probe.error.message : (probe.stderr || probe.stdout || "").trim()
    }). Install python3-yaml, or accept that this reader is then unverified.`;

/** Real step list from a real parser. */
function realSteps(file) {
  const script =
    "import json,sys,yaml;" +
    "d=yaml.safe_load(open(sys.argv[1]).read());" +
    "print(json.dumps([s for j in (d.get('jobs') or {}).values() for s in (j.get('steps') or [])]))";
  const r = spawnSync("python3", ["-c", script, file], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, `PyYAML could not parse ${file}: ${r.stderr?.slice(0, 400)}`);
  return JSON.parse(r.stdout);
}

function compare(label, text) {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wfcmp-")), "check.yml");
  try {
    fs.writeFileSync(tmp, text);
    const real = realSteps(tmp);
    const mine = workflowSteps(text);
    assert.equal(mine.length, real.length, `${label}: step count — PyYAML ${real.length}, ours ${mine.length}`);
    for (let i = 0; i < real.length; i++) {
      const r = real[i];
      const m = mine[i];
      const norm = (v) => (v === undefined ? undefined : String(v).replace(/\s+$/, ""));
      assert.equal(m.name ?? "(none)", r.name ?? "(none)", `${label}: step ${i} name`);
      assert.equal(m.uses ?? "(none)", r.uses ?? "(none)", `${label}: step ${i} uses`);
      // The body is the point. Names alone were green on a build that lost every body.
      assert.equal(norm(m.run), norm(r.run), `${label}: step ${i} ("${r.name}") run body`);
      const flag = (o) => Object.keys(o).some((k) => /continue-on-error/i.test(k));
      assert.equal(flag(m), flag(r), `${label}: step ${i} continue-on-error detection`);
    }
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

test("the reader matches PyYAML on this repo's real workflow", { skip: SKIP_WHY }, () => {
  compare(
    "check.yml",
    fs.readFileSync(path.join(here, "..", ".github", "workflows", "check.yml"), "utf8"),
  );
});

// Both sequence indent styles GitHub Actions permits. The first version of the reader
// hard-coded one and returned zero steps for the other, silently.
const FOUR = `name: x
on: push
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: alpha
        run: |
          set -euo pipefail

          # a comment inside a script is content, not YAML
          echo one
          echo "case it"
      - name: beta
        uses: actions/checkout@v5
        with:
          node-version: '22'
`;
// Written out at 2-space sequence indent rather than derived from FOUR with string
// surgery: the first version produced it by .replace() and shifted two lines onto the wrong
// column, so the test failed on invalid YAML and blamed the reader. A fixture that has to be
// proved valid by a parser needs to be as legible as the thing it models.
const TWO = `name: x
on: push
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
    - name: alpha
      run: |
        set -euo pipefail

        # content, not YAML
        echo one
    - name: beta
      uses: actions/checkout@v5
      with:
        node-version: '22'
`;

for (const [label, text] of [
  ["4-space sequence style", FOUR],
  ["2-space sequence style", TWO],
  [
    "a step that really does carry continue-on-error",
    `jobs:\n  check:\n    steps:\n      - name: tolerant\n        continue-on-error: true\n        run: node thing\n`,
  ],
]) {
  test(`the reader matches PyYAML for ${label}`, { skip: SKIP_WHY }, () => compare(label, text));
}

test("the reader sees this bucket's root suite step (no parser needed)", () => {
  const steps = workflowSteps(
    fs.readFileSync(path.join(here, "..", ".github", "workflows", "check.yml"), "utf8"),
  );
  assert.ok(steps.length >= 4, `expected several steps, got ${steps.length}`);
  const root = steps.find((s) => /root test suite/.test(s.name || ""));
  assert.ok(root, "the workflow must contain a 'root test suite' step");
  assert.match(root.run, /node test\/run-all\.mjs --runnable/, `got: ${root.run}`);
});
