/**
 * Live pop-out of a screen part: the frame side's pure helpers (the packet the
 * native capture sends, the cost it shows, where drawings sit over the zoomed
 * picture). The capture itself is src-tauri/src/live_view.rs.
 */
import type { Shape } from "../annotate/shapes";
import type { Size, View } from "../viewer/math";
import { frames, inApp, type Frame } from "./frames";

export const FPS_CHOICES = [5, 10, 15, 30, 60] as const;
export const DEFAULT_FPS = 30;
export const HEADER = 16;
const MAGIC = 0x3157564c;

/** A part of the screen, desktop pixels. */
export interface LiveRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What a live frame remembers (stored in `Frame.view`). */
export interface LiveViewState {
  region?: LiveRegion;
  fps?: number;
  v?: View | null;
  st?: Size | null;
  fit?: boolean;
  /** Drawings, in the part's own pixels (they stay on the same spot of the picture). */
  shapes?: Shape[];
  frozen?: boolean;
  /** The frame shows in recordings and the replay (off by default: it is kept out of them). */
  showRec?: boolean;
}

export interface Packet {
  w: number;
  h: number;
  seq: number;
}

/** Reads the 16-byte header of a native frame; null when it is not a whole one. */
export function parsePacket(buf: ArrayBuffer): Packet | null {
  if (buf.byteLength < HEADER) return null;
  const d = new DataView(buf);
  if (d.getUint32(0, true) !== MAGIC) return null;
  const w = d.getUint32(4, true);
  const h = d.getUint32(8, true);
  if (w < 1 || h < 1 || buf.byteLength - HEADER !== w * h * 4) return null;
  return { w, h, seq: d.getUint32(12, true) };
}

/** What the native side sends: a picture, or a note (the part moved, the screen is gone) or an error that ended the view. */
export type LiveMessage = ({ kind: "frame" } & Packet) | { kind: "note" | "error"; text: string };

export function parseMessage(m: unknown): LiveMessage | null {
  if (m instanceof ArrayBuffer) {
    const p = parsePacket(m);
    return p ? { kind: "frame", ...p } : null;
  }
  if (m && typeof m === "object" && "kind" in m && "text" in m) {
    const o = m as { kind: unknown; text: unknown };
    if ((o.kind === "note" || o.kind === "error") && typeof o.text === "string") return { kind: o.kind, text: o.text };
  }
  return null;
}

/** The device pixels the part covers at this zoom (what the native readback is scaled down to, never up). */
export function displaySize(partW: number, partH: number, scale: number, dpr: number): { w: number; h: number } {
  const k = Math.max(0, scale) * Math.max(0.1, dpr);
  return { w: Math.max(1, Math.ceil(partW * k)), h: Math.max(1, Math.ceil(partH * k)) };
}

export const clampFps = (f: number): number => Math.min(60, Math.max(1, Math.round(f) || DEFAULT_FPS));

/** Pixels the part sends per second at most (a still screen sends nothing). */
export const bytesPerSecond = (w: number, h: number, fps: number): number => w * h * 4 * clampFps(fps);

/** What the frame rate costs, in plain words (shown next to the choice). */
export function costNote(w: number, h: number, fps: number): string {
  const mb = bytesPerSecond(w, h, fps) / 1_000_000;
  const n = mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10;
  return `Up to ${n} MB/s of picture while the picture changes; nothing while it is still, frozen, hidden or minimised`;
}

/** The newest frames per second, from the times (ms) frames were painted. */
export function measuredFps(times: number[], now: number, windowMs = 1000): number {
  const from = now - windowMs;
  let n = 0;
  for (const t of times) if (t > from && t <= now) n++;
  return Math.round((n * 1000) / windowMs);
}

/** The drawing layer's placement over a viewer whose picture is at `view` (no turn: a live view never turns). */
export function layerView(view: View, content: Size): { scale: number; ox: number; oy: number } {
  return { scale: view.scale, ox: view.x - (content.w * view.scale) / 2, oy: view.y - (content.h * view.scale) / 2 };
}

/** The part the snip picked, in desktop pixels: the snip window's origin plus the area in it. */
export function regionOf(origin: { x: number; y: number }, area: { x: number; y: number; w: number; h: number }): LiveRegion {
  return { x: Math.round(origin.x + area.x), y: Math.round(origin.y + area.y), w: Math.max(1, Math.round(area.w)), h: Math.max(1, Math.round(area.h)) };
}

/** Opens a live frame for `region` (it starts mirroring at once), sized to the part that really is mirrored (cut to its monitor). */
export async function popOutLive(region: LiveRegion, title = "Live view", fps = DEFAULT_FPS): Promise<Frame> {
  let r = region;
  if (inApp()) {
    const c = await window.__TAURI__!.core.invoke<[number, number, number, number]>("live_clip_region", { x: region.x, y: region.y, w: region.w, h: region.h });
    r = { x: c[0], y: c[1], w: c[2], h: c[3] };
  }
  const view: LiveViewState = { region: r, fps };
  return frames.open({ kind: "live", title, width: r.w, height: r.h, view });
}
