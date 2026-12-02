/**
 * Files search, the parts the page needs beyond matching (pure, unit-tested):
 * ranking, the highlighted parts of a name, the query sent to Rust (dates
 * resolved on the local clock), the filter words the Filters menu toggles,
 * and the address bar's path helpers (display form, typed shortcuts).
 *
 * Ranking mirrors `Query::score` in src-tauri/src/fs_search.rs.
 */
import { KIND_EXTS, parseQuery, type SearchQuery } from "./explorer";

const DAY = 86_400_000;
const MEDIA = new Set(["mp4", "mkv", "mov", "webm", "avi", "png", "jpg", "jpeg", "gif", "webp", "bmp", "mp3", "wav", "flac", "ogg", "m4a", "lsproj"]);

/** How good a hit is (higher first): exact name > starts with > a word starts with > inside; media, folders and recent items up; deep paths down. */
export function rankScore(q: SearchQuery, name: string, dir: boolean, o: { depth?: number; modified?: number; now?: number; extra?: string } = {}): number {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const stem = !dir && dot > 0 ? lower.slice(0, dot) : lower;
  const ext = !dir && dot > 0 ? lower.slice(dot + 1) : "";
  let s = q.words.length ? 0 : 30;
  for (const w of q.words) {
    if (stem === w || lower === w) s += 100;
    else if (lower.startsWith(w)) s += 60;
    else {
      const i = lower.indexOf(w);
      if (i > 0) s += /[\p{L}\p{N}]/u.test(lower[i - 1]) ? 20 : 40;
      // Found only in the extra text (a clip's game or tags): a little.
      else if (o.extra && o.extra.toLowerCase().includes(w)) s += 12;
    }
  }
  if (MEDIA.has(ext)) s += 8;
  if (dir) s += 4;
  const now = o.now ?? Date.now();
  const age = now - (o.modified ?? 0);
  if (o.modified && o.modified > 0) s += age < 7 * DAY ? 10 : age < 30 * DAY ? 5 : age < 365 * DAY ? 2 : 0;
  s -= Math.min(12, o.depth ?? 0) * 2;
  s -= Math.floor([...lower].length / 16);
  return s;
}

/** Folders between `path` and `base` (0 = right inside it); for paths outside `base`, the full depth. */
export function depthBelow(path: string, base: string | null): number {
  const parts = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").split("\\").filter(Boolean);
  const a = parts(path);
  if (!base) return Math.max(0, a.length - 2);
  const b = parts(base);
  const inside = b.every((x, i) => a[i]?.toLowerCase() === x.toLowerCase());
  return inside ? Math.max(0, a.length - b.length - 1) : Math.max(0, a.length - 2);
}

/** The parts of `text` that the typed words match, as [start, end) ranges (merged, in order). */
export function matchRanges(text: string, q: SearchQuery): [number, number][] {
  const lower = text.toLowerCase();
  const out: [number, number][] = [];
  for (const w of q.words) {
    if (!w) continue;
    let i = lower.indexOf(w);
    while (i >= 0) {
      out.push([i, i + w.length]);
      i = lower.indexOf(w, i + w.length);
    }
  }
  if (q.exts.length) {
    const dot = lower.lastIndexOf(".");
    if (dot > 0 && q.exts.includes(lower.slice(dot + 1))) out.push([dot, lower.length]);
  }
  out.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** Splits `text` into plain and matched pieces (for <mark>). */
export function splitMarks(text: string, q: SearchQuery | null): { t: string; hit: boolean }[] {
  if (!q) return [{ t: text, hit: false }];
  const r = matchRanges(text, q);
  if (!r.length) return [{ t: text, hit: false }];
  const out: { t: string; hit: boolean }[] = [];
  let at = 0;
  for (const [a, b] of r) {
    if (a > at) out.push({ t: text.slice(at, a), hit: false });
    out.push({ t: text.slice(a, b), hit: true });
    at = b;
  }
  if (at < text.length) out.push({ t: text.slice(at), hit: false });
  return out;
}

/**
 * The query as Rust takes it: `date:`, `size:` and `kind:` words become the
 * exact `mt>:` / `mt<:` / `sz>:` / `sz<:` / `ext:` words (Rust does not know
 * the local day or the kind lists). Everything else is passed as typed.
 */
export function diskQuery(input: string, now = Date.now()): string {
  const toks: string[] = [];
  let cur = "";
  let quoted = false;
  for (const c of input) {
    if (c === '"') {
      quoted = !quoted;
      cur += c;
    } else if (/\s/.test(c) && !quoted) {
      if (cur) toks.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur) toks.push(cur);
  const out: string[] = [];
  for (const t of toks) {
    const l = t.toLowerCase();
    if (/^(date|modified|dm|size):/.test(l)) {
      const q = parseQuery(l, now);
      if (q.after !== undefined) out.push(`mt>:${q.after}`);
      if (q.before !== undefined) out.push(`mt<:${q.before}`);
      if (q.minSize !== undefined) out.push(`sz>:${q.minSize}`);
      if (q.maxSize !== undefined) out.push(`sz<:${q.maxSize}`);
    } else if (/^(is|kind):/.test(l)) {
      const q = parseQuery(l, now);
      if (q.kind !== "any") out.push(`is:${q.kind}`);
      if (q.exts.length) out.push(`ext:${q.exts.join(",")}`);
    } else out.push(t);
  }
  return out.join(" ");
}

// ------------------------------------------------------------ filter words

export type FilterKey = "kind" | "date" | "size" | "game";
/** The words each filter writes into the query (the label shown in the Filters menu). */
export const FILTERS: Record<FilterKey, { label: string; options: { v: string; label: string }[] }> = {
  kind: {
    label: "Kind",
    options: [
      { v: "folder", label: "Folders" },
      { v: "video", label: "Videos" },
      { v: "picture", label: "Pictures" },
      { v: "audio", label: "Audio" },
      { v: "document", label: "Documents" },
      { v: "archive", label: "Archives" },
      { v: "app", label: "Programs" },
    ],
  },
  date: {
    label: "Date modified",
    options: [
      { v: "today", label: "Today" },
      { v: "yesterday", label: "Yesterday" },
      { v: "7d", label: "Last 7 days" },
      { v: "30d", label: "Last 30 days" },
      { v: "year", label: "This year" },
    ],
  },
  size: {
    label: "Size",
    options: [
      { v: "empty", label: "Empty" },
      { v: "<1mb", label: "Under 1 MB" },
      { v: ">100mb", label: "Over 100 MB" },
      { v: ">1gb", label: "Over 1 GB" },
    ],
  },
  game: { label: "Game", options: [] },
};
const KEY_RE: Record<FilterKey, RegExp> = {
  kind: /^(is|kind):/i,
  date: /^(date|modified|dm):/i,
  size: /^size:/i,
  game: /^game:/i,
};
const WRITE: Record<FilterKey, string> = { kind: "kind", date: "date", size: "size", game: "game" };

/** The value of a filter in the query (`kind:video` → "video"), or null. */
export function filterValue(query: string, key: FilterKey): string | null {
  for (const t of query.split(/\s+/)) if (KEY_RE[key].test(t)) return t.slice(t.indexOf(":") + 1).toLowerCase();
  return null;
}
/** The query with one filter set (`value`) or removed (null); the words keep their order. */
export function setFilter(query: string, key: FilterKey, value: string | null): string {
  const kept = query.split(/\s+/).filter((t) => t && !KEY_RE[key].test(t));
  if (value) kept.push(`${WRITE[key]}:${/\s/.test(value) ? `"${value}"` : value}`);
  return kept.join(" ") + (kept.length ? " " : "");
}
/** This PC needs 2+ typed letters or a filter (one letter matches half the disk); the same rule as Rust's `worth_a_pc_search`. */
export function worthPcSearch(q: SearchQuery): boolean {
  // A glob's letters: its pattern without the anchors, wildcards and escapes.
  const globLetters = (g: RegExp) => [...g.source.replace(/^\^|\$$/g, "").replace(/\.\*|\./g, "").replace(/\\/g, "")].length;
  const typed = q.words.reduce((n, w) => n + [...w].length, 0) + q.globs.reduce((n, g) => n + globLetters(g), 0);
  return typed >= 2 || q.exts.length > 0 || q.minSize !== undefined || q.maxSize !== undefined || q.after !== undefined || q.before !== undefined;
}

/** The query's words without its filters (for "searching for …" text). */

export function plainWords(query: string): string {
  return query
    .split(/\s+/)
    .filter((t) => t && !Object.values(KEY_RE).some((r) => r.test(t)) && !/^(ext|type):/i.test(t))
    .join(" ");
}
/** Every filter in force, for chips under the box. */
export function activeFilters(query: string): { key: FilterKey; value: string; label: string }[] {
  const out: { key: FilterKey; value: string; label: string }[] = [];
  for (const key of Object.keys(FILTERS) as FilterKey[]) {
    const v = filterValue(query, key);
    if (v === null) continue;
    const opt = FILTERS[key].options.find((o) => o.v === v);
    out.push({ key, value: v, label: `${FILTERS[key].label}: ${opt?.label ?? v}` });
  }
  return out;
}
export const kindExts = KIND_EXTS;

// ------------------------------------------------------------ address bar

/** A path as people read it: no `\\?\` prefix (and `\\?\UNC\` back to `\\`), back slashes. */
export function displayPath(p: string): string {
  let s = p.replace(/\//g, "\\");
  if (/^\\\\\?\\UNC\\/i.test(s)) s = "\\\\" + s.slice(8);
  else if (/^\\\\\?\\/.test(s)) s = s.slice(4);
  return s;
}

/** The pieces of a path for the address bar: `C:` › Users › …; `\\server\share` gives server and share pieces. */
export function addressPieces(path: string): { label: string; path: string; root?: boolean; link?: boolean }[] {
  const full = displayPath(path).replace(/\\+$/, "");
  const unc = /^\\\\([^\\]+)\\([^\\]+)/.exec(full);
  const out: { label: string; path: string; root?: boolean; link?: boolean }[] = [];
  let rest: string;
  let at: string;
  if (unc) {
    out.push({ label: `\\\\${unc[1]}`, path: `\\\\${unc[1]}`, root: true, link: false });
    at = `\\\\${unc[1]}\\${unc[2]}`;
    out.push({ label: unc[2], path: at });
    rest = full.slice(at.length);
  } else {
    const d = /^[A-Za-z]:/.exec(full);
    if (!d) return [{ label: full || path, path }];
    at = d[0];
    out.push({ label: d[0].toUpperCase(), path: `${d[0].toUpperCase()}\\`, root: true });
    rest = full.slice(at.length);
  }
  for (const seg of rest.split("\\").filter(Boolean)) {
    at = `${at}\\${seg}`;
    out.push({ label: seg, path: at });
  }
  return out;
}

/** Windows' own folder names people type (`shell:downloads`, `downloads`, `%userprofile%`, `~`) → a path, given the user folder. */
export function expandTyped(text: string, home: string | null, env: Record<string, string> = {}): string {
  let t = text.trim().replace(/^"(.*)"$/, "$1").trim();
  if (home) {
    const known: Record<string, string> = {
      desktop: "Desktop",
      downloads: "Downloads",
      documents: "Documents",
      "my documents": "Documents",
      personal: "Documents",
      pictures: "Pictures",
      "my pictures": "Pictures",
      videos: "Videos",
      "my video": "Videos",
      music: "Music",
      "my music": "Music",
      profile: "",
      "~": "",
    };
    const shell = /^shell:(.+)$/i.exec(t);
    const key = (shell ? shell[1] : t).toLowerCase();
    if (shell && key in known) return known[key] ? `${home}\\${known[key]}` : home;
    if (t === "~" || /^~[\\/]/.test(t)) t = home + t.slice(1);
  }
  t = t.replace(/%([^%]+)%/g, (m, name: string) => {
    const k = name.toLowerCase();
    if (k === "userprofile" && home) return home;
    const v = Object.entries(env).find(([n]) => n.toLowerCase() === k)?.[1];
    return v ?? m;
  });
  return t;
}

/**
 * Which address pieces fit `avail` px: the drive and the current folder always,
 * then the pieces nearest the current folder; the rest (the middle)
 * fold into one "…" menu of `ell` px, drawn before piece `ellipsisAt`.
 */
export function foldPieces(w: readonly number[], avail: number, ell: number): { keep: number[]; ellipsisAt: number } {
  const n = w.length;
  const all = w.map((_, i) => i);
  if (n <= 1 || w.reduce((a, b) => a + b, 0) <= avail) return { keep: all, ellipsisAt: -1 };
  // The drive and the folder you are in are always shown, however narrow (the folder gives way last by cutting its name).
  const keep = new Set([n - 1, 0]);
  let used = w[n - 1] + w[0] + ell;
  for (let i = n - 2; i >= 1; i--) {
    const closes = keep.has(0) && i === 1;
    const need = used + w[i] - (closes ? ell : 0);
    if (need > avail) break;
    keep.add(i);
    used = need;
  }
  const kept = all.filter((i) => keep.has(i));
  const firstHidden = all.find((i) => !keep.has(i));
  if (firstHidden === undefined) return { keep: kept, ellipsisAt: -1 };
  return { keep: kept, ellipsisAt: kept.find((i) => i > firstHidden) ?? n - 1 };
}
