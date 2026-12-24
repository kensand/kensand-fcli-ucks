// The child every row in ../offline-safety.test.mjs spawns.
//
// It installs a fake creds API and then calls the uck's run() exactly the way core
// does: `u.run([], { _: argv }, { registry: { creds: { credsApi } } })`. Keeping this in
// a file rather than a `node -e` string means the fake API is one readable object, and
// the child's own exit code is the uck's.
//
// The password comes from F_MAIL_TEST_PW, which the parent sets in the child's env. It
// is never written to disk, so the leak rows can assert absence from stdout and stderr
// and mean it.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const [, , store, ...argv] = process.argv;
const pw = process.env.F_MAIL_TEST_PW || "test-password";
const user = "maw@kensand.net";

const { register } = await import(pathToFileURL(path.join(here, "..", "..", "index.js")).href);

function fakeCredApi(kind) {
  if (kind === "noapi") return null;
  return {
    async resolveCred({ names }) {
      for (const n of names) {
        if (kind === "locked") return { token: null, reason: "locked", host: n };
        if (kind === "provider") return { token: null, reason: "provider", host: n, detail: "vault session expired" };
        if (kind === "empty") continue;
        if (kind === "field" && n === "smtp-password::username") return { token: user, src: "smtp-password::username via vaultwarden" };
        if (kind === "field" && n === "smtp-password::password") return { token: pw, src: "smtp-password::password via vaultwarden" };
        if (kind === "combined" && n === "smtp-password") return { token: `${user}|${pw}`, src: "smtp-password via local" };
      }
      return { token: null, reason: "unset", host: names[0] };
    },
  };
}

const u = register({ registry: {}, self: "mail", ucks: {} });
await u.run([], { _: argv }, { registry: { creds: { credsApi: fakeCredApi(store) } } });
