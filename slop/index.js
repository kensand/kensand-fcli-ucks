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
// SEVERITY. Every hit carries a measurement in [0, 1], not a boolean. A rule
// either fixes a constant (every deterministic rewrite is 1.0 — "a hard one",
// applied as it always was) or measures the hit: an essay bullet scales with
// its word count past the limit, a source comment block with its line count
// (3 lines warning 0.63, 6+ lines error 1.0), the antithesis
// tic with the count past its file threshold, an emphasis pile with the number
// of bold spans, and the
// lexicon rules with how strongly the word reads as slop (pomp 0.5, hype 0.35,
// an adverb like "honestly" 0.25). Two thresholds classify a hit:
//   severity >= failAt  -> error   (fails the run, exit 1 — as any hit did)
//   severity >= warnAt  -> warning (printed, does not by itself fail the exit)
//   below warnAt        -> info    (printed by default; hidden with --quiet-info)
// Both thresholds are configurable: --warn-at / --fail-at, SLOP_WARN_AT /
// SLOP_FAIL_AT, or `slop: { warnAt, failAt }` in f.config.json (project walk-up,
// then ~/.f/f.config.json), flag > env > config > default (0.3 / 0.7).
// --strict makes warnings fail too. --fix applies only a hit whose action is
// fix AND whose severity is >= failAt: a deterministic rewrite is 1.0 and so
// always applies, while a measured fix would wait for a lower failAt.
//
// Commands:
//   f slop [paths...]     scan files/dirs; no paths = changed text files
//                         in the current git repo (diff HEAD + untracked)
//   f slop -              scan stdin
//   f slop --fix ...      apply deterministic fixes in place
// Options:
//   --all             scan the whole repo (git ls-files), not just changed files
//   --code            also scan source files (comments count as prose too), and
//                     flag comment blocks of 3+ lines (fmt:multiline-comment)
//   --json            machine-readable output (hits carry `severity`)
//   --max n           cap printed hits per file (default 25)
//   --warn-at t       warn threshold, 0..1 (default 0.3)
//   --fail-at t       error threshold, 0..1 (default 0.7)
//   --strict          warnings fail the run (exit 1)
//   --quiet-info      hide hits below warnAt
//   --rules           list rule names, action (fix|flag) and severity range
//   -h, --help        usage
// Exit: 0 clean / warnings only · 1 error found (or remaining after --fix) · 2 usage

// Gate modes (the hook and CI): --staged scans the staged files whole; --diff [base]
// judges only the lines a change ADDS (base: arg/--base, event payload, origin/HEAD).

import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const uckRoot = path.dirname(here); // the kensand-fcli-ucks checkout holding slop/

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

// ---- severity ------------------------------------------------------------
// Every rule emits a measurement in [0, 1]. A fix is a hard one (1.0) and
// behaves exactly as it always did; a flag is measured, so the gate the two
// thresholds draw can tell a strong tell from a mild one.

const DEFAULT_WARN_AT = 0.3;
const DEFAULT_FAIL_AT = 0.7;

// How strongly a flagged word reads as slop. The lexicon is what a human
// worries about first (pomp, hype) and a discourse adverb ("honestly") is the
// mildest thing in the list, so the bands sit below the 0.7 error default:
// a single flagged word is a warning; a file that has stacked them tips over.
const SEVERITY_BY_FAMILY = {
  pomp: 0.5,
  hype: 0.35,
  leak: 0.5,
  chat: 0.9,
  narration: 0.5,
  fmt: 0.5,
  vocab: 0.5,
  filler: 0.5,
  intensity: 0.5,
};
// Per-rule overrides where the family band is wrong: the two epistemic adverbs
// are noise, not a claim, and a plain bold label is how markdown bullets are
// normally written.
const SEVERITY_BY_RULE = {
  "narration:first-person-epistemic": 0.25, // the flag half: honestly / frankly / to be straight
  "fmt:bold-lead": 0.2,
  // A one- or two-line comment is a note, not a lecture: the band sits below
  // warn-at, so --rules shows a ramp whose first rung (3 lines) is the warning.
  "fmt:multiline-comment": 0.17,
  "fmt:sequential-inline-comments": 0.17, // quiet band: --rules floor, ramp is inlineCommentSeverity
  "fmt:long-comment-line": 0.17, // quiet band: --rules floor, ramp is longCommentSeverity
};

function severityOf(rule) {
  if (SEVERITY_BY_RULE[rule] !== undefined) return SEVERITY_BY_RULE[rule];
  const family = rule.slice(0, rule.indexOf(":"));
  return SEVERITY_BY_FAMILY[family] ?? 0.5;
}

// Measured curves. Each rises from `floor` at its trigger to 1.0 at `span` past
// it, so a hit just over the line is a warning and a gross one is an error.
const ramp = (over, floor, span) => Math.min(1, Math.max(0, floor + (1 - floor) * (over / span)));

// A bullet past the limit: 91 words is barely an essay (0.50), 1.0 at four
// times the limit (the corpus's 188-word firewood bullet scores 0.68, still a
// warning; the error line is 193 words).
const essaySeverity = (words) => words <= MAX_BULLET_WORDS ? 0 : ramp(words - MAX_BULLET_WORDS, 0.5, MAX_BULLET_WORDS * 3);
// A block with n>2 bold spans: 3 is a warning, 5 an error, 1.0 at 6.
const emphasisSeverity = (bolds) => bolds <= 2 ? 0 : ramp(bolds - 2, 0.5, 4);
// The antithesis tic past its file threshold: 7 is a warning, 11+ an error.
const antithesisSeverity = (n) => n <= ANTITHESIS_THRESHOLD ? 0 : ramp(n - ANTITHESIS_THRESHOLD, 0.5, ANTITHESIS_THRESHOLD);
// A bolded sentence: 9 words is a warning, 1.0 at three times the limit (27).
const leadSentenceSeverity = (words) => words <= MAX_LEAD_WORDS ? 0 : ramp(words - MAX_LEAD_WORDS, 0.5, MAX_LEAD_WORDS * 2);
// A comment block: 1-2 lines is a note (no hit at all), 3 lines a warning
// (0.625), 6+ lines an error (1.0). The ramp runs from the 3-line trigger with
// floor 0.5 over a span of 4: 3 -> 0.625, 4 -> 0.75, 5 -> 0.875, 6 -> 1.0.
// MAX_COMMENT_LINES is the largest block that still produces no hit.
// SEVERITY_BY_RULE's 0.17 is that quiet band, so --rules prints 0.17..1 (a
// --rules floor, not a score any hit carries).
const MAX_COMMENT_LINES = 2;
const multilineCommentSeverity = (lines) => lines <= MAX_COMMENT_LINES ? 0 : ramp(lines - MAX_COMMENT_LINES, 0.5, 4);
// Inline-comment runs use the same curve: 3 lines 0.625 warning, 6+ lines 1.0 error, 1-2 silent.
// MAX_INLINE_RUN is the largest run that still produces no hit; 0.17 is the --rules floor.
const MAX_INLINE_RUN = 2;
const inlineCommentSeverity = (lines) => lines <= MAX_INLINE_RUN ? 0 : ramp(lines - MAX_INLINE_RUN, 0.5, 4);
// A comment line past MAX_COMMENT_CHARS of text is a reflowed block in one line:
// 121 -> 0.50 warning, 2x -> 0.75, 3x -> 1.0. 0.17 is the quiet --rules floor.
const MAX_COMMENT_CHARS = 120;
const longCommentSeverity = (len) => len <= MAX_COMMENT_CHARS ? 0 : ramp(len - MAX_COMMENT_CHARS, 0.5, MAX_COMMENT_CHARS * 2);

function classify(severity, th) {
  if (severity >= th.failAt) return "error";
  if (severity >= th.warnAt) return "warning";
  return "info";
}

// ---- config ---------------------------------------------------------------

function fail(msg, code = 2) {
  process.stderr.write("f slop: " + msg + "\n");
  process.exit(code);
}

const USAGE =
  "f slop — catch and repair LLM slop\n" +
  "  f slop [paths...]   scan files/dirs (no paths: git-changed text files)\n" +
  "  f slop -            scan stdin\n" +
  "  f slop --fix [paths]  apply deterministic rewrites in place\n" +
  "  f slop --staged [--code]  gate the staged text files whole, as staged\n" +
  "  f slop --diff [base] [--code]  gate only the lines a change ADDS\n" +
  "                              (base: arg or --base, else the CI event payload\n" +
  "                              (FORGEJO_EVENT_PATH / GITHUB_EVENT_PATH), else\n" +
  "                              origin/HEAD|origin/main|origin/master merge-base)\n" +
  "  options: --all  --code  --json  --max n  --rules  -h  --base ref  --uck dir\n" +
  "           --warn-at t  (default 0.3)  --fail-at t  (default 0.7)  [0..1]\n" +
  "           --strict  (warnings fail too)  --quiet-info (hide hits below warn-at)\n" +
  "  thresholds: --warn-at/--fail-at > SLOP_WARN_AT/SLOP_FAIL_AT >\n" +
  "              slop:{warnAt,failAt} in f.config.json (project walk-up, ~/.f) > default\n" +
  "  severity: every hit carries 0..1; fixes are 1.0; flagged rules measure:\n" +
  "            essay-in-a-bullet 0.5..1 by word count, antithesis-tic 0.5..1 by\n" +
  "            count, emphasis-inflation 0.5..1 by bold spans, bold-lead-sentence\n" +
  "            0.5..1 by words, multiline-comment and sequential-inline-comments\n" +
  "            0.5..1 by run lines (3 = 0.625, 6+ = 1.0), long-comment-line\n" +
  "            0.5..1 by comment-text characters (121 = 0.50, 2x = 0.75, 3x = 1.0),\n" +
  "            lexicon words by family (pomp .5, hype .35, …)\n" +
  "  verdict:  >= fail-at = error (exit 1) · >= warn-at = warning · below = info\n" +
  "  gate:  --diff exits 1 when an ADDED line carries an error hit; --staged exits\n" +
  "         1 when a staged file carries one; both are 2 on a broken base or usage.\n" +
  "         fmt:multiline-comment and fmt:sequential-inline-comments count when\n" +
  "         any line of the block or run is added, and fmt:long-comment-line when\n" +
  "         its own line is added; a fileLevel hit\n" +
  "         (fmt:antithesis-tic) only for a NEW file. --uck <checkout>\n" +
  "         names the checkout whose scanner --diff runs (default: this uck).\n" +
  "  hook:  SLOP_SKIP=1 skips the hook; SLOP_CMD overrides the runner (the hook\n" +
  "         stays a 5-line `f slop --staged` call; this uck does not read them)\n" +
  "  fixable: phrase subs (em-dashes→' - ', belt-and-braces→redundant, …),\n" +
  "           chatbot-residue and narration sentence cuts, decorative emoji (all 1.0)\n" +
  "  flag-only: hype vocab (seamless, 'final boss', …), verification and\n" +
  "             decision theatre, meta-lessons, agent-note syntax leaks,\n" +
  "             bold-lead bullets, emphasis inflation, essays in bullets,\n" +
  "             the ', not X' tic (once per file, past a threshold),\n" +
  "             multiline comments in --code source files (3 lines 0.63 warning,\n" +
  "             6+ lines 1.00 error), sequential inline comments in --code\n" +
  "             source files (3 consecutive lines 0.63 warning, 6+ 1.00 error),\n" +
  "             comment lines over 120 characters of text (121 = 0.50 warning,\n" +
  "             3x = 1.00 error; URLs and `code spans` excluded, --code only)\n" +
  "  --fix applies only action=fix hits with severity >= fail-at\n" +
  "  skipped:  leak rule is silent under a bot/agent memory tree\n" +
  "  exit: 0 clean/warnings-only · 1 error (or remaining after --fix) · 2 usage error\n";

// f.config.json convention in this bucket: project walk-up from cwd (8 levels),
// then the global ~/.f/f.config.json. A malformed file is ignored, not fatal.
function configThresholds() {
  const read = (p) => {
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
  };
  const from = (d) => (d && d.slop && typeof d.slop === "object" ? d.slop : null);
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const s = from(read(path.join(dir, "f.config.json")));
    if (s) return s;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return from(read(path.join(process.env.HOME ?? "", ".f", "f.config.json"))) ?? {};
}

function parseThreshold(raw, name) {
  const n = Number(raw);
  if (raw === null || raw === undefined || raw === "" || !Number.isFinite(n) || n < 0 || n > 1) {
    fail(`${name} must be a number in [0, 1], got ${JSON.stringify(raw)}`);
  }
  return n;
}

// Resolution order is flag > env > config > default, each level validated, and
// a warn threshold above the fail threshold is refused rather than silently
// giving every warning the error verdict.
function resolveThresholds(flags) {
  const cfg = configThresholds();
  const pick = (flagName, envName, cfgKey, def) => {
    if (flags[flagName] !== undefined) return parseThreshold(flags[flagName], `--${flagName}`);
    if (process.env[envName] !== undefined && process.env[envName] !== "") return parseThreshold(process.env[envName], envName);
    if (cfg[cfgKey] !== undefined) return parseThreshold(cfg[cfgKey], `slop.${cfgKey}`);
    return def;
  };
  const warnAt = pick("warn-at", "SLOP_WARN_AT", "warnAt", DEFAULT_WARN_AT);
  const failAt = pick("fail-at", "SLOP_FAIL_AT", "failAt", DEFAULT_FAIL_AT);
  if (warnAt > failAt) fail(`--warn-at (${warnAt}) must not exceed --fail-at (${failAt})`);
  return { warnAt, failAt };
}

function parseArgv(argv) {
  const flags = {}, pos = [];
  // --staged (alias --cached) and --diff are the gate modes: the pre-commit hook
  // and CI call them instead of piping a `git diff` list into the scanner.
  const bools = new Set(["fix", "all", "code", "json", "rules", "help", "h", "strict", "quiet-info", "staged", "cached"]);
  // Value flags: the ones the gate and the thresholds take. Kept in one list so a
  // misspelt `--base`/`--uck` is a usage error, not a filename silently scanned.
  const valued = new Set(["max", "warn-at", "fail-at", "base", "uck"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { flags.help = true; continue; }
    if (a.startsWith("--")) {
      const k = a.slice(2);
      // --diff takes an OPTIONAL base: a bare `--diff` is the CI form (the base
      // comes from the event payload or origin/HEAD), `--diff <base>` / `--diff=<base>`
      // names it. A following token that is itself a flag is not a base.
      if (k === "diff") {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) { flags.diff = argv[++i]; } else flags.diff = true;
        continue;
      }
      const eq = k.indexOf("=");
      if (eq > 0) {
        const name = k.slice(0, eq);
        if (!valued.has(name)) fail(`unknown argument: --${name}`);
        flags[name] = k.slice(eq + 1);
        continue;
      }
      if (bools.has(k)) { flags[k] = true; continue; }
      if (valued.has(k)) {
        if (i + 1 >= argv.length) fail(`--${k} needs a value`);
        flags[k] = argv[++i];
        continue;
      }
      fail(`unknown argument: ${a}`);
    } else pos.push(a);
  }
  if (flags.cached) flags.staged = true;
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

  // Deterministic rewrites are "a hard one": severity 1.0, applied as before.
  for (const [rule, re, repl] of SUBS) {
    re.lastIndex = 0;
    for (const m of matches(re, out)) {
      hits.push({ line: lineNo, rule, text: m[0].trim() || m[0], action: "fix", severity: 1, fix: keepCase(m[0], typeof repl === "function" ? repl(m[0].toLowerCase()) : repl) });
    }
    out = out.replace(re, (x) => keepCase(x, repl));
  }

  for (const [rule, re] of DELS) {
    const m = out.match(re);
    if (!m) continue;
    hits.push({ line: lineNo, rule, text: m[0], action: "fix", severity: 1, fix: "(cut sentence)" });
    const [s, e] = sentenceSpan(out, m.index, m.index + m[0].length);
    out = out.slice(0, s) + out.slice(e);
  }

  if (EMOJI_RE.test(out)) {
    EMOJI_RE.lastIndex = 0;
    const m = out.match(EMOJI_RE);
    hits.push({ line: lineNo, rule: "fmt:emoji", text: m.join(""), action: "fix", severity: 1, fix: "(strip)" });
    out = out.replace(EMOJI_RE, "");
  }

  for (const [rule, re] of FLAGS) {
    // A flag carries a severity and never a `fix`: it is action "flag", so the
    // report prints no arrow and --fix never touches it.
    for (const m of matches(re, out)) hits.push({ line: lineNo, rule, text: m[0].trim(), action: "flag", severity: severityOf(rule) });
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
      const n = wordCount(lead);
      const isLabel = /[:：]\s*$/.test(lead) || n <= MAX_LEAD_WORDS;
      hits.push(isLabel
        ? { line: lineNo, rule: "fmt:bold-lead", text: "- **" + lead + "**", action: "flag", severity: severityOf("fmt:bold-lead") }
        : { line: lineNo, rule: "fmt:bold-lead-sentence", text: "**" + lead + "**", action: "flag", severity: leadSentenceSeverity(n) });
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
  if (bolds > 2) hits.push({ line: lineNo, rule: "fmt:emphasis-inflation", text: `${bolds} bold spans in one block`, action: "flag", severity: emphasisSeverity(bolds) });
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
        hits.push({ line: i + 1 + k, rule: "fmt:essay-in-a-bullet", text: `${n} words on one bullet line`, action: "flag", severity: essaySeverity(n) });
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
  if (!inMemory && opts.code) {
    allHits.push(...commentFlagsForFile(text, opts.file));
    allHits.push(...inlineCommentFlagsForFile(text, opts.file));
    allHits.push(...commentLengthFlagsForFile(text, opts.file));
  }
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
    allHits.push({ line: 0, rule: "fmt:antithesis-tic", text: `${tics} × "X, not Y" in this file (threshold ${ANTITHESIS_THRESHOLD})`, action: "flag", severity: antithesisSeverity(tics), fileLevel: true });
  }
  return { hits: allHits, fixed: changed ? text2 : null };
}

// ---- source comments (--code) -------------------------------------------
//
// A comment block is a stack of comment-only lines: `//` runs for js/ts/go/rs/c,
// `#` runs for py/sh/zsh/rb/yaml, or a `/* ... */` (/`<!-- ... -->`) block. A
// comment-run is often a road map or a license header nobody reads twice, and
// its length is the tell: it is measured in *lines*, not words, because a
// comment block is written one line at a time. One or two lines is a note (no
// hit), three a warning (0.625), six or more an error (1.0); see
// multilineCommentSeverity. It runs only under `--code`, so prose files never
// hear about it.
//
// Comment *content* is left to the normal scanText pass (the FLAGS and SUBS
// rules already look at every line, comment or not); this rule adds exactly one
// hit per run, at the run's first line.

const COMMENT_STYLES = {
  slash: { line: /^\s*\/\//, blockOpen: /^\s*\/\*/, blockClose: /\*\/\s*$/ },
  hash: { line: /^\s*#/, blockOpen: null, blockClose: null },
  html: { line: /^\s*<!--/, blockOpen: /^\s*<!--/, blockClose: /-->\s*$/ },
};

function commentStyleFor(file) {
  const ext = path.extname(file || "").toLowerCase();
  if (ext === ".py" || ext === ".sh" || ext === ".zsh" || ext === ".rb" || ext === ".yaml" || ext === ".yml") return COMMENT_STYLES.hash;
  if (ext === ".js" || ext === ".ts" || ext === ".tsx" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs" || ext === ".go" || ext === ".rs" || ext === ".c" || ext === ".h") return COMMENT_STYLES.slash;
  return null;
}

// Trailing comment markers: `//` and `#` after code, whitespace required, so a URL is not one.
const INLINE_MARKER = { slash: /\S\s+\/\/\s*\S/, hash: /\S\s+#\s*\S/ };
const inlineMarkerFor = (style) => style === COMMENT_STYLES.slash ? INLINE_MARKER.slash : style === COMMENT_STYLES.hash ? INLINE_MARKER.hash : null;

// Maximal runs (1-based line numbers) of consecutive lines that each carry
// code AND a trailing comment; a blank or plain code line breaks the run.
function inlineCommentRuns(text, style) {
  const marker = inlineMarkerFor(style);
  if (!marker) return [];
  const lines = text.split("\n");
  const runs = [];
  let run = null;
  const flush = () => { if (run && run.lines.length >= 2) runs.push(run); run = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const isCommentOnly = style.line.test(l) || (style.blockOpen !== null && style.blockOpen.test(l));
    if (!isCommentOnly && marker.test(l)) { if (!run) run = { lines: [] }; run.lines.push(i + 1); continue; }
    flush();
  }
  flush();
  return runs;
}

// One fmt:sequential-inline-comments hit per run longer than MAX_INLINE_RUN.
function inlineCommentFlagsForFile(text, file) {
  const style = commentStyleFor(file);
  if (!style) return [];
  const hits = [];
  for (const r of inlineCommentRuns(text, style)) {
    const n = r.lines.length;
    if (n <= MAX_INLINE_RUN) continue;
    hits.push({
      line: r.lines[0],
      rule: "fmt:sequential-inline-comments",
      text: `${n}-line inline-comment run`,
      action: "flag",
      severity: inlineCommentSeverity(n),
    });
  }
  return hits;
}

// Line ranges (1-based) of maximal comment-only runs of 2+ lines. A single-line
// block is not a run; a `/*` inside a string (glob "**/*.ts") is not a comment.
function commentRuns(text, style) {
  const lines = text.split("\n");
  const runs = [];
  let run = null;
  const flush = () => { if (run && run.lines.length >= 2) runs.push(run); run = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (run && run.block) {
      run.lines.push(i + 1);
      if (style.blockClose.test(l)) { run.block = false; flush(); }
      continue;
    }
    if (style.blockOpen && style.blockOpen.test(l) && !style.blockClose.test(l)) {
      run = { lines: [i + 1], block: true };
      continue;
    }
    if (style.line.test(l)) {
      if (!run) run = { lines: [] };
      run.lines.push(i + 1);
      continue;
    }
    flush();
  }
  flush();
  return runs;
}

// One fmt:multiline-comment hit per comment run longer than MAX_COMMENT_LINES.
function commentFlagsForFile(text, file) {
  const style = commentStyleFor(file);
  if (!style) return [];
  const hits = [];
  for (const r of commentRuns(text, style)) {
    const n = r.lines.length;
    if (n <= MAX_COMMENT_LINES) continue;
    hits.push({
      line: r.lines[0],
      rule: "fmt:multiline-comment",
      text: `${n}-line comment block`,
      action: "flag",
      severity: multilineCommentSeverity(n),
    });
  }
  return hits;
}

// ---- comment length (--code) ---------------------------------------------
// fmt:long-comment-line: each comment line's own text vs MAX_COMMENT_CHARS.
function trailingCommentStart(l) {
  let q = ""; // the open quote char, or "" outside a literal
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (q) {
      if (c === "\\") { i++; continue; }
      if (c === q) q = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { q = c; continue; }
    if (c === "/" && l[i + 1] === "/" && i > 0 && /\s/.test(l[i - 1])) return i;
  }
  return -1;
}

// Same idea for a hash-style line (`#` outside quotes, after whitespace).
function trailingHashStart(l) {
  let q = "";
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (q) {
      if (c === "\\") { i++; continue; }
      if (c === q) q = "";
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "#" && i > 0 && /\s/.test(l[i - 1])) return i;
  }
  return -1;
}

function commentTexts(text, style) {
  const lines = text.split("\n");
  const out = [];
  const slash = style === COMMENT_STYLES.slash;
  const hash = style === COMMENT_STYLES.hash;
  const html = style === COMMENT_STYLES.html;
  let inBlock = false; // inside a /* ... */ (or <!-- -->) block spanning lines
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let body = null;
    if (html) {
      // <!-- ... --> may be one line or span several; text is what sits between.
      if (inBlock) {
        body = l.replace(/-->\s*$/, "");
        if (/-->\s*$/.test(l)) inBlock = false;
      } else if (/^\s*<!--/.test(l)) {
        body = l.replace(/^\s*<!--\s?/, "").replace(/\s?-->\s*$/, "");
        inBlock = !/-->\s*$/.test(l);
      }
    } else if (slash) {
      const lineLead = /^\s*\/\/(.*)$/.exec(l);
      if (lineLead) {
        body = lineLead[1];
      } else if (inBlock) {
        // continuation line of a /* ... */ block: strip a leading `*` gutter.
        body = l.replace(/^\s*\*?\s?/, "").replace(/\s*\*\/\s*$/, "");
        if (/\*\/\s*$/.test(l)) inBlock = false;
      } else if (/^\s*\/\*/.test(l)) {
        body = l.replace(/^\s*\/\*+\s?/, "").replace(/\s*\*\/\s*$/, "");
        inBlock = !/\*\/\s*$/.test(l);
      } else {
        const at = trailingCommentStart(l);
        if (at !== -1) body = l.slice(at + 2).replace(/^\s?/, "");
      }
    } else if (hash) {
      const m = /^\s*#(.*)$/.exec(l);
      if (m) body = m[1];
      else {
        const at = trailingHashStart(l);
        if (at !== -1) body = l.slice(at + 1).replace(/^\s?/, "");
      }
    }
    out.push(body === null ? null : body);
  }
  return out;
}

// Strip what must not count toward a comment line's length: URLs, `code` spans
// and a link target. A long line that is one URL is not a run-on.
function measuredCommentLength(body) {
  const stripped = body
    .replace(/`[^`]*`/g, "")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/\b(?:https?|ftp):\/\/\S+/gi, "");
  return stripped.trim().length;
}

// One fmt:long-comment-line hit per comment line whose measured text is over
// MAX_COMMENT_CHARS. The hit is reported at that line; the text names the length.
function commentLengthFlagsForFile(text, file) {
  const style = commentStyleFor(file);
  if (!style) return [];
  const hits = [];
  const bodies = commentTexts(text, style);
  for (let i = 0; i < bodies.length; i++) {
    if (bodies[i] === null) continue;
    const len = measuredCommentLength(bodies[i]);
    if (len <= MAX_COMMENT_CHARS) continue;
    hits.push({
      line: i + 1,
      rule: "fmt:long-comment-line",
      text: `${len}-char comment line`,
      action: "flag",
      severity: longCommentSeverity(len),
    });
  }
  return hits;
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
// The gate's flavour of git: quotepath off (a non-ASCII path is reported as-
// is, not C-quoted), no trimming (a diff's structure lives in its leading
// space), a 64 MiB buffer, and a THROW on failure so a caller can decide.
function gitRaw(args) {
  return execFileSync("git", ["-c", "core.quotepath=off", ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  });
}
const gitTrim = (args) => gitRaw(args).trim();

function extReFor(flags) {
  return flags.code ? new RegExp(`\\.(?:${TEXT_SRC}|${CODE_SRC})$`, "i") : new RegExp(`\\.(?:${TEXT_SRC})$`, "i");
}

function discover(pos, flags) {
  const extRe = extReFor(flags);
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
  // --staged is the hook's operand: the index list, not HEAD and not the
  // worktree. `git add` decides what is in scope; an unstaged edit is not judged.
  if (flags.staged) files = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]) ?? [];
  else if (flags.all) files = git(["ls-files"]);
  else files = [...(git(["diff", "--name-only", "HEAD"]) ?? []), ...(git(["ls-files", "--others", "--exclude-standard"]) ?? [])];
  if (files === null) fail("git failed");
  // --staged takes the staged paths as-is: the index names a path whose worktree
  // copy can differ, and the hook always scanned what was staged. A plain walk
  // still drops a listed path that is gone from disk.
  if (flags.staged) return files.filter((f) => extRe.test(f));
  return files.filter((f) => { try { return extRe.test(f) && statSync(f).isFile(); } catch { return false; } });
}

// ---- gate: --diff / --staged ----------------------------------------------
// The gate six repos carried as a verbatim 270-line tools/slop-gate.mjs plus a
// 63-line .githooks/pre-commit; it belongs to the scanner, not a copy per repo.

// --diff keeps only hits on the lines a change ADDS (so a tree that already
// carries error-level hits on main still passes a clean PR). --staged scans the
// whole staged file the way the hook always did. Exit: 0 clean, 1 error hit, 2 usage.

// The ref judged against: --base wins, then the CI payload in FORGEJO_EVENT_PATH
// or GITHUB_EVENT_PATH (pull_request nests base.sha, a push carries before),
// then origin/HEAD|origin/main|origin/master. An all-zero sha is skipped.
function resolveBase(baseFlag) {
  if (baseFlag) return baseFlag;
  for (const envName of ["FORGEJO_EVENT_PATH", "GITHUB_EVENT_PATH"]) {
    const evPath = process.env[envName];
    if (!evPath || !existsSync(evPath)) continue;
    let ev;
    try { ev = JSON.parse(readFileSync(evPath, "utf8")); } catch { continue; }
    const pr = ev && typeof ev.pull_request === "object" && ev.pull_request ? ev.pull_request : {};
    const b = pr.base && typeof pr.base === "object" ? pr.base.sha : null;
    for (const cand of [b, ev && ev.before, ev && ev.base_sha]) {
      if (typeof cand === "string" && cand.trim() && !/^0+$/.test(cand.trim())) return cand.trim();
    }
  }
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    const sha = git(["rev-parse", "--verify", ref + "^{commit}"]);
    if (sha && sha[0]) return sha[0];
  }
  fail("no base ref to diff against (pass --base <ref> or --diff <ref>)");
}

// The merge-base between the base ref and HEAD. A shallow checkout may lack the
// base object: fetch it once and retry, loudly - a gate on the wrong base is
// worse than a red.
function mergeBaseOf(base) {
  const mb = git(["merge-base", base, "HEAD"]);
  if (mb && mb[0]) return mb[0];
  let fetched;
  try {
    fetched = gitRaw(["fetch", "--quiet", "--no-tags", "origin", base]).trim().split("\n").filter(Boolean);
  } catch (e) {
    fail(`cannot resolve a merge-base between ${base} and HEAD: ${String(e.message).split("\n")[0]}`);
  }
  const mb2 = git(["merge-base", (fetched && fetched[0]) || "FETCH_HEAD", "HEAD"]);
  if (mb2 && mb2[0]) return mb2[0];
  fail(`cannot resolve a merge-base between ${base} and HEAD`);
}

// Files the diff adds, copies or modifies (deletions are not scanned), filtered
// by the same extension lists the scanner uses. The merge-base..HEAD range judges
// a change by its own commits, not by what landed on main meanwhile.
function changedFiles(mergeBase, code) {
  const extRe = extReFor({ code });
  return (git(["diff", "--name-only", "--diff-filter=ACMR", mergeBase, "HEAD"]) ?? [])
    .filter(Boolean)
    .filter((f) => extRe.test(f));
}

// Added line numbers per file, out of the same diff: `+++ b/<path>` starts a file
// section, `@@ -a,b +c,d @@` is a hunk in the new file (d defaults to 1).
function addedLines(mergeBase, files) {
  const added = new Map();
  let cur = null;
  const diff = gitTrim(["diff", "--unified=0", "--no-color", "--diff-filter=ACMR", mergeBase, "HEAD", "--", ...files]);
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).replace(/^b\//, "").replace(/\t$/, "");
      cur = p === "/dev/null" ? null : p;
      if (cur && !added.has(cur)) added.set(cur, new Set());
      continue;
    }
    if (!cur) continue;
    // Anchor the hunk header at its closing @@; git appends function context
    // there (e.g. "// note") that could otherwise read as a second header.
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    const set = added.get(cur);
    for (let n = start; n < start + count; n++) set.add(n);
  }
  return added;
}

// A file-level hit counts only for a file that is NEW: an existing file can
// already carry the rule's threshold on main before the change touches it.
function isNewFile(mergeBase, file) {
  // git() answers null on a missing object and [] on a present one: an empty
  // array is truthy, so the null test is the "is it absent from the merge-base"
  // question, not a truthiness accident.
  return git(["cat-file", "-e", `${mergeBase}:${file}`]) === null;
}

// A hit is in scope when its line is one the diff added.
// The two -comment rules count when ANY line of the block or run was added.
function hitInScope(h, lines, fresh) {
  if (h.fileLevel) return fresh;
  if (h.rule === "fmt:multiline-comment" || h.rule === "fmt:sequential-inline-comments") {
    const m = /^(\d+)-line (?:comment block|inline-comment run)$/.exec(h.text || "");
    const n = m ? Number(m[1]) : 1;
    for (let k = h.line; k < h.line + n; k++) if (lines.has(k)) return true;
    return false;
  }
  return lines.has(h.line);
}

function inScopeHits(results, added, mergeBase) {
  const out = [];
  for (const r of results) {
    const lines = added.get(r.name);
    if (!lines) continue;
    const fresh = isNewFile(mergeBase, r.name);
    for (const h of r.hits || []) {
      if (hitInScope(h, lines, fresh)) out.push({ file: r.name, ...h });
    }
  }
  return out;
}

// Scan paths through a scanner child process. stdout goes to a FILE: the scanner
// ends on process.exit(), and a piped stdout truncates JSON at 64 KiB (measured).

// `uckDir` is the checkout whose slop uck runs: this uck, or the one --uck names.
function scanPaths(files, code, uckDir = uckRoot) {
  const driver = path.resolve(uckDir, "slop", "test", "helpers", "cli.mjs");
  if (!existsSync(driver)) {
    fail(`no slop uck at ${driver}: pass --uck pointing at a kensand-fcli-ucks checkout`);
  }
  const dir = mkdtempSync(path.join(tmpdir(), "slop-gate-"));
  const outFile = path.join(dir, "slop.json");
  try {
    const fd = openSync(outFile, "w");
    try {
      execFileSync(process.execPath, [driver, "--json", ...(code ? ["--code"] : []), "--", ...files], {
        encoding: "utf8", stdio: ["ignore", fd, "pipe"], maxBuffer: 64 * 1024 * 1024,
      });
    } catch (e) {
      // status 1 is the scanner's hits-found verdict; anything else, or a driver
      // that wrote nothing, is a broken gate and must not read as a pass.
      if (e.status !== 1) fail(`slop driver failed (exit ${e.status}): ${String(e.stderr || e.message).split("\n")[0]}`);
    } finally {
      closeSync(fd);
    }
    const raw = readFileSync(outFile, "utf8");
    try {
      return JSON.parse(raw);
    } catch {
      fail(`slop driver did not print JSON: ${raw.slice(0, 200)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sevOf = (h) => (typeof h.severity === "number" ? h.severity : 1);

// --uck <dir>: the kensand-fcli-ucks checkout whose scanner the gate runs. The
// default is this uck (the one f loaded); CI names a cloned checkout because its
// runner has node and no f. A relative path is the caller's, not the repo root's.
function uckDirOf(flags) {
  if (flags.uck !== undefined && String(flags.uck).trim() === "") fail("--uck needs a kensand-fcli-ucks checkout path");
  return flags.uck ? path.resolve(flags.uck) : uckRoot;
}

// Print the gate's hits in the slop-gate layout and set the exit code: 1 when an
// error-level hit (>= failAt) is in scope, 0 otherwise. exitCode (not exit()) so
// a piped stdout is flushed.
function reportGate(hits, changed, mergeBase, head, failAt, warnAt, asJson) {
  const errors = hits.filter((h) => sevOf(h) >= failAt);
  const warnings = hits.filter((h) => sevOf(h) >= warnAt && sevOf(h) < failAt);
  if (asJson) {
    // `base` is the MERGE-BASE sha, as the copies reported it: the resolved
    // operand a reader can compare against, not the ref name the caller typed.
    process.stdout.write(JSON.stringify({ base: mergeBase, head, files: changed.length, hits }, null, 1) + "\n");
    process.exitCode = errors.length ? 1 : 0;
    return;
  }
  for (const h of hits) {
    const sev = sevOf(h);
    const lvl = sev >= failAt ? "error" : sev >= warnAt ? "warning" : "info";
    const where = h.fileLevel ? "-" : String(h.line);
    process.stdout.write(`${h.file}\n  ${where.padStart(4)}  ${h.rule}  [${lvl} ${sev.toFixed(2)}]  "${h.text}"\n`);
  }
  const nfiles = new Set(hits.map((h) => h.file)).size;
  process.stdout.write(
    `slop-gate: ${plural(errors.length, "error")} · ${plural(warnings.length, "warning")}` +
      ` on added lines (${plural(nfiles, "file")}, ${plural(changed.length, "text file")}` +
      ` in diff ${mergeBase.slice(0, 12)}..${head}, fail-at ${failAt})\n`
  );
  process.exitCode = errors.length ? 1 : 0;
}

// `f slop --diff [base]`: the added-lines gate. Runs from the repo root; the base
// is the flag/arg when given, else the CI event payload, else origin/HEAD.
function runDiff(baseFlag, flags, th) {
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top || !top[0]) fail("not a git repository (--diff needs one)");
  process.chdir(top[0]);
  const base = resolveBase(baseFlag);
  const mergeBase = mergeBaseOf(base);
  const head = gitTrim(["rev-parse", "--short", "HEAD"]);
  const changed = changedFiles(mergeBase, flags.code);
  if (!changed.length) {
    if (flags.json) process.stdout.write("[]\n");
    else process.stdout.write(`slop-gate: no text files changed between ${mergeBase.slice(0, 12)} and ${head}\n`);
    return;
  }
  const added = addedLines(mergeBase, changed);
  const hits = inScopeHits(scanPaths(changed, flags.code, uckDirOf(flags)), added, mergeBase);
  reportGate(hits, changed, mergeBase, head, th.failAt, th.warnAt, flags.json);
}

// ---- rules table ---------------------------------------------------------

// The block-level rules are properties of a block or of the line's leading bold,
// so they are not entries in FLAGS; --rules still has to list them or it lies
// about what the scan does. Each entry carries a probe (the smallest hit the
// rule can produce) and whether it ramps, so the row and the hit line agree.
const BLOCK_RULES = [
  ["fmt:bold-lead", () => SEVERITY_BY_RULE["fmt:bold-lead"], false],
  ["fmt:bold-lead-sentence", () => leadSentenceSeverity(MAX_LEAD_WORDS + 1), true],
  ["fmt:emphasis-inflation", () => emphasisSeverity(3), true],
  ["fmt:essay-in-a-bullet", () => essaySeverity(MAX_BULLET_WORDS + 1), true],
  ["fmt:antithesis-tic", () => antithesisSeverity(ANTITHESIS_THRESHOLD + 1), true],
];

// --rules output: name<TAB>action<TAB>severity-range. A fix is a constant 1.0;
// a flag is a band ("0.5") or a ramp ("0.5..1"); the same value the hit prints.
function rulesTable() {
  const seen = new Map();
  const add = (r, action) => { if (!seen.has(r)) seen.set(r, action); };
  for (const [r] of SUBS) add(r, "fix");
  for (const [r] of DELS) add(r, "fix");
  add("fmt:emoji", "fix");
  for (const [r] of FLAGS) add(r, "flag");
  // Source-comment hit kinds: not FLAGS regexes or BLOCK_RULES entries, listed here.
  add("fmt:multiline-comment", "flag");
  add("fmt:sequential-inline-comments", "flag");
  add("fmt:long-comment-line", "flag");
  for (const [r] of BLOCK_RULES) add(r, "flag");
  const r2 = (x) => Number(x.toFixed(2)); // the row and the hit line agree at 2dp
  return [...seen].map(([name, action]) => {
    if (action === "fix") return `${name}\tfix\t1`;
    const block = BLOCK_RULES.find(([n]) => n === name);
    const lo = block ? block[1]() : severityOf(name);
    // A ramp whose floor is the quiet band (the source-comment rules).
    const ramps = name === "fmt:multiline-comment" || name === "fmt:sequential-inline-comments" || name === "fmt:long-comment-line" || (block && block[2]);
    return `${name}\tflag\t${r2(lo)}${ramps ? "..1" : ""}`;
  }).join("\n") + "\n";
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
      if (flags.rules) { process.stdout.write(rulesTable()); return; }
      const max = Number(flags.max ?? 25);
      if (!Number.isInteger(max) || max < 1) fail("--max must be a positive integer");
      const th = resolveThresholds(flags);

      // The two gate modes. A positional next to --diff is its base; next to
      // --staged it is a usage error, never a file path.
      if (flags.diff !== undefined) {
        if (flags.staged || flags.fix) fail("--diff cannot be combined with --staged or --fix");
        if (pos.length) fail(`unexpected operand: ${pos[0]} (the base goes after --diff or --base)`);
        const baseArg = flags.diff === true ? flags.base : flags.diff;
        if (flags.diff !== true && flags.base && flags.base !== flags.diff) {
          fail("--diff and --base name two different bases");
        }
        runDiff(baseArg, { ...flags, diff: true }, th);
        return;
      }
      if (flags.staged) {
        // The hook's gate: discover() below takes the STAGED files and scans them
        // WHOLE through the ordinary scan path (output/exit are the plain scan's).
        if (flags.fix) fail("--staged cannot be combined with --fix (the hook scans what is staged, never rewrites it)");
        if (flags.all) fail("--staged cannot be combined with --all");
        if (flags.base) fail("--base is a --diff option; --staged scans the index whole");
        if (pos.length) fail(`unexpected operand: ${pos[0]} (--staged takes no paths)`);
        if (git(["rev-parse", "--show-toplevel"]) === null) fail("not a git repository (--staged needs one)");
      }
      if (flags.base !== undefined) fail("--base is a --diff option; use --diff <base> or f slop <paths>");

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
        // The multiline-comment rule is about source files (the --code path):
        // stdin and prose files are never scanned for it.
        const scanned = scanText(t.text, { memoryTree, code: !!flags.code, file: t.name });
        const fixed = scanned.fixed;
        // --fix applies only a hit whose action is fix AND whose severity clears
        // the fail threshold. Every deterministic rewrite is 1.0, so it always
        // qualifies; a hypothetical measured fix below failAt is reported, left
        // in place, and counted as its class.
        const writable = flags.fix && fixed !== null && t.name !== "<stdin>";
        if (writable) writeFileSync(t.name, fixed);
        const hits = scanned.hits.map((h) => ({ ...h, level: classify(h.severity, th) }));
        return { name: t.name, hits, fixed: flags.fix ? fixed !== null : false, wrote: writable };
      });

      const all = results.flatMap((r) => r.hits.map((h) => ({ ...h, name: r.name })));
      const nError = all.filter((h) => h.level === "error").length;
      const nWarning = all.filter((h) => h.level === "warning").length;
      const nInfo = all.filter((h) => h.level === "info").length;
      const fixable = all.filter((h) => h.action === "fix").length;
      const shown = (h) => !flags["quiet-info"] || h.level !== "info";

      // Per-file tally: what the run wrote, what it may never write, and the
      // error/warning split that drives the exit code. One partition, so the
      // summary adds up by construction.
      const sum = (fn) => results.reduce((n, r) => n + fn(r), 0);
      const nApplied = flags.fix
        ? sum((r) => (r.wrote ? r.hits.filter((h) => h.action === "fix" && !h.immutable && h.severity >= th.failAt).length : 0))
        : 0;
      // Hits --fix did not apply: flag-only left for a human, immutable hits in
      // frontmatter, and any fix held back for sitting below fail-at.
      const nNotFixed = flags.fix ? all.filter((h) => !(h.action === "fix" && !h.immutable && h.severity >= th.failAt)).length : 0;
      const nImmutable = flags.fix ? sum((r) => r.hits.filter((h) => h.action === "fix" && h.immutable).length) : 0;
      const nRemaining = all.filter((h) => h.level === "error" || (flags.strict && h.level === "warning")).length;
      const untouchedButRefused = (r) => !r.fixed && r.hits.some((h) => h.immutable && h.action === "fix");

      if (flags.json) {
        const out = results.filter((r) => r.hits.length).map((r) => ({
          name: r.name,
          fixed: r.fixed,
          score: r.hits.reduce((m, h) => Math.max(m, h.severity), 0),
          hits: r.hits,
        }));
        process.stdout.write(JSON.stringify(out, null, 1) + "\n");
      } else {
        for (const r of results) {
          const vis = r.hits.filter(shown);
          if (!vis.length) continue;
          process.stdout.write(r.name + (r.fixed ? "  (fixed)" : flags.fix && untouchedButRefused(r) ? "  (frontmatter: not rewritten)" : "") + "\n");
          for (const h of vis.slice(0, max)) {
            const t = h.text.length > 50 ? h.text.slice(0, 47) + "…" : h.text;
            const where = h.fileLevel ? "  -" : String(h.line).padStart(4);
            const sev = h.severity.toFixed(2);
            // The arrow is printed only for an action=fix hit that --fix would
            // apply: a scan shows it, a --fix run that wrote the file does not.
            // A flag has no fix field and never gets an arrow.
            const arrow = h.action === "fix" && !(flags.fix && r.wrote) ? "  → " + h.fix : "";
            process.stdout.write(`  ${where}  ${h.rule}  ${sev}  "${t}"${arrow}\n`);
          }
          if (vis.length > max) process.stdout.write(`       +${vis.length - max} more\n`);
        }
        const filesHit = results.filter((r) => r.hits.some(shown)).length;
        const tally = `${nError} error${nError === 1 ? "" : "s"} · ${nWarning} warning${nWarning === 1 ? "" : "s"} · ${nInfo} info`;
        if (!all.length) process.stdout.write("clean — no slop in " + targets.length + " file" + (targets.length === 1 ? "" : "s") + "\n");
        else if (!all.some(shown)) process.stdout.write(`0 errors · 0 warnings · ${nInfo} info hidden (--quiet-info)\n`);
        else if (flags.fix) {
          process.stdout.write(`${all.length} hits · ${nApplied} fixed · ${nNotFixed} not fixed · ${tally}${nImmutable ? ` · ${nImmutable} in frontmatter (not rewritten)` : ""}\n`);
        } else {
          process.stdout.write(`${tally} in ${filesHit} file${filesHit === 1 ? "" : "s"} · ${fixable} fixable (--fix)\n`);
        }
      }

      // Warnings only fail with --strict. An immutable hit (frontmatter) keeps
      // exit 1 after --fix: --fix must not report a clean sweep over prose a
      // human still has to look at.
      process.exit(nRemaining + nImmutable > 0 ? 1 : 0);
    },
  };
}
// Test seam: the rules are data, so a test can assert a regex matches the
// sentence that motivated it without spawning the CLI per case.
export const RULES = {
  SUBS, DELS, FLAGS, scanText, ANTITHESIS_RES, MEMORY_TREE, MAX_LEAD_WORDS, MAX_BULLET_WORDS, ANTITHESIS_THRESHOLD,
  // severity seam: the measurement functions and the threshold classifier
  severityOf, essaySeverity, emphasisSeverity, antithesisSeverity, leadSentenceSeverity, multilineCommentSeverity, MAX_COMMENT_LINES,
  inlineCommentSeverity, MAX_INLINE_RUN, inlineCommentRuns, inlineCommentFlagsForFile, classify, ramp,
  longCommentSeverity, MAX_COMMENT_CHARS, commentTexts, measuredCommentLength, commentLengthFlagsForFile,
  DEFAULT_WARN_AT, DEFAULT_FAIL_AT, SEVERITY_BY_FAMILY, SEVERITY_BY_RULE, parseThreshold, resolveThresholds, configThresholds,
};
export const blockLevelHits = blockFlagsForFile;
export { classify, severityOf, resolveThresholds };

export default { register };
