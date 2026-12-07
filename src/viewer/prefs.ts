/**
 * The viewer's own small settings (kept in the browser store: they belong to the
 * viewer, not to a recording profile) and its recent files. Settings → App → Viewer
 * and the viewer's menus edit the same values; a change reaches every open viewer.
 */
import { useEffect, useState } from "react";
import { DEFAULT_SHOT_NAME } from "./shotName";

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
  /** Hand mode (the wheel zooms, a drag moves the picture) is on whenever a viewer opens, until you turn it off in that session. */
  handAlways: boolean;
  /** The plain wheel over a paused, unzoomed clip steps frames (else it zooms, as on a picture). */
  pausedWheel: "frames" | "zoom";
  /** The wheel over the seek bar: up goes later (mpv's way) instead of down (a timeline's way, the default). */
  /** Wheel up goes forward (later), wheel down back: frames on the paused picture, time on the bar and the wave, the animation bar (user, 2026-12-06: "scroll up should scroll video forward not backwards"). Off: down goes forward. */
  wheelUpForward: boolean;
  /**
   * Pre-render: the video decoded ahead into memory so frame steps and scrubbing are instant.
   * By itself: never ("off"), around the playhead once you step or scrub a frame ("step", the default),
   * or around every pause ("paused"). Never while playing, never before the first frame.
   */
  prerender: PrerenderMode;
  /** Memory pre-render may use, in MB (a fixed size, never a share of the free memory). */
  prerenderMB: number;
  /** Seconds on each side of the playhead pre-render covers by itself. */
  prerenderSpan: number;
  /** The next file in the list gets its start read ahead (its first frame shows at once). */
  preloadNext: boolean;
  /** Long or big files (over 3 hours or 4 GB) read their sound wave only while paused, so it never competes with playback. */
  waveBig: "paused" | "always" | "off";
  /** The faint peak outline behind the wave's body (the loudest peaks that stick out of it). */
  waveOutline: boolean;
  /** The floating bars (full screen, clean view) hide after this many seconds without a mouse move; 0 = they stay. */
  barsDelay: number;
  /** Only the screen's top and bottom edge bring the bars back (a mouse move does not). */
  barsEdgeOnly: boolean;
  /** Touching the top or bottom edge brings that bar back, even when everything is hidden by mouse rest. */
  barsEdge: boolean;
  /** A paused clip keeps its bars (else they hide while paused too, so a paused frame is clean). */
  barsKeepPaused: boolean;
  /** The mouse pointer hides together with the bars. */
  hideCursor: boolean;
  /** The bars float over the picture in a window too (not only in full screen and clean view). */
  floatBars: boolean;
  /** Animated pictures (GIF, WebP, APNG) play when they open. */
  animAutoplay: boolean;
  /** A video plays as sound only (the wave or a visualizer instead of the picture). */
  audioOnly: boolean;
  /** What a sound shows while it plays: its wave, or a live picture of the sound. */
  visualizer: "off" | "bars" | "wave" | "circle";
  /** How a saved frame is named (tokens in braces: see shotName.ts). */
  shotName: string;
  /** Clean view (the bars float) remembered per kind: pictures and videos each keep their own choice. */
  cleanPicture: boolean;
  cleanVideo: boolean;
  /** Sound fades in at the start and out at the end of a track, in ms (0 = off). */
  fadeMs: number;
  /** The next sound file starts this many ms before the end of this one (0 = off). */
  crossfadeMs: number;
  /** ReplayGain from the file's tags: even loudness between songs. */
  replayGain: "off" | "track" | "album";
  /** Added to the ReplayGain level, in dB. */
  rgPreamp: number;
  /** The loudest the volume control goes (%); 100 % stays in the middle of its travel. */
  volMax: 200 | 400 | 800;
  /** Leaving the viewer's tab: a video or sound keeps playing (default) or pauses. */
  leaveTab: "play" | "pause";
  /** The viewer's side list asks before opening a file it cannot show in another app (programs always ask). */
  askOther: boolean;
}

export type PrerenderMode = "off" | "step" | "paused";
/** The memory sizes offered for pre-render (MB); a typed size from 64 to 4096 is kept too. */
export const PRERENDER_MB = [256, 512, 1024, 2048];
export const PRERENDER_MODES: { value: PrerenderMode; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "step", label: "When I step or scrub" },
  { value: "paused", label: "Whenever paused" },
];

export const DEFAULT_PREFS: ViewerPrefs = { autoplay: true, keepPitch: true, remaining: false, keepAwake: true, afterDelete: "next", wave: true, barMarkers: true, frameNo: false, handAlways: false, pausedWheel: "frames", wheelUpForward: true, prerender: "step", prerenderMB: 256, prerenderSpan: 5, preloadNext: true, waveBig: "paused", waveOutline: true, barsDelay: 2, barsEdgeOnly: false, barsEdge: true, barsKeepPaused: false, hideCursor: true, floatBars: false, animAutoplay: true, audioOnly: false, visualizer: "off", shotName: DEFAULT_SHOT_NAME, cleanPicture: false, cleanVideo: false, fadeMs: 0, crossfadeMs: 0, replayGain: "off", rgPreamp: 0, volMax: 800, leaveTab: "play", askOther: true };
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

/** Settings saved before 2026-12-01 had `framesAuto` (frames around every pause) and `framesMB` (0 = 40 % of the free memory). */
type Saved = Partial<ViewerPrefs> & { framesAuto?: boolean; framesMB?: number };
export function prerenderOf(o: Saved): PrerenderMode {
  if (o.prerender === "off" || o.prerender === "step" || o.prerender === "paused") return o.prerender;
  // The old "around every pause" (on by default) becomes the new default; off stays off.
  return o.framesAuto === false ? "off" : "step";
}
export function prerenderMBOf(o: Saved): number {
  const clamp = (n: number) => Math.max(64, Math.min(4096, Math.round(n)));
  if (typeof o.prerenderMB === "number" && Number.isFinite(o.prerenderMB)) return clamp(o.prerenderMB);
  // A size the user typed is kept; the old Auto (0) becomes the fixed default.
  if (typeof o.framesMB === "number" && Number.isFinite(o.framesMB) && o.framesMB >= 64) return clamp(o.framesMB);
  return DEFAULT_PREFS.prerenderMB;
}

export function readPrefs(store: Store | null = ls()): ViewerPrefs {
  try {
    const o = JSON.parse(store?.getItem(KEY) ?? "null") as Saved | null;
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
        handAlways: o.handAlways === true,
        pausedWheel: o.pausedWheel === "zoom" ? "zoom" : "frames",
        // A new key: the old "wheel up seeks later" (bar only, off by default) no longer decides it.
        wheelUpForward: o.wheelUpForward !== false,
        prerender: prerenderOf(o),
        prerenderMB: prerenderMBOf(o),
        prerenderSpan: typeof o.prerenderSpan === "number" && Number.isFinite(o.prerenderSpan) ? Math.max(1, Math.min(60, Math.round(o.prerenderSpan))) : DEFAULT_PREFS.prerenderSpan,
        preloadNext: o.preloadNext !== false,
        waveOutline: o.waveOutline !== false,
        waveBig: o.waveBig === "always" || o.waveBig === "off" ? o.waveBig : "paused",
        barsDelay: typeof o.barsDelay === "number" && o.barsDelay >= 0 ? Math.min(60, o.barsDelay) : DEFAULT_PREFS.barsDelay,
        barsEdgeOnly: o.barsEdgeOnly === true,
        barsEdge: o.barsEdge !== false,
        barsKeepPaused: o.barsKeepPaused === true,
        hideCursor: o.hideCursor !== false,
        floatBars: o.floatBars === true,
        animAutoplay: o.animAutoplay !== false,
        audioOnly: o.audioOnly === true,
        visualizer: o.visualizer === "bars" || o.visualizer === "wave" || o.visualizer === "circle" ? o.visualizer : "off",
        shotName: typeof o.shotName === "string" && o.shotName.trim() ? o.shotName.slice(0, 120) : DEFAULT_SHOT_NAME,
        cleanPicture: o.cleanPicture === true,
        cleanVideo: o.cleanVideo === true,
        fadeMs: typeof o.fadeMs === "number" ? Math.max(0, Math.min(5000, Math.round(o.fadeMs))) : 0,
        crossfadeMs: typeof o.crossfadeMs === "number" ? Math.max(0, Math.min(12000, Math.round(o.crossfadeMs))) : 0,
        replayGain: o.replayGain === "track" || o.replayGain === "album" ? o.replayGain : "off",
        rgPreamp: typeof o.rgPreamp === "number" && Number.isFinite(o.rgPreamp) ? Math.max(-15, Math.min(15, o.rgPreamp)) : 0,
        volMax: o.volMax === 200 || o.volMax === 400 ? o.volMax : 800,
        leaveTab: o.leaveTab === "pause" ? "pause" : "play",
        askOther: o.askOther !== false,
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
