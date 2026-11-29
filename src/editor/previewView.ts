/**
 * Zoom and pan of the editor's picture. `zoom` is relative to "fit" (1 = the
 * whole picture fits), `x` / `y` move it from the centre in CSS pixels.
 * Gestures (Preview.tsx): Z+drag zooms around where it was pressed (right
 * or down = closer, like the timeline ruler's Ctrl+drag); Alt+drag, the Hand
 * tool or the middle button pans; Ctrl+wheel zooms at the pointer. Space is
 * never taken: it plays / pauses.
 */

export interface PView {
  zoom: number;
  x: number;
  y: number;
}

export const FIT: PView = { zoom: 1, x: 0, y: 0 };
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 64;
/** Space around the fitted picture. */
export const PAD = 12;

export const isFit = (v: PView) => v.zoom === 1 && v.x === 0 && v.y === 0;

/** Where the picture (W × H output pixels) sits in an `area` of CSS pixels. */
export function layout(area: { w: number; h: number }, W: number, H: number, v: PView) {
  const fit = Math.max(0.01, Math.min((area.w - PAD * 2) / W, (area.h - PAD * 2) / H));
  const scale = fit * v.zoom;
  const dw = W * scale;
  const dh = H * scale;
  return { fit, scale, dw, dh, ox: (area.w - dw) / 2 + v.x, oy: (area.h - dh) / 2 + v.y };
}

/** Zoom by `f` keeping the picture point under `at` (area CSS px) where it is. */
export function zoomAround(area: { w: number; h: number }, W: number, H: number, v: PView, at: { x: number; y: number }, f: number): PView {
  const L = layout(area, W, H, v);
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v.zoom * f));
  const s1 = L.fit * zoom;
  const cx = (at.x - L.ox) / L.scale;
  const cy = (at.y - L.oy) / L.scale;
  const v1 = { zoom, x: at.x - cx * s1 - (area.w - W * s1) / 2, y: at.y - cy * s1 - (area.h - H * s1) / 2 };
  // Back at fit size and near the middle: snap home.
  return Math.abs(zoom - 1) < 0.02 && Math.hypot(v1.x, v1.y) < 24 ? FIT : v1;
}

/** One output pixel = `pct` / 100 CSS pixels, around the middle of the area. */
export function zoomToPercent(area: { w: number; h: number }, W: number, H: number, v: PView, pct: number): PView {
  const L = layout(area, W, H, v);
  return zoomAround(area, W, H, v, { x: area.w / 2, y: area.h / 2 }, pct / 100 / L.scale);
}

/** The picture's size on screen in percent of its output pixels. */
export const percentOf = (area: { w: number; h: number }, W: number, H: number, v: PView) => Math.round(layout(area, W, H, v).scale * 100);

/** Zoom factor of a scrubby drag (right or down = closer). */
export const dragFactor = (dx: number, dy: number) => Math.exp((dx + dy) * 0.008);
