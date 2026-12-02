/**
 * Sorting the playlist by a column. Pure logic (the panel loads the facts):
 * the same click rule as every Files list (a first click sorts the natural
 * way, a second reverses it), files without a value (a date not read yet, a
 * length a header did not give) always go last, and ties fall back to the name
 * so the order is stable. `isSortedBy` says whether the list still is in that
 * order, so the arrow disappears the moment you reorder by hand (or undo).
 */
import { dirOf, baseName, kindOf } from "./playlist";

export interface SortSpec {
  /** "" = no sort: the list is in your own order. */
  col: string;
  desc: boolean;
}
export interface Stat {
  size: number;
  modifiedMs: number;
}
export interface SortCtx {
  stat: (path: string) => Stat | undefined;
  length: (path: string) => number | null | undefined;
}

export const NO_SORT: SortSpec = { col: "", desc: false };
/** Newest, biggest and longest first on the first click. */
export const DESC_FIRST: ReadonlySet<string> = new Set(["date", "size", "length"]);
export const SORT_LABEL: Record<string, string> = { name: "name", length: "length", date: "date", size: "size", folder: "folder", kind: "kind" };

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
const RANK = { video: 0, audio: 1, picture: 2 } as const;

/** The next sort after a click on `col`: the same column that is sorted now flips, another starts its natural way. */
export function nextSpec(cur: SortSpec | null, col: string): SortSpec {
  if (cur && cur.col === col) return { col, desc: !cur.desc };
  return { col, desc: DESC_FIRST.has(col) };
}

/** A number (or text) per file for the column; null = unknown (goes last). */
function keyOf(col: string, p: string, ctx: SortCtx): number | string | null {
  switch (col) {
    case "date":
      return ctx.stat(p)?.modifiedMs ?? null;
    case "size":
      return ctx.stat(p)?.size ?? null;
    case "length": {
      const l = ctx.length(p);
      return l == null || !Number.isFinite(l) || l <= 0 ? null : l;
    }
    case "kind":
      return RANK[kindOf(p)];
    case "folder":
      return dirOf(p);
    default:
      return baseName(p);
  }
}

export function compareFor(spec: SortSpec, ctx: SortCtx): (a: string, b: string) => number {
  const dir = spec.desc ? -1 : 1;
  return (a, b) => {
    const x = keyOf(spec.col, a, ctx);
    const y = keyOf(spec.col, b, ctx);
    if ((x === null) !== (y === null)) return x === null ? 1 : -1;
    let c = 0;
    if (x !== null && y !== null) c = typeof x === "number" && typeof y === "number" ? x - y : byName(String(x), String(y));
    if (c) return c * dir;
    // Ties: the name, the way round the name column is going.
    const n = byName(baseName(a), baseName(b));
    return spec.col === "name" ? n * dir : n;
  };
}

export function sortByColumn(items: string[], spec: SortSpec, ctx: SortCtx): string[] {
  if (!spec.col) return items.slice();
  const cmp = compareFor(spec, ctx);
  return items
    .map((p, i) => ({ p, i }))
    .sort((a, b) => cmp(a.p, b.p) || a.i - b.i)
    .map((x) => x.p);
}

export function isSortedBy(items: string[], spec: SortSpec, ctx: SortCtx): boolean {
  if (!spec.col || items.length < 2) return !!spec.col;
  const cmp = compareFor(spec, ctx);
  for (let i = 1; i < items.length; i++) if (cmp(items[i - 1], items[i]) > 0) return false;
  return true;
}

/** `order` with what is no longer in `now` dropped and what is new put at the end (the way "Unsorted" brings your own order back). */
export function restoreOrder(order: string[], now: string[]): string[] {
  const set = new Set(now);
  const kept = order.filter((p) => set.has(p));
  const have = new Set(kept);
  return [...kept, ...now.filter((p) => !have.has(p))];
}
