/**
 * The Files+View module's list columns, as data. One model for every list
 * (Files' Details, the viewer's Folder and Playlist): which columns exist,
 * their order, width, which are hidden, how a row is sorted by them. The
 * name column takes the space that is left; the others keep their width.
 */

export type Align = "left" | "right";

export interface ColumnDef<T> {
  id: string;
  label: string;
  /** Default width in px (the name column's is its minimum). */
  width: number;
  min?: number;
  max?: number;
  align?: Align;
  /** Never hidden, always first (the name). */
  fixed?: boolean;
  /** Hidden until asked for. */
  hiddenByDefault?: boolean;
  /** A sort value (numbers or text); no sort when absent. */
  sortValue?: (t: T) => string | number | null | undefined;
  /** Sorts biggest / newest first on the first click (dates, sizes, lengths). */
  descFirst?: boolean;
  /** The cell's text (for "fit to content" and the default cell). */
  text?: (t: T) => string;
}

export interface ColumnPrefs {
  /** Column ids in the order shown (unknown ids are dropped, new ones added at the end). */
  order: string[];
  /** Columns the user hid. */
  hidden: string[];
  /** Columns hidden by default that the user showed. */
  shown: string[];
  widths: Record<string, number>;
}

export interface SortSpec {
  col: string;
  desc: boolean;
}

export const emptyColumnPrefs = (): ColumnPrefs => ({ order: [], hidden: [], shown: [], widths: {} });

/** All column ids in the user's order (the fixed name column first, new columns at the end). */
function allIds<T>(defs: ColumnDef<T>[], p: ColumnPrefs): string[] {
  const known = new Set(defs.map((d) => d.id));
  const ids = [...p.order.filter((id) => known.has(id)), ...defs.map((d) => d.id).filter((id) => !p.order.includes(id))];
  const fixed = defs.filter((d) => d.fixed).map((d) => d.id);
  return [...fixed, ...ids.filter((id) => !fixed.includes(id))];
}

export function isShown<T>(defs: ColumnDef<T>[], p: ColumnPrefs, id: string): boolean {
  const d = defs.find((x) => x.id === id);
  if (!d) return false;
  if (d.fixed) return true;
  return d.hiddenByDefault ? p.shown.includes(id) : !p.hidden.includes(id);
}

/** The columns shown, in order, with their widths (the fixed name column first). */
export function visibleColumns<T>(defs: ColumnDef<T>[], p: ColumnPrefs): { def: ColumnDef<T>; width: number; set?: boolean }[] {
  const byId = new Map(defs.map((d) => [d.id, d]));
  return allIds(defs, p)
    .filter((id) => isShown(defs, p, id))
    .map((id) => byId.get(id)!)
    .map((def) => ({ def, width: clampWidth(def, p.widths[def.id] ?? def.width), set: p.widths[def.id] !== undefined }));
}

export function clampWidth<T>(d: ColumnDef<T>, w: number): number {
  return Math.round(Math.min(d.max ?? 800, Math.max(d.min ?? 40, w)));
}

/** Shows or hides a column. */
export function toggleColumn<T>(defs: ColumnDef<T>[], p: ColumnPrefs, id: string): ColumnPrefs {
  const d = defs.find((x) => x.id === id);
  if (!d || d.fixed) return p;
  const on = isShown(defs, p, id);
  if (d.hiddenByDefault) return { ...p, shown: on ? p.shown.filter((x) => x !== id) : [...p.shown, id] };
  return { ...p, hidden: on ? [...p.hidden, id] : p.hidden.filter((x) => x !== id) };
}

/** Moves column `id` to sit before `beforeId` (null: to the end). The name column stays first. */
export function moveColumn<T>(defs: ColumnDef<T>[], p: ColumnPrefs, id: string, beforeId: string | null): ColumnPrefs {
  if (defs.find((d) => d.id === id)?.fixed || id === beforeId) return p;
  const rest = allIds(defs, p).filter((x) => x !== id);
  const at = beforeId === null ? rest.length : rest.indexOf(beforeId);
  rest.splice(at < 0 ? rest.length : at, 0, id);
  return { ...p, order: rest };
}

export function setWidth<T>(defs: ColumnDef<T>[], p: ColumnPrefs, id: string, w: number): ColumnPrefs {
  const d = defs.find((x) => x.id === id);
  if (!d) return p;
  return { ...p, widths: { ...p.widths, [id]: clampWidth(d, w) } };
}

export function resetWidth(p: ColumnPrefs, id: string): ColumnPrefs {
  const widths = { ...p.widths };
  delete widths[id];
  return { ...p, widths };
}

/**
 * The CSS grid template: fixed px for every column but the name, which takes
 * what is left (never under its minimum, so a narrow list scrolls sideways).
 */
export function gridTemplate<T>(cols: { def: ColumnDef<T>; width: number; set?: boolean }[]): string {
  // The name takes what is left until the user drags its edge (or an arrow key moves it): then it keeps that width like the others.
  return cols.map((c) => (c.def.fixed && !c.set ? `minmax(${c.width}px, 1fr)` : `${c.width}px`)).join(" ");
}

/** The narrowest the row can be (for sideways scrolling). */
export function minRowWidth<T>(cols: { def: ColumnDef<T>; width: number }[], gap: number, pad: number): number {
  return cols.reduce((a, c) => a + c.width, 0) + Math.max(0, cols.length - 1) * gap + pad;
}

/** File Explorer's name order: "clip 2" before "clip 10", case and accents ignored. */
export const naturalCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

/** A click on a header: the same column flips, another starts in its natural direction. */
export function nextSort<T>(defs: ColumnDef<T>[], cur: SortSpec, col: string): SortSpec {
  if (cur.col === col) return { col, desc: !cur.desc };
  return { col, desc: !!defs.find((d) => d.id === col)?.descFirst };
}

/**
 * Sorts by a column; ties (and missing values, which go last) fall back to
 * the name so the order is stable. Folders first when `foldersFirst` says so.
 */
export function sortRows<T>(rows: T[], defs: ColumnDef<T>[], s: SortSpec, name: (t: T) => string, foldersFirst?: (t: T) => boolean): T[] {
  const d = defs.find((x) => x.id === s.col) ?? defs.find((x) => x.fixed);
  const val = d?.sortValue ?? ((t: T) => name(t));
  const dir = s.desc ? -1 : 1;
  const keyed = rows.map((t, i) => ({ t, i, v: val(t), n: name(t), f: foldersFirst?.(t) ? 0 : 1 }));
  keyed.sort((a, b) => {
    if (a.f !== b.f) return a.f - b.f;
    const av = a.v;
    const bv = b.v;
    const am = av === null || av === undefined || av === "";
    const bm = bv === null || bv === undefined || bv === "";
    if (am !== bm) return am ? 1 : -1;
    let c = 0;
    if (!am) c = typeof av === "number" && typeof bv === "number" ? av - bv : naturalCompare(String(av), String(bv));
    if (c) return c * dir;
    return naturalCompare(a.n, b.n) * (s.col === (defs.find((x) => x.fixed)?.id ?? "") ? dir : 1) || a.i - b.i;
  });
  return keyed.map((k) => k.t);
}

/** Reads column prefs saved as JSON (anything odd gives the defaults). */
export function parseColumnPrefs(raw: unknown): ColumnPrefs {
  const o = (raw && typeof raw === "object" ? raw : {}) as Partial<ColumnPrefs>;
  const strs = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : []);
  const widths: Record<string, number> = {};
  if (o.widths && typeof o.widths === "object") for (const [k, v] of Object.entries(o.widths)) if (typeof v === "number" && Number.isFinite(v)) widths[k] = v;
  return { order: strs(o.order), hidden: strs(o.hidden), shown: strs(o.shown), widths };
}
