/**
 * Clips library as a file manager (pure logic, unit-tested): what is inside a
 * folder, the "All clips" and "Recent" views, search, sorting, the path bar
 * and back / forward history.
 *
 * Paths are Windows paths. Folders are compared without letter case.
 */
import type { ClipMetadata } from "./types";

export type Loc =
  | { kind: "folder"; path: string }
  | { kind: "all" }
  | { kind: "recent" }
  /** Starred clips, from every library folder. */
  | { kind: "starred" }
  /** Clips with one tag. */
  | { kind: "tag"; tag: string }
  /** This PC: the drives. */
  | { kind: "pc" };
export type SortCol = "name" | "game" | "date" | "length" | "size" | "resolution";
export interface SortSpec {
  col: SortCol;
  desc: boolean;
}

export interface FolderEntry {
  kind: "folder";
  path: string;
  name: string;
  /** Clips in it and its subfolders. */
  count: number;
  bytes: number;
  /** Newest clip inside (for the folder's picture). */
  latest: ClipMetadata | null;
  /** An extra library folder shown at the top level. */
  external?: boolean;
  /** When the folder itself changed (from a real listing). */
  modified?: number;
}
export interface ClipEntry {
  kind: "clip";
  clip: ClipMetadata;
}
/** Any other file in a folder (a picture, a clip not scanned yet, a note…). */
export interface FileEntry {
  kind: "file";
  path: string;
  name: string;
  size: number;
  modified: number;
  readonly?: boolean;
}
export type Entry = FolderEntry | ClipEntry | FileEntry;

export const entryPath = (e: Entry) => (e.kind === "clip" ? e.clip.path : e.path);
export const entryName = (e: Entry) => (e.kind === "clip" ? e.clip.file_name : e.name);
export const isFolder = (e: Entry): e is FolderEntry => e.kind === "folder";

export function normPath(p: string): string {
  return p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}
export function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}
export function parentOf(p: string): string {
  const s = p.replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  const r = i > 0 ? s.slice(0, i) : s;
  return /^[A-Za-z]:$/.test(r) ? `${r}\\` : r;
}
export function baseName(p: string): string {
  const s = p.replace(/[\\/]+$/, "");
  return s.slice(Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/")) + 1);
}
/**
 * Windows' own folders, which Lastshot never changes (the app checks the
 * real ones too): Windows, Program Files, ProgramData on any drive. With
 * `item` (rename, move, delete) also a whole drive or network share.
 */
export function systemPath(p: string, item = false): boolean {
  const s = normPath(p).replace(/\\+$/, "");
  if (/(^|\\)\.\.(\\|$)/.test(s)) return true;
  if (item && (/^[a-z]:$/.test(s) || /^\\\\[^\\]+\\[^\\]+$/.test(s))) return true;
  return /^[a-z]:\\(windows|program files|program files \(x86\)|programdata)(\\|$)/.test(s);
}

/** Whether `p` is inside `dir` (not equal). */
export function isInside(p: string, dir: string): boolean {
  const a = normPath(p);
  const d = normPath(dir);
  return a.length > d.length + 1 && a.startsWith(d + "\\");
}

/** What a file name says: the app and kind. Mirrors `appname::parse_file_name`. */
export interface ParsedName {
  app: string | null;
  kind: string | null;
  /** "YYYY-MM-DD HH-MM-SS" */
  stamp: string | null;
}
const STAMP = /^\d{4}-\d\d-\d\d \d\d-\d\d-\d\d$/;
export function parseClipName(fileName: string): ParsedName {
  const stem = fileName.replace(/\.[^.]+$/, "");
  for (const [prefix, kind] of [
    ["Lastshot_Recording_", "Recording"],
    ["Lastshot_Edit_", "Edit"],
    ["Lastshot_", null],
    ["ClipFlow_", null],
  ] as const) {
    if (stem.startsWith(prefix)) {
      const t = stem.slice(prefix.length, prefix.length + 19).replace("_", " ");
      return { app: null, kind, stamp: STAMP.test(t) ? t : null };
    }
  }
  const base = stem.replace(/(?:_\d+| ?\(\d+\))$/, "").trimEnd();
  if (base.length >= 20) {
    const stamp = base.slice(-19);
    const head = base.slice(0, -19);
    if (STAMP.test(stamp) && head.endsWith(" ")) {
      const h = head.trimEnd();
      for (const k of ["Recording", "Edit", "Screenshot"]) {
        if (h.endsWith(k)) {
          const app = h.slice(0, -k.length).trimEnd();
          return { app: app || null, kind: k, stamp };
        }
      }
      return { app: h || null, kind: null, stamp };
    }
  }
  return { app: null, kind: null, stamp: null };
}

/** The game / app a clip belongs to: its folder tag, else its file name. */
export function clipGame(c: ClipMetadata): string {
  const g = c.game ?? parseClipName(c.file_name).app;
  return g && g !== "Desktop" ? g : "";
}

export function displayName(c: ClipMetadata): string {
  return c.file_name.replace(/\.mp4$/i, "");
}

/**
 * The folders and clips directly inside `dir`. `dirs` are all known folders
 * (also empty ones); `externals` are extra library folders shown as folders
 * at the top level (`dir` = the save folder).
 */
export function folderContents(
  clips: readonly ClipMetadata[],
  dirs: readonly string[],
  dir: string,
  externals: readonly string[] = [],
): Entry[] {
  const d = normPath(dir);
  const folders = new Map<string, FolderEntry>();
  const ensure = (path: string, external = false) => {
    const k = normPath(path);
    let f = folders.get(k);
    if (!f) {
      f = { kind: "folder", path, name: baseName(path), count: 0, bytes: 0, latest: null, external: external || undefined };
      folders.set(k, f);
    }
    return f;
  };
  const childOf = (p: string): string | null => {
    const n = normPath(p);
    if (!n.startsWith(d + "\\")) return null;
    const rest = p.replace(/\//g, "\\").slice(d.length + 1);
    const seg = rest.split("\\")[0];
    return seg ? p.replace(/\//g, "\\").slice(0, d.length + 1 + seg.length) : null;
  };
  for (const x of dirs) {
    const c = childOf(x);
    if (c) ensure(c);
  }
  for (const x of externals) if (!isInside(x, dir) && !samePath(x, dir)) ensure(x, true);
  const out: Entry[] = [];
  for (const c of clips) {
    const parent = parentOf(c.path);
    if (samePath(parent, dir)) {
      out.push({ kind: "clip", clip: c });
      continue;
    }
    let f: FolderEntry | null = null;
    const sub = childOf(c.path);
    if (sub && !samePath(sub, c.path)) f = ensure(sub);
    else {
      const ext = externals.find((e) => samePath(parent, e) || isInside(c.path, e));
      if (ext && !isInside(ext, dir)) f = folders.get(normPath(ext)) ?? null;
    }
    if (f) {
      f.count++;
      f.bytes += c.size_bytes;
      if (!f.latest || c.created_unix_ms > f.latest.created_unix_ms) f.latest = c;
    }
  }
  return [...folders.values(), ...out];
}

export const byNewest = (a: ClipMetadata, b: ClipMetadata) => b.created_unix_ms - a.created_unix_ms;

export function allClips(clips: readonly ClipMetadata[]): Entry[] {
  return [...clips].sort(byNewest).map((clip) => ({ kind: "clip" as const, clip }));
}

/** Clips from the last 7 days (at most 200), newest first. */
export function recentClips(clips: readonly ClipMetadata[], now = Date.now()): Entry[] {
  const from = now - 7 * 24 * 3600 * 1000;
  return [...clips]
    .filter((c) => c.created_unix_ms >= from)
    .sort(byNewest)
    .slice(0, 200)
    .map((clip) => ({ kind: "clip" as const, clip }));
}

/**
 * A search as typed (the same rules as the Rust side, src-tauri/src/fs_search.rs):
 * words (all must match), "a phrase", -not, wildcards (*.mp4, r?d*), ext:png,jpg,
 * is:folder or is:file.
 */
export interface SearchQuery {
  words: string[];
  not: string[];
  globs: RegExp[];
  exts: string[];
  kind: "any" | "file" | "folder";
  /** `size:>100mb`, `size:large` (bytes; a size filter leaves folders out, like Explorer). */
  minSize?: number;
  maxSize?: number;
  /** `date:today`, `date:7d`, `date:>2026-01-01` (ms since 1970, resolved on the local clock). */
  after?: number;
  before?: number;
  /** `game:valorant` (a clip's game; on disk, part of the name). */
  games: string[];
}

/** `kind:` words and the extensions they stand for. */
export const KIND_EXTS: Record<string, string[]> = {
  video: ["mp4", "mkv", "mov", "webm", "avi", "wmv", "flv", "m4v", "ts", "mts"],
  picture: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "avif", "svg", "ico"],
  audio: ["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "wma"],
  document: ["txt", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "md", "rtf", "csv", "json", "odt"],
  archive: ["zip", "7z", "rar", "tar", "gz", "xz", "bz2", "zst"],
  app: ["exe", "msi", "lnk", "bat", "cmd", "ps1"],
};
const KIND_ALIAS: Record<string, string> = {
  video: "video", videos: "video", movie: "video", clip: "video", clips: "video",
  picture: "picture", pictures: "picture", image: "picture", images: "picture", photo: "picture", photos: "picture", pic: "picture", screenshot: "picture", screenshots: "picture",
  audio: "audio", music: "audio", sound: "audio", song: "audio", songs: "audio",
  doc: "document", docs: "document", document: "document", documents: "document", text: "document",
  archive: "archive", archives: "archive", zip: "archive", compressed: "archive",
  app: "app", apps: "app", program: "app", programs: "app",
};

/** `100mb`, `1.5 GB`, `20k`, `512` → bytes (null when it is not a size). */
export function parseSize(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(k|m|g|t)?i?b?$/i.exec(s.trim());
  if (!m) return null;
  const unit = (m[2] ?? "").toLowerCase();
  const mult = unit === "k" ? 1024 : unit === "m" ? 1024 ** 2 : unit === "g" ? 1024 ** 3 : unit === "t" ? 1024 ** 4 : 1;
  return Math.round(parseFloat(m[1]) * mult);
}
const SIZE_WORDS: Record<string, [number | undefined, number | undefined]> = {
  empty: [undefined, 0],
  tiny: [undefined, 16 * 1024],
  small: [undefined, 1024 ** 2],
  medium: [1024 ** 2, 128 * 1024 ** 2],
  large: [128 * 1024 ** 2, 1024 ** 3],
  huge: [1024 ** 3, 4 * 1024 ** 3],
  gigantic: [4 * 1024 ** 3, undefined],
};

/** Local midnight of the day `now` is in. */
const dayStart = (now: number) => {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
/** `today`, `yesterday`, `week`, `month`, `year`, `7d`, `2w`, `3m`, `>2026-01-01`, `<2026-01-01`, `2026-11-30` → [after, before). */
export function parseDate(v: string, now = Date.now()): [number | undefined, number | undefined] | null {
  const DAY = 86_400_000;
  const t = dayStart(now);
  switch (v) {
    case "today":
      return [t, undefined];
    case "yesterday":
      return [t - DAY, t];
    case "week":
    case "thisweek":
      return [t - 6 * DAY, undefined];
    case "month":
    case "thismonth": {
      const d = new Date(now);
      return [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), undefined];
    }
    case "year":
    case "thisyear":
      return [new Date(new Date(now).getFullYear(), 0, 1).getTime(), undefined];
  }
  const rel = /^(\d+)(d|w|m|y)$/.exec(v);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const days = rel[2] === "d" ? n : rel[2] === "w" ? n * 7 : rel[2] === "m" ? n * 30 : n * 365;
    return [t - (days - 1) * DAY, undefined];
  }
  const abs = /^(>=?|<=?)?(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(v);
  if (abs) {
    const from = new Date(+abs[2], +abs[3] - 1, abs[4] ? +abs[4] : 1).getTime();
    const to = abs[4] ? from + DAY : new Date(+abs[2], +abs[3], 1).getTime();
    if (abs[1]?.startsWith(">")) return [abs[1] === ">=" ? from : to, undefined];
    if (abs[1]?.startsWith("<")) return [undefined, abs[1] === "<=" ? to : from];
    return [from, to];
  }
  return null;
}

export function parseQuery(input: string, now = Date.now()): SearchQuery {
  const out: SearchQuery = { words: [], not: [], globs: [], exts: [], kind: "any", games: [] };
  const toks: string[] = [];
  let cur = "";
  let quoted = false;
  for (const c of input) {
    if (c === '"') quoted = !quoted;
    else if (/\s/.test(c) && !quoted) {
      if (cur) toks.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur) toks.push(cur);
  for (const t of toks) {
    const l = t.toLowerCase();
    const ext = /^(?:ext|type):(.*)$/.exec(l);
    const is = /^(?:is|kind):(.*)$/.exec(l);
    const size = /^size:(.*)$/.exec(l);
    const date = /^(?:date|modified|dm):(.*)$/.exec(l);
    const game = /^game:(.+)$/.exec(l);
    if (ext) out.exts.push(...ext[1].split(/[,;|]/).map((e) => e.trim().replace(/^[.*]+/, "")).filter(Boolean));
    else if (is) {
      for (const k of is[1].split(/[,;|]/)) {
        if (/^(folders?|dir|directory)$/.test(k)) out.kind = "folder";
        else if (/^files?$/.test(k)) out.kind = "file";
        else if (KIND_ALIAS[k]) out.exts.push(...KIND_EXTS[KIND_ALIAS[k]]);
      }
    } else if (size) {
      const v = size[1];
      const w = SIZE_WORDS[v];
      const cmp = /^(>=?|<=?)(.+)$/.exec(v);
      if (w) [out.minSize, out.maxSize] = w;
      else if (cmp && parseSize(cmp[2]) !== null) {
        if (cmp[1].startsWith(">")) out.minSize = parseSize(cmp[2])!;
        else out.maxSize = parseSize(cmp[2])!;
      }
    } else if (date) {
      const r = parseDate(date[1], now);
      if (r) [out.after, out.before] = r;
    } else if (game) out.games.push(game[1]);
    else if (l.length > 1 && l.startsWith("-")) out.not.push(l.slice(1));
    else if (/[*?]/.test(l)) out.globs.push(new RegExp("^" + l.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "s"));
    else out.words.push(l);
  }
  return out;
}

/** Nothing to look for yet (only "-x" or "ext:" with no value). */
export const queryEmpty = (q: SearchQuery) =>
  !q.words.length && !q.globs.length && !q.exts.length && q.kind === "any" && !q.games.length && q.minSize === undefined && q.maxSize === undefined && q.after === undefined && q.before === undefined;

/** The name test plus size, date and game (`game` = a clip's game; files on disk have none and match by name). */
export function entryMatches(q: SearchQuery, name: string, dir: boolean, o: { extra?: string; size?: number; modified?: number; game?: string } = {}): boolean {
  if ((q.minSize !== undefined || q.maxSize !== undefined) && (dir || o.size === undefined || (q.minSize !== undefined && o.size < q.minSize) || (q.maxSize !== undefined && o.size > q.maxSize))) return false;
  if ((q.after !== undefined || q.before !== undefined) && (o.modified === undefined || (q.after !== undefined && o.modified < q.after) || (q.before !== undefined && o.modified >= q.before))) return false;
  if (q.games.length) {
    const g = (o.game ?? "").toLowerCase();
    const lower = name.toLowerCase();
    if (!q.games.every((x) => (g ? g.includes(x) : lower.includes(x)))) return false;
  }
  return nameMatches(q, name, dir, o.extra ?? "");
}

/** Whether a name fits; `extra` is more text the words may also match (a clip's game, tags). */
export function nameMatches(q: SearchQuery, name: string, dir: boolean, extra = ""): boolean {
  if ((q.kind === "file" && dir) || (q.kind === "folder" && !dir)) return false;
  const lower = name.toLowerCase();
  if (q.exts.length) {
    const i = lower.lastIndexOf(".");
    if (dir || i < 0 || !q.exts.includes(lower.slice(i + 1))) return false;
  }
  const hay = extra ? lower + " | " + extra.toLowerCase() : lower;
  return q.words.every((w) => hay.includes(w)) && !q.not.some((w) => lower.includes(w)) && q.globs.every((g) => g.test(lower));
}

/** Search: in the current folder (and its subfolders), or everywhere. */
export function searchClips(clips: readonly ClipMetadata[], q: string, within: string | null): Entry[] {
  const pq = parseQuery(q);
  if (queryEmpty(pq)) return [];
  return clips
    .filter((c) => (!within || isInside(c.path, within)) && entryMatches(pq, c.file_name, false, { extra: [c.title, clipGame(c), ...c.tags].join(" | "), size: c.size_bytes, modified: c.created_unix_ms, game: clipGame(c) }))
    .sort(byNewest)
    .map((clip) => ({ kind: "clip" as const, clip }));
}

function key(e: Entry, col: SortCol): number | string {
  if (e.kind === "file") {
    switch (col) {
      case "date":
        return e.modified;
      case "size":
        return e.size;
      case "name":
        return e.name.toLowerCase();
      default:
        return col === "game" ? "" : 0;
    }
  }
  if (e.kind === "folder") {
    switch (col) {
      case "date":
        return e.latest?.created_unix_ms ?? e.modified ?? 0;
      case "size":
        return e.bytes;
      case "length":
        return e.count;
      default:
        return e.name.toLowerCase();
    }
  }
  const c = e.clip;
  switch (col) {
    case "name":
      return displayName(c).toLowerCase();
    case "game":
      return clipGame(c).toLowerCase();
    case "date":
      return c.created_unix_ms;
    case "length":
      return c.duration_seconds;
    case "size":
      return c.size_bytes;
    case "resolution":
      return c.width * c.height;
  }
}

/** Folders first (like File Explorer), each group sorted by the column. */
export function sortEntries(entries: readonly Entry[], spec: SortSpec): Entry[] {
  const dir = spec.desc ? -1 : 1;
  const cmp = (a: Entry, b: Entry) => {
    const ka = key(a, spec.col);
    const kb = key(b, spec.col);
    const r = typeof ka === "number" && typeof kb === "number" ? ka - kb : String(ka).localeCompare(String(kb), undefined, { numeric: true });
    return r !== 0 ? r * dir : entryPath(a).localeCompare(entryPath(b));
  };
  const folders = entries.filter((e) => e.kind === "folder").sort(cmp);
  const files = entries.filter((e) => e.kind !== "folder").sort(cmp);
  return [...folders, ...files];
}

export interface Crumb {
  label: string;
  loc: Loc;
}

/** `C:\` or `\server\share`, or null for a path that has no root we know. */
export function rootOf(p: string): string | null {
  const s = p.replace(/\//g, "\\");
  const d = /^[A-Za-z]:/.exec(s);
  if (d) return `${d[0]}\\`;
  const u = /^\\\\[^\\]+\\[^\\]+/.exec(s);
  return u ? u[0] : null;
}
/** A drive root such as `C:\` (nothing above it but This PC). */
export const isRoot = (p: string) => {
  const r = rootOf(p);
  return !!r && normPath(r) === normPath(p);
};

/** The real path as clickable pieces: `C:` › `Users` › `You`. */
export function pathCrumbs(path: string): { label: string; path: string }[] {
  const full = path.replace(/\//g, "\\").replace(/\\+$/, "");
  const root = rootOf(full) ?? rootOf(`${full}\\`);
  if (!root) return [{ label: full || path, path }];
  const out = [{ label: root.replace(/\\$/, ""), path: root }];
  let p = root.replace(/\\+$/, "");
  for (const seg of full.slice(p.length).split("\\").filter(Boolean)) {
    p = `${p}\\${seg}`;
    out.push({ label: seg, path: p });
  }
  return out;
}

/**
 * Path bar. A folder shows its real path (`C:` › Users › You › Videos), so you can
 * see and click every level; the places that are not folders show "Clips › Recent".
 */
export function breadcrumb(loc: Loc, saveDir: string, _externals: readonly string[] = []): Crumb[] {
  const top: Crumb = { label: "Clips", loc: { kind: "folder", path: saveDir } };
  switch (loc.kind) {
    case "all":
      return [top, { label: "All clips", loc }];
    case "recent":
      return [top, { label: "Recent", loc }];
    case "starred":
      return [top, { label: "Starred", loc }];
    case "tag":
      return [top, { label: `#${loc.tag}`, loc }];
    case "pc":
      return [{ label: "This PC", loc }];
    default:
      return pathCrumbs(loc.path).map((c) => ({ label: c.label, loc: { kind: "folder" as const, path: c.path } }));
  }
}

/** What the path box holds when you click it: the real path, or the name of the place. Never empty. */
export function locText(loc: Loc): string {
  switch (loc.kind) {
    case "folder":
      return loc.path;
    case "all":
      return "lastshot://clips/all";
    case "recent":
      return "lastshot://clips/recent";
    case "starred":
      return "lastshot://clips/starred";
    case "tag":
      return `lastshot://clips/tag/${encodeURIComponent(loc.tag)}`;
    case "pc":
      return "lastshot://clips/pc";
  }
}

/** A `lastshot://clips/...` address (or a place's name) as a place, or null. */
export function placeOfText(text: string): Loc | null {
  const t = text.trim().replace(/[\\/]+$/, "");
  const m = /^lastshot:\/\/(?:clips|files|explorer)(?:\/(.*))?$/i.exec(t);
  const sub = m ? (m[1] ?? "").toLowerCase() : null;
  if (sub !== null) {
    if (sub === "" || sub === "all") return { kind: "all" };
    if (sub === "recent") return { kind: "recent" };
    if (sub === "starred") return { kind: "starred" };
    if (sub === "pc") return { kind: "pc" };
    if (sub.startsWith("tag/")) {
      // A broken "%" (typed by hand) is taken as it is, never an error.
      const raw = m![1].slice(4);
      let tag = raw;
      try {
        tag = decodeURIComponent(raw);
      } catch {
        /* as typed */
      }
      return { kind: "tag", tag };
    }
    return null;
  }
  if (/^(all|all clips|clips|library)$/i.test(t)) return { kind: "all" };
  if (/^recent$/i.test(t)) return { kind: "recent" };
  if (/^starred$/i.test(t)) return { kind: "starred" };
  if (/^(this pc|pc|computer|my computer)$/i.test(t)) return { kind: "pc" };
  return null;
}

/** One level up: the parent folder (a drive goes up to This PC), or null at This PC. */
export function upOf(loc: Loc, saveDir: string, _externals: readonly string[] = []): Loc | null {
  if (loc.kind === "pc") return null;
  if (loc.kind !== "folder") return { kind: "folder", path: saveDir };
  if (isRoot(loc.path) || !rootOf(loc.path)) return { kind: "pc" };
  return { kind: "folder", path: parentOf(loc.path) };
}

export function sameLoc(a: Loc, b: Loc): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "folder") return samePath(a.path, (b as { path: string }).path);
  if (a.kind === "tag") return a.tag === (b as { tag: string }).tag;
  return true;
}

/** Starred clips, newest first. */
export function starredClips(clips: readonly ClipMetadata[]): Entry[] {
  return [...clips].filter((c) => c.favorite).sort(byNewest).map((clip) => ({ kind: "clip" as const, clip }));
}
/** Clips with one tag, newest first. */
export function taggedClips(clips: readonly ClipMetadata[], tag: string): Entry[] {
  return [...clips].filter((c) => c.tags.includes(tag)).sort(byNewest).map((clip) => ({ kind: "clip" as const, clip }));
}

export interface History {
  back: Loc[];
  cur: Loc;
  fwd: Loc[];
}
export const historyStart = (cur: Loc): History => ({ back: [], cur, fwd: [] });
export function go(h: History, to: Loc): History {
  if (sameLoc(h.cur, to)) return h;
  return { back: [...h.back.slice(-49), h.cur], cur: to, fwd: [] };
}
export function goBack(h: History): History {
  if (!h.back.length) return h;
  return { back: h.back.slice(0, -1), cur: h.back[h.back.length - 1], fwd: [h.cur, ...h.fwd] };
}
export function goForward(h: History): History {
  if (!h.fwd.length) return h;
  return { back: [...h.back, h.cur], cur: h.fwd[0], fwd: h.fwd.slice(1) };
}

/** Rubber-band: indexes of grid tiles that touch the rectangle. */
export function tilesInRect(
  rect: { x0: number; y0: number; x1: number; y1: number },
  count: number,
  cols: number,
  tileW: number,
  tileH: number,
  gap: number,
): number[] {
  const [l, r] = [Math.min(rect.x0, rect.x1), Math.max(rect.x0, rect.x1)];
  const [t, b] = [Math.min(rect.y0, rect.y1), Math.max(rect.y0, rect.y1)];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const x = (i % cols) * (tileW + gap);
    const y = Math.floor(i / cols) * (tileH + gap);
    if (x < r && x + tileW > l && y < b && y + tileH > t) out.push(i);
  }
  return out;
}

/** One item of a real folder listing (what `fs_list_dir` returns). */
export interface Listed {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  modifiedMs: number;
  readonly?: boolean;
}

/**
 * What is really in `dir`: the clips view (`base`, from the library scan)
 * merged with a live listing of the folder. The listing wins: items deleted
 * outside disappear at once, new folders and other files (pictures, notes,
 * clips not scanned yet) show up. Linked folders shown at the top stay.
 */
export function mergeListing(base: readonly Entry[], listing: readonly Listed[], dir: string): Entry[] {
  const here = new Map<string, Listed>();
  for (const l of listing) here.set(normPath(l.path), l);
  const out: Entry[] = [];
  const seen = new Set<string>();
  for (const e of base) {
    const k = normPath(entryPath(e));
    const l = here.get(k);
    const inDir = samePath(parentOf(entryPath(e)), dir);
    if (e.kind === "folder" && e.external && !inDir) {
      out.push(e);
      continue;
    }
    if (!l) continue; // gone (deleted or moved outside)
    seen.add(k);
    out.push(e);
  }
  for (const [k, l] of here) {
    if (seen.has(k)) continue;
    out.push(
      l.dir
        ? { kind: "folder", path: l.path, name: l.name, count: 0, bytes: 0, latest: null, modified: l.modifiedMs }
        : { kind: "file", path: l.path, name: l.name, size: l.size, modified: l.modifiedMs, readonly: l.readonly || undefined },
    );
  }
  return out;
}

/** Search hits on disk that are not clips already shown. */
export function extraHits(clipHits: readonly Entry[], disk: readonly Listed[], clipPaths: ReadonlySet<string>): Entry[] {
  const shown = new Set(clipHits.map((e) => normPath(entryPath(e))));
  const out: Entry[] = [];
  for (const l of disk) {
    const k = normPath(l.path);
    if (shown.has(k) || clipPaths.has(k)) continue;
    shown.add(k);
    out.push(
      l.dir
        ? { kind: "folder", path: l.path, name: l.name, count: 0, bytes: 0, latest: null, modified: l.modifiedMs }
        : { kind: "file", path: l.path, name: l.name, size: l.size, modified: l.modifiedMs, readonly: l.readonly || undefined },
    );
  }
  return out;
}

/** "videos" is every video; "clips", "recordings" and "edits" split them by how Lastshot made them. */
export type KindFilter = "all" | "videos" | "clips" | "recordings" | "edits" | "pictures" | "other";
export const KIND_FILTERS: readonly KindFilter[] = ["all", "videos", "clips", "recordings", "edits", "pictures", "other"];
const VIDEO = /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ts|mts)$/i;
const PICTURE = /\.(png|jpe?g|gif|webp|bmp|tiff?|ico|avif|heic)$/i;

/** Show only one kind of file (folders always stay, so you can still go in). */
export function filterKind(entries: readonly Entry[], kind: KindFilter): Entry[] {
  if (kind === "all") return [...entries];
  return entries.filter((e) => {
    if (e.kind === "folder") return true;
    const name = entryName(e);
    const video = e.kind === "clip" || VIDEO.test(name);
    if (kind === "videos") return video;
    if (kind === "clips" || kind === "recordings" || kind === "edits") {
      if (!video) return false;
      const made = parseClipName(name).kind;
      return kind === "recordings" ? made === "Recording" : kind === "edits" ? made === "Edit" : made !== "Recording" && made !== "Edit";
    }
    return (video ? "videos" : PICTURE.test(name) ? "pictures" : "other") === kind;
  });
}

/**
 * Type-ahead like File Explorer: the next item (after `from`) whose name
 * starts with `typed`; typing one letter again cycles through those items.
 */
export function typeAhead(names: readonly string[], typed: string, from: number): number {
  const t = typed.toLowerCase();
  if (!t || !names.length) return -1;
  const same = t.split("").every((c) => c === t[0]);
  const want = same && t.length > 1 ? t[0] : t;
  const start = same || t.length === 1 ? from + 1 : Math.max(0, from);
  for (let i = 0; i < names.length; i++) {
    const j = (start + i) % names.length;
    if (names[j].toLowerCase().startsWith(want)) return j;
  }
  return -1;
}

/** Where keyboard focus goes in a grid of `cols` columns. */
export function moveFocus(key: string, at: number, count: number, cols: number, pageRows: number): number {
  if (!count) return -1;
  const c = Math.max(1, cols);
  let i = at < 0 ? 0 : at;
  switch (key) {
    case "Left":
      i = at < 0 ? 0 : i - 1;
      break;
    case "Right":
      i = at < 0 ? 0 : i + 1;
      break;
    case "Up":
      i = at < 0 ? 0 : i - c;
      break;
    case "Down":
      i = at < 0 ? 0 : i + c;
      break;
    case "Home":
      i = 0;
      break;
    case "End":
      i = count - 1;
      break;
    case "PageUp":
      i -= c * Math.max(1, pageRows);
      break;
    case "PageDown":
      i += c * Math.max(1, pageRows);
      break;
  }
  return Math.min(count - 1, Math.max(0, i));
}

/** Clicks that keep their own focus: inside a dialog or a menu, on a field, or on anything marked `data-keeps-focus`. The list takes focus back after any other button click. */
export function keepsOwnFocus(target: EventTarget | null): boolean {
  const t = target as { closest?: (s: string) => unknown } | null;
  return !!t?.closest?.('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"] input,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[data-keeps-focus]');
}

/** Search scope: only this folder (type to filter), it and everything below (default), or all of Files. */
/** Where a search looks: this folder, this folder and below, the whole library (clips and linked folders), the whole PC (index). */
export type SearchScope = "here" | "below" | "library" | "pc";
export const SCOPES: readonly SearchScope[] = ["here", "below", "library", "pc"];
export const SCOPE_LABEL: Record<SearchScope, string> = { here: "This folder", below: "This folder and subfolders", library: "All clips", pc: "This PC" };
export const SCOPE_SHORT: Record<SearchScope, string> = { here: "This folder", below: "+ Subfolders", library: "All clips", pc: "This PC" };
/** The scope in force at `loc`: folders use the pick; This PC searches the PC; library places search the library (or the PC when picked). */
export function scopeAt(scope: SearchScope, loc: Loc): SearchScope {
  if (loc.kind === "folder") return scope;
  if (loc.kind === "pc") return "pc";
  return scope === "pc" ? "pc" : "library";
}
export const SCOPE_KEY = "lastshot.files.searchScope";
export const RECENT_KEY = "lastshot.files.recentSearches";

export function readScope(): SearchScope {
  try {
    const v = localStorage.getItem(SCOPE_KEY);
    if (v === "all") return "library"; // the old "Everywhere"
    return v === "here" || v === "library" || v === "pc" ? v : "below";
  } catch {
    return "below";
  }
}

export function readRecentSearches(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 12) : [];
  } catch {
    return [];
  }
}

/** Puts a search first in the recent list (no duplicates, at most 12). */
export function rememberSearch(q: string): string[] {
  const t = q.trim();
  const list = readRecentSearches();
  if (t.length < 2) return list;
  const next = [t, ...list.filter((x) => x.toLowerCase() !== t.toLowerCase())].slice(0, 12);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* not remembered */
  }
  return next;
}

/** A search a new Files tab starts with ("open the results in a new tab"); the tab that opens next takes it. */
let pendingSearch: { q: string; scope: SearchScope; loc: Loc; at: number } | null = null;
export const setPendingSearch = (q: string, scope: SearchScope, loc: Loc) => void (pendingSearch = { q, scope, loc, at: Date.now() });
export function takePendingSearch(): { q: string; scope: SearchScope; loc: Loc } | null {
  const p = pendingSearch;
  pendingSearch = null;
  return p && Date.now() - p.at < 8000 ? p : null;
}

/** The same item once (by path), first one wins. */
export function dedupeEntries(list: readonly Entry[]): Entry[] {
  const seen = new Set<string>();
  return list.filter((e) => {
    const k = normPath(entryPath(e));
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

// ---------------------------------------------------------------- Group by
/** How the Details list is grouped under header rows. */
export type GroupBy = "none" | "type" | "date" | "folder" | "game";
export const GROUP_KEY = "lastshot.files.groupBy";
export const GROUPS: readonly GroupBy[] = ["none", "type", "date", "folder", "game"];

export function readGroup(): GroupBy {
  try {
    const v = localStorage.getItem(GROUP_KEY);
    return GROUPS.includes(v as GroupBy) ? (v as GroupBy) : "none";
  } catch {
    return "none";
  }
}

const DOC = /\.(txt|md|pdf|docx?|rtf|odt|pptx?|log|csv)$/i;
const SHEET = /\.(xlsx?|ods|tsv)$/i;
const ARCHIVE = /\.(zip|rar|7z|tar|gz|bz2|xz)$/i;
const CODE = /\.(js|jsx|ts|tsx|json|rs|py|c|cpp|h|cs|java|go|html?|css|ps1|bat|sh|toml|ya?ml|xml)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus)$/i;
const dateOf = (e: Entry): number => (e.kind === "clip" ? e.clip.created_unix_ms : e.kind === "file" ? e.modified : (e.latest?.created_unix_ms ?? e.modified ?? 0));

/** The group an entry sits in: a sort rank (groups come in this order), then its label. */
export function groupOf(e: Entry, by: GroupBy, now = Date.now()): { rank: number; label: string } {
  if (by === "type") {
    if (e.kind === "folder") return { rank: 0, label: "Folders" };
    const name = e.kind === "clip" ? e.clip.file_name : e.name;
    if (e.kind === "clip" || VIDEO.test(name)) return { rank: 1, label: "Videos" };
    if (PICTURE.test(name)) return { rank: 2, label: "Pictures" };
    if (AUDIO.test(name)) return { rank: 3, label: "Sounds" };
    if (DOC.test(name)) return { rank: 4, label: "Documents" };
    if (SHEET.test(name)) return { rank: 5, label: "Spreadsheets" };
    if (ARCHIVE.test(name)) return { rank: 6, label: "Archives" };
    if (CODE.test(name)) return { rank: 7, label: "Code" };
    return { rank: 8, label: "Other files" };
  }
  if (by === "date") {
    const t = dateOf(e);
    if (!t) return { rank: 9, label: "No date" };
    const d = new Date(now);
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const dow = (d.getDay() + 6) % 7; // Monday first
    const buckets: [number, string][] = [
      [day, "Today"],
      [day - 86400000, "Yesterday"],
      [day - dow * 86400000, "Earlier this week"],
      [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), "Earlier this month"],
      [new Date(d.getFullYear(), 0, 1).getTime(), "Earlier this year"],
    ];
    const i = buckets.findIndex(([from]) => t >= from);
    return i >= 0 ? { rank: i, label: buckets[i][1] } : { rank: 5, label: "Older" };
  }
  if (by === "game") {
    if (e.kind === "folder") return { rank: 0, label: "Folders" };
    if (e.kind === "clip") {
      const g = clipGame(e.clip);
      return g ? { rank: 1, label: g } : { rank: 2, label: "No game" };
    }
    return { rank: 3, label: "Other files" };
  }
  if (by === "folder") {
    const p = parentOf(entryPath(e)).replace(/\//g, "\\");
    return { rank: 0, label: p };
  }
  return { rank: 0, label: "" };
}

/** Entries gathered by group, each group keeping the order it had. */
export function groupSort(entries: readonly Entry[], by: GroupBy, now = Date.now()): Entry[] {
  if (by === "none") return [...entries];
  const g = entries.map((e, i) => ({ e, i, ...groupOf(e, by, now) }));
  g.sort((a, b) => a.rank - b.rank || (by === "folder" || by === "game" ? a.label.localeCompare(b.label, undefined, { numeric: true }) : 0) || a.i - b.i);
  return g.map((x) => x.e);
}

export type GroupRow = { header: string; count: number } | { index: number };

/** The flat list the Details view draws: a header row before each group, then its entries (indexes into `entries`, already group-sorted). */
export function groupRows(entries: readonly Entry[], by: GroupBy, label: (g: string) => string = (s) => s, now = Date.now()): GroupRow[] {
  if (by === "none") return entries.map((_, index) => ({ index }));
  const out: GroupRow[] = [];
  let cur: string | null = null;
  let head: { header: string; count: number } | null = null;
  let exts = new Set<string>();
  const close = () => {
    // A group of one kind of file says which (Documents .txt).
    if (by === "type" && head && exts.size === 1 && !/^(Folders|Videos|Pictures)/.test(head.header)) head.header += ` (.${[...exts][0]})`;
  };
  entries.forEach((e, index) => {
    const l = groupOf(e, by, now).label;
    if (l !== cur) {
      close();
      cur = l;
      head = { header: label(l), count: 0 };
      exts = new Set();
      out.push(head);
    }
    head!.count++;
    const n = entryName(e);
    exts.add(e.kind === "folder" ? "" : (n.includes(".") ? n.slice(n.lastIndexOf(".") + 1).toLowerCase() : ""));
    out.push({ index });
  });
  close();
  return out;
}

// ---------------------------------------------------------------- sort per folder
export const SORT_MAP_KEY = "lastshot.files.sortByFolder";
export function readSortMap(): Record<string, SortSpec> {
  try {
    const v = JSON.parse(localStorage.getItem(SORT_MAP_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}
export function writeSortMap(m: Record<string, SortSpec>): void {
  try {
    const keys = Object.keys(m);
    // Keeps the newest few hundred folders.
    const keep = keys.length > 400 ? Object.fromEntries(keys.slice(-300).map((k) => [k, m[k]])) : m;
    localStorage.setItem(SORT_MAP_KEY, JSON.stringify(keep));
  } catch {
    /* not remembered */
  }
}

/** A plain folder opens on Name, A to Z, like File Explorer; a place that is mostly clips, videos or pictures on Date, newest first. */
export function autoSort(entries: readonly Entry[]): SortSpec {
  const files = entries.filter((e) => e.kind !== "folder");
  const media = files.filter((e) => e.kind === "clip" || VIDEO.test(e.name) || PICTURE.test(e.name)).length;
  return files.length && media * 2 >= files.length ? { col: "date", desc: true } : { col: "name", desc: false };
}
