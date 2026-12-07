/**
 * Pre-render: smooth frame-by-frame stepping and scrubbing.
 *
 * Every player stutters on , and . because each step is a seek: the decoder
 * goes back to the last key frame and decodes forward to the frame asked for
 * (up to a few hundred frames in a game recording). Here a part of the clip
 * (the whole clip, the in–out part, the A–B loop, or a window around the
 * playhead) is decoded once into pictures held in memory; stepping and
 * scrubbing inside it then draw a picture that is already there.
 *
 * Two decoders, the fast one first:
 * - WebCodecs (`VideoDecoder`, the GPU's decoder) fed with the clip's own
 *   samples, read by the engine (`viewer_video_index` / `viewer_read_span`):
 *   many times faster than playing, any position.
 * - A hidden copy of the video that plays the part once and keeps every frame
 *   it shows (`requestVideoFrameCallback`), then fills the few it skipped by
 *   seeking. Real time, but works for every file the viewer can play.
 *
 * Memory is bounded: the pictures are made at the size they are seen at (never
 * bigger than the clip). A part that would not fit the budget is kept as JPEGs
 * (only the frames around the playhead are pictures) and, when even that does not
 * fit, shortened around the playhead, and says so. The budget counts everything:
 * the compact copies, the pictures near the playhead and the encoder's canvases.
 */

export interface FrameRange {
  from: number;
  to: number;
}

export interface CacheStatus {
  state: "idle" | "preparing" | "paused" | "ready" | "error";
  /** The part asked for (seconds). */
  range: FrameRange | null;
  /** Frames held, and how many the part has. */
  done: number;
  total: number;
  bytes: number;
  /** Picture size of the held frames. */
  size: { w: number; h: number } | null;
  /** Which decoder made them. */
  via: "gpu" | "player" | "mixed" | null;
  /** Whether this part was asked for by the user (not the window around a paused playhead). */
  explicit: boolean;
  /** Said once ready: the part was shortened or made smaller to fit the memory budget. */
  note: string | null;
  error: string | null;
  /** Kept as JPEGs, with only the frames around the playhead as pictures (a part bigger than the memory as pictures). */
  compact: boolean;
}

export const IDLE: CacheStatus = { state: "idle", range: null, done: 0, total: 0, bytes: 0, size: null, via: null, explicit: false, note: null, error: null, compact: false };

interface Held {
  pts: number;
  /** The picture, when it is ready to draw (always, unless the frames are kept compact). */
  bmp: ImageBitmap | null;
  /** The compact copy (JPEG at the size it is seen). */
  blob: Blob | null;
  bytes: number;
  loading: boolean;
}

// ------------------------------------------------------------------ pure helpers (tested)

/** The size the pictures are made at: as seen (stage × dpr), never above the clip, shrunk until `frames` fit `budget`. */
export function planSize(natural: { w: number; h: number }, seen: { w: number; h: number }, frames: number, budget: number): { w: number; h: number; fits: boolean } {
  const nw = Math.max(2, natural.w);
  const nh = Math.max(2, natural.h);
  let k = Math.min(1, seen.w > 0 ? seen.w / nw : 1, seen.h > 0 ? seen.h / nh : 1);
  const per = (s: number) => Math.round(nw * s) * Math.round(nh * s) * 4;
  const fitK = Math.sqrt(budget / Math.max(1, frames * nw * nh * 4));
  if (per(k) * frames > budget) k = Math.min(k, fitK);
  const minK = Math.min(1, 360 / nh);
  const fits = k >= minK - 1e-9;
  k = Math.max(k, minK);
  const w = Math.max(2, Math.round(nw * k));
  const h = Math.max(2, Math.round(nh * k));
  return { w, h, fits };
}

/**
 * What the compact mode holds besides the JPEGs, for a picture of `raw` bytes: how many frames on
 * each side of the playhead are pictures (`hot`), and how many encoder canvases are kept (`pool`).
 * The pictures near the playhead are at most a quarter of the budget, the canvases a twentieth.
 */
export function planHot(raw: number, budget: number, hotMax = 30): { hot: number; pool: number; reserve: number } {
  const r = Math.max(1, raw);
  // Pictures kept: up to 2 * (hot + 8) + 1 (the ones just past the window are let go only beyond +8).
  const hot = Math.max(1, Math.min(hotMax, Math.floor((budget * 0.25) / r / 2 - 8.5)));
  const pool = Math.max(1, Math.min(8, Math.floor((budget * 0.05) / r)));
  return { hot, pool, reserve: (2 * (hot + 8) + 1 + pool) * r };
}

/** A part shortened around `at` so `maxFrames` fit (kept inside the clip). */
export function trimAround(r: FrameRange, at: number, maxFrames: number, fps: number): FrameRange {
  const want = Math.max(1, maxFrames) / Math.max(1, fps);
  if (r.to - r.from <= want) return r;
  let from = Math.max(r.from, at - want / 2);
  const to = Math.min(r.to, from + want);
  from = Math.max(r.from, to - want);
  return { from, to };
}

/** Index of the last held frame that starts at or before `t` (−1: none). */
export function frameIndexAt(pts: number[], t: number): number {
  let lo = 0;
  let hi = pts.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid] <= t + 1e-4) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

/**
 * How many of the sorted times `pts` lie in [from, to): a time within 0.1 ms of `from` counts, one within 0.1 ms of `to`
 * does not (it is the next group's key frame). frameIndexAt's own 0.1 ms slack must not be used for this: with it, a
 * group counted its last frame only when the next group's key frame was held too, so the playhead's own group and the
 * ones ahead of it never became steppable (fix/viewer-prerender, 2026-12-06).
 */
export function framesIn(pts: number[], from: number, to: number): number {
  const lower = (t: number) => {
    let lo = 0;
    let hi = pts.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (pts[m] < t) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  return Math.max(0, lower(to - 1e-4) - lower(from - 1e-4));
}

/** The run (of whole decoded groups) that holds `t`, if any. Runs are sorted, apart and [from, to). */
export function spanAt(runs: FrameRange[], t: number): FrameRange | null {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (t < runs[m].from - 1e-6) hi = m - 1;
    else if (t >= runs[m].to - 1e-6) lo = m + 1;
    else return runs[m];
  }
  return null;
}

/** Adds a span to the runs, joining the ones it touches (a group ends where the next one starts). */
export function addRun(runs: FrameRange[], r: FrameRange): FrameRange[] {
  const out: FrameRange[] = [];
  let cur = { ...r };
  for (const x of runs) {
    if (x.to < cur.from - 1e-4 || x.from > cur.to + 1e-4) out.push(x);
    else cur = { from: Math.min(x.from, cur.from), to: Math.max(x.to, cur.to) };
  }
  out.push(cur);
  return out.sort((a, b) => a.from - b.from);
}

/**
 * The frame at `p` was let go (the farthest from the playhead, so the first or the last held): the run holding it now
 * ends at `p`, or starts at `next` (the next frame held) when it was the first. A run left empty goes.
 */
export function cutRun(runs: FrameRange[], p: number, next: number | null): FrameRange[] {
  const out: FrameRange[] = [];
  for (const x of runs) {
    if (p < x.from - 1e-6 || p >= x.to - 1e-6) out.push(x);
    else if (next !== null) {
      if (next < x.to - 1e-6) out.push({ from: next, to: x.to });
    } else if (p > x.from + 1e-6) out.push({ from: x.from, to: p });
  }
  return out;
}

/** A key-frame group of the sample table: samples [k0, k1) in decode order, shown from `from` to `to`. */
export interface Gop {
  k0: number;
  k1: number;
  from: number;
  to: number;
  /** Frames of the group inside the part asked for. */
  count: number;
}

/** The key-frame groups of a sample table that show anything of `range` (`to` of a group is where the next frame starts). */
export function gopsOf(samples: [number, number, number, number][], range: FrameRange, fps: number): Gop[] {
  const sorted = samples.map((s) => s[0]).sort((a, b) => a - b);
  const fd = 1 / Math.max(1, fps);
  const nextAfter = (t: number) => {
    const i = frameIndexAt(sorted, t);
    return i + 1 < sorted.length ? sorted[i + 1] : t + fd;
  };
  const out: Gop[] = [];
  let k0 = -1;
  const close = (k1: number) => {
    if (k0 < 0) return;
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = k0; k < k1; k++) {
      lo = Math.min(lo, samples[k][0]);
      hi = Math.max(hi, samples[k][0]);
    }
    const to = nextAfter(hi);
    if (to > range.from + 1e-6 && lo < range.to + 1e-6) {
      let count = 0;
      for (let k = k0; k < k1; k++) if (samples[k][0] >= range.from - 0.02 && samples[k][0] <= range.to + 1e-3) count++;
      out.push({ k0, k1, from: lo, to, count });
    }
  };
  for (let k = 0; k < samples.length; k++) {
    if (samples[k][2]) {
      close(k);
      k0 = k;
    }
  }
  close(samples.length);
  return out;
}

/** The WebCodecs codec string from the codec and its config record (avcC / hvcC / av1C). */
export function codecString(codec: string, cfg: Uint8Array): string | null {
  const hx = (n: number) => n.toString(16).padStart(2, "0");
  if (codec === "h264") {
    if (cfg.length < 4) return null;
    return `avc1.${hx(cfg[1])}${hx(cfg[2])}${hx(cfg[3])}`;
  }
  if (codec === "hevc") {
    if (cfg.length < 13) return null;
    const space = (cfg[1] >> 6) & 3;
    const tier = (cfg[1] >> 5) & 1;
    const profile = cfg[1] & 31;
    const compat = ((cfg[2] << 24) | (cfg[3] << 16) | (cfg[4] << 8) | cfg[5]) >>> 0;
    // The compatibility flags are written bit-reversed.
    let rev = 0;
    for (let i = 0; i < 32; i++) if (compat & (1 << i)) rev |= 1 << (31 - i);
    const cons = Array.from(cfg.slice(6, 12));
    while (cons.length && cons[cons.length - 1] === 0) cons.pop();
    const sp = space ? String.fromCharCode(64 + space) : "";
    return `hvc1.${sp}${profile}.${(rev >>> 0).toString(16)}.${tier ? "H" : "L"}${cfg[12]}${cons.length ? "." + cons.map((c) => c.toString(16)).join(".") : ""}`;
  }
  if (codec === "av1") {
    if (cfg.length < 3) return null;
    const profile = (cfg[1] >> 5) & 7;
    const level = cfg[1] & 31;
    const tier = (cfg[2] >> 7) & 1;
    const high = (cfg[2] >> 6) & 1;
    const twelve = (cfg[2] >> 5) & 1;
    const depth = high ? (twelve ? 12 : 10) : 8;
    return `av01.${profile}.${String(level).padStart(2, "0")}${tier ? "H" : "M"}.${String(depth).padStart(2, "0")}`;
  }
  return null;
}

// ------------------------------------------------------------------ engine side

export interface VideoIndex {
  codec: string;
  /** base64 of the avcC / hvcC / av1C record. */
  config: string;
  width: number;
  height: number;
  /** Per sample in decode order: [presentation time in s, size, key 0/1, file offset]. */
  samples: [number, number, number, number][];
  /** Only the part asked for (a fragmented file is read around the place, never as a whole). */
  partial?: boolean;
}

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
const invoke: Invoke | null =
  typeof window !== "undefined" && window.__TAURI__ ? (cmd, args) => window.__TAURI__!.core.invoke(cmd, args) : null;

/**
 * The sample table, read once per file (every step window asks again). A fragmented MP4 without an
 * index (a streaming download, a recording cut off by a crash) is never read whole: the engine reads
 * only the fragments of the part asked for (`partial`), and those are not kept.
 */
const indexes = new Map<string, Promise<VideoIndex>>();
const fragmented = new Set<string>();
function videoIndex(path: string, part?: FrameRange): Promise<VideoIndex> {
  const hit = indexes.get(path);
  // A first ask still on its way: a part of another place is asked again.
  if (hit) return hit.then((ix) => (ix.partial ? videoIndex(path, part) : ix));
  const args = part ? { path, from: part.from, to: part.to } : { path };
  const p = invoke!<VideoIndex>("viewer_video_index", args);
  if (fragmented.has(path)) return p;
  // Not known yet: a whole table is kept; a part says the file is fragmented.
  const whole = p.then((ix) => {
    if (ix.partial) {
      fragmented.add(path);
      indexes.delete(path);
    }
    return ix;
  });
  whole.catch(() => indexes.delete(path));
  indexes.set(path, whole);
  while (indexes.size > 3) indexes.delete(indexes.keys().next().value!);
  return whole;
}
/**
 * The real frame times of a file (VFR, 29.97, 23.976 are exact), read once from the sample table (no decoding) and
 * kept for the file opened. `framePts` answers at once from what is loaded; the first ask starts the read.
 * Null: not known (yet), or a fragmented file (never read whole): steps then go by the clip's fps.
 */
const ptsOf = new Map<string, number[] | null>();
/** The first read of a file's table, while it is on its way (a step waits for it instead of guessing by the fps). */
const ptsLoad = new Map<string, Promise<void>>();
export function framePts(path: string): number[] | null {
  if (ptsOf.has(path)) return ptsOf.get(path) ?? null;
  if (!invoke || fragmented.has(path)) return null;
  ptsOf.set(path, null);
  const load = videoIndex(path)
    .then((ix) => {
      if (ix.partial) {
        // A fragmented file: the part that came back is kept (the first steps there are exact at once).
        rememberPts(path, ix);
        return;
      }
      const a = ix.samples.map((s) => s[0]).sort((x, y) => x - y);
      ptsOf.set(path, a);
      while (ptsOf.size > 2) ptsOf.delete(ptsOf.keys().next().value!);
    })
    .catch(() => undefined)
    .finally(() => ptsLoad.delete(path));
  ptsLoad.set(path, load);
  return null;
}
/**
 * A fragmented file is never read whole: the frame times of the parts read so far (by the pre-render, or by a step)
 * are kept merged, so a step there lands on the file's real next frame too (a recording drops a frame now and then:
 * stepping by the frame rate would show one frame twice there, measured on a real recording 2026-12-06).
 */
const partPts = new Map<string, { pts: number[]; spans: FrameRange[] }>();
function rememberPts(path: string, ix: VideoIndex, asked?: FrameRange): void {
  if (!ix.partial || !ix.samples.length) return;
  const got = ix.samples.map((s) => s[0]).sort((a, b) => a - b);
  // The part asked for is known whole, also where it runs past the file's start or end (no frames there).
  const span = { from: Math.min(got[0], asked ? Math.max(0, asked.from) : got[0]), to: Math.max(got[got.length - 1], asked?.to ?? 0) };
  const was = partPts.get(path) ?? { pts: [], spans: [] };
  const merged = [...was.pts.filter((p) => p < span.from - 1e-6 || p > span.to + 1e-6), ...got].sort((a, b) => a - b);
  partPts.set(path, { pts: merged, spans: addRun(was.spans, span) });
  while (partPts.size > 2) partPts.delete(partPts.keys().next().value!);
}
const asking = new Map<string, Promise<void>>();
const partKey = (path: string, t: number) => `${path}|${Math.floor(t / 10)}`;
/**
 * The real frame times around `t` (for a step `n` away), whole-file or from the parts read; null when not known yet
 * (the part around `t` is then read, a few ms, for the next step).
 */
export function framePtsNear(path: string, t: number, n: number): number[] | null {
  const whole = framePts(path);
  if (whole && whole.length) return whole;
  if (!invoke || !fragmented.has(path)) return null;
  const k = partPts.get(path);
  const reach = Math.abs(n) / 10 + 0.5;
  const sp = k ? spanAt(k.spans, t) : null;
  if (k && sp && t - reach >= sp.from - 1e-6 && t + reach <= sp.to + 1e-6) return k.pts;
  const key = partKey(path, t);
  if (!asking.has(key)) {
    const asked = { from: Math.max(0, t - 10), to: t + 10 };
    asking.set(
      key,
      invoke<VideoIndex>("viewer_video_index", { path, ...asked })
        .then((ix) => rememberPts(path, ix, asked))
        .catch(() => undefined)
        .finally(() => asking.delete(key)),
    );
  }
  return null;
}
/**
 * Settles once the real frame times around `t` are known (the table's first read, or the part of a fragmented file
 * around `t`, a few ms); null when they are known already or never will be (no engine, an unreadable file). A step
 * waits for it rather than stepping by the fps: a recording drops frames, and an fps step there shows a frame twice.
 */
export function framePtsWhen(path: string, t: number, n: number): Promise<void> | null {
  if (framePtsNear(path, t, n) || !invoke) return null;
  const load = ptsLoad.get(path);
  if (load) return load.then(() => (framePtsNear(path, t, n) ? undefined : asking.get(partKey(path, t))));
  return asking.get(partKey(path, t)) ?? null;
}
/** Forget a file's sample table (it was changed, replaced or deleted). */
export function forgetIndex(path: string): void {
  partPts.delete(path);
  ptsOf.delete(path);
  indexes.delete(path);
  fragmented.delete(path);
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ------------------------------------------------------------------ the cache

export interface PrepareOpts {
  path: string;
  url: string;
  fps: number;
  duration: number;
  natural: { w: number; h: number };
  /** Size the picture is seen at (device px). */
  seen: { w: number; h: number };
  range: FrameRange;
  /** Where the playhead is (a part that does not fit is kept around it). */
  at: number;
  budget: number;
  explicit: boolean;
  /** The budget was cut down by the memory free right now (the note says so). */
  lowMemory?: boolean;
  /** Which way the playhead moves (+1 later, -1 earlier, 0 a jump): that side is made first and kept longer. */
  dir?: number;
  /** Carry on a paused part: the frames held stay, only the rest is made (the same part, size and memory plan). */
  keep?: boolean;
}

export class FrameCache {
  private held: Held[] = [];
  private pts: number[] = [];
  private job: AbortController | null = null;
  private listeners = new Set<(s: CacheStatus) => void>();
  private hotListeners = new Set<() => void>();
  status: CacheStatus = IDLE;
  /** Bumped on every change (frames added or freed). */
  version = 0;
  /** Bumped by clear(): late results of an older job are dropped. */
  private gen = 0;
  private fpsNow = 30;
  private budget = Infinity;
  /** Compact: every frame kept as a JPEG at the size it is seen; only the frames around the playhead as pictures. */
  private compact = false;
  private focusAt: number | null = null;
  private hotBytes = 0;
  private loading = 0;
  private pool: OffscreenCanvas[] = [];
  private poolMax = 8;
  /** Frames kept as pictures on each side of the playhead in compact mode (fewer when the budget is small). */
  static HOT = 30;
  private hotN = FrameCache.HOT;
  /** Bumped when a picture was too small for the size asked (the host can say so once). */
  private missListeners = new Set<(w: number, wanted: number) => void>();
  private missed = false;
  /** The newest size a picture was asked for (device px across). */
  wantedW = 0;

  subscribe(fn: (s: CacheStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  /** Called once per prepare when the frames are too small for what is drawn (the video draws instead). */
  onSmall(fn: (have: number, wanted: number) => void): () => void {
    this.missListeners.add(fn);
    return () => this.missListeners.delete(fn);
  }
  /** Called when a frame near the playhead became a picture (draw it if it is the one on show). */
  onHot(fn: () => void): () => void {
    this.hotListeners.add(fn);
    return () => this.hotListeners.delete(fn);
  }

  private set(p: Partial<CacheStatus>) {
    this.status = { ...this.status, ...p };
    this.version++;
    this.listeners.forEach((f) => f(this.status));
  }

  /** Compact frames are lossy: the exact video frame is shown once its own seek has landed. */
  get lossy(): boolean {
    return this.compact;
  }

  private at(t: number): Held | null {
    if (!this.held.length) return null;
    const i = frameIndexAt(this.pts, t);
    if (i < 0) return null;
    // GPU frames: only inside a run of whole decoded key-frame groups (the file's own frame times say
    // exactly which frame shows at t; a frame of a group cut short is never used).
    if (this.exact) {
      const run = spanAt(this.runs, t);
      return run && this.pts[i] >= run.from - 1e-6 ? this.held[i] : null;
    }
    const r = this.status.range;
    if (!r || t < r.from - 1e-3 || t > r.to + 1e-3) return null;
    // A gap (a frame not made): never show the wrong one.
    const f = this.held[i];
    const next = this.pts[i + 1];
    const fd = 1 / Math.max(1, this.fpsNow);
    const gapAfter = next === undefined || next - f.pts > fd * 1.5;
    if (gapAfter && t - f.pts >= fd + 1e-4) return null;
    return f;
  }

  /** The prepared picture showing at `t`, when it is ready to draw and sharp enough for `minW` px across. */
  get(t: number, minW = 0): ImageBitmap | null {
    const f = this.at(t);
    if (!f) return null;
    if (!f.bmp) {
      // Kept compact: made into a picture in a few ms (onHot says when).
      this.focus(t);
      return null;
    }
    if (minW) this.wantedW = minW;
    // Within about 15 % the picture is used scaled; smaller than that the video draws (and the host is told).
    if (minW && f.bmp.width < minW * 0.85) {
      if (!this.missed) {
        this.missed = true;
        this.missListeners.forEach((fn) => fn(f.bmp!.width, minW));
      }
      return null;
    }
    return f.bmp;
  }

  /** The picture at `t` only when it is one already (never moves the frames kept around the playhead). */
  peek(t: number): ImageBitmap | null {
    return this.at(t)?.bmp ?? null;
  }

  /** Whether the frame at `t` is prepared (ready now, or in a few ms when kept compact). */
  has(t: number): boolean {
    return !!this.at(t);
  }

  /** The start time of the frame `n` frames from the one at `t` (null when that is outside the held frames). */
  neighbour(t: number, n: number): number | null {
    // The frame on show must be one held here: a playhead outside the held frames (moved by the bar, the
    // wheel, a jump) never steps from the last frame held somewhere else (2026-12-03: `,` jumped back
    // seconds into the old pre-rendered spot).
    if (!this.at(t)) return null;
    const i = frameIndexAt(this.pts, t);
    const j = i + n;
    if (j < 0 || j >= this.pts.length) return null;
    if (this.exact) {
      // Both in the same run of whole groups: every frame between them is held.
      const a = spanAt(this.runs, this.pts[i]);
      return a && this.pts[j] >= a.from - 1e-6 && this.pts[j] < a.to - 1e-6 ? this.pts[j] : null;
    }
    // Frames from the player: one step at a time, never across a frame that was not made.
    const fd = 1 / Math.max(1, this.fpsNow);
    for (let k = Math.min(i, j); k < Math.max(i, j); k++) if (this.pts[k + 1] - this.pts[k] > fd * 1.5) return null;
    return this.pts[j];
  }

  /** The held runs (seconds) for the strip under the seek bar: what steps and scrubs at once. */
  spans(): FrameRange[] {
    if (this.exact) return this.runs.map((r) => ({ ...r }));
    const out: FrameRange[] = [];
    const fd = 1 / Math.max(1, this.fpsNow);
    for (const p of this.pts) {
      const l = out[out.length - 1];
      if (l && p - l.to <= fd * 0.6) l.to = p + fd;
      else out.push({ from: p, to: p + fd });
    }
    return out;
  }

  /** Where the playhead is and which way it moves: the job decodes there first and lets the far side go. */
  aim(t: number, dir: number): void {
    this.focusAt = t;
    if (dir) this.dir = Math.sign(dir);
    if (this.compact) this.pump();
  }
  private dir = 0;
  /** Seconds from the playhead, weighted: behind the way of travel counts double (kept less, made later). */
  dist(t: number): number {
    const f = this.focusAt ?? 0;
    const d = t - f;
    return d >= 0 ? d * (this.dir < 0 ? 2 : 1) : -d * (this.dir > 0 ? 2 : 1);
  }
  /** The memory is full: the weighted distance of the farthest frame held (a group farther than that waits). */
  farthest(): number | null {
    if (!this.refused || !this.pts.length) return null;
    return Math.max(this.dist(this.pts[0]), this.dist(this.pts[this.pts.length - 1]));
  }
  /** The budget changed while it runs (the PC's free memory fell): the far side goes until it fits. */
  setBudget(b: number): void {
    if (!(b > 0) || b === this.budget) return;
    this.budget = b;
    if (this.used() > b) {
      this.evictTo(b, null);
      this.set({ bytes: this.status.bytes, done: this.held.length });
    }
  }
  /** The memory it may use now (bytes). */
  get limit(): number {
    return this.budget;
  }
  private used(): number {
    return this.status.bytes + this.hotBytes + this.poolBytes();
  }
  /** Lets the frames farthest from the playhead go until `limit` holds (with `room` more); false when the new frame at `newPts` is the farthest. */
  private evictTo(limit: number, newPts: number | null, room = 0): boolean {
    while (this.held.length && this.used() + room > limit) {
      const lo = this.dist(this.pts[0]);
      const hi = this.dist(this.pts[this.pts.length - 1]);
      const k = hi >= lo ? this.held.length - 1 : 0;
      if (newPts !== null && this.dist(newPts) >= Math.max(lo, hi)) return false;
      const f = this.held[k];
      if (f.bmp) {
        if (f.blob) this.hotBytes -= f.bmp.width * f.bmp.height * 4;
        f.bmp.close();
      }
      this.status = { ...this.status, bytes: this.status.bytes - f.bytes };
      this.held.splice(k, 1);
      const p = this.pts.splice(k, 1)[0];
      this.refused = true;
      // The run it belonged to now ends (or starts) at the next frame held.
      this.runs = cutRun(this.runs, p, k === 0 ? (this.pts[0] ?? null) : null);
    }
    return true;
  }

  covers(t: number): boolean {
    const r = this.status.range;
    return !!r && this.status.done > 0 && t >= r.from - 1e-3 && t <= r.to + 1e-3;
  }

  /** The playhead moved: keep the frames around it as pictures (compact mode), nearest first. */
  focus(t: number): void {
    this.aim(t, 0);
  }

  private pump(): void {
    const at = this.focusAt;
    if (at === null || !this.held.length) return;
    const c = frameIndexAt(this.pts, at);
    const H = this.hotN;
    // Pictures far from the playhead go back to their compact copy.
    for (let i = 0; i < this.held.length; i++) {
      const f = this.held[i];
      if (f.bmp && f.blob && Math.abs(i - c) > H + 8) {
        this.hotBytes -= f.bmp.width * f.bmp.height * 4;
        f.bmp.close();
        f.bmp = null;
      }
    }
    // The nearest ones first, the frame on show before all.
    const gen = this.gen;
    for (let d = 0; d <= H && this.loading < 4; d++) {
      for (const i of d ? [c + d, c - d] : [c]) {
        if (this.loading >= 4) break;
        const f = this.held[i];
        if (!f || f.bmp || !f.blob || f.loading) continue;
        // The budget holds for the pictures too: nothing is promoted past it.
        const rawF = (this.status.size?.w ?? 0) * (this.status.size?.h ?? 0) * 4;
        if (this.status.bytes + this.hotBytes + this.poolBytes() + rawF * (1 + this.loading) > this.budget) return;
        f.loading = true;
        this.loading++;
        createImageBitmap(f.blob)
          .then((b) => {
            if (gen !== this.gen || f.bmp) return b.close();
            f.bmp = b;
            this.hotBytes += b.width * b.height * 4;
            this.hotListeners.forEach((fn) => fn());
          })
          .catch(() => undefined)
          .finally(() => {
            f.loading = false;
            if (gen !== this.gen) return;
            this.loading--;
            this.pump();
          });
      }
    }
  }

  /** A job runs (making frames, or waiting for the playhead with the memory full). */
  get running(): boolean {
    return !!this.job;
  }

  cancel(): void {
    this.job?.abort();
    this.job = null;
  }

  /**
   * Pauses a part being made: every frame made so far stays (and works for stepping), the part asked
   * for stays the part (`range`), and `prepare({ keep: true })` carries on from where it got to.
   */
  pause(note: string | null = null): void {
    if (!this.job) return;
    const job = this.job;
    this.job = null;
    job.abort();
    // Waiting for the playhead with the memory full: what is held is the result (nothing is left to carry on).
    if (this.status.state !== "preparing") return;
    this.set({ state: "paused", note, total: this.status.total });
  }

  /** A part the user asked for while the video plays: it starts at the next pause (said on the bar). */
  waiting(range: FrameRange): void {
    this.clear();
    this.set({ state: "paused", range, explicit: true, note: "Starts when you pause (never while playing)", total: 0, done: 0 });
  }

  /** Frees every frame (and stops a job). */
  clear(): void {
    this.cancel();
    this.gen++;
    for (const h of this.held) h.bmp?.close();
    this.held = [];
    this.pts = [];
    this.runs = [];
    this.exact = false;
    this.refused = false;
    this.dir = 0;
    this.hotBytes = 0;
    this.loading = 0;
    this.compact = false;
    this.missed = false;
    for (const c of this.pool) c.width = c.height = 0;
    this.pool = [];
    this.set({ ...IDLE });
  }

  private async encode(bmp: ImageBitmap): Promise<Blob> {
    const c = this.pool.pop() ?? new OffscreenCanvas(bmp.width, bmp.height);
    if (c.width !== bmp.width || c.height !== bmp.height) {
      c.width = bmp.width;
      c.height = bmp.height;
    }
    try {
      (c.getContext("2d") as OffscreenCanvasRenderingContext2D).drawImage(bmp, 0, 0);
      return await c.convertToBlob({ type: "image/jpeg", quality: JPEG_Q });
    } finally {
      if (this.pool.length < this.poolMax) this.pool.push(c);
      else c.width = c.height = 0;
    }
  }
  private poolBytes(): number {
    return this.pool.reduce((n, c) => n + c.width * c.height * 4, 0);
  }

  private async put(pts: number, bmp: ImageBitmap): Promise<void> {
    const gen = this.gen;
    if (!this.job || this.job.signal.aborted) return bmp.close();
    let blob: Blob | null = null;
    if (this.compact) {
      try {
        blob = await this.encode(bmp);
      } catch {
        return bmp.close();
      }
      if (gen !== this.gen || !this.job || this.job.signal.aborted) return bmp.close();
    }
    const i = frameIndexAt(this.pts, pts);
    if (i >= 0 && Math.abs(this.pts[i] - pts) < 1e-4) return bmp.close();
    const near = !blob || (this.focusAt !== null && Math.abs(pts - this.focusAt) * this.fpsNow <= this.hotN);
    const raw = bmp.width * bmp.height * 4;
    const bytes = blob ? blob.size : raw;
    let at = i;
    // GPU frames: over the budget, the frames farthest from the playhead go first; the new one is let go when it is the farthest.
    if (this.exact && this.used() + bytes + (blob && near ? raw : 0) > this.budget) {
      if (!this.evictTo(this.budget, pts, bytes + (blob && near ? raw : 0))) {
        this.refused = true;
        return bmp.close();
      }
      at = frameIndexAt(this.pts, pts);
    }
    const i0 = at;
    if (blob && near) this.hotBytes += raw;
    if (!near) bmp.close();
    this.held.splice(i0 + 1, 0, { pts, bmp: near ? bmp : null, blob, bytes, loading: false });
    this.pts.splice(i0 + 1, 0, pts);
    const total = this.status.bytes + bytes;
    this.set({ done: this.held.length, bytes: total });
    // The budget holds at run time too (a clip with more frames than its header says, a variable frame rate).
    if (!this.exact && total + this.hotBytes + this.poolBytes() > this.budget && this.job) {
      this.full = true;
      this.job.abort();
    }
  }
  private full = false;
  /** GPU frames, held per whole key-frame group: `runs` are the merged spans of the groups held whole. */
  private exact = false;
  private runs: FrameRange[] = [];
  /** The memory was full once (frames were let go or refused): the job then waits for the playhead to move. */
  private refused = false;
  /** A key-frame group was decoded whole (count frames in from..to): held whole, its span joins the runs. */
  groupDone(from: number, to: number, count: number): void {
    if (count < 1 || framesIn(this.pts, from, to) !== count) return;
    this.runs = addRun(this.runs, { from, to });
    this.version++;
  }
  /** Frames from the GPU decoder (runs of whole groups) from now on. */
  beginExact(): void {
    this.exact = true;
  }

  async prepare(o: PrepareOpts): Promise<void> {
    // Carrying on keeps what is held (the same plan); anything else starts clean.
    const keep = !!o.keep && this.held.length > 0 && !!this.status.size;
    if (keep) this.cancel();
    else this.clear();
    const gen = this.gen;
    this.fpsNow = o.fps > 0 ? o.fps : 30;
    const fps = this.fpsNow;
    let range = { from: Math.max(0, o.range.from), to: Math.min(o.duration || o.range.to, o.range.to) };
    let frames = Math.max(1, Math.ceil((range.to - range.from) * fps));
    // Pictures at the size they are seen (never above the clip). They all fit as pictures: kept so
    // (exact, instant). Else every frame is kept as a JPEG of that size (about 12x smaller) and only
    // the frames around the playhead are pictures.
    const seenSize = planSize(o.natural, o.seen, 1, Infinity);
    let size = seenSize;
    let note: string | null = null;
    if (!keep) {
      this.compact = frames * seenSize.w * seenSize.h * 4 > o.budget;
      this.hotN = FrameCache.HOT;
      this.poolMax = 8;
    }
    if (keep) {
      size = { ...this.status.size!, fits: true };
      note = this.status.note;
    } else if (this.compact) {
      const raw = seenSize.w * seenSize.h * 4;
      const per = seenSize.w * seenSize.h * JPEG_BYTES_PER_PX;
      // The pictures near the playhead and the encoder's canvases come out of the budget first.
      const h = planHot(raw, o.budget, FrameCache.HOT);
      this.hotN = h.hot;
      this.poolMax = h.pool;
      const max = Math.max(1, Math.floor((o.budget * 0.9 - h.reserve) / per));
      if (frames > max) {
        // The GPU decoder keeps the frames nearest the playhead and lets the far side go as it moves (the part stays the
        // part). The slower way is shortened around the playhead.
        if (noGpu.has(o.path)) {
          range = trimAround(range, o.at, max, fps);
          frames = Math.max(1, Math.ceil((range.to - range.from) * fps));
        }
        note = `About ${fmtSec(max / fps)} around the playhead fit the pre-render memory (${fmtMB(o.budget)}${o.lowMemory ? ", limited by the PC's free memory right now" : ""})`;
      }
    } else {
      size = { ...seenSize };
    }
    this.budget = o.budget;
    this.full = false;
    this.focusAt = o.at;
    if (o.dir) this.dir = Math.sign(o.dir);
    const job = new AbortController();
    this.job = job;
    // Carrying on: decoding restarts at the last frame held (the ones it meets again are skipped).
    const todo = keep && this.pts.length ? { from: Math.max(range.from, this.pts[this.pts.length - 1]), to: range.to } : range;
    this.set({
      state: "preparing",
      range,
      done: keep ? this.held.length : 0,
      total: frames,
      bytes: keep ? this.status.bytes : 0,
      size: { w: size.w, h: size.h },
      via: keep ? this.status.via : null,
      explicit: o.explicit,
      note,
      error: null,
      compact: this.compact,
    });
    const put = (pts: number, bmp: ImageBitmap) => {
      if (job.signal.aborted || pts < (this.exact ? range.from - 0.02 : todo.from - 1 / fps) || pts > range.to + 1e-3) {
        bmp.close();
        return;
      }
      return this.put(pts, bmp);
    };
    const finish = (via: CacheStatus["via"]) => {
      if (gen !== this.gen || this.job !== job) return;
      this.job = null;
      let r = range;
      if (this.refused && this.pts.length) note = `The pre-render memory (${fmtMB(this.budget)}) holds the frames nearest the playhead; the rest are made as you move`;
      else if (this.full && this.pts.length) {
        // Stopped by the memory: the part is what was made.
        r = { from: Math.min(range.from, this.pts[0]), to: this.pts[this.pts.length - 1] + 1 / fps };
        note = `The pre-render memory (${fmtMB(this.budget)}) was full at ${clockOf(r.to)}`;
      }
      this.set({ state: "ready", via, note, range: r, total: Math.max(this.held.length, 1) });
      this.pump();
    };
    try {
      let via: CacheStatus["via"] = "gpu";
      if (!noGpu.has(o.path)) this.beginExact();
      const ctl: Steer = {
        focus: () => this.focusAt ?? o.at,
        dist: (t) => this.dist(t),
        farthest: () => this.farthest(),
        held: (g) => !!spanAt(this.runs, g.from) && spanAt(this.runs, g.from)!.to >= g.to - 1e-6,
        done: (g) => {
          if (gen === this.gen && this.job === job) this.groupDone(Math.max(g.from, range.from), g.to, g.count);
        },
        waiting: (w) => {
          if (gen !== this.gen || this.job !== job) return;
          if (w && this.status.state === "preparing") this.set({ state: "ready", note: `The pre-render memory (${fmtMB(this.budget)}) holds the frames nearest the playhead; the rest are made as you move` });
          else if (!w && this.status.state === "ready") this.set({ state: "preparing" });
        },
      };
      const gpu = noGpu.has(o.path) ? false : await decodeWithWebCodecs(o.path, range, size, put, job.signal, ctl).catch(() => false);
      if (!gpu) this.exact = false;
      if (!gpu && !job.signal.aborted && !o.explicit) {
        // By itself, only the GPU decoder (cheap, off the page's thread). The slower way (a hidden
        // player plus seeks) runs only when asked for (U, the button).
        noGpu.add(o.path);
        if (gen !== this.gen || this.job !== job) return;
        this.job = null;
        const kept = this.held.length;
        this.set(kept ? { state: "ready", via: "gpu", range: { from: range.from, to: this.pts[kept - 1] + 1 / fps }, total: kept } : { ...IDLE, note: "This file is pre-rendered only when asked (U): it needs the slower way" });
        return;
      }
      if (!gpu && !job.signal.aborted) {
        // Some frames may have come from the GPU decoder before it stopped.
        via = this.held.length ? "mixed" : "player";
        this.set({ via });
        const capped = await decodeWithPlayer(o.url, todo, size, fps, put, job.signal, () => this.pts);
        if (capped) note = "Some frames could not be made in this part; the video draws those";
      }
      if (job.signal.aborted && !this.full) return;
      finish(via);
    } catch (e) {
      if (gen !== this.gen || (job.signal.aborted && !this.full)) return;
      this.job = null;
      this.set({ state: this.held.length ? "ready" : "error", error: e instanceof Error ? e.message : String(e), total: this.held.length });
    }
  }
}

/** Files the GPU decoder could not read: pre-render by itself skips them (asked for, they take the slower way). */
const noGpu = new Set<string>();

/** JPEG quality of compact frames, and the bytes per pixel it takes on game footage (for planning; the budget is held at run time). */
const JPEG_Q = 0.9;
const JPEG_BYTES_PER_PX = 0.35;
const clockOf = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

const fmtMB = (b: number) => (b >= 1024 * 1024 * 1024 ? `${(b / 1024 / 1024 / 1024).toFixed(1)} GB` : `${Math.round(b / 1024 / 1024)} MB`);
const fmtSec = (s: number) => (s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${s.toFixed(s < 10 ? 1 : 0)} s`);
export { fmtMB };

// ------------------------------------------------------------------ decoder 1: WebCodecs

type VD = {
  configure: (c: unknown) => void;
  decode: (c: unknown) => void;
  flush: () => Promise<void>;
  close: () => void;
  decodeQueueSize: number;
  state: string;
};
type VDCtor = { new (init: { output: (f: VideoFrameLike) => void; error: (e: Error) => void }): VD; isConfigSupported: (c: unknown) => Promise<{ supported: boolean }> };
type VideoFrameLike = { timestamp: number; close: () => void };

/** What the GPU decoder asks the cache while it runs: where the playhead is, what is held, when the memory is full. */
export interface Steer {
  focus(): number;
  /** Weighted seconds from the playhead (behind the way of travel counts double). */
  dist(t: number): number;
  /** The memory is full: the weighted distance of the farthest frame held (null: not full). */
  farthest(): number | null;
  /** The group is held whole already (carrying on a part). */
  held(g: Gop): boolean;
  /** Every frame of the group came out of the decoder (the ones that fit are held). */
  done(g: Gop): void;
  /** Nothing nearer than what is held is left to make: the job waits for the playhead to move (true), or works again. */
  waiting(w: boolean): void;
}

/** How far a group is from the playhead (0: it holds the playhead). */
function gopDist(g: Gop, at: number, dist: (t: number) => number): number {
  if (at >= g.from - 1e-6 && at < g.to - 1e-6) return 0;
  return Math.min(dist(g.from), dist(g.to - 1e-4));
}

/** The next group to make: the nearest to the playhead that is not made yet (index into `gops`, -1: none left). */
export function nextGop(gops: Gop[], made: boolean[], at: number, dist: (t: number) => number): { i: number; d: number } {
  let best = -1;
  let bd = Infinity;
  for (let i = 0; i < gops.length; i++) {
    if (made[i]) continue;
    const d = gopDist(gops[i], at, dist);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return { i: best, d: bd };
}

/**
 * Decodes the part with the GPU decoder, one key-frame group at a time, the group under the playhead first, then
 * the nearest ones (ahead first in the way of travel). The playhead is read again before every group, so a jump or a
 * step re-aims the job at once: it never carries on from where it was. With the memory full, the frames farthest from
 * the playhead make room; when nothing nearer is left, it waits for the playhead to move (until it is stopped).
 * False when this clip or this machine cannot (then the player is used).
 */
async function decodeWithWebCodecs(path: string, range: FrameRange, size: { w: number; h: number }, put: (pts: number, b: ImageBitmap) => Promise<void> | void, signal: AbortSignal, ctl: Steer): Promise<boolean> {
  const W = window as unknown as { VideoDecoder?: VDCtor; EncodedVideoChunk?: new (i: unknown) => unknown };
  if (!invoke || !W.VideoDecoder || !W.EncodedVideoChunk) return false;
  const idx = await videoIndex(path, range);
  const cfg = b64(idx.config);
  const codec = codecString(idx.codec, cfg);
  if (!codec || !idx.samples.length) return false;
  const config = { codec, codedWidth: idx.width, codedHeight: idx.height, description: idx.codec === "av1" ? undefined : cfg };
  const ok = await W.VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
  if (!ok.supported || signal.aborted) return false;
  rememberPts(path, idx, range);

  const s = idx.samples;
  const fps = Math.max(1, Math.round(1 / Math.max(1e-3, medianGap(s))));
  const gops = gopsOf(s, range, fps);
  const made = gops.map((g) => ctl.held(g));

  let failed: Error | null = null;
  let pending = 0;
  const dec = new W.VideoDecoder({
    output: (f) => {
      const pts = f.timestamp / 1e6;
      if (pts < range.from - 0.02 || pts > range.to + 1e-3 || signal.aborted) {
        f.close();
        return;
      }
      pending++;
      createImageBitmap(f as unknown as ImageBitmapSource, { resizeWidth: size.w, resizeHeight: size.h, resizeQuality: "medium" })
        .then((b) => put(pts, b))
        .catch(() => undefined)
        .finally(() => {
          f.close();
          pending--;
        });
    },
    error: (e) => (failed = e),
  });
  dec.configure(config);
  const wait = (ms = 4) => new Promise((r) => setTimeout(r, ms));
  /** Every frame fed so far is out and held (or let go). */
  const drain = async () => {
    await dec.flush();
    while (pending > 0 && !signal.aborted) await wait();
  };
  try {
    let last = -1;
    /** Groups fed since the last drain: they count as made once their frames are out. */
    let open: Gop[] = [];
    let fed = 0;
    let idle = false;
    for (;;) {
      if (signal.aborted) return true;
      if (failed) throw failed;
      const at = ctl.focus();
      const { i, d } = nextGop(gops, made, at, ctl.dist);
      const far = ctl.farthest();
      // Nothing left, or the memory is full and the next group is no nearer than what is held: finish what was fed,
      // then wait for the playhead (a job with nothing left at all ends).
      if (i < 0 || (far !== null && d >= far)) {
        if (open.length) {
          await drain();
          if (signal.aborted) return true;
          open.forEach((g) => ctl.done(g));
          open = [];
          last = -1;
          continue;
        }
        if (i < 0) break;
        if (!idle) ctl.waiting((idle = true));
        await wait(120);
        continue;
      }
      if (idle) ctl.waiting((idle = false));
      // A group that does not follow the last one: the frames fed before come out first (the decoder starts clean at
      // a key frame either way).
      if (last >= 0 && i !== last + 1 && open.length) {
        await drain();
        if (signal.aborted) return true;
        open.forEach((g) => ctl.done(g));
        open = [];
      }
      const g = gops[i];
      made[i] = true;
      // One read of up to 8 MB of the group's samples at a time.
      let k = g.k0;
      while (k < g.k1) {
        let lo = s[k][3];
        let hi = s[k][3] + s[k][1];
        let j = k + 1;
        while (j < g.k1) {
          const a = Math.min(lo, s[j][3]);
          const b = Math.max(hi, s[j][3] + s[j][1]);
          if (b - a > 8 * 1024 * 1024) break;
          lo = a;
          hi = b;
          j++;
        }
        const buf = new Uint8Array(await invoke<ArrayBuffer>("viewer_read_span", { path, offset: lo, len: hi - lo }));
        for (let q = k; q < j; q++) {
          while ((dec.decodeQueueSize > 6 || pending > 6) && !signal.aborted && !failed) await wait();
          if (signal.aborted) return true;
          if (failed) throw failed;
          const [pts, sz, key, off] = s[q];
          dec.decode(new W.EncodedVideoChunk!({ type: key ? "key" : "delta", timestamp: Math.round(pts * 1e6), data: buf.subarray(off - lo, off - lo + sz) }));
        }
        k = j;
      }
      open.push(g);
      last = i;
      fed++;
      // Every few groups the frames come out, so the runs (what steps at once) grow while it works. The first group
      // (the playhead's own) comes out alone: the frames the next , or . needs are steppable as soon as they exist.
      if (open.length >= 2 || fed === 1) {
        await drain();
        if (signal.aborted) return true;
        open.forEach((x) => ctl.done(x));
        open = [];
      }
    }
    await drain();
    open.forEach((g) => ctl.done(g));
    if (failed) throw failed;
    return true;
  } finally {
    if (dec.state !== "closed") dec.close();
  }
}

/** The usual time between frames of a sample table (seconds). */
function medianGap(s: [number, number, number, number][]): number {
  const p = s.map((x) => x[0]).sort((a, b) => a - b);
  const g: number[] = [];
  for (let i = 1; i < p.length && g.length < 400; i++) if (p[i] > p[i - 1]) g.push(p[i] - p[i - 1]);
  g.sort((a, b) => a - b);
  return g.length ? g[g.length >> 1] : 1 / 30;
}

// ------------------------------------------------------------------ decoder 2: a hidden player

/** Plays the part once on a hidden, muted copy and keeps every frame it shows; then seeks for the ones it skipped. */
async function decodeWithPlayer(url: string, range: FrameRange, size: { w: number; h: number }, fps: number, put: (pts: number, b: ImageBitmap) => Promise<void> | void, signal: AbortSignal, have: () => number[]): Promise<boolean> {
  /** true: the fill pass stopped at its cap, so some frames are missing. */
  let capped = false;
  if (!url) throw new Error("Nothing to read the frames from");
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  // On the page (a video off the page reports no frames), out of sight and out of the way.
  v.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;z-index:-1";
  document.body.appendChild(v);
  type RVFC = (cb: (now: number, md: { mediaTime: number }) => void) => number;
  const rvfc = (v as unknown as { requestVideoFrameCallback?: RVFC }).requestVideoFrameCallback?.bind(v);
  const once = (ev: string, ms = 4000) =>
    new Promise<void>((res, rej) => {
      const t = window.setTimeout(() => (off(), rej(new Error("The clip did not answer"))), ms);
      const ok = () => (off(), res());
      const bad = () => (off(), rej(new Error("The clip could not be read")));
      const ab = () => (off(), res());
      function off() {
        window.clearTimeout(t);
        v.removeEventListener(ev, ok);
        v.removeEventListener("error", bad);
        signal.removeEventListener("abort", ab);
      }
      v.addEventListener(ev, ok);
      v.addEventListener("error", bad);
      signal.addEventListener("abort", ab);
    });
  const grab = async (pts: number) => {
    try {
      await put(pts, await createImageBitmap(v, { resizeWidth: size.w, resizeHeight: size.h, resizeQuality: "medium" }));
    } catch {
      /* a frame that was not ready */
    }
  };
  try {
    v.src = url;
    await once("loadeddata", 8000);
    if (signal.aborted) return false;
    if (Math.abs(v.currentTime - range.from) > 1e-4) {
      v.currentTime = range.from;
      await once("seeked");
    }
    if (rvfc && !signal.aborted) {
      // Fast enough that the screen still shows every frame (about 55 a second).
      v.playbackRate = Math.max(1, Math.min(4, 55 / Math.max(1, fps)));
      await new Promise<void>((res) => {
        let done = false;
        const end = () => {
          if (done) return;
          done = true;
          v.pause();
          res();
        };
        const tick = (_n: number, md: { mediaTime: number }) => {
          if (done) return;
          if (signal.aborted || md.mediaTime > range.to + 1e-3) return end();
          void grab(md.mediaTime);
          rvfc(tick);
        };
        rvfc(tick);
        v.addEventListener("ended", end, { once: true });
        signal.addEventListener("abort", end, { once: true });
        // A hidden page stops showing frames: never wait for ever.
        const guard = window.setInterval(() => {
          if (done) return window.clearInterval(guard);
          if (v.paused && !v.ended) end();
        }, 1000);
        void v.play().catch(end);
      });
    }
    // The frames it skipped: one seek each (at most 240, the rest stay for the next pre-render).
    const step = 1 / Math.max(1, fps);
    let fills = 0;
    for (let t = range.from + step / 2; t <= range.to; t += step) {
      if (signal.aborted) return false;
      const p = have();
      const i = frameIndexAt(p, t);
      if (i >= 0 && t - p[i] < step) continue;
      if (fills >= 240) {
        capped = true;
        break;
      }
      fills++;
      // A seek to where it already is never says "seeked": no waiting for it.
      if (Math.abs(v.currentTime - t) > 1e-4) {
        v.currentTime = t;
        await once("seeked");
      }
      if (signal.aborted) return false;
      // The frame shown starts at or just before t: keep it under the frame grid's start.
      await grab(Math.max(range.from, Math.floor(t * fps + 1e-6) / fps));
    }
    return capped;
  } finally {
    v.pause();
    v.removeAttribute("src");
    v.load();
    v.remove();
  }
}
