/**
 * Sizing, moving and turning a picture in the preview: the maths, apart from
 * the pointer code. A picture is a box (centre, width, height, free angle) on
 * the frame. Sizes are frame pixels; the handles work in the box's own
 * (turned) frame, so an edge handle always sizes along that edge.
 *
 * - Edge handle: one side moves, the opposite side stays. With the ratio lock
 *   the other axis follows about its middle.
 * - Corner handle: the opposite corner stays; with the lock the picture keeps
 *   its proportions.
 * - `fromCentre`: the centre stays instead of the opposite side.
 * - Nothing goes below `MIN` pixels, and a drag never flips the picture.
 */
import type { PicBox } from "./compose";

export type Handle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export const MIN = 8;
/** Largest a picture may be made, as a multiple of the frame's longer side. */
export const MAX_FACTOR = 20;

const rad = (d: number) => (d * Math.PI) / 180;

/** A canvas point in the box's own frame (origin at its centre, axes turned with it). */
export function toLocal(b: PicBox, x: number, y: number): [number, number] {
  const r = rad(-b.angle);
  const dx = x - b.cx;
  const dy = y - b.cy;
  return [dx * Math.cos(r) - dy * Math.sin(r), dx * Math.sin(r) + dy * Math.cos(r)];
}

/** A point of the box's own frame on the canvas. */
export function toCanvas(b: PicBox, lx: number, ly: number): [number, number] {
  const r = rad(b.angle);
  return [b.cx + lx * Math.cos(r) - ly * Math.sin(r), b.cy + lx * Math.sin(r) + ly * Math.cos(r)];
}

const sign = (h: Handle) => ({ hx: h.includes("e") ? 1 : h.includes("w") ? -1 : 0, hy: h.includes("s") ? 1 : h.includes("n") ? -1 : 0 });

export interface SizeOpts {
  /** Keep the proportions. */
  lock: boolean;
  /** The centre stays where it is. */
  fromCentre?: boolean;
  /** Largest side allowed (canvas pixels). */
  max?: number;
}

/** The box after dragging `handle` of `start` to the canvas point (x, y). */
export function dragHandle(start: PicBox, handle: Handle, x: number, y: number, o: SizeOpts): PicBox {
  const { hx, hy } = sign(handle);
  const [px, py] = toLocal(start, x, y);
  const max = o.max ?? Infinity;
  // Raw new size along each dragged axis (the anchor is the opposite side, or the centre).
  const grow = (p: number, h: number, size: number) => (o.fromCentre ? 2 * p * h : p * h + size / 2);
  let w = hx === 0 ? start.w : Math.max(MIN, grow(px, hx, start.w));
  let h = hy === 0 ? start.h : Math.max(MIN, grow(py, hy, start.h));
  if (o.lock) {
    // One factor for both axes: the one the pointer asked for the most.
    const fw = hx === 0 ? 0 : w / start.w;
    const fh = hy === 0 ? 0 : h / start.h;
    const f = Math.max(fw, fh, MIN / Math.min(start.w, start.h));
    w = start.w * f;
    h = start.h * f;
  }
  w = Math.min(w, max);
  h = Math.min(h, max);
  if (o.lock) {
    const f = Math.min(w / start.w, h / start.h);
    w = start.w * f;
    h = start.h * f;
  }
  // Where the box sits: the anchor side keeps its place (an axis not dragged keeps its middle).
  const lx = o.fromCentre || hx === 0 ? 0 : (hx * (w - start.w)) / 2;
  const ly = o.fromCentre || hy === 0 ? 0 : (hy * (h - start.h)) / 2;
  const [cx, cy] = toCanvas(start, lx, ly);
  return { ...start, cx, cy, w, h };
}

/** The anchor of a resize by typed values: which point of the picture stays put. */
export type Anchor = "tl" | "t" | "tr" | "l" | "c" | "r" | "bl" | "b" | "br";

export const ANCHORS: Anchor[] = ["tl", "t", "tr", "l", "c", "r", "bl", "b", "br"];

const anchorSign = (a: Anchor) => ({ ax: a.includes("r") ? 1 : a.includes("l") ? -1 : 0, ay: a.includes("b") ? 1 : a.includes("t") ? -1 : 0 });

/** The box resized to `w x h` with `anchor` staying where it was. */
export function resizeTo(start: PicBox, w: number, h: number, anchor: Anchor = "c", max = Infinity): PicBox {
  const nw = Math.min(max, Math.max(MIN, w));
  const nh = Math.min(max, Math.max(MIN, h));
  const { ax, ay } = anchorSign(anchor);
  const [cx, cy] = toCanvas(start, (ax * (start.w - nw)) / 2, (ay * (start.h - nh)) / 2);
  return { ...start, cx, cy, w: nw, h: nh };
}

/** The angle (degrees, -180..180) that points the box's top at the canvas point; `step` snaps it (0 = free). */
export function angleTo(b: PicBox, x: number, y: number, step = 0): number {
  let a = (Math.atan2(y - b.cy, x - b.cx) * 180) / Math.PI + 90;
  if (step > 0) a = Math.round(a / step) * step;
  a = ((((a + 180) % 360) + 360) % 360) - 180;
  return Math.round(a * 100) / 100;
}

/** The centre after snapping the box's middle and edges to the frame's middle lines and edges. */
export function snapBox(b: PicBox, W: number, H: number, limit: number): { cx: number; cy: number; guideX: number | null; guideY: number | null } {
  const r = rad(b.angle);
  const hw = (Math.abs(b.w * Math.cos(r)) + Math.abs(b.h * Math.sin(r))) / 2;
  const hh = (Math.abs(b.w * Math.sin(r)) + Math.abs(b.h * Math.cos(r))) / 2;
  const best = (pairs: [number, number][]) => {
    let d = limit;
    let out: { shift: number; guide: number } | null = null;
    for (const [v, t] of pairs) {
      if (Math.abs(v - t) < d) {
        d = Math.abs(v - t);
        out = { shift: t - v, guide: t };
      }
    }
    return out;
  };
  const sx = best([[b.cx, W / 2], [b.cx - hw, 0], [b.cx + hw, W], [b.cx - hw, W / 2], [b.cx + hw, W / 2]]);
  const sy = best([[b.cy, H / 2], [b.cy - hh, 0], [b.cy + hh, H], [b.cy - hh, H / 2], [b.cy + hh, H / 2]]);
  return { cx: b.cx + (sx?.shift ?? 0), cy: b.cy + (sy?.shift ?? 0), guideX: sx?.guide ?? null, guideY: sy?.guide ?? null };
}

/**
 * The picture fields for a box: the scale factors against the box at scale 1
 * (`base`), and the centre as fractions of the frame.
 */
export function picFromBox(b: PicBox, base: { w: number; h: number }, W: number, H: number) {
  const r = (v: number, p = 10000) => Math.round(v * p) / p;
  const sX = b.w / base.w;
  const sY = b.h / base.h;
  const same = Math.abs(sX - sY) < 1e-4;
  return {
    scale: r(sX),
    scaleY: same ? undefined : r(sY),
    angle: Math.round(b.angle * 100) / 100 || undefined,
    cx: r(b.cx / W),
    cy: r(b.cy / H),
  };
}
