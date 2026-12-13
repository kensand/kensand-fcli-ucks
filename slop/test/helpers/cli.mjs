#!/usr/bin/env node
// CLI wrapper so a test can drive `f slop` through the same register().run()
// entry point `f` itself calls, in a CHILD PROCESS.
//
// Why not in-process: this uck ends every scan with process.exit(). Called from
// a node:test body, the only way to survive that is to throw, and throwing past
// a test's own frame leaves the runner waiting on a completion that already
// happened — measured as a test file that sits at 0 CPU in do_epoll_wait until
// something external kills it. A child process is how the real `f` calls this
// anyway, so the seam costs nothing and the exit code is the real one.
import { register } from "../../index.js";

register({}).run(process.argv.slice(2));
