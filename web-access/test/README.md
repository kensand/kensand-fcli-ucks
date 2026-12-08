// RED-then-GREEN tests for the `f web-access` uck.
//
// Run: node web-access/test/run-all.mjs
//
// Two layers, and the split is the point:
//
//   fake.test.mjs  — drives register().run() (what `f` actually calls) in-process
//                    against a FAKE MCP server on stdio. Offline, no creds, no
//                    network, no dependency install. This is where protocol bugs,
//                    argv bugs and exit codes are pinned.
//   live.test.mjs  — drives the real pi-web-access server. Skips cleanly when the
//                    dependency is not installed, so the offline suite stays green
//                    in a fresh clone (measured: a fresh clone has no
//                    web-access/node_modules, and failing for that reason would
//                    make the whole suite look broken rather than unconfigured).
//
// A test that cannot fail the bug it names is worse than no test: each file
// states the shipped symptom it guards, and was run RED before the fix existed.
