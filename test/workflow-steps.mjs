// Read the step list out of a GitHub Actions workflow, without a YAML dependency.
//
// WHY NOT js-yaml. This bucket has no root package.json and no node_modules of its own
// (deps are per-uck and gitignored), so a test that needed a parser could not run in the
// one place it matters: a clean clone, or the CI job before it installs anything. A test
// you cannot run is a test you do not have.
//
// WHY THE ASSERTION NEEDS A PARSER AT ALL. The first version asserted on workflow TEXT and
// matched "continue-on-error" inside the comment explaining why the job must not use
// continue-on-error, so it failed on a workflow that was correct. Reading prose cannot
// tell a prohibition from a setting.
//
// THE ONE RULE THAT MATTERS: inside a block scalar ("run: |"), every line indented deeper
// than the key is VERBATIM CONTENT — not YAML, not a comment, not a blank to be skipped.
// Three earlier versions failed here in three different ways: pattern-matching shell that
// contains "- name:" lines, dropping blank lines, and dropping lines that merely LOOK like
// YAML comments (this repo's register() contract step has real `# ...` lines inside its
// script, and that one step swallowed four of the six steps).
//
// THE SECOND RULE THAT MATTERS, and the one that took six attempts to find: a block
// scalar's content column is the KEY'S INDENT PLUS TWO, not the key's indent — YAML calls
// that "+2" the indentation indicator. With `        run: |` at column 8 the body is written
// at column 10, which is conventional, how essentially every workflow is formatted, and not
// "deeper than the key" by any test written by eye. Using column 8 as the boundary made every
// body line look like the block had ended, so the reader returned six correct step NAMES with
// silently empty `run:` values. An assertion over step names and continue-on-error presence
// passed on that build; only comparing the body text against a real parser exposed it, which is
// why that comparison lives in workflow-steps.test.mjs.
//
// So block.col = col(key) + 2. Content is any line indented >= block.col, plus blank lines.
// The block ends at the first non-blank line indented < block.col.
//
// Cross-checked against PyYAML in workflow-steps.test.mjs, which is the only way this
// function can be trusted: it is compared step-by-step against a real parser over the
// repo's own workflow and both indent styles GitHub Actions allows.
export function workflowSteps(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const steps = [];
  let stepsIndent = null; // column of the "steps:" key
  let itemIndent = null; // column of the "-" opening a step
  let current = null;
  let block = null; // { key, col } while collecting a block scalar

  const col = (line) => line.length - line.trimStart().length;
  const blank = (line) => line.trim() === "";

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    // ---- block scalar: collect first, decide nothing else ----
    if (block) {
      if (blank(raw) || col(raw) >= block.col) {
        current[block.key] += (current[block.key] ? "\n" : "") + (blank(raw) ? "" : raw.slice(block.col));
        continue;
      }
      current[block.key] = current[block.key].replace(/\n+$/, "");
      block = null;
    }

    if (blank(raw) || /^\s*#/.test(raw)) continue;
    const indent = col(raw);

    if (stepsIndent === null) {
      const m = /^(\s*)steps:\s*$/.exec(raw);
      if (m) {
        stepsIndent = m[1].length;
        itemIndent = null;
        current = null;
      }
      continue;
    }

    // Only a line strictly LEFT of "steps:" ends the block. In 2-space sequence style the
    // sequence dashes sit at the SAME column as the "steps:" key, so "<=" discarded the
    // block immediately and the reader returned zero steps for a perfectly valid workflow.
    // This is the third distinct indentation bug this file has had, which is the argument for
    // cross-checking against PyYAML instead of against my idea of what YAML looks like.
    if (indent < stepsIndent) {
      stepsIndent = null;
      itemIndent = null;
      current = null;
      const m = /^(\s*)steps:\s*$/.exec(raw);
      if (m) stepsIndent = m[1].length;
      continue;
    }

    const item = /^\s*-\s+([A-Za-z0-9_-]+):(.*)$/ .exec(raw);
    const pair = item || /^\s+([A-Za-z0-9_-]+):(.*)$/.exec(raw);
    if (!pair) continue;

    if (item) {
      current = {};
      steps.push(current);
      itemIndent = indent;
    }
    if (!current) continue;
    // a step's keys align with the text after its dash; anything else is not a step key
    if (!item && itemIndent !== null && indent !== itemIndent + 2) continue;

    const [, key, rest] = pair;
    const value = rest.trim();
    if (value === "" || /[|>][-+]?$/.test(value)) {
      current[key] = "";
      // The +2 is YAML's indentation indicator, not a guess about formatting:
      // with `        run: |` at column 8 the body is written at column 10.
      block = { key, col: indent + 2 };
      continue;
    }
    current[key] = value.replace(/^["']|["']$/g, "");
  }
  if (block && current) current[block.key] = current[block.key].replace(/\n+$/, "");
  return steps.filter((s) => Object.keys(s).length);
}
