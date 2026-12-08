// One place that decides what environment a TEST CHILD of this repo runs in.
//
// WHY THIS EXISTS. `node --test` runs every file in its own child and tells that
// child so with NODE_TEST_CONTEXT / NODE_TEST_WORKER_ID. Those variables are
// inherited by anything the child spawns, and node's runner honours them from
// more than one level down — so a nested `node --test` does not write its TAP
// stream to stdout, it writes to the parent's reporting socket.
//
// That is fatal for this bucket's runners, which decide health by READING the
// suite's own report. Measured, from inside `node --test test/`, with fj's
// dependencies fully installed:
//
//   SUITE REPORTED NO "# tests" COUNT: joblogs-e2e.test.mjs
//   SUITE REPORTED NO "# tests" COUNT: joblogs-flag-values.test.mjs
//   2 of 2 suites FAILED
//
// Both suites had in fact passed. fj/test/run-all.mjs is right to fail on a
// missing count — that guard exists because a swallowed test file once reported
// 1 test of 3 and looked green. The environment was lying to it. Same command,
// same tree, same deps, only the harness variables removed: exit 0. That was
// confirmed as a pair, not inferred.
//
// Stripping them is correct rather than a workaround because a child suite here
// is its own root test process: it must report to stdout and own its exit code.
// This is the opposite of a nested runner quietly registering zero tests, which
// is the failure this repo has already been burned by — so the strip is asserted
// from both sides in test-suite.test.mjs, and if node's runner stops needing it,
// those assertions go red instead of the fix rotting silently.
const HARNESS_VARS = ["NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID"];

/** Copy of `env` (default: this process's) with the nested-runner variables removed. */
export function childTestEnv(env = process.env) {
  const out = { ...env };
  for (const k of HARNESS_VARS) delete out[k];
  return out;
}
