// Shared so the rule can be tested directly (see test-suite.test.mjs).

export function skipBannerFor(uck, out) {
  // Capture only to the end of the LINE: the banner's reason continues on the next
  // line, and a greedy (.+) there is what made the note unparseable downstream.
  const m = new RegExp(`^\\s*SKIPPING ${uck}/(\\S+)\\s*-\\s*(.*)$`, "m").exec(out);
  if (!m) return null;
  // Ground truth is whether the suite declared that it covered nothing — NOT a
  // re-parsed clause of the reason, which is prose and will be reworded.
  const declaredNoCoverage = /TESTED NOTHING/i.test(out);
  const fix = /(^|\n)\s*fix:\s*(.*)$/m.exec(out);
  const note = [`skipped ${m[1]}`];
  if (m[2].trim()) note.push(`- ${m[2].trim()}`);
  if (fix?.[2]?.trim()) note.push(`- fix: ${fix[2].trim()}`);
  return { text: note.join(" "), declaredNoCoverage, saidFix: Boolean(fix?.[2]?.trim()) };
}
