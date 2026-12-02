/**
 * Annotation objects shared by the video editor (overlays on the picture)
 * and the screenshot annotator. Coordinates are content pixels (the video's
 * canvas or the screenshot's pixels). Every object stays editable: select,
 * move, resize, rotate, flip, restyle, reorder, until it is exported.
 *
 * - Boxed kinds (rect, ellipse, text, image, pen, highlight, step, blur,
 *   pixelate, redact) have a box `x, y, w, h` and turn `rot` degrees about its
 *   centre. Pen strokes are stored inside the box (0-1), so they scale and
 *   turn with it.
 * - Lines and arrows keep their two end points in `pts` (absolute); the box
 *   is their bounds.
 */

export type ShapeKind =
  | "rect"
  | "ellipse"
  | "line"
  | "arrow"
  | "pen"
  | "highlight"
  | "text"
  | "step"
  /** A speech bubble: text in a rounded box with a tail pointing at something. */
  | "callout"
  | "image"
  | "blur"
  | "pixelate"
  | "redact"
  /** Dims everything outside its box. */
  | "spotlight"
  /** A rhombus in its box (flow charts). */
  | "diamond"
  /** A round lens that shows what is under it, enlarged `zoom` times (Snagit's Magnify). */
  | "magnifier";

export type Pt = [number, number];
export const DEFAULT_TAIL: Pt = [0.18, 1.45];

/** Text colour that reads on a callout's fill (dark on light, white on dark). */
export function calloutInk(s: Pick<Shape, "fill">): string {
  const m = /^#?([0-9a-f]{6})/i.exec(s.fill ?? "#ffffff");
  if (!m) return "#ffffff";
  const v = parseInt(m[1], 16);
  return 0.299 * (v >> 16) + 0.587 * ((v >> 8) & 255) + 0.114 * (v & 255) > 160 ? "#111111" : "#ffffff";
}

/** A callout's bubble: corner radius and the tail wedge (base points on the box edge, and the tip), in the box's own frame. */
export function calloutGeom(s: Pick<Shape, "x" | "y" | "w" | "h" | "size" | "tail">): {
  radius: number;
  tail: { a: Pt; b: Pt; tip: Pt } | null;
} {
  const radius = Math.min(s.h / 2, Math.max(8, (s.size ?? 32) * 0.45));
  const t = s.tail ?? DEFAULT_TAIL;
  const tip: Pt = [s.x + t[0] * s.w, s.y + t[1] * s.h];
  const inside = tip[0] >= s.x && tip[0] <= s.x + s.w && tip[1] >= s.y && tip[1] <= s.y + s.h;
  if (inside) return { radius, tail: null };
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const vertical = Math.abs((tip[1] - cy) / Math.max(s.h, 1)) >= Math.abs((tip[0] - cx) / Math.max(s.w, 1));
  const bw = Math.min(Math.max(14, (vertical ? s.w : s.h) * 0.22), (vertical ? s.w : s.h) / 2 - radius * 0.3);
  // A box too small for the tail's room: the middle, not a point outside the box.
  const clamp = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(hi, v)));
  if (vertical) {
    const m = clamp(tip[0], s.x + radius + bw / 2, s.x + s.w - radius - bw / 2);
    const y = tip[1] < cy ? s.y : s.y + s.h;
    return { radius, tail: { a: [m - bw / 2, y], b: [m + bw / 2, y], tip } };
  }
  const m = clamp(tip[1], s.y + radius + bw / 2, s.y + s.h - radius - bw / 2);
  const x = tip[0] < cx ? s.x : s.x + s.w;
  return { radius, tail: { a: [x, m - bw / 2], b: [x, m + bw / 2], tip } };
}
export type StepFmt = "1" | "A" | "i";

/** The label of step `n` (1-based) in a counting style. */
export function stepLabel(n: number, fmt: StepFmt = "1"): string {
  const k = Math.max(1, Math.round(n));
  if (fmt === "A") {
    let out = "";
    let v = k;
    while (v > 0) {
      v -= 1;
      out = String.fromCharCode(65 + (v % 26)) + out;
      v = Math.floor(v / 26);
    }
    return out;
  }
  if (fmt === "i") {
    const t: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
    let out = "";
    let v = k;
    for (const [val, sym] of t) while (v >= val) ((out += sym), (v -= val));
    return out;
  }
  return String(k);
}

/** Fonts offered in the picker (all ship with Windows); "" = the default Segoe UI. */
export const FONTS = ["", "Arial", "Calibri", "Consolas", "Comic Sans MS", "Georgia", "Impact", "Segoe Print", "Times New Roman", "Trebuchet MS", "Verdana"];
export const EMOJI_FONT = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
/** Stickers in the picker grid (the system's emoji font draws them: no bundled set). */
export const EMOJIS = ["👍", "👎", "❤️", "🔥", "⭐", "✅", "❌", "⚠️", "❓", "❗", "💡", "🎯", "👀", "😀", "😂", "😍", "😎", "😮", "😡", "🙏", "👉", "👆", "👇", "👈", "🐛", "🚀", "🎉", "💬", "📌", "🔒"];

export interface Shape {
  id: string;
  kind: ShapeKind;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Degrees, clockwise, about the box centre. */
  rot: number;
  flipX?: boolean;
  flipY?: boolean;
  /** Stroke / text / step colour. */
  color: string;
  /** Shape fill, or the label box behind text. */
  fill?: string | null;
  /** Stroke width, px. */
  width: number;
  opacity: number;
  dash?: boolean;
  /** Rectangle corner radius, px. */
  radius?: number;
  /** Arrow at both ends. */
  double?: boolean;
  /** Arrow head: filled (default), an open chevron, or a dot. */
  head?: "filled" | "open" | "dot";
  /** Callout tail tip, as fractions of the box (may lie outside it: 0.2, 1.4). */
  tail?: Pt;
  /** Line / arrow end points (absolute). */
  pts?: Pt[];
  /** Pen / highlighter strokes, 0-1 inside the box. */
  strokes?: Pt[][];
  // Text
  text?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  /** Font family name (a system font); empty = the default; "emoji" = Segoe UI Emoji. */
  font?: string;
  align?: "left" | "center" | "right";
  /** Outline colour around the letters (null = none). */
  outline?: string | null;
  shadow?: boolean;
  // Image
  src?: string;
  // Step number
  n?: number;
  /** How the step counts: 1 2 3, A B C, i ii iii. */
  fmt?: StepFmt;
  /** Pixelate block / blur radius, px. */
  strength?: number;
  locked?: boolean;
  hidden?: boolean;
  /** Dotted line (round dots); wins over `dash`. */
  dot?: boolean;
  /** Hand-drawn look (seeded by the id, so it never wobbles between redraws). */
  sketch?: boolean;
  /** Sketchy fill drawn as hatching instead of solid. */
  hatch?: boolean;
  /** Line / arrow bend: how far the curve's control point sits from the middle, across the line (content px, + = left of a→b). */
  curve?: number;
  /** Line / arrow drawn with right angles (an elbow connector). */
  elbow?: boolean;
  /** Line / arrow ends tied to objects: they follow them when those move or change size. */
  bind?: { a?: Bind | null; b?: Bind | null };
  /** Objects with the same group id select, move and copy together. */
  group?: string;
  /** Magnifier: how many times it enlarges (1.5-8). */
  zoom?: number;
}

/** Where an end of a line sits on an object: fractions of that object's own (unturned) box. */
export interface Bind {
  id: string;
  fx: number;
  fy: number;
}

/** "emoji" places a sticker: a text shape drawn in the emoji font. */
export type Tool = "select" | "emoji" | "eraser" | "eyedropper" | ShapeKind;

/** Kinds whose box cannot turn (they read the picture under them straight). */
export const NO_ROTATE: ReadonlySet<ShapeKind> = new Set(["blur", "pixelate", "redact", "spotlight", "magnifier"]);
export const IS_LINE = (k: ShapeKind) => k === "line" || k === "arrow";
/** Kinds that keep their shape on corner drags unless Shift is held. */
const KEEP_ASPECT: ReadonlySet<ShapeKind> = new Set(["image", "text", "step", "magnifier"]);

export const MIN_SIDE = 4;

export interface Style {
  color: string;
  fill: string | null;
  width: number;
  opacity: number;
  size: number;
  bold: boolean;
  italic: boolean;
  align: "left" | "center" | "right";
  outline: string | null;
  shadow: boolean;
  dash: boolean;
  font: string;
  stepFmt: StepFmt;
  head: "filled" | "open" | "dot";
  double: boolean;
  /** The sticker the emoji tool places. */
  emoji: string;
  /** Dotted lines (wins over dash). */
  dot: boolean;
  /** Hand-drawn look for new shapes. */
  sketch: boolean;
  /** Sketchy fills are hatched (else solid). */
  hatch: boolean;
  /** Corner radius for new rectangles and spotlights. */
  radius: number;
  /** New lines and arrows: straight, curved (drag the middle to bend) or elbow. */
  line: "straight" | "curved" | "elbow";
}

export const DEFAULT_STYLE: Style = {
  color: "#ff4d4f",
  fill: null,
  width: 6,
  opacity: 1,
  size: 64,
  bold: true,
  italic: false,
  align: "left",
  outline: "#000000",
  shadow: true,
  dash: false,
  font: "",
  stepFmt: "1",
  head: "filled",
  double: false,
  emoji: "👍",
  dot: false,
  sketch: false,
  hatch: true,
  radius: 0,
  line: "straight",
};

export const PALETTE = ["#ff4d4f", "#ffc53d", "#52c41a", "#4096ff", "#b37feb", "#ffffff", "#111111"];

let seq = 0;
export const shapeId = () => `s${Date.now().toString(36)}${(++seq).toString(36)}`;

// ------------------------------------------------------------------ geometry

export const centre = (s: Shape): Pt => [s.x + s.w / 2, s.y + s.h / 2];

export function rotatePt(p: Pt, c: Pt, deg: number): Pt {
  const a = (deg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = p[0] - c[0];
  const dy = p[1] - c[1];
  return [c[0] + dx * cos - dy * sin, c[1] + dx * sin + dy * cos];
}

/** A content point in the shape's own unturned frame. */
export const toLocal = (s: Shape, p: Pt): Pt => rotatePt(p, centre(s), -s.rot);

/** Bounds of a list of points. */
export function bounds(pts: Pt[]): { x: number; y: number; w: number; h: number } {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The four corners of the turned box. */
export function corners(s: Shape): Pt[] {
  const c = centre(s);
  return (
    [
      [s.x, s.y],
      [s.x + s.w, s.y],
      [s.x + s.w, s.y + s.h],
      [s.x, s.y + s.h],
    ] as Pt[]
  ).map((p) => rotatePt(p, c, s.rot));
}

/** Axis-aligned bounds of what the shape draws (stroke included). */
export function drawnBounds(s: Shape): { x: number; y: number; w: number; h: number } {
  const pad = s.kind === "text" ? (s.size ?? 64) * 0.15 : s.width * 2 + (s.kind === "arrow" ? s.width * 4 + 8 : 2) + (s.sketch ? s.width + 3 : 0);
  const tail = s.kind === "callout" ? calloutGeom(s).tail : null;
  const b = IS_LINE(s.kind) && s.pts ? bounds(linePath(s)) : bounds([...corners(s), ...(tail ? [rotatePt(tail.tip, centre(s), s.rot)] : [])]);
  return { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
}

function segDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Is content point `p` on the shape? `tol` is in content pixels. */
export function hit(s: Shape, p: Pt, tol: number): boolean {
  if (s.hidden) return false;
  if (IS_LINE(s.kind) && s.pts) {
    const path = linePath(s);
    for (let k = 1; k < path.length; k++) if (segDist(p, path[k - 1], path[k]) <= tol + s.width / 2) return true;
    return false;
  }
  const [lx, ly] = toLocal(s, p);
  if (s.kind === "callout") {
    const t = calloutGeom(s).tail;
    if (t && segDist([lx, ly], t.tip, [(t.a[0] + t.b[0]) / 2, (t.a[1] + t.b[1]) / 2]) <= tol + 4) return true;
  }
  const inBox = lx >= s.x - tol && lx <= s.x + s.w + tol && ly >= s.y - tol && ly <= s.y + s.h + tol;
  if (!inBox) return false;
  if ((s.kind === "rect" || s.kind === "ellipse") && !s.fill) {
    // Hollow shapes: only near the outline (so things inside stay clickable).
    const edge = tol + s.width;
    if (s.kind === "rect") {
      return lx < s.x + edge || lx > s.x + s.w - edge || ly < s.y + edge || ly > s.y + s.h - edge;
    }
    const rx = s.w / 2;
    const ry = s.h / 2;
    const [cx, cy] = centre(s);
    const d = Math.hypot((lx - cx) / Math.max(rx, 1), (ly - cy) / Math.max(ry, 1));
    return Math.abs(d - 1) * Math.min(rx, ry) <= edge;
  }
  if ((s.kind === "pen" || s.kind === "highlight") && s.strokes) {
    const local = (q: Pt): Pt => [s.x + q[0] * s.w, s.y + q[1] * s.h];
    const lp: Pt = [lx, ly];
    for (const st of s.strokes) for (let k = 1; k < st.length; k++) if (segDist(lp, local(st[k - 1]), local(st[k])) <= tol + s.width / 2) return true;
    return st1(s, lp, tol);
  }
  return true;
}

function st1(s: Shape, p: Pt, tol: number): boolean {
  // A single dot.
  return !!s.strokes?.some((st) => st.length === 1 && Math.hypot(p[0] - (s.x + st[0][0] * s.w), p[1] - (s.y + st[0][1] * s.h)) <= tol + s.width);
}

export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "rot" | "p0" | "p1" | "tail" | "mid";

/** Handle positions in content pixels (turned with the shape). */
export function handlePoints(s: Shape, rotGap: number): { h: Handle; p: Pt }[] {
  if (IS_LINE(s.kind) && s.pts) {
    const out: { h: Handle; p: Pt }[] = [
      { h: "p0", p: s.pts[0] },
      { h: "p1", p: s.pts[1] },
    ];
    // The bend handle sits on the curve's middle (a straight line bends from there too).
    if (!s.elbow) out.push({ h: "mid", p: curveMid(s) });
    return out;
  }
  const c = centre(s);
  const { x, y, w, h } = s;
  const raw: { h: Handle; p: Pt }[] = [
    { h: "nw", p: [x, y] },
    { h: "n", p: [x + w / 2, y] },
    { h: "ne", p: [x + w, y] },
    { h: "e", p: [x + w, y + h / 2] },
    { h: "se", p: [x + w, y + h] },
    { h: "s", p: [x + w / 2, y + h] },
    { h: "sw", p: [x, y + h] },
    { h: "w", p: [x, y + h / 2] },
  ];
  if (!NO_ROTATE.has(s.kind)) raw.push({ h: "rot", p: [x + w / 2, y - rotGap] });
  if (s.kind === "callout") {
    const t = s.tail ?? DEFAULT_TAIL;
    raw.push({ h: "tail", p: [x + t[0] * w, y + t[1] * h] });
  }
  return raw.map((r) => ({ h: r.h, p: rotatePt(r.p, c, s.rot) }));
}

/** Moves a shape by dx, dy. */
export function moveBy(s: Shape, dx: number, dy: number): Shape {
  return {
    ...s,
    x: s.x + dx,
    y: s.y + dy,
    pts: s.pts?.map(([x, y]) => [x + dx, y + dy] as Pt),
  };
}

/** Line/arrow: refreshes the box from the end points. */
export function fromPts(s: Shape, pts: Pt[]): Shape {
  const b = bounds(pts);
  return { ...s, pts, x: b.x, y: b.y, w: b.w, h: b.h, rot: 0 };
}

/** The unit normal of a→b (left of the direction); [0, -1] for a zero-length line. */
export function normalOf(a: Pt, b: Pt): Pt {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l = Math.hypot(dx, dy);
  return l ? [dy / l, -dx / l] : [0, -1];
}

/** A curved line's control point (the quadratic's middle point pulls toward it). */
export function curveCtrl(s: Pick<Shape, "pts" | "curve">): Pt {
  const [a, b] = s.pts!;
  const n = normalOf(a, b);
  const c = s.curve ?? 0;
  return [(a[0] + b[0]) / 2 + n[0] * c, (a[1] + b[1]) / 2 + n[1] * c];
}

/** The point halfway along a curved (or straight) line. */
export function curveMid(s: Pick<Shape, "pts" | "curve">): Pt {
  const [a, b] = s.pts!;
  const c = curveCtrl(s);
  return [0.25 * a[0] + 0.5 * c[0] + 0.25 * b[0], 0.25 * a[1] + 0.5 * c[1] + 0.25 * b[1]];
}

/** The corners an elbow connector goes through: across first when the line is wider than tall, else down first. */
export function elbowPts(a: Pt, b: Pt): Pt[] {
  if (Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1])) {
    const mx = (a[0] + b[0]) / 2;
    return [a, [mx, a[1]], [mx, b[1]], b];
  }
  const my = (a[1] + b[1]) / 2;
  return [a, [a[0], my], [b[0], my], b];
}

/** What a line or arrow draws, as a polyline (curves sampled): hit tests, bounds, the eraser. */
export function linePath(s: Pick<Shape, "pts" | "curve" | "elbow">): Pt[] {
  if (!s.pts) return [];
  const [a, b] = s.pts;
  if (s.elbow) return elbowPts(a, b);
  if (!s.curve) return [a, b];
  const c = curveCtrl(s);
  const out: Pt[] = [];
  for (let k = 0; k <= 20; k++) {
    const t = k / 20;
    const u = 1 - t;
    out.push([u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]]);
  }
  return out;
}

export interface ResizeOpts {
  /** Shift: keeps the shape (or frees it, for kinds that keep it by default). */
  shift?: boolean;
  /** Alt: resizes about the centre. */
  fromCentre?: boolean;
}

/** Drags handle `h` of the shape as it was at drag start (`s0`) to content point `p`. */
export function resize(s0: Shape, h: Handle, p: Pt, o: ResizeOpts = {}): Shape {
  if (IS_LINE(s0.kind) && s0.pts && h === "mid") {
    // Bend: the curve's middle follows the pointer (its control point is twice as far out). Near straight snaps straight.
    const [a, b] = s0.pts;
    const n = normalOf(a, b);
    const m: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const off = (p[0] - m[0]) * n[0] + (p[1] - m[1]) * n[1];
    const curve = Math.abs(off) < 4 ? 0 : Math.round(off * 2 * 10) / 10;
    return fromPts({ ...s0, curve: curve || undefined }, s0.pts);
  }
  if (IS_LINE(s0.kind) && s0.pts) {
    const pts = s0.pts.slice() as Pt[];
    let q = p;
    if (o.shift) {
      // Snap the angle to 15° steps around the other end.
      const other = pts[h === "p0" ? 1 : 0];
      const ang = Math.atan2(q[1] - other[1], q[0] - other[0]);
      const step = Math.PI / 12;
      const a = Math.round(ang / step) * step;
      const len = Math.hypot(q[0] - other[0], q[1] - other[1]);
      q = [other[0] + Math.cos(a) * len, other[1] + Math.sin(a) * len];
    }
    pts[h === "p0" ? 0 : 1] = q;
    return fromPts(s0, pts);
  }
  const c = centre(s0);
  const [lx, ly] = rotatePt(p, c, -s0.rot);
  if (h === "tail") return { ...s0, tail: [(lx - s0.x) / Math.max(s0.w, 1), (ly - s0.y) / Math.max(s0.h, 1)] };
  let x0 = s0.x;
  let y0 = s0.y;
  let x1 = s0.x + s0.w;
  let y1 = s0.y + s0.h;
  const moveW = h.includes("w");
  const moveE = h.includes("e");
  const moveN = h.includes("n");
  const moveS = h.includes("s");
  if (moveW) x0 = Math.min(lx, x1 - MIN_SIDE);
  if (moveE) x1 = Math.max(lx, x0 + MIN_SIDE);
  if (moveN) y0 = Math.min(ly, y1 - MIN_SIDE);
  if (moveS) y1 = Math.max(ly, y0 + MIN_SIDE);
  const keep = KEEP_ASPECT.has(s0.kind) ? !o.shift : !!o.shift;
  const corner = (moveW || moveE) && (moveN || moveS);
  if (keep && (corner || KEEP_ASPECT.has(s0.kind))) {
    const ratio = s0.h / Math.max(s0.w, 1e-6);
    const sx = (x1 - x0) / s0.w;
    const sy = (y1 - y0) / s0.h;
    const k = corner ? Math.max(sx, sy) : moveW || moveE ? sx : sy;
    const w = Math.max(MIN_SIDE, s0.w * k);
    const hh = Math.max(MIN_SIDE, w * ratio);
    if (moveW) x0 = x1 - w;
    else if (moveE) x1 = x0 + w;
    else {
      const cx = (s0.x + s0.x + s0.w) / 2;
      x0 = cx - w / 2;
      x1 = cx + w / 2;
    }
    if (moveN) y0 = y1 - hh;
    else if (moveS) y1 = y0 + hh;
    else {
      const cy = (s0.y + s0.y + s0.h) / 2;
      y0 = cy - hh / 2;
      y1 = cy + hh / 2;
    }
  }
  if (o.fromCentre) {
    // Mirror the change to the other side.
    const cx = s0.x + s0.w / 2;
    const cy = s0.y + s0.h / 2;
    if (moveW) x1 = 2 * cx - x0;
    else if (moveE) x0 = 2 * cx - x1;
    if (moveN) y1 = 2 * cy - y0;
    else if (moveS) y0 = 2 * cy - y1;
  }
  // The new box in the old frame; its centre moved, so place it back in content space.
  const nc = rotatePt([(x0 + x1) / 2, (y0 + y1) / 2], c, s0.rot);
  const w = x1 - x0;
  const hh = y1 - y0;
  const out: Shape = { ...s0, x: nc[0] - w / 2, y: nc[1] - hh / 2, w, h: hh };
  if (s0.kind === "text") {
    // Text grows by its letter size; the box follows the text.
    out.size = Math.max(6, Math.round((s0.size ?? 64) * (w / s0.w) * 10) / 10);
  }
  return out;
}

/** Turns the shape so the handle follows `p`; Shift snaps to 15°. */
export function rotateTo(s0: Shape, start: Pt, p: Pt, snap: boolean): Shape {
  const c = centre(s0);
  if (IS_LINE(s0.kind) && s0.pts) {
    let d = ((Math.atan2(p[1] - c[1], p[0] - c[0]) - Math.atan2(start[1] - c[1], start[0] - c[0])) * 180) / Math.PI;
    if (snap) d = Math.round(d / 15) * 15;
    return fromPts(s0, s0.pts.map((q) => rotatePt(q, c, d)));
  }
  let deg = s0.rot + ((Math.atan2(p[1] - c[1], p[0] - c[0]) - Math.atan2(start[1] - c[1], start[0] - c[0])) * 180) / Math.PI;
  if (snap) deg = Math.round(deg / 15) * 15;
  return { ...s0, rot: normDeg(deg) };
}

export function normDeg(d: number): number {
  let r = d % 360;
  if (r > 180) r -= 360;
  if (r <= -180) r += 360;
  return Math.round(r * 100) / 100;
}

/** Turns by a fixed amount (R / Shift+R). */
export function rotateBy(s: Shape, deg: number): Shape {
  if (NO_ROTATE.has(s.kind)) return s;
  if (IS_LINE(s.kind) && s.pts) return fromPts(s, s.pts.map((q) => rotatePt(q, centre(s), deg)));
  return { ...s, rot: normDeg(s.rot + deg) };
}

export function flip(s: Shape, axis: "x" | "y"): Shape {
  if (IS_LINE(s.kind) && s.pts) {
    const [cx, cy] = centre(s);
    // A mirror turns the bend to the other side of the line.
    return fromPts(
      s.curve ? { ...s, curve: -s.curve } : s,
      s.pts.map(([x, y]) => (axis === "x" ? [2 * cx - x, y] : [x, 2 * cy - y]) as Pt),
    );
  }
  return axis === "x" ? { ...s, flipX: !s.flipX } : { ...s, flipY: !s.flipY };
}

/** Z-order: moves ids forward (+1), back (-1), to front (+Inf) or back (-Inf). */
export function reorder<T extends { id: string }>(list: T[], ids: Set<string>, dir: number): T[] {
  const out = list.slice();
  if (dir === Infinity || dir === -Infinity) {
    const sel = out.filter((s) => ids.has(s.id));
    const rest = out.filter((s) => !ids.has(s.id));
    return dir > 0 ? [...rest, ...sel] : [...sel, ...rest];
  }
  const idx = out.map((s, i) => (ids.has(s.id) ? i : -1)).filter((i) => i >= 0);
  if (dir > 0) {
    for (const i of idx.reverse()) if (i + 1 < out.length && !ids.has(out[i + 1].id)) [out[i], out[i + 1]] = [out[i + 1], out[i]];
  } else {
    for (const i of idx) if (i > 0 && !ids.has(out[i - 1].id)) [out[i], out[i - 1]] = [out[i - 1], out[i]];
  }
  return out;
}

/** Pen strokes in content pixels → a pen shape (box + 0-1 strokes). */
export function penShape(base: Omit<Shape, "x" | "y" | "w" | "h" | "strokes">, strokes: Pt[][]): Shape {
  const all = strokes.flat();
  const b = bounds(all.length ? all : [[0, 0]]);
  const w = Math.max(b.w, 1);
  const h = Math.max(b.h, 1);
  return {
    ...base,
    x: b.x,
    y: b.y,
    w,
    h,
    strokes: strokes.map((st) => st.map(([x, y]) => [(x - b.x) / w, (y - b.y) / h] as Pt)),
  } as Shape;
}

/** Adds a stroke (content pixels) to an existing pen shape (which must be unturned). */
export function addStroke(s: Shape, stroke: Pt[]): Shape {
  const old = (s.strokes ?? []).map((st) => st.map(([u, v]) => [s.x + u * s.w, s.y + v * s.h] as Pt));
  return penShape(s, [...old, stroke]);
}

/** Simplifies a freehand stroke (drops points closer than `min` px). */
export function thin(points: Pt[], min = 1.5): Pt[] {
  const out: Pt[] = [];
  for (const p of points) {
    const l = out[out.length - 1];
    if (!l || Math.hypot(p[0] - l[0], p[1] - l[1]) >= min) out.push(p);
  }
  return out;
}

// ------------------------------------------------------------------ text

export const TEXT_FONT = '"Segoe UI", system-ui, sans-serif';
export const TEXT_PAD = 0.25;

export function fontOf(s: Pick<Shape, "size" | "bold" | "italic"> & { font?: string }): string {
  const fam = s.font === "emoji" ? EMOJI_FONT : s.font ? `"${s.font.replace(/["\\]/g, "")}", ${TEXT_FONT}` : TEXT_FONT;
  return `${s.italic ? "italic " : ""}${s.bold === false ? 500 : 700} ${s.size ?? 64}px ${fam}`;
}

let measureCtx: CanvasRenderingContext2D | null = null;
function ctx2d(): CanvasRenderingContext2D | null {
  if (measureCtx) return measureCtx;
  if (typeof document === "undefined") return null;
  measureCtx = document.createElement("canvas").getContext("2d");
  return measureCtx;
}

/** Box size of a text shape from its text and letter size. */
export function measureText(s: Pick<Shape, "text" | "size" | "bold" | "italic" | "font">): { w: number; h: number } {
  const size = s.size ?? 64;
  const lines = (s.text || " ").split("\n");
  const g = ctx2d();
  let wMax = 0;
  if (g) {
    g.font = fontOf(s);
    for (const l of lines) wMax = Math.max(wMax, g.measureText(l || " ").width);
  } else wMax = Math.max(...lines.map((l) => Math.max(1, l.length))) * size * 0.55;
  const pad = size * TEXT_PAD;
  return { w: Math.ceil(wMax + pad * 2), h: Math.ceil(lines.length * size * 1.2 + pad * 2) };
}

/** Re-fits a text shape's box to its text, keeping the box centre. */
export function fitText(s: Shape): Shape {
  if (s.kind !== "text" && s.kind !== "callout") return s;
  const m = measureText(s);
  const [cx, cy] = centre(s);
  // Keep the side the text is aligned to still when the text is upright.
  if (!s.rot) {
    const x = s.align === "right" ? s.x + s.w - m.w : s.align === "center" ? cx - m.w / 2 : s.x;
    return { ...s, x, w: m.w, h: m.h };
  }
  return { ...s, x: cx - m.w / 2, y: cy - m.h / 2, w: m.w, h: m.h };
}

/** Aligns shapes to each other (several) or to the frame (one). Returns moved copies. */
export function align(shapes: Shape[], how: "left" | "centre" | "right" | "top" | "middle" | "bottom", frame: { w: number; h: number }): Shape[] {
  if (!shapes.length) return shapes;
  const boxes = shapes.map((s) => bounds(corners(s)));
  const ref =
    shapes.length > 1
      ? bounds(boxes.flatMap((b) => [[b.x, b.y] as Pt, [b.x + b.w, b.y + b.h] as Pt]))
      : { x: 0, y: 0, w: frame.w, h: frame.h };
  return shapes.map((s, k) => {
    const b = boxes[k];
    let dx = 0;
    let dy = 0;
    if (how === "left") dx = ref.x - b.x;
    if (how === "right") dx = ref.x + ref.w - (b.x + b.w);
    if (how === "centre") dx = ref.x + ref.w / 2 - (b.x + b.w / 2);
    if (how === "top") dy = ref.y - b.y;
    if (how === "bottom") dy = ref.y + ref.h - (b.y + b.h);
    if (how === "middle") dy = ref.y + ref.h / 2 - (b.y + b.h / 2);
    return moveBy(s, dx, dy);
  });
}

/** Spreads 3+ objects so the gaps between them are equal (across or down), the outer two stay. */
export function distribute(shapes: Shape[], axis: "x" | "y"): Shape[] {
  if (shapes.length < 3) return shapes;
  const boxes = shapes.map((s, i) => ({ i, b: bounds(IS_LINE(s.kind) && s.pts ? linePath(s) : corners(s)) }));
  const lo = (q: { b: ReturnType<typeof bounds> }) => (axis === "x" ? q.b.x : q.b.y);
  const len = (q: { b: ReturnType<typeof bounds> }) => (axis === "x" ? q.b.w : q.b.h);
  boxes.sort((p, q) => lo(p) - lo(q));
  const first = boxes[0];
  const last = boxes.reduce((m, q) => (lo(q) + len(q) > lo(m) + len(m) ? q : m), boxes[0]);
  const span = lo(last) + len(last) - lo(first);
  const total = boxes.reduce((t, q) => t + len(q), 0);
  const gap = (span - total) / (boxes.length - 1);
  const out = shapes.slice();
  let at = lo(first);
  for (const q of boxes) {
    const d = at - lo(q);
    out[q.i] = moveBy(shapes[q.i], axis === "x" ? d : 0, axis === "y" ? d : 0);
    at += len(q) + gap;
  }
  return out;
}

// ------------------------------------------------------------------ groups

/** The ids plus every object grouped with one of them (in list order). */
export function withGroups(shapes: Shape[], ids: string[]): string[] {
  const want = new Set(ids);
  const groups = new Set(shapes.filter((s) => want.has(s.id) && s.group).map((s) => s.group!));
  if (!groups.size) return ids;
  return shapes.filter((s) => want.has(s.id) || (s.group && groups.has(s.group))).map((s) => s.id);
}

let gseq = 0;
/** Puts the objects into one new group (a group inside is merged into it). */
export function groupShapes(shapes: Shape[], ids: string[]): Shape[] {
  const all = new Set(withGroups(shapes, ids));
  if (all.size < 2) return shapes;
  const g = `g${Date.now().toString(36)}${(++gseq).toString(36)}`;
  return shapes.map((s) => (all.has(s.id) ? { ...s, group: g } : s));
}

/** Takes the objects (and their groups) apart. */
export function ungroupShapes(shapes: Shape[], ids: string[]): Shape[] {
  const all = new Set(withGroups(shapes, ids));
  return shapes.map((s) => (all.has(s.id) && s.group ? { ...s, group: undefined } : s));
}

// ------------------------------------------------------------------ arrows tied to objects

/** Kinds an arrow can be tied to (things with an outline). */
export const BINDABLE: ReadonlySet<ShapeKind> = new Set(["rect", "ellipse", "diamond", "text", "callout", "step", "image", "magnifier"]);

/** Is a point (in the shape's own unturned frame) inside its outline? */
export function insideLocal(s: Shape, [lx, ly]: Pt, pad = 0): boolean {
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const rx = s.w / 2 + pad;
  const ry = s.h / 2 + pad;
  if (rx <= 0 || ry <= 0) return false;
  const dx = Math.abs(lx - cx) / rx;
  const dy = Math.abs(ly - cy) / ry;
  if (s.kind === "ellipse" || s.kind === "step" || s.kind === "magnifier") return dx * dx + dy * dy <= 1;
  if (s.kind === "diamond") return dx + dy <= 1;
  return dx <= 1 && dy <= 1;
}

/** The object an end dropped at `p` ties to: the top one whose outline (plus `tol`) holds it. */
export function bindTarget(shapes: Shape[], p: Pt, tol: number, skip: Set<string>): Shape | null {
  for (let k = shapes.length - 1; k >= 0; k--) {
    const s = shapes[k];
    if (skip.has(s.id) || s.hidden || !BINDABLE.has(s.kind)) continue;
    if (insideLocal(s, toLocal(s, p), tol)) return s;
  }
  return null;
}

/** The absolute point of a tie on its object. */
export function bindPoint(t: Shape, b: Bind): Pt {
  return rotatePt([t.x + b.fx * t.w, t.y + b.fy * t.h], centre(t), t.rot);
}

/**
 * Ties an end that lands on `t`: when it lands inside, it moves out to the
 * object's edge along the line from the other end (with a small gap), the way
 * a diagram arrow stops at the box it points at.
 */
export function makeBind(t: Shape, end: Pt, other: Pt, gap = 4): { bind: Bind; at: Pt } {
  let at = end;
  const inside = (q: Pt) => insideLocal(t, toLocal(t, q));
  if (inside(end) && !inside(other)) {
    // Binary search for the edge between the end (in) and the other end (out).
    let lo: Pt = end;
    let hi: Pt = other;
    for (let k = 0; k < 24; k++) {
      const m: Pt = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
      if (inside(m)) lo = m;
      else hi = m;
    }
    const d = Math.hypot(other[0] - hi[0], other[1] - hi[1]) || 1;
    at = [hi[0] + ((other[0] - hi[0]) / d) * Math.min(gap, d / 2), hi[1] + ((other[1] - hi[1]) / d) * Math.min(gap, d / 2)];
  }
  const [lx, ly] = toLocal(t, at);
  return { bind: { id: t.id, fx: (lx - t.x) / Math.max(t.w, 1e-6), fy: (ly - t.y) / Math.max(t.h, 1e-6) }, at };
}

/** Ties (or unties) the ends of a line that were just drawn or dragged. `which` = the ends that moved. */
export function bindEnds(shapes: Shape[], line: Shape, tol: number, which: ("a" | "b")[] = ["a", "b"]): Shape {
  if (!IS_LINE(line.kind) || !line.pts) return line;
  const pts = line.pts.slice() as Pt[];
  const bind = { ...(line.bind ?? {}) };
  const skip = new Set([line.id]);
  for (const end of which) {
    const i = end === "a" ? 0 : 1;
    const t = bindTarget(shapes, pts[i], tol, skip);
    if (!t) {
      bind[end] = null;
      continue;
    }
    const r = makeBind(t, pts[i], pts[1 - i]);
    bind[end] = r.bind;
    pts[i] = r.at;
  }
  const has = !!(bind.a || bind.b);
  return fromPts({ ...line, bind: has ? bind : undefined }, pts);
}

/**
 * Lines tied to objects that just changed: their ends moved to follow.
 * `changed` holds the new versions; lines that are themselves in it are left alone.
 */
export function followBinds(all: Shape[], changed: Shape[]): Shape[] {
  const by = new Map(changed.map((s) => [s.id, s]));
  const out: Shape[] = [];
  for (const s of all) {
    if (!IS_LINE(s.kind) || !s.pts || !s.bind || by.has(s.id)) continue;
    const ta = s.bind.a ? by.get(s.bind.a.id) : undefined;
    const tb = s.bind.b ? by.get(s.bind.b.id) : undefined;
    if (!ta && !tb) continue;
    const pts = s.pts.slice() as Pt[];
    if (ta && s.bind.a) pts[0] = bindPoint(ta, s.bind.a);
    if (tb && s.bind.b) pts[1] = bindPoint(tb, s.bind.b);
    out.push(fromPts(s, pts));
  }
  return out;
}

/** A line moved on its own (not with what it is tied to) lets go of those objects. */
export function untieMoved(s: Shape, movedIds: Set<string>): Shape {
  if (!s.bind) return s;
  const a = s.bind.a && movedIds.has(s.bind.a.id) ? s.bind.a : null;
  const b = s.bind.b && movedIds.has(s.bind.b.id) ? s.bind.b : null;
  return { ...s, bind: a || b ? { a, b } : undefined };
}

/** Copies of objects with new ids; ties and groups inside the set are kept (renamed), ties to anything else dropped. */
export function cloneShapes(list: Shape[], dx = 0, dy = 0): Shape[] {
  const ids = new Map(list.map((s) => [s.id, shapeId()]));
  const groups = new Map<string, string>();
  const newGroup = (g: string) => {
    if (!groups.has(g)) groups.set(g, `g${Date.now().toString(36)}${(++gseq).toString(36)}`);
    return groups.get(g)!;
  };
  return list.map((s) => {
    const m = moveBy(s, dx, dy);
    const tie = (b: Bind | null | undefined) => (b && ids.has(b.id) ? { ...b, id: ids.get(b.id)! } : null);
    const bind = s.bind ? { a: tie(s.bind.a), b: tie(s.bind.b) } : undefined;
    return { ...m, id: ids.get(s.id)!, locked: false, group: s.group ? newGroup(s.group) : undefined, bind: bind && (bind.a || bind.b) ? bind : undefined };
  });
}
