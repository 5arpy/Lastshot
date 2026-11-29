/** Freeform (lasso) snip: the outline the user draws, its box, and the cut-out. */
export type Pt = [number, number];
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Adds a point unless it is closer than `min` px to the last one (keeps the outline small). */
export function addPoint(pts: Pt[], p: Pt, min = 2): Pt[] {
  const last = pts[pts.length - 1];
  if (last && Math.hypot(last[0] - p[0], last[1] - p[1]) < min) return pts;
  return [...pts, p];
}

/** The smallest whole-pixel box around the outline. */
export function outlineBox(pts: Pt[]): Box | null {
  if (!pts.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  const x = Math.floor(x0);
  const y = Math.floor(y0);
  return { x, y, w: Math.max(1, Math.ceil(x1) - x), h: Math.max(1, Math.ceil(y1) - y) };
}

/** Twice the signed area (shoelace); 0 for a line. */
export function area2(pts: Pt[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return a;
}

/** The area the outline sweeps round the middle of its box: lobes of a figure-eight add up instead of cancelling. */
export function fanArea(pts: Pt[]): number {
  const b = outlineBox(pts);
  if (!b || pts.length < 3) return 0;
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += Math.abs((x1 - cx) * (y2 - cy) - (x2 - cx) * (y1 - cy));
  }
  return a / 2;
}

/** A real shape: 3+ points, a box of at least `min` px each way, and not just a line scribbled back and forth. */
export function usableOutline(pts: Pt[], min = 6): boolean {
  if (pts.length < 3) return false;
  const b = outlineBox(pts);
  if (!b || b.w < min || b.h < min) return false;
  return fanArea(pts) >= (min * min) / 2;
}

/** Keeps every point inside the picture. */
export function clampPts(pts: Pt[], w: number, h: number): Pt[] {
  return pts.map(([x, y]) => [Math.max(0, Math.min(w, x)), Math.max(0, Math.min(h, y))] as Pt);
}

/** Is the point inside the (implicitly closed) outline? Even-odd rule. */
export function inside(pts: Pt[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Is `sel` still the box the outline was drawn for? (Moving or sizing the area drops the cut-out.) */
export function sameBox(a: Box, b: Box): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** Cuts the canvas (the area's picture) to the outline: everything outside turns see-through. */
export function cutOut(g: CanvasRenderingContext2D, pts: Pt[], box: Box): void {
  g.save();
  g.globalCompositeOperation = "destination-in";
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x - box.x, y - box.y) : g.moveTo(x - box.x, y - box.y)));
  g.closePath();
  g.fillStyle = "#000";
  g.fill("evenodd"); // the same rule as the on-screen dim, so what you see cut is what is cut
  g.restore();
}
