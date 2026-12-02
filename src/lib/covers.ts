/**
 * Cover frames: the picture a clip shows on its card (Medal's "Thumbnail"). The
 * user picks a frame in the viewer ("Use this frame as the cover"); it is kept
 * as a time per file in the app's own storage (the clip is never changed) and
 * every card, tile and row asks `thumbFor`, which decodes at that time.
 * A clip without a cover keeps the app's own pick (the frame near its start).
 */
import type { ClipMetadata } from "./types";

const KEY = "lastshot.covers";
const MAX = 3000;
const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();

let map: Map<string, number> | null = null;
const read = (): Map<string, number> => {
  if (map) return map;
  map = new Map();
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) if (typeof v === "number" && Number.isFinite(v) && v >= 0) map.set(k, v);
  } catch {
    /* no storage */
  }
  return map;
};
const save = () => {
  try {
    const m = read();
    while (m.size > MAX) m.delete(m.keys().next().value as string);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(m)));
  } catch {
    /* no storage */
  }
};

/** The cover time (seconds) of a file, or undefined. */
export const coverOf = (path: string): number | undefined => read().get(norm(path));

export function setCover(path: string, seconds: number): void {
  map = null; // another window may have saved covers since: start from what is saved
  read().set(norm(path), Math.max(0, Math.round(seconds * 100) / 100));
  save();
}

export function clearCover(path: string): void {
  map = null;
  if (read().delete(norm(path))) save();
}

/** A clip as the library shows it: with a cover, the backend's first-frame picture steps aside (the cover is decoded on demand). */
export const withCover = (c: ClipMetadata): ClipMetadata => (c.thumbnail && coverOf(c.path) !== undefined ? { ...c, thumbnail: null } : c);

// Another window set or cleared a cover: read the saved ones again.
try {
  if (typeof window !== "undefined") window.addEventListener("storage", (e) => { if (e.key === KEY || e.key === null) map = null; });
} catch {
  /* no window */
}

/** For tests. */
export const _resetCovers = () => {
  map = null;
};
