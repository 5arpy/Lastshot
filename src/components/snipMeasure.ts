/**
 * The snip's pixel ruler (PowerToys Screen Ruler, ShareX's ruler): from the
 * pixel under the mouse, how far the same colour goes left, right, up and
 * down on the frozen picture. Pure: the picture is RGBA rows.
 */

export interface Spacing {
  /** The first and last pixel (inclusive) of the run through the point. */
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Colour distance that still counts as "the same" (0: exact). */
export const RULER_TOLERANCES = [0, 8, 30] as const;

function differs(d: Uint8ClampedArray, i: number, r: number, g: number, b: number, tol: number): boolean {
  return Math.abs(d[i] - r) > tol || Math.abs(d[i + 1] - g) > tol || Math.abs(d[i + 2] - b) > tol;
}

/**
 * The run of pixels like (x, y) in each direction: where an edge (a colour
 * change beyond `tol`) or the picture's border stops it.
 */
export function spacingAt(d: Uint8ClampedArray, w: number, h: number, x: number, y: number, tol: number): Spacing | null {
  x = Math.floor(x);
  y = Math.floor(y);
  if (x < 0 || y < 0 || x >= w || y >= h || d.length < w * h * 4) return null;
  const i0 = (y * w + x) * 4;
  const [r, g, b] = [d[i0], d[i0 + 1], d[i0 + 2]];
  let left = x;
  while (left > 0 && !differs(d, (y * w + left - 1) * 4, r, g, b, tol)) left--;
  let right = x;
  while (right < w - 1 && !differs(d, (y * w + right + 1) * 4, r, g, b, tol)) right++;
  let top = y;
  while (top > 0 && !differs(d, ((top - 1) * w + x) * 4, r, g, b, tol)) top--;
  let bottom = y;
  while (bottom < h - 1 && !differs(d, ((bottom + 1) * w + x) * 4, r, g, b, tol)) bottom++;
  return { left, right, top, bottom };
}

/**
 * The same run along one line of pixels (a row or a column, RGBA): the first
 * and last index like pixel `i`. The ruler reads only the row and the column
 * under the mouse, never the whole picture (three 4K screens are 100 MB).
 */
export function runIn(d: Uint8ClampedArray, n: number, i: number, tol: number): [number, number] | null {
  i = Math.floor(i);
  if (i < 0 || i >= n || d.length < n * 4) return null;
  const [r, g, b] = [d[i * 4], d[i * 4 + 1], d[i * 4 + 2]];
  let lo = i;
  while (lo > 0 && !differs(d, (lo - 1) * 4, r, g, b, tol)) lo--;
  let hi = i;
  while (hi < n - 1 && !differs(d, (hi + 1) * 4, r, g, b, tol)) hi++;
  return [lo, hi];
}

/** "320 × 48 px" for a spacing (the pixels between the edges, both ends in). */
export function spacingText(s: Spacing): string {
  return `${s.right - s.left + 1} × ${s.bottom - s.top + 1} px`;
}

/** A measured line: its length (px) and angle (degrees, 0 = right, counter-clockwise). */
export function lineText(x1: number, y1: number, x2: number, y2: number): string {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  const deg = (Math.atan2(-dy, dx) * 180) / Math.PI;
  return `${Math.round(len)} px · ${Math.abs(dx)} × ${Math.abs(dy)} · ${Math.round(deg < 0 ? deg + 360 : deg)}°`;
}

/** Shift while measuring a line: it snaps to the nearest 45 degrees (the end moves, the length stays about the same). */
export function snapLine(x1: number, y1: number, x2: number, y2: number): [number, number] {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (!len) return [x2, y2];
  const step = Math.PI / 4;
  const a = Math.round(Math.atan2(dy, dx) / step) * step;
  // Straight lines stay exact; diagonals keep equal sides.
  const ax = Math.round(Math.cos(a) * 1e6) / 1e6;
  const ay = Math.round(Math.sin(a) * 1e6) / 1e6;
  if (ax === 0 || ay === 0) return [x1 + Math.round(ax * len), y1 + Math.round(ay * len)];
  const side = Math.round(Math.max(Math.abs(dx), Math.abs(dy)));
  return [x1 + Math.sign(ax) * side, y1 + Math.sign(ay) * side];
}
