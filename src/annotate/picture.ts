/**
 * The picture's own changes in the picture editor: mirror, turn and crop
 * (scene.ts `PictureOps`), and how objects follow them. Order, fixed: the
 * source is mirrored (flipX), then turned clockwise, then cropped; the crop
 * is in the turned picture's pixels, the objects in the cropped picture's.
 * The on-screen buttons (turn left/right, flip across/down) compose into that
 * order, so any sequence of presses stays one small, exact description.
 */
import type { PictureOps, Rect } from "./scene";
import { IS_LINE, type Pt, type Shape, fromPts, normDeg } from "./shapes";

type Turn = PictureOps["turn"];
const norm = (t: number): Turn => ((((t % 360) + 360) % 360) as Turn);

/** The turned (uncropped) picture's size. */
export function orientedSize(w: number, h: number, turn: number): { w: number; h: number } {
  return turn % 180 ? { w: h, h: w } : { w, h };
}

/** A point of a W×H frame turned 90° clockwise (dir 1) or anticlockwise (-1), in the new H×W frame. */
export function turnPt([x, y]: Pt, W: number, H: number, dir: 1 | -1): Pt {
  return dir > 0 ? [H - y, x] : [y, W - x];
}

/** A rectangle of a W×H frame, turned with it. */
export function turnRect(r: Rect, W: number, H: number, dir: 1 | -1): Rect {
  return dir > 0 ? { x: H - r.y - r.h, y: r.x, w: r.h, h: r.w } : { x: r.y, y: W - r.x - r.w, w: r.h, h: r.w };
}

/** A rectangle of a W-wide frame (or H-high), mirrored across (x) or down (y). */
export function mirrorRect(r: Rect, W: number, H: number, axis: "x" | "y"): Rect {
  return axis === "x" ? { ...r, x: W - r.x - r.w } : { ...r, y: H - r.y - r.h };
}

/** Objects of a W×H picture after it turns 90°: they stay on what they mark. */
export function turnShapes(list: Shape[], W: number, H: number, dir: 1 | -1): Shape[] {
  return list.map((s) => {
    if (IS_LINE(s.kind) && s.pts) return fromPts(s, s.pts.map((p) => turnPt(p, W, H, dir)));
    const [cx, cy] = turnPt([s.x + s.w / 2, s.y + s.h / 2], W, H, dir);
    // Kinds that never turn (blur, pixelate…) swap their sides instead; the rest turn with the picture.
    const still = ["blur", "pixelate", "redact", "spotlight", "magnifier"].includes(s.kind);
    const w = still ? s.h : s.w;
    const h = still ? s.w : s.h;
    return { ...s, x: cx - w / 2, y: cy - h / 2, w, h, rot: still ? 0 : normDeg(s.rot + 90 * dir) };
  });
}

/** Objects of a W×H picture after it is mirrored. */
export function mirrorShapes(list: Shape[], W: number, H: number, axis: "x" | "y"): Shape[] {
  return list.map((s) => {
    if (IS_LINE(s.kind) && s.pts) {
      const pts = s.pts.map(([x, y]) => (axis === "x" ? [W - x, y] : [x, H - y]) as Pt);
      return fromPts(s.curve ? { ...s, curve: -s.curve } : s, pts);
    }
    const x = axis === "x" ? W - s.x - s.w : s.x;
    const y = axis === "y" ? H - s.y - s.h : s.y;
    // Text and stickers stay readable: only their place mirrors.
    const readable = s.kind === "text" || s.kind === "callout" || s.kind === "step";
    if (readable) return { ...s, x, y, rot: normDeg(-s.rot) };
    return { ...s, x, y, rot: normDeg(-s.rot), ...(axis === "x" ? { flipX: !s.flipX } : { flipY: !s.flipY }) };
  });
}

/** Objects after the crop changes from `from` to `to` (both in the turned picture's pixels; null = the whole picture). */
export function recropShapes(list: Shape[], from: Rect | null, to: Rect | null): Shape[] {
  const dx = (from?.x ?? 0) - (to?.x ?? 0);
  const dy = (from?.y ?? 0) - (to?.y ?? 0);
  if (!dx && !dy) return list;
  return list.map((s) => ({ ...s, x: s.x + dx, y: s.y + dy, pts: s.pts?.map(([x, y]) => [x + dx, y + dy] as Pt) }));
}

export interface Edit {
  ops: PictureOps;
  shapes: Shape[];
}

/**
 * Turns the edited picture 90° (dir 1 = clockwise) as the user sees it: the
 * crop and the objects turn with it. `w`, `h`: the source picture's size.
 */
export function turnEdit(e: Edit, w: number, h: number, dir: 1 | -1): Edit {
  const o = orientedSize(w, h, e.ops.turn);
  const crop = e.ops.crop;
  const cw = crop ? crop.w : o.w;
  const ch = crop ? crop.h : o.h;
  return {
    ops: { ...e.ops, turn: norm(e.ops.turn + 90 * dir), crop: crop ? turnRect(crop, o.w, o.h, dir) : null },
    shapes: turnShapes(e.shapes, cw, ch, dir),
  };
}

/** Mirrors the edited picture across (x) or down (y), as the user sees it. */
export function mirrorEdit(e: Edit, w: number, h: number, axis: "x" | "y"): Edit {
  const o = orientedSize(w, h, e.ops.turn);
  const crop = e.ops.crop;
  const cw = crop ? crop.w : o.w;
  const ch = crop ? crop.h : o.h;
  // Screen mirror across after a turn t = turn -t with the source mirrored; down = turn 180-t, mirrored.
  const turn = axis === "x" ? norm(-e.ops.turn) : norm(180 - e.ops.turn);
  return {
    ops: { ...e.ops, turn, flipX: !e.ops.flipX, crop: crop ? mirrorRect(crop, o.w, o.h, axis) : null },
    shapes: mirrorShapes(e.shapes, cw, ch, axis),
  };
}

/** Sets a new crop (turned-picture pixels; null = none): the objects stay on what they mark. */
export function cropEdit(e: Edit, crop: Rect | null): Edit {
  const c = crop ? { x: Math.round(crop.x), y: Math.round(crop.y), w: Math.max(1, Math.round(crop.w)), h: Math.max(1, Math.round(crop.h)) } : null;
  return { ops: { ...e.ops, crop: c }, shapes: recropShapes(e.shapes, e.ops.crop, c) };
}

/** The source drawn mirrored and turned (no crop): a canvas of the oriented size. */
export function orient(src: CanvasImageSource, w: number, h: number, ops: Pick<PictureOps, "turn" | "flipX">): HTMLCanvasElement {
  const o = orientedSize(w, h, ops.turn);
  const c = document.createElement("canvas");
  c.width = o.w;
  c.height = o.h;
  const g = c.getContext("2d")!;
  g.translate(o.w / 2, o.h / 2);
  g.rotate((ops.turn * Math.PI) / 180);
  g.scale(ops.flipX ? -1 : 1, 1);
  g.drawImage(src, -w / 2, -h / 2, w, h);
  return c;
}

/** The edited picture without objects: mirrored, turned and cropped. */
export function basePicture(src: CanvasImageSource, w: number, h: number, ops: PictureOps): HTMLCanvasElement {
  const o = orient(src, w, h, ops);
  const r = ops.crop;
  if (!r) return o;
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(r.w));
  c.height = Math.max(1, Math.round(r.h));
  c.getContext("2d")!.drawImage(o, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
  return c;
}
