/**
 * One frame-step mechanism for the viewer (keys, buttons, wheel, Shift+drag, menu rows).
 *
 * The picture on show is always one of two things: a pre-rendered frame (held) or the video's own frame once its seek has
 * landed. The video's seek lags behind (Chromium seeks one at a time), so three rules keep a held `.` or `,` honest:
 *  1. The step is worked out from `at`, the frame this stepper last put on show, never from the video's lagging clock.
 *  2. Handing over from a pre-rendered frame to the video (the edge of the pre-render window, a cold start) keeps that
 *     frame as a bridge on screen until the video has landed on the new one, so the video's older frame never flashes.
 *  3. While the video is still seeking, a held key's repeats are dropped (the rate falls, no frame is skipped or mixed);
 *     a tap is always queued.
 */
export interface StepDeps {
  fps(): number;
  duration(): number;
  /** The video's own clock (lags while a seek runs). */
  videoTime(): number;
  /** The pre-render's frame time `n` away from `t`, or null when it has none there. */
  neighbour(t: number, n: number): number | null;
  /** The pre-render has a picture for `t`. */
  has(t: number): boolean;
  /** Seek the video (one at a time; the newest wanted wins). */
  seek(t: number): void;
  /** No seek is running or waiting. */
  idle(): boolean;
  /** Show `t` from the pre-render (null: let go). */
  hold(t: number | null): void;
  /** The held time now (null: none). */
  held(): number | null;
  /** Time of the frame the video would land on for a step `n` from `t` (no pre-render there). */
  fallback(t: number, n: number): number;
}

export class FrameStepper {
  /** The frame this stepper put on show last (null: unknown, read the video). */
  at: number | null = null;
  /** A pre-rendered frame kept on screen until the video has landed on `landing`. */
  bridge: number | null = null;
  landing: number | null = null;
  /** Landings still to come of seeks that were running when the bridge began (they are older than the bridge). */
  private skip = 0;
  constructor(private d: StepDeps) {}

  /** The frame on show now, for the clock and for the next step. */
  shown(): number {
    const h = this.d.held();
    if (h !== null) return h;
    if (this.bridge !== null) return this.bridge;
    return this.valid() ? (this.at as number) : this.d.videoTime();
  }

  private valid(): boolean {
    if (this.at === null) return false;
    if (!this.d.idle()) return true;
    // The video landed: still ours if it is on that frame; anywhere else somebody else moved it.
    return Math.abs(this.d.videoTime() - this.at) < 1 / Math.max(1, this.d.fps());
  }

  /** The picture the canvas must draw instead of the video's lagging frame (a pre-rendered time), or null. */
  picture(): number | null {
    return this.d.held() ?? this.bridge;
  }

  /** Another host moved the video (seek bar, A-B jump, play): forget the stepping state. */
  reset(keepBridge = false): void {
    this.at = null;
    if (keepBridge) return;
    this.bridge = null;
    this.landing = null;
    this.skip = 0;
  }

  /** A seek from elsewhere (the seek bar) hands over from a held picture to the video: that picture stays until the video lands. */
  handover(held: number, busy: boolean): void {
    this.bridge = held;
    this.landing = null;
    this.skip = busy ? 1 : 0;
  }

  /** The video landed on a frame and presented it. The bridge is let go once a seek issued after it has landed. Returns true when it was. */
  landed(): boolean {
    if (this.bridge === null) return false;
    if (this.skip > 0) {
      this.skip--;
      return false;
    }
    this.bridge = null;
    this.landing = null;
    return true;
  }

  /**
   * Steps `n` frames. `repeat`: the key is auto-repeating. Returns where the picture is going
   * ({ to, held }) or null when nothing moved (a dropped repeat, or an end of the clip).
   */
  step(n: number, repeat: boolean): { to: number; held: boolean } | null {
    const f = Math.max(1, this.d.fps());
    const cur = this.shown();
    const near = this.d.neighbour(cur, n);
    if (near !== null) {
      const to = near + 0.3 / f;
      if (this.d.has(to)) {
        this.bridge = null;
        this.landing = null;
        this.at = to;
        this.d.hold(to);
        this.d.seek(to);
        return { to, held: true };
      }
    }
    // The video's own seek decides this frame. A repeat waits for the one before it to land.
    const busy = !this.d.idle();
    if (repeat && busy) return null;
    const to = this.d.fallback(cur, n);
    if (Math.abs(to - cur) < 1e-6) return null; // an end of the clip
    const h = this.d.held();
    if (h !== null) {
      this.bridge = h;
      this.skip = busy ? 1 : 0;
    } else if (this.bridge !== null && !busy) this.skip = 0;
    this.d.hold(null);
    this.at = to;
    this.landing = to;
    this.d.seek(to);
    return { to, held: false };
  }
}

let keySeen = { repeat: false, at: 0 };
let keyHooked = false;
/** True while the key being handled right now is an auto-repeat (a held `.`): every host asks the same way. */
export function keyIsRepeating(): boolean {
  if (typeof window === "undefined") return false;
  if (!keyHooked) {
    keyHooked = true;
    window.addEventListener("keydown", (e) => (keySeen = { repeat: e.repeat, at: performance.now() }), true);
  }
  return forced || (keySeen.repeat && performance.now() - keySeen.at < 40);
}
let forced = false;
/** Runs `fn` as an auto-repeat of the same step (a held button behaves like a held key). */
export function asRepeat(fn: () => void): void {
  forced = true;
  try {
    fn();
  } finally {
    forced = false;
  }
}

/**
 * Pointer handlers for a step button: press steps once, holding it repeats (after 350 ms, about 30 a second) under the
 * same wait-for-the-seek rule as a held key. A keyboard activation (Enter, Space) is a plain click.
 */
export function holdStep(run: () => void) {
  let timer = 0;
  let iv = 0;
  // A lost pointerup (the window loses focus, the tab hides, the button goes away mid-hold) must never leave the repeat running.
  const stop = () => {
    window.clearTimeout(timer);
    window.clearInterval(iv);
    timer = iv = 0;
    window.removeEventListener("blur", stop);
    window.removeEventListener("pointerup", stop);
    document.removeEventListener("visibilitychange", stop);
  };
  return {
    onPointerDown: (e: { button: number; stopPropagation: () => void }) => {
      e.stopPropagation();
      if (e.button !== 0) return;
      stop();
      window.addEventListener("blur", stop);
      window.addEventListener("pointerup", stop);
      document.addEventListener("visibilitychange", stop);
      run();
      timer = window.setTimeout(() => {
        iv = window.setInterval(() => asRepeat(run), 33);
      }, 350);
    },
    onPointerUp: stop,
    onPointerLeave: stop,
    onPointerCancel: stop,
    onClick: (e: { detail: number }) => {
      if (e.detail === 0) run();
    },
  };
}
