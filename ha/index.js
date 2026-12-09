// f ha — Home Assistant REST API: states, services, scenes, automations,
// history, weather, calendars, raw passthrough.
//
// Zero deps (node builtins + fetch, Node >= 20).
//
// Config: TWO creds (both optional per-instance; name them after the instance
// host, e.g. `ha.kensand.net`):
//   ha-host   the base url, e.g. `https://ha.kensand.net` (scheme optional)
//   ha-token  the long-lived access token
// A single cred `ha` holding `url|token` is also accepted as a combined form.
// Precedence: --url/--token flags and HA_URL/HA_TOKEN env win over creds.
// ha.baseUrl in f.config.json (project walked up, then global) is the
// last-resort base. Auth: `Authorization: Bearer <token>`.
//
// Commands:
//   f ha ls [query]            list entities, optionally filtered (substring
//                              match on entity_id/friendly_name, or
//                              domain prefix like `light`)
//   f ha ls <domain>           list entities of one domain
//   f ha state                 all states (entity  state  friendly_name)
//   f ha state <entity_id>     full state object (json)
//   f ha search <query>        = ls <query>
//   f ha call <domain> <service> [key=value ... | {json}]
//                               service call, e.g. f ha call light turn_on entity_id=light.kitchen
//   f ha scene <name>          turn on a scene (friendly name or scene.<id>)
//   f ha auto ls               list automations
//   f ha auto <name>           trigger an automation (friendly name or id)
//   f ha auto on|off <name>    set automation enabled state
//   f ha history <entity...> [-s start] [-e end] [--minimal]
//   f ha weather [entity]      current weather (default: weather.* first)
//   f ha cal [entity] [-s] [-e]  calendar events
//   f ha info                  /api/config summary
//   f ha urls                  resolved base + token source
//   f ha <METHOD> <path> [json] raw call, e.g. f ha GET /api/states/sensor.x
//
// Times: ISO 8601 or relative like 2h/1d/30m ago (bare `2h` means "ago").

import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { fileURLToPath as _f2p } from "node:url";
const _here = path.dirname(_f2p(import.meta.url));

const F = path.join(process.env.HOME ?? "", ".f");
const CRED_SOCKET = path.join(F, ".creds.sock");

// ---- output ----
function out(o) {
  if (o == null) return;
  if (typeof o === "string") { process.stdout.write(o.endsWith("\n") ? o : o + "\n"); return; }
  process.stdout.write(JSON.stringify(o, null, 2) + "\n");
}
function outLines(lines) {
  if (lines.length) process.stdout.write(lines.join("\n") + "\n");
}
function err(msg) {
  process.stderr.write("f ha: " + msg + "\n");
  process.exit(1);
}

// ---- time parsing ----
/** "2h" | "30m" | "1d" | "90s" | ISO 8601 | unix seconds -> ms epoch */
function parseTime(s, nowMs = Date.now()) {
  if (!s) return null;
  const rel = s.match(/^(\d+)([smhdw])$/);
  if (rel) {
    const n = Number(rel[1]);
    const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[rel[2]];
    return nowMs - n * mult;
  }
  // ISO or date; Date.parse is lenient (accepts "2026-01-01", "2026-01-01T10:00", etc.)
  const t = Date.parse(s);
  if (Number.isFinite(t)) return t;
  const n = Number(s);
  if (Number.isFinite(n) && n > 1e9) return n * (n < 1e11 ? 1000 : 1);
  err(`cannot parse time: ${s} (use ISO 8601 or 30m/2h/1d/1w ago)`);
}

// ---- config resolution ----
function configBaseUrl() {
  const read = (p) => {
    try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
  };
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const d = read(path.join(dir, "f.config.json"));
    if (d && d.ha && typeof d.ha.baseUrl === "string") return d.ha.baseUrl;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const g = read(path.join(F, "f.config.json"));
  if (g && g.ha && typeof g.ha.baseUrl === "string") return g.ha.baseUrl;
  return null;
}

function resolveBaseUrl(flagUrl) {
  const raw = flagUrl || process.env.HA_URL || configBaseUrl();
  if (!raw) return null;
  let u = raw.replace(/\/+$/, "");
  if (!/^https?:\/\//.test(u)) u = "http://" + u;
  return u;
}

/** Parse a cred value: `url|token` (url without scheme gets http:// prepended),
 *  or a bare token (url part null). */
function splitCred(v) {
  const bar = v.indexOf("|");
  if (bar <= 0) return { url: null, token: v };
  let url = v.slice(0, bar).trim();
  const token = v.slice(bar + 1).trim();
  if (!/^https?:\/\//.test(url)) url = "http://" + url;
  return { url: url.replace(/\/+$/, ""), token };
}

function hostFromUrl(u) {
  try { return new URL(u).host; } catch { return u.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); }
}

// ---- creds (same protocol as fj/pr ucks) ----
/**
 * Talk to the creds daemon over its unix socket, with a hard bound.
 *
 * Same defect as `gh`/`mqtt`: no timeout and no destroy(), so a daemon that accepts
 * the connection and never replies leaves the socket open, and an open socket is a
 * handle that keeps the node event loop alive forever. Bounded and destroyed on every
 * terminal path, mirroring core creds (`ucks/creds/index.js` `setTimeout(...).unref()`).
 */
const DAEMON_TIMEOUT_MS = Number(process.env.F_CREDS_TIMEOUT_MS || 5000);
function daemonCall(req, socketPath, timeoutMs = DAEMON_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buf = "", settled = false;
    let client;
    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.destroy(); } catch { /* already gone */ }
      fn(arg);
    };
    const timer = setTimeout(() => settle(
      reject, new Error(`creds daemon did not answer in ${timeoutMs}ms (${socketPath})`),
    ), timeoutMs);
    timer.unref(); // the timer must never be what keeps the loop alive
    client = net.connect(socketPath, () => { client.write(JSON.stringify(req)); });
    client.on("data", (d) => (buf += d));
    client.on("end", () => {
      try { settle(resolve, JSON.parse(buf)); } catch { settle(reject, new Error("bad daemon response: " + buf)); }
    });
    client.on("error", (e) => settle(reject, e));
  });
}

/**
 * The raw lockfile read. FALLBACK ONLY — see CONTRACT C0 in the creds uck README.
 * A permanent unlock carries no usable `ttl`, so the ttl arithmetic alone reads a
 * genuinely open store as locked; `permanent`/ttl-less is therefore OPEN, not expired.
 * This must never be the thing that decides locked vs open when a credsApi exists.
 */
function credsUnlocked() {
  let lf;
  try { lf = JSON.parse(fs.readFileSync(path.join(F, ".creds-daemon"), "utf8")); } catch { return null; }
  if (!lf || !lf.pid) return null;
  try { process.kill(lf.pid, 0); } catch { return null; }
  if (lf.permanent === true || lf.ttl == null || !Number.isFinite(lf.ttl)) {
    return { remainingMs: Infinity, socket: lf.socket, permanent: true };
  }
  const remainingMs = lf.start + lf.ttl * 1000 - Date.now();
  return remainingMs > 0 ? { remainingMs, socket: lf.socket } : null;
}

/** Resolve {base, token, src, host, reason}.
 *
 *  Base: --url > HA_URL > ha.baseUrl config > host part of a combined cred.
 *  Token: --token > HA_TOKEN > combined-cred token part > `ha-token` cred
 *  (or `<host>-token` when the host is known). Never blocks by default;
 *  --wait opts into credsApi.wait for long jobs. */
async function resolveHa(flagUrl, flagToken, credsApi, opts = {}) {
  const base = resolveBaseUrl(flagUrl);
  const host = base ? hostFromUrl(base) : null;
  const hostNames = host && host.includes(":") ? [host, host.split(":")[0]] : host ? [host] : [];

  // C0: creds is asked first (inside `read`). The lockfile is consulted only when
  // there is no credsApi to ask, so a permanent unlock the lockfile cannot see can
  // never make this report "locked".
  const peeked = !credsApi || typeof credsApi.resolveCred !== "function";
  const state = peeked ? credsUnlocked() : null;
  // Structural first (CredsError.kind), message fallback for older creds.
  const classify = (e) => {
    const k = e && e.kind;
    if (k === "locked") return "locked";
    if (k === "missing") return "missing";
    if (k === "provider" || k === "other") return "error";
    const m = (e && e.message) || String(e);
    if (/locked/i.test(m)) return "locked";
    if (/no such cred/i.test(m)) return "missing";
    return "error";
  };
  const read = async (name) => {
    // Ask creds for the NAME (one name per call), then never trust a single miss:
    // fall through to raw store reads. The `mirror:<name>` form is included
    // because that is where a provider-backed cred actually lives — a bare-store
    // read of `ha-token` is a miss even though `f creds get ha-token` prints it.
    //
    // Measured `resolveCred` behaviour (creds v3, 2026-11-23): `["ha-token"]` ->
    // token, `["ha","ha-token"]` -> token, `["ha"]` -> missing. So a candidate LIST
    // is not inherently unsafe; what broke `f ha` was reading only through
    // `credsApi.get` + a bare daemon `get`, both of which miss the mirror layer.
    // The instability seen while debugging this was ~5-minute `miss:<name>` entries
    // in ~/.f/.creds-cache.json, which were observable but did NOT reproduce as a
    // suppression — so treat one miss as weak evidence and keep trying below.
    if (credsApi && typeof credsApi.resolveCred === "function") {
      try {
        const r = await credsApi.resolveCred({ names: [name], waitMs: opts.waitMs || 0 });
        if (r && r.token) return r.token;
        if (r && r.reason === "locked") return { locked: true };
        // missing / no-store: fall through to the raw store read below.
      } catch (e) {
        if (classify(e) === "locked") return { locked: true };
        /* store unreachable: not the same as "not configured" */
      }
    } else if (credsApi && typeof credsApi.get === "function") {
      try {
        return await credsApi.get(name);
      } catch (e) {
        if (classify(e) === "locked") return { locked: true };
        return null;
      }
    }
    // The mirror layer keeps provider-backed secrets (vaultwarden here) under a
    // prefixed key, `mirror:<name>`. A bare read of `ha-token` is therefore a
    // MISS even though `f creds get ha-token` prints the value: creds resolves the
    // prefix, a raw `get` does not. Proving this was the whole difference between
    // `f creds get ha-token` working and `f ha` claiming no token existed — the
    // SILENT failure class applied to credentials, where a configured secret reads
    // as unset. Read the prefixed key too, whenever the store is reachable.
    if (state) {
      for (const key of [name, "mirror:" + name]) {
        try {
          const r = await daemonCall({ op: "get", name: key }, state.socket || CRED_SOCKET);
          if (r && r.ok && r.value != null && r.value !== "") return r.value;
        } catch { /* store unreachable: not the same as "not configured" */ }
      }
    }
    if (credsApi && typeof credsApi.rawCredRead === "function") {
      try {
        const r = await credsApi.rawCredRead([name, "mirror:" + name]);
        if (r && r.token) return r.token;
      } catch { /* nothing more to try without a store */ }
    }
    return null;
  };

  // combined cred (`ha` or host-named): `url|token`
  const combinedNames = [...new Set(["ha", ...hostNames])];
  let combined = null, combinedName = null, locked = false;
  for (const name of combinedNames) {
    const v = await read(name);
    if (v && v.locked) { locked = true; break; }
    if (v != null && v !== "") { combined = v; combinedName = name; break; }
  }
  const parts = combined ? splitCred(combined) : null;
  const provisionalBase = base || (parts && parts.url) || null;
  const provisionalHost = provisionalBase ? hostFromUrl(provisionalBase) : null;

  // separate host cred: `ha-host` or `<host>-host` (value = base url)
  let hostCred = null, hostCredName = null;
  if (state || opts.waitMs || (credsApi && typeof credsApi.resolveCred === "function")) {
    const hostCredNames = [...new Set(provisionalHost
      ? ["ha-host", provisionalHost + "-host", provisionalHost.split(":")[0] + "-host"]
      : ["ha-host", "ha"])];
    for (const name of hostCredNames) {
      if (combinedNames.includes(name)) continue; // combined form already matched
      const v = await read(name);
      if (v && v.locked) { locked = true; break; }
      if (v != null && v !== "") { hostCred = v; hostCredName = name; break; }
    }
  }

  let hostUrl = null;
  if (hostCred) {
    hostUrl = hostCred.replace(/\/+$/, "");
    if (!/^https?:\/\//.test(hostUrl)) hostUrl = "http://" + hostUrl;
  }

  const resolvedBase = base || hostUrl || (parts && parts.url) || null;
  const resolvedHost = resolvedBase ? hostFromUrl(resolvedBase) : null;

  let token = null, src = null;
  if (flagToken) { token = flagToken; src = "--token"; }
  else if (process.env.HA_TOKEN) { token = process.env.HA_TOKEN; src = "HA_TOKEN"; }
  else if (parts && parts.token) { token = parts.token; src = `creds:${combinedName}`; }
  else if (state || opts.waitMs || (credsApi && typeof credsApi.resolveCred === "function")) {
    const tokenNames = [...new Set(resolvedHost ? ["ha-token", resolvedHost + "-token", resolvedHost.split(":")[0] + "-token"] : ["ha-token", "ha"])];
    for (const name of tokenNames) {
      const v = await read(name);
      if (v && v.locked) { locked = true; break; }
      if (v != null && v !== "") { token = v; src = `creds:${name}`; break; }
    }
  }

  const failReason = !locked && !token && !resolvedBase
    ? "unset"
    : !locked && !token
      ? "no-token"
      : locked
        ? "locked"
        : null;

  return { base: resolvedBase, token, src, host: resolvedHost ?? hostNames[0] ?? "ha", reason: failReason, locked };
}

function needCred(ha) {
  if (ha.base && ha.token) return { base: ha.base, token: ha.token };
  if (ha.reason === "locked")
    err("creds are locked\n  unlock it: f creds unlock\n  or: f ha --token <tok> ...");
  const missing = [];
  if (!ha.base) missing.push("base url (f creds set <host>-host <url>, or --url, or HA_URL)");
  if (!ha.token) missing.push("token (f creds set <host>-token <token>, or --token, or HA_TOKEN)");
  err(
    `missing: ${missing.join(" + ")}\n` +
    `  store it: f creds set ${ha.host}-host <url>   and   f creds set ${ha.host}-token <token>\n` +
    `  or send them now: f ha ${ha.base ? "" : "--url <url> "}--token <tok> ...`,
  );
}

// ---- HTTP ----
async function haFetch(url, token, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    err(`request to ${url} failed: ${e.message ?? e}`);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) {
    const msg = (data && typeof data === "object" && (data.message || data.msg)) || data || "";
    err(`HTTP ${res.status} ${msg}`.trim());
  }
  return data;
}

/** Make an authenticated request. path starts with /api. */
async function api(base, token, path, { method = "GET", body } = {}) {
  return haFetch(base.replace(/\/+$/, "") + (path.startsWith("/") ? path : "/" + path), token, { method, body });
}

// ---- arg helpers ----
function parseParams(tokens) {
  // one {json} token, else key=value pairs (JSON-parse values when they look like json)
  if (tokens.length === 1 && tokens[0].trim().startsWith("{")) {
    try { return JSON.parse(tokens[0]); } catch { err(`not valid JSON: ${tokens[0].slice(0, 80)}`); }
  }
  const params = {};
  for (const tok of tokens) {
    const eq = tok.indexOf("=");
    if (eq <= 0) err(`expected key=value, got: ${tok}`);
    const k = tok.slice(0, eq);
    const raw = tok.slice(eq + 1);
    let v = raw;
    if (raw !== "" && /^[[{\d-]|^(true|false|null)$/.test(raw)) {
      try { v = JSON.parse(raw); } catch { /* keep string */ }
    }
    params[k] = v;
  }
  return params;
}

function friendly(s) {
  return (s.attributes && (s.attributes.friendly_name || s.attributes.name)) || "";
}

// ---- entity commands ----
async function allStates(base, token) {
  const states = await api(base, token, "/api/states");
  if (!Array.isArray(states)) err("unexpected /api/states response");
  return states;
}

/** List entities: `entity_id  state  friendly_name` lines.
 *  Query semantics: exact domain (`light`), substring on id/friendly name,
 *  or `*`/empty for everything. */
function cmdList(query) {
  return async (base, token) => {
    const states = await allStates(base, token);
    const q = (query || "").toLowerCase();
    const isDomain = q !== "" && !q.includes(".") && !q.includes(" ");
    const rows = states.filter((s) => {
      if (!q) return true;
      const id = s.entity_id.toLowerCase();
      const fn = friendly(s).toLowerCase();
      if (isDomain) return id.startsWith(q + ".");
      if (q.includes("*")) {
        const re = new RegExp(q.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*"));
        return re.test(id) || re.test(fn);
      }
      return id.includes(q) || fn.includes(q);
    });
    outLines(rows.map((s) => {
      const fn = friendly(s);
      return `${s.entity_id}  ${s.state}${fn ? "  " + fn : ""}`;
    }));
  };
}

async function cmdState(base, token, entity) {
  if (!entity) {
    // all states, terse
    const states = await allStates(base, token);
    outLines(states.map((s) => {
      const fn = friendly(s);
      return `${s.entity_id}  ${s.state}${fn ? "  " + fn : ""}`;
    }));
    return;
  }
  const id = entity.includes(".") ? entity : null;
  if (!id) {
    // resolve via list (single match required)
    const states = await allStates(base, token);
    const hits = states.filter((s) => s.entity_id.toLowerCase().includes(entity.toLowerCase()) || friendly(s).toLowerCase().includes(entity.toLowerCase()));
    if (hits.length !== 1) err(`ambiguous entity '${entity}' (${hits.length} matches)`);
    const st = hits[0];
    out({ entity_id: st.entity_id, state: st.state, attributes: st.attributes, last_changed: st.last_changed, last_updated: st.last_updated });
    return;
  }
  const st = await api(base, token, `/api/states/${encodeURIComponent(id)}`);
  out(st);
}

async function cmdCall(base, token, domain, service, params) {
  const res = await api(base, token, `/api/services/${domain}/${service}`, { method: "POST", body: params });
  // res: array of entity_ids that changed
  if (Array.isArray(res) && res.length) outLines(res.map((e) => `changed  ${e}`));
  else out(`ok  ${domain}.${service}`);
}

async function findByNameOrId(base, token, domain, name) {
  // exact entity_id match first
  if (name.includes(".") && (name.startsWith(domain + ".") || !name.includes(" "))) {
    try {
      const st = await api(base, token, `/api/states/${encodeURIComponent(name)}`);
      if (st && st.entity_id) return st;
    } catch { /* fall through to name search */ }
  }
  const states = await allStates(base, token);
  const inDomain = states.filter((s) => s.entity_id.startsWith(domain + "."));
  const q = name.toLowerCase();
  const exact = inDomain.find((s) => friendly(s).toLowerCase() === q);
  if (exact) return exact;
  const partial = inDomain.filter((s) => friendly(s).toLowerCase().includes(q));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1)
    err(`ambiguous '${name}' (${partial.length} matches): ` + partial.map((s) => s.entity_id).join(", "));
  err(`no ${domain} found matching '${name}'`);
}

async function cmdScene(base, token, name) {
  if (!name) {
    const states = (await allStates(base, token)).filter((s) => s.entity_id.startsWith("scene."));
    outLines(states.map((s) => `${s.entity_id}  ${friendly(s) || s.state}`));
    return;
  }
  const sc = await findByNameOrId(base, token, "scene", name);
  await api(base, token, "/api/services/scene/turn_on", { method: "POST", body: { entity_id: sc.entity_id } });
  out(`on  ${sc.entity_id}  ${friendly(sc)}`);
}

// ---- history ----
function flattenHistory(period, { minimal = false } = {}) {
  // period: array of arrays (one per entity). Flatten to rows.
  const rows = [];
  for (const entityHistory of period) {
    if (!Array.isArray(entityHistory)) continue;
    for (const st of entityHistory) {
      rows.push({
        entity_id: st.entity_id,
        state: st.state,
        last_changed: st.last_changed,
        attribute: minimal ? undefined : st.attributes ?? null,
      });
    }
  }
  return rows;
}

// ---- weather / calendar ----
function pickDefault(states, domain) {
  const c = states.filter((s) => s.entity_id.startsWith(domain + "."));
  if (!c.length) err(`no ${domain}.* entity found`);
  // prefer one not ending in .forecast/.tomorrow
  const base = c.filter((s) => !/\.(forecast|tomorrow)$/.test(s.entity_id));
  if (base.length === 1) return base[0];
  if (base.length > 1) err(`ambiguous default ${domain} (pass one): ` + base.map((s) => s.entity_id).join(", "));
  return c[0];
}

function relativeTimeLabel(iso) {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const s = Math.round((Date.now() - t) / 1000);
  const abs = Math.abs(s);
  const ago = s >= 0 ? " ago" : " ahead";
  if (abs < 90) return `${abs}s${ago}`;
  if (abs < 5400) return `${Math.round(abs / 60)}m${ago}`;
  if (abs < 172800) return `${(abs / 3600).toFixed(1)}h${ago}`;
  return `${Math.round(abs / 86400)}d${ago}`;
}

async function cmdWeather(base, token, entityArg) {
  const states = await allStates(base, token);
  let id = entityArg;
  if (!id) {
    const w = pickDefault(states, "weather");
    id = w.entity_id;
  } else if (!id.includes(".")) {
    const hits = states.filter((s) => s.entity_id.startsWith("weather.") && (s.entity_id.includes(id) || friendly(s).toLowerCase().includes(id.toLowerCase())));
    if (hits.length !== 1) err(`no single weather entity matching '${id}'`);
    id = hits[0].entity_id;
  }
  const st = await api(base, token, `/api/states/${encodeURIComponent(id)}`);
  const a = st.attributes ?? {};
  const rel = a && st.last_changed ? relativeTimeLabel(st.last_changed) : "";
  out({
    entity_id: st.entity_id,
    condition: st.state,
    temperature: a.temperature,
    temperature_unit: a.temperature_unit,
    apparent_temperature: a.apparent_temperature,
    humidity: a.humidity,
    wind_speed: a.wind_speed,
    wind_bearing: a.wind_bearing,
    pressure: a.pressure,
    precipitation: a.precipitation,
    visibility: a.visibility,
    updated: st.last_changed,
    updated_ago: rel || undefined,
  });
}

async function cmdCal(base, token, entityArg, start, end) {
  const states = await allStates(base, token);
  let id = entityArg;
  if (!id) {
    const c = states.filter((s) => s.entity_id.startsWith("calendar.") && !/\.events$/.test(s.entity_id));
    if (!c.length) err("no calendar.* entity found");
    if (c.length > 1) err(`ambiguous default calendar (pass one): ` + c.map((s) => s.entity_id).join(", "));
    id = c[0].entity_id;
  } else if (!id.includes(".")) {
    const hits = states.filter((s) => s.entity_id.startsWith("calendar.") && (s.entity_id.includes(id) || friendly(s).toLowerCase().includes(id.toLowerCase())));
    if (hits.length !== 1) err(`no single calendar entity matching '${id}'`);
    id = hits[0].entity_id;
  }
  const s = start ? new Date(parseTime(start)).toISOString() : new Date(Date.now() - 3600000).toISOString();
  const e = end ? new Date(parseTime(end)).toISOString() : new Date(Date.now() + 7 * 86400000).toISOString();
  const events = await api(base, token, `/api/calendars/${encodeURIComponent(id)}?start=${encodeURIComponent(s)}&end=${encodeURIComponent(e)}`);
  const list = Array.isArray(events) ? events : [];
  outLines(list.map((ev) => {
    const when = ev.start ? (ev.start.dateTime || ev.start.date) : "";
    const endw = ev.end ? (ev.end.dateTime || ev.end.date) : "";
    return `${when}  ${ev.summary || ev.title || ""}${endw ? "  -> " + endw : ""}`;
  }));
}

async function cmdInfo(base, token) {
  const cfg = await api(base, token, "/api/config");
  const states = await allStates(base, token);
  out({
    location_name: cfg.location_name,
    version: cfg.version,
    time_zone: cfg.time_zone,
    unit_system: cfg.unit_system,
    entities: states.length,
    by_state: Object.entries(
      states.reduce((acc, s) => {
        if (s.state === "unavailable" || s.state === "unknown") { acc.offline = (acc.offline || 0) + 1; }
        else acc.online = (acc.online || 0) + 1;
        return acc;
      }, {}),
    ).map(([k, v]) => `${k}=${v}`).join(" "),
  });
}

// ---- config CRUD (automations/scripts/scenes) ----
// HA's `config` component registers ONLY
//   /api/config/<component>/<config_type>/{config_key}
// (homeassistant/components/config/view.py). There is no collection route, so
// GET/POST on the bare path is a 404 and creation must name an id. This is the
// REST equivalent of what the HA frontend does over WebSocket — no WS needed.
const CONF_TYPES = new Set(["automation", "script", "scene"]);

function genConfigId() {
  return randomBytes(16).toString("hex");
}

function confPath(type, id) {
  return `/api/config/${type}/config/${encodeURIComponent(id)}`;
}

async function cmdConf(base, token, rest) {
  const [sub, ...a] = rest;
  const needType = (t) => {
    if (!t || !CONF_TYPES.has(t)) err(`config type must be one of: ${[...CONF_TYPES].join(", ")} (got: ${t || "none"})`);
    return t;
  };

  if (!sub || sub === "ls") {
    const want = a[0] ? needType(a[0]) : null;
    const states = await allStates(base, token);
    const rows = [];
    for (const s of states) {
      const dom = s.entity_id.split(".")[0];
      if (!CONF_TYPES.has(dom)) continue;
      if (want && dom !== want) continue;
      const id = s.attributes?.id;
      // An id means it lives in .storage (UI/API-created) and IS editable via
      // conf get/set/rm. YAML-defined entries have no id and are not.
      rows.push(`${id ? "editable" : "yaml-only"}  ${s.entity_id}  ${id || "-"}  ${s.state}  ${friendly(s)}`);
    }
    outLines(rows);
    return;
  }

  if (sub === "get") {
    const type = needType(a[0]);
    const id = a[1];
    if (!id) err("conf get needs an id (see: conf ls)");
    return out(await api(base, token, confPath(type, id)));
  }

  if (sub === "set" || sub === "new") {
    const type = needType(a[0]);
    let id, bodyTok;
    if (sub === "set") {
      id = a[1];
      if (!id) err("conf set needs an id; for a fresh one use conf new");
      bodyTok = a.slice(2);
    } else {
      id = genConfigId();
      bodyTok = a.slice(1);
    }
    if (!bodyTok.length) err(`conf ${sub} needs a config body (JSON)`);
    let cfg;
    try {
      cfg = JSON.parse(bodyTok.join(" "));
    } catch (e) {
      err(`config must be JSON: ${e.message}`);
    }
    // HA's _write_value injects {id} itself and preserves key order, so the
    // body should NOT carry id. Strip it to avoid confusing duplicates.
    delete cfg.id;
    if (cfg.alias === undefined) err("config needs an \"alias\"");
    // Newer HA wants triggers/actions; older accepts trigger/action. Pass through.
    const res = await api(base, token, confPath(type, id), { method: "POST", body: cfg });
    // Confirm it actually loaded as an entity rather than silently rejecting.
    const states = await allStates(base, token);
    const made = states.find((s) => s.attributes?.id === id);
    outLines([
      `${res?.result || "ok"}  ${type}  id=${id}`,
      made ? `entity ${made.entity_id}  state=${made.state}` : `WARNING: saved but no entity with id=${id} yet`,
    ]);
    return;
  }

  if (sub === "rm") {
    const type = needType(a[0]);
    const id = a[1];
    if (!id) err("conf rm needs an id");
    const res = await api(base, token, confPath(type, id), { method: "DELETE" });
    out(`${res?.result || "ok"}  deleted ${type} ${id}`);
    return;
  }

  if (sub === "validate") {
    // Validates configuration.yaml as a whole (Admin). Cheap sanity check.
    return out(await api(base, token, "/api/config/core/check_config", { method: "POST", body: {} }));
  }

  err(`unknown conf subcommand: ${sub} (ls|get|set|new|rm|validate)`);
}

// ---- WebSocket client (zero deps, RFC6455 subset) ----
// WHY: HA's REST API only registers
//   /api/config/<component>/<config_type>/{config_key}
// for automation|script|scene. Helpers (timer, input_*, counter, …) and
// config subviews (entity/device registry, areas, labels) exist ONLY as
// WebSocket messages — that's what the HA frontend itself uses. So creating a
// helper over REST is a dead end (verified: /api/config/timer/config/<id> and
// /api/config/helper_config/timer both 404), and this bridge is required.
function wsUrl(base) {
  const u = new URL(base);
  return (u.protocol === "http:" ? "ws://" : "wss://") + u.host + "/api/websocket";
}

/** Minimal client: text frames, client->server masking, ping->pong.
 *  MUST use req.on("upgrade"), not the response callback: Node does not invoke
 *  the response listener for 101s, and it hands any already-received bytes in
 *  `head` (HA's auth_required frame routinely arrives in that same TCP
 *  segment). Ignoring head silently stalls the handshake forever. */
function wsConnect(url, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "wss:" ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "wss:" ? 443 : 80),
        path: u.pathname + (u.search || ""),
        method: "GET",
        setHost: false,
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
          "Sec-WebSocket-Version": "13",
          Host: u.host,
        },
      }
    );
    let done = false;
    const fail = (e) => {
      if (done) return;
      done = true;
      req.destroy();
      reject(e);
    };
    req.setTimeout(timeoutMs, () => fail(new Error("websocket connect timeout")));
    req.on("error", fail);
    req.on("upgrade", (res, socket, head) => {
      if (done) return;
      if (res.statusCode !== 101) { fail(new Error(`websocket upgrade failed: HTTP ${res.statusCode}`)); return; }
      done = true;
      socket.setNoDelay(true);
      // Hand over any bytes Node buffered while parsing the 101.
      resolve(wsWrap(socket, head && head.length ? head : null));
    });
    req.end();
  });
}

function wsWrap(sock, initial = null) {
  let buf = initial ? Buffer.from(initial) : Buffer.alloc(0);
  const waiters = [];
  let closed = false;

  const fail = (e) => {
    if (closed) return;
    closed = true;
    while (waiters.length) waiters.shift().reject(e);
  };

  sock.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); drain(); });
  sock.on("error", fail);
  sock.on("close", () => fail(new Error("websocket closed")));
  // The socket may be paused after the upgrade handoff; without this the first
  // frame can sit unread and recv() hangs.
  sock.resume();

  function drain() {
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off); off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        len = Number(buf.readBigUInt64BE(off)); off += 8;
      }
      let maskKey = null;
      if (masked) {
        if (buf.length < off + 4) return;
        maskKey = buf.subarray(off, off + 4); off += 4;
      }
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) {
        const outB = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) outB[i] = payload[i] ^ maskKey[i & 3];
        payload = outB;
      }
      buf = buf.subarray(off + len);

      if (opcode === 0x9) { sendFrame(0xa, payload); continue; } // ping -> pong
      if (opcode === 0x8) { fail(new Error("websocket closed by server")); continue; }
      const w = waiters.shift();
      if (!w) continue; // unsolicited event frame
      // Reassemble continuation frames so large results aren't truncated.
      if (!fin && opcode === 0x1) { w.fragments = [payload.toString("utf8")]; waiters.unshift(w); continue; }
      if (opcode === 0x0 && w.fragments) {
        w.fragments.push(payload.toString("utf8"));
        if (fin) { const t = w.fragments.join(""); w.fragments = null; w.resolve(t); }
        else waiters.unshift(w);
        continue;
      }
      w.resolve(payload.toString("utf8"));
    }
  }

  function sendFrame(opcode, payload) {
    const mask = randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.alloc(2); header[1] = 0x80 | len; }
    else if (len < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
    header[0] = 0x80 | opcode;
    const maskedPayload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) maskedPayload[i] = payload[i] ^ mask[i & 3];
    sock.write(Buffer.concat([header, mask, maskedPayload]));
  }

  return {
    send(text) { sendFrame(0x1, Buffer.from(text, "utf8")); },
    recv(timeoutMs = 45000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`websocket recv timeout (${timeoutMs}ms)`)), timeoutMs);
        waiters.push({
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
      });
    },
    close() { try { sendFrame(0x8, Buffer.alloc(0)); } catch { /* ignore */ } sock.destroy(); },
  };
}

/** Authenticate and hand a `call(type, extra)` fn to `fn`. */
async function withHaWs(base, token, fn) {
  const ws = await wsConnect(wsUrl(base));
  try {
    const hello = JSON.parse(await ws.recv());
    if (hello.type !== "auth_required") throw new Error(`unexpected first frame: ${hello.type}`);
    ws.send(JSON.stringify({ type: "auth", access_token: token }));
    const auth = JSON.parse(await ws.recv());
    if (auth.type !== "auth_ok") throw new Error(`auth rejected: ${auth.message || auth.type}`);
    let id = 0;
    const call = async (type, extra = {}) => {
      const mid = ++id;
      ws.send(JSON.stringify({ id: mid, type, ...extra }));
      for (;;) {
        const frame = JSON.parse(await ws.recv());
        if (frame.id === mid) return frame;
      }
    };
    // Await INSIDE the try: a `finally` that starts before `return fn(call)`
    // settles would destroy the socket and reject the in-flight call.
    const result = await fn(call);
    return result;
  } finally {
    ws.close();
  }
}

// Helpers are NOT under `helper/<type>/…` and there is no `create_update`.
// Each helper domain registers a DictStorageCollectionWebsocket whose commands
// are literally "<domain>/list|create|update|delete" (see
// homeassistant/helpers/collection.py async_setup). `name` is required and is
// also the entity slug. Verified against HA 2026.9.3.
const HELPER_TYPES = new Set([
  "input_button", "input_boolean", "input_number", "input_select", "input_text",
  "input_datetime", "counter", "timer", "schedule",
]);

function wsErr(frame) {
  const e = frame?.error;
  if (!e) return "unknown websocket error";
  return `${e.code || "error"}: ${e.message || JSON.stringify(e)}`;
}

async function cmdWs(base, token, rest) {
  const [sub, ...a] = rest;
  if (!sub || sub === "help") {
    // usage() calls err() which process.exit()s — call it directly, never
    // inside string.concat, or nothing prints.
    out("f ha ws — Home Assistant WebSocket API (things REST cannot do)");
    out(wsUsage());
    return usage();
  }

  return withHaWs(base, token, async (call) => {
    if (sub === "whoami") {
      const r = await call("auth/current_user");
      if (!r.success) return `error: ${wsErr(r)}`;
      const u = r.result || {};
      outLines([`user=${u.name} id=${u.id}`, `is_admin=${u.is_admin} is_owner=${u.is_owner}`]);
      return;
    }

    if (sub === "types") {
      // Probe which message types the running HA actually accepts.
      const probes = [
        "get_states", "subscribe_events", "call_service", "fire_event",
        "auth/current_user", "config/entity_registry/list", "config/device_registry/list",
        "timer/list", "timer/create", "input_datetime/list", "input_number/list",
        "input_text/list", "input_boolean/list", "input_select/list", "counter/list",
        "schedule/list", "config/automation/list", "config/area/list",
      ];
      const rows = [];
      for (const t of probes) {
        // A bare call with no required args: unknown_command means absent,
        // any other error means the handler EXISTS (it just rejected our args).
        const r = await call(t);
        const code = r.error?.code;
        const mark = r.success ? "ok           " : code === "unknown_command" ? "absent       " : "present      ";
        rows.push(`${mark} ${t}${code && !r.success ? "  (" + code + ")" : ""}`);
      }
      outLines(rows);
      return;
    }

    if (sub === "raw") {
      if (!a.length) err('raw needs a message json, e.g. raw \'{"type":"config/area/list"}\'');
      let msg;
      try { msg = JSON.parse(a.join(" ")); } catch (e) { err(`json parse failed: ${e.message} — got: ${a.join(" ").slice(0, 80)}`); }
      const type = msg.type;
      if (!type) err("raw message needs a \"type\"");
      delete msg.type;
      out(await call(type, msg));
      return;
    }

    if (sub === "sub") {
      const evType = a[0];
      const n = Number(a[1] || 1) || 1;
      // subscribe then collect n matching events
      const ws2 = await wsConnect(wsUrl(base));
      try {
        JSON.parse(await ws2.recv());
        ws2.send(JSON.stringify({ type: "auth", access_token: token }));
        const auth = JSON.parse(await ws2.recv());
        if (auth.type !== "auth_ok") { out("error: auth rejected"); return; }
        ws2.send(JSON.stringify({ id: 1, type: "subscribe_events", event_type: evType || null }));
        const ack = JSON.parse(await ws2.recv());
        if (!ack.success) { out(`subscribe failed: ${wsErr(ack)}`); return; }
        let got = 0;
        for (let i = 0; i < n; i++) {
          const f = JSON.parse(await ws2.recv(20000));
          if (f.id === 1 && f.type === "event") {
            got++;
            outLines([`${f.event.event_type}  ${JSON.stringify(f.event.data).slice(0, 300)}`]);
          }
        }
        out(`${got} event(s) of type ${evType || "*"}`);
      } finally { ws2.close(); }
      return;
    }

    if (sub === "helper") {
      const action = a[0]; // ls | ls-all | new | update | rm
      const type = a[1];
      if (action === "ls" || action === "ls-all") {
        const types = action === "ls-all" ? [...HELPER_TYPES] : [type];
        if (action === "ls" && (!type || !HELPER_TYPES.has(type)))
          err(`helper type must be one of: ${[...HELPER_TYPES].join(", ")} (or use ls-all)`);
        const rows = [];
        for (const t of types) {
          const r = await call(`${t}/list`);
          if (!r.success) { rows.push(`${t}: error ${wsErr(r)}`); continue; }
          const items = r.result || [];
          if (!items.length) { rows.push(`${t}: (none)`); continue; }
          for (const it of items) rows.push(`${t}  ${it.id || it.name}  ${JSON.stringify(it).slice(0, 160)}`);
        }
        outLines(rows);
        return;
      }
      if (!type || !HELPER_TYPES.has(type)) err(`helper type must be one of: ${[...HELPER_TYPES].join(", ")}`);
      const name = a[2];
      if (!name) err("helper needs a name (it becomes the entity slug)");
      if (action === "rm") {
        const r = await call(`${type}/delete`, { [`${type}_id`]: name });
        out(r.success ? `ok  deleted ${type} ${name}` : `error: ${wsErr(r)}`);
        return;
      }
      if (action === "new") {
        const bodyTok = a.slice(3).join(" ");
        let cfg = {};
        if (bodyTok.trim()) {
          try { cfg = JSON.parse(bodyTok); } catch (e) { err(`config json parse failed: ${e.message} — got: ${bodyTok.slice(0, 80)}`); }
        }
        delete cfg.name;
        const r = await call(`${type}/create`, { name, ...cfg });
        if (!r.success) { out(`error: ${wsErr(r)}`); return; }
        const id = r.result?.id || name.replace(/\W+/g, "_").toLowerCase();
        outLines([`ok  created ${type} '${name}'`, `entity=${type}.${id}`]);
        return;
      }
      if (action === "update") {
        // Helper updates key on "<domain>_id" (collection.py: item_id_key =
        // `${model_name}_id`) and re-validate the *full* create schema, so
        // `name` must be resent. Fetch it first so callers don't have to.
        let cfg = {};
        const bodyTok = a.slice(3).join(" ");
        if (bodyTok.trim()) {
          try { cfg = JSON.parse(bodyTok); } catch (e) { err(`config json parse failed: ${e.message}`); }
        }
        if (cfg.name === undefined) {
          const cur = await call(`${type}/list`);
          const hit = (cur.result || []).find((x) => x.id === name);
          if (hit?.name) cfg.name = hit.name;
          else err(`could not resolve current name for ${type}/${name}; pass {"name":...} explicitly`);
        }
        const r = await call(`${type}/update`, { [`${type}_id`]: name, ...cfg });
        out(r.success ? `ok  updated ${type} ${name}  ${JSON.stringify(r.result).slice(0, 140)}` : `error: ${wsErr(r)}`);
        return;
      }
      err("helper subcommand must be ls|ls-all|new|update|rm");
    }

    // ---- automation config over the WS config store ----
    // Ported from the retired `ha-ws` uck. The message families differ on
    // purpose: `conf` talks to /api/config/<type>/config/<id> (HA's HTTP config
    // endpoints), this talks to config/automation/{list,get,create_update,
    // delete} — two transports onto the same .storage records, kept distinct so a
    // transport-level HA quirk stays attributable to one of them.
    if (sub === "automation" || sub === "auto") {
      const [asub, ...aa] = a;

      if (!asub || asub === "ls") {
        const r = await call("config/automation/list");
        if (r.success) {
          const items = r.result?.automations ?? r.result ?? [];
          outLines(items.map((x) => `  ${x.id}  ${x.alias ?? ""}`));
          return;
        }
        // HA has no config/automation/list on every version; the state machine
        // still carries the .storage id, so enumerate there instead of failing.
        const st = await call("get_states");
        const autos = (st.result || []).filter((s) => s.entity_id.startsWith("automation."));
        outLines([
          `${autos.length} automations (via states; config/automation/list unsupported:`,
          `  ${r.error?.message || "?"})`,
          ...autos.map((s) => `  ${s.attributes?.id ?? "?"}  ${s.entity_id}  ${s.state}`),
        ]);
        return;
      }

      if (asub === "get") {
        if (!aa[0]) err("ws auto get needs an automation id");
        const r = await call("config/automation/get", { automation_id: aa[0] });
        out(JSON.stringify(r.success ? r.result : r.error, null, 2));
        return;
      }

      if (asub === "set" || asub === "put") {
        // Writes a real automation. Deliberately loud, and never implied by a
        // bare name: `f ha auto <name>` TRIGGERS, so this lives under `ws`.
        const id = aa[0];
        if (!id) err("ws automation set needs an automation id");
        let cfg;
        try {
          cfg = JSON.parse(aa.slice(1).join(" "));
        } catch (e) {
          err(`config must be JSON: ${e.message}`);
        }
        const r = await call("config/automation/create_update", { automation_id: id, ...cfg });
        out(r.success ? `saved ${id}` : `error: ${JSON.stringify(r.error, null, 2)}`);
        return;
      }

      if (asub === "rm" || asub === "del") {
        if (!aa[0]) err("ws automation rm needs an automation id");
        const r = await call("config/automation/delete", { automation_id: aa[0] });
        out(r.success ? `deleted ${aa[0]}` : `error: ${JSON.stringify(r.error, null, 2)}`);
        return;
      }

      if (asub === "call") {
        const svc = aa[0];
        if (!svc || !svc.includes(".")) err("ws automation call needs <domain>.<service>");
        const [domain, service] = svc.split(".", 2);
        let data;
        try {
          data = JSON.parse(aa.slice(1).join(" ") || "{}");
        } catch (e) {
          err(`data must be JSON: ${e.message}`);
        }
        const r = await call("call_service", { domain, service, ...data });
        out(r.success ? `ok ${domain}.${service}\n${JSON.stringify(r.result ?? {}, null, 2)}` : `error: ${JSON.stringify(r.error, null, 2)}`);
        return;
      }

      err("ws automation subcommand must be ls|get|set|rm|call");
    }

    out(`f ha ws: unknown subcommand: ${sub}\n\n${wsUsage()}`);
  });
}

function wsUsage() {
  return (
    "  ws whoami                    who the token is (admin/owner?)\n" +
    "  ws types                     probe which ws message types this HA accepts\n" +
    "  ws raw <json>                arbitrary ws message (\"type\" inside the json)\n" +
    "  ws sub <event_type> [n]      subscribe and print n events\n" +
    "  ws helper ls [type]          list helpers\n" +
    "  ws helper new <type> <name> <json>\n" +
    "                               create helper (timer, input_*, counter, schedule)\n" +
    "  ws helper rm <type> <name>   delete helper\n" +
    "  ws automation ls             automations (config store, falls back to states)\n" +
    "  ws automation get <id>       one automation's config\n" +
    "  ws automation set <id> <json> create/update automation config (WRITES)\n" +
    "  ws automation rm <id>        delete an automation (WRITES)\n" +
    "  ws automation call <dom>.<svc> <json>\n" +
    "                               call an action over ws, print response_data"
  );
}

// ---- entry ----
function usage() {
  err(
    "usage: f ha <cmd>\n" +
    "  ls [query]                 list entities (domain, substring, or glob)\n" +
    "  state [entity]             all states, or one entity's full state (json)\n" +
    "  search <query>             = ls <query>\n" +
    "  call <domain> <service> [key=value ... | {json}]\n" +
    "                             service call, e.g. call light turn_on entity_id=light.kitchen\n" +
    "  scene [name]               list scenes, or turn one on (name or id)\n" +
    "  auto [ls|on <name>|off <name>|<name>]\n" +
    "                             list automations / toggle enabled / trigger\n" +
    "  conf ls [type]             config entries: automation|script|scene (UI-created)\n" +
    "  conf get <type> <id>       read one config, e.g. conf get automation <id>\n" +
    "  conf set <type> <id> <json>\n" +
    "                             create or update; <id> is your own 32-hex string\n" +
    "  conf new <type> <json>     create with a generated id; prints it\n" +
    "  conf rm <type> <id>        delete\n" +
    "  conf validate <json>       check a config without saving (Admin)\n" +
    "  ws whoami|types|raw|sub      WebSocket API: helpers + registry views REST lacks\n" +
    "  ws helper ls|new|rm          create timer/input_* helpers (ws-only in HA)\n" +
    "  ws automation [ls|get <id>|set <id> <json>|rm <id>|call <dom>.<svc> <json>]\n" +
    "                             automation config over the WS store (see `conf`)\n" +
    "  history <entity...> [-s start] [-e end] [--minimal]\n" +
    "                             state changes (times: ISO or 30m/2h/1d/1w ago)\n" +
    "  weather [entity]           current weather\n" +
    "  cal [entity] [-s] [-e]     calendar events (default: last 1h .. +7d)\n" +
    "  info                       server summary\n" +
    "  urls                       resolved base url + token source\n" +
    "  <METHOD> <path> [json]     raw call, e.g. GET /api/states/sensor.x\n" +
    "  --url <base>               override base (default: HA_URL > ha.baseUrl > creds)\n" +
    "  --token <tok>              override token (default: HA_TOKEN > creds)\n" +
    "  --wait [sec]               block until creds appear (default 300s)\n" +
    "  creds: f creds set <host>-host <url>  and  f creds set <host>-token <token>"
  );
}

export function register(_ctx) {
  return {
    name: "ha",
    skills: [{ name: "f-ha", path: path.join(_here, "SKILL.md") }],
    desc: "Home Assistant: states, service calls, scenes, automations, history, weather, calendars; creds: <host>-host + <host>-token (or combined <host> = url|token)",
    run: async (_argv, args, ctx) => {
      const _ = args._ ?? [];
      let flagUrl = null;
      let flagToken = null;
      let waitSec = 0;
      const pos = [];
      for (let i = 0; i < _.length; i++) {
        const a = _[i];
        if (a === "--url") { flagUrl = _[++i]; continue; }
        if (a === "--token") { flagToken = _[++i]; continue; }
        if (a === "--wait") {
          const nxt = Number(_[i + 1]);
          waitSec = Number.isFinite(nxt) && nxt > 0 ? (_[++i], nxt) : 300;
          continue;
        }
        pos.push(a);
      }
      const [cmd, ...rest] = pos;
      const opts = { waitMs: waitSec * 1000 };
      const credsApi = (ctx && ctx.registry && ctx.registry.creds && ctx.registry.creds.credsApi) || null;

      if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return usage();

      const ha = await resolveHa(flagUrl, flagToken, credsApi, opts);

      if (cmd === "urls") {
        out({
          base: ha.base ?? "(none)",
          token: ha.token ? (ha.src + " (len " + String(ha.token).length + ")") : `(none: ${ha.reason ?? "missing"})`,
        });
        return;
      }
      const { base, token } = needCred(ha);

      if (cmd === "ls" || cmd === "search") {
        const fn = cmdList(rest.join(" "));
        return fn(base, token);
      }

      if (cmd === "state") return cmdState(base, token, rest[0]);

      if (cmd === "call") {
        const [domain, service, ...paramTokens] = rest;
        if (!domain || !service) err("call needs <domain> <service>, e.g. f ha call light turn_on");
        return cmdCall(base, token, domain, service, parseParams(paramTokens));
      }

      if (cmd === "scene") return cmdScene(base, token, rest[0]);

      if (cmd === "auto") {
        // `f ha auto <name>` triggers (toggle is on/off <name>); the service
        // is homeassistant.turn_on/turn_off with entity_id — the only way to
        // set enabled state over REST (automation.toggle requires websocket).
        const setEnabled = async (on, names) => {
          if (!names.length) err(`auto ${on} needs an automation name or id`);
          const target = await findByNameOrId(base, token, "automation", names.join(" "));
          await api(base, token, "/api/services/homeassistant/" + on, { method: "POST", body: { entity_id: target.entity_id } });
          out(`${on}  ${target.entity_id}  ${friendly(target)}`);
        };
        const trigger = async (sub) => {
          const target = await findByNameOrId(base, token, "automation", sub);
          await api(base, token, "/api/services/automation/trigger", { method: "POST", body: { entity_id: target.entity_id } });
          out(`triggered  ${target.entity_id}  ${friendly(target)}`);
        };
        const [sub, ...names] = rest;
        if (sub === "on" || sub === "off") return setEnabled(sub, names);
        if (!sub || sub === "ls") {
          const states = (await allStates(base, token)).filter((s) => s.entity_id.startsWith("automation."));
          outLines(states.map((s) => `${s.entity_id}  ${s.state}  ${friendly(s)}`));
          return;
        }
        return trigger(sub);
      }

      if (cmd === "conf") return cmdConf(base, token, rest);

      if (cmd === "ws") return cmdWs(base, token, rest);

      if (cmd === "history") {
        let start = null, end = null, minimal = false;
        const entities = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          if (a === "-s") start = parseTime(rest[++i]);
          else if (a === "-e") end = parseTime(rest[++i]);
          else if (a === "--minimal") minimal = true;
          else entities.push(a);
        }
        if (!entities.length) err("history needs at least one entity (id or unique substring)");
        // resolve substrings
        const all = await allStates(base, token);
        const ids = [];
        for (const e of entities) {
          if (e.includes(".")) { ids.push(e); continue; }
          const hits = all.filter((s) => s.entity_id.toLowerCase().includes(e.toLowerCase()) || friendly(s).toLowerCase().includes(e.toLowerCase()));
          if (hits.length !== 1) err(`ambiguous entity '${e}' (${hits.length} matches)`);
          ids.push(hits[0].entity_id);
        }
        const q = new URLSearchParams();
        q.set("filter_entity_id", ids.join(","));
        if (start) q.set("start_time", new Date(start).toISOString());
        if (end) q.set("end_time", new Date(end).toISOString());
        if (minimal) q.set("minimal_response", "true");
        const period = await api(base, token, `/api/history/period?${q.toString()}`);
        const rows = flattenHistory(Array.isArray(period) ? period : [], { minimal });
        outLines(rows.map((r) => {
          const attr = r.attribute && Object.keys(r.attribute).length ? "  " + JSON.stringify(r.attribute) : "";
          return `${r.last_changed}  ${r.entity_id}  ${r.state}${attr}`;
        }));
        return;
      }

      if (cmd === "weather") return cmdWeather(base, token, rest[0]);

      if (cmd === "cal") {
        let start = null, end = null, entityArg = null;
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          if (a === "-s") start = rest[++i];
          else if (a === "-e") end = rest[++i];
          else entityArg = a;
        }
        return cmdCal(base, token, entityArg, start, end);
      }

      if (cmd === "info") return cmdInfo(base, token);

      // raw passthrough: <METHOD> <path> [json]
      const method = cmd.toUpperCase();
      if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) {
        const rawPath = rest[0];
        if (!rawPath) err(`${method} requires a path, e.g. ${method} /api/states`);
        let body;
        // Rejoin the body: unquoted JSON with spaces arrives as several argv
        // tokens, so rest[1] alone would be just "{". Take from the first
        // token that opens a body, and preserve key=value shorthand too.
        const bodyTok = rest.findIndex((t, i) => i > 0 && /^[{[]/.test(t.trim()));
        if (bodyTok > 0) {
          const joined = rest.slice(bodyTok).join(" ");
          try {
            body = JSON.parse(joined);
          } catch (e) {
            err(`body is not valid JSON: ${e.message} — got: ${joined.slice(0, 80)}`);
          }
        } else if (rest.length > 1) {
          // key=value shorthand, same as `call`
          body = parseParams(rest.slice(1));
        }
        const p = rawPath.startsWith("/") ? rawPath : "/" + rawPath;
        return out(await api(base, token, p, { method, body }));
      }

      usage();
    },
  };
}

export { resolveHa };
export default { register };
