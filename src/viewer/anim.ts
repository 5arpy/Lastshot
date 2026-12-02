/**
 * Animated pictures (GIF, WebP, APNG) played like a video.
 *
 * `AnimVideo` is a small stand-in for the parts of a <video> element the viewer's playback code
 * reads (paused, currentTime, duration, playbackRate, play(), pause(), the events, requestVideoFrameCallback),
 * drawing the frames of a WebCodecs ImageDecoder onto one canvas. The viewer's own keys then work on it
 * with no second code path: Space / K play and pause, `,` `.` step frames, J L speed, A B loops, the wheel.
 *
 * Memory: every frame is kept as a bitmap while the whole animation fits the budget; a bigger one keeps a
 * window around the playhead and decodes the rest when needed (the decoder keeps its own key-frame state).
 */
import { averageFps, frameAt, frameSeconds, mayAnimate, startsOf, stepFrame } from "./animTimeline";

/** Frame memory (bytes) one animation may hold. */
export const ANIM_BUDGET = 256 * 1024 * 1024;
/** Above this a file is not opened as an animation (its first frame still shows). */
export const ANIM_MAX_FILE = 192 * 1024 * 1024;

const MIME: Record<string, string> = { gif: "image/gif", webp: "image/webp", png: "image/png", avif: "image/avif" };

export class AnimVideo extends EventTarget {
  readonly canvas: HTMLCanvasElement;
  /** Always false: lets the viewer's code tell a stand-in from a real element if it ever needs to. */
  readonly isElement = false;
  /** An image has no sound; kept so code reading it does not trip. */
  muted = true;
  seeking = false;
  readonly currentSrc = "";
  readonly src = "";
  readonly readyState = 4;
  readonly videoWidth: number;
  readonly videoHeight: number;
  /** Play again from the first frame at the end (what a GIF does). */
  loop = true;

  private dec: ImageDecoder | null;
  private ctx: CanvasRenderingContext2D;
  private readonly count: number;
  private durs: number[] = [];
  private starts: number[] = [];
  private totalS = 0;
  private scanned = false;
  private bitmaps = new Map<number, ImageBitmap>();
  private pending = new Map<number, Promise<ImageBitmap | null>>();
  private keep: number;
  private idx = 0;
  private pos = 0;
  private isPaused = true;
  private rate = 1;
  private raf = 0;
  private last = 0;
  private isEnded = false;
  private dead = false;
  private frameCbs: (() => void)[] = [];
  private shown = -1;
  private firstOk: () => void = () => undefined;
  /** Resolves once the first frame is on the canvas (the viewer swaps the still picture for the canvas then, with no flash). */
  readonly first: Promise<void> = new Promise<void>((r) => (this.firstOk = r));

  constructor(dec: ImageDecoder, count: number, w: number, h: number) {
    super();
    this.dec = dec;
    this.count = count;
    this.videoWidth = w;
    this.videoHeight = h;
    this.canvas = document.createElement("canvas");
    this.canvas.width = w;
    this.canvas.height = h;
    const g = this.canvas.getContext("2d");
    if (!g) throw new Error("no canvas");
    this.ctx = g;
    this.keep = Math.max(12, Math.min(count, Math.floor(ANIM_BUDGET / Math.max(1, w * h * 4))));
  }

  // ------------------------------------------------------------ what the viewer reads
  get paused(): boolean {
    return this.isPaused;
  }
  get ended(): boolean {
    return this.isEnded;
  }
  /** Seconds in the animation; grows while the first read through the file is still going. */
  get duration(): number {
    return this.totalS;
  }
  get frames(): number {
    return this.count;
  }
  get frame(): number {
    return this.idx;
  }
  get fps(): number {
    return averageFps(this.count, this.scanned ? this.totalS : this.totalS * (this.count / Math.max(1, this.durs.length)));
  }
  /** Every frame's time is known (the duration is final). */
  get complete(): boolean {
    return this.scanned;
  }
  get currentTime(): number {
    return this.pos;
  }
  set currentTime(t: number) {
    this.goTo(t);
  }
  get playbackRate(): number {
    return this.rate;
  }
  set playbackRate(r: number) {
    const v = Number.isFinite(r) && r > 0 ? Math.min(16, Math.max(0.05, r)) : 1;
    if (v === this.rate) return;
    this.rate = v;
    this.emit("ratechange");
  }
  requestVideoFrameCallback(cb: () => void): number {
    this.frameCbs.push(cb);
    return this.frameCbs.length;
  }

  // ------------------------------------------------------------ controls
  play(): Promise<void> {
    if (this.dead) return Promise.resolve();
    if (this.isEnded || (this.scanned && this.pos >= this.totalS)) this.goTo(0);
    if (!this.isPaused) return Promise.resolve();
    this.isPaused = false;
    this.isEnded = false;
    this.last = 0;
    this.emit("play");
    this.loopStart();
    return Promise.resolve();
  }
  pause(): void {
    if (this.isPaused) return;
    this.isPaused = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.emit("pause");
  }
  /** A step of `n` frames: pauses, then shows that frame. */
  step(n: number): void {
    this.pause();
    this.showFrame(stepFrame(this.idx, n, this.count), true);
  }
  /** To a frame by number (0-based). */
  toFrame(i: number): void {
    this.showFrame(stepFrame(0, i, this.count), true);
  }
  /** Frees the decoder and every bitmap. The object plays nothing after this. */
  dispose(): void {
    this.dead = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.frameCbs = [];
    for (const b of this.bitmaps.values()) b.close();
    this.bitmaps.clear();
    try {
      this.dec?.close();
    } catch {
      /* already closed */
    }
    this.dec = null;
  }

  // ------------------------------------------------------------ the first read: every frame's time
  /** Reads the frames in order once, learning their times (and keeping what fits the budget). Resolves when done. */
  async scan(): Promise<void> {
    for (let i = 0; i < this.count && !this.dead; i++) {
      const b = await this.decode(i, true);
      if (!b) break;
      if (i === 0) this.showFrame(0, false);
      // Let the page breathe: a long GIF decodes in the background, a frame at a time.
      if (i % 4 === 3) await new Promise<void>((r) => setTimeout(r, 0));
    }
    this.scanned = this.durs.length === this.count;
    if (this.scanned) this.emit("durationchange");
  }

  private learn(i: number, seconds: number): void {
    if (this.durs[i] !== undefined) return;
    this.durs[i] = seconds;
    // Only a contiguous known stretch counts (scan goes in order; a jump ahead learns its own frame too).
    let n = 0;
    while (this.durs[n] !== undefined) n++;
    const known = this.durs.slice(0, n) as number[];
    const s = startsOf(known);
    this.starts = s.starts;
    this.totalS = s.total;
  }

  private decode(i: number, keepIt: boolean): Promise<ImageBitmap | null> {
    const have = this.bitmaps.get(i);
    if (have) return Promise.resolve(have);
    const going = this.pending.get(i);
    if (going) return going;
    const dec = this.dec;
    if (!dec || this.dead) return Promise.resolve(null);
    const p = (async () => {
      try {
        const { image } = await dec.decode({ frameIndex: i });
        this.learn(i, frameSeconds(image.duration));
        const bm = await createImageBitmap(image);
        image.close();
        if (this.dead) {
          bm.close();
          return null;
        }
        if (keepIt || this.inWindow(i)) this.store(i, bm);
        else {
          // Not kept: draw it once, now, then let it go.
          if (i === this.idx) this.drawBitmap(bm);
          setTimeout(() => bm.close(), 50);
        }
        return bm;
      } catch {
        return null;
      } finally {
        this.pending.delete(i);
      }
    })();
    this.pending.set(i, p);
    return p;
  }

  private inWindow(i: number): boolean {
    return i === 0 || (i >= this.idx - 2 && i <= this.idx + 12);
  }

  private store(i: number, bm: ImageBitmap): void {
    this.bitmaps.set(i, bm);
    if (this.bitmaps.size <= this.keep) return;
    // Over budget: let go of the frames farthest from the playhead (never the first).
    const order = [...this.bitmaps.keys()].filter((k) => k !== 0 && k !== i).sort((a, b) => Math.abs(b - this.idx) - Math.abs(a - this.idx));
    while (this.bitmaps.size > this.keep && order.length) {
      const k = order.shift() as number;
      this.bitmaps.get(k)?.close();
      this.bitmaps.delete(k);
    }
  }

  // ------------------------------------------------------------ drawing and the clock
  private drawBitmap(bm: ImageBitmap): void {
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(bm, 0, 0);
  }

  /** Shows frame `i` (decoding it first when it is not at hand). `settle`: this is a jump, so tell the viewer when it lands. */
  private showFrame(i: number, settle: boolean): boolean {
    const bm = this.bitmaps.get(i);
    this.idx = i;
    if (this.starts[i] !== undefined) this.pos = this.starts[i];
    if (bm) {
      this.drawBitmap(bm);
      this.shown = i;
      this.afterDraw(settle);
      return true;
    }
    if (settle) this.seeking = true;
    void this.decode(i, false).then((b) => {
      if (this.dead || !b) return;
      this.seeking = false;
      if (this.idx === i) {
        this.drawBitmap(b);
        this.shown = i;
        this.afterDraw(settle);
      }
    });
    return false;
  }

  private afterDraw(settle: boolean): void {
    this.firstOk();
    if (settle) this.emit("seeked");
    this.emit("timeupdate");
    const cbs = this.frameCbs;
    this.frameCbs = [];
    for (const cb of cbs) cb();
    // Decode a little ahead while playing.
    if (!this.dead) for (let k = 1; k <= 4; k++) if (this.idx + k < this.count && !this.bitmaps.has(this.idx + k)) void this.decode(this.idx + k, false);
  }

  private goTo(t: number): void {
    if (!Number.isFinite(t)) return;
    const total = this.totalS;
    const to = Math.max(0, Math.min(total || t, t));
    this.isEnded = false;
    const i = frameAt(this.starts, total, to);
    this.pos = to;
    this.last = 0;
    this.showFrame(i, true);
    this.pos = to;
  }

  private loopStart(): void {
    cancelAnimationFrame(this.raf);
    const tick = (now: number) => {
      if (this.isPaused || this.dead) return;
      this.raf = requestAnimationFrame(tick);
      const dt = this.last ? Math.min(0.25, (now - this.last) / 1000) : 0;
      this.last = now;
      this.advance(dt * this.rate);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Moves the clock on by `dt` seconds and draws the frame that is due. */
  private advance(dt: number): void {
    let pos = this.pos + dt;
    const total = this.totalS;
    if (pos >= total) {
      if (!this.scanned) {
        // The times of the later frames are still being read: wait on the last known frame.
        this.pos = Math.min(this.pos, Math.max(0, total - 0.001));
        return;
      }
      if (this.loop) pos = total > 0 ? pos % total : 0;
      else {
        this.pos = total;
        this.isPaused = true;
        this.isEnded = true;
        this.showFrame(this.count - 1, false);
        this.pos = total;
        this.emit("pause");
        this.emit("ended");
        return;
      }
    }
    const i = frameAt(this.starts, total, pos);
    if (i !== this.shown && !this.bitmaps.has(i)) {
      // The frame due is not decoded yet: hold the clock (never skip ahead of the pictures).
      void this.decode(i, false);
      return;
    }
    this.pos = pos;
    if (i !== this.shown) this.showFrame(i, false);
    else this.emit("timeupdate");
    this.pos = pos;
  }

  private emit(type: string): void {
    this.dispatchEvent(new Event(type));
  }
}

/** The file's first bytes (up to `n`), read without loading the whole file. */
async function head(url: string, n: number): Promise<Uint8Array> {
  const r = await fetch(url);
  const rd = r.body?.getReader();
  if (!rd) return new Uint8Array(await r.arrayBuffer()).subarray(0, n);
  const parts: Uint8Array[] = [];
  let got = 0;
  while (got < n) {
    const { value, done } = await rd.read();
    if (done || !value) break;
    parts.push(value);
    got += value.length;
  }
  void rd.cancel().catch(() => undefined);
  const out = new Uint8Array(Math.min(n, got));
  let at = 0;
  for (const p of parts) {
    const take = Math.min(p.length, out.length - at);
    out.set(p.subarray(0, take), at);
    at += take;
    if (at >= out.length) break;
  }
  return out;
}

/**
 * Opens an animated picture, or says null when the file is a still (the viewer then shows it as it always did),
 * is too big, or the browser cannot decode animations. `alive` lets the caller drop a result nobody waits for.
 */
export async function openAnimated(url: string, path: string, sizeBytes?: number): Promise<AnimVideo | null> {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
  const type = MIME[ext];
  if (!type || typeof ImageDecoder === "undefined") return null;
  if (sizeBytes !== undefined && sizeBytes > ANIM_MAX_FILE) return null;
  try {
    if (!mayAnimate(await head(url, 64 * 1024), ext)) return null;
    if (!(await ImageDecoder.isTypeSupported(type))) return null;
    const res = await fetch(url);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > ANIM_MAX_FILE) return null;
    const dec = new ImageDecoder({ data: bytes, type });
    await dec.tracks.ready;
    try {
      await dec.completed;
    } catch {
      /* the count so far is what there is */
    }
    const track = dec.tracks.selectedTrack;
    const count = track?.frameCount ?? 0;
    if (!track || count < 2) {
      dec.close();
      return null;
    }
    // The first frame gives the picture's size.
    const first = await dec.decode({ frameIndex: 0 });
    const w = first.image.displayWidth;
    const h = first.image.displayHeight;
    first.image.close();
    return new AnimVideo(dec, count, w, h);
  } catch {
    return null;
  }
}
