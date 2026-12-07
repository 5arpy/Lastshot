/**
 * The viewer's quick edit, as data: where the clip is split and which parts
 * are removed. One truth for the cutting bar, playback (removed parts are
 * skipped), the summary and the save (`kept`).
 *
 * A clip of length `dur` is split at `cuts` (sorted, strictly inside it) into
 * `cuts.length + 1` parts; `off[i]` says part i is removed. In and out are no
 * special case: "start here" removes everything before the playhead, "end
 * here" everything after it, and dragging the start or end handle moves that
 * edge. Next to each other, removed parts join into one (a removed stretch is
 * one thing to put back); kept parts stay split where the user split them.
 */

export interface Edit {
  cuts: number[];
  off: boolean[];
}

export interface Part {
  i: number;
  a: number;
  b: number;
  off: boolean;
}

/** The shortest part a split or a drag leaves (seconds). */
export const MIN_PART = 0.05;

export const EMPTY: Edit = { cuts: [], off: [false] };

export function isEmpty(e: Edit): boolean {
  return e.cuts.length === 0 && !e.off[0];
}

/** The parts, in order. */
export function parts(e: Edit, dur: number): Part[] {
  const out: Part[] = [];
  for (let i = 0; i <= e.cuts.length; i++) {
    out.push({ i, a: i === 0 ? 0 : e.cuts[i - 1], b: i === e.cuts.length ? dur : e.cuts[i], off: !!e.off[i] });
  }
  return out;
}

/** The part at `t` (a time on a cut belongs to the part that starts there). */
export function partAt(e: Edit, t: number): number {
  let i = 0;
  while (i < e.cuts.length && t >= e.cuts[i] - 1e-6) i++;
  return i;
}

/** Removed parts next to each other join; cuts too close to each other or to the ends go. */
export function normalize(e: Edit, dur: number): Edit {
  let x = e;
  for (let pass = 0; pass < 4; pass++) {
    const cuts: number[] = [];
    const off: boolean[] = [!!x.off[0]];
    for (let i = 0; i < x.cuts.length; i++) {
      const c = x.cuts[i];
      const next = !!x.off[i + 1];
      const prevCut = cuts.length ? cuts[cuts.length - 1] : 0;
      // A sliver before the cut goes and the part after it takes its place; a sliver at the end goes into the part before.
      if (!(c > prevCut + MIN_PART / 2)) {
        off[off.length - 1] = next;
        continue;
      }
      if (dur > 0 && !(c < dur - MIN_PART / 2)) continue;
      if (off[off.length - 1] && next) continue; // two removed parts: one
      cuts.push(c);
      off.push(next);
    }
    const same = cuts.length === x.cuts.length && off.every((o, i) => o === !!x.off[i]);
    x = { cuts, off };
    if (same) break;
  }
  return x;
}

/** Splits at `t`; both halves keep the part's state. Nothing changes too close to a cut or an end. */
export function split(e: Edit, t: number, dur: number): Edit | null {
  if (!(t > MIN_PART && t < dur - MIN_PART)) return null;
  if (e.cuts.some((c) => Math.abs(c - t) < MIN_PART)) return null;
  const i = partAt(e, t);
  const cuts = [...e.cuts.slice(0, i), t, ...e.cuts.slice(i)];
  const off = [...e.off.slice(0, i + 1), e.off[i], ...e.off.slice(i + 1)];
  return { cuts, off };
}

/** How many parts are kept. */
export function keptCount(e: Edit): number {
  return e.off.filter((o) => !o).length;
}

/** Removes part `i`, or puts it back when it is removed. Null when it would remove everything. */
export function toggle(e: Edit, i: number, dur: number): Edit | null {
  if (i < 0 || i > e.cuts.length) return null;
  if (!e.off[i] && keptCount(e) <= 1) return null;
  const off = [...e.off];
  off[i] = !off[i];
  return normalize({ cuts: [...e.cuts], off }, dur);
}

/** Sets `[a, b)` to removed (`off`) or kept, splitting where needed. Kept parts touching `[a, b]` at its edges join with it. */
export function setRange(e: Edit, a: number, b: number, off: boolean, dur: number): Edit {
  a = Math.max(0, Math.min(dur, a));
  b = Math.max(0, Math.min(dur, b));
  if (b - a < 1e-6) return e;
  let x: Edit = { cuts: [...e.cuts], off: [...e.off] };
  for (const t of [a, b]) {
    if (t > 1e-6 && t < dur - 1e-6 && !x.cuts.some((c) => Math.abs(c - t) < 1e-6)) {
      const i = partAt(x, t);
      x = { cuts: [...x.cuts.slice(0, i), t, ...x.cuts.slice(i)], off: [...x.off.slice(0, i + 1), x.off[i], ...x.off.slice(i + 1)] };
    }
  }
  const ps = parts(x, dur);
  const nOff = ps.map((p) => (p.a >= a - 1e-6 && p.b <= b + 1e-6 ? off : p.off));
  // A kept stretch that was put back joins the kept parts it touches (no stray split at its edges).
  const cuts: number[] = [];
  const offs: boolean[] = [nOff[0]];
  for (let i = 0; i < x.cuts.length; i++) {
    const c = x.cuts[i];
    const atEdge = Math.abs(c - a) < 1e-6 || Math.abs(c - b) < 1e-6;
    if (!off && atEdge && !offs[offs.length - 1] && !nOff[i + 1]) continue;
    cuts.push(c);
    offs.push(nOff[i + 1]);
  }
  return normalize({ cuts, off: offs }, dur);
}

/** Where the kept clip starts and ends. */
export function bounds(e: Edit, dur: number): { start: number; end: number } {
  const ps = parts(e, dur).filter((p) => !p.off);
  if (!ps.length) return { start: 0, end: 0 };
  return { start: ps[0].a, end: ps[ps.length - 1].b };
}

/** "Start here": everything before `t` is removed, and what was removed between `t` and the old start comes back. */
export function startAt(e: Edit, t: number, dur: number): Edit | null {
  const { start, end } = bounds(e, dur);
  if (!(t < end - MIN_PART)) return null;
  if (t < start) return setRange(setRange(e, 0, t, true, dur), t, start, false, dur);
  return t <= MIN_PART ? setRange(e, 0, start, false, dur) : setRange(e, 0, t, true, dur);
}

/** "End here": everything after `t` is removed, and what was removed between the old end and `t` comes back. */
export function endAt(e: Edit, t: number, dur: number): Edit | null {
  const { start, end } = bounds(e, dur);
  if (!(t > start + MIN_PART)) return null;
  if (t > end) return setRange(setRange(e, t, dur, true, dur), end, t, false, dur);
  return t >= dur - MIN_PART ? setRange(e, end, dur, false, dur) : setRange(e, t, dur, true, dur);
}

/** Moves cut `ci` to `t`, kept between its neighbours (and `MIN_PART` from them). */
export function moveCut(e: Edit, ci: number, t: number, dur: number): Edit {
  const lo = (ci === 0 ? 0 : e.cuts[ci - 1]) + MIN_PART;
  const hi = (ci === e.cuts.length - 1 ? dur : e.cuts[ci + 1]) - MIN_PART;
  const cuts = [...e.cuts];
  cuts[ci] = Math.max(lo, Math.min(hi, t));
  return { cuts, off: [...e.off] };
}

/** The kept parts as save ranges: kept parts next to each other join. */
export function kept(e: Edit, dur: number): [number, number][] {
  const out: [number, number][] = [];
  for (const p of parts(e, dur)) {
    if (p.off || p.b - p.a < 1e-6) continue;
    const last = out[out.length - 1];
    if (last && Math.abs(last[1] - p.a) < 1e-6) last[1] = p.b;
    else out.push([p.a, p.b]);
  }
  return out;
}

/** Seconds kept. */
export function keptSeconds(e: Edit, dur: number): number {
  return kept(e, dur).reduce((s, [a, b]) => s + (b - a), 0);
}

/**
 * Playback over the edit: at `t`, where to be. Inside a removed part: the
 * start of the next kept one (`null` past the last kept part: the end).
 */
export function playAt(e: Edit, t: number, dur: number): number | null | undefined {
  const ps = parts(e, dur);
  const i = partAt(e, t);
  if (!ps[i]?.off) return undefined;
  const next = ps.slice(i + 1).find((p) => !p.off);
  return next ? next.a : null;
}

/** The cut times and the kept clip's edges, for jumping between them (sorted, no repeats). */
export function stops(e: Edit, dur: number): number[] {
  const s = new Set<number>([0, dur, ...e.cuts]);
  return [...s].sort((x, y) => x - y);
}

/** The key frame at or before `t` (where a lossless part really starts), or `t` when none is known. */
export function keyBefore(keys: number[], t: number): number {
  let best = -1;
  for (const k of keys) {
    if (k <= t + 1e-3) best = k;
    else break;
  }
  return best < 0 ? t : best;
}

/** How early a lossless save starts each kept part (seconds), from the key frames. */
export function earlyBy(keys: number[], ranges: [number, number][]): number[] {
  return ranges.map(([a]) => (keys.length ? Math.max(0, a - keyBefore(keys, a)) : 0));
}

/** A typed or stored edit made safe for a clip of `dur` seconds (null when it says nothing). */
export function clean(raw: unknown, dur: number): Edit | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { cuts?: unknown; off?: unknown };
  if (!Array.isArray(r.cuts) || !Array.isArray(r.off) || r.off.length !== r.cuts.length + 1) return null;
  const cuts = r.cuts.map(Number);
  if (cuts.some((c, i) => !Number.isFinite(c) || (i > 0 && c <= cuts[i - 1]))) return null;
  if (dur > 0 && cuts.some((c) => c <= 0 || c >= dur)) return null;
  const e = normalize({ cuts, off: r.off.map(Boolean) }, dur);
  return keptCount(e) === 0 ? null : e;
}

// ------------------------------------------------------------------ memory

const STORE = "lastshot.viewer.quickEdits";
const KEEP = 50;
type Stored = Record<string, { cuts: number[]; off: boolean[]; dur: number; at: number }>;

function readAll(): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) ?? "{}");
    return v && typeof v === "object" ? (v as Stored) : {};
  } catch {
    return {};
  }
}

/** The edit kept for this file (the last 50 files, across restarts), when it still fits the clip. */
export function recall(key: string, dur: number): Edit | null {
  const v = readAll()[key];
  if (!v) return null;
  if (dur > 0 && v.dur > 0 && Math.abs(v.dur - dur) > 0.5) return null; // the file changed (overwritten): its old edit does not fit
  return clean(v, dur);
}

/** Keeps (or, when empty, forgets) the edit of this file. */
export function remember(key: string, e: Edit, dur: number): void {
  const all = readAll();
  if (isEmpty(e)) delete all[key];
  else all[key] = { cuts: e.cuts, off: e.off, dur, at: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > KEEP) {
    keys.sort((x, y) => all[x].at - all[y].at).slice(0, keys.length - KEEP).forEach((k) => delete all[k]);
  }
  try {
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch {
    /* full: the edit stays for this session */
  }
}
