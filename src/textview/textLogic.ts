/** Pure helpers of the text tab (no DOM): find, lines, the gutter. */

/** Start indexes of every match of `q` in `text` (at most `cap`), case-insensitive unless `matchCase`. */
export function findAll(text: string, q: string, matchCase: boolean, cap = 5000): number[] {
  if (!q) return [];
  const hay = matchCase ? text : text.toLowerCase();
  const needle = matchCase ? q : q.toLowerCase();
  // toLowerCase can change the length for a few letters: then match on the original.
  const safe = hay.length === text.length;
  const h = safe ? hay : text;
  const n = safe ? needle : q;
  const out: number[] = [];
  let i = 0;
  while (out.length < cap) {
    const at = h.indexOf(n, i);
    if (at < 0) break;
    out.push(at);
    i = at + Math.max(1, n.length);
  }
  return out;
}

/**
 * The match to go to. `current` is the index of the match already selected
 * (-1 for none): Enter then moves on from it. Otherwise from caret position
 * `from`: the first match at or after it (`dir` 1) or the last one before
 * it (`dir` -1). Wraps around. -1 when there is no match.
 */
export function stepMatch(matches: number[], from: number, dir: 1 | -1, current = -1): number {
  const n = matches.length;
  if (!n) return -1;
  if (current >= 0 && current < n) return (current + dir + n) % n;
  if (dir === 1) {
    const i = matches.findIndex((m) => m >= from);
    return i < 0 ? 0 : i;
  }
  for (let i = n - 1; i >= 0; i--) if (matches[i] < from) return i;
  return n - 1;
}

/** Number of lines (a text with no line break has 1; a final line break does not add an empty one to count here: editors show it, so it does). */
export function lineCount(text: string): number {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/** Line (1-based) and column (1-based) of a caret index. */
export function lineCol(text: string, index: number): { line: number; col: number } {
  const upto = Math.max(0, Math.min(index, text.length));
  let line = 1;
  let start = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < upto; i = text.indexOf("\n", i + 1)) {
    line++;
    start = i + 1;
  }
  return { line, col: upto - start + 1 };
}

/** Index where line `n` (1-based) starts (clamped to the text). */
export function lineStart(text: string, n: number): number {
  let at = 0;
  for (let l = 1; l < n; l++) {
    const i = text.indexOf("\n", at);
    if (i < 0) return text.length;
    at = i + 1;
  }
  return at;
}

/**
 * The gutter text: a number per line, with blank lines under a number when
 * its line wraps over several rows (`rows[i]` visual rows for line i).
 */
export function gutterText(lines: number, rows?: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    out.push(String(i + 1));
    const extra = (rows?.[i] ?? 1) - 1;
    for (let k = 0; k < extra; k++) out.push("");
  }
  return out.join("\n");
}

/** Wrapping is measured for files up to this many lines; a bigger one shows no numbers while it wraps. */
export const WRAP_NUMBERS_MAX = 30000;
