/**
 * The hand-drawn ("sketchy") look, Excalidraw-style, in a few hundred bytes:
 * every edge is drawn twice with a slight bow and jitter, ellipses are two
 * wobbly loops, and fills can be hatched. The randomness is seeded by the
 * object's id, so a shape looks the same on every redraw, in the preview and
 * in the saved picture. Our own code (ideas from rough.js, MIT); no library.
 */
import type { Pt } from "./shapes";

/** A small seeded random number generator (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A stable number from a string (the object's id). */
export function seedOf(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** How far a stroke may wander: a little more for thick pens, never more than a tenth of the edge. */
const wander = (len: number, width: number) => Math.min(1.2 + width * 0.35, len / 10);

/** One edge, twice, each with a bow (path only; the caller strokes). */
export function roughLine(g: CanvasRenderingContext2D, a: Pt, b: Pt, r: () => number, width: number, passes = 2) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < 0.5) return;
  const off = wander(len, width);
  const nx = -(b[1] - a[1]) / len;
  const ny = (b[0] - a[0]) / len;
  for (let p = 0; p < passes; p++) {
    const j = () => (r() - 0.5) * 2 * off * (p ? 1 : 0.6);
    const bow = (r() - 0.5) * Math.min(len * 0.05, 4 + width);
    const mx = (a[0] + b[0]) / 2 + nx * bow;
    const my = (a[1] + b[1]) / 2 + ny * bow;
    g.moveTo(a[0] + j(), a[1] + j());
    g.quadraticCurveTo(mx + j(), my + j(), b[0] + j(), b[1] + j());
  }
}

/** A closed polygon of rough edges. */
export function roughPoly(g: CanvasRenderingContext2D, pts: Pt[], r: () => number, width: number) {
  for (let i = 0; i < pts.length; i++) roughLine(g, pts[i], pts[(i + 1) % pts.length], r, width);
}

/** A rough open polyline (an elbow connector). */
export function roughPolyline(g: CanvasRenderingContext2D, pts: Pt[], r: () => number, width: number) {
  for (let i = 1; i < pts.length; i++) roughLine(g, pts[i - 1], pts[i], r, width);
}

/** A rough quadratic curve (a curved arrow): two passes with a jittered control point. */
export function roughCurve(g: CanvasRenderingContext2D, a: Pt, c: Pt, b: Pt, r: () => number, width: number) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const off = wander(len, width);
  for (let p = 0; p < 2; p++) {
    const j = () => (r() - 0.5) * 2 * off * (p ? 1 : 0.6);
    g.moveTo(a[0] + j(), a[1] + j());
    g.quadraticCurveTo(c[0] + j() * 2, c[1] + j() * 2, b[0] + j(), b[1] + j());
  }
}

/** Two wobbly loops round an ellipse, each starting a little past where it ends (a pen that overlaps). */
export function roughEllipse(g: CanvasRenderingContext2D, cx: number, cy: number, rx: number, ry: number, r: () => number, width: number) {
  const n = Math.max(10, Math.min(28, Math.round((rx + ry) / 10)));
  const off = Math.min(1.5 + width * 0.4, Math.min(rx, ry) / 6);
  for (let p = 0; p < 2; p++) {
    const start = r() * Math.PI * 2;
    const over = 0.25 + r() * 0.3;
    const pts: Pt[] = [];
    const steps = n + Math.ceil(n * (over / (Math.PI * 2)));
    for (let k = 0; k <= steps; k++) {
      const t = start + (k / n) * Math.PI * 2;
      const wob = 1 + (r() - 0.5) * (off / Math.max(rx, ry)) * 2;
      pts.push([cx + Math.cos(t) * rx * wob, cy + Math.sin(t) * ry * wob]);
    }
    g.moveTo(pts[0][0], pts[0][1]);
    for (let k = 1; k < pts.length - 1; k++) {
      const mx = (pts[k][0] + pts[k + 1][0]) / 2;
      const my = (pts[k][1] + pts[k + 1][1]) / 2;
      g.quadraticCurveTo(pts[k][0], pts[k][1], mx, my);
    }
  }
}

/**
 * Hatching inside the current clip (call after `clip()`): parallel strokes at
 * about -41° over the box, spaced by the stroke width.
 */
export function hatch(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: () => number, width: number) {
  const gap = Math.max(5, width * 2.2);
  const lw = Math.max(1, width / 2);
  const ang = (-41 * Math.PI) / 180;
  const dx = Math.cos(ang);
  const dy = Math.sin(ang);
  const diag = Math.hypot(w, h);
  const cx = x + w / 2;
  const cy = y + h / 2;
  g.save();
  g.lineWidth = lw;
  g.setLineDash([]);
  g.beginPath();
  for (let d = -diag / 2; d <= diag / 2; d += gap) {
    // A line through (cx, cy) + normal * d, long enough to cross the box.
    const ox = cx - dy * d;
    const oy = cy + dx * d;
    roughLine(g, [ox - dx * diag, oy - dy * diag], [ox + dx * diag, oy + dy * diag], r, lw, 1);
  }
  g.stroke();
  g.restore();
}
