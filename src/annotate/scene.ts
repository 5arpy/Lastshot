/**
 * A markup scene: the picture's size, its crop and turn, and the objects on
 * it, as plain JSON. The picture editor keeps one per saved picture so a
 * re-open edits the objects again; the object clipboard, and later Notes and
 * the board, carry the same format. Everything read back is checked: a
 * hand-edited or foreign file can never put a bad value into the editor.
 */
import { BINDABLE, FONTS, type Bind, type Pt, type Shape, type ShapeKind } from "./shapes";

export const SCENE_TYPE = "lastshot.markup";
export const SCENE_VERSION = 1;
/** Objects kept at most (a scene is a picture's markup, not a database). */
export const MAX_SHAPES = 5000;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The picture's own changes: mirror, then turn (clockwise), then crop (in the turned picture's pixels). */
export interface PictureOps {
  crop: Rect | null;
  turn: 0 | 90 | 180 | 270;
  flipX: boolean;
  flipY: boolean;
}

export const NO_OPS: PictureOps = { crop: null, turn: 0, flipX: false, flipY: false };

export interface Scene {
  type: typeof SCENE_TYPE;
  version: number;
  /** The source picture's size (pixels). */
  w: number;
  h: number;
  ops: PictureOps;
  /** Objects, in the edited picture's pixels (after crop and turn). */
  shapes: Shape[];
}

const KINDS: ReadonlySet<ShapeKind> = new Set([
  "rect",
  "ellipse",
  "line",
  "arrow",
  "pen",
  "highlight",
  "text",
  "step",
  "callout",
  "image",
  "blur",
  "pixelate",
  "redact",
  "spotlight",
  "diamond",
  "magnifier",
]);
const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const LIM = 1e6;

const fin = (v: unknown, lo = -LIM, hi = LIM): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const pt = (v: unknown): v is Pt => Array.isArray(v) && v.length === 2 && fin(v[0]) && fin(v[1]);
const str = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const colour = (v: unknown): v is string => typeof v === "string" && HEX.test(v);

function bindOf(v: unknown): Bind | null {
  if (!v || typeof v !== "object") return null;
  const b = v as Record<string, unknown>;
  return str(b.id, 64) && fin(b.fx, -10, 10) && fin(b.fy, -10, 10) ? { id: b.id, fx: b.fx, fy: b.fy } : null;
}

/** One object, only the parts that are valid; null when it cannot be one. */
export function cleanShape(v: unknown): Shape | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (!str(r.id, 64) || !r.id || !KINDS.has(r.kind as ShapeKind)) return null;
  if (!fin(r.x) || !fin(r.y) || !fin(r.w, 0) || !fin(r.h, 0)) return null;
  const kind = r.kind as ShapeKind;
  const s: Shape = {
    id: r.id,
    kind,
    x: r.x,
    y: r.y,
    w: r.w,
    h: r.h,
    rot: fin(r.rot, -360, 360) ? r.rot : 0,
    color: colour(r.color) ? r.color : "#ff4d4f",
    fill: colour(r.fill) ? r.fill : null,
    width: fin(r.width, 0, 400) ? r.width : 4,
    opacity: fin(r.opacity, 0, 1) ? r.opacity : 1,
  };
  const flags = ["flipX", "flipY", "dash", "double", "bold", "italic", "shadow", "locked", "hidden", "dot", "sketch", "hatch", "elbow"] as const;
  for (const f of flags) if (typeof r[f] === "boolean") (s as unknown as Record<string, unknown>)[f] = r[f];
  if (fin(r.radius, 0, 10000)) s.radius = r.radius;
  if (r.head === "filled" || r.head === "open" || r.head === "dot") s.head = r.head;
  if (pt(r.tail)) s.tail = r.tail;
  if (Array.isArray(r.pts) && r.pts.length === 2 && r.pts.every(pt)) s.pts = r.pts as Pt[];
  if (Array.isArray(r.strokes) && r.strokes.length <= 2000) {
    const strokes = (r.strokes as unknown[]).filter((st): st is Pt[] => Array.isArray(st) && st.length <= 20000 && st.every(pt));
    if (strokes.length) s.strokes = strokes;
  }
  if (str(r.text, 20000)) s.text = r.text;
  if (fin(r.size, 1, 2000)) s.size = r.size;
  if (typeof r.font === "string" && (FONTS.includes(r.font) || r.font === "emoji")) s.font = r.font;
  if (r.align === "left" || r.align === "center" || r.align === "right") s.align = r.align;
  if (r.outline === null || colour(r.outline)) s.outline = r.outline as string | null;
  // Pictures inside a scene: only data URLs (never a path or a web address that would be fetched).
  if (typeof r.src === "string" && /^data:image\/(png|jpeg|webp|gif);base64,/.test(r.src) && r.src.length < 40_000_000) s.src = r.src;
  if (fin(r.n, 1, 100000)) s.n = Math.round(r.n);
  if (r.fmt === "1" || r.fmt === "A" || r.fmt === "i") s.fmt = r.fmt;
  if (fin(r.strength, 1, 400)) s.strength = r.strength;
  if (fin(r.curve)) s.curve = r.curve;
  if (fin(r.zoom, 1, 8)) s.zoom = r.zoom;
  if (str(r.group, 64) && r.group) s.group = r.group;
  if (r.bind && typeof r.bind === "object") {
    const b = r.bind as Record<string, unknown>;
    const a = bindOf(b.a);
    const z = bindOf(b.b);
    if (a || z) s.bind = { a, b: z };
  }
  // Kinds that need their parts.
  if ((kind === "line" || kind === "arrow") && !s.pts) return null;
  if ((kind === "pen" || kind === "highlight") && !s.strokes) return null;
  if (kind === "image" && !s.src) return null;
  return s;
}

/** A list of objects, cleaned; ties to objects that are not in the list are dropped. */
export function cleanShapes(v: unknown): Shape[] {
  if (!Array.isArray(v)) return [];
  const out: Shape[] = [];
  const seen = new Set<string>();
  for (const x of v.slice(0, MAX_SHAPES)) {
    const s = cleanShape(x);
    if (s && !seen.has(s.id)) {
      seen.add(s.id);
      out.push(s);
    }
  }
  const kinds = new Map(out.map((s) => [s.id, s.kind]));
  const ok = (b: Bind | null | undefined) => (b && kinds.has(b.id) && BINDABLE.has(kinds.get(b.id)!) ? b : null);
  return out.map((s) => {
    if (!s.bind) return s;
    const a = ok(s.bind.a);
    const b = ok(s.bind.b);
    return { ...s, bind: a || b ? { a, b } : undefined };
  });
}

function cleanOps(v: unknown, w: number, h: number): PictureOps {
  if (!v || typeof v !== "object") return NO_OPS;
  const r = v as Record<string, unknown>;
  const turn = r.turn === 90 || r.turn === 180 || r.turn === 270 ? r.turn : 0;
  // The crop is in the turned picture's pixels (picture.ts): a quarter turn swaps the sides.
  const ow = turn % 180 ? h : w;
  const oh = turn % 180 ? w : h;
  const c = r.crop as Record<string, unknown> | null | undefined;
  let crop: Rect | null = null;
  if (c && fin(c.x, 0, ow) && fin(c.y, 0, oh) && fin(c.w, 1, ow) && fin(c.h, 1, oh) && c.x + c.w <= ow + 0.5 && c.y + c.h <= oh + 0.5) crop = { x: c.x, y: c.y, w: c.w, h: c.h };
  return { crop, turn, flipX: r.flipX === true, flipY: r.flipY === true };
}

/** A scene from JSON text or a parsed value; null when it is not one. */
export function parseScene(raw: unknown): Scene | null {
  let v = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (r.type !== SCENE_TYPE || !fin(r.version, 1, 1000) || r.version > SCENE_VERSION) return null;
  if (!fin(r.w, 1, 100000) || !fin(r.h, 1, 100000)) return null;
  return { type: SCENE_TYPE, version: SCENE_VERSION, w: r.w, h: r.h, ops: cleanOps(r.ops, r.w, r.h), shapes: cleanShapes(r.shapes) };
}

export function makeScene(w: number, h: number, ops: PictureOps, shapes: Shape[]): Scene {
  return { type: SCENE_TYPE, version: SCENE_VERSION, w, h, ops, shapes };
}

/** The edited picture's size after turn and crop (the crop is in turned-picture pixels). */
export function outSize(w: number, h: number, ops: PictureOps): { w: number; h: number } {
  if (ops.crop) return { w: Math.max(1, Math.round(ops.crop.w)), h: Math.max(1, Math.round(ops.crop.h)) };
  return ops.turn === 90 || ops.turn === 270 ? { w: h, h: w } : { w, h };
}
