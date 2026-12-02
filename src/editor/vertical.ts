/**
 * Make vertical short: the edit becomes 1080x1920 and the picture is cropped
 * to a 9:16 window the user drags over it (one position for the whole clip;
 * a window that follows the action, keyframed, is Pro).
 *
 * The window is the picture's own crop (`pic.crop`, fractions of the source),
 * which the preview, the plain-cut route and the Rust render already honour, so
 * nothing new has to be rendered differently.
 */
import type { CropRect } from "../lib/types";
import { type EdItem, type EdProject, pictureTracks } from "./project";

export const SHORT_FRAME = { w: 1080, h: 1920 } as const;
const WANT = 9 / 16;

/**
 * The biggest 9:16 window of a `srcW x srcH` picture, centred on `cx` / `cy` (fractions of the
 * picture) and scaled by `size` (0.2..1). Always inside the picture.
 */
export function verticalWindow(srcW: number, srcH: number, cx = 0.5, size = 1, cy = 0.5): CropRect {
  const src = srcW > 0 && srcH > 0 ? srcW / srcH : 16 / 9;
  const k = Math.min(1, Math.max(0.2, size));
  const w = (WANT < src ? WANT / src : 1) * k;
  const h = (WANT < src ? 1 : src / WANT) * k;
  const clamp = (v: number, hi: number) => Math.min(Math.max(v, 0), hi);
  return { x: clamp(cx - w / 2, 1 - w), y: clamp(cy - h / 2, 1 - h), w, h };
}

/** Whether a crop is a 9:16 window of a picture this size (within a pixel's rounding). */
export function isVerticalWindow(c: CropRect | null | undefined, srcW: number, srcH: number): boolean {
  if (!c || srcW <= 0 || srcH <= 0) return false;
  const r = (c.w * srcW) / Math.max(1e-6, c.h * srcH);
  return Math.abs(r - WANT) < 0.02;
}

/** The main picture of the edit: the first video or picture on the lowest picture track (what the window is laid over). */
export function mainPicture(p: EdProject): EdItem | null {
  const tracks = pictureTracks(p.tl).map((t) => t.id);
  const items = p.tl.items.filter((i) => (i.kind === "video" || i.kind === "image") && !i.disabled);
  return [...items].sort((a, b) => tracks.indexOf(b.track) - tracks.indexOf(a.track) || a.start - b.start)[0] ?? null;
}

/**
 * The edit as a vertical short: 1080x1920, every video or picture cropped to its 9:16 window.
 * A clip that already has a 9:16 window keeps it (so doing it twice never moves what the user
 * placed); the others get a centred one. `cx` places new windows (fraction of the picture).
 */
export function makeVerticalShort(p: EdProject, cx = 0.5): EdProject {
  const items = p.tl.items.map((it) => {
    if (it.kind !== "video" && it.kind !== "image") return it;
    const nw = it.width || 1920;
    const nh = it.height || 1080;
    const crop = isVerticalWindow(it.pic?.crop, nw, nh) ? it.pic!.crop! : verticalWindow(nw, nh, cx);
    // The window is exactly the frame's shape: it fits edge to edge, centred, at full size.
    return { ...it, pic: { ...it.pic, crop, fill: false, scale: 1, scaleY: undefined, cx: 0.5, cy: 0.5, angle: 0 } };
  });
  return { ...p, size: { w: SHORT_FRAME.w, h: SHORT_FRAME.h }, tl: { ...p.tl, items }, bg: p.bg ?? { kind: "black" } };
}

/** The edit is a vertical short already (1080x1920 and its main picture has a 9:16 window). */
export function isVerticalShort(p: EdProject): boolean {
  if (p.size === "auto" || p.size.w !== SHORT_FRAME.w || p.size.h !== SHORT_FRAME.h) return false;
  const m = mainPicture(p);
  return !!m && isVerticalWindow(m.pic?.crop, m.width || 1920, m.height || 1080);
}
