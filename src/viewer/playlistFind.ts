/**
 * The playlist's list rules that need no screen: the search (the shared grammar of lib/searchQuery:
 * `.mp3`, OR, -word, size and date terms), the rows between two clicks, duplicates and the totals line.
 */
import { entryMatches, parseQuery, type SearchQuery } from "../lib/searchQuery";
import { baseName } from "./playlist";

export interface RowFacts {
  size?: number;
  modified?: number;
  /** Seconds; pictures and unknown lengths have none. */
  length?: number;
}

let cache: { text: string; q: SearchQuery } | null = null;
const parsed = (text: string): SearchQuery => (cache && cache.text === text ? cache.q : (cache = { text, q: parseQuery(text) }).q);

/** The rows the typed text keeps, in list order. Empty (or only spaces) keeps everything. */
export function filterRows(items: string[], text: string, facts: (path: string) => RowFacts = () => ({})): string[] {
  if (!text.trim()) return items;
  const q = parsed(text);
  return items.filter((path) => {
    const f = facts(path);
    return entryMatches(q, baseName(path), false, { path, size: f.size, modified: f.modified, duration: f.length });
  });
}

/** The rows from `a` to `b` (either order), both ends included. */
export function rangeBetween(rows: string[], a: number, b: number): string[] {
  const lo = Math.max(0, Math.min(a, b));
  const hi = Math.min(rows.length - 1, Math.max(a, b));
  return rows.slice(lo, hi + 1);
}

const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();

/** The rows (by position) that are a second copy of a row above them: the same path in another spelling, or the same name and size in another folder. The one on show is never one of them. */
export function duplicatesOf(items: string[], current: string, facts: (path: string) => RowFacts = () => ({})): number[] {
  const keyOf = (p: string) => {
    const s = facts(p).size;
    return s ? `${baseName(p).toLowerCase()}|${s}` : norm(p);
  };
  // The group's keeper: the row on show, else the first row.
  const keeper = new Map<string, number>();
  items.forEach((p, i) => {
    if (p === current && !keeper.has(keyOf(p))) keeper.set(keyOf(p), i);
  });
  items.forEach((p, i) => {
    if (!keeper.has(keyOf(p))) keeper.set(keyOf(p), i);
  });
  const out: number[] = [];
  items.forEach((p, i) => {
    if (keeper.get(keyOf(p)) !== i) out.push(i);
  });
  return out;
}

/** "12 items · 1:04:10 · 3 chosen": the total of the lengths known so far (a "+" when some are not known yet). */
export function totalLength(items: string[], lengthOf: (path: string) => number | undefined, isPicture: (path: string) => boolean): { seconds: number; unknown: number } {
  let seconds = 0;
  let unknown = 0;
  for (const p of items) {
    if (isPicture(p)) continue;
    const l = lengthOf(p);
    if (l && Number.isFinite(l) && l > 0) seconds += l;
    else unknown++;
  }
  return { seconds, unknown };
}
