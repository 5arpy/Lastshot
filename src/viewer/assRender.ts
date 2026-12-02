/**
 * A lean ASS / SSA reader for the Viewer: the script header (resolution, wrap,
 * styles) and one line's override tags, resolved at a moment in time into plain
 * items a React layer can draw (no libass, no wasm). The common tags are
 * covered: \an \a \pos \move \fad \fade \fs \fn \fscx \fscy \fsp \frz \c \1c-\4c
 * \alpha \1a-\4a \bord \shad \b \i \u \s \blur \q \r \clip \iclip \k \kf \ko \t.
 * Vector drawings (\p), \fax/\fay, 3-D rotation and vector clips are skipped.
 */

export interface Col {
  r: number;
  g: number;
  b: number;
  /** Opacity 0..1 (ASS alpha is the other way round). */
  a: number;
}

export interface AssStyle {
  name: string;
  fn: string;
  fs: number;
  b: boolean;
  i: boolean;
  u: boolean;
  s: boolean;
  c1: Col;
  c2: Col;
  c3: Col;
  c4: Col;
  scx: number;
  scy: number;
  sp: number;
  frz: number;
  /** 1 outline + shadow, 3 opaque box. */
  bs: number;
  bord: number;
  shad: number;
  an: number;
  mL: number;
  mR: number;
  mV: number;
}

export interface AssDoc {
  resX: number;
  resY: number;
  wrap: number;
  styles: Map<string, AssStyle>;
  /** The Default style (or the first one). */
  base: AssStyle;
}

const WHITE: Col = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Col = { r: 0, g: 0, b: 0, a: 1 };

export const DEFAULT_ASS_STYLE: AssStyle = {
  name: "Default",
  fn: "Arial",
  fs: 20,
  b: false,
  i: false,
  u: false,
  s: false,
  c1: WHITE,
  c2: { r: 255, g: 0, b: 0, a: 1 },
  c3: BLACK,
  c4: { ...BLACK, a: 0.5 },
  scx: 100,
  scy: 100,
  sp: 0,
  frz: 0,
  bs: 1,
  bord: 2,
  shad: 2,
  an: 2,
  mL: 10,
  mR: 10,
  mV: 10,
};

/** `&HAABBGGRR`, `&HBBGGRR&` or a plain number. `alpha` says whether the top byte is an alpha. */
export function parseCol(v: string, alpha: boolean): Col | null {
  const t = v.trim();
  if (!t) return null;
  let n: number;
  if (/^&?h/i.test(t)) n = parseInt(t.replace(/^&?h/i, "").replace(/&$/, ""), 16);
  else n = parseInt(t.replace(/&$/, ""), 10);
  if (!Number.isFinite(n)) return null;
  n = n >>> 0;
  return { r: n & 255, g: (n >>> 8) & 255, b: (n >>> 16) & 255, a: alpha ? 1 - ((n >>> 24) & 255) / 255 : 1 };
}

const num = (v: string | undefined, d: number) => {
  const n = parseFloat(v ?? "");
  return Number.isFinite(n) ? n : d;
};
const flag = (v: string | undefined, d: boolean) => (v === undefined || v.trim() === "" ? d : parseInt(v, 10) !== 0);

/** SSA \a number (1-3 bottom, 5-7 top, 9-11 middle) as numpad alignment. */
export function legacyAlign(a: number): number {
  if (a < 1) return 2;
  const col = ((a - 1) & 3) + 1;
  return a >= 9 ? col + 3 : a >= 5 ? col + 6 : col;
}

export function parseAssHeader(header: string): AssDoc {
  const styles = new Map<string, AssStyle>();
  let resX = 0;
  let resY = 0;
  let wrap = 0;
  let sect = "";
  let fmt: string[] = [];
  let ssa = false;
  for (const raw of header.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(";")) continue;
    const sm = /^\[(.+)\]$/.exec(line);
    if (sm) {
      sect = sm[1].toLowerCase();
      if (sect === "v4 styles") ssa = true;
      continue;
    }
    if (sect === "script info") {
      const m = /^([^:]+):\s*(.*)$/.exec(line);
      if (!m) continue;
      const k = m[1].trim().toLowerCase();
      if (k === "playresx") resX = num(m[2], 0);
      else if (k === "playresy") resY = num(m[2], 0);
      else if (k === "wrapstyle") wrap = num(m[2], 0);
    } else if (sect.endsWith("styles")) {
      if (/^format:/i.test(line)) fmt = line.slice(7).split(",").map((x) => x.trim().toLowerCase());
      else if (/^style:/i.test(line)) {
        const parts = line.slice(6).split(",").map((x) => x.trim());
        const get = (k: string) => parts[fmt.indexOf(k)];
        const d = DEFAULT_ASS_STYLE;
        const name = get("name") ?? "Default";
        const al = num(get("alignment"), 2);
        styles.set(name, {
          name,
          fn: get("fontname") || d.fn,
          fs: num(get("fontsize"), d.fs),
          b: flag(get("bold"), false),
          i: flag(get("italic"), false),
          u: flag(get("underline"), false),
          s: flag(get("strikeout"), false),
          c1: parseCol(get("primarycolour") ?? "", !ssa) ?? d.c1,
          c2: parseCol(get("secondarycolour") ?? "", !ssa) ?? d.c2,
          c3: parseCol(get("outlinecolour") ?? get("tertiarycolour") ?? "", !ssa) ?? d.c3,
          c4: parseCol(get("backcolour") ?? "", !ssa) ?? d.c4,
          scx: num(get("scalex"), 100),
          scy: num(get("scaley"), 100),
          sp: num(get("spacing"), 0),
          frz: num(get("angle"), 0),
          bs: num(get("borderstyle"), 1) === 3 ? 3 : 1,
          bord: num(get("outline"), d.bord),
          shad: num(get("shadow"), d.shad),
          an: ssa ? legacyAlign(al) : al >= 1 && al <= 9 ? al : 2,
          mL: num(get("marginl"), 10),
          mR: num(get("marginr"), 10),
          mV: num(get("marginv"), 10),
        });
      }
    }
  }
  // libass: both missing -> 384x288; one missing -> 4:3 from the other.
  if (!resX && !resY) {
    resX = 384;
    resY = 288;
  } else if (!resX) resX = Math.round((resY * 4) / 3);
  else if (!resY) resY = Math.round((resX * 3) / 4);
  const base = styles.get("Default") ?? styles.get("*Default") ?? styles.values().next().value ?? DEFAULT_ASS_STYLE;
  return { resX, resY, wrap, styles, base };
}

// -------------------------------------------------------------------- events

type RunFields = {
  fn: string;
  fs: number;
  b: boolean;
  i: boolean;
  u: boolean;
  s: boolean;
  c1: Col;
  c2: Col;
  c3: Col;
  c4: Col;
  bord: number;
  shad: number;
  scx: number;
  scy: number;
  sp: number;
  frz: number;
  blur: number;
};
interface Transition {
  t1: number;
  t2: number;
  accel: number;
  mods: Partial<RunFields>;
}
interface RunState extends RunFields {
  t: Transition[];
}

export interface AssRun {
  text: string;
  fn: string;
  /** In script (PlayRes) units. */
  fs: number;
  b: boolean;
  i: boolean;
  u: boolean;
  s: boolean;
  fill: Col;
  outline: Col;
  back: Col;
  bord: number;
  shad: number;
  scx: number;
  scy: number;
  sp: number;
  blur: number;
  /** \kf: how far the highlight has swept across this syllable (0..1) and its colour. */
  sweep?: number;
  sweepFill?: Col;
}

export interface AssItem {
  key: string;
  layer: number;
  order: number;
  an: number;
  /** Position in script units, when the line says where it goes. */
  pos?: [number, number];
  mL: number;
  mR: number;
  mV: number;
  wrap: number;
  runs: AssRun[];
  opacity: number;
  /** Degrees, counter-clockwise as ASS (\frz). */
  rot: number;
  clip?: { x1: number; y1: number; x2: number; y2: number; inverse: boolean };
  /** 1 outline + shadow, 3 opaque box. */
  bs: number;
}

interface ParsedEvent {
  layer: number;
  style: string;
  mL: number;
  mR: number;
  mV: number;
  /** The tokens of the text with tag blocks resolved to run states. */
  pieces: { text: string; st: RunState; k?: { start: number; dur: number; sweep?: boolean } }[];
  an?: number;
  pos?: [number, number];
  move?: { x1: number; y1: number; x2: number; y2: number; t1?: number; t2?: number };
  fad?: { a: number; b: number };
  fade7?: number[];
  clip?: { x1: number; y1: number; x2: number; y2: number; inverse: boolean };
  q?: number;
  drawing: boolean;
}

const TAGS = [
  "iclip", "clip", "fscx", "fscy", "fsp", "fs", "frz", "frx", "fry", "fr", "fax", "fay", "fade", "fad", "fn", "fe", "alpha", "an", "a",
  "1c", "2c", "3c", "4c", "c", "1a", "2a", "3a", "4a", "bord", "xbord", "ybord", "blur", "be", "b", "i",
  "kf", "ko", "k", "K", "move", "org", "pos", "p", "q", "r", "shad", "xshad", "yshad", "s", "t", "u",
];

/** Splits "\\fs20\\c&H0000FF&\\t(0,500,\\fs40)" into its tags at the top level. */
export function splitTags(block: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  let started = false;
  for (const ch of block) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "\\" && depth === 0) {
      if (started && cur) out.push(cur);
      cur = "";
      started = true;
      continue;
    }
    if (started) cur += ch;
  }
  if (started && cur) out.push(cur);
  return out;
}

const args = (v: string) => v.replace(/^\(/, "").replace(/\)$/, "");

function baseState(st: AssStyle): RunState {
  return { fn: st.fn, fs: st.fs, b: st.b, i: st.i, u: st.u, s: st.s, c1: st.c1, c2: st.c2, c3: st.c3, c4: st.c4, bord: st.bord, shad: st.shad, scx: st.scx, scy: st.scy, sp: st.sp, frz: st.frz, blur: 0, t: [] };
}

function withAlpha(c: Col, a: string): Col {
  const n = parseInt(a.replace(/^&?h/i, "").replace(/&$/, ""), 16);
  return Number.isFinite(n) ? { ...c, a: 1 - (n & 255) / 255 } : c;
}

/** Applies one tag to `into` (run fields) or to the event; returns the \k duration when it is one. */
function applyTag(name: string, rest: string, into: Partial<RunFields>, cur: RunFields, ev: ParsedEvent | null, doc: AssDoc, st: AssStyle): number | "r" | null {
  const v = rest.trim();
  const n = parseFloat(v);
  switch (name) {
    case "fn": if (v) into.fn = v; break;
    case "fs": if (Number.isFinite(n)) into.fs = n > 0 ? n : st.fs; else into.fs = st.fs; break;
    case "fscx": into.scx = Number.isFinite(n) ? n : st.scx; break;
    case "fscy": into.scy = Number.isFinite(n) ? n : st.scy; break;
    case "fsp": into.sp = Number.isFinite(n) ? n : st.sp; break;
    case "frz": case "fr": into.frz = Number.isFinite(n) ? n : st.frz; break;
    case "b": into.b = v === "" ? st.b : n >= 1; break;
    case "i": into.i = v === "" ? st.i : n >= 1; break;
    case "u": into.u = v === "" ? st.u : n >= 1; break;
    case "s": into.s = v === "" ? st.s : n >= 1; break;
    case "bord": case "xbord": case "ybord": into.bord = Number.isFinite(n) ? Math.max(0, n) : st.bord; break;
    case "shad": case "xshad": case "yshad": into.shad = Number.isFinite(n) ? Math.abs(n) : st.shad; break;
    case "blur": case "be": into.blur = Number.isFinite(n) ? Math.max(0, n) : 0; break;
    case "c": case "1c": { const c = parseCol(v, false); into.c1 = c ? { ...c, a: cur.c1.a } : st.c1; break; }
    case "2c": { const c = parseCol(v, false); into.c2 = c ? { ...c, a: cur.c2.a } : st.c2; break; }
    case "3c": { const c = parseCol(v, false); into.c3 = c ? { ...c, a: cur.c3.a } : st.c3; break; }
    case "4c": { const c = parseCol(v, false); into.c4 = c ? { ...c, a: cur.c4.a } : st.c4; break; }
    case "alpha": {
      const a = v ? withAlpha(WHITE, v).a : null;
      if (a === null) { into.c1 = st.c1; into.c2 = st.c2; into.c3 = st.c3; into.c4 = st.c4; }
      else { into.c1 = { ...cur.c1, a }; into.c2 = { ...cur.c2, a }; into.c3 = { ...cur.c3, a }; into.c4 = { ...cur.c4, a }; }
      break;
    }
    case "1a": into.c1 = v ? withAlpha(cur.c1, v) : st.c1; break;
    case "2a": into.c2 = v ? withAlpha(cur.c2, v) : st.c2; break;
    case "3a": into.c3 = v ? withAlpha(cur.c3, v) : st.c3; break;
    case "4a": into.c4 = v ? withAlpha(cur.c4, v) : st.c4; break;
    case "k": case "K": case "kf": case "ko": return Number.isFinite(n) ? n / 100 : 0;
    case "r": return "r";
    default: break;
  }
  if (!ev) return null;
  switch (name) {
    case "an": if (n >= 1 && n <= 9) ev.an = n; break;
    case "a": if (n >= 1) ev.an = legacyAlign(n); break;
    case "q": if (n >= 0 && n <= 3) ev.q = n; break;
    case "p": if (n >= 1) ev.drawing = true; break;
    case "pos": { const a = args(v).split(",").map(parseFloat); if (a.length >= 2 && a.every(Number.isFinite)) ev.pos = [a[0], a[1]]; break; }
    case "move": { const a = args(v).split(",").map(parseFloat); if (a.length >= 4 && a.slice(0, 4).every(Number.isFinite)) ev.move = { x1: a[0], y1: a[1], x2: a[2], y2: a[3], ...(a.length >= 6 ? { t1: a[4], t2: a[5] } : {}) }; break; }
    case "fad": { const a = args(v).split(",").map(parseFloat); if (a.length >= 2 && a.every(Number.isFinite)) ev.fad = { a: a[0], b: a[1] }; break; }
    case "fade": { const a = args(v).split(",").map(parseFloat); if (a.length >= 7 && a.every(Number.isFinite)) ev.fade7 = a; else if (a.length === 2) ev.fad = { a: a[0], b: a[1] }; break; }
    case "clip": case "iclip": { const a = args(v).split(",").map(parseFloat); if (a.length === 4 && a.every(Number.isFinite)) ev.clip = { x1: Math.min(a[0], a[2]), y1: Math.min(a[1], a[3]), x2: Math.max(a[0], a[2]), y2: Math.max(a[1], a[3]), inverse: name === "iclip" }; break; }
    default: break;
  }
  void doc;
  return null;
}

function matchTag(seg: string): { name: string; rest: string } | null {
  for (const t of TAGS) if (seg.startsWith(t)) return { name: t, rest: seg.slice(t.length) };
  return null;
}

export function parseEvent(doc: AssDoc, raw: string): ParsedEvent | null {
  const f = splitN(raw, 7);
  if (f.length < 8) return null;
  const styleName = f[1].trim();
  const style = doc.styles.get(styleName) ?? doc.styles.get(styleName.replace(/^\*/, "")) ?? doc.base;
  const ev: ParsedEvent = { layer: parseInt(f[0], 10) || 0, style: style.name, mL: parseInt(f[3], 10) || 0, mR: parseInt(f[4], 10) || 0, mV: parseInt(f[5], 10) || 0, pieces: [], drawing: false };
  let st = baseState(style);
  let kAcc = 0;
  let kNow: { start: number; dur: number; sweep?: boolean } | undefined;
  const text = f[7];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      ev.pieces.push({ text: buf, st, ...(kNow ? { k: kNow } : {}) });
      buf = "";
    }
    kNow = undefined;
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === "{") {
      const j = text.indexOf("}", i);
      if (j < 0) {
        buf += text.slice(i);
        break;
      }
      flush();
      const next: RunState = { ...st, t: [...st.t] };
      for (const seg of splitTags(text.slice(i + 1, j))) {
        const m = matchTag(seg);
        if (!m) continue;
        if (m.name === "t") {
          const a = args(m.rest);
          const at = a.indexOf("\\");
          if (at < 0) continue;
          const nums = a.slice(0, at).split(",").map((x) => x.trim()).filter(Boolean).map(parseFloat);
          const tr: Transition = { t1: 0, t2: 0, accel: 1, mods: {} };
          if (nums.length === 1) tr.accel = nums[0];
          else if (nums.length >= 2) {
            tr.t1 = nums[0];
            tr.t2 = nums[1];
            if (nums.length >= 3) tr.accel = nums[2];
          }
          const mods: Partial<RunFields> = {};
          for (const s2 of splitTags(a.slice(at))) {
            const m2 = matchTag(s2);
            if (m2) applyTag(m2.name, m2.rest, mods, next, null, doc, style);
          }
          tr.mods = mods;
          next.t.push(tr);
          continue;
        }
        const into: Partial<RunFields> = {};
        const r = applyTag(m.name, m.rest, into, next, ev, doc, style);
        if (r === "r") {
          // \r resets to the style (or to another one named after it).
          const to = doc.styles.get(m.rest.trim()) ?? style;
          Object.assign(next, baseState(to));
        } else if (typeof r === "number") {
          kNow = { start: kAcc, dur: r, ...(m.name === "kf" || m.name === "K" ? { sweep: true } : {}) };
          kAcc += r;
        } else Object.assign(next, into);
      }
      st = next;
      i = j + 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      const nx = text[i + 1];
      if (nx === "N") buf += "\n";
      else if (nx === "n") buf += ev.q === 2 || doc.wrap === 2 ? "\n" : " ";
      else if (nx === "h") buf += " ";
      else {
        buf += ch;
        i++;
        continue;
      }
      i += 2;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return ev;
}

function splitN(s: string, n: number): string[] {
  const out: string[] = [];
  let from = 0;
  for (let k = 0; k < n; k++) {
    const at = s.indexOf(",", from);
    if (at < 0) break;
    out.push(s.slice(from, at));
    from = at + 1;
  }
  out.push(s.slice(from));
  return out;
}

const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const lerpCol = (a: Col, b: Col, p: number): Col => ({ r: lerp(a.r, b.r, p), g: lerp(a.g, b.g, p), b: lerp(a.b, b.b, p), a: lerp(a.a, b.a, p) });

function resolveState(st: RunState, ms: number, durMs: number): RunFields {
  const out: RunFields = { ...st };
  for (const tr of st.t) {
    const t1 = tr.t1;
    const t2 = tr.t2 > 0 ? tr.t2 : durMs;
    const p0 = t2 > t1 ? (ms - t1) / (t2 - t1) : ms >= t1 ? 1 : 0;
    const p = Math.pow(Math.max(0, Math.min(1, p0)), tr.accel > 0 ? tr.accel : 1);
    if (p <= 0) continue;
    const m = tr.mods;
    for (const key of ["fs", "bord", "shad", "scx", "scy", "sp", "frz", "blur"] as const) if (m[key] !== undefined) out[key] = lerp(out[key], m[key] as number, p);
    for (const key of ["c1", "c2", "c3", "c4"] as const) if (m[key]) out[key] = lerpCol(out[key], m[key] as Col, p);
    if (p >= 1) for (const key of ["b", "i", "u", "s", "fn"] as const) if (m[key] !== undefined) (out as unknown as Record<string, unknown>)[key] = m[key];
  }
  return out;
}

/** One line at `rel` seconds into it, resolved for drawing. Null for drawings and empty lines. */
export function resolveEvent(doc: AssDoc, raw: string, rel: number, dur: number, key: string, order: number): AssItem | null {
  const ev = parseEvent(doc, raw);
  if (!ev || ev.drawing) return null;
  const style = doc.styles.get(ev.style) ?? doc.base;
  const ms = rel * 1000;
  const durMs = dur * 1000;
  const runs: AssRun[] = [];
  for (const p of ev.pieces) {
    const r = resolveState(p.st, ms, durMs);
    let fill = r.c1;
    let sweep: number | undefined;
    if (p.k && rel < p.k.start) fill = r.c2;
    else if (p.k?.sweep && p.k.dur > 0 && rel < p.k.start + p.k.dur) {
      fill = r.c2;
      sweep = (rel - p.k.start) / p.k.dur;
    }
    runs.push({ text: p.text, fn: r.fn, fs: r.fs, b: r.b, i: r.i, u: r.u, s: r.s, fill, outline: r.c3, back: r.c4, bord: r.bord, shad: r.shad, scx: r.scx, scy: r.scy, sp: r.sp, blur: r.blur, ...(sweep !== undefined ? { sweep, sweepFill: r.c1 } : {}) });
  }
  if (!runs.length || runs.every((r) => !r.text.trim())) return null;
  let pos = ev.pos;
  if (ev.move) {
    const t1 = ev.move.t1 ?? 0;
    const t2 = ev.move.t2 && ev.move.t2 > 0 ? ev.move.t2 : durMs;
    const p = t2 > t1 ? Math.max(0, Math.min(1, (ms - t1) / (t2 - t1))) : 1;
    pos = [lerp(ev.move.x1, ev.move.x2, p), lerp(ev.move.y1, ev.move.y2, p)];
  }
  let opacity = 1;
  if (ev.fad) {
    const fi = ev.fad.a > 0 ? Math.min(1, ms / ev.fad.a) : 1;
    const fo = ev.fad.b > 0 ? Math.min(1, (durMs - ms) / ev.fad.b) : 1;
    opacity = Math.max(0, Math.min(fi, fo));
  } else if (ev.fade7) {
    const [a1, a2, a3, t1, t2, t3, t4] = ev.fade7;
    const al = ms < t1 ? a1 : ms < t2 ? lerp(a1, a2, (ms - t1) / Math.max(1, t2 - t1)) : ms < t3 ? a2 : ms < t4 ? lerp(a2, a3, (ms - t3) / Math.max(1, t4 - t3)) : a3;
    opacity = 1 - Math.max(0, Math.min(255, al)) / 255;
  }
  const first = resolveState(ev.pieces[0].st, ms, durMs);
  return {
    key,
    layer: ev.layer,
    order,
    an: ev.an ?? style.an,
    ...(pos ? { pos } : {}),
    mL: ev.mL || style.mL,
    mR: ev.mR || style.mR,
    mV: ev.mV || style.mV,
    wrap: ev.q ?? doc.wrap,
    runs,
    opacity,
    rot: first.frz,
    ...(ev.clip ? { clip: ev.clip } : {}),
    bs: style.bs,
  };
}

// ---------------------------------------------------------------------- CSS

export const css = (c: Col, mul = 1) => `rgba(${c.r},${c.g},${c.b},${+(c.a * mul).toFixed(3)})`;

const cellCache = new Map<string, number>();
/** Forget measured fonts (attached fonts just arrived). */
export function resetCells(): void {
  cellCache.clear();
}
/** Ascent + descent of a font as a multiple of its em: ASS sizes are cell heights, CSS sizes are ems. */
export function cellOf(fn: string, bold: boolean): number {
  const key = `${bold ? "b" : "n"}|${fn}`;
  const hit = cellCache.get(key);
  if (hit) return hit;
  let cell = 1.15;
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (ctx) {
      ctx.font = `${bold ? "bold " : ""}100px "${fn.replace(/"/g, "")}", sans-serif`;
      const m = ctx.measureText("Hg");
      if (m.fontBoundingBoxAscent && m.fontBoundingBoxDescent) cell = (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent) / 100;
    }
  } catch {
    /* jsdom: no canvas */
  }
  cellCache.set(key, cell);
  return cell;
}

/** A text-shadow list for an outline of `r` px around the glyphs (round, no miter spikes) plus a shadow offset. */
export function edgeShadow(outline: Col, r: number, back: Col, sh: number, fillAlpha = 1): string {
  const out: string[] = [];
  if (r > 0.2) {
    const n = Math.max(8, Math.min(28, Math.ceil(r * 4)));
    const rings = r > 3 ? [r, r * 0.55] : [r];
    for (const rr of rings) for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      out.push(`${(Math.cos(a) * rr).toFixed(2)}px ${(Math.sin(a) * rr).toFixed(2)}px 0 ${css(outline, fillAlpha)}`);
    }
  }
  if (sh > 0.2) {
    const src = r > 0.2 ? [[0, 0], ...Array.from({ length: 8 }, (_, k) => [Math.cos((k / 8) * Math.PI * 2) * r, Math.sin((k / 8) * Math.PI * 2) * r])] : [[0, 0]];
    for (const [x, y] of src) out.push(`${(x + sh).toFixed(2)}px ${(y + sh).toFixed(2)}px 0 ${css(back, fillAlpha)}`);
  }
  return out.join(",") || "none";
}
