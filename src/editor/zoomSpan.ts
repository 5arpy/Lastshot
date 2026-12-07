/**
 * The timeline zoom slider runs 0-1000 inside; people think in "how much time
 * fits across the view". These turn one into the other so the slider can show
 * and take "12 s" or "2 min" (A39).
 */
import { parseValue } from "../lib/valueControl";

export const ZOOM_MIN = 0.02;
export const ZOOM_MAX = 2400;
/** Pixels per second for a slider position. */
export const pxPerSecAt = (v: number): number => ZOOM_MIN * Math.pow(ZOOM_MAX / ZOOM_MIN, v / 1000);
/** The slider position for pixels per second. */
export const sliderAt = (pxPerSec: number): number => Math.round((Math.log(pxPerSec / ZOOM_MIN) / Math.log(ZOOM_MAX / ZOOM_MIN)) * 1000);
/** Seconds that fit across a lane `width` px wide at slider position `v`. */
export const secondsAcross = (v: number, width: number): number => width / pxPerSecAt(v);

/** "0.5 s", "12 s", "2.5 min", "1.5 h". */
export function acrossText(sec: number): string {
  if (sec < 10) return `${+sec.toFixed(sec < 1 ? 2 : 1)} s`;
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 5400) return `${+(sec / 60).toFixed(1)} min`;
  return `${+(sec / 3600).toFixed(1)} h`;
}
/** Typed "12", "12 s", "2 min", "1:30" (seconds across the view) to a slider position; null when it is not a time. */
export function parseAcross(text: string, width: number): number | null {
  const sec = parseValue(text, " s");
  if (sec === null || !(sec > 0)) return null;
  return Math.min(1000, Math.max(0, sliderAt(width / sec)));
}
