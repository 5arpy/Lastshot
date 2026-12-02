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
export function framePts(path: string): number[] | null {
  if (ptsOf.has(path)) return ptsOf.get(path) ?? null;
  if (!invoke || fragmented.has(path)) return null;
  ptsOf.set(path, null);
  videoIndex(path)
    .then((ix) => {
      if (ix.partial) return;
      const a = ix.samples.map((s) => s[0]).sort((x, y) => x - y);
      ptsOf.set(path, a);
      while (ptsOf.size > 2) ptsOf.delete(ptsOf.keys().next().value!);
    })
    .catch(() => undefined);
  return null;
}
/** Forget a file's sample table (it was changed, replaced or deleted). */
export function forgetIndex(path: string): void {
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
    const r = this.status.range;
    if (!r || t < r.from - 1e-3 || t > r.to + 1e-3) return null;
    const i = frameIndexAt(this.pts, t);
    if (i < 0) return null;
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
    const i = frameIndexAt(this.pts, t);
    if (i < 0) return null;
    const j = i + n;
    if (j < 0 || j >= this.pts.length) return null;
    return this.pts[j];
  }

  covers(t: number): boolean {
    const r = this.status.range;
    return !!r && this.status.done > 0 && t >= r.from - 1e-3 && t <= r.to + 1e-3;
  }

  /** The playhead moved: keep the frames around it as pictures (compact mode), nearest first. */
  focus(t: number): void {
    this.focusAt = t;
    if (this.compact) this.pump();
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

  cancel(): void {
    this.job?.abort();
    this.job = null;
  }

  /**
   * Pauses a part being made: every frame made so far stays (and works for stepping), the part asked
   * for stays the part (`range`), and `prepare({ keep: true })` carries on from where it got to.
   */
  pause(note: string | null = null): void {
    if (!this.job || this.status.state !== "preparing") return;
    const job = this.job;
    this.job = null;
    job.abort();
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
    if (blob && near) this.hotBytes += raw;
    if (!near) bmp.close();
    this.held.splice(i + 1, 0, { pts, bmp: near ? bmp : null, blob, bytes, loading: false });
    this.pts.splice(i + 1, 0, pts);
    const total = this.status.bytes + bytes;
    this.set({ done: this.held.length, bytes: total });
    // The budget holds at run time too (a clip with more frames than its header says, a variable frame rate).
    if (total + this.hotBytes + this.poolBytes() > this.budget && this.job) {
      this.full = true;
      this.job.abort();
    }
  }
  private full = false;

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
        range = trimAround(range, o.at, max, fps);
        frames = Math.max(1, Math.ceil((range.to - range.from) * fps));
        note = `About ${fmtSec(range.to - range.from)} fit the pre-render memory (${fmtMB(o.budget)}${o.lowMemory ? ", limited by the PC's free memory right now" : ""})`;
      }
    } else {
      size = { ...seenSize };
    }
    this.budget = o.budget;
    this.full = false;
    this.focusAt = o.at;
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
      if (job.signal.aborted || pts < todo.from - 1 / fps || pts > range.to + 1e-3) {
        bmp.close();
        return;
      }
      return this.put(pts, bmp);
    };
    const finish = (via: CacheStatus["via"]) => {
      if (gen !== this.gen || this.job !== job) return;
      this.job = null;
      let r = range;
      if (this.full && this.pts.length) {
        // Stopped by the memory: the part is what was made.
        r = { from: Math.min(range.from, this.pts[0]), to: this.pts[this.pts.length - 1] + 1 / fps };
        note = `The pre-render memory (${fmtMB(this.budget)}) was full at ${clockOf(r.to)}`;
      }
      this.set({ state: "ready", via, note, range: r, total: Math.max(this.held.length, 1) });
      this.pump();
    };
    try {
      let via: CacheStatus["via"] = "gpu";
      const gpu = noGpu.has(o.path) ? false : await decodeWithWebCodecs(o.path, todo, size, put, job.signal).catch(() => false);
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

/** Decodes the part with the GPU decoder; false when this clip or this machine cannot (then the player is used). */
async function decodeWithWebCodecs(path: string, range: FrameRange, size: { w: number; h: number }, put: (pts: number, b: ImageBitmap) => Promise<void> | void, signal: AbortSignal): Promise<boolean> {
  const W = window as unknown as { VideoDecoder?: VDCtor; EncodedVideoChunk?: new (i: unknown) => unknown };
  if (!invoke || !W.VideoDecoder || !W.EncodedVideoChunk) return false;
  const idx = await videoIndex(path, range);
  const cfg = b64(idx.config);
  const codec = codecString(idx.codec, cfg);
  if (!codec || !idx.samples.length) return false;
  const config = { codec, codedWidth: idx.width, codedHeight: idx.height, description: idx.codec === "av1" ? undefined : cfg };
  const ok = await W.VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
  if (!ok.supported || signal.aborted) return false;

  const s = idx.samples;
  // Start at the last key frame (decode order) shown at or before the part's start.
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i][2] && s[i][0] <= range.from + 1e-4) start = i;
    if (s[i][0] > range.from + 1e-4 && s[i][2]) break;
  }
  // End: once a key frame after the part is reached, every frame of the part has been decoded.
  let stop = s.length;
  for (let i = start + 1; i < s.length; i++) {
    if (s[i][2] && s[i][0] > range.to + 1e-4) {
      stop = i;
      break;
    }
  }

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
  const wait = () => new Promise((r) => setTimeout(r, 4));
  try {
    let i = start;
    while (i < stop) {
      if (signal.aborted) return true;
      if (failed) throw failed;
      // One read of up to 8 MB of neighbouring samples.
      const first = i;
      let lo = s[i][3];
      let hi = s[i][3] + s[i][1];
      let j = i + 1;
      while (j < stop && j - first < 240) {
        const a = Math.min(lo, s[j][3]);
        const b = Math.max(hi, s[j][3] + s[j][1]);
        if (b - a > 8 * 1024 * 1024) break;
        lo = a;
        hi = b;
        j++;
      }
      const buf = new Uint8Array(await invoke<ArrayBuffer>("viewer_read_span", { path, offset: lo, len: hi - lo }));
      for (let k = first; k < j; k++) {
        while ((dec.decodeQueueSize > 6 || pending > 6) && !signal.aborted && !failed) await wait();
        if (signal.aborted) return true;
        const [pts, sz, key, off] = s[k];
        dec.decode(new W.EncodedVideoChunk!({ type: key ? "key" : "delta", timestamp: Math.round(pts * 1e6), data: buf.subarray(off - lo, off - lo + sz) }));
      }
      i = j;
    }
    await dec.flush();
    while (pending > 0 && !signal.aborted) await wait();
    if (failed) throw failed;
    return true;
  } finally {
    if (dec.state !== "closed") dec.close();
  }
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
