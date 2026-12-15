
/** Blank out every string/template literal so prose can't masquerade as code. */
function blankStrings(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      // A ` that begins a ${...} inside a template is handled by the same loop:
      // we treat the template body as opaque and re-enter on the closing ` only
      // when braces are balanced, which is enough for this file's usage.
      let j = i + 1;
      let depth = 0;
      while (j < src.length) {
        const c = src[j];
        if (c === "\\") { j += 2; continue; }
        if (quote === "`" && c === "$" && src[j + 1] === "{") { depth++; j += 2; continue; }
        if (quote === "`" && c === "}" && depth > 0) { depth--; j++; continue; }
        if (c === quote && depth === 0) break;
        if (c === "\n" && quote !== "`") break; // unterminated single/double: stop at EOL
        j++;
      }
      out += " ".repeat(Math.max(1, j - i));
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Strip // and /* * / comments (line-based for //, regex for blocks). */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

/** Names called in `src` that are never defined in it and are not ambient globals. */
export function undefinedCallees(src) {
  const code = blankStrings(stripComments(src))
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");

  const defined = new Set();
  for (const m of code.matchAll(/(?:^|\s)(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) defined.add(m[1]);
  for (const m of code.matchAll(/(?:^|\s)(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) defined.add(m[1]);
  for (const m of code.matchAll(/import\s*\{([^}]*)\}/g)) for (const p of m[1].split(",")) defined.add(p.split(" as ").pop().trim());
  for (const m of code.matchAll(/import\s+([A-Za-z_$][\w$]*)\s+from/g)) defined.add(m[1]);

  const keywords = new Set([
    "if", "for", "while", "switch", "catch", "return", "function", "await", "new", "typeof",
    "in", "of", "do", "else", "try", "throw", "case", "delete", "void", "yield", "import", "async",
  ]);
  const ambient = new Set(Object.getOwnPropertyNames(globalThis));
  const called = new Set();
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) called.add(m[1]);
  return [...called].filter((n) => !defined.has(n) && !ambient.has(n) && !keywords.has(n));
}
