/**
 * The object clipboard, shared by every window that marks up a picture (the
 * snip, the viewer's picture editor in any window, later Notes): copy arrows
 * and callouts from one picture, paste them on another at the same place.
 *
 * The objects are kept in localStorage (every Lastshot window shares it); the
 * system clipboard gets a short marker as text, plus a picture of the objects,
 * so it always says what was copied last: copying anything else afterwards
 * (a picture, some text) wins, and a paste into a chat gets the picture.
 */
import { cleanShapes } from "./scene";
import { type Shape, bounds, cloneShapes, corners, drawnBounds, IS_LINE, linePath } from "./shapes";
import { drawShape } from "./draw";

const KEY = "lastshot.markup.clip";
const MARK = "lastshot-markup:";

interface Stored {
  stamp: string;
  shapes: Shape[];
}

/** The objects' outer box (what they cover). */
export function shapesBox(list: Shape[]): { x: number; y: number; w: number; h: number } {
  return bounds(list.flatMap((s) => (IS_LINE(s.kind) && s.pts ? linePath(s) : corners(s))));
}

/** A picture of the objects alone (on transparent), for apps that take pictures. */
function picture(list: Shape[]): HTMLCanvasElement | null {
  if (typeof document === "undefined" || !list.length) return null;
  const bs = list.map(drawnBounds);
  const x0 = Math.floor(Math.min(...bs.map((b) => b.x)));
  const y0 = Math.floor(Math.min(...bs.map((b) => b.y)));
  const x1 = Math.ceil(Math.max(...bs.map((b) => b.x + b.w)));
  const y1 = Math.ceil(Math.max(...bs.map((b) => b.y + b.h)));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 1 || h < 1 || w * h > 4096 * 4096) return null;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  g.translate(-x0, -y0);
  // Blur, pixelate and magnifiers need the picture under them: left out of the picture of the objects.
  for (const s of list) if (!["blur", "pixelate", "magnifier", "spotlight"].includes(s.kind)) drawShape(g, s);
  return c;
}

/** Copies objects (one stamp per copy). Returns false when nothing could be kept. */
export async function copyShapes(list: Shape[]): Promise<boolean> {
  if (!list.length) return false;
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  try {
    localStorage.setItem(KEY, JSON.stringify({ stamp, shapes: list } satisfies Stored));
  } catch {
    return false;
  }
  const text = `${MARK}${stamp}`;
  try {
    const pic = picture(list);
    const blob = pic ? await new Promise<Blob | null>((res) => pic.toBlob(res, "image/png")) : null;
    const CI = (window as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
    if (blob && CI && navigator.clipboard?.write) {
      await navigator.clipboard.write([new CI({ "text/plain": new Blob([text], { type: "text/plain" }), "image/png": blob })]);
    } else await navigator.clipboard?.writeText(text);
  } catch {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      /* the app's own paste still finds them by the stored copy */
    }
  }
  return true;
}

/** The stored copy when `text` (the clipboard's text) is its marker; null otherwise. */
export function storedFor(text: string | null | undefined): Shape[] | null {
  if (!text || !text.startsWith(MARK)) return null;
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Stored | null;
    if (!v || v.stamp !== text.slice(MARK.length).trim()) return null;
    const list = cleanShapes(v.shapes);
    return list.length ? list : null;
  } catch {
    return null;
  }
}

/**
 * Objects to paste: fresh ids (ties and groups inside kept), at the same
 * place when that is inside the picture, else moved so they fit; `at` (the
 * pointer, content px) centres them there instead. A second paste of the
 * same copy steps 16 px so it does not land exactly on the first.
 */
export function placePaste(list: Shape[], frame: { w: number; h: number }, existing: Shape[], at?: [number, number] | null): Shape[] {
  const b = shapesBox(list);
  let dx = 0;
  let dy = 0;
  if (at) {
    dx = at[0] - (b.x + b.w / 2);
    dy = at[1] - (b.y + b.h / 2);
  } else {
    if (b.x + b.w > frame.w) dx = frame.w - (b.x + b.w);
    if (b.y + b.h > frame.h) dy = frame.h - (b.y + b.h);
    if (b.x + dx < 0) dx = -b.x;
    if (b.y + dy < 0) dy = -b.y;
    // Pasting onto the same spot as an existing copy: step it.
    const same = (s: Shape) => existing.some((e) => e.kind === s.kind && Math.abs(e.x - (s.x + dx)) < 1 && Math.abs(e.y - (s.y + dy)) < 1);
    for (let k = 0; k < 20 && list.some(same); k++) {
      dx += 16;
      dy += 16;
    }
  }
  return cloneShapes(list, dx, dy);
}
