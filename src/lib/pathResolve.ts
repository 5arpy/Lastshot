/**
 * One path resolver for every address bar (the tab's address bar and the
 * Files path bar), so both understand the same input.
 *
 * It turns what is typed into real folders and files, reading ONE folder
 * level at a time (never a deep or drive-wide walk):
 *   `documents/lastshot`, `docs\las`, `~/videos`, `%APPDATA%\x`, `c:\us\vl`,
 *   `\\nas\clips`, `downloads/` (the folders and files inside), `d:`.
 * Each piece is matched like a shell with fuzzy taste: exact, starts with,
 * word start, contains, then letters in order; case never matters. The first
 * piece may be a Windows folder name (documents, downloads, desktop,
 * pictures, videos, music, appdata, temp, clips), a drive, a pinned/linked/
 * recent folder, or a folder of the folder you are in.
 *
 * IO is injected (`listDir`, `isStale`), so it is testable and cancellable.
 */
import { displayPath, expandTyped } from "./fileSearch";

export interface DirItem {
  name: string;
  path: string;
  dir: boolean;
  hidden?: boolean;
}

export interface ResolveCtx {
  /** Windows' folders by name: documents, downloads, desktop, pictures, videos, music, home, appdata, localappdata, temp. */
  known: Record<string, string>;
  env: Record<string, string>;
  /** The library's save folder (typed as `clips`). */
  clips?: string;
  /** `C:\` roots (a drive letter alone resolves to them). */
  drives?: readonly { root: string; label?: string }[];
  /** Pinned, linked and recent folders: matched by their own name as a first piece. */
  roots?: readonly { name: string; path: string; why: string }[];
  /** The folder you are in: a relative first piece is looked for inside it too. */
  cwd?: string | null;
  /** One folder's items (throws when unreadable). Wrap with `withTimeout`. */
  listDir: (path: string) => Promise<DirItem[]>;
  /** True when a newer keystroke made this answer useless: stops reading. */
  isStale?: () => boolean;
}

export interface Cand {
  path: string;
  name: string;
  dir: boolean;
  /** Higher is better (0-100 per piece, averaged, small bonuses). */
  score: number;
  /** Where the first piece came from: "Documents", "pinned", "recent", "Here"... */
  via?: string;
  /** The text the bar should hold to go on inside it (Tab). */
  complete: string;
}

export interface Resolved {
  folders: Cand[];
  files: Cand[];
  /** The path typed resolved fully and exactly to this folder. */
  exact?: string;
  /** All but the last piece(s) exist: the nearest folder that does, and what is missing. */
  missing?: { parent: string; parentName: string; name: string; rest: string[] };
  /** A place that did not answer (network name). */
  unreachable?: string;
}

/** The names people type for Windows' own folders (and what they mean). */
export const FOLDER_WORDS: Record<string, string> = {
  documents: "documents",
  docs: "documents",
  "my documents": "documents",
  downloads: "downloads",
  download: "downloads",
  desktop: "desktop",
  pictures: "pictures",
  photos: "pictures",
  images: "pictures",
  videos: "videos",
  movies: "videos",
  music: "music",
  songs: "music",
  appdata: "appdata",
  roaming: "appdata",
  localappdata: "localappdata",
  temp: "temp",
  tmp: "temp",
  home: "home",
  profile: "home",
  user: "home",
};
const FOLDER_LABEL: Record<string, string> = { documents: "Documents", downloads: "Downloads", desktop: "Desktop", pictures: "Pictures", videos: "Videos", music: "Music", appdata: "AppData (Roaming)", localappdata: "AppData (Local)", temp: "Temp", home: "Your folder", clips: "Clips" };

/** How well `name` fits what was typed for one piece: 0 = no, 100 = the same. */
export function nameScore(name: string, typed: string): number {
  const n = name.toLowerCase();
  const q = typed.toLowerCase().trim();
  if (!q) return 50;
  if (n === q) return 100;
  if (n.startsWith(q)) return 80 - Math.min(20, (n.length - q.length) / 2);
  if (new RegExp(`(^|[\\s._\\-(\\[])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(n)) return 60;
  const at = n.indexOf(q);
  if (at >= 0) return 45 - Math.min(10, at / 3);
  // Letters in order ("lsh" -> "Lastshot"): only for a few letters and a real gap.
  if (q.length >= 3) {
    let i = 0;
    for (const c of n) if (c === q[i]) i++;
    if (i === q.length) return 20;
  }
  return 0;
}

const key = (p: string) => displayPath(p).replace(/\\+$/, "").toLowerCase();
const leafOf = (p: string) => {
  const s = displayPath(p).replace(/\\+$/, "");
  const m = /^[A-Za-z]:$/.test(s) ? s : s.slice(s.lastIndexOf("\\") + 1);
  return m || s;
};

/** Does the text read as a path (so the path suggestions lead)? Slashes, a drive, `\\server`, `~`, `%VAR%`, or a Windows folder word. */
export function looksLikePath(text: string): boolean {
  const t = text.trim().replace(/^"(.*)"$/, "$1").trim();
  if (!t || /^lastshot:/i.test(t)) return false;
  if (/[\\/]/.test(t) || /^[A-Za-z]:/.test(t) || /^~/.test(t) || /%[^%]+%/.test(t) || /^shell:/i.test(t) || /^file:/i.test(t)) return true;
  return false;
}

/** The Windows folder a word names exactly ("docs", "Downloads"), or null. */
export const folderWord = (text: string): string | null => {
  const k = text.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(FOLDER_WORDS, k) ? FOLDER_WORDS[k] : null;
};

/** A first piece is a folder word (documents, docs, downloads ...), exactly or by its start (2+ letters). */
export function folderWordsFor(piece: string): string[] {
  const p = piece.toLowerCase().trim();
  if (!p) return [];
  const out = new Set<string>();
  for (const [w, id] of Object.entries(FOLDER_WORDS)) if (w === p || (p.length >= 2 && w.startsWith(p))) out.add(id);
  if (p === "clips" || (p.length >= 3 && "clips".startsWith(p))) out.add("clips");
  return [...out];
}

const TTL = 8000;
const cache = new Map<string, { at: number; items: DirItem[] }>();
/** A folder's items, remembered a few seconds so typing more of a path does not read it again. */
export async function cachedList(ctx: Pick<ResolveCtx, "listDir">, path: string): Promise<DirItem[]> {
  const k = key(path);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.items;
  const items = await ctx.listDir(path);
  if (cache.size > 80) cache.clear();
  cache.set(k, { at: Date.now(), items });
  return items;
}
export const forgetListings = () => cache.clear();

/** Rejects when a read takes longer than `ms` (an offline drive or network name must not hang the bar). */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((ok, no) => {
    const t = setTimeout(() => no(new Error(`${what} did not answer`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        ok(v);
      },
      (e) => {
        clearTimeout(t);
        no(e);
      },
    );
  });
}

interface State {
  path: string;
  /** Sum of piece scores so far / pieces. */
  total: number;
  n: number;
  via?: string;
}

const BEAM = 5;
const MAX_READS = 14;

/** Splits the typed text into the root (drive or UNC share, if any) and the pieces after it. */
function split(text: string): { root: string | null; pieces: string[]; trailing: boolean } {
  const t = displayPath(text.trim());
  const trailing = /\\$/.test(t) && t.length > 1;
  const unc = /^\\\\([^\\]+)\\([^\\]*)/.exec(t);
  if (unc && unc[2]) {
    const root = `\\\\${unc[1]}\\${unc[2]}`;
    return { root, pieces: t.slice(root.length).split("\\").filter(Boolean), trailing };
  }
  // `\\server` (no share yet): nothing to read.
  if (t.startsWith("\\\\")) return { root: null, pieces: [], trailing: false };
  const d = /^([A-Za-z]):(.*)$/.exec(t);
  if (d) return { root: `${d[1].toUpperCase()}:\\`, pieces: d[2].split("\\").filter(Boolean), trailing: trailing || d[2] === "" };
  return { root: null, pieces: t.split("\\").filter(Boolean), trailing };
}

/**
 * Resolves typed text into folders and files. Never throws; an unreadable
 * place simply contributes nothing (a network name that does not answer is
 * reported in `unreachable`).
 */
export async function resolvePath(raw: string, ctx: ResolveCtx): Promise<Resolved> {
  const out: Resolved = { folders: [], files: [] };
  const typed = expandTyped(raw, ctx.known.home ?? null, ctx.env);
  const stale = () => !!ctx.isStale?.();
  let reads = 0;
  const list = async (path: string): Promise<DirItem[]> => {
    if (stale() || reads >= MAX_READS) return [];
    reads++;
    try {
      return await cachedList(ctx, path);
    } catch (e) {
      if (/did not answer/i.test(String(e)) && !out.unreachable) out.unreachable = displayPath(path);
      return [];
    }
  };
  const shell = /^shell:(.+)$/i.exec(typed.trim());
  if (shell) {
    const id = folderWord(shell[1]);
    const p = id && ctx.known[id];
    if (p) out.folders.push({ path: p, name: leafOf(p), dir: true, score: 100, via: FOLDER_LABEL[id], complete: `${displayPath(p)}\\` });
    return out;
  }
  const { root, pieces, trailing } = split(typed);
  if (!root && !pieces.length) return out;

  // ---- where the walk starts
  let states: State[] = [];
  let rest = pieces;
  const dirOnly = (items: DirItem[]) => items.filter((i) => i.dir && !i.hidden);
  if (root) {
    states = [{ path: root, total: 100, n: 1 }];
  } else {
    const first = pieces[0] ?? "";
    const isLast = pieces.length === 1 && !trailing;
    rest = pieces.slice(1);
    const seen = new Set<string>();
    const add = (path: string | undefined, score: number, via: string) => {
      if (!path || seen.has(key(path))) return;
      seen.add(key(path));
      states.push({ path, total: score, n: 1, via });
    };
    if (first === "." || first === "") add(ctx.cwd ?? undefined, 100, "Here");
    else if (first === "..") add(ctx.cwd ? displayPath(ctx.cwd).replace(/\\[^\\]*$/, "") || undefined : undefined, 100, "Up");
    else if (/^(this pc|my computer|computer|pc)$/i.test(first)) {
      for (const d of ctx.drives ?? []) add(d.root, 95, "This PC");
    } else {
      for (const id of folderWordsFor(first)) {
        const exact = folderWord(first) !== null || first.toLowerCase() === id;
        const p = id === "clips" ? ctx.clips : ctx.known[id];
        add(p, exact ? 100 : 78, FOLDER_LABEL[id] ?? id);
      }
      // A drive by its letter alone ("d/clips").
      if (/^[A-Za-z]$/.test(first) && pieces.length > 1) for (const d of ctx.drives ?? []) if (d.root[0].toUpperCase() === first.toUpperCase()) add(d.root, 90, "Drive");
      for (const r of ctx.roots ?? []) {
        const s = nameScore(r.name, first);
        if (s >= 40) add(r.path, Math.min(95, s + 5), r.why);
      }
      // Folders of the one you are in, then of your own folder (only when nothing better and the piece is a real word).
      if (ctx.cwd && (states.length === 0 || pieces.length > 1)) {
        for (const i of dirOnly(await list(ctx.cwd))) {
          const s = nameScore(i.name, first);
          if (s >= 45) add(i.path, Math.min(90, s), "Here");
        }
      }
      if (states.length === 0 && first.length >= 2 && ctx.known.home) {
        for (const i of dirOnly(await list(ctx.known.home))) {
          const s = nameScore(i.name, first);
          if (s >= 45) add(i.path, Math.min(70, s - 5), "Your folder");
        }
      }
    }
    if (isLast) {
      // A single piece: the folders it names (no listing needed); "documents" itself goes on with "\".
      states.sort((a, b) => b.total - a.total);
      for (const s of states.slice(0, 8))
        out.folders.push({ path: s.path, name: leafOf(s.path), dir: true, score: s.total, via: s.via, complete: `${displayPath(s.path).replace(/\\$/, "")}\\` });
      if (states.length && states[0].total >= 100) out.exact = states[0].path;
      return out;
    }
    if (!states.length) {
      out.missing = undefined;
      return out;
    }
  }

  // ---- walk the middle pieces (folders only), then the last one
  const lastPiece = trailing ? "" : rest.length ? rest[rest.length - 1] : "";
  const middle = trailing ? rest : rest.slice(0, -1);
  for (let i = 0; i < middle.length; i++) {
    const seg = middle[i];
    const next: State[] = [];
    for (const s of states) {
      if (seg === ".") {
        next.push(s);
        continue;
      }
      if (seg === "..") {
        next.push({ ...s, path: displayPath(s.path).replace(/\\[^\\]*$/, "") || s.path });
        continue;
      }
      const kids = dirOnly(await list(s.path));
      const scored = kids
        .map((k) => ({ k, sc: nameScore(k.name, seg) }))
        .filter((x) => x.sc > 0)
        .sort((a, b) => b.sc - a.sc || a.k.name.length - b.k.name.length)
        .slice(0, 3);
      for (const x of scored) next.push({ path: x.k.path, total: s.total + x.sc, n: s.n + 1, via: s.via });
      if (stale()) return out;
    }
    if (!next.length) {
      // The deepest place that did exist.
      const from = states.sort((a, b) => b.total / b.n - a.total / a.n)[0];
      out.missing = { parent: from.path, parentName: leafOf(from.path), name: seg, rest: [...middle.slice(i + 1), ...(lastPiece ? [lastPiece] : [])] };
      out.folders.push({ path: from.path, name: leafOf(from.path), dir: true, score: from.total / from.n, via: from.via, complete: `${displayPath(from.path).replace(/\\$/, "")}\\` });
      return out;
    }
    states = next.sort((a, b) => b.total / b.n - a.total / a.n).slice(0, BEAM);
  }

  // ---- the last piece: folders and files in each place
  const folders = new Map<string, Cand>();
  const files = new Map<string, Cand>();
  for (const s of states) {
    const base = s.total / s.n;
    const items = await list(s.path);
    if (stale()) return out;
    let any = false;
    for (const it of items) {
      if (it.hidden && !lastPiece.startsWith(".")) continue;
      const sc = lastPiece ? nameScore(it.name, lastPiece) : 50;
      if (lastPiece && sc <= 0) continue;
      any = true;
      const total = (s.total + sc) / (s.n + 1);
      const c: Cand = { path: it.path, name: it.name, dir: it.dir, score: total + (lastPiece ? 0 : it.dir ? 1 : 0), via: s.via, complete: it.dir ? `${displayPath(it.path).replace(/\\$/, "")}\\` : displayPath(it.path) };
      (it.dir ? folders : files).set(key(it.path), c);
      if (lastPiece && sc === 100 && it.dir && base > 0) out.exact = it.path;
    }
    if (!lastPiece && (trailing || middle.length === 0)) {
      // "documents/": this folder itself is the answer (its contents follow).
      out.exact = out.exact ?? s.path;
    }
    if (!any && lastPiece && states.length === 1) {
      out.missing = { parent: s.path, parentName: leafOf(s.path), name: lastPiece, rest: [] };
      folders.set(key(s.path), { path: s.path, name: leafOf(s.path), dir: true, score: base, via: s.via, complete: `${displayPath(s.path).replace(/\\$/, "")}\\` });
    }
  }
  // Nothing typed after the last slash: a folder's contents in the order Explorer lists them; otherwise best match first.
  const byName = (a: Cand, b: Cand) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  const byScore = (a: Cand, b: Cand) => (lastPiece ? b.score - a.score || a.name.length - b.name.length || byName(a, b) : byName(a, b));
  out.folders = [...folders.values()].sort(byScore).slice(0, 40);
  out.files = [...files.values()].sort(byScore).slice(0, 40);
  // Typed names that are folders exactly, with a trailing "\": the folder itself first.
  if (trailing && states.length) {
    const s0 = states[0];
    out.exact = s0.path;
  }
  // The folder itself leads when nothing follows the last slash, so Enter opens it (its contents follow).
  if (!lastPiece && out.exact) {
    const self = key(out.exact);
    out.folders = [{ path: out.exact, name: leafOf(out.exact), dir: true, score: 101, via: states[0]?.via, complete: `${displayPath(out.exact).replace(/\\$/, "")}\\` }, ...out.folders.filter((f) => key(f.path) !== self)];
  }
  return out;
}

/** What is said of a place in a row: "Documents", "pinned", the parent folder. */
export const placeLabel = (path: string) => displayPath(path);
