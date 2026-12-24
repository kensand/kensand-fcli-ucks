// f kitchenowl - KitchenOwl (TonynST/kitchenowl, Flask backend v128 measured on
// kitchenowl.kensand.net): shopping lists, plan, recipes, items, raw passthrough.
//
// Zero deps (node builtins + fetch, Node >= 20).
//
// Cred: ONE value, either a long-lived token or `url|token`. Names tried in
// order (CONTRACT §6.1 - creds derives the host forms, `credNamesFor`):
//   kitchenowl.kensand.net   (instance host, when a base url is known)
//   kitchenowl               (bare name; always probed)
// A base url may also come from --url, KITCHENOWL_URL, or kitchenowl.baseUrl in
// f.config.json (project walked up, then global). With no base url and no host
// part in the cred, the base falls back to DEFAULT_BASE.
// Auth: `Authorization: Bearer <token>` (measured; the bare, `Token` and
// `X-API-Key` variants all answer 404/401). A cred holding an access token is
// refused up front - see TOKEN_HINT. Store a long-lived token:
//   f kitchenowl token <access-token>
//
// Endpoints below are from upstream `backend/app/api/register_controller.py` +
// the controllers, and every path used here was measured against the live
// instance. KitchenOwl has no pantry/stock model: items are a household
// catalogue, the shopping list is the mutable state, the planner is the meal
// plan. There is no quantity/unit field - amounts live in the free-text
// `description`, which is why `add` writes the qty there instead of inventing a
// field.
//
// Commands:
//   f kitchenowl ls [query]            shopping list items (or one list with --list)
//   f kitchenowl add <item> [qty unit] add to the shopping list (text -> description)
//   f kitchenowl rm <item>             remove from the shopping list
//   f kitchenowl done                  tick off every item (and the ones added since now-N)
//   f kitchenowl lists                 shopping lists (id, name, items, locations)
//   f kitchenowl recent [n]            recently added (history, not the open list)
//   f kitchenowl suggest [n]           suggestions from history
//   f kitchenowl note <item> <text>    set the description/quantity text of a list item
//   f kitchenowl items [query]         household item catalogue (no stock fields)
//   f kitchenowl item <id>             one item + the recipes that use it
//   f kitchenowl categories            item categories
//   f kitchenowl recipes [query]       recipes by name
//   f kitchenowl recipe <name>         one recipe + ingredients
//   f kitchenowl plan [day]            meal plan; day = today|tomorrow|mon..sun|YYYY-MM-DD
//   f kitchenowl plan-add <recipe> [day]
//   f kitchenowl plan-rm <recipe> [day]
//   f kitchenowl household             households, members, default list
//   f kitchenowl info                  server health + version
//   f kitchenowl urls                  resolved base + token provenance
//   f kitchenowl token <access-token>  exchange an access token for a long-lived one
//   f kitchenowl <METHOD> <path> [json]  raw call under /api, e.g. GET /household

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath as _f2p } from "node:url";

const _here = path.dirname(_f2p(import.meta.url));
const F = path.join(process.env.HOME ?? "", ".f");
const DEFAULT_BASE = "https://kitchenowl.kensand.net";
const CRED_BASE = "kitchenowl";
const HEALTH = "/health/8M4F88S8ooi4sMbLBfkkV7ctWwgibW6V";

const TOKEN_HINT =
  "the cred is not a long-lived token - KitchenOwl access tokens expire after 15 minutes\n" +
  "  mint one that does not: f kitchenowl token <access-token>\n" +
  "  then store it:          f creds set kitchenowl <longlived-token>\n" +
  "  (the access token comes from the web app devtools, or POST /auth with your login)";

const USAGE = `f kitchenowl - KitchenOwl (${DEFAULT_BASE})

  f kitchenowl ls [query] [--list <n>] [--json]      shopping list
  f kitchenowl add <item> [qty [unit]] [--note t]    add to the shopping list
  f kitchenowl rm <item> [--list <n>]                remove from the shopping list
  f kitchenowl done [--since <dur>]                  tick off items (default: all)
  f kitchenowl lists [--json]                        shopping lists
  f kitchenowl recent [n]                            recently added items (history)
  f kitchenowl suggest [n]                           suggestions from history
  f kitchenowl note <item> <text>                    set a list item's description
  f kitchenowl items [query]                         household item catalogue
  f kitchenowl item <id-or-name>                     one item + recipes using it
  f kitchenowl categories                            item categories
  f kitchenowl recipes [query] [--json]              recipes
  f kitchenowl recipe <name-or-id> [--json]          one recipe + ingredients
  f kitchenowl plan [day] [--json]                   meal plan (day: today|tomorrow|mon..sun|YYYY-MM-DD)
  f kitchenowl plan-add <recipe> [day]               plan a recipe
  f kitchenowl plan-rm <recipe> [day]                un-plan a recipe
  f kitchenowl household                             households + members
  f kitchenowl info                                  server health + version
  f kitchenowl urls                                  resolved base + token source
  f kitchenowl token <access-token>                  mint a long-lived token
  f kitchenowl <METHOD> <path> [json]                raw call under /api

Cred: kitchenowl = long-lived token, or \`url|token\`. No pantry/stock model
exists upstream: amounts are free text in the item description, and \`add\`
writes them there. \`f kitchenowl --json\` prints one JSON document and exits 0
even when the answer is "nothing".`;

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
  process.stderr.write("f kitchenowl: " + msg + "\n");
  process.exit(1);
}

// ---- config ----
function configBaseUrl() {
  const read = (p) => {
    try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
  };
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const d = read(path.join(dir, "f.config.json"));
    if (d && d.kitchenowl && typeof d.kitchenowl.baseUrl === "string") return d.kitchenowl.baseUrl;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const g = read(path.join(F, "f.config.json"));
  if (g && g.kitchenowl && typeof g.kitchenowl.baseUrl === "string") return g.kitchenowl.baseUrl;
  return null;
}

function normUrl(raw) {
  let u = String(raw).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(u)) u = "https://" + u;
  return u;
}

function hostFromUrl(u) {
  try { return new URL(u).host; } catch { return String(u).replace(/^https?:\/\//, "").replace(/\/.*$/, ""); }
}

// ---- creds ----
// CONTRACT §6.1: `resolveCred` is the only interface into the store, and
// `credHint` is the only source of remediation wording. No lockfile reads, no
// socket, no error-string matching.
let _credsApi = null;

async function resolveKitchenowl(flagUrl, flagToken, credsApi, opts = {}) {
  const flagBase = flagUrl || process.env.KITCHENOWL_URL || configBaseUrl();
  let base = flagBase ? normUrl(flagBase) : null;
  const hostNames = base ? [hostFromUrl(base)] : [];

  const names = [...new Set([...hostNames, CRED_BASE])];
  const res = credsApi && typeof credsApi.resolveCred === "function"
    ? await credsApi.resolveCred({ names, flagToken, waitMs: opts.waitMs || 0 })
    : credsApi && typeof credsApi.rawCredRead === "function"
      ? await credsApi.rawCredRead(names)
      : { token: null, reason: "no-store" };

  let token = res.token || null;
  let src = token ? res.src : null;
  let urlSrc = flagBase ? "--url/env/config" : null;
  if (!token && flagToken) { token = flagToken; src = "--token"; }

  // `url|token`: the url part wins over the default base, never over a flag.
  let value = token;
  if (value && value.includes("|")) {
    const bar = value.indexOf("|");
    if (!flagBase && !urlSrc && bar > 0) {
      base = normUrl(value.slice(0, bar));
      urlSrc = `${res.src} (url part)`;
    }
    value = value.slice(bar + 1);
  }
  if (value) token = value;

  if (!base) { base = DEFAULT_BASE; urlSrc = urlSrc || "default"; }
  const host = hostFromUrl(base);
  // creds names the token's provenance `"<name> via <source>"`; the name part is
  // the cred `f creds set` accepts, so `urls` can hand back a copyable command.
  const srcName = res.src ? String(res.src).split(" via ")[0].trim() : null;

  let kind = null;
  if (!token) kind = res.reason || "missing";
  else if (token.split(".").length === 3 && isExpiredJwt(token)) kind = "expired";

  return { base, token, src, host, urlSrc, kind, reason: res.reason, detail: res.detail, srcName };
}

/** True when a JWT's `exp` is in the past. KitchenOwl long-lived tokens are
 *  created with `expires_delta=False` and carry no `exp` (measured, plus
 *  upstream `Token.create_longlived_token`), so they fall through as valid.
 *  Decoding is local: no request, no secret printed. */
function isExpiredJwt(token) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch { return false; }
  const exp = Number(payload?.exp);
  return Number.isFinite(exp) && exp * 1000 <= Date.now();
}

function hint(res, name) {
  if (_credsApi && typeof _credsApi.credHint === "function") return _credsApi.credHint(res, { credName: name });
  if (res && res.token) return res.src || "creds";
  switch (res && res.reason) {
 case "locked": return "creds are locked - unlock them: f creds unlock";
 case "missing": return `no credential named '${name}' - store it: f creds set ${name} <long-lived token>`;
    case "provider": return `a credential provider failed for '${name}': ${res.detail}`;
 case "no-store": return "the credential store could not be reached (no creds uck in this process) - check: f creds status";
 case "timeout": return `timed out waiting for '${name}' - set it elsewhere: f creds fill ${name}`;
    default: return `credential '${name}' unavailable (${res?.reason ?? "unknown"})`;
  }
}

/** The name to name in a remediation line. creds' hint quotes whichever
 *  candidate it probed first, and when a base url is known that is the instance
 * host - a name this uck only tries because a base url was already resolved.
 *  The bare `kitchenowl` is what always resolves, so the copyable `f creds set`
 *  command must use it. */
function needCred(k) {
  if (k.kind === "expired") err(`expired token (${k.src})\n  ${TOKEN_HINT}`);
  if (k.token && k.base) return { base: k.base, token: k.token };
  const reason = k.kind || k.reason;
  const wording = hint({ reason, detail: k.detail }, k.host);
  // creds' own wording, with one substitution: its "store it" line names the
  // host it probed first, which is only a valid name once a base url is known.
  const fix = reason === "missing"
    ? wording.replace(/store it: f creds set \S+ <value>/, `store it: f creds set ${CRED_BASE} <long-lived token>`)
    : wording;
  err(`no kitchenowl credential\n  ${fix}\n  base: ${k.base} (${k.urlSrc})`);
}

// ---- HTTP ----
async function api(k, p, { method = "GET", body, auth = true } = {}) {
  let path_ = p.startsWith("/") ? p : "/" + p;
  if (!path_.startsWith("/api")) path_ = "/api" + path_;
  const headers = { Accept: "application/json" };
  if (auth && k.token) headers.Authorization = "Bearer " + k.token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(k.base + path_, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    err(`request to ${k.base}${path_} failed: ${e?.cause?.code || e?.message || e}`);
  }
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) {
    const detail = (data && typeof data === "object" && (data.msg || data.message || data.error))
      || (typeof data === "string" ? data.slice(0, 200) : res.statusText);
    if (res.status === 401 || res.status === 422) {
 err(`unauthorized (${res.status}) ${method} ${path_}: ${detail}\n a 15-minute access token will do this too - ${TOKEN_HINT.split("\n")[0]}\n → f kitchenowl token <access-token>`);
    }
    if (res.status === 405) {
 err(`${method} is not allowed on ${path_} - the KitchenOwl router is method-specific, see \`f kitchenowl --help\``);
    }
    err(`HTTP ${res.status} ${method} ${path_}: ${detail}`);
  }
  return data;
}

// ---- args ----
function flagValue(pos, name) {
  const i = pos.indexOf(name);
  if (i < 0) return null;
  const v = pos[i + 1];
  if (v === undefined || v.startsWith("--")) err(`${name} needs a value`);
  return v;
}
function takeFlag(pos, name) {
  const i = pos.indexOf(name);
  if (i < 0) return null;
  const v = pos[i + 1];
  if (v === undefined || v.startsWith("--")) err(`${name} needs a value`);
  pos.splice(i, 2);
  return v;
}
function hasFlag(pos, name) {
  const i = pos.indexOf(name);
  if (i < 0) return false;
  pos.splice(i, 1);
  return true;
}

// ---- dates ----
// KitchenOwl stores `cooking_date` as a UTC midnight datetime and serializes
// datetimes as epoch **milliseconds** (measured; upstream
// KitchenOwlJSONProvider). `date.min` (planner default, no fixed day) arrives
// as a far-past value: those plans are reported as `unplanned`.
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function midnightMs(d) {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  return x.getTime();
}

function parseDay(s) {
  if (!s) return null;
  const t = s.toLowerCase();
  if (t === "today") return midnightMs(new Date());
  if (t === "tomorrow") return midnightMs(Date.now() + 86400000);
  const di = DAYS.indexOf(t.slice(0, 3));
  if (di >= 0) {
    // Upstream `next_weekday` counts Sunday as 6 (Python weekday()), which is
 // "today" on any other day - so "next this weekday" always means a date
    // ahead here, and never re-plans today by accident.
    const now = new Date();
    const cur = now.getUTCDay() === 0 ? 6 : now.getUTCDay() - 1;
    const delta = (di - cur + 7) % 7 || 7;
    return midnightMs(Date.now() + delta * 86400000);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return midnightMs(t + "T00:00:00Z");
  return null;
}

const dayLabel = (ms) => new Date(ms).toISOString().slice(0, 10);

// Plans whose cooking_date is `date.min` (the upstream default: on the plan,
// no fixed day) serialize to -62135596800000; anything before 1970 is that case.
const DATE_MIN_MS = -62135596800000;
const isUnplanned = (ms) => !Number.isFinite(ms) || ms <= DATE_MIN_MS;

function fmtWhen(ms) {
  if (isUnplanned(ms)) return "unplanned";
  const today = midnightMs(new Date());
  if (ms === today) return "today";
  if (ms === today + 86400000) return "tomorrow";
  if (ms < today) return `${dayLabel(ms)} (past)`;
  return `${dayLabel(ms)} ${DAYS[new Date(ms).getUTCDay()]}`;
}

// ---- matching ----
function pick(items, query, key = "name") {
  if (items.length === 0) return null;
  const q = String(query).trim().toLowerCase();
  if (!q) return null;
  if (/^\d+$/.test(q)) {
    const byId = items.find((i) => String(i.id) === q);
    if (byId) return byId;
  }
  const norm = (s) => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const exact = items.filter((i) => norm(i[key]) === q);
  if (exact.length === 1) return exact[0];
  const starts = items.filter((i) => norm(i[key]).startsWith(q));
  if (starts.length === 1) return starts[0];
  const sub = items.filter((i) => norm(i[key]).includes(q));
  if (sub.length === 1) return sub[0];
  const any = starts.length ? starts : sub;
  if (!any.length) return null;
  err(`ambiguous: ${query}\n  ${any.slice(0, 8).map((i) => `${i.id} ${i[key]}`).join("\n  ")}`);
}

const match = (item, q) => String(item.name ?? "").toLowerCase().includes(q);

// ---- commands ----
async function cmdLs(k, pos, json) {
  const listArg = flagValue(pos, "--list") ?? flagValue(pos, "-l");
  const list = await pickList(k, listArg);
  const query = pos.filter((t) => !t.startsWith("-") && t !== listArg).join(" ").toLowerCase();
  const items = (list.items ?? []).filter((i) => !query || match(i, query));
  if (json) return out(items);
  if (!items.length) return out(query ? `(no shopping-list item matching: ${query})` : `(shopping list '${list.name}' is empty)`);
  outLines([`list=${list.id} name=${JSON.stringify(list.name)} items=${(list.items ?? []).length}`, ...items.map(fmtListItem)]);
}

function fmtListItem(i) {
  const cat = i.category?.name ? `  category=${JSON.stringify(i.category.name)}` : "";
  const desc = i.description ? `  note=${JSON.stringify(i.description)}` : "";
  return `item=${i.id}  ${i.name}${desc}${cat}${i.default ? "  default" : ""}`;
}

/** The list to act on: --list <id|name>, else `default_shopping_list.id` from
 *  /household, else the first list. Upstream marks the default on the household
 *  object, not on the list (`default` is an item flag, measured). */
async function pickList(k, listArg) {
  const hh = await findHouseholdId(k);
  const lists = await api(k, `/household/${hh}/shoppinglist`);
  if (!lists.length) err("this household has no shopping list");
  if (listArg) {
    const hit = pick(lists, listArg, "name");
 if (!hit) err(`no such list: ${listArg} - see \`f kitchenowl lists\``);
    return hit;
  }
  const def = (await api(k, "/household")).find((h) => h.id === hh)?.default_shopping_list?.id;
  return lists.find((l) => l.id === def) || lists[0];
}

async function cmdLists(k, json) {
  const lists = await api(k, `/household/${await findHouseholdId(k)}/shoppinglist`);
  if (json) return out(lists);
  if (!lists.length) return out("(no shopping lists)");
  const def = (await api(k, "/household")).find((h) => h.id === lists[0].household_id)?.default_shopping_list?.id;
  outLines(lists.map((l) =>
    `list=${l.id}  name=${JSON.stringify(l.name)}  items=${(l.items ?? []).length}  recent=${(l.recentItems ?? []).length}` +
    `${(l.locations ?? []).length ? `  locations=${l.locations.map((x) => x.name ?? `${x.latitude},${x.longitude}`).join(",")}` : ""}` +
    `${l.id === def ? "  default" : ""}`,
  ));
}

let _householdId = null;
async function findHouseholdId(k) {
  if (_householdId != null) return _householdId;
  const hs = await api(k, "/household");
  if (!hs.length) err("this account belongs to no household");
  _householdId = hs[0].id;
  return _householdId;
}

async function cmdAdd(k, pos, json) {
  const note = takeFlag(pos, "--note") ?? flagValue(pos, "--description");
  const listArg = takeFlag(pos, "--list") ?? takeFlag(pos, "-l");
  const list = await pickList(k, listArg);
  const rest = pos.filter((t) => !t.startsWith("-"));
  if (!rest.length) err("usage: f kitchenowl add <item> [qty [unit]] [--note text] [--list <n>]");

  // KitchenOwl has no quantity field. The web app parses a trailing
  // "<number><unit>" out of the typed text and stores it in the item
  // `description` (upstream app/util/description_splitter.py; units are
  // mg|g|kg|ml|l|x). Same shape here: the name is everything before the first
  // number token, the rest becomes the description.
  let idx = rest.findIndex((t, i) => i > 0 && /^[\d.,]/.test(t));
  if (idx < 0) idx = rest.findIndex((t, i) => i > 0 && /^x$/i.test(t));
  if (idx < 0 && rest.length > 1 && /^[\d.,]/.test(rest[0])) idx = 1;
  const name = (idx > 0 ? rest.slice(0, idx) : rest).join(" ").trim();
  const tail = idx > 0 ? rest.slice(idx).join(" ").trim() : "";
  if (!name) err("item name is empty");
  if (name.length > 128) err("item name is longer than 128 characters (backend limit)");
  const description = note ?? tail;

  const body = description ? { name, description } : { name };
  // Upstream add-item-by-name is a no-op once the item is on the list, so a
  // re-add carrying a new amount silently keeps the old one. Name the note that
  // is about to be dropped instead of reporting it as stored.
  const prior = (list.items ?? []).find((i) => String(i.name).toLowerCase() === name.toLowerCase());
  const item = await api(k, `/shoppinglist/${list.id}/add-item-by-name`, { method: "POST", body });
  if (json) return out(item);
  const stale = prior && description && prior.description && prior.description !== description
? `\n note not changed: '${prior.description}' is already on the list - f kitchenowl note ${item.name} "${description}"`
    : "";
  out(`added  list=${list.id}  item=${item.id}  ${item.name}${description ? `  note=${JSON.stringify(description)}` : ""}${stale}`);
}

async function cmdRm(k, pos, json) {
  const listArg = takeFlag(pos, "--list") ?? takeFlag(pos, "-l");
  const query = pos.filter((t) => !t.startsWith("-")).join(" ");
  if (!query) err("usage: f kitchenowl rm <item> [--list <n>]");
  const list = await pickList(k, listArg);
  const hit = pick(list.items ?? [], query);
  if (!hit) err(`not on shopping list '${list.name}': ${query}\n  see: f kitchenowl ls`);
  const r = await api(k, `/shoppinglist/${list.id}/item`, { method: "DELETE", body: { item_id: hit.id } });
  if (json) return out(r);
  out(`removed  list=${list.id}  item=${hit.id}  ${hit.name}`);
}

async function cmdDone(k, pos, json) {
  const since = takeFlag(pos, "--since") ?? takeFlag(pos, "-s");
  const listArg = takeFlag(pos, "--list") ?? takeFlag(pos, "-l");
  const list = await pickList(k, listArg);
  let items = list.items ?? [];
  if (since) {
    const ms = parseDuration(since);
    if (ms == null) err(`cannot parse --since: ${since} (want 2h, 1d, 30m, 1w)`);
    const cutoff = Date.now() - ms;
    items = items.filter((i) => Number(i.created_at) >= cutoff);
  }
  if (!items.length) return out(json ? [] : "(nothing to tick off)");
  // /shoppinglist/<id>/items with DELETE takes a list; the body shape is
  // {items:[{item_id}]}, and `removed_at` is optional (upstream RemoveItems).
  const r = await api(k, `/shoppinglist/${list.id}/items`, {
    method: "DELETE",
    body: { items: items.map((i) => ({ item_id: i.id })) },
  });
  if (json) return out(r);
  out(`done  list=${list.id}  items=${items.length}  ${items.map((i) => i.name).join(", ")}`);
}

function parseDuration(s) {
  const m = String(s).match(/^(\d+)([smhdw])$/);
  if (!m) return null;
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[m[2]];
  return Number(m[1]) * mult;
}

async function cmdNote(k, pos) {
  const listArg = takeFlag(pos, "--list") ?? takeFlag(pos, "-l");
  const words = pos.filter((t) => !t.startsWith("-"));
  if (words.length < 2) err("usage: f kitchenowl note <item> <text> [--list <n>]");
  const list = await pickList(k, listArg);
  const name = words.shift();
  const hit = pick(list.items ?? [], name);
  if (!hit) err(`not on shopping list '${list.name}': ${name}`);
  const description = words.join(" ");
  const r = await api(k, `/shoppinglist/${list.id}/item/${hit.id}`, { method: "POST", body: { description } });
  out(`noted  list=${list.id}  item=${hit.id}  ${hit.name}  note=${JSON.stringify(description)}`);
  if (process.env.KITCHENOWL_JSON === "1") out(r);
}

async function cmdRecent(k, pos, json) {
  const n = pos.find((t) => /^\d+$/.test(t));
  const limit = n ? Number(n) : 9;
  if (n && (limit < 1 || limit > 120)) err("--limit must be 1..120 (backend cap)");
  const items = await api(k, `/shoppinglist/${(await pickList(k, null)).id}/recent-items?limit=${limit}`);
  if (json) return out(items);
  if (!items.length) return out("(no history)");
  outLines(items.map((i) => `item=${i.id}  ${i.name}${i.description ? `  note=${JSON.stringify(i.description)}` : ""}`));
}

async function cmdSuggest(k, pos, json) {
  const query = pos.filter((t) => !t.startsWith("-")).join(" ").toLowerCase();
  const items = await api(k, `/shoppinglist/${(await pickList(k, null)).id}/suggested-items`);
  const hits = items.filter((i) => !query || match(i, query));
  if (json) return out(items);
 if (!hits.length) return out(query? `(no suggestion matching: ${query})`: "(no suggestions - history is empty)");
  outLines(hits.map((i) => `item=${i.id}  ${i.name}${i.category?.name ? `  category=${JSON.stringify(i.category.name)}` : ""}`));
}

async function cmdItems(k, pos, json) {
  const hh = await findHouseholdId(k);
  const query = pos.filter((t) => !t.startsWith("-")).join(" ").toLowerCase();
  if (query) {
    const hits = await api(k, `/household/${hh}/item/search?query=${encodeURIComponent(query)}`);
    if (json) return out(hits);
    if (!hits.length) return out(`(no item matching: ${query})`);
    return outLines(hits.map(fmtItem));
  }
  const items = await api(k, `/household/${hh}/item`);
  if (json) return out(items);
  if (!items.length) return out("(household has no items yet)");
  out(`items=${items.length}`);
  outLines(items.slice(0, 60).map(fmtItem));
  if (items.length > 60) out(`… ${items.length - 60} more (f kitchenowl items '<query>' | --json)`);
}

function fmtItem(i) {
  return `item=${i.id}  ${i.name}${i.category?.name ? `  category=${JSON.stringify(i.category.name)}` : ""}${i.default ? "  default" : ""}`;
}

async function cmdItem(k, arg, json) {
  if (!arg) err("usage: f kitchenowl item <id-or-name>");
  const items = await api(k, `/household/${await findHouseholdId(k)}/item`);
  const hit = pick(items, arg);
 if (!hit) err(`no such item: ${arg} - see \`f kitchenowl items <query>\``);
  const recipes = await api(k, `/item/${hit.id}/recipes`);
  if (json) return out({ ...hit, recipes });
  outLines([
    `item=${hit.id}  name=${JSON.stringify(hit.name)}` +
    `${hit.category?.name ? `  category=${JSON.stringify(hit.category.name)}` : ""}` +
    `${hit.icon ? `  icon=${hit.icon}` : ""}  default=${hit.default}`,
    `recipes=${recipes.length}`,
    ...recipes.map((r) => `  recipe=${r.id}  ${r.name}`),
  ]);
}

async function cmdCategories(k, json) {
  const cats = await api(k, `/household/${await findHouseholdId(k)}/category`);
  if (json) return out(cats);
  if (!cats.length) return out("(no categories)");
  outLines(cats.map((c) => `category=${c.id}  ${c.name}${c.default ? "  default" : ""}`));
}

async function cmdRecipes(k, pos, json) {
  const recipes = await api(k, `/household/${await findHouseholdId(k)}/recipe`);
  const query = pos.filter((t) => !t.startsWith("-")).join(" ").toLowerCase();
  const hits = recipes.filter((r) => !query || String(r.name).toLowerCase().includes(query));
  if (json) return out(recipes);
  if (!hits.length) return out(query ? `(no recipe matching: ${query})` : "(no recipes yet)");
  outLines(hits.map((r) =>
    `recipe=${r.id}  ${r.name}  ingredients=${(r.items ?? []).length}` +
    `${r.planned ? `  planned=${(r.planned_cooking_dates ?? []).length}` : ""}`,
  ));
}

async function cmdRecipe(k, arg, json) {
  if (!arg) err("usage: f kitchenowl recipe <name-or-id>");
  const recipes = await api(k, `/household/${await findHouseholdId(k)}/recipe`);
  const hit = pick(recipes, arg);
 if (!hit) err(`no such recipe: ${arg} - see \`f kitchenowl recipes\``);
  const full = await api(k, `/recipe/${hit.id}`);
  if (json) return out(full);
  const mins = full.time ?? null;
  outLines([
    `recipe=${full.id}  name=${JSON.stringify(full.name)}  ingredients=${(full.items ?? []).length}` +
    `${mins != null ? `  time=${mins}min` : ""}${full.yields != null ? `  yields=${full.yields}` : ""}`,
    ...(full.description ? [`description=${JSON.stringify(full.description)}`] : []),
    ...(full.source ? [`source=${full.source}`] : []),
    ...(full.tags?.length ? [`tags=${full.tags.map((t) => t.name).join(",")}`] : []),
    ...(full.items ?? []).map((i) =>
      `  item=${i.id}  ${i.name}${i.description ? `  note=${JSON.stringify(i.description)}` : ""}${i.optional ? "  optional" : ""}`),
    ...(full.planned_cooking_dates?.length
      ? [`planned=${full.planned_cooking_dates.map(fmtWhen).join(",")}`]
      : []),
  ]);
}

async function cmdPlan(k, pos, json) {
  const dayArg = pos.filter((t) => !t.startsWith("-"))[0];
  const want = dayArg ? parseDay(dayArg) : null;
  if (dayArg && want == null) err(`cannot parse day: ${dayArg} (want today|tomorrow|mon..sun|YYYY-MM-DD)`);
  const plans = await api(k, `/household/${await findHouseholdId(k)}/planner`);
  const hits = (plans ?? []).filter((p) => want == null || (!isUnplanned(p.cooking_date) && p.cooking_date === want));
  if (json) return out(plans);
  if (!hits.length) {
    return out(want != null ? `(nothing planned for ${dayLabel(want)})` : "(the meal plan is empty)");
  }
  outLines(hits.map((p) => {
    const r = p.recipe ?? {};
    return `recipe=${r.id ?? p.recipe_id}  when=${fmtWhen(p.cooking_date)}  ${r.name ?? "?"}` +
      `${p.yields != null ? `  yields=${p.yields}` : ""}  ingredients=${(r.items ?? []).length}`;
  }));
}

async function cmdPlanSet(k, pos, method) {
  const dayArg = pos.filter((t) => !t.startsWith("-"))[1];
  const name = pos.filter((t) => !t.startsWith("-"))[0];
  if (!name) err(`usage: f kitchenowl ${method === "POST" ? "plan-add" : "plan-rm"} <recipe> [day]`);
  const want = dayArg ? parseDay(dayArg) : null;
  if (dayArg && want == null) err(`cannot parse day: ${dayArg} (want today|tomorrow|mon..sun|YYYY-MM-DD)`);
  const hh = await findHouseholdId(k);
  const recipes = await api(k, `/household/${hh}/recipe`);
  const hit = pick(recipes, name);
 if (!hit) err(`no such recipe: ${name} - see \`f kitchenowl recipes\``);
  if (method === "DELETE") {
    // Upstream deletes exactly one (recipe, date) pair and matches on
    // `func.date(cooking_date)`, so omitting cooking_date would hit SQL date.min
    // only. "Remove it from the plan" therefore removes every dated entry this
    // recipe has, plus date.min when the recipe is still left on the plan.
    if (want == null) {
      const plans = (await api(k, `/household/${hh}/planner`))
        .filter((p) => p.recipe_id === hit.id || p.recipe?.id === hit.id);
      if (!plans.length) err(`not on the meal plan: ${hit.name}\n  see: f kitchenowl plan`);
      const dated = plans.filter((p) => !isUnplanned(p.cooking_date)).map((p) => p.cooking_date);
      for (const ms of dated) {
        await api(k, `/household/${hh}/planner/recipe/${hit.id}`, { method, body: { cooking_date: ms } });
      }
      let undated = 0;
      if (!dated.length || plans.some((p) => isUnplanned(p.cooking_date))) {
        await api(k, `/household/${hh}/planner/recipe/${hit.id}`, { method, body: { cooking_date: DATE_MIN_MS } });
        undated = 1;
      }
      out(`unplanned  recipe=${hit.id}  ${hit.name}  entries=${dated.length + undated}`);
      return;
    }
    const r = await api(k, `/household/${hh}/planner/recipe/${hit.id}`, { method, body: { cooking_date: want } });
    out(`unplanned  recipe=${hit.id}  ${hit.name}  when=${dayLabel(want)}`);
    if (process.env.KITCHENOWL_JSON === "1") out(r);
    return;
  }
  // Upstream AddPlannedRecipe takes recipe_id plus one of cooking_date (epoch
  // ms) or day (0..6, Python weekday()). No day => date.min: on the plan, no date.
  // With a date it first drops that recipe's date.min entry (upstream does the
  // same), so a dated plan replaces the undated one instead of duplicating it.
  let body = want != null ? { recipe_id: hit.id, cooking_date: want } : { recipe_id: hit.id };
  if (want != null) {
    const plans = (await api(k, `/household/${hh}/planner`)).filter((p) => p.recipe_id === hit.id || p.recipe?.id === hit.id);
    if (plans.some((p) => isUnplanned(p.cooking_date))) {
      await api(k, `/household/${hh}/planner/recipe/${hit.id}`, { method: "DELETE", body: { cooking_date: DATE_MIN_MS } });
    }
    if (plans.some((p) => p.cooking_date === want)) body = null; // already planned that day
  }
  if (body) {
    await api(k, `/household/${hh}/planner/recipe`, { method, body });
    out(`planned  recipe=${hit.id}  ${hit.name}  when=${want != null ? dayLabel(want) : "unset"}`);
  } else {
    out(`already planned  recipe=${hit.id}  ${hit.name}  when=${dayLabel(want)}`);
  }
}

async function cmdHousehold(k, json) {
  const hs = await api(k, "/household");
  if (json) return out(hs);
  if (!hs.length) return out("(no households)");
  outLines(hs.flatMap((h) => [
    `household=${h.id}  name=${JSON.stringify(h.name)}` +
    `${h.currency ? `  currency=${h.currency}` : ""}  planner=${h.planner_feature}  expenses=${h.expenses_feature}` +
    `  default_list=${h.default_shopping_list?.id ?? "-"}`,
    ...(h.member ?? []).map((m) => `  member=${m.id}  ${m.name}  username=${m.username}  owner=${m.owner}  admin=${m.admin}`),
  ]));
}

async function cmdInfo(k, json) {
  const h = await api(k, HEALTH, { auth: false });
  if (json) return out(h);
  outLines([
    `msg=${h.msg}  backend_version=${h.version}  min_frontend_version=${h.min_frontend_version}` +
    `${h.oidc_provider?.length ? `  oidc=${h.oidc_provider.join(",")}` : ""}`,
    `base=${k.base}`,
  ]);
}

async function cmdUrls(k) {
  out({
    base: k.base,
    base_source: k.urlSrc,
    household: await findHouseholdId(k).catch(() => "?"),
    token: k.token
      ? `${k.src} (len ${String(k.token).length}${k.kind === "expired" ? ", EXPIRED" : ""})`
: `(none: ${k.kind || k.reason || "missing"} - ${hint({ reason: k.kind || k.reason, detail: k.detail }, k.host).split("\n")[0]})`,
    store: `f creds set ${k.srcName || CRED_BASE} <long-lived token>`,
  });
}

/** Exchange a (15-minute) access token for a long-lived one.
 *  Upstream `POST /auth/llt` body {device}, reply {longlived_token}.
 *  The token argument is required by the endpoint, so it cannot come from a
 *  cred; the new token is printed for `f creds set` and never written here. */
async function cmdToken(k, flagToken, accessToken) {
  const token = accessToken || flagToken || process.env.KITCHENOWL_TOKEN;
  if (!token) err("usage: f kitchenowl token <access-token>\n  the access token is short-lived by design; this exchanges it once");
  if (token.split(".").length !== 3) err("that does not look like a JWT access token");
  const r = await api({ base: k.base, token }, "/auth/llt", { method: "POST", body: { device: "f-kitchenowl" } });
  if (!r?.longlived_token) err("the server did not return a longlived_token");
  out(`longlived_token=${r.longlived_token}`);
  out(`store it: f creds set ${CRED_BASE} <that token>`);
}

export function register(_ctx) {
  return {
    name: "kitchenowl",
    desc: "KitchenOwl: shopping list, plan, recipes, items; cred kitchenowl (long-lived token)",
    skills: [{ name: "f-kitchenowl", path: path.join(_here, "SKILL.md") }],
    about: USAGE,
    run: async (_argv, args, ctx) => {
      const pos = [...(args._ ?? [])];
      const credsApi = (ctx && ctx.registry && ctx.registry.creds && ctx.registry.creds.credsApi) || null;
      _credsApi = credsApi;
      const json = hasFlag(pos, "--json");
      // Flags first: `f kitchenowl --token X ls` must not read "--token" as the
 // subcommand (the FLAG BLINDNESS class - f hands a uck `{ _: argv }`, so a
      // flag left in the stream is indistinguishable from a positional).
      const flagUrl = takeFlag(pos, "--url");
      const flagToken = takeFlag(pos, "--token");
      const wait = hasFlag(pos, "--wait");
      const cmd = pos.shift();

      if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(USAGE);

      const k = await resolveKitchenowl(flagUrl, flagToken, credsApi, { waitMs: wait ? 300000 : 0 });

      if (cmd === "token") return cmdToken(k, flagToken, pos.filter((t) => !t.startsWith("-"))[0]);
      if (cmd === "urls") return cmdUrls(k);

      // No auth on purpose: /api/health is unauthenticated upstream, so a bad
      // cred must not stop someone from asking whether the server is up.
      if (cmd === "info") return cmdInfo(k, json);

      const { base, token } = needCred(k);
      const cred = { base, token };

      if (cmd === "ls") return cmdLs(cred, pos, json);
      if (cmd === "add") return cmdAdd(cred, pos, json);
      if (cmd === "rm" || cmd === "remove") return cmdRm(cred, pos, json);
      if (cmd === "done") return cmdDone(cred, pos, json);
      if (cmd === "lists") return cmdLists(cred, json);
      if (cmd === "recent") return cmdRecent(cred, pos, json);
      if (cmd === "suggest" || cmd === "suggestions") return cmdSuggest(cred, pos, json);
      if (cmd === "note") return cmdNote(cred, pos);
      if (cmd === "items") return cmdItems(cred, pos, json);
      if (cmd === "item") return cmdItem(cred, pos.filter((t) => !t.startsWith("-"))[0], json);
      if (cmd === "categories" || cmd === "cats") return cmdCategories(cred, json);
      if (cmd === "recipes") return cmdRecipes(cred, pos, json);
      if (cmd === "recipe") return cmdRecipe(cred, pos.filter((t) => !t.startsWith("-"))[0], json);
      if (cmd === "plan" || cmd === "planner") return cmdPlan(cred, pos, json);
      if (cmd === "plan-add") return cmdPlanSet(cred, pos, "POST");
      if (cmd === "plan-rm") return cmdPlanSet(cred, pos, "DELETE");
      if (cmd === "household") return cmdHousehold(cred, json);

      const method = cmd.toUpperCase();
      if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) {
        // The body is anything from the first token that opens a JSON document,
        // so a shell-split `{"a":1` `}` pair still reassembles. Single-dash
        // tokens count as body too (a split `{"item_id":-1}` breaks at the -1);
        // only `--flag` forms are excluded.
        const rest = pos.filter((t) => !t.startsWith("--"));
        const p = rest.find((t) => !/^[{[]/.test(t.trim()));
        const bodyTok = rest.findIndex((t) => /^[{[]/.test(t.trim()));
        if (!p) err(`${method} needs a path, e.g. f kitchenowl ${method} /household/1/shoppinglist`);
        let body;
        if (bodyTok >= 0) {
          const joined = rest.slice(bodyTok).join(" ");
 try { body = JSON.parse(joined); } catch (e) { err(`body is not valid JSON: ${e.message} - got: ${joined.slice(0, 80)}`); }
        }
        return out(await api(cred, p, { method, body }));
      }

 err(`unknown command: ${cmd} - see \`f kitchenowl --help\``);
    },
  };
}
export default { register };
