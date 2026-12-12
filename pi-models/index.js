import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";

const CRED = "pi-models";
const target = () => path.join(homedir(), ".pi", "agent", "models.json");

export function register(_ctx) {
  return {
    name: "pi-models",
    desc: "save/restore ~/.pi/agent/models.json in the f creds store (cred: pi-models)",
    run: (_argv, args) => {
      const cmd = args._?.[0];
      if (cmd === "save" || cmd === "restore" || cmd === "status") {
        if (cmd === "save") {
          const p = target();
          if (!existsSync(p)) {
            console.error(`pi-models: ${p} not found — nothing to save`);
            process.exit(1);
          }
          const raw = readFileSync(p, "utf8");
          try {
            JSON.parse(raw);
          } catch {
            console.error(`pi-models: ${p} is not valid JSON — refusing to save`);
            process.exit(1);
          }
          execSync(`f creds set ${CRED} $(cat '${p}')`, { stdio: "inherit" });
          console.log(`pi-models: saved to creds:${CRED}`);
          return;
        }
        if (cmd === "restore") {
          let raw;
          try {
            raw = execSync(`f creds get ${CRED} --secrets`, { encoding: "utf8" });
          } catch (e) {
            console.error("pi-models: no creds:pi-models — run 'f pi-models save' on a machine that has it (needs creds unlocked)");
            process.exit(1);
          }
          try {
            JSON.parse(raw);
          } catch {
            console.error("pi-models: creds:pi-models is not valid JSON — refusing to write");
            process.exit(1);
          }
          const p = target();
          mkdirSync(path.dirname(p), { recursive: true });
          if (existsSync(p)) {
            const bak = `${p}.bak`;
            writeFileSync(bak, readFileSync(p, "utf8"));
            console.log(`pi-models: existing file backed up to ${bak}`);
          }
          writeFileSync(p, raw);
          console.log(`pi-models: restored to ${p}`);
          return;
        }
        // status
        const local = existsSync(target());
        // `f creds has`, not `f creds get`: this only wants to know whether the cred is
        // there. A `get` asks for bytes and then throws them away, and its exit code
        // changed meaning once (redaction went 0 -> 5 upstream) for reasons that have
        // nothing to do with whether the cred exists.
        let cred = false;
        // EXISTENCE, asked of `has` -- never of a bare `f creds get`. A bare `get` is a
        // VALUE command, and using its exit code as an existence test silently couples
        // this status line to redaction policy: while a redacted read exited 0 this line
        // read "set" by accident, and once redaction exits non-zero (fclidev/fcli-ucks
        // PR #19 makes it exit 5, and it already exits 1/3/4 for missing/locked/degraded)
        // the same line reads "missing" for a credential that is present and healthy.
        // `has` answers the question actually being asked: 0 exists, 1 absent, and it
        // prints only name + source, so it cannot leak a value into this line either.
        try {
          execSync(`f creds has ${CRED}`, { stdio: "ignore" });
          cred = true;
        } catch {}
        console.log(`creds:${CRED} ${cred ? "set" : "missing"}; local ${local ? "present" : "absent"}`);
        return;
      }
      console.error("usage: f pi-models <save|restore|status>");
      process.exit(2);
    },
    skills: [{ name: "f-pi-models", path: path.join(path.dirname(new URL(import.meta.url).pathname), "SKILL.md") }],
  };
}
export default { register };
