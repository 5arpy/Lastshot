/**
 * The picture gestures, the same in the editor, the viewer and the snip.
 *
 *   Alt+drag      pan (the left hand's thumb, like Space was; Space stays play / pause)
 *   Z+drag        zoom around the press (right or down = closer; Z+click closer, Z+Alt+click farther)
 *   Middle-drag   pan (extra)
 *   Wheel         never needed; where it does something it says so
 *
 * Alt is read from the pointer event itself (`altKey`), so there is no
 * "key held" state that can get stuck when a key-up is lost.
 */
import { useEffect, useState } from "react";

export const PAN_HINT = "Alt+drag";

/** Does this press start a pan? (middle button, or Alt+left, or the Hand tool on.) */
export function isPanPress(e: { button: number; altKey: boolean }, hand = false): boolean {
  return e.button === 1 || (e.button === 0 && (e.altKey || hand));
}

let altUsed = false;
let guardOn = false;

/**
 * A pan with Alt held: the Alt key-up must not move focus to the window's
 * menu (it would eat the next key). Call when a pan starts.
 */
export function noteAltUsed(): void {
  altUsed = true;
  if (guardOn || typeof window === "undefined") return;
  guardOn = true;
  window.addEventListener(
    "keyup",
    (e) => {
      if (e.key === "Alt" && altUsed) e.preventDefault();
      if (e.key === "Alt") altUsed = false;
    },
    true,
  );
}

/** Whether Alt is down right now (for the grab cursor); follows the pointer too, so it cannot stick. */
export function useAltHeld(active = true): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => e.key === "Alt" && setHeld(e.type === "keydown");
    const sync = (e: PointerEvent) => setHeld((h) => (h === e.altKey ? h : e.altKey));
    const off = () => setHeld(false);
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    window.addEventListener("pointermove", sync, true);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", key, true);
      window.removeEventListener("pointermove", sync, true);
      window.removeEventListener("blur", off);
      setHeld(false);
    };
  }, [active]);
  return held;
}

/** Seconds one wheel notch moves the playhead: about `px` pixels of the timeline, never under one frame. */
export function wheelScrubStep(pxPerSec: number, fps: number, px = 40): number {
  const frame = 1 / Math.max(1, fps);
  if (!(pxPerSec > 0)) return 1;
  return Math.max(frame, px / pxPerSec);
}

/** The playhead move for one wheel event: proportional (touchpads send small deltas), Shift = one frame per notch. */
export function wheelScrubDelta(deltaY: number, deltaMode: number, shift: boolean, step: number, fps: number): number {
  const notches = deltaMode === 1 ? deltaY / 3 : deltaMode === 2 ? deltaY : deltaY / 100;
  const per = shift ? 1 / Math.max(1, fps) : step;
  return notches * per;
}
