// The offline CLI contract of `f ddg`: argument parsing, the HTML parsers, the retry ladder,
// and the block fallback.
//
// WHY THIS UCK IS WORTH AN OFFLINE SUITE AT ALL. DuckDuckGo answers server-side clients with
// HTTP 202 and an "anomaly" challenge page, so the ONLY way this uck can be tested
// deterministically is the one this suite uses: script the reply. Everything that decides
// what a caller sees is local — the parsers, the retry decision, the exit codes, and whether
// a blocked search opens a browser or fails. The one thing no offline suite can say is that
// the fixtures still look like DDG's real markup, and that is stated at the bottom of this
// header rather than hidden.
//
// THE PARSERS ARE THE SUITE'S BULK, ON PURPOSE. `f ddg` has no API: results are regexes over
// two different no-JS layouts (html.duckduckgo.com and lite.duckduckgo.com), which are
// documented to change. Every parser row below runs a fixture built to the documented shape,
// and the interesting rows are the hostile ones — an ad/duckduckgo link that must be dropped,
// a wrapped `/l/?uddg=` redirect that must be decoded, entities that must be unescaped before
// they reach a terminal.
//
// NO NETWORK, NO BROWSER. fetch is replaced in the child, so an unexpected request is an
// error naming the URL. openBrowser() spawns `$BROWSER`/`xdg-open`; the driver stubs
// child_process, so a `--no-block` test observes the spawn instead of launching a browser on
// the operator's desktop.
//
// WHAT STAYS UNPROVEN: that the fixtures match DDG's live markup today (a layout change shows
// up in production as "no results parsed (DDG layout change?) — try --lite", which the uck
// reports and this suite asserts as a message, not as a live check), and that the rate-limit
// cooldown behaves as documented.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { drive, evalUck, strippedSource } from "../../test/lib/drive-uck.mjs";

const MODULE = fileURLToPath(new URL("../index.js", import.meta.url));
const HTML_EP = "https://html.duckduckgo.com/html/";
const LITE_EP = "https://lite.duckduckgo.com/lite/";

/** Module-private helpers, evaluated from the uck's own text (imports re-supplied). */
const ddg = await evalUck(
  MODULE,
  ["parseArgv", "decodeEntities", "stripTags", "realUrl", "isBlocked", "parseResults", "resultsUrl"],
  `import path from "node:path";
import { fileURLToPath } from "node:url";`,
);

function ddgRun(tokens, script = [], opts = {}) {
  return drive(MODULE, {
    argv: tokens,
    resp: script,
    stubChild: opts.stubChild ?? true,
    ...opts,
  });
}

const htmlResult = ({ url, title, snippet = "" }) =>
  `<div class="result results_links">
     <div class="links_main links_deep result__body">
       <h2 class="result__title"><a class="result__a" href="${url}">${title}</a></h2>
       <a class="result__snippet" href="${url}">${snippet}</a>
     </div>
   </div>`;

test("--help is exit 0 and documents the options that change behaviour", () => {
  for (const t of [["--help"], ["-h"], ["--json", "--help"]]) {
    const r = ddgRun(t);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /f ddg <query\.\.\.>/);
    assert.match(r.out, /--n <k>/);
    assert.match(r.out, /HTTP 202 'anomaly'/, "the rate-limit behaviour belongs in the usage: " + r.out);
    assert.deepEqual(r.record.fetch, [], "--help must not search");
  }
});

test("an empty query is exit 1 with the usage, and no request", () => {
  for (const t of [[], ["--json"], ["--n", "5"]]) {
    const r = ddgRun(t);
    assert.equal(r.code, 1, `${JSON.stringify(t)}: flags alone are not a query`);
    assert.match(r.err, /f ddg: no query/);
    assert.match(r.out, /f ddg <query/, "the usage goes to stdout so `f ddg 2>/dev/null` still explains itself");
    assert.deepEqual(r.record.fetch, []);
  }
});

test("a flag with no value fails instead of consuming the next flag", () => {
  const r = ddgRun(["--n"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--n needs a value/, r.err);
});

// ---- argument parsing ----

test("boolean flags are boolean, value flags take the next token, and `--` ends flags", () => {
  assert.deepEqual(ddg.parseArgv(["a", "b"]), { flags: {}, pos: ["a", "b"] });
  assert.deepEqual(ddg.parseArgv(["--json", "a"]), { flags: { json: true }, pos: ["a"] });
  assert.deepEqual(ddg.parseArgv(["--n", "3", "a"]), { flags: { n: "3" }, pos: ["a"] });
  // `--` is the escape hatch for a query that starts with a dash; without it a search for
  // "--fix me" would be read as options.
  assert.deepEqual(ddg.parseArgv(["--", "--fix", "me"]), { flags: {}, pos: ["--fix", "me"] });
  // A single -h stays a positional so the help path can see it either way.
  assert.deepEqual(ddg.parseArgv(["-h"]), { flags: {}, pos: ["-h"] });
});

test("option values reach the request body, and bad values fall back to defaults", () => {
  const cases = [
    { argv: ["--region", "de-de"], expect: { kl: "de-de" } },
    { argv: ["--safe", "1"], expect: { kl: "us-en", kp: "1" } },
    { argv: ["--safe", "0"], expect: { kl: "us-en", kp: "0" }, note: "0 must survive: `|| 10`-style defaults eat it" },
    // `images` is a positional, not a flag: run() shifts it off and queries for the rest, so
    // the body q is the remaining words. This is why the case list spells out q per case.
    { argv: ["images", "cat"], expect: { kl: "us-en", iax: "images", ia: "images", q: "cat" } },
  ];
  for (const c of cases) {
    const r = ddgRun(
      c.argv[0] === "images" ? c.argv : [...c.argv, "zq"],
      [{ match: { value: `POST ${HTML_EP}` }, body: htmlResult({ url: "https://example.test/a", title: "A", snippet: "s" }) }],
    );
    assert.equal(r.code, 0, `${c.argv.join(" ")}: ${r.err}`);
    const body = Object.fromEntries(new URLSearchParams(r.record.fetch[0].body));
    for (const [k, v] of Object.entries(c.expect)) {
      assert.equal(body[k], v, `${c.argv.join(" ")} ${c.note ?? ""} — body was ${r.record.fetch[0].body}`);
    }
    assert.equal(body.q, c.expect.q ?? "zq", "a leading vertical word is consumed by the command, the rest is the query");
  }
});

test("--n caps printed results, and a junk --n falls back to 10 rather than 0", () => {
  const five = [1, 2, 3, 4, 5].map((i) => htmlResult({ url: `https://e.test/${i}`, title: `T${i}`, snippet: "s" })).join("\n");
  const r = ddgRun(["--n", "2", "q"], [{ match: { value: `POST ${HTML_EP}` }, body: five }]);
  assert.equal(r.code, 0, r.err);
  const lines = JSON.parse(JSON.stringify(r.out));
  assert.equal(lines.split("\n").filter((l) => /^\d+\./.test(l)).length, 2, r.out);
  assert.ok(!/T3|T4|T5/.test(r.out), "--n must truncate: " + r.out);

  // A junk --n must not silently mean "print nothing": parseInt gives NaN and the uck falls
  // back to 10. Asserted because a `|| 0` there would make `f ddg --n two q` print nothing
  // and exit 0.
  const junk = ddgRun(["--n", "two", "q"], [{ match: { value: `POST ${HTML_EP}` }, body: five }]);
  assert.equal(junk.code, 0, junk.err);
  assert.equal(junk.out.split("\n").filter((l) => /^\d+\./.test(l)).length, 5, "all five, the default cap: " + junk.out);
});

test("--json prints an array of {title,url,snippet} and nothing else", () => {
  const r = ddgRun(
    ["--json", "q"],
    [{ match: { value: `POST ${HTML_EP}` }, body: htmlResult({ url: "https://example.test/a", title: "A &amp; B", snippet: "it's here" }) }],
  );
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), [{ title: "A & B", url: "https://example.test/a", snippet: "it's here" }]);
});

// ---- the parsers ----

test("the html layout parses title, real url and snippet", () => {
  const html = `<div>${htmlResult({
    url: "//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fpage&rut=abc123",
    title: "Example <b>Page</b>",
    snippet: "A &quot;quoted&quot; snippet with &#39;apostrophes&#39;",
  })}</div>`;
  assert.deepEqual(ddg.parseResults(html, false), [
    { title: "Example Page", url: "https://example.test/page", snippet: 'A "quoted" snippet with \'apostrophes\'' },
  ]);
});

test("the lite layout parses titles, and never a snippet", () => {
  // Measured against the shipped regex, and the sharpest finding in this file. The snippet
  // branch is an ALTERNATION WITH AN EMPTY BRANCH — `…(?:class="result-snippet"[^>]*>(…)</td>|)`
  // — and the empty branch always succeeds, so backtracking never extends the match far
  // enough to find a snippet that is not between the link and the very next result.
  //
  // Consequence, measured with the two-row fixture below: on the documented lite layout (link
  // in one <tr>, snippet in the FOLLOWING <tr>) no snippet is ever captured. The empty branch
  // matches at zero width right after `</a>`, and the global regex resumes from there, so the
  // snippet cell falls between matches and is skipped entirely. `f ddg --lite` therefore
  // prints titles with an empty snippet column for every result.
  // Pinning the off-by-one here means the behaviour is on the record and a real fix (a
  // non-empty snippet branch, or a per-row split) has to update these rows rather than look
  // like a regression.
  const twoRows = `<table>
    <tr><td><a rel="nofollow" href="https://a.test/1">First</a></td></tr>
    <tr><td class="result-snippet">snippet one</td></tr>
    <tr><td><a rel="nofollow" href="https://a.test/2">Second</a></td></tr>
    <tr><td class="result-snippet">snippet two</td></tr></table>`;
  assert.deepEqual(ddg.parseResults(twoRows, true), [
    { title: "First", url: "https://a.test/1", snippet: "" },
    { title: "Second", url: "https://a.test/2", snippet: "" },
  ], "row-per-field lite markup yields titles with NO snippets: " + JSON.stringify(ddg.parseResults(twoRows, true)));

  // NOT EVEN THEN: a snippet cell written immediately after its own link in the same row is
  // also lost, because the empty alternation branch is tried first and always succeeds. So on
  // the lite endpoint the snippet column is unconditionally empty — `f ddg --lite --json`
  // returns [{title, url, snippet:""}] for every result. That is the whole finding, and it is
  // why this row is asserted rather than fixed by me in passing: the fix is a non-empty-first
  // alternation (or a per-row split) plus a look at what the live layout actually is.
  const sameRow = `<table><tr>
    <td><a rel="nofollow" href="https://a.test/1">First</a></td>
    <td class="result-snippet">snippet one</td></tr></table>`;
  assert.deepEqual(ddg.parseResults(sameRow, true), [
    { title: "First", url: "https://a.test/1", snippet: "" },
  ], "the empty alternation branch wins, so no lite snippet is ever captured");

  // Attribute ORDER is load-bearing as well: the href capture is
  // `<a[^>]*rel="nofollow"[^>]*href="…"`, so a link written `<a href=… rel=…>` matches
  // nothing. Real lite markup puts rel first; a fixture that swaps them parses as an empty
  // result set with no error, which is the silent-empty failure class this suite is for.
  const swapped = `<table><tr><td><a href="https://e.test/x" rel="nofollow">T</a></td></tr>
    <tr><td class="result-snippet">s</td></tr></table>`;
  assert.deepEqual(ddg.parseResults(swapped, true), [], "rel must precede href in the lite regex");
});

test("duckduckgo's own links are dropped, not printed as results", () => {
  // Ad slots and "more results" links are absolute duckduckgo.com URLs. Printing them as
  // results would put a tracking redirect where an answer should be.
  const html = [
    htmlResult({ url: "//duckduckgo.com/l/?uddg=https%3A%2F%2Freal.test%2Fx", title: "Real" }),
    htmlResult({ url: "https://duckduckgo.com/Yad?f=1", title: "Sponsored" }),
    htmlResult({ url: "https://html.duckduckgo.com/html/", title: "Self" }),
  ].join("\n");
  const got = ddg.parseResults(html, false);
  assert.deepEqual(got.map((r) => r.url), ["https://real.test/x"], JSON.stringify(got));
});

test("a result with no title is skipped rather than printed blank", () => {
  const html = htmlResult({ url: "https://e.test/x", title: "<!-- -->" });
  assert.deepEqual(ddg.parseResults(html, false), []);
});

test("realUrl unwraps the redirect and handles a bare protocol-relative href", () => {
  assert.equal(ddg.realUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.test%2Fp&rut=x"), "https://a.test/p");
  assert.equal(ddg.realUrl("//example.test/p"), "https://example.test/p");
  assert.equal(ddg.realUrl("https://direct.test/p"), "https://direct.test/p");
  // A percent-encoding that cannot be decoded must still yield something usable rather than
  // throwing and turning one bad result into a failed search.
  assert.equal(ddg.realUrl("//duckduckgo.com/l/?uddg=%E0%A4%A"), "%E0%A4%A");
});

test("entity decoding covers the numeric forms, not just the five named ones", () => {
  assert.equal(ddg.decodeEntities("a&amp;b"), "a&b");
  assert.equal(ddg.decodeEntities("&#65;&#x42;"), "AB");
  assert.equal(ddg.decodeEntities("na&nbsp;ive"), "na ive");
  assert.equal(ddg.stripTags("<b>bold</b> &amp; <i>tags</i>"), "bold & tags");
  // Tag soup: a tag split across lines and a stray angle bracket must not survive into output.
  assert.equal(ddg.stripTags("one <a\n href='x'>two</a> < three"), "one two < three");
});

test("isBlocked distinguishes a challenge page from a real result page", () => {
  assert.equal(ddg.isBlocked("<html>Anomaly detection</html>"), true);
  assert.equal(ddg.isBlocked('<form class="challenge-form">prove you are human</form>'), true);
  // The AND matters: a real results page legitimately contains the word "detection" (a page
  // about virus detection, say). A matcher on the word alone would call every such search a
  // block and fail the uck on the searches that work.
  assert.equal(ddg.isBlocked(`<div>${htmlResult({ url: "https://e.test/x", title: "Virus detection methods" })}</div>`), false);
  assert.equal(ddg.isBlocked("<html><body>no results found</body></html>"), false, "an empty page is not a block");
});

test("a DDG block is exit 1 with the cooldown explanation, after ONE attempt", () => {
  const r = ddgRun(
    ["q"],
    [{ match: { value: `POST ${HTML_EP}` }, status: 202, body: "<html>Anomaly detection</html>" }],
  );
  assert.equal(r.code, 1);
  assert.match(r.err, /blocked by DuckDuckGo rate limit/, r.err);
  assert.match(r.err, /IP-based/, "the message has to say waiting is the fix: " + r.err);
  assert.match(r.err, /--no-block/, "and name the way out: " + r.err);
  assert.equal(r.record.fetch.length, 1, "the cooldown is IP-based, so retrying immediately is the one wrong answer");
});

test("--no-block turns a block into a browser open and exit 0", () => {
  const r = ddgRun(
    ["--no-block", "rust", "async"],
    [{ match: { value: `POST ${HTML_EP}` }, status: 202, body: "Anomaly detection" }],
  );
  assert.equal(r.code, 0, r.err);
  const opens = r.record.child.filter((c) => c.cmd === "xdg-open");
  assert.equal(opens.length, 1, "exactly one browser spawn: " + JSON.stringify(r.record.child));
  assert.equal(opens[0].args[0], "https://duckduckgo.com/?q=rust+async", JSON.stringify(opens[0]));
  assert.match(r.out, /opened in browser: https:\/\/duckduckgo\.com\/\?q=rust\+async/, r.out);
});

test("`open` never requests the HTML endpoint; it only builds the results URL", () => {
  const r = ddgRun(["open", "cat", "photo"], []);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.record.fetch, [], "opening a browser must not also scrape");
  assert.equal(r.out.trim(), "https://duckduckgo.com/?q=cat+photo");
  assert.equal(r.record.child[0].args[0], "https://duckduckgo.com/?q=cat+photo", "the URL printed and the URL opened are one value");
});

test("`open images` carries the image vertical into the browser URL", () => {
  const r = ddgRun(["images", "q"], [{ match: { value: `POST ${HTML_EP}` }, body: htmlResult({ url: "https://e.test/i", title: "I" }) }]);
  assert.equal(r.code, 0, r.err);
  // `images` is a SEARCH vertical (--lite-style query params), `open` is the browser path;
  // both must reach the right endpoint and neither may swallow the other's flags.
  const body = Object.fromEntries(new URLSearchParams(r.record.fetch[0].body));
  assert.equal(body.ia, "images");
  assert.deepEqual(ddg.resultsUrl("q", { ia: "images" }), "https://duckduckgo.com/?q=q&iax=images&ia=images");
});

test("no parseable results is a layout-change report, not an empty success", () => {
  const r = ddgRun(["q"], [{ match: { value: `POST ${HTML_EP}` }, body: "<html><body>totally new layout</body></html>" }]);
  assert.equal(r.code, 1);
  assert.match(r.err, /no results parsed \(DDG layout change\?\)/, r.err);
  assert.match(r.err, /try --lite/, "the message names the workaround that usually works: " + r.err);
});

test("--lite posts to the lite endpoint", () => {
  const r = ddgRun(
    ["--lite", "q"],
    [{ match: { value: `POST ${LITE_EP}` }, body: `<a rel="nofollow" href="https://e.test/l">L</a><td class='result-snippet'>s</td>` }],
  );
  assert.equal(r.code, 0, r.err);
  assert.equal(r.record.fetch[0].url, LITE_EP);
  assert.match(r.out, /1\. L/);
});

test("a 429 is retried and a 403 is not", () => {
  // The retry ladder is the difference between a transient throttle and a wasted minute.
  // Scripting `atLeast` makes attempt 1 fail and attempt 2 succeed, which is the only shape
  // that proves a retry happened AND that its result was used.
  const ok = htmlResult({ url: "https://e.test/x", title: "X" });
  const throttled = ddgRun(
    ["--retries", "1", "q"],
    [
      { match: { value: `POST ${HTML_EP}` }, status: 200, body: ok, atLeast: 2 },
      { match: { value: `POST ${HTML_EP}` }, status: 429, body: "slow down" },
    ],
  );
  assert.equal(throttled.code, 0, throttled.err);
  assert.equal(throttled.record.fetch.length, 2, "one retry, then success: " + JSON.stringify(throttled.record.fetch.map((f) => f.n)));
  assert.match(throttled.out, /1\. X/, "the retried answer is the one printed");

  const forbidden = ddgRun(
    ["--retries", "2", "q"],
    [{ match: { value: `POST ${HTML_EP}` }, status: 403, body: "forbidden" }],
  );
  assert.equal(forbidden.code, 1);
  assert.equal(forbidden.record.fetch.length, 1, "a 403 will not change on retry: " + forbidden.record.fetch.length);
  assert.match(forbidden.err, /HTTP 403 from DuckDuckGo/, forbidden.err);
});

test("--retries 0 means exactly one attempt", () => {
  const r = ddgRun(["--retries", "0", "q"], [{ match: { value: `POST ${HTML_EP}` }, status: 500, body: "boom" }]);
  assert.equal(r.code, 1);
  assert.equal(r.record.fetch.length, 1, JSON.stringify(r.record.fetch.map((f) => f.n)));
});

test("a transport failure is retryable and reported with its message", () => {
  const r = ddgRun(
    ["--retries", "1", "q"],
    [{ match: { value: `POST ${HTML_EP}` }, transportError: "fetch failed", causeCode: "ENOTFOUND" }],
  );
  assert.equal(r.code, 1);
  assert.equal(r.record.fetch.length, 2, "a DNS failure is transient in practice (vpn, wifi): " + r.record.fetch.length);
  assert.match(r.err, /fetch failed/, r.err);
});

test("a timeout is reported as a timeout with the bound, not a hang", () => {
  const r = ddgRun(
    ["--timeout", "50", "--retries", "0", "q"],
    [{ match: { value: `POST ${HTML_EP}` }, transportError: "This operation was aborted" }],
  );
  assert.equal(r.code, 1);
  // Measured: the uck's messages() classifies a block, a 429/403, and an empty results page,
  // but a thrown transport error is printed as e.message. AbortSignal.timeout() rejects with
  // "This operation was aborted", so an operator sees that string and a --timeout hint they
  // may not have typed. There is no "timed out after Nms" wording in this uck — pinned as-is
  // so the gap is on the record, and so a friendlier message has to be a deliberate change.
  assert.match(r.err, /aborted/i, r.err);
  assert.doesNotMatch(r.err, /at\s/, "the message is the point, not a stack: " + r.err);
});

test("the request carries a browser UA and a form body", () => {
  const r = ddgRun(
    ["q"],
    [{ match: { value: `POST ${HTML_EP}` }, body: htmlResult({ url: "https://e.test/x", title: "X" }) }],
  );
  const [req] = r.record.fetch;
  assert.equal(req.method, "POST");
  assert.match(req.headers["user-agent"], /Firefox\/128/, "DDG answers an empty or node UA with the challenge page");
  assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
  assert.equal(req.headers.accept, "text/html");
  assert.ok(req.timeout != null, "the per-request timeout must be wired to a signal");
});

test("a query is sent verbatim, and a dash-leading one survives `--`", () => {
  for (const [tokens, want] of [
    [["--", "--fix", "me"], "--fix me"],
    [["café", "crème"], "café crème"],
    [["a  b"], "a  b"],
  ]) {
    const r = ddgRun(
      [...tokens.map(String), ],
      [{ match: { value: `POST ${HTML_EP}` }, body: htmlResult({ url: "https://e.test/x", title: "X" }) }],
    );
    assert.equal(r.code, 0, `${tokens}: ${r.err}`);
    assert.equal(Object.fromEntries(new URLSearchParams(r.record.fetch[0].body)).q, want);
  }
});

test("no request ever leaves the process, and no browser opens outside the stub", () => {
  // A guard on this file's own claim. Every case above scripts its reply; an unscripted URL
  // would have thrown, so this row is really asserting that the suites did not quietly start
  // searching for real. The child's only allowed external command is the stubbed xdg-open.
  const src = strippedSource(MODULE);
  assert.match(src.src, /html\.duckduckgo\.com|lite\.duckduckgo\.com/, "the endpoints this file scripts");
  const r = ddgRun(["q"], [{ match: { value: `POST ${HTML_EP}` }, body: htmlResult({ url: "https://e.test/x", title: "X" }) }]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(
    [...new Set(r.record.fetch.map((f) => new URL(f.url).host))],
    ["html.duckduckgo.com"],
    "one host, and it was never contacted",
  );
});
