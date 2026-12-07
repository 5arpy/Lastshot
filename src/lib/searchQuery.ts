/**
 * The one search grammar every search box and the Files page use (the Rust
 * side, src-tauri/src/fs_search.rs, parses the same words; only dates are
 * resolved here first, see `diskQuery`). Like a file manager's search:
 *
 *   words            all must match (name, or a clip's title/game/tags); `"a phrase"`
 *   a OR b, a | b    either (binds tighter than the space: `a b|c` = a AND (b OR c))
 *   NOT x, -x, !x    not; also `-ext:mp4`, `!.mp3`, `-(a b)`
 *   ( ... )          a group; an unbalanced quote or bracket is plain text
 *   .mp3  *.mp3      the real extension (files only); type words of one group OR
 *                    together: `.mp3 .wav`, `kind:music .wav`, `ext:mp3;wav`
 *   kind: is:        music, video, picture, document, archive, app, folder, file
 *   audio: video: image: pic: doc: zip: exe:   the kind (with a value: the kind AND it)
 *   path: name: folder:   the full path / the name only / the parent path (`folder:` alone = folders)
 *   music\theme      a word with a slash tests the full path; C:\Music = inside that folder
 *   >20mb <1gb 10mb..50mb   sizes (unit required); size: also takes Explorer's
 *                    words empty tiny small medium large huge gigantic
 *   date: modified: dm: datemodified: / datecreated: dc: created:
 *                    today yesterday thisweek lastweek (Monday start) thismonth
 *                    lastmonth thisyear lastyear week month year 7d 2w 3m 1y
 *                    2026 2026-11 2026-11-30, > >= < <=, a..b
 *   game: tag: duration: length: res:    clip facts (a file on disk has none: no match)
 *
 * A fact an entry does not have never matches (size on a folder, `tag:` on a
 * disk file). This file never imports explorer.ts (explorer.ts re-exports it).
 */
import tables from "./search-kinds.json";

export interface Range {
  /** Inclusive lower bound. */
  lo?: number;
  /** Exclusive upper bound. */
  hi?: number;
}
export type Term =
  | { k: "word"; v: string; path: boolean; phrase?: boolean }
  | { k: "glob"; re: RegExp; path: boolean; v: string }
  | { k: "type"; exts: string[] }
  | { k: "isdir"; v: boolean }
  | { k: "path" | "name" | "folder" | "under" | "game" | "tag"; v: string }
  | { k: "size" | "dur" | "res"; r: Range; v: string }
  | { k: "date"; field: "modified" | "created"; r: Range; v: string };
export type Node = (Term | { k: "and" | "or"; c: Node[] } | { k: "not"; c: Node }) & { sp: [number, number][] };

/** A search as typed: the tree (`expr`) plus a flat summary older callers read (highlight, ranking). */
export interface SearchQuery {
  words: string[];
  not: string[];
  globs: RegExp[];
  exts: string[];
  kind: "any" | "file" | "folder";
  /** The first size term (bytes, inclusive both sides; a size never matches a folder, like Explorer). */
  minSize?: number;
  maxSize?: number;
  /** The first modified-date term ([after, before), ms on the local clock). */
  after?: number;
  before?: number;
  games: string[];
  /** An absolute folder typed as a term: only entries inside it. */
  under?: string;
  /** The parsed tree (null = nothing to test). */
  expr?: Node | null;
  /** Positive terms (0 = nothing to look for yet). */
  positive?: number;
  /** Letters typed in positive text terms (a PC-wide search wants 2+). */
  typed?: number;
}

/** `kind:` words and the extensions they stand for. */
export const KIND_EXTS: Record<string, string[]> = tables.kinds;
const KIND_ALIAS: Record<string, string> = tables.aliases;
const MACROS: Record<string, string> = tables.macros;
const SIZE_WORDS: Record<string, (number | null)[]> = tables.sizeWords;
const FOLDER_WORDS = new Set(tables.folderWords);
const FILE_WORDS = new Set(tables.fileWords);

// ------------------------------------------------------------------ values

const UNITS: Record<string, number> = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };
/** `100mb`, `1.5 GB`, `20k`, `512` → bytes and the unit (null when it is not a size). */
function sizeU(s: string): { n: number; unit: number; has: boolean } | null {
  const m = /^(\d+(?:\.\d+)?)\s*(?:(k|m|g|t)i?b?|(b))?$/i.exec(s.trim());
  if (!m) return null;
  const u = (m[2] ?? m[3] ?? "").toLowerCase();
  return { n: Math.round(parseFloat(m[1]) * UNITS[u]), unit: UNITS[u], has: u !== "" };
}
export function parseSize(s: string): number | null {
  return sizeU(s)?.n ?? null;
}
type Point = (s: string) => { lo: number; hi: number; has?: boolean } | null;
/** `>x`, `>=x`, `<x`, `<=x`, `a..b`, `x` over a value that names a span [lo, hi). */
function rangeOf(v: string, point: Point, exact: boolean): Range | null {
  const dots = v.indexOf("..");
  if (dots >= 0) {
    const a = v.slice(0, dots).trim(), b = v.slice(dots + 2).trim();
    const pa = a ? point(a) : null, pb = b ? point(b) : null;
    if ((a && !pa) || (b && !pb) || (!pa && !pb)) return null;
    return { lo: pa?.lo, hi: pb?.hi };
  }
  const m = /^(>=?|<=?|=)?(.+)$/.exec(v.trim());
  if (!m) return null;
  const p = point(m[2].trim());
  if (!p) return null;
  // Sizes and lengths compare against the exact number; dates and size words against the whole span.
  if (SIZE_WORDS[m[2].trim()]) exact = false;
  const at = exact ? p.lo : undefined;
  switch (m[1]) {
    case ">": return { lo: exact ? at! + 1 : p.hi };
    case ">=": return { lo: p.lo };
    case "<": return { hi: p.lo };
    case "<=": return { hi: exact ? at! + 1 : p.hi };
    default: return { lo: p.lo, hi: p.hi };
  }
}
const sizePoint: Point = (s) => {
  const w = SIZE_WORDS[s];
  if (w) return { lo: w[0] ?? 0, hi: w[1] === null ? Infinity : w[1] + 1 };
  const z = sizeU(s);
  return z ? { lo: z.n, hi: z.n + z.unit, has: z.has } : null;
};
/** A bare size (no key) needs a unit on one side, so `5` and `>5` stay words. */
function bareSize(v: string): Range | null {
  if (!/^(>=?|<=?)\s*\d|^\d[\d.]*\s*[a-z]*\.\.\d?|^\.\.\d/i.test(v)) return null;
  const dots = v.indexOf("..");
  let unitFromOther = 0;
  if (dots >= 0) {
    const a = sizeU(v.slice(0, dots)), b = sizeU(v.slice(dots + 2));
    if (!(a?.has || b?.has)) return null;
    unitFromOther = (a?.has ? a.unit : b?.unit) ?? 1;
    const fix = (x: ReturnType<typeof sizeU>, raw: string) => (x && !x.has && raw.trim() ? { lo: Math.round(parseFloat(raw) * unitFromOther), hi: Math.round(parseFloat(raw) * unitFromOther) + unitFromOther } : sizePoint(raw.trim()));
    const pa = v.slice(0, dots).trim() ? fix(a, v.slice(0, dots)) : null;
    const pb = v.slice(dots + 2).trim() ? fix(b, v.slice(dots + 2)) : null;
    if (!pa && !pb) return null;
    return { lo: pa?.lo, hi: pb?.hi };
  }
  const z = sizeU(v.replace(/^[<>]=?/, ""));
  if (!z?.has) return null;
  return rangeOf(v, sizePoint, true);
}

/** Local midnight of the day `now` is in (`k` days later, DST safe). */
const dayAt = (now: number, k = 0) => {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + k).getTime();
};
function datePoint(v: string, now: number): { lo: number; hi: number } | null {
  const d = new Date(now);
  const y = d.getFullYear(), mo = d.getMonth();
  const t = dayAt(now);
  const monday = dayAt(now, -((d.getDay() + 6) % 7));
  switch (v.replace(/\s+/g, "")) {
    case "today": return { lo: t, hi: dayAt(now, 1) };
    case "yesterday": return { lo: dayAt(now, -1), hi: t };
    case "thisweek": return { lo: monday, hi: new Date(monday).setDate(new Date(monday).getDate() + 7) };
    case "lastweek": return { lo: new Date(monday).setDate(new Date(monday).getDate() - 7), hi: monday };
    case "week": return { lo: dayAt(now, -6), hi: dayAt(now, 1) };
    case "thismonth":
    case "month": return { lo: new Date(y, mo, 1).getTime(), hi: new Date(y, mo + 1, 1).getTime() };
    case "lastmonth": return { lo: new Date(y, mo - 1, 1).getTime(), hi: new Date(y, mo, 1).getTime() };
    case "thisyear":
    case "year": return { lo: new Date(y, 0, 1).getTime(), hi: new Date(y + 1, 0, 1).getTime() };
    case "lastyear": return { lo: new Date(y - 1, 0, 1).getTime(), hi: new Date(y, 0, 1).getTime() };
  }
  const rel = /^(\d+)(d|w|m|y)$/.exec(v);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const days = rel[2] === "d" ? n : rel[2] === "w" ? n * 7 : rel[2] === "m" ? n * 30 : n * 365;
    if (!days) return null;
    return { lo: dayAt(now, -(days - 1)), hi: dayAt(now, 1) };
  }
  const abs = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?$/.exec(v);
  if (abs) {
    const yy = +abs[1], mm = abs[2] ? +abs[2] - 1 : -1, dd = abs[3] ? +abs[3] : 0;
    if (mm > 11 || dd > 31 || (abs[3] && dd < 1)) return null;
    if (mm < 0) return { lo: new Date(yy, 0, 1).getTime(), hi: new Date(yy + 1, 0, 1).getTime() };
    if (!dd) return { lo: new Date(yy, mm, 1).getTime(), hi: new Date(yy, mm + 1, 1).getTime() };
    return { lo: new Date(yy, mm, dd).getTime(), hi: new Date(yy, mm, dd + 1).getTime() };
  }
  return null;
}
/** A date value → [lo, hi) in ms on the local clock (null when it is not a date). */
export function dateRange(v: string, now = Date.now()): Range | null {
  return rangeOf(v, (s) => datePoint(s, now), false);
}
/** Old shape kept for callers: [after, before). */
export function parseDate(v: string, now = Date.now()): [number | undefined, number | undefined] | null {
  const r = dateRange(v, now);
  return r ? [r.lo, r.hi] : null;
}
const durPoint: Point = (s) => {
  const mmss = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (mmss) {
    const n = mmss[3] ? +mmss[1] * 3600 + +mmss[2] * 60 + +mmss[3] : +mmss[1] * 60 + +mmss[2];
    return { lo: n, hi: n + 1 };
  }
  const m = /^(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?$/.exec(s);
  if (!m) return null;
  const u = !m[2] || m[2].startsWith("s") ? 1 : m[2].startsWith("h") ? 3600 : 60;
  const n = parseFloat(m[1]) * u;
  return { lo: n, hi: n + u };
};
const RES_WORDS: Record<string, number> = { "4k": 2160, "2k": 1440, "8k": 4320, uhd: 2160, qhd: 1440, fhd: 1080, hd: 720 };
const resPoint: Point = (s) => {
  const n = RES_WORDS[s] ?? (/^(\d{3,4})p?$/.exec(s) ? parseInt(s, 10) : NaN);
  return Number.isFinite(n) ? { lo: n, hi: n + 1 } : null;
};

// ------------------------------------------------------------------- lexer

export interface Tok {
  t: "w" | "or" | "not" | "lp" | "rp";
  v: string;
  s: number;
  e: number;
  /** Started with a quote: literal text, no key parsing. */
  q?: boolean;
}
const TYPE_KEY = /^(ext|type|kind|is):/i;
/** Words, operators and brackets with their place in the input (never fails: odd input is text). */
export function lex(input: string): Tok[] {
  const out: Tok[] = [];
  let depth = 0;
  let i = 0;
  const n = input.length;
  while (i < n) {
    const c = input[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "(") { out.push({ t: "lp", v: c, s: i, e: i + 1 }); depth++; i++; continue; }
    if (c === ")" && depth > 0) { out.push({ t: "rp", v: c, s: i, e: i + 1 }); depth--; i++; continue; }
    if (c === "|") { out.push({ t: "or", v: c, s: i, e: i + 1 }); i++; continue; }
    if ((c === "-" || c === "!") && i + 1 < n && !/[\s|)]/.test(input[i + 1])) { out.push({ t: "not", v: c, s: i, e: i + 1 }); i++; continue; }
    // A word: up to a space, `|` or a closing bracket (quotes keep spaces, a key's type list keeps `|`).
    const s = i;
    let v = "";
    let inner = 0;
    const quotedStart = c === '"' && input.indexOf('"', i + 1) > i;
    while (i < n) {
      const ch = input[i];
      if (ch === '"') {
        const close = input.indexOf('"', i + 1);
        if (close > i) { v += input.slice(i + 1, close); i = close + 1; } else i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === "|" && !TYPE_KEY.test(v)) break;
      if (ch === "(") inner++;
      if (ch === ")") {
        if (inner > 0) inner--;
        else if (depth > 0) break;
      }
      v += ch;
      i++;
    }
    if (!quotedStart && (v === "OR" || v === "||")) out.push({ t: "or", v, s, e: i });
    else if (!quotedStart && v === "NOT") out.push({ t: "not", v, s, e: i });
    else if (!quotedStart && (v === "AND" || v === "&&")) continue;
    else if (v) out.push({ t: "w", v, s, e: i, q: quotedStart || undefined });
  }
  return out;
}

// ------------------------------------------------------------------ parser

const DATE_KEY = /^(date|modified|dm|datemodified|datecreated|dc|created):(.*)$/;
const globRe = (g: string) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "s");
const normSlash = (s: string) => s.replace(/\//g, "\\");

/** One word token → a term (null = dropped: an empty or unreadable key value never flashes "nothing"). */
function termOf(tok: Tok, now: number, next?: Tok): { node: Node | null; took: boolean } {
  const sp: [number, number][] = [[tok.s, tok.e]];
  const raw = tok.v;
  const l = raw.toLowerCase();
  const mk = (t: Term): Node => ({ ...t, sp });
  if (tok.q) return { node: mk({ k: "word", v: normSlash(l), path: /[\\/]/.test(l), phrase: true }), took: false };
  const key = /^([a-z]+):(.*)$/s.exec(l);
  if (key) {
    const [, k, v] = key;
    if (k === "ext" || k === "type") {
      const exts = v.split(/[,;|]/).map((e) => e.trim().replace(/^[.*]+/, "")).filter(Boolean);
      return { node: exts.length ? mk({ k: "type", exts }) : null, took: false };
    }
    if (k === "kind" || k === "is") {
      const parts = v.split(/[,;|]/).filter(Boolean);
      const exts: string[] = [];
      let isdir: boolean | undefined;
      for (const p of parts) {
        if (FOLDER_WORDS.has(p)) isdir = true;
        else if (FILE_WORDS.has(p)) isdir = false;
        else if (KIND_ALIAS[p]) exts.push(...KIND_EXTS[KIND_ALIAS[p]]);
      }
      if (exts.length) return { node: mk({ k: "type", exts }), took: false };
      return { node: isdir === undefined ? null : mk({ k: "isdir", v: isdir }), took: false };
    }
    if (MACROS[k]) {
      const type = mk({ k: "type", exts: [...KIND_EXTS[MACROS[k]]] });
      if (!v) return { node: type, took: false };
      const inner = termOf({ ...tok, v: raw.slice(k.length + 1) }, now).node;
      return { node: inner ? { k: "and", c: [type, inner], sp } : type, took: false };
    }
    if (k === "path") return { node: v ? mk({ k: "path", v: normSlash(v) }) : null, took: false };
    if (k === "name") return { node: v ? mk({ k: "name", v }) : null, took: false };
    if (k === "folder") return { node: v ? mk({ k: "folder", v: normSlash(v) }) : mk({ k: "isdir", v: true }), took: false };
    if (k === "game") return { node: v ? mk({ k: "game", v }) : null, took: false };
    if (k === "tag" || k === "tags") return { node: v ? mk({ k: "tag", v }) : null, took: false };
    if (k === "size") {
      const r = v ? rangeOf(v, sizePoint, true) : null;
      return { node: r ? mk({ k: "size", r, v }) : null, took: false };
    }
    if (k === "duration" || k === "length" || k === "len") {
      const r = v ? rangeOf(v, durPoint, true) : null;
      return { node: r ? mk({ k: "dur", r, v }) : null, took: false };
    }
    if (k === "res" || k === "resolution" || k === "height") {
      const r = v ? rangeOf(v, resPoint, true) : null;
      return { node: r ? mk({ k: "res", r, v }) : null, took: false };
    }
    // What diskQuery sends Rust (`mt:<from>..<to>` in ms), and the older single-sided forms.
    if (k === "mt" || k === "ct") {
      const m = /^(\d*)\.\.(\d*)$/.exec(v);
      const r = m && (m[1] || m[2]) ? { lo: m[1] ? +m[1] : undefined, hi: m[2] ? +m[2] : undefined } : null;
      return { node: r ? mk({ k: "date", field: k === "mt" ? "modified" : "created", r, v }) : null, took: false };
    }
    if (DATE_KEY.test(l)) {
      const field = /^(datecreated|dc|created):/.test(l) ? "created" : "modified";
      let val = v;
      let took = false;
      if ((v === "last" || v === "this") && next?.t === "w" && /^(week|month|year)$/i.test(next.v)) {
        val = v + next.v.toLowerCase();
        took = true;
        sp[0] = [tok.s, next.e];
      }
      const r = val ? dateRange(val, now) : null;
      return { node: r ? mk({ k: "date", field, r, v: val }) : null, took };
    }
  }
  const old = /^(mt|sz)([<>]):(\d+)$/.exec(l);
  if (old) {
    const n = +old[3];
    const r: Range = old[2] === ">" ? { lo: n } : { hi: old[1] === "sz" ? n + 1 : n };
    return { node: old[1] === "mt" ? mk({ k: "date", field: "modified", r, v: l }) : mk({ k: "size", r, v: l }), took: false };
  }
  if (/^[a-z]:[\\/]/.test(l) || /^\\\\[^\\]/.test(l)) return { node: mk({ k: "under", v: normSlash(l).replace(/\\+$/, "") }), took: false };
  if (/^\*?\.[a-z0-9]{1,8}$/.test(l)) return { node: mk({ k: "type", exts: [l.replace(/^\*?\./, "")] }), took: false };
  const size = bareSize(l);
  if (size) return { node: mk({ k: "size", r: size, v: l }), took: false };
  const path = /[\\/]/.test(l);
  if (/[*?]/.test(l)) return { node: mk({ k: "glob", re: globRe(path ? normSlash(l) : l), path, v: l }), took: false };
  return { node: mk({ k: "word", v: path ? normSlash(l) : l, path }), took: false };
}

const spanOf = (ns: Node[]): [number, number][] => ns.flatMap((n) => n.sp);
/** In one AND list, the positive type terms OR together (`.mp3 .wav` finds either). */
function mergeTypes(items: Node[]): Node[] {
  const types = items.filter((n) => n.k === "type") as (Node & { k: "type" })[];
  if (types.length < 2) return items;
  const merged: Node = { k: "type", exts: [...new Set(types.flatMap((t) => t.exts))], sp: spanOf(types) };
  const out: Node[] = [];
  for (const n of items) {
    if (n.k !== "type") out.push(n);
    else if (n === types[0]) out.push(merged);
  }
  return out;
}

export function parseExpr(input: string, now = Date.now()): Node | null {
  const toks = lex(input);
  let i = 0;
  const and = (): Node | null => {
    const items: Node[] = [];
    while (i < toks.length && toks[i].t !== "rp") {
      if (toks[i].t === "or") { i++; continue; }
      const o = or();
      if (o) items.push(o);
    }
    const m = mergeTypes(items);
    return m.length === 0 ? null : m.length === 1 ? m[0] : { k: "and", c: m, sp: spanOf(m) };
  };
  const or = (): Node | null => {
    const parts: Node[] = [];
    const first = unary();
    if (first) parts.push(first);
    while (i < toks.length && toks[i].t === "or") {
      i++;
      const n = unary();
      if (n) parts.push(n);
    }
    if (!parts.length) return null;
    if (parts.length === 1) return parts[0];
    return { k: "or", c: parts, sp: [[parts[0].sp[0][0], parts[parts.length - 1].sp.at(-1)![1]]] };
  };
  const unary = (): Node | null => {
    const t = toks[i];
    if (!t) return null;
    if (t.t === "not") {
      i++;
      const u = unary();
      return u ? { k: "not", c: u, sp: [[t.s, Math.max(...u.sp.map((x) => x[1]))]] } : null;
    }
    if (t.t === "lp") {
      i++;
      const a = and();
      let end = a ? a.sp.at(-1)![1] : t.e;
      if (toks[i]?.t === "rp") end = toks[i++].e;
      return a ? { ...a, sp: a.k === "and" || a.k === "or" ? [[t.s, end]] : a.k === "type" && a.sp.length > 1 ? [[t.s, end]] : [[t.s, end]] } : null;
    }
    if (t.t === "w") {
      i++;
      const r = termOf(t, now, toks[i]);
      if (r.took) i++;
      return r.node;
    }
    i++; // a stray operator
    return null;
  };
  const root = and();
  // A `)` with nothing open was lexed as text, so the loop above always ends at the input's end.
  return root;
}

// -------------------------------------------------------------- the query

export function parseQuery(input: string, now = Date.now()): SearchQuery {
  const expr = parseExpr(input, now);
  const out: SearchQuery = { words: [], not: [], globs: [], exts: [], kind: "any", games: [], expr, positive: 0, typed: 0 };
  const exts = new Set<string>();
  const walk = (n: Node, neg: boolean, top: boolean) => {
    switch (n.k) {
      case "and":
      case "or":
        for (const c of n.c) walk(c, neg, top && n.k === "and");
        return;
      case "not":
        walk(n.c, !neg, false);
        return;
    }
    if (neg) {
      if (n.k === "word" || n.k === "name") out.not.push(n.v);
      return;
    }
    out.positive!++;
    if ((n.k === "word" && !n.path) || n.k === "name") out.words.push(n.v);
    if (n.k === "word" || n.k === "name" || n.k === "path" || n.k === "folder" || n.k === "game" || n.k === "tag") out.typed! += [...n.v].length;
    if (n.k === "glob") {
      out.globs.push(n.re);
      out.typed! += n.v.replace(/[*?.\\/]/g, "").length;
    }
    if (n.k === "type") n.exts.forEach((e) => exts.add(e));
    if (n.k === "isdir" && top) out.kind = n.v ? "folder" : "file";
    if (n.k === "size" && out.minSize === undefined && out.maxSize === undefined) {
      out.minSize = n.r.lo;
      out.maxSize = n.r.hi === undefined || n.r.hi === Infinity ? undefined : n.r.hi - 1;
    }
    if (n.k === "date" && n.field === "modified" && out.after === undefined && out.before === undefined) [out.after, out.before] = [n.r.lo, n.r.hi];
    if (n.k === "game") out.games.push(n.v);
    if (n.k === "under" && !out.under) out.under = n.v;
  };
  if (expr) walk(expr, false, true);
  out.exts = [...exts];
  return out;
}

/** Nothing to look for yet (only "-x", or a key with no value). */
export const queryEmpty = (q: SearchQuery) =>
  q.expr !== undefined
    ? !q.positive
    : !q.words.length && !q.globs.length && !q.exts.length && q.kind === "any" && !q.games.length && q.minSize === undefined && q.maxSize === undefined && q.after === undefined && q.before === undefined;

/** What an entry offers a search (missing = unknown = that term does not match). */
export interface Facts {
  /** The full path (path words, folder:, under; without it they fall back to the name or fail). */
  path?: string;
  /** More text the words may match (a clip's title, game, tags). */
  extra?: string;
  size?: number;
  modified?: number;
  created?: number;
  /** A clip's game (`game:` falls back to the name without it). */
  game?: string;
  tags?: readonly string[];
  /** Seconds. */
  duration?: number;
  /** Height in pixels. */
  res?: number;
}
const inRange = (r: Range, x: number | undefined) => x !== undefined && (r.lo === undefined || x >= r.lo) && (r.hi === undefined || x < r.hi);
const lowerPath = (p: string) => normSlash(p).toLowerCase();
function test(n: Node, name: string, lower: string, dir: boolean, o: Facts): boolean {
  switch (n.k) {
    case "and": return n.c.every((c) => test(c, name, lower, dir, o));
    case "or": return n.c.some((c) => test(c, name, lower, dir, o));
    case "not": return !test(n.c, name, lower, dir, o);
    case "word":
      if (n.path) return (o.path ? lowerPath(o.path) : lower).includes(n.v);
      return lower.includes(n.v) || (!!o.extra && o.extra.toLowerCase().includes(n.v));
    case "glob": return n.re.test(n.path && o.path ? lowerPath(o.path) : lower);
    case "type": {
      const i = lower.lastIndexOf(".");
      return !dir && i > 0 && n.exts.includes(lower.slice(i + 1));
    }
    case "isdir": return dir === n.v;
    case "name": return lower.includes(n.v);
    case "path": return (o.path ? lowerPath(o.path) : lower).includes(n.v);
    case "folder": {
      if (!o.path) return false;
      const p = lowerPath(o.path);
      const cut = p.lastIndexOf("\\");
      return cut > 0 && p.slice(0, cut).includes(n.v);
    }
    case "under": return !!o.path && lowerPath(o.path).startsWith(n.v + "\\");
    case "size": return !dir && inRange(n.r, o.size);
    case "date": return inRange(n.r, n.field === "created" ? o.created : o.modified);
    case "game": return o.game ? o.game.toLowerCase().includes(n.v) : lower.includes(n.v);
    case "tag": return !!o.tags && o.tags.some((t) => t.toLowerCase().startsWith(n.v));
    case "dur": return inRange(n.r, o.duration);
    case "res": return inRange(n.r, o.res);
  }
}

/** The whole test (name, path, size, dates, clip facts). An empty query matches everything. */
export function entryMatches(q: SearchQuery, name: string, dir: boolean, o: Facts = {}): boolean {
  if (q.expr === undefined) return flatMatches(q, name, dir, o);
  return !q.expr || test(q.expr, name, name.toLowerCase(), dir, o);
}
/** The test without size and dates (a name and the words around it). */
export function nameMatches(q: SearchQuery, name: string, dir: boolean, extra = ""): boolean {
  return entryMatches(q, name, dir, { extra });
}
let cache: { q: string; now: number; pq: SearchQuery } | null = null;
/** For lists that only have names: `matchName(typed, name)` (one parse per typed text; empty matches all). */
export function matchName(q: string, name: string, dir = false, extra = ""): boolean {
  if (!q.trim()) return true;
  const day = dayAt(Date.now());
  if (!cache || cache.q !== q || cache.now !== day) cache = { q, now: day, pq: parseQuery(q) };
  return entryMatches(cache.pq, name, dir, { extra });
}
/** A file on disk (the stub's disk search and anything else that lists real files). */
export function matchDiskEntry(q: SearchQuery, e: { name: string; path: string; dir: boolean; size?: number; modified?: number; created?: number }): boolean {
  return entryMatches(q, e.name, e.dir, { path: e.path, size: e.size, modified: e.modified, created: e.created });
}

/** The pre-tree test, for a SearchQuery built by hand. */
function flatMatches(q: SearchQuery, name: string, dir: boolean, o: Facts): boolean {
  if ((q.minSize !== undefined || q.maxSize !== undefined) && (dir || o.size === undefined || (q.minSize !== undefined && o.size < q.minSize) || (q.maxSize !== undefined && o.size > q.maxSize))) return false;
  if ((q.after !== undefined || q.before !== undefined) && (o.modified === undefined || (q.after !== undefined && o.modified < q.after) || (q.before !== undefined && o.modified >= q.before))) return false;
  const lower = name.toLowerCase();
  if (q.games.length && !q.games.every((x) => (o.game ? o.game.toLowerCase().includes(x) : lower.includes(x)))) return false;
  if ((q.kind === "file" && dir) || (q.kind === "folder" && !dir)) return false;
  if (q.exts.length) {
    const i = lower.lastIndexOf(".");
    if (dir || i < 0 || !q.exts.includes(lower.slice(i + 1))) return false;
  }
  const hay = o.extra ? lower + " | " + o.extra.toLowerCase() : lower;
  return q.words.every((w) => hay.includes(w)) && !q.not.some((w) => lower.includes(w)) && q.globs.every((g) => g.test(lower));
}

// ------------------------------------------------------------ for people

const MB = 1024 ** 2;
function bytes(n: number): string {
  const units: [number, string][] = [[1024 ** 4, "TB"], [1024 ** 3, "GB"], [MB, "MB"], [1024, "KB"]];
  for (const [u, l] of units) if (n >= u) return `${+(n / u).toFixed(1)} ${l}`;
  return `${n} bytes`;
}
const kindOf = (exts: string[]) => Object.keys(KIND_EXTS).find((k) => KIND_EXTS[k].length === exts.length && KIND_EXTS[k].every((e) => exts.includes(e)));
const DATE_WORDS: Record<string, string> = { thisweek: "this week", lastweek: "last week", thismonth: "this month", lastmonth: "last month", thisyear: "this year", lastyear: "last year", week: "in the last 7 days", month: "this month", year: "this year" };
function rangeText(v: string, one: (s: string) => string): string {
  const dots = v.indexOf("..");
  if (dots >= 0) {
    const a = v.slice(0, dots), b = v.slice(dots + 2);
    return a && b ? `${one(a)} to ${one(b)}` : a ? `from ${one(a)}` : `up to ${one(b)}`;
  }
  const m = /^(>=?|<=?)(.+)$/.exec(v);
  if (!m) return one(v);
  return `${{ ">": "over", ">=": "at least", "<": "under", "<=": "at most" }[m[1]]} ${one(m[2])}`;
}
function label(n: Node): string {
  switch (n.k) {
    case "and": return n.c.map(label).join(", ");
    case "or": return n.c.map(label).join(" or ");
    case "not": return `not ${label(n.c)}`;
    case "word": return n.phrase || /\s/.test(n.v) ? `"${n.v}"` : n.v;
    case "glob": return n.v;
    case "type": {
      const k = kindOf(n.exts);
      return k ? k : n.exts.map((e) => "." + e).join(" or ");
    }
    case "isdir": return n.v ? "folders only" : "files only";
    case "name": return `name has ${n.v}`;
    case "path": return `path has ${n.v}`;
    case "folder": return `in a folder named ${n.v}`;
    case "under": return `in ${n.v}`;
    case "game": return `game ${n.v}`;
    case "tag": return `tag ${n.v}`;
    case "size": {
      if (/^(mt|sz)[<>]:/.test(n.v)) return n.r.lo !== undefined ? `over ${bytes(n.r.lo)}` : `under ${bytes(n.r.hi ?? 0)}`;
      if (SIZE_WORDS[n.v]) return `${n.v} (${n.v === "empty" ? "0 bytes" : rangeText(`${SIZE_WORDS[n.v][0]}..${SIZE_WORDS[n.v][1] ?? ""}`, (s) => bytes(+s))})`;
      return rangeText(n.v, (s) => (SIZE_WORDS[s] ? s : bytes(parseSize(s) ?? 0)));
    }
    case "date": {
      const what = n.field === "created" ? "created" : "modified";
      if (/^\d*\.\.\d*$/.test(n.v) || /^mt[<>]:/.test(n.v)) return `${what} ${[n.r.lo !== undefined ? `from ${new Date(n.r.lo).toLocaleDateString()}` : "", n.r.hi !== undefined ? `before ${new Date(n.r.hi).toLocaleDateString()}` : ""].filter(Boolean).join(" ")}`;
      const m = /^(>=?|<=?)(.+)$/.exec(n.v);
      const word = (s: string) => DATE_WORDS[s] ?? s;
      if (m) return `${what} ${{ ">": "after", ">=": "since", "<": "before", "<=": "up to" }[m[1]]} ${word(m[2])}`;
      if (n.v.includes("..")) return `${what} ${rangeText(n.v, word)}`;
      return `${what} ${/^\d/.test(n.v) && !/^\d+[dwmy]$/.test(n.v) ? "in " + n.v : /^\d+[dwmy]$/.test(n.v) ? `in the last ${n.v}` : word(n.v)}`;
    }
    case "dur": return `length ${rangeText(n.v, (s) => s)}`;
    case "res": return `${rangeText(n.v, (s) => (/^\d+$/.test(s) ? s + "p" : s))} video`;
  }
}
/** The query in words: one chip per part (with the text left when it is removed) and one sentence (".mp3 or .wav, over 20 MB"). */
export function describeQuery(input: string, now = Date.now()): { chips: { label: string; remove: string }[]; sentence: string } {
  const expr = parseExpr(input, now);
  if (!expr) return { chips: [], sentence: "" };
  const items = expr.k === "and" ? expr.c : [expr];
  const chips = items.map((n) => {
    let rest = input;
    for (const [s, e] of [...n.sp].sort((a, b) => b[0] - a[0])) rest = rest.slice(0, s) + rest.slice(e);
    return { label: label(n), remove: rest.replace(/\s+/g, " ").trim() };
  });
  return { chips, sentence: chips.map((c) => c.label).join(", ") };
}

/**
 * The query as Rust takes it: Rust has no local time zone, so each date term
 * becomes `mt:<from>..<to>` / `ct:<from>..<to>` (ms, [from, to), a side may be
 * empty) and a date it cannot read is dropped. Everything else goes as typed.
 */
export function diskQuery(input: string, now = Date.now()): string {
  const toks = lex(input);
  const edits: { s: number; e: number; to: string }[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t !== "w" || t.q || !DATE_KEY.test(t.v.toLowerCase())) continue;
    const r = termOf(t, now, toks[i + 1]);
    const end = r.took ? toks[i + 1].e : t.e;
    if (r.took) i++;
    const n = r.node;
    if (n && n.k === "date") edits.push({ s: t.s, e: end, to: `${n.field === "created" ? "ct" : "mt"}:${n.r.lo ?? ""}..${n.r.hi ?? ""}` });
    else edits.push({ s: t.s, e: end, to: "" });
  }
  let out = input;
  for (const x of edits.reverse()) out = out.slice(0, x.s) + x.to + out.slice(x.e);
  return edits.length ? out.replace(/\s+/g, " ").trim() : input;
}

/**
 * What the Rust search is sent: since fs-engine run 4 fs_search.rs `parse_query`
 * reads this whole grammar (its cargo test runs search-cases.json), so this is
 * `diskQuery` (only date words resolved on the local clock). The old name stays
 * for the call sites in the Files box and the address bar.
 */
export const rustQuery = diskQuery;
