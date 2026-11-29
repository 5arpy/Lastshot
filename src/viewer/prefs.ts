/**
 * The viewer's own small settings (kept in the browser store: they belong to the
 * viewer, not to a recording profile) and its recent files. Settings → App → Viewer
 * and the viewer's menus edit the same values; a change reaches every open viewer.
 */
import { useEffect, useState } from "react";

export interface ViewerPrefs {
  /** A file starts playing as soon as it opens. */
  autoplay: boolean;
  /** Speed changes keep the pitch (no chipmunk voices). */
  keepPitch: boolean;
  /** The time label counts down ("-1:23") instead of showing the total. */
  remaining: boolean;
  /** The screen does not sleep while a video plays. */
  keepAwake: boolean;
  /** After Delete: show the next file (default) or close the viewer. */
  afterDelete: "next" | "close";
  /** The seek bar shows the sound as a wave (the played part in colour). */
  wave: boolean;
  /** The clip's markers on the seek bar. */
  barMarkers: boolean;
  /** The hover label on the seek bar adds the frame number. */
  frameNo: boolean;
  /** The plain wheel over a paused, unzoomed clip steps frames (else it zooms, as on a picture). */
  pausedWheel: "frames" | "zoom";
  /** The wheel over the seek bar: up goes later (mpv's way) instead of down (a timeline's way, the default). */
  wheelUpLater: boolean;
  /** Paused: the frames around the playhead are prepared by themselves (smooth , and . at once). */
  framesAuto: boolean;
  /** Memory the prepared frames may use, in MB. */
  framesMB: number;
}

export const DEFAULT_PREFS: ViewerPrefs = { autoplay: true, keepPitch: true, remaining: false, keepAwake: true, afterDelete: "next", wave: true, barMarkers: true, frameNo: false, pausedWheel: "frames", wheelUpLater: false, framesAuto: true, framesMB: 0 };
const KEY = "lastshot.viewer.prefs";
const RECENT_KEY = "lastshot.viewer.recent";
const EVENT = "lastshot-viewer-prefs";
const MAX_RECENT = 12;

type Store = Pick<Storage, "getItem" | "setItem">;
const ls = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

export function readPrefs(store: Store | null = ls()): ViewerPrefs {
  try {
    const o = JSON.parse(store?.getItem(KEY) ?? "null") as Partial<ViewerPrefs> | null;
    if (o && typeof o === "object") {
      return {
        autoplay: o.autoplay !== false,
        keepPitch: o.keepPitch !== false,
        remaining: o.remaining === true,
        keepAwake: o.keepAwake !== false,
        afterDelete: o.afterDelete === "close" ? "close" : "next",
        wave: o.wave !== false,
        barMarkers: o.barMarkers !== false,
        frameNo: o.frameNo === true,
        pausedWheel: o.pausedWheel === "zoom" ? "zoom" : "frames",
        wheelUpLater: o.wheelUpLater === true,
        framesAuto: o.framesAuto !== false,
        // 0 = Auto (from the free memory).
        framesMB: typeof o.framesMB === "number" && (o.framesMB === 0 || o.framesMB >= 128) ? Math.min(16384, Math.round(o.framesMB)) : DEFAULT_PREFS.framesMB,
      };
    }
  } catch {
    /* none saved */
  }
  return { ...DEFAULT_PREFS };
}

export function writePrefs(patch: Partial<ViewerPrefs>, store: Store | null = ls()): ViewerPrefs {
  const next = { ...readPrefs(store), ...patch };
  try {
    store?.setItem(KEY, JSON.stringify(next));
  } catch {
    /* a convenience */
  }
  notifyPrefs();
  return next;
}

/** Tells every open viewer and the Settings page that a viewer setting changed. */
export function notifyPrefs(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
}

/** The prefs, kept fresh when anything changes them. */
export function useViewerPrefs(): [ViewerPrefs, (p: Partial<ViewerPrefs>) => void] {
  const [prefs, setPrefs] = useState(readPrefs);
  useEffect(() => {
    const on = () => setPrefs(readPrefs());
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return [prefs, (p) => setPrefs(writePrefs(p))];
}

/** Subscribes to any viewer-setting change (for settings kept elsewhere, like the resume mode). */
export function onPrefsChange(f: () => void): () => void {
  window.addEventListener(EVENT, f);
  return () => window.removeEventListener(EVENT, f);
}

// ------------------------------------------------------------------ recent files

export function readRecent(store: Store | null = ls()): string[] {
  try {
    const o = JSON.parse(store?.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(o) ? o.filter((x) => typeof x === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

/** Puts `path` at the top of the recent list (once; the newest first). */
export function pushRecent(path: string, store: Store | null = ls()): string[] {
  const next = [path, ...readRecent(store).filter((p) => p.toLowerCase() !== path.toLowerCase())].slice(0, MAX_RECENT);
  try {
    store?.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* a convenience */
  }
  return next;
}

export function clearRecent(store: Store | null = ls()): void {
  try {
    store?.setItem(RECENT_KEY, "[]");
  } catch {
    /* none */
  }
}
