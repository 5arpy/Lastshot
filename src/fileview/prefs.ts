/**
 * The Files+View module's layout settings: per list (the viewer's Folder and
 * Playlist lists, Files' Details) the columns, thumbnails, names and row
 * density; and the viewer's side panel (width, dock, tab, follow). One store
 * per window, kept in the browser store, with a change event so Settings and
 * every open list stay in step. Every value has a Reset.
 */
import { useSyncExternalStore } from "react";
import { emptyColumnPrefs, parseColumnPrefs, type ColumnPrefs, type SortSpec } from "./columns";

export type ThumbMode = "off" | "hover" | "always";
export type NameMode = "start" | "middle" | "end";
export type Density = "compact" | "comfortable";
export type ListKind = "browse" | "queue" | "files";
export type Dock = "right" | "left" | "bottom";

export interface ListPrefs {
  cols: ColumnPrefs;
  /** Off; a picture in the hover card only; a picture on every row. */
  thumbs: ThumbMode;
  /** The row picture's height in px (the row grows with it). */
  thumbSize: number;
  /** Where a long name is cut: its end ("…"), the middle (both ends stay), or its start (the end shows). */
  names: NameMode;
  density: Density;
  /** A card with a bigger picture and the facts when the pointer rests on a row. */
  hoverCard: boolean;
  sort: SortSpec;
  /** File extensions shown. */
  extensions: boolean;
}

export interface SidePrefs {
  open: boolean;
  tab: "folder" | "queue";
  width: number;
  height: number;
  dock: Dock;
  /** The Folder list follows the playing file into its folder (unless you browsed away). */
  follow: boolean;
  /** The folder tree above the Folder list. */
  tree: boolean;
  treeH: number;
}

export interface ModulePrefs {
  lists: Record<ListKind, ListPrefs>;
  side: SidePrefs;
  /** A file opened from Files shows in the same tab (Esc goes back), not a new viewer tab. */
  openInPlace: boolean;
  /** Songs, pictures and other videos (not clips) opened from Files: Lastshot's viewer or their default app. */
  openOthers: "viewer" | "app";
  /** A new-tab gesture (Ctrl+click, middle-click) on something a tab already shows: go to that tab, or open another one. */
  openAgain: "goto" | "another";
}

export const THUMB_MIN = 16;
export const THUMB_MAX = 120;
export const SIDE_MIN = 220;
export const SIDE_MAX = 900;
export const SIDE_DEFAULT = 340;

const LIST_DEFAULTS: Record<ListKind, ListPrefs> = {
  browse: { cols: emptyColumnPrefs(), thumbs: "always", thumbSize: 28, names: "middle", density: "comfortable", hoverCard: true, sort: { col: "name", desc: false }, extensions: true },
  queue: { cols: emptyColumnPrefs(), thumbs: "always", thumbSize: 28, names: "middle", density: "comfortable", hoverCard: true, sort: { col: "", desc: false }, extensions: true },
  files: { cols: emptyColumnPrefs(), thumbs: "always", thumbSize: 18, names: "middle", density: "comfortable", hoverCard: false, sort: { col: "date", desc: true }, extensions: true },
};
const SIDE_DEFAULTS: SidePrefs = { open: true, tab: "folder", width: SIDE_DEFAULT, height: 260, dock: "right", follow: true, tree: false, treeH: 160 };
export const DEFAULT_MODULE_PREFS: ModulePrefs = { lists: LIST_DEFAULTS, side: SIDE_DEFAULTS, openInPlace: true, openOthers: "viewer", openAgain: "another" };

const KEY = "lastshot.fileview.v1";
const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const pick = <T extends string>(v: unknown, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);

function parseList(o: Partial<ListPrefs> | undefined, d: ListPrefs): ListPrefs {
  const x = o && typeof o === "object" ? o : {};
  const sort = x.sort && typeof x.sort.col === "string" ? { col: x.sort.col, desc: !!x.sort.desc } : d.sort;
  return {
    cols: parseColumnPrefs(x.cols),
    thumbs: pick(x.thumbs, ["off", "hover", "always"] as const, d.thumbs),
    thumbSize: clamp(x.thumbSize, THUMB_MIN, THUMB_MAX, d.thumbSize),
    names: pick(x.names, ["start", "middle", "end"] as const, d.names),
    density: pick(x.density, ["compact", "comfortable"] as const, d.density),
    hoverCard: typeof x.hoverCard === "boolean" ? x.hoverCard : d.hoverCard,
    sort,
    extensions: typeof x.extensions === "boolean" ? x.extensions : d.extensions,
  };
}

export function parseModulePrefs(raw: unknown): ModulePrefs {
  const o = (raw && typeof raw === "object" ? raw : {}) as Partial<ModulePrefs> & { lists?: Partial<Record<ListKind, Partial<ListPrefs>>> };
  const s = (o.side ?? {}) as Partial<SidePrefs>;
  return {
    lists: {
      browse: parseList(o.lists?.browse, LIST_DEFAULTS.browse),
      queue: parseList(o.lists?.queue, LIST_DEFAULTS.queue),
      files: parseList(o.lists?.files, LIST_DEFAULTS.files),
    },
    side: {
      open: typeof s.open === "boolean" ? s.open : SIDE_DEFAULTS.open,
      tab: pick(s.tab, ["folder", "queue"] as const, SIDE_DEFAULTS.tab),
      width: clamp(s.width, SIDE_MIN, SIDE_MAX, SIDE_DEFAULTS.width),
      height: clamp(s.height, 120, 800, SIDE_DEFAULTS.height),
      dock: pick(s.dock, ["right", "left", "bottom"] as const, SIDE_DEFAULTS.dock),
      follow: typeof s.follow === "boolean" ? s.follow : SIDE_DEFAULTS.follow,
      tree: typeof s.tree === "boolean" ? s.tree : SIDE_DEFAULTS.tree,
      treeH: clamp(s.treeH, 60, 600, SIDE_DEFAULTS.treeH),
    },
    openInPlace: typeof o.openInPlace === "boolean" ? o.openInPlace : true,
    openOthers: o.openOthers === "app" ? "app" : "viewer",
    openAgain: o.openAgain === "goto" ? "goto" : "another",
  };
}

let cache: ModulePrefs | null = null;
const subs = new Set<() => void>();
function read(): ModulePrefs {
  if (cache) return cache;
  try {
    cache = parseModulePrefs(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    cache = parseModulePrefs(null);
  }
  return cache;
}
function write(next: ModulePrefs) {
  cache = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* a convenience: the lists still work */
  }
  subs.forEach((f) => f());
}
if (typeof window !== "undefined") {
  // Another window changed them (Settings in its own window, a second viewer).
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    cache = null;
    subs.forEach((f) => f());
  });
}

export const modulePrefs = {
  get: read,
  subscribe: (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  },
  setList: (kind: ListKind, patch: Partial<ListPrefs> | ((l: ListPrefs) => Partial<ListPrefs>)) => {
    const cur = read();
    const p = typeof patch === "function" ? patch(cur.lists[kind]) : patch;
    write({ ...cur, lists: { ...cur.lists, [kind]: { ...cur.lists[kind], ...p } } });
  },
  setSide: (patch: Partial<SidePrefs>) => {
    const cur = read();
    write({ ...cur, side: { ...cur.side, ...patch } });
  },
  set: (patch: Partial<Pick<ModulePrefs, "openInPlace" | "openOthers" | "openAgain">>) => write({ ...read(), ...patch }),
  resetList: (kind: ListKind) => {
    const cur = read();
    write({ ...cur, lists: { ...cur.lists, [kind]: LIST_DEFAULTS[kind] } });
  },
  resetAll: () => write(parseModulePrefs(null)),
  /** Puts a whole saved set back (an import, an Undo): checked like a file read, so a bad one cannot break the lists. */
  replaceAll: (raw: unknown) => write(parseModulePrefs(raw)),
  /** For tests. */
  _drop: () => {
    cache = null;
  },
};

export function useModulePrefs(): ModulePrefs {
  return useSyncExternalStore(modulePrefs.subscribe, modulePrefs.get, modulePrefs.get);
}

/** Row height for a list: the density, or the picture plus a little air when pictures are on rows. */
export function rowHeight(l: ListPrefs): number {
  const base = l.density === "compact" ? 24 : 30;
  return l.thumbs === "always" ? Math.max(base, l.thumbSize + 6) : base;
}

/** The Clips and list rows of Settings as the values those rows show (one place for Settings and its history steps, card T14). */
export function moduleRow(m: ModulePrefs = read()): Record<string, unknown> {
  const l = m.lists;
  return { openInPlace: m.openInPlace, openOthers: m.openOthers, openAgain: m.openAgain, side: m.side.open ? m.side.dock : "off", follow: m.side.follow, pictures: l.files.thumbs === "always" || l.browse.thumbs === "always" || l.queue.thumbs === "always", names: l.queue.names, all: m };
}
/** Puts row values (as `moduleRow` gives them) back: the side panel's place, pictures and names on every list, `all` the whole set. */
export function putModuleRow(p: Record<string, unknown>): void {
  if (p.all !== undefined) modulePrefs.replaceAll(p.all);
  const top = Object.fromEntries(Object.entries(p).filter(([k]) => k === "openInPlace" || k === "openOthers" || k === "openAgain"));
  if (Object.keys(top).length) modulePrefs.set(top);
  if (p.side !== undefined) modulePrefs.setSide(p.side === "off" ? { open: false } : { open: true, dock: p.side === "left" ? "left" : "right" });
  if (p.follow !== undefined) modulePrefs.setSide({ follow: !!p.follow });
  for (const k of ["files", "browse", "queue"] as const) {
    if (p.pictures !== undefined) modulePrefs.setList(k, { thumbs: p.pictures ? "always" : "off" });
    if (p.names === "start" || p.names === "middle" || p.names === "end") modulePrefs.setList(k, { names: p.names });
  }
}
