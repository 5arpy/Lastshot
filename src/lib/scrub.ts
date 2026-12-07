/**
 * Scrubbing a video: one seek at a time.
 *
 * Setting `currentTime` on every pointer move makes Chromium abort the
 * seek still in flight, so a fast drag only ever paints the frame where it
 * stops. This keeps one seek pending, remembers the newest wanted time and,
 * when the frame is on screen (`seeked`, then `requestVideoFrameCallback`),
 * jumps to it. Frames therefore keep appearing while the pointer moves, at
 * whatever pace the decoder manages, forwards or backwards.
 */
type State = { want: number | null; busy: boolean; idle?: Set<() => void>; landed?: Set<() => void> };
const states = new WeakMap<HTMLMediaElement, State>();

/** True when no scrub seek is running or waiting for `v`. */
export function scrubIdle(v: HTMLMediaElement): boolean {
  const s = states.get(v);
  return !s || (!s.busy && s.want === null);
}

/** Calls `fn` each time the last scrub seek of `v` has landed and its frame is on screen. Returns the unsubscribe. */
export function onScrubIdle(v: HTMLMediaElement, fn: () => void): () => void {
  let s = states.get(v);
  if (!s) states.set(v, (s = { want: null, busy: false }));
  const set = (s.idle ??= new Set());
  set.add(fn);
  return () => set.delete(fn);
}

/** Calls `fn` at every landing of a scrub seek (its frame is on screen), before the next waiting seek starts. */
export function onScrubLanded(v: HTMLMediaElement, fn: () => void): () => void {
  let s = states.get(v);
  if (!s) states.set(v, (s = { want: null, busy: false }));
  const set = (s.landed ??= new Set());
  set.add(fn);
  return () => set.delete(fn);
}

/** Seeks `v` to `t`, never while another scrub seek is still pending. */
export function scrubSeek(v: HTMLMediaElement, t: number): void {
  let s = states.get(v);
  if (!s) states.set(v, (s = { want: null, busy: false }));
  s.want = t;
  if (!s.busy) go(v, s);
}

function go(v: HTMLMediaElement, s: State): void {
  const t = s.want;
  s.want = null;
  if (t === null) return;
  if (Math.abs(v.currentTime - t) < 1e-3) {
    s.idle?.forEach((f) => f());
    return;
  }
  s.busy = true;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    window.clearTimeout(guard);
    v.removeEventListener("seeked", onSeeked);
    s.busy = false;
    s.landed?.forEach((f) => f());
    if (s.want !== null) go(v, s);
    else s.idle?.forEach((f) => f());
  };
  const onSeeked = () => {
    const rvfc = (v as HTMLMediaElement & { requestVideoFrameCallback?: (cb: () => void) => number }).requestVideoFrameCallback;
    if (rvfc) {
      rvfc.call(v, finish);
      window.setTimeout(finish, 80); // a paused, hidden or tiny video may not report a frame
    } else finish();
  };
  // Never stuck: a seek that is dropped or never answered lets the next one through. A seek still running (the first
  // seek into a cold 700 MB file can take seconds) is waited for, up to 10 s: letting go early made its late frame
  // land after the next step had been counted from it, which looked like a jump.
  const t0 = Date.now();
  let guard = 0;
  const check = () => {
    if (v.seeking && v.isConnected && Date.now() - t0 < 10000) guard = window.setTimeout(check, 500);
    else finish();
  };
  guard = window.setTimeout(check, 1500);
  v.addEventListener("seeked", onSeeked);
  v.currentTime = t;
}

/** Pixels of mouse travel per frame while dragging over the picture (Shift+drag). */
export const PX_PER_FRAME = 6;

/** The time a frame-drag lands on: `dx` px from where it began, stepping whole frames, kept inside the clip. */
export function frameDragTime(t0: number, dx: number, fps: number, dur: number, pxPerFrame = PX_PER_FRAME): number {
  const f = fps > 0 ? fps : 30;
  const frames = Math.trunc(dx / pxPerFrame);
  const t = Math.round(t0 * f) / f + frames / f;
  return Math.max(0, Math.min(dur > 0 ? dur : t, t));
}

/**
 * Fine scrubbing on the progress bar (QuickTime / YouTube style): the further
 * the pointer is from the bar (`dy` px up or down), the slower the picture
 * follows sideways movement. 1 = normal.
 */
export function scrubFactor(dy: number): number {
  const d = Math.abs(dy);
  if (d < 48) return 1;
  if (d < 120) return 0.25;
  if (d < 220) return 0.08;
  return 0.02;
}

/**
 * Scrub mode: dragging across the picture sweeps the clip like a jog wheel.
 * The picture's full width is `span` seconds (the whole clip, at most 60 s, so
 * a long recording is still steerable); `dx` px right of where the drag began.
 * Lands on a whole frame, inside the clip.
 */
export function sweepTime(t0: number, dx: number, width: number, fps: number, dur: number): number {
  const span = Math.min(dur > 0 ? dur : 60, 60);
  const f = fps > 0 ? fps : 30;
  const t = t0 + (dx / Math.max(1, width)) * span;
  return Math.max(0, Math.min(dur > 0 ? dur : t, Math.round(t * f) / f));
}
