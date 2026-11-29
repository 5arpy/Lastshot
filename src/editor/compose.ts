/**
 * Draws one preview frame: picture tracks bottom to top (each placed with
 * its crop, turn, flip, size and position), then the blur/pixelate boxes,
 * then the annotation objects back to front. The render in Rust follows the
 * same rules (media/compose.rs), so the preview shows what export makes.
 */
import { drawShape, type DrawEnv } from "../annotate/draw";
import type { Shape } from "../annotate/shapes";
import { end } from "../timeline/model";
import { type EdItem, type EdProject, pictureAlpha, pictureTracks, preroll, shapeTracks } from "./project";

export interface Placement {
  /** Source rectangle (natural pixels). */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Centre on the canvas and drawn size before the turn (canvas pixels). */
  cx: number;
  cy: number;
  dw: number;
  dh: number;
  /** Quarter turn (0, 90, 180, 270) and a free angle on top of it, degrees clockwise. */
  rot: number;
  angle: number;
  flipH: boolean;
  flipV: boolean;
}

/** The picture as the user sees it: the box after the quarter turn, before the free angle. */
export interface PicBox {
  cx: number;
  cy: number;
  /** Width and height on the frame, in frame pixels. */
  w: number;
  h: number;
  /** Free angle, degrees clockwise. */
  angle: number;
}

/** Size of the box at scale 1 (fit or fill) for a picture of natural size `nw x nh` on a `W x H` frame. */
export function baseBox(it: EdItem, nw: number, nh: number, W: number, H: number): { w: number; h: number } {
  const q = it.pic ?? {};
  const c = q.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const sw = Math.max(1, c.w * nw);
  const sh = Math.max(1, c.h * nh);
  const turned = q.rot90 === 90 || q.rot90 === 270;
  const vw = turned ? sh : sw;
  const vh = turned ? sw : sh;
  const k = q.fill ? Math.max(W / vw, H / vh) : Math.min(W / vw, H / vh);
  return { w: vw * k, h: vh * k };
}

/** Where a picture of natural size `nw x nh` goes on a `W x H` frame. */
export function placement(it: EdItem, nw: number, nh: number, W: number, H: number): Placement {
  const q = it.pic ?? {};
  const c = q.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const sx = c.x * nw;
  const sy = c.y * nh;
  const sw = Math.max(1, c.w * nw);
  const sh = Math.max(1, c.h * nh);
  const turned = q.rot90 === 90 || q.rot90 === 270;
  const base = baseBox(it, nw, nh, W, H);
  const sX = q.scale ?? 1;
  const sY = q.scaleY ?? sX;
  const w = base.w * sX;
  const h = base.h * sY;
  return {
    sx,
    sy,
    sw,
    sh,
    cx: (q.cx ?? 0.5) * W,
    cy: (q.cy ?? 0.5) * H,
    dw: turned ? h : w,
    dh: turned ? w : h,
    rot: q.rot90 ?? 0,
    angle: q.angle ?? 0,
    flipH: !!q.flipH,
    flipV: !!q.flipV,
  };
}

/** The box the user sees and handles. */
export function boxOf(pl: Placement): PicBox {
  const turned = pl.rot === 90 || pl.rot === 270;
  return { cx: pl.cx, cy: pl.cy, w: turned ? pl.dh : pl.dw, h: turned ? pl.dw : pl.dh, angle: pl.angle };
}

/** The four corners of a box on the canvas, clockwise from the top left. */
export function cornersOf(b: PicBox): [number, number][] {
  const r = (b.angle * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  return ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([sx, sy]) => {
    const x = (sx * b.w) / 2;
    const y = (sy * b.h) / 2;
    return [b.cx + x * cos - y * sin, b.cy + x * sin + y * cos] as [number, number];
  });
}

/** The placed picture's bounding rectangle on the canvas (hit tests; the turned box when it has a free angle). */
export function placedBox(pl: Placement): { x: number; y: number; w: number; h: number } {
  const cs = cornersOf(boxOf(pl));
  const xs = cs.map((c) => c[0]);
  const ys = cs.map((c) => c[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** Whether a canvas point is on the picture (it follows the free angle). */
export function hitsPlaced(pl: Placement, x: number, y: number): boolean {
  const b = boxOf(pl);
  const r = (-b.angle * Math.PI) / 180;
  const dx = x - b.cx;
  const dy = y - b.cy;
  const lx = dx * Math.cos(r) - dy * Math.sin(r);
  const ly = dx * Math.sin(r) + dy * Math.cos(r);
  return Math.abs(lx) <= b.w / 2 && Math.abs(ly) <= b.h / 2;
}

export function drawPlaced(g: CanvasRenderingContext2D, src: CanvasImageSource, pl: Placement) {
  g.save();
  g.translate(pl.cx, pl.cy);
  g.rotate(((pl.rot + pl.angle) * Math.PI) / 180);
  g.scale(pl.flipH ? -1 : 1, pl.flipV ? -1 : 1);
  g.drawImage(src, pl.sx, pl.sy, pl.sw, pl.sh, -pl.dw / 2, -pl.dh / 2, pl.dw, pl.dh);
  g.restore();
}

export interface FrameSources {
  video: (it: EdItem) => HTMLVideoElement | null;
  image: (src: string) => HTMLImageElement | null;
  urlOf: (path: string) => string;
}

/**
 * Items visible at `t`, picture tracks bottom first; on a track, later
 * clips over earlier ones (a clip dissolving in shows over the one it
 * follows, from `preroll` before its start).
 */
export function picturesAt(p: EdProject, t: number): EdItem[] {
  const v = pictureTracks(p.tl).filter((tr) => !tr.hidden);
  const out: EdItem[] = [];
  for (let k = v.length - 1; k >= 0; k--) {
    const on = p.tl.items.filter((it) => it.track === v[k].id && !it.disabled && (it.kind === "video" || it.kind === "image") && t >= it.start - preroll(it) && t < end(it));
    out.push(...on.sort((a, b) => a.start - b.start));
  }
  return out;
}

/** The same picture covering the whole frame, kept straight (the blurred background). */
export function coverItem(it: EdItem): EdItem {
  return { ...it, pic: { ...it.pic, fill: true, scale: 1, scaleY: 1, cx: 0.5, cy: 0.5, angle: 0 } };
}

let blurCanvas: HTMLCanvasElement | null = null;

/**
 * The 9:16 look behind a picture that does not fill the frame: the bottom
 * picture covering it, blurred and darkened. Made at 1/8 size and stretched,
 * like the render (media/compose.rs `blur_behind`), so both look the same.
 */
function drawBlurBehind(g: CanvasRenderingContext2D, src: CanvasImageSource, nw: number, nh: number, it: EdItem, W: number, H: number, alpha: number) {
  if (alpha <= 0.002) return;
  const sw = Math.max(8, Math.round(W / 8));
  const sh = Math.max(8, Math.round(H / 8));
  blurCanvas ??= document.createElement("canvas");
  const c = blurCanvas;
  if (c.width !== sw || c.height !== sh) {
    c.width = sw;
    c.height = sh;
  }
  const s = c.getContext("2d");
  if (!s) return;
  s.setTransform(1, 0, 0, 1, 0, 0);
  s.filter = "none";
  s.fillStyle = "#000";
  s.fillRect(0, 0, sw, sh);
  const pl = placement(coverItem(it), nw, nh, sw, sh);
  drawPlaced(s, src, pl);
  // Blurred over its own sharp copy, so the edges do not fade to black.
  s.filter = `blur(${Math.max(2, Math.min(sw, sh) * 0.06)}px)`;
  drawPlaced(s, src, pl);
  s.filter = "none";
  const f = g.filter;
  // The background is part of the clip: it fades with it.
  g.filter = `brightness(${0.72 * Math.min(1, alpha)})`;
  g.drawImage(c, 0, 0, W, H);
  g.filter = f;
}

/** Annotation objects visible at `t`, back to front (blur boxes first). */
export function shapesAt(p: EdProject, t: number): { item: EdItem; shape: Shape }[] {
  const o = shapeTracks(p.tl).filter((tr) => !tr.hidden);
  const out: { item: EdItem; shape: Shape }[] = [];
  for (let k = o.length - 1; k >= 0; k--) {
    for (const it of p.tl.items) {
      if (it.track === o[k].id && !it.disabled && it.kind === "shape" && it.shape && t >= it.start - 1e-6 && t < end(it)) out.push({ item: it, shape: it.shape });
    }
  }
  const censor = out.filter((x) => x.shape.kind === "blur" || x.shape.kind === "pixelate");
  return [...censor, ...out.filter((x) => !censor.includes(x))];
}

/**
 * Draws the frame at `t` on `g`, whose canvas is `scale` × the output size.
 * `skip`: a shape being typed into (the text box shows it instead).
 */
export function drawFrame(g: CanvasRenderingContext2D, p: EdProject, t: number, W: number, H: number, scale: number, src: FrameSources, skip?: string | null) {
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = "#000";
  g.fillRect(0, 0, g.canvas.width, g.canvas.height);
  g.setTransform(scale, 0, 0, scale, 0, 0);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  if (p.bg?.kind === "color" && /^#[0-9a-f]{6}$/i.test(p.bg.color ?? "")) {
    g.fillStyle = p.bg.color!;
    g.fillRect(0, 0, W, H);
  }
  const pics = picturesAt(p, t);
  const sourceOf = (it: EdItem): [CanvasImageSource, number, number] | null => {
    if (it.kind === "video") {
      const v = src.video(it);
      return v && v.videoWidth ? [v, v.videoWidth, v.videoHeight] : null;
    }
    const img = it.path ? src.image(src.urlOf(it.path)) : null;
    return img && img.naturalWidth ? [img, img.naturalWidth, img.naturalHeight] : null;
  };
  if (p.bg?.kind === "blur" && pics.length) {
    const s = sourceOf(pics[0]);
    if (s) drawBlurBehind(g, s[0], s[1], s[2], pics[0], W, H, pictureAlpha(pics[0], t));
  }
  for (const it of pics) {
    const s = sourceOf(it);
    if (!s) continue;
    const a = pictureAlpha(it, t);
    if (a <= 0.002) continue;
    g.globalAlpha = a;
    drawPlaced(g, s[0], placement(it, s[1], s[2], W, H));
    g.globalAlpha = 1;
  }
  const env: DrawEnv = { image: (s) => src.image(src.urlOf(s)) };
  for (const { shape } of shapesAt(p, t)) {
    if (shape.id === skip) continue;
    drawShape(g, shape, env);
  }
  g.setTransform(1, 0, 0, 1, 0, 0);
}
