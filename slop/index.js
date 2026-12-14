// f slop — catch and repair LLM slop in prose.
//
// Zero deps. Scans text files for the tells of model-generated prose (pompous
// filler, chatbot residue, hype vocabulary, decorative emoji, em-dashes,
// bold-lead bullets, and narration — an agent reporting its own verification or
// its own reasoning into a human document) and, with --fix, applies the
// deterministic rewrites in place: phrase substitutions, whole-sentence cuts,
// em-dash downgrade, and emoji stripping. Flag-only rules are reported but
// never auto-fixed, and that split is the whole design: --fix may only ever do
// something a human would agree with without reading the sentence.
//
// Commands:
//   f slop [paths...]     scan files/dirs; no paths = changed text files
//                         in the current git repo (diff HEAD + untracked)
//   f slop -              scan stdin
//   f slop --fix ...      apply deterministic fixes in place
// Options:
//   --all       scan the whole repo (git ls-files), not just changed files
//   --code      also scan source files (comments count as prose too)
//   --json      machine-readable output
//   --max n     cap printed hits per file (default 25)
//   --rules     list rule names and exit
//   -h, --help  usage
// Exit: 0 clean · 1 slop found (or remaining after --fix) · 2 usage error

import { readFileSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const TEXT_SRC = "(?:md|markdown|txt|rst|org|adoc)";
const CODE_SRC = "(?:js|ts|tsx|jsx|mjs|cjs|py|go|rs|c|h|rb|sh|zsh|yaml|yml)";
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "target", "vendor", "__pycache__", ".venv", "venv", ".cache", ".next", "coverage"]);
const MAX_BYTES = 2 * 1024 * 1024;

const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const BULLET_RE = "^\\s*(?:[-*+]|\\d+\\.)\\s+";

// ---- rules ---------------------------------------------------------------
// subs: deterministic in-place rewrites (applied first)
const SUBS = [
  ["vocab:utilize", /\butili[sz]e\b/gi, "use"],
  ["vocab:utilizes", /\butili[sz]es\b/gi, "uses"],
  ["vocab:utilized", /\butili[sz]ed\b/gi, "used"],
  ["vocab:utilizing", /\butili[sz]ing\b/gi, "using"],
  ["vocab:leverage", /\bleverag(?:e|es|d|ing)\b/gi, (m) => ({ leverage: "use", leverages: "uses", leveraged: "used", leveraging: "using" })[m.toLowerCase()] ?? "use"],
  ["vocab:delve", /\bdelve[sd]?\b/gi, (m) => ({ delve: "dig", delves: "digs", delved: "dug" })[m.toLowerCase()] ?? "dig"],
  ["vocab:delving", /\bdelving\b/gi, "digging"],
  ["vocab:boasts", /\bboasts\b/gi, "has"],
  ["pomp:in-order-to", /\bin order to\b/gi, "to"],
  ["pomp:due-to-fact", /\bdue to the fact that\b/gi, "because"],
  ["pomp:in-the-event", /\bin the event that\b/gi, "if"],
  ["pomp:wide-range", /\ba wide range of\b/gi, "many"],
  ["pomp:various-different", /\bvarious different\b/gi, "various"],
  ["pomp:majority", /\bthe vast majority of\b/gi, "most"],
  ["pomp:each-every", /\beach and every\b/gi, "every"],
  ["pomp:absolutely-essential", /\babsolutely essential\b/gi, "essential"],
  ["pomp:completely-eliminate", /\bcompletely eliminate\b/gi, "eliminate"],
  ["pomp:end-result", /\bend result\b/gi, "result"],
  ["pomp:past-history", /\bpast history\b/gi, "history"],
  ["filler:furthermore", /\bfurthermore\b/gi, "also"],
  ["filler:moreover", /\bmoreover\b/gi, "also"],
  ["filler:additionally", /\badditionally\b/gi, "also"],
  ["pomp:important-to-note", /\bit'?s (?:important to|worth) noting?,? that\b|\bit should be noted,? that\b/gi, "note that"],
  ["pomp:belt-and-braces", /\bbelt-and-(?:braces?|suspenders?)\b/gi, "redundant"], // hyphenated adjectival use only
  ["fmt:em-dash", /\s*—\s*/g, " - "],
  ["intensity:very", /\bvery (unique|perfect|essential|critical|important)\b/gi, (m) => m.replace(/^very\s+/i, "")],
];

// dels: chatbot residue — cut the whole sentence containing the match
const DELS = [
  ["chat:hope-helps", /\bi hope this helps\b/i],
  ["chat:reach-out", /\bfeel free to (?:reach out|ask|contact|let me know)\b/i],
  ["chat:let-me-know", /\blet me know if\b/i],
  ["chat:hesitate", /\bdon'?t hesitate to\b/i],
  ["chat:interjection", /\b(?:great question|certainly|of course|absolutely)\s*[!.]/i],
  ["chat:ai-self", /\bas an ai\b|\bas a (?:large )?language model\b|\bmy knowledge cutoff\b|\bas of my last (?:update|training)\b/i],
  ["pomp:today-world", /\bin today'?s (?:rapidly |constantly |increasingly |fast[- ])?(?:changing|paced|evolving)[^,.]*?world\b|\bin an? ever[- ](?:changing|evolving|growing|evolving)\b/i],
  ["pomp:end-of-day", /\bat the end of the day\b/i],
  ["pomp:conclusion", /\bin conclusion\b|\bto sum(?:e|) ?(?:it )?up\b|\bto summarize\b/i],
  ["pomp:whether-youre", /\bwhether you'?re\b/i],
  ["pomp:navigate-complex", /\bnavigat\w* the (?:complexit|intric|nuance|world)/i],
  ["pomp:unlock", /\bunlock\w* the (?:power|potential|secret|possibilit|world)/i],
  ["pomp:testament", /\bit'?s a testament to\b/i],
  ["pomp:dive", /\blet'?s (?:dive|explore|unpack|discover|take a (?:closer )?look)|\bdive deep\b|\bdeep dive into\b/i],
  ["pomp:looking-for", /\bif you'?re looking for\b/i],

  // narration: an agent writing about its own verification or its own reasoning
  // into prose a human has to read. Statements about what the writer knows,
  // retracted, or refuses to guess are cost with no content, so they cut. Whose
  // quote decided something is decision theatre and stays flag-only below — a
  // rule that deletes a human's verbatim words is never safe to run unattended.
  ["narration:first-person-epistemic", new RegExp(
    "\\bI(?:'m| am)? re-?tract\\w*\\b" +
    "|\\bi had no source\\b" +
    "|\\bI(?:'m| am)? not (?:going to guess|re-?litigat\\w*|going to sign off)\\b" +
    "|\\bmy own [^.,;]{1,40}?\\b(?=\\s*[—–-])" +
    "|\\b(?:listing )?text I read\\b" +
    // A sentence that opens by reporting the writer's own act of checking is
    // narration. Mid-sentence "because I read it there" is a person stating a
    // fact about themselves, and "Kenny's call on 13 December" is a person
    // attributing a decision, so both the clause position and the spelling are
    // pinned: a capital K means a name, not a pronoun.
    "|(?:(?<=^)|(?<=[.!?]))\\s*[Ii] (?:read|checked|measured|verified|assumed|guessed)\\b", "gi")],
  // Line-leading label forms are pure narration and cut cleanly; the same words
  // inside a sentence are flagged below instead.
  // Spelling is pinned and the `i` flag is deliberately absent: the shouty label
  // is the agent's tell, while a mid-sentence "the rule: X" or "a lesson: Y" is
  // ordinary prose about a rule.
  ["narration:meta-lesson", /(?:^|(?<=[.!?]))\s*(?:RULE|Lesson|Retraction)\s*:/],
  // The in-sentence forms are flagged below, not cut: deleting "which is exactly
  // why the guard went quiet" would take the finding with the tic.

  // Canned provenance banners cut; a dated "checked 12 Dec" stamp does not, so
  // nothing here matches one.
  ["narration:provenance", /\bas of today \([^)]*\)|\bchecked rather than assum\w+\b|\bwith the measurement that forced it\b|\bthe verification trail\b|\bwhat was checked, when\b/i],
];

// flags: report only — a human decides
const FLAGS = [
  ["pomp:tapestry", /\b(?:rich )?tapestr(?:y|ies)\b/i],
  ["pomp:landscape", /\b(?:evolving|ever[- ]changing|dynamic|shifting|complex|new) landscape\b/i],
  ["pomp:game-changer", /\bgame[- ]chang(?:er|ing)\b/i],
  ["pomp:cutting-edge", /\bcutting[- ]edge\b/i],
  ["pomp:sota", /\bstate[- ]of[- ]the[- ]art\b/i],
  ["pomp:revolutionize", /\brevolutioni[sz]\w*\b|\bparadigm shift\b/i],
  ["pomp:journey", /\bjourney (?:toward|to|of|into)\b|\bembark\w*\b/i],
  ["pomp:final-boss", /\b(?:final|ultimate) boss\b/i],
  ["pomp:belt-and-braces", /\bbelt[ -]and[ -](?:braces?|suspenders?)\b/i], // unhyphenated/noun use — human decides
  ["hype:seamless", /\bseamless(?:ly)?\b/i],
  ["hype:robust", /\brobust\b/i],
  ["hype:elevate", /\belevat(?:e|es|ed|ing|ion)\b/i],
  ["hype:empower", /\bempower\w*\b/i],
  ["hype:foster", /\bfoster\w*\b/i],
  ["hype:holistic", /\bholistic\w*\b/i],
  ["hype:synergy", /\bsynerg\w*\b/i],
  ["hype:supercharge", /\b(?:supercharge|turbo[- ]?charg|unleash)\w*\b/i],
  ["hype:crucial-role", /\b(?:crucial|vital|pivotal) role\b/i],
  // "honestly" and "frankly" modify the clause they sit in, and cutting the
  // sentence to remove one adverb destroys information, so a human decides.
  ["narration:first-person-epistemic", /\b(?:honestly|frankly)\b|\bto be straight\b/i],

  // verification theatre reported rather than fixed: `measured 13 Dec` is an agent
  // narrating its own checking. A bare `checked 12 Dec` is a freshness stamp a human
  // writes on purpose, so the dated form only fires when the word is "verified".
  ["narration:provenance", new RegExp(
    "\\bmeasured\\s+\\d{1,2}\\s+" + MONTH +
    // "Checked 12-13 December unless a line says otherwise" is a freshness stamp;
    // "checked 12 Dec, against the listing" is theatre. The comma is the tell.
    "|\\bchecked\\s+\\d{1,2}(?:-\\d{1,2})?\\s+" + MONTH + "\\s*," +
    // "re-verified" and "verified against" report the author's own checking;
    // "the verified dog-law research" is an adjective about the fact and stays.
    "|\\bre-?verif\\w*\\b|\\bverified\\s+against\\b" +
    "|\\bon the \\w+'?s? word\\b" +
    "|\\bwhat was checked\\b|\\bwhat the sources do say\\b" +
    "|\\bthis file (?:is|was) (?:the plan|generated|compiled)\\b" +
    "|\\bthe (?:raw )?verification trail\\b", "gi")],
  ["narration:decision-theatre", new RegExp(
    "\\b(?:his|her|their) words\\b|\\bin as many words\\b" +
    "|\\bkenny,?\\s+\\d{1,2}\\s+" + MONTH +
    "|\\bcall[^.]{0,30}verbatim\\b|\\bkenny (?:asked for|set|ruled|has ruled)\\b", "gi")],
  ["narration:meta-lesson", /\b(?:that is the whole point|worth its own item|which is exactly why|the lesson here)\b|(?<!\w)generalizes:/i],
  ["leak:agent-note-syntax", /(?:\b(?:Details?|Sources?|See also)\s*:\s*(?:memory|notes)\/\S+)|(?:\s#[\w-]+){2,}\s*$|\[\[[^\]]+\]\]|·\s*from:\s*[\w./-]+|^\s*(?:Status|Decision)\s*[:\/]\s|\bNO_REPLY\b/gi],
];

// Agent note syntax is the point inside a bot memory tree, so the leak rule is
// silent there. Checked against the path, not the contents.
const MEMORY_TREE = /(?:^|\/)(?:\.orca\/bots\/[^/]+|\.pi\/agent)\/memory\/|(?:^|\/)\.claude\/memory\//;

// "X, not Y" is the most reliable LLM cadence tell and each instance reads fine
// on its own, so it is reported once per file past a threshold instead of once
// per hit: the hand-cleaned files kept three, the uncleaned ones had sixteen.
// A trailing pipe ends a cell, so it terminates the contrast: without it, a
// distance table ("| Jay Peak | 48 mi | a day, not an outing |") repeats the tic
// twenty times and the count says nothing about how the prose is written.
// ", not X" is the most reliable cadence tell in model prose and every instance
// reads fine on its own, so it is one verdict per file instead of one hit per
// phrase. Patterns are line-scoped and end at a pipe: a distance table repeats
// "| Jay Peak | 48 mi | a day, not an outing |" twenty times and says nothing
// about how the prose is written.
const ANTITHESIS_RES = [
  /,\s+not\s+[^,.!?;:\n]{2,45}?(?=[,.!?;:]|\n|\||$)/gi,
  // The dash half stays narrower than the comma half: in this corpus every
  // "not X - Y" was an em-dash, and the spaced hyphen is what --fix itself
  // writes, so matching it would make the tool report its own output.
  // Bold and quote closers end the contrast phrase, not continue it: without
  // them the pattern reaches across `**` and reports half a sentence.
  /(?<![A-Za-z])not\s+[^,.!?;:\n*"“”]{1,28}?[—–]\s+\w/gi,
];
// Measured in the two vault cards: 22 in the sloppy pair, 3 in the pair kenny
// rewrote by hand. The gate sits between them, so a clean card never hears about
// it and a card written like the before-blob does.
const ANTITHESIS_THRESHOLD = 6;
const MAX_BULLET_WORDS = 90;
const MAX_LEAD_WORDS = 8;

// decorative emoji: flagged and stripped by --fix (status glyphs like ✅❌ are kept)
const SLOP_EMOJI = ["✨", "🚀", "🔥", "💡", "🌟", "🎉", "🤖", "👋", "🎯", "⚡"];
const EMOJI_RE = new RegExp("[" + SLOP_EMOJI.map((e) => e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("") + "]+", "g");

function fail(msg, code = 2) {
  process.stderr.write("f slop: " + msg + "\n");
  process.exit(code);
}

const USAGE =
  "f slop — catch and repair LLM slop\n" +
  "  f slop [paths...]   scan files/dirs (no paths: git-changed text files)\n" +
  "  f slop -            scan stdin\n" +
  "  f slop --fix [paths]  apply deterministic rewrites in place\n" +
  "  options: --all  --code  --json  --max n  --rules  -h\n" +
  "  fixable: phrase subs (em-dashes→' - ', belt-and-braces→redundant, …),\n" +
  "           chatbot-residue and narration sentence cuts, decorative emoji\n" +
  "  flag-only: hype vocab (seamless, 'final boss', …), verification and\n" +
  "             decision theatre, meta-lessons, agent-note syntax leaks,\n" +
  "             bold-lead bullets, emphasis inflation, essays in bullets,\n" +
  "             the ', not X' tic (once per file, past a threshold)\n" +
  "  skipped:  leak rule is silent under a bot/agent memory tree\n" +
  "  exit: 0 clean · 1 slop found · 2 usage error\n";

function parseArgv(argv) {
  const flags = {}, pos = [];
  const bools = new Set(["fix", "all", "code", "json", "rules", "help", "h"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { flags.help = true; continue; }
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (bools.has(k)) { flags[k] = true; continue; }
      if (i + 1 >= argv.length) fail(`--${k} needs a value`);
      flags[k] = argv[++i];
    } else pos.push(a);
  }
  return { flags, pos };
}

// ---- scanning ------------------------------------------------------------

// Every match of a rule over one line. The copy is not paranoia: matchAll
// refuses a non-global regex, and matchAll on the shared rule object would
// advance ITS lastIndex, so the next rule in the list would scan from the wrong
// offset — which is exactly how two of these rules ended up reporting each
// other's matches instead of their own.
function matches(re, text) {
  const copy = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  return [...text.matchAll(copy)];
}

function keepCase(match, repl) {
  const out = typeof repl === "function" ? repl(match) : repl;
  if (typeof repl === "string" && repl.startsWith("$")) return out;
  if (/^[A-Z]/.test(match) && /^[a-z]/.test(out)) return out[0].toUpperCase() + out.slice(1);
  return out;
}

// A period inside a quoted sentence must not end a cut span, or deleting one
// chatbot sentence would take a quoted human sentence away with it.
function insideQuote(line, i) {
  let quotes = 0;
  for (let j = 0; j < i; j++) if (line[j] === '"') quotes++;
  return quotes % 2 === 1;
}

const ABBREV = "(?:e\\.g|i\\.e|etc|vs|Dr|Mr|Mrs|Ms|St|Inc|Ltd|Co|Jr|Sr|approx|No|Fig)";

// Sentence boundary for the cut spanner. `12 Dec.`, `e.g.` and `3.5` were all
// boundaries to the old `[.!?]` test, which cut sentences the author did not mean.
function isSentenceEnd(line, i) {
  const c = line[i];
  if (c === "!" || c === "?") return true;
  if (c !== ".") return false;
  if (/\d/.test(line[i - 1] ?? "") && /\d/.test(line[i + 1] ?? "")) return false; // 3.5, 8.7
  if (new RegExp("(?:^|[^A-Za-z])" + ABBREV + "$").test(line.slice(Math.max(0, i - 8), i + 1))) return false;
  return true;
}

// expand a match to its enclosing sentence within the line (never past a
// leading list marker, so "- I hope this helps! Keep." keeps its "- ")
function sentenceSpan(line, start, end) {
  const bm = line.match(/^\s*(?:[-*+]|\d+\.)\s+/);
  const floor = bm ? bm[0].length : 0;
  let s = floor;
  for (let i = start - 1; i >= floor; i--) {
    if (isSentenceEnd(line, i) && !insideQuote(line, i)) { s = i + 1; break; }
  }
  let e = line.length;
  for (let i = end; i < line.length; i++) {
    if (isSentenceEnd(line, i) && !insideQuote(line, i)) {
      e = i + 1;
      if (/["')\]]/.test(line[i + 1] ?? "")) e++;
      break;
    }
  }
  return [s, e];
}

// A line whose remaining characters are all punctuation and quote glyphs is a
// stub: '- The listing says: \"*\"' carries no statement after a cut, whatever it
// still looks like. This is what makes a cut inside a quoted sentence safe.
const isJunk = (l) =>
  /^[\s\-*>#•"\'`[\]().,;:!?…–—-]*$/.test(l) ||
  /^\s*(?:[-*]|\d+\.)\s+(?:[-—:]|\s)*$/.test(l) ||
  /^\s*(?:\*\*)?(?:note|important|tip|reminder|pro tip|key takeaways?|conclusion|summary)(?:\*\*)?\s*[:：]?\s*(?:\*\*)?\s*$/i.test(l);

const leadBold = (line) => (line.match(/^\s*(?:[-*+]|\d+\.)\s+\*\*([^*]+)\*\*/) ?? line.match(/^\s*\*\*([^*]+)\*\*/))?.[1] ?? null;
const wordCount = (s) => s.split(/\s+/).filter(Boolean).length;

// A leading `---` ... `---` region is frontmatter: structured data a build
// parses, not prose. scanText keeps the whole region, delimiters included, out
// of the rewrite and out of the line-drop filters.
function frontmatterSpan(lines) {
  if (lines[0]?.trim() !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") return { start: 0, end: i };
  }
  return null;
}

// scanLine returns { hits, fixedLine } — hits: {line,rule,text,action,fix}
function scanLine(line, lineNo, opts = {}) {
  const hits = [];
  let out = line;
  const skipLeaks = !!opts.memoryTree;

  for (const [rule, re, repl] of SUBS) {
    re.lastIndex = 0;
    for (const m of matches(re, out)) {
      hits.push({ line: lineNo, rule, text: m[0].trim() || m[0], action: "fix", fix: keepCase(m[0], typeof repl === "function" ? repl(m[0].toLowerCase()) : repl) });
    }
    out = out.replace(re, (x) => keepCase(x, repl));
  }

  for (const [rule, re] of DELS) {
    const m = out.match(re);
    if (!m) continue;
    hits.push({ line: lineNo, rule, text: m[0], action: "fix", fix: "(cut sentence)" });
    const [s, e] = sentenceSpan(out, m.index, m.index + m[0].length);
    out = out.slice(0, s) + out.slice(e);
  }

  if (EMOJI_RE.test(out)) {
    EMOJI_RE.lastIndex = 0;
    const m = out.match(EMOJI_RE);
    hits.push({ line: lineNo, rule: "fmt:emoji", text: m.join(""), action: "fix", fix: "(strip)" });
    out = out.replace(EMOJI_RE, "");
  }

  for (const [rule, re] of FLAGS) {
    for (const m of matches(re, out)) hits.push({ line: lineNo, rule, text: m[0].trim(), action: "flag" });
  }

  // The two bold-lead rules split the line's leading bold and never both fire.
  // Colon-terminated means the author is labelling ("**Co-op:**", and even a
  // long label like "**Lower-energy alternative, and honestly the better fit
  // for this trip:**" — the sentence is in the bullet, not the bold), and a
  // short run is a label too. Only an uncolonised run past MAX_LEAD_WORDS is a
  // sentence wearing a label's clothes.
  {
    const lead = (leadBold(out) ?? "").trim();
    if (lead) {
      const isLabel = /[:：]\s*$/.test(lead) || wordCount(lead) <= MAX_LEAD_WORDS;
      hits.push(isLabel
        ? { line: lineNo, rule: "fmt:bold-lead", text: "- **" + lead + "**", action: "flag" }
        : { line: lineNo, rule: "fmt:bold-lead-sentence", text: "**" + lead + "**", action: "flag" });
    }
  }

  // Inside a bot memory tree, note syntax is the point: report nothing about it
  // and rewrite nothing, so --fix cannot edit a memory file's tags or links.
  const kept = skipLeaks ? hits.filter((h) => h.rule !== "leak:agent-note-syntax") : hits;
  if (skipLeaks && hits.length !== kept.length) out = line;

  if (out !== line && out.trim() !== "") {
    out = out.replace(/\s{2,}/g, " ").replace(/\s+([,.;:!?])/g, "$1").replace(/\s+$/, "");
    if (!/^\s/.test(line)) out = out.replace(/^ +/, ""); // no phantom indent on flush-left lines
  }
  if (out !== line && isJunk(out)) out = null; // whole line collapses
  return { hits: kept, fixedLine: out ?? "" , dropped: out === null };
}

// More than two bold spans in one block is emphasis doing nothing, and a bullet
// that runs past a sentence is an essay. Emphasis is a property of the logical
// block because markdown wraps; length is measured per source line, because a
// rule that counts wrapped paragraphs flags how an editor wrapped the text
// rather than how it reads. A bullet long enough to need no wrapping is the one
// that actually reads as an essay.
function blockFlags(block, lineNo) {
  const hits = [];
  const bolds = (block.replace(/`[^`]*`/g, "").match(/\*\*[^*]+\*\*/g) ?? []).length;
  if (bolds > 2) hits.push({ line: lineNo, rule: "fmt:emphasis-inflation", text: `${bolds} bold spans in one block`, action: "flag" });
  return hits;
}

// A bullet past MAX_BULLET_WORDS is an essay; a numbered procedure that happens
// to be thorough is not, so the rule watches unordered bullets only.
const UNORDERED_BULLET = /^\s*[-*+]\s+/;

function blockFlagsForFile(text) {
  const lines = text.split("\n");
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i])) continue;
    const block = [lines[i]];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || new RegExp(BULLET_RE).test(l) || /^#{1,6}\s/.test(l) || /^\s*>/.test(l) || /^\s*\|/.test(l)) break;
      block.push(l);
    }
    hits.push(...blockFlags(block.join(" ").trim(), i + 1));
    for (let k = 0; k < block.length; k++) {
      if (!UNORDERED_BULLET.test(block[k])) continue;
      const n = wordCount(block[k].replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").trim());
      if (n > MAX_BULLET_WORDS) {
        hits.push({ line: i + 1 + k, rule: "fmt:essay-in-a-bullet", text: `${n} words on one bullet line`, action: "flag" });
      }
    }
  }
  return hits;
}

// Table rows are data: a distance table reads "| Jay Peak | 48 mi | a day, not
// an outing |" twenty times and says nothing about how the prose is written.
function countTics(text) {
  let n = 0;
  for (const line of text.split("\n")) {
    if (/^\s*\|/.test(line)) continue;
    // Per line, and on a copy: a shared global regex carries lastIndex between
    // lines, so counting straight off the rule objects silently reports one hit
    // for a file full of them.
    for (const re of ANTITHESIS_RES) {
      n += [...line.matchAll(new RegExp(re.source, re.flags))].length;
    }
  }
  return n;
}

function scanText(text, opts = {}) {
  const lines = text.split("\n");
  const allHits = [];
  const fixed = [];
  let changed = false;
  const inMemory = !!opts.memoryTree;
  const fm = frontmatterSpan(lines);
  for (let i = 0; i < lines.length; i++) {
    // Frontmatter is scanned so a gate still sees the hit, and its fixes are
    // discarded so the rewrite cannot reach the region. Reported, never applied:
    // that is the --fix contract for a file whose only slop is a title.
    const { hits, fixedLine, dropped } = scanLine(lines[i], i + 1, opts);
    if (fm && i >= fm.start && i <= fm.end) {
      // The region is marked so --fix can say what it deliberately left undone;
      // the scan itself stays the same, so a gate still sees every hit here.
      for (const h of hits) h.immutable = true;
      allHits.push(...hits);
      fixed.push(lines[i]);
      continue;
    }
    allHits.push(...hits);
    const f = dropped ? null : fixedLine;
    if (dropped || f !== lines[i]) changed = true;
    fixed.push(f);
  }
  if (!inMemory) allHits.push(...blockFlagsForFile(text));
  allHits.sort((a, b) => a.line - b.line);

  // A label line ("Note:", "**Summary**") survives its own scan because it was
  // never slop; it only becomes junk once the content under it is cut. So the
  // orphan is removed after the pass, and only when the line it introduced is
  // gone — which keeps the pass idempotent.
  //
  // Four things narrow that rule, and each is a line this pass used to eat:
  //   · the region and its delimiters are not slop. The opening `---` is
  //     junk-shaped and becomes deletable the moment the filter sees no line above
  //     it, which is what a per-file filter does when the region is the file's
  //     head. The per-line pass puts the region back verbatim, so each delimiter
  //     reaches here with content above and below and cannot be dropped;
  //   · a thematic break is junk-shaped too, and a heading is content the way a
  //     blank line is not, so a separator that introduces one is not an orphan.
  //     Nine section separators vanished from one README;
  //   · a blank's neighbours are read from the array after the cut. `fixed` has a
  //     hole (null) where a line was cut and the array being filtered does not, so a
  //     source line number and a position in that array are different lines: a hole
  //     read as a blank makes the line above it look stranded. `above` is built from
  //     the kept indices rather than from positions, which is what makes that
  //     distinction impossible to lose;
  //   · adjacency, not blankness, decides an orphan: junk shaped with a blank (or
  //     nothing) on both sides has no content left to introduce. The blank a whole
  //     line cut leaves is the cut's own residue and goes with it, and that is the
  //     one blank whose neighbour below is allowed to be blank too. A rewrite
  //     leaves no residue, so nothing beside one is stranded — which is also why a
  //     second pass over the same file finds nothing to do.
  const keptIdx = fixed.flatMap((l, i) => (l === null ? [] : [i]));
  const after = keptIdx.map((i) => fixed[i]);
  let text2 = after.join("\n");
  // -1 when the line above this one is still there, -2 when it was cut, -3 at the
  // head of the file. Only -2 can strand a blank: a cut is the only thing here that
  // removes a line.
  const above = keptIdx.map((i, k) => (k === 0 ? -3 : keptIdx[k - 1] === i - 1 ? -1 : -2));
  const blank = (arr, i) => i < 0 || i >= arr.length || arr[i] === "";
  const orphan = (l, i, arr) => {
    if (!isJunk(l) || /^[ \t]*-{3,}[ \t]*$/.test(l)) return false;
    if (l === "" && above[i] === -2 && blank(arr, i + 1)) return true;
    return blank(arr, i - 1) && blank(arr, i + 1);
  };
  const text3 = after.filter((l, i, arr) => !orphan(l, i, arr)).join("\n");
  text2 = text3.replace(/\n{3,}/g, "\n\n");
  if (text.endsWith("\n") && !text2.endsWith("\n")) text2 += "\n";
  const tics = countTics(text);
  if (tics > ANTITHESIS_THRESHOLD) {
    allHits.push({ line: 0, rule: "fmt:antithesis-tic", text: `${tics} × "X, not Y" in this file (threshold ${ANTITHESIS_THRESHOLD})`, action: "flag", fileLevel: true });
  }
  return { hits: allHits, fixed: changed ? text2 : null };
}

// ---- file discovery ------------------------------------------------------

function walk(dir, extRe, acc) {
  let ents;
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith(".") && e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p, extRe, acc); }
    else if (extRe.test(e.name)) acc.push(p);
  }
}

function git(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").map((s) => s.trim()).filter(Boolean);
  } catch { return null; }
}

function discover(pos, flags) {
  const extRe = flags.code ? new RegExp(`\\.(?:${TEXT_SRC}|${CODE_SRC})$`, "i") : new RegExp(`\\.(?:${TEXT_SRC})$`, "i");
  if (pos.length) {
    const out = [];
    for (const p of pos) {
      let st;
      try { st = statSync(p); } catch { fail(`no such path: ${p}`); }
      if (st.isDirectory()) walk(p, extRe, out);
      else out.push(p); // explicit files always scanned
    }
    return out;
  }
  if (git(["rev-parse", "--show-toplevel"]) === null) {
    const out = []; walk(".", extRe, out); return out;
  }
  let files;
  if (flags.all) files = git(["ls-files"]);
  else files = [...(git(["diff", "--name-only", "HEAD"]) ?? []), ...(git(["ls-files", "--others", "--exclude-standard"]) ?? [])];
  if (files === null) fail("git failed");
  return files.filter((f) => { try { return extRe.test(f) && statSync(f).isFile(); } catch { return false; } });
}

// ---- run -----------------------------------------------------------------

export function register(_ctx) {
  return {
    name: "slop",
    desc: "catch and repair LLM slop in prose (scan, --fix)",
    skills: [{ name: "f-slop", path: path.join(here, "SKILL.md") }],
    run: (argv, _args) => {
      const { flags, pos } = parseArgv(Array.isArray(argv) ? argv : []);
      if (flags.help) { process.stdout.write(USAGE); return; }
      if (flags.rules) {
        const seen = new Set();
        const emit = (r, kind) => { if (!seen.has(r)) { seen.add(r); process.stdout.write(r + "\t" + kind + "\n"); } };
        for (const [r] of SUBS) emit(r, "fix");
        for (const [r] of DELS) emit(r, "fix");
        process.stdout.write("fmt:emoji\tfix\n");
        for (const [r] of FLAGS) emit(r, "flag");
        // The four formatting rules below are properties of a block or of the
        // line's leading bold, so they are not entries in FLAGS; list them here
        // or `--rules` lies about what the scan does.
        for (const r of ["fmt:bold-lead", "fmt:bold-lead-sentence", "fmt:emphasis-inflation", "fmt:essay-in-a-bullet", "fmt:antithesis-tic"]) process.stdout.write(r + "\tflag\n");
        return;
      }
      const max = Number(flags.max ?? 25);
      if (!Number.isInteger(max) || max < 1) fail("--max must be a positive integer");

      const stdin = pos.length === 1 && pos[0] === "-";
      if (stdin && flags.fix) fail("--fix cannot rewrite stdin");

      const targets = stdin ? [{ name: "<stdin>", text: readFileSync(0, "utf8") }]
        : discover(pos, flags).map((f) => {
            try {
              if (statSync(f).size > MAX_BYTES) return null;
              const t = readFileSync(f, "utf8");
              if (t.includes("\0")) return null; // binary
              return { name: f, text: t };
            } catch { return null; }
          }).filter(Boolean);

      if (!targets.length) {
        process.stdout.write("no text files to scan (pass paths, --all, or stage changes)\n");
        return;
      }

      const results = targets.map((t) => {
        const memoryTree = MEMORY_TREE.test(path.resolve(t.name));
        const { hits, fixed } = scanText(t.text, { memoryTree });
        if (flags.fix && fixed !== null && t.name !== "<stdin>") {
          writeFileSync(t.name, fixed);
        }
        return { name: t.name, hits, fixed: flags.fix ? fixed !== null : false };
      });

      const total = results.reduce((n, r) => n + r.hits.length, 0);
      const fixable = results.reduce((n, r) => n + r.hits.filter((h) => h.action === "fix").length, 0);
      // One partition of every hit, so the summary adds up by construction:
      // `applied` is what the run wrote, `immutable` is what it may never write,
      // `flagged` is what a human decides. A scan run applies nothing, so the
      // applied bucket is empty by definition there.
      const applied = (r) => (r.fixed ? r.hits.filter((h) => h.action === "fix" && !h.immutable).length : 0);
      const immutable = (r) => (flags.fix ? r.hits.filter((h) => h.action === "fix" && h.immutable).length : 0);
      const flagged = (r) => (r.fixed ? r.hits.filter((h) => h.action === "flag").length : r.hits.filter((h) => !h.immutable).length);
      const sum = (fn) => results.reduce((n, r) => n + fn(r), 0);
      const nApplied = sum(applied), nImmutable = sum(immutable), nFlagged = sum(flagged);
      // A file the run did not write, with hits it refused to rewrite: the
      // "(fixed)" mark would claim a repair that never happened.
      const untouchedButRefused = (r) => !r.fixed && r.hits.some((h) => h.immutable && h.action === "fix");

      if (flags.json) {
        process.stdout.write(JSON.stringify(results.filter((r) => r.hits.length), null, 1) + "\n");
      } else {
        for (const r of results) {
          if (!r.hits.length) continue;
          process.stdout.write(r.name + (r.fixed ? "  (fixed)" : flags.fix && untouchedButRefused(r) ? "  (frontmatter: not rewritten)" : "") + "\n");
          for (const h of r.hits.slice(0, max)) {
            const t = h.text.length > 50 ? h.text.slice(0, 47) + "…" : h.text;
            const where = h.fileLevel ? "  -" : String(h.line).padStart(4);
            process.stdout.write(`  ${where}  ${h.rule}  "${t}"${h.action === "fix" ? (flags.fix && !r.name.startsWith("<stdin>") ? "" : "  → " + h.fix) : ""}\n`);
          }
          if (r.hits.length > max) process.stdout.write(`       +${r.hits.length - max} more\n`);
        }
        if (!total) process.stdout.write("clean — no slop in " + targets.length + " file" + (targets.length === 1 ? "" : "s") + "\n");
        else if (flags.fix) {
          process.stdout.write(`${total} hits · ${nApplied} fixed · ${nFlagged} flag-only left${nImmutable ? ` · ${nImmutable} in frontmatter (not rewritten)` : ""}\n`);
        } else {
          process.stdout.write(`${total} hits in ${results.filter((r) => r.hits.length).length} file${results.filter((r) => r.hits.length).length === 1 ? "" : "s"} · ${fixable} fixable (--fix)\n`);
        }
      }

      // A hit inside the immutable region is one the run could not act on, so it
      // keeps the exit code at 1: --fix must not report a clean sweep over prose
      // a human still has to look at.
      const remaining = flags.fix ? nFlagged + nImmutable : total;
      process.exit(remaining > 0 ? 1 : 0);
    },
  };
}
// Test seam: the rules are data, so a test can assert a regex matches the
// sentence that motivated it without spawning the CLI per case.
export const RULES = { SUBS, DELS, FLAGS, scanText, ANTITHESIS_RES, MEMORY_TREE, MAX_LEAD_WORDS, MAX_BULLET_WORDS, ANTITHESIS_THRESHOLD };
export const blockLevelHits = blockFlagsForFile;

export default { register };
