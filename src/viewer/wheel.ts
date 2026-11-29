/**
 * Wheel rules for the viewer (one place, tested).
 *
 * `wheelAction`: what a wheel event on the picture does. A paused clip with
 * "the wheel steps frames" on: the plain wheel steps frames while the picture
 * is not zoomed, and zooms once it is (so you can zoom back out); Ctrl+wheel
 * (and a touchpad pinch, which arrives as Ctrl+wheel) always zooms, notch after
 * notch. Otherwise the picture's usual rules: the wheel zooms, Ctrl+wheel steps
 * frames, Alt+wheel turns.
 *
 * `wheelNotches`: one mouse notch is one step; a touchpad's many small deltas
 * add up, so a light swipe is a few steps, not dozens.
 */

export type WheelAction = "zoom" | "frames" | "turn";

export function wheelAction(o: { video: boolean; framesMode: boolean; fitted: boolean; ctrl: boolean; alt: boolean }): WheelAction {
  if (o.alt && !o.ctrl) return "turn";
  if (!o.video) return "zoom";
  if (o.framesMode) return o.ctrl ? "zoom" : o.fitted ? "frames" : "zoom";
  return o.ctrl ? "frames" : "zoom";
}

/** Pixels of touchpad travel that make one step (a mouse notch is about 100). */
export const NOTCH_PX = 40;

/** A notch counter: feed it each event's delta; it returns the whole steps to take now (signed). */
export function wheelNotches(px = NOTCH_PX, idleMs = 300) {
  let acc = 0;
  let last = 0;
  return (delta: number, deltaMode = 0, now = Date.now()): number => {
    if (now - last > idleMs) acc = 0;
    last = now;
    if (!delta) return 0;
    // Lines or pages (deltaMode 1, 2) and a full mouse notch: one step each.
    if (deltaMode !== 0 || Math.abs(delta) >= px) {
      acc = 0;
      return Math.sign(delta);
    }
    acc += delta;
    const n = Math.trunc(acc / px);
    acc -= n * px;
    return n;
  };
}
