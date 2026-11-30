/**
 * The clip viewer: a tab (or a window of its own) made for watching a clip,
 * with a quick cut and the usual quick actions. Opening a clip anywhere in
 * Lastshot lands here (the editor is one click away, never forced).
 *
 * - Watching: Space / K play, J L speed, , . frame step, arrows 5 s
 *   (Shift: 1 s), Up / Down volume, M mute, A / B loop, F or double-click
 *   full screen, H clean view (bars float and hide when the mouse rests),
 *   PageUp / PageDown the previous / next clip in the Clips order. A plain
 *   drag on the picture never moves anything (a click plays / pauses):
 *   Ctrl+drag or Z+drag zooms, Alt+drag or the middle button pans,
 *   Shift+drag steps frames, Q turns on scrub mode (a drag sweeps).
 * - Scrub bar with a picture preview under the pointer, the in–out range,
 *   the A–B loop and the clip's markers.
 * - Cut: I / O set in and out; the part can be copied, saved as a new clip
 *   (lossless), shared under the size limit, or removed (the rest is
 *   saved as a new clip).
 * - Quick actions: Copy (Ctrl+C), Share for Discord, Send to editor (adds
 *   to the editor's media bin), Open in editor (a new project), star,
 *   rename, show in folder, pop out as a frame, frame to PNG, delete.
 * Every long action runs as an app-wide job, so leaving the tab never stops it.
 */
import { StatusPill } from "../components/Popup";
import SoundBadge from "../components/SoundBadge";
import ErrorCard from "../components/ErrorCard";
import { errText, explainError, type ErrKind } from "../lib/errors";
import { frameDragTime, scrubFactor, scrubSeek, sweepTime } from "../lib/scrub";
import { LISTED, PICTURE, SOUND, VIEWABLE } from "./viewable";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Viewer, { DEFAULT_SETTINGS, type ViewerApi, type ViewerSettings } from "./Viewer";
import { assetUrl, lastshot } from "../lib/bridge";
import { dblHandler, useMediaDoubleClick } from "../lib/dblclick";
import { formatBytes, formatDuration } from "../lib/format";
import { runJob, JobCancelled, shrinkEvent } from "../lib/jobs";
import { keyHint, withKeys } from "../lib/shortcuts";
import { useShortcuts } from "../lib/useShortcuts";
import type { ClipMetadata } from "../lib/types";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";
import PermanentDelete from "../components/PermanentDelete";
import { describeDelete } from "../lib/permDelete";
import { describeRecycle, recycleSafely } from "../lib/safeDelete";
import { cn } from "../utils/cn";
import { fs as files } from "../lib/files";
import { keyOf, useLibraryDelta, useWatchDir } from "../lib/libraryStore";

import { CLIPVIEW_SCOPE, ck } from "./clipKeys";
import { clock as plainClock, clockMs, parseClock } from "../lib/timefmt";
import PlaylistPanel from "./PlaylistPanel";
import { popOutCanvas } from "../popout/frames";
import SidePanel from "./SidePanel";
import { afterDeleteStep, keysElsewhere } from "./viewerGate";
import { modulePrefs, useModulePrefs } from "../fileview/prefs";
import { useQueue } from "./useQueue";
import { useSubtitles } from "./useSubtitles";
import { useResume } from "./useResume";
import { droppedPaths, dragHasFiles } from "../lib/files";
import { PLAYLIST_FILE, SUBTITLE_FILE, baseName, dirOf, parseInterval, type Repeat } from "./playlist";
import ControlsMenu, { type MenuSection } from "./ControlsMenu";
import { neighbourCue } from "./subs";
import { pushRecent, readRecent, useViewerPrefs } from "./prefs";
import { SPEEDS, nextSpeed } from "./math";
import { copyText, savePng, stampName, withoutSourceTs } from "./io";
import { RESUME_MIN_DURATION, type ResumeMode } from "./resume";
import { LOUD_PREROLL, cancelWave, loadWave, loudFrom, moveWave, nextLoud, waveNow, type Wave } from "./wave";
import WaveCanvas from "./WaveCanvas";
import { usePreparedFrames } from "./usePreparedFrames";
import { fmtMB, forgetIndex } from "./frameCache";
import { stepTime } from "./math";
import { wheelNotches } from "./wheel";
import { takeQueue } from "./handoff";
import { cacheThumbnail, getCachedThumbnail } from "../lib/thumbCache";
import { findMoved, movedPath, type Known } from "./identity";

/** Why a file would not play, in words: the codec case names the format and points to the Windows player. */
export function playError(code: number | undefined, path: string, size: number | undefined, sound: boolean): string {
  const ext = (/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? "").toUpperCase();
  if (size === 0) return "This file is empty (0 bytes), so there is nothing to play. A recording that was cut off can leave one.";
  if (code === 4) return `Lastshot's player cannot decode this ${ext || "file"} (its video format is not supported). The Windows player may open it.`;
  if (code === 3) return "The file is damaged or cut short, so playback stopped.";
  if (code === 2) return "The drive or network share stopped answering while the file was being read.";
  return sound
    ? "This file could not be played. Was it moved or deleted, or is it a format Lastshot cannot play?"
    : "This clip could not be played. Was it moved or deleted, still being written, or in a format Lastshot cannot play?";
}

const tip = (label: string, id: string) => withKeys(label, CLIPVIEW_SCOPE, id);

const kh = (id: string) => keyHint(CLIPVIEW_SCOPE, id);

/** What the viewer plays or shows (WebView2 can decode these). */
export { VIEWABLE };
/** File names in the order File Explorer sorts them ("clip 2" before "clip 10"). */
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

/** A plain drag on a paused picture: px of travel per frame (1 px is too twitchy to stop on a frame). */
const DRAG_PX_PER_FRAME = 2;

/** m:ss, or m:ss.mmm when `withMs` (paused, scrubbing). */
function clock(s: number, withMs = false, _fps = 60): string {
  return withMs ? clockMs(s) : plainClock(s);
}

function readVolume(): { v: number; muted: boolean } {
  try {
    const o = JSON.parse(localStorage.getItem("lastshot.viewer.volume") ?? "null");
    if (o && typeof o.v === "number") return { v: Math.max(0, Math.min(1, o.v)), muted: !!o.muted };
  } catch {
    /* none saved */
  }
  return { v: 1, muted: false };
}

export interface ClipViewerProps {
  tabId: string;
  path: string;
  active: boolean;
  /** The library (metadata, stars); a file outside it is read on its own. */
  clips: ClipMetadata[];
  /** The Clips tab's current order, for previous / next. */
  order: () => string[];
  /** Full screen of this window (the app hides its title bar). */
  fullscreen: boolean;
  onFullscreen: (on: boolean) => void;
  /** Shows another clip in this tab. */
  onPath: (path: string) => void;
  onToast: (tone: "ok" | "info" | "warn" | "err", title: string, body?: string, action?: undefined, more?: undefined, file?: string) => void;
  onShare: (clip: ClipMetadata, range?: { start: number; end: number }) => Promise<void> | void;
  onCopy: (clip: ClipMetadata) => Promise<void> | void;
  onToggleFavorite: (clip: ClipMetadata) => Promise<void> | void;
  onReveal: (path: string) => void;
  onPopOut?: (clip: ClipMetadata) => void;
  /** "add": into the editor's media bin; "open": a new project with it. */
  onEditor: (paths: string[], mode: "add" | "open") => void;
  onChanged: () => void;
  onNewWindow?: () => void;
  onClose: () => void;
  /** The side panel's Folder tab: the file manager on the file's folder (from the app, which owns the file actions). */
  browser?: (o: SideBrowserArgs) => ReactNode;
  /** Opened from Files in this tab: back to the folder (Esc, the Back button), its place kept. */
  onBack?: () => void;
  /** Where Back goes ("Files", a folder's name). */
  backLabel?: string;
}

export interface SideBrowserArgs {
  /** The file on show. */
  current: string;
  /** Its folder (where the list opens; it follows when the file changes folder). */
  dir: string;
  follow: boolean;
  onPlay: (path: string) => void;
  onQueue: (paths: string[], how: "next" | "add") => void;
  onLeave: () => void;
  /** The list is about to delete the file on show: let go of it; the returned function takes it back if it stays. */
  release: () => () => void;
  /** The list deleted the file on show (or its folder): move on as after the viewer's own Delete. */
  onGone: (path: string) => void;
  /** The list's order (the playlist follows it while it is the folder). */
  onOrder: (paths: string[]) => void;
  /** The list renamed or moved items ([from, to]): the viewer and the playlist follow. */
  onMoved: (pairs: [string, string][]) => void;
}

export default function ClipViewer(props: ClipViewerProps) {
  const { path, active, clips, fullscreen } = props;
  const [meta, setMeta] = useState<ClipMetadata | null>(() => clips.find((c) => c.path === path) ?? null);
  // Why the file is not showing, and what kind of failure (sets the card's fix buttons).
  const [missing, setMissing] = useState<{ text: string; kind: ErrKind } | null>(null);
  // A clip opened right after it was saved can still be being written:
  // load it again a few times before saying it can't be played.
  const [retry, setRetry] = useState(0);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [picture, setPicture] = useState<HTMLImageElement | null>(null);
  const isPicture = PICTURE.test(path);
  const isSound = SOUND.test(path);
  // Files from anywhere (Open with, the address bar): let the window read
  // this one first. Library files are readable already, so they start at once.
  const [readable, setReadable] = useState<string | null>(() => (clips.some((c) => c.path === path) ? path : null));
  useEffect(() => {
    if (readable === path) return;
    let alive = true;
    void lastshot
      .allowMedia([path])
      .catch(() => undefined)
      .then(() => alive && setReadable(path));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  const ready = readable === path;
  // The other files in this file's folder (for next / previous) when it is
  // not one of the library's clips.
  const [folder, setFolder] = useState<{ dir: string; list: string[] } | null>(null);
  const api = useRef<ViewerApi | null>(null);
  const [settings, setSettings] = useState<ViewerSettings>({ ...DEFAULT_SETTINGS });
  const dbl = useMediaDoubleClick();
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [dur, setDur] = useState(0);
  const [vol, setVol] = useState(readVolume);
  const [cut, setCut] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [clean, setClean] = useState(false);
  const [barsShown, setBarsShown] = useState(true);
  const [menu, setMenu] = useState<{ x: number; y: number; kind: "more" | "speed" | "pic" | "subs" | "open" } | null>(null);
  // The big menu (every control and its key) opens from its own button, above or below it.
  const [bigMenu, setBigMenu] = useState<{ right: number; top: number; bottom: number } | null>(null);
  // The view tools (zoom, turn, mirror, grid, colour, crop, compare...): hidden until asked for.
  const [tools, setTools] = useState(() => {
    try {
      return localStorage.getItem("lastshot.viewer.tools") === "1";
    } catch {
      return false;
    }
  });
  // Clean view / full screen: where the view tools bar goes (inside the floating top bars).
  const [toolsSlot, setToolsSlot] = useState<HTMLDivElement | null>(null);
  const [prefs, setPrefs] = useViewerPrefs();
  const [estFps, setEstFps] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [permDel, setPermDel] = useState(false);
  const [onTop, setOnTop] = useState(false);
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  // The sound wave (the seek bar, and big in the sound pane): read after the first frame, in the background.
  const [wave, setWave] = useState<Wave | null>(null);
  const [barW, setBarW] = useState(0);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  // While dragging to scrub: what the pointer is doing ("Frame 123 · 0:04.10", "Fine scrub ¼").
  const [scrubHud, setScrubHud] = useState<string | null>(null);
  // Scrub mode: a plain drag on the picture sweeps through the clip.
  const [scrubMode, setScrubMode] = useState(false);
  // The side panel (Folder / Playlist): open or not, remembered for every viewer.
  const sideP = useModulePrefs().side;
  // A narrow viewer starts without it (it would cover the picture); P or the button floats it over.
  const [narrow, setNarrow] = useState(false);
  const [peek, setPeek] = useState(false);
  const narrowRef = useRef(false);
  narrowRef.current = narrow;
  const panel = narrow ? peek : sideP.open;
  const setPanel = useCallback((v: boolean | ((o: boolean) => boolean)) => {
    if (narrowRef.current) return setPeek((o) => (typeof v === "function" ? v(o) : v));
    const cur = modulePrefs.get().side.open;
    modulePrefs.setSide({ open: typeof v === "function" ? v(cur) : v });
  }, []);
  // This viewer is still on screen (async deletes must not act after it closed).
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // (Named apart: some effects below have an `alive` of their own.)
  const viewerAlive = alive;
  const pathNow = useRef(path);
  pathNow.current = path;
  // The file on show's identity (read lazily, once per file) and its folder's last listing.
  const known = useRef<Known | null>(null);
  const folderSeen = useRef<{ dir: string; list: string[]; facts: Map<string, { size: number; modifiedMs: number }> } | null>(null);
  // A file that got a new path while on show: the new element starts where the old one was.
  const carry = useRef<{ path: string; t: number; play: boolean; cut: { a: number | null; b: number | null }; ab: ViewerSettings["ab"]; crop: ViewerSettings["crop"] } | null>(null);
  // The side list's order of the folder on show: the playlist follows it.
  const [sideOrder, setSideOrder] = useState<{ dir: string; list: string[] } | null>(null);
  const [paneH, setPaneH] = useState(500);
  const [buffered, setBuffered] = useState<[number, number][]>([]);
  const [editTime, setEditTime] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const [slideshow, setSlideshow] = useState<{ on: boolean; interval: number }>(() => {
    try {
      const o = JSON.parse(localStorage.getItem("lastshot.viewer.slideshow") ?? "null");
      if (o && typeof o.interval === "number") return { on: false, interval: o.interval };
    } catch {
      /* none */
    }
    return { on: false, interval: 5 };
  });
  const paneRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const thumbCanvas = useRef<HTMLCanvasElement | null>(null);
  const thumbVideo = useRef<HTMLVideoElement | null>(null);
  const idleTimer = useRef(0);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const bigFillRef = useRef<HTMLDivElement | null>(null);
  const floating = clean || fullscreen;
  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setPaneH(el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // The seek bar's width (the played part of the wave is drawn at the bar's full width and clipped).
  // The bar re-mounts when the bars float (full screen, clean view), so it is watched from its ref.
  const barRO = useRef<ResizeObserver | null>(null);
  const barRef = useCallback((el: HTMLDivElement | null) => {
    scrubRef.current = el;
    barRO.current?.disconnect();
    barRO.current = null;
    if (!el) return;
    const ro = new ResizeObserver(() => setBarW(el.clientWidth));
    ro.observe(el);
    barRO.current = ro;
    setBarW(el.clientWidth);
  }, []);
  useEffect(() => () => barRO.current?.disconnect(), []);
  // The same for the big wave of a song.
  const [bigW, setBigW] = useState(0);
  const bigRO = useRef<ResizeObserver | null>(null);
  const bigWaveRef = useCallback((el: HTMLDivElement | null) => {
    bigRO.current?.disconnect();
    bigRO.current = null;
    if (!el) return;
    const ro = new ResizeObserver(() => setBigW(el.clientWidth));
    ro.observe(el);
    bigRO.current = ro;
    setBigW(el.clientWidth);
  }, []);
  useEffect(() => () => bigRO.current?.disconnect(), []);
  // The frame rate: the library's, else measured from the first frames, else 30 (never a silent 60).
  const fps = meta?.fps || estFps || 30;
  const fpsRef = useRef(fps);
  fpsRef.current = fps;

  // Metadata: from the library, else read from the file.
  useEffect(() => {
    const m = clips.find((c) => c.path === path);
    if (m) {
      setMeta(m);
      return;
    }
    // A picture or a song is not the video before it: its size and frame rate are not shown.
    setMeta(null);
    if (isPicture || isSound) return;
    let alive = true;
    lastshot
      .openVideoFile(path)
      .then((c) => alive && setMeta(c))
      // Gone: say so at once instead of retrying the player for seconds.
      .catch((e) => {
        if (!alive) return;
        // Not there, or its drive or share is gone: the card names it and its fix.
        const ex = explainError(e, { path });
        if (ex.kind === "missing" || ex.kind === "drive-gone" || ex.kind === "share-offline") setMissing({ text: ex.text, kind: ex.kind });
      });
    return () => {
      alive = false;
    };
  }, [path, clips, isPicture, isSound]);

  // New file: reset the cut and the loop, keep speed and volume. The same file under a new
  // name (a rename or move that was followed) keeps its cut, loop and crop.
  useEffect(() => {
    setMissing(null);
    setRetry(0);
    const c = carry.current;
    if (c && keyOf(c.path) === keyOf(path)) {
      setCut(c.cut);
      setSettings((s) => ({ ...s, ab: c.ab, crop: c.crop }));
      return;
    }
    setCut({ a: null, b: null });
    setSettings((s) => ({ ...s, ab: { a: null, b: null }, crop: null }));
    setTime(0);
    setDur(0);
  }, [path]);

  // A picture opens as a picture.
  useEffect(() => {
    if (!isPicture || !ready) {
      setPicture(null);
      return;
    }
    // Stepping through pictures quickly: a load that finishes after we moved on is ignored.
    let alive = true;
    const img = new Image();
    img.onload = () => alive && setPicture(img);
    img.onerror = () => alive && setMissing({ text: "This picture could not be opened. Was it moved or deleted, or is it a format Lastshot cannot show?", kind: "other" });
    img.src = assetUrl(path);
    return () => {
      alive = false;
      img.onload = null;
      img.onerror = null;
    };
    // `retry`: "Try again" loads the picture again.
  }, [path, isPicture, ready, retry]);

  const videoRef = useCallback((el: HTMLVideoElement | null) => setVideo(el), []);

  // Opening in stages (V5): the cached poster shows at once and stays until the first frame is
  // painted (no black flash); the hover-picture decoder and the next file's preload start only then.
  // Kept per path, so the render that switches clips already counts as "no first frame yet"
  // (no hover decoder or preload mounts and unmounts for one commit, no frame without a poster).
  const [firstFrameOf, setFirstFrameOf] = useState<string | null>(null);
  const firstFrame = firstFrameOf !== null && keyOf(firstFrameOf) === keyOf(path);
  useEffect(() => {
    if (!video) return;
    const mine = pathNow.current;
    const on = () => setFirstFrameOf(mine);
    if (video.readyState >= 2) on();
    video.addEventListener("loadeddata", on);
    return () => video.removeEventListener("loadeddata", on);
  }, [video]);
  // Over the picture only when the tools bar is not taking the top (the picture sits below it then).
  const poster = !isPicture && !isSound && !firstFrame && !(tools && !floating) ? getCachedThumbnail(path) : null;

  // The file id of the file on show (NTFS, ReFS), so a rename outside Lastshot is followed.
  useEffect(() => {
    if (!ready || isPicture === undefined) return;
    let dead = false;
    const t = window.setTimeout(() => {
      void files
        .fileIds([path])
        .then(([id]) => {
          if (dead) return;
          const f = folderSeen.current?.facts.get(keyOf(path));
          known.current = { path, id: id ?? null, size: f?.size ?? 0, modifiedMs: f?.modifiedMs ?? 0 };
        })
        .catch(() => undefined);
    }, 600);
    return () => {
      dead = true;
      window.clearTimeout(t);
    };
  }, [path, ready, isPicture]);
  // Carry the place and the play state over to the renamed file's new element.
  useEffect(() => {
    const c = carry.current;
    if (!video || !video.isConnected || !c || keyOf(c.path) !== keyOf(path)) return;
    const go = () => {
      carry.current = null;
      const d = Number.isFinite(video.duration) ? video.duration : c.t;
      video.currentTime = Math.min(c.t, d);
      if (c.play) void video.play().catch(() => undefined);
      else video.pause();
    };
    if (video.readyState >= 1) go();
    else video.addEventListener("loadedmetadata", go, { once: true });
    return () => video.removeEventListener("loadedmetadata", go);
  }, [video, path]);

  // The wave: stage 2 of opening (after the first frame is up), so it never slows the start.
  // Not while the clip is still being written (its wave would be cut short); the size is the version.
  // The version is the library's size (known at once); other files have none (one ask, not two
  // when their facts arrive later). Leaving the file takes a waiting or running read back.
  const libClip = clips.find((c) => c.path === path);
  const wantWave = !isPicture && (prefs.wave || isSound) && !libClip?.writing;
  const waveVer = libClip?.size_bytes;
  useEffect(() => {
    setWave(waveNow(path, waveVer));
    if (!wantWave || !ready || waveNow(path, waveVer)) return;
    let dead = false;
    let asked = false;
    const t = window.setTimeout(() => {
      asked = true;
      void loadWave(path, undefined, waveVer).then((w) => {
        asked = false;
        if (!dead) setWave(w === "none" ? null : w);
      });
    }, 400);
    return () => {
      dead = true;
      window.clearTimeout(t);
      if (asked) cancelWave(path, waveVer);
    };
  }, [path, wantWave, ready, waveVer]);

  useEffect(() => {
    if (!video) return;
    video.volume = vol.v;
    video.muted = vol.muted;
    try {
      localStorage.setItem("lastshot.viewer.volume", JSON.stringify(vol));
    } catch {
      /* private mode */
    }
  }, [video, vol]);

  useEffect(() => {
    if (!video) return;
    const upd = () => {
      // Stepping through prepared frames: the clock shows the frame on show, not the seek behind it.
      setTime(video.paused && frames.held.current !== null ? frames.held.current : video.currentTime);
      if (Number.isFinite(video.duration)) setDur(video.duration);
      const b: [number, number][] = [];
      for (let i = 0; i < video.buffered.length; i++) b.push([video.buffered.start(i), video.buffered.end(i)]);
      setBuffered((o) => (o.length === b.length && o.every((r, i) => r[0] === b[i][0] && r[1] === b[i][1]) ? o : b));
    };
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    let raf = 0;
    let lastSet = 0;
    // The playhead moves every frame by writing its style directly; React hears about the time
    // at most 8 times a second (labels, subtitles), not 60: the whole viewer no longer re-renders per frame.
    const tick = (now: number) => {
      const d = video.duration;
      if (Number.isFinite(d) && d > 0) {
        const p = `${(video.currentTime / d) * 100}%`;
        if (fillRef.current) fillRef.current.style.width = p;
        if (knobRef.current) knobRef.current.style.left = p;
        if (bigFillRef.current) bigFillRef.current.style.width = p;
      }
      if (now - lastSet > 125) {
        lastSet = now;
        upd();
      }
      raf = requestAnimationFrame(tick);
    };
    const start = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(tick);
    };
    video.addEventListener("loadedmetadata", upd);
    video.addEventListener("seeked", upd);
    video.addEventListener("progress", upd);
    video.addEventListener("timeupdate", upd);
    video.addEventListener("play", onPlay);
    video.addEventListener("play", start);
    const stop = () => {
      cancelAnimationFrame(raf);
      upd();
    };
    video.addEventListener("pause", onPause);
    video.addEventListener("pause", stop);
    video.addEventListener("ended", stop);
    // A file that cannot play sends no pause: the button would say Pause over the error card.
    video.addEventListener("error", onPause);
    video.addEventListener("error", stop);
    upd();
    return () => {
      cancelAnimationFrame(raf);
      video.removeEventListener("error", onPause);
      video.removeEventListener("error", stop);
      video.removeEventListener("pause", stop);
      video.removeEventListener("ended", stop);
      video.removeEventListener("loadedmetadata", upd);
      video.removeEventListener("seeked", upd);
      video.removeEventListener("progress", upd);
      video.removeEventListener("timeupdate", upd);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("play", start);
      video.removeEventListener("pause", onPause);
    };
  }, [video]);

  // Leaving the tab pauses (like a player in a background tab of Medal).
  useEffect(() => {
    if (!active && video && !video.paused) video.pause();
  }, [active, video]);

  // Play on open (muted autoplay is not needed: the user asked to watch).
  useEffect(() => {
    if (!video || !active || !prefs.autoplay) return;
    // A renamed file that was paused stays paused.
    const c = carry.current;
    if (c && keyOf(c.path) === keyOf(path) && !c.play) return;
    const go = () => void video.play().catch(() => undefined);
    if (video.readyState >= 2) go();
    else video.addEventListener("loadeddata", go, { once: true });
    return () => video.removeEventListener("loadeddata", go);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, path]);

  // Pitch follows the speed only when asked to.
  useEffect(() => {
    if (video) video.preservesPitch = prefs.keepPitch;
  }, [video, prefs.keepPitch]);

  // The screen stays awake while a video plays (a sound file does not need it).
  useEffect(() => {
    if (!playing || isSound || !prefs.keepAwake) return;
    type Lock = { release: () => Promise<void>; released?: boolean };
    let lock: Lock | null = null;
    let alive = true;
    let asking = false;
    const wl = (navigator as unknown as { wakeLock?: { request: (t: "screen") => Promise<Lock> } }).wakeLock;
    const take = () => {
      if (!alive || asking || (lock && !lock.released) || document.visibilityState !== "visible") return;
      asking = true;
      void wl?.request("screen").then((l) => (alive ? (lock = l) : void l.release())).catch(() => undefined).finally(() => (asking = false));
    };
    take();
    // The system lets go of the lock whenever the window is hidden (minimised, another tab); take it again on return.
    document.addEventListener("visibilitychange", take);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", take);
      void lock?.release().catch(() => undefined);
    };
  }, [playing, isSound, prefs.keepAwake]);

  // A file without a known frame rate: measure it from the first frames that are shown.
  useEffect(() => {
    setEstFps(null);
    const v = video as (HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, md: { mediaTime: number }) => void) => number; cancelVideoFrameCallback?: (id: number) => void }) | null;
    if (!v || meta?.fps || !v.requestVideoFrameCallback) return;
    let alive = true;
    let id = 0;
    let n = 0;
    let t0 = 0;
    const cb = (_now: number, md: { mediaTime: number }) => {
      if (!alive) return;
      if (n === 0) t0 = md.mediaTime;
      n++;
      if (n >= 12 && md.mediaTime > t0) {
        const f = (n - 1) / (md.mediaTime - t0);
        if (f >= 5 && f <= 240) setEstFps(Math.round(f * 100) / 100);
        return;
      }
      id = v.requestVideoFrameCallback!(cb);
    };
    id = v.requestVideoFrameCallback(cb);
    return () => {
      alive = false;
      v.cancelVideoFrameCallback?.(id);
    };
  }, [video, meta?.fps, path]);

  const sayTimer = useRef(0);
  const [statusAct, setStatusAct] = useState<{ label: string; run: () => void } | null>(null);
  /** A short message over the picture; with an action it stays longer and carries a button. */
  const say = useCallback((m: string, act?: { label: string; run: () => void }) => {
    setStatusMsg(m);
    setStatusAct(act ?? null);
    window.clearTimeout(sayTimer.current);
    sayTimer.current = window.setTimeout(() => setStatusMsg((x) => (x === m ? null : x)), act ? 7000 : 2600);
  }, []);
  useEffect(() => () => window.clearTimeout(sayTimer.current), []);

  // ------------------------------------------------------------ bars
  // The pointer is on the floating bars (the view tools among them): they stay while it is there.
  const holdBars = useRef(false);
  const poke = useCallback(() => {
    setBarsShown(true);
    window.clearTimeout(idleTimer.current);
    if (floating) idleTimer.current = window.setTimeout(() => !holdBars.current && setBarsShown(false), 2200);
  }, [floating]);
  useEffect(() => {
    setBarsShown(true);
    holdBars.current = false;
    if (floating) poke();
    return () => window.clearTimeout(idleTimer.current);
  }, [floating, poke]);

  // ------------------------------------------------------------ prepared frames
  // A part of the clip decoded once into pictures: , . and scrubbing inside it show the frame at
  // once instead of waiting for a seek (every player stutters there). Explicit (U, the bar button,
  // the menu) or a small window around a paused playhead by itself.
  const frames = usePreparedFrames({
    video: !isPicture && !isSound ? video : null,
    path,
    url: !isPicture && !isSound ? assetUrl(path) : "",
    fps,
    dur,
    active,
    seen: () => {
      const el = paneRef.current;
      const k = window.devicePixelRatio || 1;
      return { w: Math.round((el?.clientWidth || 1280) * k), h: Math.round((el?.clientHeight || 720) * k) };
    },
    auto: prefs.framesAuto,
    budgetMB: prefs.framesMB,
    fileVer: libClip ? `${libClip.size_bytes}:${libClip.created_unix_ms}:${libClip.duration_seconds}` : undefined,
  });
  const held = frames.held;
  // The picture changed size (window, Clean view, side panel): frames that are too small are made again.
  useEffect(() => {
    const el = paneRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => frames.resized());
    ro.observe(el);
    return () => ro.disconnect();
  }, [frames.resized]);
  // Zoomed in past the size the frames were made at: the video draws (sharper), and it is said once.
  useEffect(
    () =>
      frames.cache.onSmall(() => {
        if (frames.cache.status.explicit) say("Zoomed in past the prepared frames' size: the video draws them (steps may wait for the seek)");
      }),
    [frames.cache, say],
  );

  // ------------------------------------------------------------ transport
  const seek = useCallback(
    (t: number) => {
      if (!video) return;
      const d = Number.isFinite(video.duration) ? video.duration : dur;
      const to = Math.max(0, Math.min(d || 0, t));
      // Paused inside the prepared frames: that frame shows now, the video's seek follows.
      const inCache = video.paused && frames.cache.has(to);
      frames.hold(inCache ? to : null);
      if (inCache) frames.cache.focus(to);
      scrubSeek(video, to);
      time0.current = to;
      setTime(to);
      if (held.current !== null) api.current?.redraw();
    },
    [video, dur, frames.cache, frames.hold, held],
  );
  /** Frame steps (keys, wheel, buttons): from the prepared frames when they hold the next one. */
  const stepFrames = useCallback(
    (n: number) => {
      if (!video) return;
      video.pause();
      const cur = held.current ?? video.currentTime;
      const f = Math.max(1, fpsRef.current);
      const next = frames.cache.neighbour(cur, n);
      if (next !== null) {
        const to = next + 0.3 / f;
        if (frames.cache.has(to)) {
          frames.hold(to);
          frames.cache.focus(to);
          scrubSeek(video, to);
          time0.current = to;
          setTime(to);
          api.current?.redraw();
          return;
        }
      }
      frames.hold(null);
      const d = Number.isFinite(video.duration) ? video.duration : dur;
      video.currentTime = stepTime(cur, n, f, d || 0);
    },
    [video, dur, frames.cache, frames.hold, held],
  );
  const stillFrame = useCallback(
    (minW: number) => {
      if (!video) return null;
      const t = held.current ?? video.currentTime;
      // Compact frames are JPEGs: once the video's own seek has landed on the frame, its exact picture shows.
      if (frames.cache.lossy && !video.seeking && Math.abs(video.currentTime - t) < 0.5 / Math.max(1, fpsRef.current)) return null;
      return frames.cache.get(t, minW);
    },
    [video, frames.cache, held],
  );
  // A compact frame near the playhead became a picture: draw it if it is the one on show.
  useEffect(() => frames.cache.onHot(() => held.current !== null && api.current?.redraw()), [frames.cache, held]);
  /** The part to prepare: the in-out cut, else the A-B loop, else the whole clip. */
  const prepRange = (): { from: number; to: number; what: string } => {
    const d = dur || video?.duration || 0;
    if (cut.a !== null && cut.b !== null && Math.abs(cut.b - cut.a) > 0.05) return { from: Math.min(cut.a, cut.b), to: Math.max(cut.a, cut.b), what: "the in–out part" };
    const l = settings.ab;
    if (l.a !== null && l.b !== null && Math.abs(l.b - l.a) > 0.05) return { from: Math.min(l.a, l.b), to: Math.max(l.a, l.b), what: "the A–B loop" };
    return { from: 0, to: d, what: "the whole clip" };
  };
  const prepareFrames = (which?: "all" | "part") => {
    if (!video || !isVideo || isSound) return;
    const st = frames.cache.status;
    if (!which && st.explicit && st.state === "preparing") {
      frames.cancel();
      return say("Stopped preparing frames");
    }
    if (!which && st.explicit && st.state === "ready") {
      frames.clear();
      return say("Prepared frames freed");
    }
    const r = which === "all" ? { from: 0, to: dur || video.duration || 0, what: "the whole clip" } : prepRange();
    if (!(r.to > r.from)) return say("The clip's length is not known yet");
    frames.prepare({ from: r.from, to: r.to }, true);
    say(`Preparing frames for ${r.what}`);
  };
  const seekRef = useRef(seek);
  seekRef.current = seek;
  const toggle = useCallback(() => {
    if (!video) return;
    if (video.paused) {
      // Stepped through prepared frames: play from the frame on show, not from where the seek got to.
      if (held.current !== null && Math.abs(video.currentTime - held.current) > 1e-3) video.currentTime = held.current;
      if (video.ended) video.currentTime = 0;
      void video.play().catch(() => undefined);
    } else video.pause();
  }, [video, held]);
  /** The playing time right now (the `time` state is up to 125 ms old while playing); the frame on show when stepping. */
  const now = () => (video ? held.current ?? video.currentTime : time);
  const setSpeed = (s: number) => setSettings((x) => ({ ...x, speed: s }));
  const volBy = (d: number) => setVol((v) => ({ v: Math.max(0, Math.min(1, Math.round((v.v + d) * 20) / 20)), muted: false }));

  // ------------------------------------------------------------ clip list
  const orderFn = props.order;
  const siblings = useCallback((): string[] => {
    const dir = dirOf(path);
    // What the Folder tab shows, in its order (the list and the playlist agree).
    if (panel && sideOrder && sideOrder.dir.toLowerCase() === dir.toLowerCase() && sideOrder.list.includes(path)) return sideOrder.list;
    const o = orderFn();
    if (o.includes(path)) return o;
    const lib = clips
      .filter((c) => dirOf(c.path) === dir)
      .sort((a, b) => b.created_unix_ms - a.created_unix_ms)
      .map((c) => c.path);
    if (lib.includes(path)) return lib;
    // A file from anywhere: its folder, by name, like a photo viewer.
    return folder?.dir === dir ? folder.list : [];
  }, [orderFn, path, clips, folder, panel, sideOrder]);
  // A file from a folder outside the library plays on that folder's list:
  // the folder is watched while it is shown, and read again when it changes
  // (a file added, renamed or deleted there, here or in File Explorer).
  const [folderTick, setFolderTick] = useState(0);
  const lastTick = useRef(0);
  const folderDir = folder && folder.list.includes(path) ? folder.dir : null;
  useWatchDir(folderDir);
  useLibraryDelta((d) => {
    // A clip renamed or moved anywhere (here, in Files, in File Explorer): the slot, the place and play state stay.
    // This file was written again, removed or replaced: the frame index of its old bytes is dropped.
    if ([...d.added, ...d.changed].some((c) => keyOf(c.path) === keyOf(path)) || d.removed.some((x) => keyOf(x) === keyOf(path)) || d.renamed.some((r) => keyOf(r.from) === keyOf(path))) forgetIndex(path);
    if (d.renamed.length) followAll(d.renamed.map((r) => [r.from, r.clip.path] as [string, string]), true);
    if (folderDir && d.dirs.some((x) => keyOf(x) === keyOf(folderDir))) setFolderTick((t) => t + 1);
  });
  useEffect(() => {
    const dir = dirOf(path);
    const again = folderTick !== lastTick.current;
    lastTick.current = folderTick;
    if (!again && folder?.dir === dir && folder.list.includes(path)) return;
    if (props.order().includes(path) || clips.some((c) => c.path === path)) return;
    let alive = true;
    void files
      .listDir(dir)
      .then(withoutSourceTs)
      .then((l) => {
        if (!alive) return;
        const media = l.filter((e) => !e.dir && LISTED.test(e.name));
        const list = media.map((e) => e.path).sort((a, b) => byName(baseName(a), baseName(b)));
        const before = folderSeen.current;
        folderSeen.current = { dir, list, facts: new Map(media.map((e) => [keyOf(e.path), { size: e.size, modifiedMs: e.modifiedMs }])) };
        // The file on show left this folder: a file that appeared here may be it under a new name.
        if (again && before && keyOf(before.dir) === keyOf(dir) && before.list.some((x) => keyOf(x) === keyOf(path)) && !list.some((x) => keyOf(x) === keyOf(path))) {
          const was = before.list.map(keyOf);
          const appeared = media.filter((e) => !was.includes(keyOf(e.path)));
          const k = known.current && keyOf(known.current.path) === keyOf(path) ? known.current : null;
          const f = before.facts.get(keyOf(path));
          const me: Known = { path, id: k?.id ?? null, size: f?.size ?? 0, modifiedMs: f?.modifiedMs ?? 0 };
          if (appeared.length && appeared.length <= 64) {
            // Ids are asked even when ours is unknown: they tell whether this drive has ids (then no guessing by size).
            void files
              .fileIds(appeared.map((e) => e.path))
              .then((ids) => {
                const hit = findMoved(me, appeared.map((e, i) => ({ path: e.path, size: e.size, modifiedMs: e.modifiedMs, id: ids[i] ?? null })));
                if (hit && viewerAlive.current && keyOf(pathNow.current) === keyOf(path))
                  followRef.current(path, hit.path, hit.by === "id" ? `Renamed to “${baseName(hit.path)}”: carried on` : `Renamed? Now “${baseName(hit.path)}” (same size and date; this drive has no file ids)`);
              })
              .catch(() => undefined);
          }
        }
        setFolder({ dir, list });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, folderTick]);
  const base = useMemo(() => siblings(), [siblings]);
  const q = useQueue({ path, base, onPath: props.onPath, say, onToast: props.onToast });
  // Several files dropped on the tab bar arrive as this tab's own playlist.
  const replaceRef = useRef(q.replaceWith);
  replaceRef.current = q.replaceWith;
  useEffect(() => takeQueue(props.tabId, (list) => replaceRef.current(list)), [props.tabId]);
  const repeat: Repeat = settings.loopAll ? "one" : q.repeatAll ? "all" : "off";
  // The list becomes the user's own (added, reordered, a playlist opened): its tab shows, once.
  const wasFolderMode = useRef(q.folderMode);
  useEffect(() => {
    if (wasFolderMode.current && !q.folderMode) modulePrefs.setSide({ tab: "queue" });
    wasFolderMode.current = q.folderMode;
  }, [q.folderMode]);
  /** Next / previous in the queue. `auto`: the file ended on its own. Returns false when there is nothing there. */
  const step = useCallback(
    (d: 1 | -1, auto = false): boolean => {
      // Going back by hand cancels a waiting "stop after this one": the user is steering, not letting it run out.
      if (d < 0 && !auto) q.clearStopAfter();
      const n = q.neighbourOf(d, auto, repeat);
      if (n === null) {
        if (!q.items.length || (q.items.length === 1 && q.items[0] === path)) say("No other clips here");
        else say(d > 0 ? "That was the last one" : "This is the first one");
        return false;
      }
      if (n === path) {
        if (video) {
          video.currentTime = 0;
          void video.play().catch(() => undefined);
        }
        return true;
      }
      if (d < 0 && !auto) q.markBack();
      props.onPath(n);
      return true;
    },
    [q, repeat, path, video, props, say],
  );
  const pos = useMemo(() => {
    const i = q.items.indexOf(path);
    return i < 0 ? null : { i: i + 1, n: q.items.length };
  }, [q.items, path]);
  const itemsRef = useRef(q.items);
  itemsRef.current = q.items;
  const sub = useSubtitles({ path, enabled: !isPicture, time, say, onToast: props.onToast });
  const resume = useResume(video, path, say, plainClock);
  const cycleRepeat = () => {
    // off -> this one -> whole list -> off
    if (repeat === "off") setSettings((x) => ({ ...x, loopAll: true }));
    else if (repeat === "one") {
      setSettings((x) => ({ ...x, loopAll: false }));
      q.setRepeatAll(true);
    } else q.setRepeatAll(false);
    say(`Repeat: ${repeat === "off" ? "this one" : repeat === "one" ? "the whole list" : "off"}`);
  };
  const toggleSlideshow = () => {
    setSlideshow((s) => {
      say(s.on ? "Slideshow stopped" : `Slideshow: a picture every ${s.interval} s`);
      return { ...s, on: !s.on };
    });
  };
  const setInterval_ = (text: string) => {
    const v = parseInterval(text);
    if (v === null) return say("Type seconds, like 5 or 2.5");
    setSlideshow((s) => ({ ...s, interval: v }));
    try {
      localStorage.setItem("lastshot.viewer.slideshow", JSON.stringify({ interval: v }));
    } catch {
      /* none */
    }
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  // The next picture shows by itself while the slideshow runs.
  useEffect(() => {
    if (!slideshow.on || !isPicture || !picture || !active) return;
    const t = window.setTimeout(() => {
      if (!walk(1, true)) setSlideshow((s) => ({ ...s, on: false }));
    }, slideshow.interval * 1000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slideshow, isPicture, picture, active, path]);
  // A file that cannot be opened while walking the list is skipped (once round the list at most).
  const walkRef = useRef<{ dir: 1 | -1; n: number } | null>(null);
  const walk = (d: 1 | -1, auto = false): boolean => {
    walkRef.current = { dir: d, n: 0 };
    return stepRef.current(d, auto);
  };
  useEffect(() => {
    if (!missing) return;
    q.markMissing(path);
    const w = walkRef.current;
    if (w && w.n < q.items.length - 1) {
      w.n += 1;
      say(`Skipped ${baseName(path)}: not found`);
      stepRef.current(w.dir, false);
    } else walkRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing]);
  useEffect(() => {
    if (picture || dur > 0) walkRef.current = null;
  }, [picture, dur]);
  // Preload the next item so the gap at its start is as small as it can be.
  const nextPath = q.neighbourOf(1, true, repeat);
  useEffect(() => {
    if (!nextPath || nextPath === path || isPicture === undefined) return;
    void lastshot.allowMedia([nextPath]).catch(() => undefined);
    if (PICTURE.test(nextPath)) {
      const img = new Image();
      img.src = assetUrl(nextPath);
    }
  }, [nextPath, path, isPicture]);
  const nextIsMedia = !!nextPath && nextPath !== path && !PICTURE.test(nextPath) && dur > 0;

  // ------------------------------------------------------------ actions
  const range = (): { start: number; end: number } | undefined => {
    const a = cut.a ?? 0;
    const b = cut.b ?? dur;
    if (cut.a === null && cut.b === null) return undefined;
    return b - a > 0.05 ? { start: Math.min(a, b), end: Math.max(a, b) } : undefined;
  };
  const clipOrFile = (): ClipMetadata =>
    meta ??
    ({
      id: path,
      path,
      file_name: baseName(path),
      title: baseName(path),
      duration_seconds: dur,
      size_bytes: 0,
      created_unix_ms: Date.now(),
      width: video?.videoWidth ?? 0,
      height: video?.videoHeight ?? 0,
      fps: 60,
      has_audio: true,
      game: null,
      thumbnail: null,
      favorite: false,
      tags: [],
    } as ClipMetadata);

  const copy = async () => {
    const r = range();
    if (!r) return props.onCopy(clipOrFile());
    try {
      await runJob({ label: "Copying the part", detail: baseName(path), tab: props.tabId }, async (j) => {
        j.progress(null);
        const t = await lastshot.trimClip(path, r.start, r.end, false);
        await lastshot.copyClip(t.path);
        props.onToast("ok", "Part copied, ready to paste", `${t.file_name} · ${formatBytes(t.size_bytes)} · lossless. Also saved in Clips.`, undefined, undefined, t.path);
        props.onChanged();
      });
    } catch (e) {
      if (!(e instanceof JobCancelled)) props.onToast("err", "Could not copy the part", errText(e));
    }
  };
  const savePart = async () => {
    const r = range();
    if (!r) return say(`Set in (${kh("in")}) and out (${kh("out")}) first`);
    try {
      await runJob({ label: "Saving the part", detail: baseName(path), tab: props.tabId }, async () => {
        const t = await lastshot.trimClip(path, r.start, r.end, false);
        props.onToast("ok", "Saved as a new clip", `${t.file_name} · ${formatDuration(t.duration_seconds)} · lossless`, undefined, undefined, t.path);
        props.onChanged();
      });
    } catch (e) {
      if (!(e instanceof JobCancelled)) props.onToast("err", "Could not save the part", errText(e));
    }
  };
  const removePart = async () => {
    const r = range();
    if (!r) return say(`Set in (${kh("in")}) and out (${kh("out")}) first`);
    const segs = [
      ...(r.start > 0.05 ? [{ path, start: 0, end: r.start }] : []),
      ...(r.end < dur - 0.05 ? [{ path, start: r.end, end: dur }] : []),
    ];
    if (!segs.length) return say("That is the whole clip");
    const key = `viewer-${Date.now()}`;
    try {
      await runJob({ label: "Removing the part", detail: baseName(path), tab: props.tabId }, async (j) => {
        const off = await lastshot.onShrinkProgress((e) => (e.path === key ? shrinkEvent(j, e) : undefined));
        try {
          const out = await lastshot.exportClip({ segments: segs, crop: null, mode: "save", copy: false, progressKey: key });
          props.onToast("ok", "Saved without that part", `${out.file_name} · ${formatDuration(out.duration_seconds)}`, undefined, undefined, out.path);
          props.onChanged();
        } finally {
          if (typeof off === "function") off();
        }
      });
    } catch (e) {
      if (!(e instanceof JobCancelled)) props.onToast("err", "Could not remove the part", errText(e));
    }
  };
  const share = () => void props.onShare(clipOrFile(), range());
  const copyFrame = async () => {
    try {
      await api.current?.copyFrame();
      say("Frame copied as a picture");
    } catch (e) {
      props.onToast("err", "Could not copy the frame", errText(e));
    }
  };
  /** Pins this frame on top of other apps (a reference while you play or work). */
  const pinFrame = async () => {
    const c = api.current?.frame();
    if (!c) return say("Nothing to pin yet");
    try {
      const t = video?.currentTime ?? 0;
      await popOutCanvas(c, `${baseName(path)} at ${plainClock(t)}`);
      say("Frame pinned on top of other apps");
    } catch (e) {
      props.onToast("err", "Could not pin the frame", errText(e));
    }
  };
  const saveFrame = async () => {
    try {
      const p = await api.current?.saveFrame();
      if (p) props.onToast("ok", "Frame saved", p, undefined, undefined, p);
    } catch (e) {
      props.onToast("err", "Could not save the frame", errText(e));
    }
  };
  /** Annotate: the frame is saved as a picture and opens in the editor with its drawing tools. */
  const annotateFrame = async () => {
    try {
      video?.pause();
      const p = await api.current?.saveFrame();
      if (p) props.onEditor([p], "open");
    } catch (e) {
      props.onToast("err", "Could not take the frame", errText(e));
    }
  };
  /**
   * After the file on show was deleted (here or in the Folder tab): the next
   * file, or (no next, or "after Delete: close") back to Files when this
   * viewer was opened from there, else the viewer closes. Nothing happens
   * when the viewer closed or moved on meanwhile.
   */
  const afterGone = (gone: string, next: string | null) => {
    if (!alive.current || pathNow.current !== gone) return;
    props.onChanged();
    forget(gone);
    const step = afterDeleteStep({ next, afterDelete: prefs.afterDelete, hasBack: !!props.onBack });
    if (step === "next" && next) props.onPath(next);
    else if (step === "back") props.onBack?.();
    else props.onClose();
  };
  /** The Folder tab deletes the file on show: it is let go first (WebView2 holds it open), and back if it stays. */
  const nextAfter = useRef<string | null>(null);
  const releaseForDelete = () => {
    const list = itemsRef.current;
    const i = list.indexOf(path);
    nextAfter.current = list[i + 1] ?? list[i - 1] ?? null;
    const src = video?.getAttribute("src") ?? null;
    video?.pause();
    video?.removeAttribute("src");
    video?.load();
    return () => {
      if (alive.current && video && src && !video.getAttribute("src")) {
        video.setAttribute("src", src);
        video.load();
      }
    };
  };
  /** Delete: Recycle Bin. Shift+Delete: asks, then deletes for good (see deleteForGood). */
  const removing = useRef(false);
  const remove = async (permanent = false) => {
    if (permanent) return setPermDel(true);
    if (removing.current) return;
    removing.current = true;
    try {
      await removeNow();
    } finally {
      removing.current = false;
    }
  };
  const removeNow = async () => {
    const list = itemsRef.current;
    const i = list.indexOf(path);
    const next = list[i + 1] ?? list[i - 1] ?? null;
    const src = video?.getAttribute("src") ?? null;
    try {
      video?.pause();
      video?.removeAttribute("src");
      video?.load();
      // One safe path: the Recycle Bin, or "delete for good?" when the drive has none.
      const r = await recycleSafely([path]);
      if (r.kept.length) {
        if (video && src) {
          video.setAttribute("src", src);
          video.load();
        }
        if (r.report?.failed.length) {
          const d = describeRecycle(r);
          props.onToast(d.tone === "info" ? "warn" : d.tone, d.title, d.body);
        }
        return;
      }
      props.onToast(r.deleted.length ? "warn" : "ok", r.deleted.length ? "Deleted permanently" : "Moved to the Recycle Bin", baseName(path));
      afterGone(path, next);
    } catch (e) {
      // Locked by another app, or Windows said no: the picture comes back.
      if (video && src) {
        video.setAttribute("src", src);
        video.load();
      }
      props.onToast("err", "Could not delete", errText(e));
    }
  };
  /** A deleted file leaves the list and the folder walk for good. */
  const forget = (p: string) => {
    q.removePath(p);
    setFolder((f) => (f ? { ...f, list: f.list.filter((x) => x !== p) } : f));
  };
  /** The confirmed permanent delete. The file is let go first; if it cannot be deleted the picture comes back. */
  const deleteForGood = async () => {
    const list = itemsRef.current;
    const i = list.indexOf(path);
    const next = list[i + 1] ?? list[i - 1] ?? null;
    const src = video?.getAttribute("src") ?? null;
    try {
      video?.pause();
      video?.removeAttribute("src");
      video?.load();
      const report = await lastshot.deleteItemsPermanently([path]);
      const d = describeDelete(1, report);
      props.onToast(d.tone === "ok" ? "warn" : d.tone, d.title, d.body);
      setPermDel(false);
      if (report.failed.length) {
        if (video && src) {
          video.setAttribute("src", src);
          video.load();
        }
        return;
      }
      afterGone(path, next);
    } catch (e) {
      if (video && src) {
        video.setAttribute("src", src);
        video.load();
      }
      setPermDel(false);
      props.onToast("err", "Could not delete", errText(e));
    }
  };
  /**
   * `from` (a file or a folder) is now `to`: the list keeps its slot and, when
   * it is the file on show, the viewer goes on at the same place, playing or not.
   */
  const follow = (from: string, to: string, note?: string, listDone = false) => {
    if (!listDone) q.repath(from, to);
    const np = movedPath(pathNow.current, from, to);
    if (!np || keyOf(np) === keyOf(pathNow.current)) return;
    const v = gest.current.video;
    carry.current = { path: np, t: v?.currentTime ?? 0, play: !!v && !v.paused, cut, ab: settings.ab, crop: settings.crop };
    // The wave and the poster go with it (no new decode, no empty frame).
    moveWave(pathNow.current, np, waveVer);
    const th = getCachedThumbnail(pathNow.current);
    if (th) cacheThumbnail(np, th);
    if (known.current && keyOf(known.current.path) === keyOf(pathNow.current)) known.current = { ...known.current, path: np };
    pathNow.current = np;
    props.onPath(np);
    if (note) say(note);
  };
  const followRef = useRef(follow);
  followRef.current = follow;
  /** A batch of renames or moves: the list maps once; the file on show follows if it is among them. */
  const followAll = (pairs: [string, string][], note: boolean) => {
    q.repathMany(pairs);
    const mine = pairs.find(([a, b]) => movedPath(pathNow.current, a, b));
    if (mine) follow(mine[0], mine[1], note ? `Now “${baseName(movedPath(pathNow.current, mine[0], mine[1])!)}” (renamed or moved)` : undefined, true);
  };
  const followAllRef = useRef(followAll);
  followAllRef.current = followAll;
  const doRename = async (name: string) => {
    setRenaming(null);
    const clean = name.trim();
    if (!clean || clean === baseName(path)) return;
    try {
      const np = await lastshot.renameLibraryItem(path, clean);
      follow(path, np);
      props.onChanged();
    } catch (e) {
      props.onToast("err", "Could not rename", errText(e));
    }
  };
  const toggleOnTop = async () => {
    try {
      const on = await window.__TAURI__!.core.invoke<boolean>("shell_window_on_top", { on: !onTop });
      setOnTop(on);
      say(on ? "This window stays on top" : "This window no longer stays on top");
    } catch {
      say("Keep on top works in the installed app");
    }
  };

  // ------------------------------------------------------------ side panel
  /** Not while focus is in the side panel or a dialog is open: then the keys belong there. */
  const viewerKeysOn = useCallback(() => !keysElsewhere(), []);
  /** A file picked in the Folder tab: shown here. On your own list it goes in after the one on show. */
  const playFromSide = (p: string) => {
    walkRef.current = null;
    if (!q.folderMode && !q.items.includes(p)) q.playNextMany([p]);
    props.onPath(p);
  };
  const queueFromSide = async (paths: string[], how: "next" | "add") => {
    // Folders bring everything playable in them (sub-folders too).
    const { media, skipped } = await q.expand(paths.map((x) => ({ path: x, dir: !LISTED.test(x) })));
    if (!media.length) return say("Nothing to play there");
    if (how === "next") q.playNextMany(media);
    else q.addMedia(media, false);
    if (skipped) say(`${media.length} added · ${skipped} other ${skipped === 1 ? "file" : "files"} skipped`);
  };
  /** Esc in the side list with nothing selected: back to the picture (the viewer's keys again). */
  const leaveSide = () => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    rootRef.current?.focus({ preventScroll: true });
  };
  const setSideOrderFor = useCallback((list: string[]) => {
    const media = list.filter((x) => LISTED.test(x));
    const dir = media.length ? dirOf(media[0]) : "";
    setSideOrder((o) => (o && o.dir === dir && o.list.length === media.length && o.list.every((x, i) => x === media[i]) ? o : dir ? { dir, list: media } : null));
  }, []);
  // Stable for the Folder tab (it is a big list: it must not redraw on every time tick).
  const sideFns = useRef({ playFromSide, queueFromSide, leaveSide, releaseForDelete, afterGone, followAll: (p: [string, string][], n: boolean) => followAllRef.current(p, n), nextAfter: () => nextAfter.current });
  sideFns.current = { playFromSide, queueFromSide, leaveSide, releaseForDelete, afterGone, followAll: (p, n) => followAllRef.current(p, n), nextAfter: () => nextAfter.current };
  const browserFn = props.browser;
  const sideDir = dirOf(path);
  const browserEl = useMemo(
    () =>
      browserFn
        ? browserFn({
            current: path,
            dir: sideDir,
            follow: sideP.follow,
            onPlay: (p) => sideFns.current.playFromSide(p),
            onQueue: (paths, how) => void sideFns.current.queueFromSide(paths, how),
            onLeave: () => sideFns.current.leaveSide(),
            release: () => sideFns.current.releaseForDelete(),
            onGone: (gone) => sideFns.current.afterGone(gone, sideFns.current.nextAfter()),
            onMoved: (pairs) => sideFns.current.followAll(pairs, false),
            onOrder: setSideOrderFor,
          })
        : null,
    [browserFn, path, sideDir, sideP.follow, setSideOrderFor],
  );
  // A narrow viewer: the side panel floats over the picture instead of squeezing it.
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth > 0 && el.clientWidth < 640));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ------------------------------------------------------------ keys
  // Every viewer key also waits while focus is in the side panel (its lists have their own keys)
  // and while a dialog is open (the dialog owns Esc, Enter and the rest).
  const k = (id: string, run: () => void, when?: () => boolean) => ({ ...ck(id), run, when: () => viewerKeysOn() && (when ? when() : true) });
  const isVideo = !isPicture;
  useShortcuts(
    CLIPVIEW_SCOPE,
    [
      // A picture has no time: the arrows walk the folder, like the Windows Photos viewer.
      k("back-5", () => (isVideo ? seek(now() - 5) : void walk(-1))),
      k("on-5", () => (isVideo ? seek(now() + 5) : void walk(1))),
      k("back-1", () => seek(now() - 1), () => isVideo),
      k("on-1", () => seek(now() + 1), () => isVideo),
      k("start", () => seek(0), () => isVideo),
      k("end", () => seek(dur), () => isVideo),
      k("vol-up", () => volBy(0.05), () => isVideo),
      k("vol-down", () => volBy(-0.05), () => isVideo),
      k("mute", () => setVol((v) => ({ ...v, muted: !v.muted })), () => isVideo),
      k("fullscreen", () => props.onFullscreen(!fullscreen)),
      k("clean", () => setClean((c) => !c)),
      k("exit", () => (fullscreen ? props.onFullscreen(false) : clean ? setClean(false) : props.onBack?.()), () => fullscreen || clean || !!props.onBack),
      k("prev", () => void walk(-1)),
      k("next", () => void walk(1)),
      k("playlist", () => setPanel((o) => !o)),
      k("shuffle", () => toggleShuffleSay()),
      k("repeat", cycleRepeat),
      k("slideshow", toggleSlideshow, () => q.items.some((x) => PICTURE.test(x))),
      k("scrub-mode", () => {
        setScrubMode((m) => !m);
        say(scrubMode ? "Scrub mode off" : "Scrub mode: drag on the picture to sweep through the clip");
      }, () => isVideo),
      k("goto", () => setEditTime(clock(now(), false)), () => isVideo),
      k("subs", sub.toggle, () => isVideo),
      k("sub-earlier", () => sub.bumpDelay(-0.1), () => isVideo && !!sub.active),
      k("sub-later", () => sub.bumpDelay(0.1), () => isVideo && !!sub.active),
      k("star", () => meta && void props.onToggleFavorite(meta), () => !!meta),
      k("rename", () => setRenaming(baseName(path))),
      k("delete", () => void remove()),
      k("delete-permanent", () => void remove(true)),
      k("in", () => setCut((c) => ({ ...c, a: now() })), () => isVideo),
      k("out", () => setCut((c) => ({ ...c, b: now() })), () => isVideo),
      k("clear-cut", () => setCut({ a: null, b: null }), () => cut.a !== null || cut.b !== null),
      k("copy", () => void copy()),
      k("copy-frame", () => void copyFrame()),
      k("save-part", () => void savePart(), () => isVideo),
      k("share", share, () => isVideo),
      k("to-editor", () => props.onEditor([path], "add")),
      k("open-editor", () => props.onEditor([path], "open")),
      k("on-top", () => void toggleOnTop()),
      k("open", () => void doOpenFile()),
      k("open-folder", () => void q.openFolder()),
      k("add-files", () => void doAddFiles()),
      k("tools", () => toggleTools(), () => !isSound),
      k("prepare-frames", () => prepareFrames(), () => isVideo && !isSound),
      k("speed-reset", () => setSpeed(1), () => isVideo && settings.speed !== 1),
      k("sub-prev", () => jumpLine(-1), () => isVideo && !!sub.active),
      k("sub-next", () => jumpLine(1), () => isVideo && !!sub.active),
      k("loud-prev", () => jumpLoud(-1), () => isVideo),
      k("loud-next", () => jumpLoud(1), () => isVideo),
    ],
    active && !renaming,
  );

  /** The next (or previous) loud moment in the wave: a shot, a shout (half a second before it). */
  const lastLoud = useRef<{ path: string; t: number; at: number } | null>(null);
  const jumpLoud = (dir: 1 | -1) => {
    if (isPicture) return;
    if (meta?.writing) return say("Still being recorded: loud moments are found once it is saved");
    const go = (w: Wave) => {
      const l = lastLoud.current && lastLoud.current.path === path ? lastLoud.current : null;
      const t = nextLoud(w, loudFrom(l, now()), dir);
      if (t === null) return say(dir > 0 ? "No loud moment after this" : "No loud moment before this");
      const at = Math.max(0, t - LOUD_PREROLL);
      lastLoud.current = { path, t, at };
      seek(at);
    };
    const w = wave ?? waveNow(path, waveVer);
    if (w) return go(w);
    say("Reading the sound wave…");
    const at = path;
    void loadWave(path, undefined, waveVer).then((x) => {
      if (!viewerAlive.current || pathNow.current !== at) return;
      if (x === "none") return say("This file has no sound to find loud moments in");
      setWave(x);
      go(x);
    });
  };

  // ------------------------------------------------------------ scrub
  const tAt = (clientX: number) => {
    const r = scrubRef.current?.getBoundingClientRect();
    if (!r || !dur) return 0;
    return Math.max(0, Math.min(dur, ((clientX - r.left) / r.width) * dur));
  };
  const time0 = useRef(0);
  const dragOff = useRef<(() => void) | null>(null);
  /** The bar lands on whole frames. */
  const snap = (t: number) => Math.min(dur || t, Math.round(t * fps) / fps);
  // Shift+drag on the bar: the A–B loop in one stroke; on release the playhead goes to A.
  const loopDrag = (e: React.PointerEvent) => {
    const x0 = e.clientX;
    const a0 = snap(tAt(x0));
    let range: [number, number] | null = null;
    const mv = (ev: PointerEvent) => {
      if (!range && Math.abs(ev.clientX - x0) < 4) return;
      const b = snap(tAt(ev.clientX));
      range = a0 <= b ? [a0, b] : [b, a0];
      const [a, z] = range;
      setSettings((x) => ({ ...x, ab: { a, b: z } }));
      setScrubHud(`Loop ${clock(a, true, fps)} – ${clock(z, true, fps)}`);
    };
    const off = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      dragOff.current = null;
      setScrubHud(null);
    };
    const up = () => {
      off();
      const r = range as [number, number] | null;
      if (r && r[1] - r[0] > 1 / fps) {
        seek(r[0]);
        say(`Loop ${clock(r[0], true, fps)} – ${clock(r[1], true, fps)} · Shift+drag again to change it`);
      } else if (r) setSettings((x) => ({ ...x, ab: { a: null, b: null } }));
      else seek(a0);
    };
    dragOff.current?.();
    dragOff.current = off;
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  /** The wheel over the bar (or the sound wave): 5 s a notch, Shift 1 s, Ctrl one frame; down or right = later. */
  const barNotches = useRef(wheelNotches());
  const barWheel = (e: React.WheelEvent) => {
    // A touchpad's small deltas add up to whole notches (one swipe is not 30 jumps of 5 s).
    const n = barNotches.current(e.deltaY || e.deltaX, e.deltaMode);
    if (!n) return;
    const dir = prefs.wheelUpLater ? -n : n;
    seek(now() + dir * (e.ctrlKey ? 1 / fps : e.shiftKey ? 1 : 5));
  };
  const scrubDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (e.shiftKey) return loopDrag(e);
    const was = video && !video.paused;
    video?.pause();
    const r0 = scrubRef.current?.getBoundingClientRect();
    const y0 = r0 ? r0.top + r0.height / 2 : e.clientY;
    seek(snap(tAt(e.clientX)));
    // Fine scrub: drag away from the bar (up or down) and the picture follows slower.
    let anchorX = e.clientX;
    let anchorT = tAt(e.clientX);
    let factor = 1;
    const mv = (ev: PointerEvent) => {
      const f = scrubFactor(ev.clientY - y0);
      if (f !== factor) {
        // Keep the picture where it is when the speed changes.
        anchorX = ev.clientX;
        anchorT = time0.current;
        factor = f;
      }
      if (factor === 1) {
        seek(snap(tAt(ev.clientX)));
        anchorX = ev.clientX;
        anchorT = tAt(ev.clientX);
        setScrubHud(null);
        return;
      }
      const w = scrubRef.current?.getBoundingClientRect().width || 1;
      const to = anchorT + ((ev.clientX - anchorX) / w) * dur * factor;
      seek(to);
      setScrubHud(`Fine scrub ${factor === 0.25 ? "¼" : factor === 0.08 ? "1/12" : "1/50"} speed · ${clock(Math.max(0, Math.min(dur, to)), true, fps)}`);
    };
    const off = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      dragOff.current = null;
    };
    const up = () => {
      off();
      setScrubHud(null);
      if (was) void video?.play().catch(() => undefined);
    };
    // A cancelled pointer (a touch taken over, the window losing the capture) ends the drag too.
    const cancel = () => {
      off();
      setScrubHud(null);
    };
    dragOff.current?.();
    dragOff.current = off;
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
  };
  // Closing the tab mid-drag leaves no listeners behind.
  useEffect(() => () => dragOff.current?.(), []);
  // Shift+drag on the picture steps frames (6 px = 1 frame), left or right, and says which frame.
  // In scrub mode a plain drag sweeps through the clip instead (the picture's width = the clip, at most 60 s).
  // Z held: Z+drag zooms the picture, even in scrub mode.
  const zHeld = useRef(false);
  useEffect(() => {
    const key = (ev: KeyboardEvent) => {
      if (ev.code === "KeyZ") zHeld.current = ev.type === "keydown";
    };
    const off = () => (zHeld.current = false);
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", key, true);
      window.removeEventListener("blur", off);
    };
  }, []);
  const frameDragDown = (e: React.PointerEvent) => {
    if (!isVideo || !video || e.button !== 0 || e.ctrlKey || e.altKey || zHeld.current || !(e.shiftKey || scrubMode)) return;
    if ((e.target as HTMLElement).closest("button,input,[data-playlist]")) return;
    e.preventDefault();
    e.stopPropagation(); // not a pan, zoom or tap on the picture
    const sweep = !e.shiftKey;
    const was = !video.paused;
    video.pause();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const t0 = video.currentTime;
    const w = paneRef.current?.clientWidth || el.clientWidth || 1;
    let moved = false;
    const mv = (ev: PointerEvent) => {
      // The release was missed (outside the window): the drag ends, the hover never scrubs.
      if (ev.pointerType === "mouse" && ev.buttons === 0) return up();
      if (Math.abs(ev.clientX - x0) > 2) moved = true;
      const to = sweep ? sweepTime(t0, ev.clientX - x0, w, fps, dur || video.duration || 0) : frameDragTime(t0, ev.clientX - x0, fps, dur || video.duration || 0);
      seek(to);
      setScrubHud(`${sweep ? "Scrub" : "Frame"} ${sweep ? "" : `${Math.round(to * fps)} · `}${clock(to, true, fps)}`.replace("  ", " "));
    };
    let done = false;
    const up = () => {
      if (done) return;
      done = true;
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("lostpointercapture", up);
      setScrubHud(null);
      // A click without a drag still plays / pauses (Shift+click too); after a sweep the clip carries on if it was playing.
      if (moved ? sweep && was : !was) void video.play().catch(() => undefined);
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("lostpointercapture", up);
    if (!sweep) mv(e.nativeEvent);
  };
  // A paused clip that is not zoomed: the wheel steps a frame (Viewer swaps Ctrl+wheel to zoom).
  // A plain drag does nothing on the picture (the user's rule: moving or scrubbing needs a key):
  // Shift+drag steps frames and scrub mode (Q) sweeps, both in `frameDragDown`.
  const gest = useRef({ video, fps, dur, wheel: prefs.pausedWheel, sound: isSound });
  gest.current = { video, fps, dur, wheel: prefs.pausedWheel, sound: isSound };
  const gestT0 = useRef<number | null>(null);
  const frameGestures = useMemo(
    () => ({
      // The wheel: decided by the paused state alone (Viewer zooms on Ctrl, and on the plain wheel once zoomed in).
      // A plain drag never steps frames (Shift+drag does, see frameDragDown).
      on: (how: "drag" | "wheel") => {
        const g = gest.current;
        if (how === "drag" || !g.video || g.sound || !g.video.paused) return false;
        return g.wheel === "frames";
      },
      drag: (dx: number, _shift: boolean, phase: "move" | "end") => {
        const g = gest.current;
        const v = g.video;
        if (!v) return;
        if (phase === "end") {
          gestT0.current = null;
          setScrubHud(null);
          return;
        }
        if (gestT0.current === null) gestT0.current = v.currentTime;
        const to = frameDragTime(gestT0.current, dx, g.fps, g.dur || v.duration || 0, DRAG_PX_PER_FRAME);
        seekRef.current(to);
        setScrubHud(`Frame ${Math.round(to * g.fps)} · ${clock(to, true, g.fps)}`);
      },
    }),
    [],
  );
  // The picture under the pointer: a second, muted copy seeks there.
  const thumbBusy = useRef(false);
  const thumbWant = useRef<number | null>(null);
  const thumbSeq = useRef(0);
  const drawThumb = useCallback(() => {
    const v = thumbVideo.current;
    const c = thumbCanvas.current;
    if (!c || thumbWant.current === null) return;
    // A prepared frame: drawn at once, no seek.
    const ready = frames.cache.peek(thumbWant.current);
    if (ready) {
      const ctx = c.getContext("2d");
      if (ctx) {
        c.width = 160;
        c.height = Math.round((160 * ready.height) / ready.width) || 90;
        ctx.drawImage(ready, 0, 0, c.width, c.height);
        thumbWant.current = null;
        thumbSeq.current++;
        return;
      }
    }
    if (!v || thumbBusy.current) return;
    thumbBusy.current = true;
    const t = thumbWant.current;
    thumbWant.current = null;
    const seq = ++thumbSeq.current;
    // A seek that never reports back (the element was replaced for another clip): give up after 1.5 s.
    const guard = window.setTimeout(() => {
      v.removeEventListener("seeked", done);
      thumbBusy.current = false;
      if (thumbWant.current !== null) drawThumb();
    }, 1500);
    const done = () => {
      window.clearTimeout(guard);
      v.removeEventListener("seeked", done);
      const ctx = c.getContext("2d");
      // Not when a prepared frame for a later hover was drawn meanwhile.
      if (ctx && v.videoWidth && seq === thumbSeq.current) {
        c.width = 160;
        c.height = Math.round((160 * v.videoHeight) / v.videoWidth) || 90;
        ctx.drawImage(v, 0, 0, c.width, c.height);
      }
      thumbBusy.current = false;
      if (thumbWant.current !== null) drawThumb();
    };
    v.addEventListener("seeked", done);
    v.currentTime = t;
  }, [frames.cache]);
  const scrubHover = (e: React.PointerEvent) => {
    const r = scrubRef.current?.getBoundingClientRect();
    if (!r) return;
    const t = tAt(e.clientX);
    setHover({ x: e.clientX - r.left, t });
    thumbWant.current = t;
    drawThumb();
  };

  // ------------------------------------------------------------ render
  const pct = (t: number) => `${dur ? (t / dur) * 100 : 0}%`;
  const showWave = !!wave && prefs.wave && dur > 0;
  const ab = settings.ab;
  const cutA = cut.a ?? (cut.b !== null ? 0 : null);
  const cutB = cut.b ?? (cut.a !== null ? dur : null);
  const hasCut = cutA !== null && cutB !== null && Math.abs(cutB - cutA) > 0.05;
  const title = baseName(path);
  const markers = meta?.markers ?? [];

  const iconBtn = "grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-40";
  const textBtn = "flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-40";
  const vh = (id: string) => keyHint("viewer", id);

  // ------------------------------------------------------------ opening things
  const doOpenFile = async () => {
    const { subs } = await q.openFiles();
    if (subs.length) await sub.loadMany(subs);
  };
  const doAddFiles = async () => {
    const { subs } = await q.addFiles();
    if (subs.length) await sub.loadMany(subs);
  };
  const openItems = (): PopMenuItem[] => {
    const recent = readRecent().filter((p) => p !== path).slice(0, 8);
    return [
      { label: "Open a file…", key: kh("open"), run: () => void doOpenFile() },
      { label: "Open a folder…", key: kh("open-folder"), run: () => void q.openFolder() },
      "-",
      { label: "Add files to the list…", key: kh("add-files"), run: () => void doAddFiles() },
      { label: "Add a folder to the list…", run: () => void q.addFolder() },
      { label: "Open a playlist file (M3U)…", run: () => void q.openList() },
      ...(recent.length ? (["-", ...recent.map((p) => ({ label: baseName(p), run: () => q.replaceWith([p]) }))] as PopMenuItem[]) : []),
    ];
  };

  // ------------------------------------------------------------ small actions the menus share
  const stop = () => {
    video?.pause();
    seek(0);
  };
  const cycleSpeed = (dir: 1 | -1) => {
    const s = nextSpeed(settings.speed, dir);
    setSpeed(s);
    say(`Speed ${s}×`);
  };
  const markLoop = () => {
    if (ab.a === null) setSettings((s) => ({ ...s, ab: { a: now(), b: null } }));
    else if (ab.b === null) setSettings((s) => ({ ...s, ab: { a: s.ab.a, b: now() } }));
    else setSettings((s) => ({ ...s, ab: { a: null, b: null } }));
  };
  const jumpLine = (dir: 1 | -1) => {
    if (!sub.active) return;
    const t = neighbourCue(sub.active.cues, now(), sub.delay, dir);
    if (t === null) say(dir > 0 ? "No later subtitle line" : "No earlier subtitle line");
    else seek(t);
  };
  const toggleTools = () => {
    poke();
    setTools((t) => {
      try {
        localStorage.setItem("lastshot.viewer.tools", t ? "0" : "1");
      } catch {
        /* a convenience */
      }
      return !t;
    });
  };
  const cycleResume = () => {
    const next = resume.mode === "ask" ? "always" : resume.mode === "always" ? "never" : "ask";
    resume.setMode(next);
    say(next === "never" ? "Files start from the beginning" : next === "always" ? `Files over ${RESUME_MIN_DURATION} s resume at once` : `Files over ${RESUME_MIN_DURATION} s offer to resume`);
  };

  /** The full menu: every control with its key, so nothing lives only on the keyboard. */
  const fr = frames.status;
  const frPct = fr.total > 0 ? Math.min(100, Math.round((fr.done / fr.total) * 100)) : 0;
  /** What the prepare button says on hover. */
  const frTip =
    (fr.state === "error" && fr.error ? `Could not prepare the frames: ${fr.error}. ` : fr.note && fr.state !== "idle" ? `${fr.note} ` : "") +
    (fr.state === "preparing"
      ? `Preparing frames ${frPct}% (${fmtMB(fr.bytes)}${fr.range ? `, ${clock(fr.range.from)} to ${clock(fr.range.to)}` : ""}): click to stop`
      : fr.state === "ready" && fr.range
        ? `${fr.done} frames ready, ${clock(fr.range.from)} to ${clock(fr.range.to)} (${fmtMB(fr.bytes)}${fr.size ? `, ${fr.size.w}×${fr.size.h}` : ""}${fr.compact ? ", kept compact" : ""}). Comma and Period step one frame at once there. ${fr.explicit ? "Click to free them" : "Click to prepare more"}`
        : `Frame by frame: prepares ${prepRange().what} so Comma and Period step and scrubbing shows every frame at once (set I and O, or A and B, for a part)`);
  const frBudgetLabel = prefs.framesMB > 0 ? fmtMB(prefs.framesMB * 1024 * 1024) : "Auto (40 % of the free memory)";
  /** Opens the controls menu at its Frame by frame section (the memory setting is there). */
  const openFramesMenu = () => {
    // The Frames button is hidden in a narrow window (a zero rect): the controls button, else the window's top right.
    const rect = (id: string) => {
      const r = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.getBoundingClientRect();
      return r && r.width > 0 ? r : null;
    };
    const r = rect("viewer-prepare-frames") ?? rect("viewer-controls");
    setBigMenu(r ? { right: r.right, top: r.top, bottom: r.bottom } : { right: window.innerWidth - 8, top: 8, bottom: 40 });
  };
  // A part the user asked for says when it is done (and what did not fit, or why it failed).
  const frWas = useRef(fr.state);
  useEffect(() => {
    const was = frWas.current;
    frWas.current = fr.state;
    if (was !== "preparing" || !fr.explicit) return;
    if (fr.state === "ready")
      say(
        `Frame by frame ready from ${fr.range ? `${clock(fr.range.from)} to ${clock(fr.range.to)}` : "here"} (${fr.done} frames, ${fmtMB(fr.bytes)}): Comma and Period step at once.${fr.note ? ` ${fr.note}.` : ""}`,
        fr.note ? { label: "Set memory", run: openFramesMenu } : undefined,
      );
    else if (fr.state === "error") say(`Could not prepare the frames${fr.error ? `: ${fr.error}` : ""}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fr.state]);
  const bigSections = (): MenuSection[] => {
    const a = api.current;
    const v = isVideo;
    return [
      {
        title: "Open",
        rows: [
          { label: "Open a file…", key: kh("open"), run: () => void doOpenFile() },
          { label: "Open a folder…", key: kh("open-folder"), run: () => void q.openFolder() },
          { label: "Add files to the list…", key: kh("add-files"), run: () => void doAddFiles() },
          { label: "Add a folder to the list…", run: () => void q.addFolder() },
          { label: "Open a playlist file (M3U)…", run: () => void q.openList() },
        ],
      },
      {
        title: "Playback",
        rows: [
          { label: playing ? "Pause" : "Play", key: "Space", off: !v, run: toggle },
          { label: "Stop (back to the start)", off: !v, run: stop },
          { label: "Previous in the list", key: kh("prev"), run: () => void walk(-1) },
          { label: "Next in the list", key: kh("next"), run: () => void walk(1) },
          { label: "Back 5 s", key: kh("back-5"), off: !v, run: () => seek(now() - 5) },
          { label: "On 5 s", key: kh("on-5"), off: !v, run: () => seek(now() + 5) },
          { label: "Back 1 s", key: kh("back-1"), off: !v, run: () => seek(now() - 1) },
          { label: "On 1 s", key: kh("on-1"), off: !v, run: () => seek(now() + 1) },
          { label: "One frame back", key: vh("frame-back"), off: !v, run: () => stepFrames(-1) },
          { label: "One frame on", key: vh("frame-on"), off: !v, run: () => stepFrames(1) },
          { label: "To the start", key: kh("start"), off: !v, run: () => seek(0) },
          { label: "To the end", key: kh("end"), off: !v, run: () => seek(dur) },
          { label: "Go to a time…", key: kh("goto"), off: !v, run: () => setEditTime(clock(now(), false)) },
          { label: "Scrub mode: drag on the picture to sweep", key: kh("scrub-mode"), on: scrubMode, off: !v, run: () => setScrubMode((m) => !m) },
          { label: "Previous loud moment", key: kh("loud-prev"), off: !v, run: () => jumpLoud(-1) },
          { label: "Next loud moment", key: kh("loud-next"), off: !v, run: () => jumpLoud(1) },
        ],
      },
      {
        title: "Frame by frame (prepared frames step and scrub at once)",
        rows: [
          {
            label: fr.explicit && fr.state === "preparing" ? `Stop preparing frames (${frPct}%)` : fr.explicit && fr.state === "ready" ? `Free the prepared frames (${fmtMB(fr.bytes)})` : `Prepare frames: ${prepRange().what}`,
            key: kh("prepare-frames"),
            off: !v || isSound,
            run: () => prepareFrames(),
          },
          { label: "Prepare frames: the whole clip", off: !v || isSound || prepRange().what === "the whole clip", run: () => prepareFrames("all") },
          { label: "Prepare the frames around a paused playhead by themselves", on: prefs.framesAuto, off: !v || isSound, run: () => setPrefs({ framesAuto: !prefs.framesAuto }) },
          {
            label: `Memory for prepared frames: ${frBudgetLabel} (click for the next size)`,
            off: !v || isSound,
            run: () => {
              // Auto, then fixed sizes; never more than 70 % of the free memory is used whatever is set.
              const steps = [0, 512, 1024, 2048, 4096, 8192];
              const i = steps.indexOf(prefs.framesMB);
              setPrefs({ framesMB: steps[(i + 1) % steps.length] });
            },
          },
        ],
      },
      {
        title: "Seek bar (Shift+drag on it: an A–B loop; wheel 5 s, Shift 1 s, Ctrl a frame)",
        rows: [
          { label: "Show the sound as a wave", on: prefs.wave, off: !v || isSound, run: () => setPrefs({ wave: !prefs.wave }) },
          { label: "Show the clip's markers", on: prefs.barMarkers, off: !v, run: () => setPrefs({ barMarkers: !prefs.barMarkers }) },
          { label: "Frame number in the bar's hover", on: prefs.frameNo, off: !v || isSound, run: () => setPrefs({ frameNo: !prefs.frameNo }) },
          { label: "Wheel up goes later on the bar (off: down goes later)", on: prefs.wheelUpLater, off: !v, run: () => setPrefs({ wheelUpLater: !prefs.wheelUpLater }) },
          { label: "Wheel on a paused clip steps frames (off: zooms)", on: prefs.pausedWheel === "frames", off: !v || isSound, run: () => setPrefs({ pausedWheel: prefs.pausedWheel === "frames" ? "zoom" : "frames" }) },
        ],
      },
      {
        // A legend for the bar's small signs (the user could not tell what they were).
        title: "What the bar shows",
        rows: [
          { label: "[ I ] and [ O ]: where the part starts and ends (keys I and O); copy, save or cut the part in ⋯", off: true, run: () => undefined },
          { label: "Green diamonds on the seek bar: the clip's markers (saved while recording)", off: true, run: () => undefined },
          { label: "Green strip under the seek bar: prepared frames (Frames, key U)", off: true, run: () => undefined },
          { label: "CC: subtitles (✓ when shown); A–B: a loop between two points", off: true, run: () => undefined },
        ],
      },
      {
        title: "Speed and loop",
        rows: [
          { label: "Faster", key: vh("faster"), off: !v, run: () => cycleSpeed(1) },
          { label: "Slower", key: vh("slower"), off: !v, run: () => cycleSpeed(-1) },
          { label: "Normal speed", key: kh("speed-reset"), off: !v || settings.speed === 1, run: () => setSpeed(1) },
          { label: "Keep the pitch when the speed changes", on: prefs.keepPitch, off: !v, run: () => setPrefs({ keepPitch: !prefs.keepPitch }) },
          { label: ab.a === null ? "Loop: set A here" : ab.b === null ? "Loop: set B here" : "Loop: clear A–B", key: vh("loop-a"), off: !v, run: markLoop },
          { label: "Loop the whole clip", key: vh("loop"), on: settings.loopAll, off: !v, run: () => setSettings((s) => ({ ...s, loopAll: !s.loopAll })) },
          { label: "Play when a file opens", on: prefs.autoplay, run: () => setPrefs({ autoplay: !prefs.autoplay }) },
          { label: `Resume where you left off: ${resume.mode}`, run: cycleResume, off: !v },
          { label: "Show the time left instead of the total", on: prefs.remaining, off: !v, run: () => setPrefs({ remaining: !prefs.remaining }) },
        ],
      },
      {
        title: "Playlist",
        rows: [
          { label: panel ? "Close the playlist" : "Show the playlist", key: kh("playlist"), on: panel, run: () => setPanel((o) => !o) },
          { label: "Shuffle", key: kh("shuffle"), on: q.shuffle, run: toggleShuffleSay },
          { label: `Repeat: ${repeat === "off" ? "off" : repeat === "one" ? "this one" : "the whole list"}`, key: kh("repeat"), on: repeat !== "off", run: cycleRepeat },
          { label: "Stop after the one playing", on: q.stopAfter, run: q.toggleStopAfter },
          { label: slideshow.on ? "Stop the slideshow" : "Slideshow (pictures advance)", key: kh("slideshow"), on: slideshow.on, off: !q.items.some((x) => PICTURE.test(x)), run: toggleSlideshow },
        ],
      },
      {
        title: "Subtitles and sound",
        rows: [
          { label: sub.active ? "Subtitles: on" : "Subtitles: off", key: kh("subs"), on: !!sub.active, off: !v, run: sub.toggle },
          { label: "Load a subtitle file…", off: !v, run: () => void sub.pick() },
          { label: "Subtitles earlier (0.1 s)", key: kh("sub-earlier"), off: !sub.active, run: () => sub.bumpDelay(-0.1) },
          { label: "Subtitles later (0.1 s)", key: kh("sub-later"), off: !sub.active, run: () => sub.bumpDelay(0.1) },
          { label: "Previous subtitle line", key: kh("sub-prev"), off: !sub.active, run: () => jumpLine(-1) },
          { label: "Next subtitle line", key: kh("sub-next"), off: !sub.active, run: () => jumpLine(1) },
          { label: "Bigger subtitle text", off: !sub.active, run: () => sub.bumpSize(1) },
          { label: "Smaller subtitle text", off: !sub.active, run: () => sub.bumpSize(-1) },
          { label: vol.muted ? "Unmute" : "Mute", key: kh("mute"), off: !v, run: () => setVol((x) => ({ ...x, muted: !x.muted })) },
          { label: "Louder", key: kh("vol-up"), off: !v, run: () => volBy(0.05) },
          { label: "Quieter", key: kh("vol-down"), off: !v, run: () => volBy(-0.05) },
        ],
      },
      {
        title: "View",
        rows: [
          { label: "View tools: zoom, turn, grid, colour, crop…", key: kh("tools"), on: tools, run: toggleTools },
          { label: "Fit the whole picture", key: vh("fit"), run: () => a?.fit() },
          { label: "100 %", key: vh("actual"), run: () => a?.zoom100() },
          { label: "Fill the view", key: vh("fill"), run: () => a?.fill() },
          { label: "Turn right 90°", key: vh("turn-right"), run: () => a?.turn(90) },
          { label: "Mirror left to right", run: () => a?.mirror() },
          { label: "Flip upside down", key: vh("flip"), run: () => a?.flipV() },
          { label: "Reset zoom, turn and colour", key: vh("reset"), run: () => a?.resetAll() },
          { label: "Clean view: hide the bars", key: kh("clean"), on: clean, run: () => setClean((c) => !c) },
          { label: fullscreen ? "Leave full screen" : "Full screen", key: kh("fullscreen"), on: fullscreen, run: () => props.onFullscreen(!fullscreen) },
          { label: "Keep this window on top", key: kh("on-top"), on: onTop, run: () => void toggleOnTop() },
        ],
      },
      {
        title: "Cut, copy and share",
        rows: [
          { label: "Cut: in here", key: kh("in"), off: !v, run: () => setCut((c) => ({ ...c, a: now() })) },
          { label: "Cut: out here", key: kh("out"), off: !v, run: () => setCut((c) => ({ ...c, b: now() })) },
          { label: "Clear in and out", key: kh("clear-cut"), off: cut.a === null && cut.b === null, run: () => setCut({ a: null, b: null }) },
          { label: hasCut ? "Copy the in–out part" : "Copy the clip", key: kh("copy"), run: () => void copy() },
          { label: "Save the in–out part as a new clip", key: kh("save-part"), off: !v || !hasCut, run: () => void savePart() },
          { label: "Save the clip without that part", off: !v || !hasCut, run: () => void removePart() },
          { label: "Copy for Discord", key: kh("share"), off: !v || isSound, run: share },
          { label: "Copy this frame as a picture", key: kh("copy-frame"), off: isSound, run: () => void copyFrame() },
          { label: "Save this frame as PNG", off: isSound, run: () => void saveFrame() },
          { label: "Annotate this frame…", off: isSound, run: () => void annotateFrame() },
          { label: "Send to the editor's media bin", key: kh("to-editor"), run: () => props.onEditor([path], "add") },
          { label: "Open in the editor (new project)", key: kh("open-editor"), run: () => props.onEditor([path], "open") },
        ],
      },
      {
        title: "This file",
        rows: [
          { label: meta?.favorite ? "Unstar" : "Star", key: kh("star"), off: !meta, run: () => meta && void props.onToggleFavorite(meta) },
          { label: "Rename…", key: kh("rename"), run: () => setRenaming(title) },
          { label: "Show in folder", run: () => props.onReveal(path) },
          { label: "Copy the path", run: () => void copyText(path).then(() => say("Path copied")) },
          { label: "Open with the Windows player", run: () => void lastshot.openClip(path) },
          { label: "Move to the Recycle Bin", key: kh("delete"), danger: true, run: () => void remove() },
          { label: "Delete permanently…", key: kh("delete-permanent"), danger: true, run: () => void remove(true) },
        ],
      },
    ];
  };
  const toggleShuffleSay = () => {
    q.toggleShuffle();
    say(q.shuffle ? "Shuffle off" : "Shuffle on");
  };

  const moreItems = (): PopMenuItem[] => [
    { label: "Open in the editor (new project)", key: kh("open-editor"), run: () => props.onEditor([path], "open") },
    ...(props.onPopOut && meta && isVideo && !isSound ? [{ label: "Pin to screen (on top of other apps)", run: () => props.onPopOut!(meta) }] : []),
    ...(props.onNewWindow ? [{ label: "Move to a window of its own", run: props.onNewWindow }] : []),
    { label: onTop ? "Stop keeping this window on top" : "Keep this window on top", key: kh("on-top"), run: () => void toggleOnTop() },
    "-",
    ...(isSound
      ? []
      : [
          { label: "Copy this frame as a picture", key: kh("copy-frame"), run: () => void copyFrame() },
          { label: "Pin this frame to screen (on top of other apps)", run: () => void pinFrame() },
          { label: "Save this frame as PNG", run: () => void saveFrame() },
          { label: "Annotate this frame (draw, arrows, text)…", run: () => void annotateFrame() },
        ]),
    "-",
    ...((["ask", "always", "never"] as ResumeMode[]).map((m) => ({
      label: `${m === "ask" ? "Resume where you left off: ask" : m === "always" ? "Resume where you left off: always" : "Resume where you left off: never"}${resume.mode === m ? "  ✓" : ""}`,
      run: () => {
        resume.setMode(m);
        say(m === "never" ? "Files start from the beginning" : m === "always" ? `Files over ${RESUME_MIN_DURATION} s resume at once` : `Files over ${RESUME_MIN_DURATION} s offer to resume`);
      },
    })) as PopMenuItem[]),
    "-",
    { label: "Rename…", key: kh("rename"), run: () => setRenaming(title) },
    { label: "Copy the path", run: () => void copyText(path).then(() => say("Path copied")) },
    { label: "Show in folder", run: () => props.onReveal(path) },
    { label: "Open with the Windows player", run: () => void lastshot.openClip(path) },
    "-",
    { label: "Move to the Recycle Bin (hold Shift: delete for good)", key: kh("delete"), danger: true, run: (ev) => void remove(!!ev?.shiftKey) },
  ];

  /** Right-click on the picture: playback and view first, then everything the "…" menu has. */
  const picItems = (): PopMenuItem[] => {
    const a = api.current;
    return [
      ...(isVideo ? [{ label: playing ? "Pause" : "Play", run: toggle } as PopMenuItem] : []),
      ...(isSound ? [] : [
        { label: "Fit the whole picture", run: () => a?.fit() },
        { label: "100 %", run: () => a?.zoom100() },
        { label: "Fill the view", run: () => a?.fill() },
        { label: "Turn right 90°", run: () => a?.turn(90) },
        { label: "Mirror left to right", run: () => a?.mirror() },
        { label: tools ? "Hide the view tools" : "Show the view tools", key: kh("tools"), run: toggleTools },
      ] as PopMenuItem[]),
      "-",
      ...moreItems(),
    ];
  };

  const openBigMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    setBigMenu({ right: r.right, top: r.top, bottom: r.bottom });
  };

  const top = (
    <div
      className={cn(
        // A container: labels drop by the bar's own width (a split tab, the side panel open), not the window's.
        "@container flex h-11 shrink-0 items-center gap-1 px-2",
        floating ? "bg-gradient-to-b from-black/75 to-transparent text-white" : "border-b border-line bg-surface",
      )}
      onPointerMove={poke}
    >
      {props.onBack && (
        <button
          type="button"
          className={cn(textBtn, "gap-1 px-2")}
          onClick={props.onBack}
          title={tip(`Back to ${props.backLabel ?? "Files"}, where you were`, "exit")}
          aria-label={`Back to ${props.backLabel ?? "Files"}`}
          data-testid="viewer-back"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" aria-hidden="true"><path d="M10 3L5 8l5 5" /></svg>
          <span className="max-w-[160px] truncate @max-[700px]:hidden">{props.backLabel ?? "Files"}</span>
        </button>
      )}
      <button
        type="button"
        className={cn(textBtn, "px-2")}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: r.left, y: r.bottom + 4, kind: "open" });
        }}
        title={withKeys("Open a file or folder, add to the list, recent files", CLIPVIEW_SCOPE, "open")}
        aria-label="Open"
        aria-haspopup="menu"
        data-testid="viewer-open"
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h4l1.3 1.5H14v6.5H2z" /></svg>
        <span className="@max-[700px]:hidden">Open</span>
        <svg viewBox="0 0 10 10" className="h-2 w-2 fill-none stroke-current" strokeWidth="1.5"><path d="M2 3.5l3 3 3-3" /></svg>
      </button>
      <div className="mx-1.5 flex min-w-0 flex-1 items-baseline gap-2">
        {renaming !== null ? (
          <input
            autoFocus
            defaultValue={renaming}
            className="h-7 min-w-0 flex-1 rounded border border-accent bg-app px-2 text-[13px] text-ink outline-none"
            onFocus={(e) => {
              const v = e.currentTarget.value;
              const dot = v.lastIndexOf(".");
              e.currentTarget.setSelectionRange(0, dot > 0 ? dot : v.length);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void doRename(e.currentTarget.value);
              if (e.key === "Escape") setRenaming(null);
              e.stopPropagation();
            }}
            onBlur={(e) => void doRename(e.currentTarget.value)}
          />
        ) : (
          <span
            className="min-w-[3.5rem] truncate text-[13px] font-semibold"
            title={`${path}\n${tip("Double-click to rename", "rename")}`}
            onDoubleClick={() => setRenaming(title)}
            data-testid="viewer-title"
          >
            {title}
          </span>
        )}
        <span className={cn("min-w-0 shrink-[100] truncate font-mono text-[10.5px] @max-[640px]:hidden", floating ? "text-white/70" : "text-ink-4")}>
          {(isPicture && picture
            ? // A picture has no clip facts: its own size and the file's, as Photos shows them.
              [`${picture.naturalWidth}×${picture.naturalHeight}`, (() => {
                const f = folderSeen.current?.facts.get(keyOf(path));
                return f?.size ? formatBytes(f.size) : null;
              })()]
            : [meta?.width && meta?.height ? `${meta.width}×${meta.height}` : null, meta?.fps ? `${Math.round(meta.fps)} fps` : null, meta?.size_bytes ? formatBytes(meta.size_bytes) : null]
          )
            .filter(Boolean)
            .join(" · ")}
        </span>
        {meta && <SoundBadge clip={meta} className="shrink-0" />}
      </div>
      {meta && (
        <button
          type="button"
          className={cn(iconBtn, meta.favorite && "text-amber-400 hover:text-amber-300")}
          onClick={() => void props.onToggleFavorite(meta)}
          title={tip(meta.favorite ? "Unstar" : "Star", "star")}
          aria-label="Star"
          aria-pressed={meta.favorite}
        >
          <svg viewBox="0 0 16 16" className={cn("h-4 w-4", meta.favorite ? "fill-current" : "fill-none stroke-current")} strokeWidth="1.3">
            <path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" />
          </svg>
        </button>
      )}
      <button type="button" className={cn(textBtn, "@max-[520px]:hidden")} onClick={() => props.onEditor([path], "add")} title={tip("Send to the editor's media bin (drag it onto the timeline from there)", "to-editor")} data-testid="viewer-to-editor">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.4"><path d="M2.5 4h11M2.5 8h6M2.5 12h8M12 9.5v5M9.5 12h5" /></svg>
        <span className="@max-[900px]:hidden">Send to editor</span>
      </button>
      {isVideo && !isSound && (
        <button type="button" className={textBtn} onClick={share} title={tip("Copy for Discord: under the size limit, ready to paste (the in–out part when set)", "share")} data-testid="viewer-share">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.4"><path d="M8 2v8M4.5 5.5L8 2l3.5 3.5M3 10v3h10v-3" /></svg>
          <span className="@max-[800px]:hidden">For Discord</span>
        </button>
      )}
      <button
        type="button"
        className="flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-[12px] font-semibold text-white transition-colors hover:bg-accent-hover"
        onClick={() => void copy()}
        title={tip(hasCut ? "Copy the in–out part (lossless), ready to paste" : "Copy the clip, ready to paste", "copy")}
        data-testid="viewer-copy"
      >
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5"><rect x="5" y="5" width="8.5" height="8.5" rx="1.2" /><path d="M3 10.5V3.8C3 3.3 3.3 3 3.8 3h6.7" /></svg>
        {hasCut ? "Copy part" : "Copy"}
      </button>
      <button
        type="button"
        className={iconBtn}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu({ x: r.right - 280, y: r.bottom + 4, kind: "more" });
        }}
        title="More: open in editor, pin to screen, frame to PNG, rename, show in folder, delete"
        aria-label="More"
        data-testid="viewer-more"
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>
      </button>
    </div>
  );

  const listActive = q.items.length > 1 || !q.folderMode;
  const transport = (
    <div
      className={cn("@container shrink-0 px-3 pb-2 pt-1.5", floating ? "bg-gradient-to-t from-black/80 to-transparent text-white" : "border-t border-line bg-surface")}
      onPointerMove={poke}
      // A pointer resting on the bar keeps it (else it fades under the pointer and the next click hits the picture).
      onPointerEnter={() => (holdBars.current = true)}
      onPointerLeave={() => {
        holdBars.current = false;
        poke();
      }}
      data-testid="viewer-transport"
    >
      {/* Scrub bar: 32 px tall to hit, a thin line to look at */}
      {isVideo && (
        <div
          ref={barRef}
          className="group relative h-8 cursor-pointer touch-none"
          onPointerDown={scrubDown}
          onPointerMove={scrubHover}
          onPointerLeave={() => setHover(null)}
          onWheel={barWheel}
          role="slider"
          tabIndex={0}
          aria-label="Position"
          aria-valuemin={0}
          aria-valuemax={Math.round(dur)}
          aria-valuenow={Math.round(time)}
          aria-valuetext={`${clock(time)} of ${clock(dur)}`}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              e.stopPropagation();
              seek(now() + (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 1 : 5));
            }
          }}
          data-testid="viewer-scrub"
        >
          {showWave ? (
            <WaveCanvas wave={wave!} dur={dur} color={floating ? "rgba(255,255,255,0.34)" : "--color-ink-4"} className="pointer-events-none absolute inset-x-0 top-1 block h-6 w-full opacity-80" testId="viewer-wave" />
          ) : (
            <>
              <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-white/15 transition-[height] group-hover:h-2" />
              {buffered.map(([a, b], i) => (
                <div key={i} className="pointer-events-none absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-white/25 group-hover:h-2" style={{ left: pct(a), width: pct(b - a) }} data-testid="viewer-buffered" />
              ))}
            </>
          )}
          {fr.range && fr.done > 0 && dur > 0 && (
            // The prepared part (a strip under the bar, with or without the wave): frames step and scrub at once there.
            <div
              className={cn("pointer-events-none absolute bottom-0 h-[3px] rounded-full", fr.explicit ? "bg-emerald-400/80" : "bg-emerald-400/40")}
              style={{ left: pct(fr.range.from), width: pct(Math.max(0, fr.range.to - fr.range.from) * (fr.state === "preparing" ? Math.min(1, fr.done / Math.max(1, fr.total)) : 1)) }}
              data-testid="viewer-prepared-band"
            />
          )}
          {hasCut && (
            <div className="absolute top-1/2 h-2.5 -translate-y-1/2 rounded-sm bg-accent/45 ring-1 ring-accent" style={{ left: pct(Math.min(cutA!, cutB!)), width: `calc(${pct(Math.abs(cutB! - cutA!))})` }} title="In–out part" />
          )}
          {ab.a !== null && ab.b !== null && (
            <div className="pointer-events-none absolute top-1/2 h-3 -translate-y-1/2 rounded-sm bg-amber-400/25 ring-1 ring-amber-400/70" style={{ left: pct(Math.min(ab.a, ab.b)), width: pct(Math.abs(ab.b - ab.a)) }} data-testid="viewer-ab-range" />
          )}
          {showWave ? (
            <div ref={fillRef} className="pointer-events-none absolute left-0 top-1 h-6 overflow-hidden" style={{ width: pct(time) }}>
              <WaveCanvas wave={wave!} dur={dur} color="--color-accent" width={barW} className="block h-6 max-w-none" />
            </div>
          ) : (
            <div ref={fillRef} className="pointer-events-none absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-accent group-hover:h-2" style={{ width: pct(time) }} />
          )}
          {ab.a !== null && <div className="pointer-events-none absolute top-1 h-6 w-0.5 bg-amber-400" style={{ left: pct(ab.a) }} title="Loop A" />}
          {ab.b !== null && <div className="pointer-events-none absolute top-1 h-6 w-0.5 bg-amber-400" style={{ left: pct(ab.b) }} title="Loop B" />}
          {prefs.barMarkers && markers.map((m, i) => (
            <div key={i} className="pointer-events-none absolute top-1 h-2 w-2 -translate-x-1/2 rotate-45 bg-emerald-400" style={{ left: pct(m) }} title={`Marker ${clock(m)}`} data-testid="viewer-marker" />
          ))}
          <div ref={knobRef} className={cn("pointer-events-none absolute -translate-x-1/2 bg-white shadow", showWave ? "top-0.5 h-7 w-0.5 rounded-full" : "top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full")} style={{ left: pct(time) }} />
          {hover && (
            <div className="pointer-events-none absolute bottom-9 z-20 -translate-x-1/2 overflow-hidden rounded-md border border-line-3 bg-black shadow-lg" style={{ left: Math.max(isSound ? 40 : 84, Math.min((scrubRef.current?.clientWidth ?? 0) - (isSound ? 40 : 84), hover.x)) }} data-testid="viewer-hover">
              {!isSound && <canvas ref={thumbCanvas} width={160} height={90} className="block w-40" />}
              <div className={cn("bg-black/80 px-1.5 py-0.5 text-center font-mono text-[10.5px] text-white", isSound && "min-w-16")}>
                {clockMs(snap(hover.t))}
                {prefs.frameNo && !isSound ? ` · f ${Math.round(snap(hover.t) * fps)}` : ""}
              </div>
            </div>
          )}
        </div>
      )}
      {/* Controls. Left: where you are and how you move. Right: what you can switch. The rest is in the menu at the far right. */}
      <div className="mt-1 flex items-center gap-0.5">
        <button type="button" className={iconBtn} onClick={() => void walk(-1)} title={tip("Previous in the list", "prev")} aria-label="Previous in the list" data-testid="viewer-prev">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4 3h1.5v10H4zM13 3v10L6.5 8z" /></svg>
        </button>
        {isVideo && (
          <button type="button" className={iconBtn} onClick={toggle} title={withKeys(playing ? "Pause" : "Play", "viewer", "play") + " (or Space)"} aria-label={playing ? "Pause" : "Play"} data-testid="viewer-play">
            {playing ? (
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4 3h3v10H4zM9 3h3v10H9z" /></svg>
            ) : (
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4.5 2.8v10.4L13 8z" /></svg>
            )}
          </button>
        )}
        <button type="button" className={iconBtn} onClick={() => void walk(1)} title={tip("Next in the list", "next")} aria-label="Next in the list" data-testid="viewer-next">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M10.5 3H12v10h-1.5zM3 3v10l6.5-5z" /></svg>
        </button>
        {isVideo && !isSound && (
          <>
            <button type="button" className={cn(iconBtn, "@max-[640px]:hidden")} onClick={() => stepFrames(-1)} title={withKeys("One frame back", "viewer", "frame-back")} aria-label="One frame back">
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><path d="M3 3h1.5v10H3zM13 3v10L6 8z" /></svg>
            </button>
            <button type="button" className={cn(iconBtn, "@max-[640px]:hidden")} onClick={() => stepFrames(1)} title={withKeys("One frame on", "viewer", "frame-on")} aria-label="One frame on">
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><path d="M11.5 3H13v10h-1.5zM3 3v10l7-5z" /></svg>
            </button>
            {!isSound && (
              <button
                type="button"
                className={cn(textBtn, "relative h-7 gap-1 px-1.5 text-[11.5px] @max-[640px]:hidden", fr.explicit && fr.state !== "idle" && "text-accent-fg", fr.explicit && fr.state === "ready" && "bg-accent/15")}
                onClick={() => prepareFrames()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openFramesMenu();
                }}
                title={tip(frTip, "prepare-frames")}
                aria-label="Prepare frames"
                aria-pressed={fr.explicit && fr.state === "ready"}
                data-testid="viewer-prepare-frames"
                data-state={fr.state}
              >
                {/* A film strip with a bolt: frames made ready. */}
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.3">
                  <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
                  <path d="M4.5 2.5v11M11.5 2.5v11" />
                  <path d="M8.6 5 7 8.2h2L7.4 11" strokeLinejoin="round" />
                </svg>
                {/* A name and the state, readable at a glance (the user could not find an icon alone). */}
                <span className="@max-[900px]:hidden">Frames</span>
                {fr.explicit && fr.state === "preparing" ? (
                  <span className="rounded bg-accent px-1 font-mono text-[10px] leading-[14px] text-white" data-testid="viewer-prepare-progress">
                    {frPct}%
                  </span>
                ) : fr.explicit && fr.state === "ready" && fr.range ? (
                  <span className="font-mono text-[10px] text-emerald-400 @max-[1100px]:hidden" data-testid="viewer-prepare-range">
                    {clock(fr.range.from)}–{clock(fr.range.to)}
                  </span>
                ) : null}
              </button>
            )}
          </>
        )}
        {isVideo &&
          (editTime !== null ? (
            <input
              autoFocus
              value={editTime}
              onChange={(e) => setEditTime(e.currentTarget.value)}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  const t = parseClock(editTime, now());
                  if (t === null) say("Type a time like 1:23, 90 or +10");
                  else seek(t);
                  setEditTime(null);
                } else if (e.key === "Escape") setEditTime(null);
              }}
              onBlur={() => setEditTime(null)}
              className="ml-1.5 h-6 w-24 rounded border border-accent bg-app px-1.5 font-mono text-[11.5px] tabular-nums text-ink outline-none"
              aria-label="Go to a time"
              placeholder="1:23"
              data-testid="viewer-time-input"
            />
          ) : (
            <span className="ml-1.5 flex shrink-0 items-center whitespace-nowrap font-mono text-[11.5px] tabular-nums">
              <button type="button" className="select-text rounded px-1 hover:bg-white/10" onClick={() => setEditTime(clock(now(), false))} title={withKeys("Click to type a time and jump there (1:23, 90, +10)", CLIPVIEW_SCOPE, "goto")} data-testid="viewer-time">
                {clock(time, !playing, fps)}
              </button>
              <button
                type="button"
                className={cn("rounded px-1 hover:bg-white/10", floating ? "text-white/60" : "text-ink-4")}
                onClick={() => setPrefs({ remaining: !prefs.remaining })}
                title={prefs.remaining ? "Showing the time left; click for the total" : "Showing the total; click for the time left"}
                data-testid="viewer-duration"
              >
                / {prefs.remaining ? `-${clock(Math.max(0, dur - time))}` : clock(dur)}
              </button>
            </span>
          ))}
        {!isVideo && pos && <span className="ml-2 font-mono text-[11.5px] tabular-nums text-ink-3">{pos.i} / {pos.n}</span>}
        <div className="flex-1" />
        {/* Cut */}
        {isVideo && (
          <div className={cn("mr-1 flex items-center gap-0.5 rounded-lg px-0.5 @max-[1000px]:hidden", floating ? "" : "bg-app/60")} role="group" aria-label="Cut">
            <button type="button" className={cn(textBtn, "h-7 px-2 font-mono", cut.a !== null && "text-accent-fg")} onClick={() => setCut((c) => ({ ...c, a: now() }))} title={tip("In: the part starts here", "in")} data-testid="viewer-in">
              [ I
            </button>
            <button type="button" className={cn(textBtn, "h-7 px-2 font-mono", cut.b !== null && "text-accent-fg")} onClick={() => setCut((c) => ({ ...c, b: now() }))} title={tip("Out: the part ends here", "out")} data-testid="viewer-out">
              O ]
            </button>
            {hasCut && (
              <>
                <span className="px-1 font-mono text-[11px] text-ink-3">{clock(Math.abs(cutB! - cutA!))}</span>
                <button type="button" className={cn(textBtn, "h-7")} onClick={() => void savePart()} title={tip("Save the part as a new clip (lossless, starts at the nearest keyframe)", "save-part")} data-testid="viewer-save-part">
                  Save part
                </button>
                <button type="button" className={cn(textBtn, "h-7")} onClick={() => void removePart()} title="Save the clip without this part (a new clip)" data-testid="viewer-remove-part">
                  Remove part
                </button>
                <button type="button" className={cn(iconBtn, "h-7 w-7")} onClick={() => setCut({ a: null, b: null })} title={tip("Clear in and out", "clear-cut")} aria-label="Clear in and out">
                  <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 stroke-current" strokeWidth="1.4"><path d="M2 2l6 6M8 2l-6 6" /></svg>
                </button>
              </>
            )}
          </div>
        )}
        {isPicture && q.items.some((x) => PICTURE.test(x)) && q.items.length > 1 && (
          <button type="button" className={cn(iconBtn, slideshow.on && "bg-accent/15 text-accent-fg")} onClick={toggleSlideshow} title={tip(slideshow.on ? "Stop the slideshow" : `Slideshow: a picture every ${slideshow.interval} s`, "slideshow")} aria-label="Slideshow" aria-pressed={slideshow.on} data-testid="viewer-slideshow-top">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4.5 2.8v10.4L13 8z" /></svg>
          </button>
        )}
        {isVideo && (
          <button type="button" className={cn(iconBtn, "h-7 w-7 @max-[860px]:hidden", scrubMode && "bg-accent/20 text-accent-fg")} onClick={() => setScrubMode((m) => !m)} title={tip("Scrub mode: drag on the picture to sweep through the clip (Shift+drag: frame by frame)", "scrub-mode")} aria-pressed={scrubMode} aria-label="Scrub mode" data-testid="viewer-scrub-mode">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M1.5 8h13M4 5.5L1.5 8 4 10.5M12 5.5L14.5 8 12 10.5" /></svg>
          </button>
        )}
        {isVideo && (
          <button
            type="button"
            className={cn(textBtn, "h-7 px-1.5 font-mono text-[11px]", sub.active && "text-accent-fg")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: Math.max(8, r.left - 120), y: Math.max(8, r.top - 330), kind: "subs" });
            }}
            title={withKeys("Subtitles and audio tracks", CLIPVIEW_SCOPE, "subs")}
            aria-label="Subtitles"
            data-testid="viewer-subs"
          >
            CC{sub.active ? " ✓" : ""}
          </button>
        )}
        {isVideo && (
          <button
            type="button"
            className={cn(textBtn, "h-7 w-12 justify-center font-mono", settings.speed !== 1 && "text-accent-fg")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              // The menu's real height (rows of 28, one divider, padding), so it sits right above the button at any window height; PopMenu scrolls it when the window is shorter.
              const h = (SPEEDS.length + 1) * 28 + 9 + 12;
              setMenu({ x: r.left - 40, y: Math.max(8, r.top - 4 - h), kind: "speed" });
            }}
            title={withKeys("Speed (J slower, L faster, Backspace normal)", "viewer", "faster")}
            data-testid="viewer-speed"
          >
            {settings.speed}×
          </button>
        )}
        {isVideo && (
          <button
            type="button"
            className={cn(textBtn, "h-7 px-2 font-mono text-[11px] @max-[760px]:hidden", (ab.a !== null || ab.b !== null) && "text-amber-400")}
            onClick={markLoop}
            title={withKeys("A–B loop: first click sets A, the second B, the third clears", "viewer", "loop-a")}
            data-testid="viewer-ab"
          >
            {ab.a === null ? "A–B" : ab.b === null ? "A–…" : "A–B ✓"}
          </button>
        )}
        <button
          type="button"
          className={cn(iconBtn, "@max-[720px]:hidden", tools && "bg-accent/15 text-accent-fg", isSound && "hidden")}
          onClick={toggleTools}
          title={tip("View tools: zoom, turn, mirror, grid, colour, crop, compare", "tools")}
          aria-label="View tools"
          aria-pressed={tools}
          data-testid="viewer-tools-toggle"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7" /><circle cx="10.5" cy="4.5" r="1.5" /><circle cx="5.5" cy="11.5" r="1.5" /></svg>
        </button>
        {listActive && (
          <button type="button" className={cn(iconBtn, "@max-[680px]:hidden", q.shuffle && "bg-accent/15 text-accent-fg")} onClick={toggleShuffleSay} title={tip(q.shuffle ? "Shuffle: on" : "Shuffle: off", "shuffle")} aria-pressed={q.shuffle} aria-label="Shuffle" data-testid="viewer-bar-shuffle">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h2.5c3 0 4 7 7 7H14M2 11.5h2.5c1 0 1.8-.8 2.5-2M9 6.5c.7-1.2 1.5-2 2.5-2H14M12.5 3l1.8 1.5-1.8 1.5M12.5 10l1.8 1.5-1.8 1.5" /></svg>
          </button>
        )}
        <button type="button" className={cn(iconBtn, "relative @max-[680px]:hidden", repeat !== "off" && "bg-accent/15 text-accent-fg")} onClick={cycleRepeat} title={tip(repeat === "off" ? "Repeat: off" : repeat === "one" ? "Repeat: this one" : "Repeat: the whole list", "repeat")} aria-label={`Repeat ${repeat}`} data-testid="viewer-bar-repeat">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M3 7V6a2 2 0 012-2h8M11 1.5L13.2 4 11 6.5M13 9v1a2 2 0 01-2 2H3M5 9.5L2.8 12 5 14.5" /></svg>
          {repeat === "one" && <span className="pointer-events-none absolute bottom-0.5 right-0.5 text-[9px] font-bold leading-none">1</span>}
        </button>
        {isVideo && (
          <div className="group/vol flex items-center">
            <button type="button" className={iconBtn} onClick={() => setVol((v) => ({ ...v, muted: !v.muted }))} title={tip(vol.muted ? "Unmute" : "Mute", "mute")} aria-label="Mute">
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4">
                <path d="M2.5 6h2.5L8.5 3v10L5 10H2.5z" className="fill-current" />
                {vol.muted || vol.v === 0 ? <path d="M11 6l3.5 4M14.5 6L11 10" /> : <path d="M11 5.5c1 1.4 1 3.6 0 5M12.8 4c1.8 2.3 1.8 5.7 0 8" />}
              </svg>
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={vol.muted ? 0 : vol.v}
              onChange={(e) => setVol({ v: Number(e.currentTarget.value), muted: false })}
              className="w-0 opacity-0 transition-all group-hover/vol:w-20 group-hover/vol:opacity-100 focus:w-20 focus:opacity-100"
              aria-label="Volume"
              title={withKeys("Volume", CLIPVIEW_SCOPE, "vol-up")}
            />
          </div>
        )}
        {/* The playlist: always here, with where you are in it. */}
        <button
          type="button"
          className={cn(textBtn, "h-8 gap-1.5 px-2", panel && "bg-surface-2 text-accent-fg")}
          onClick={() => setPanel((o) => !o)}
          title={tip(panel ? "Close the playlist" : `Playlist: ${q.items.length} ${q.items.length === 1 ? "item" : "items"}. Reorder, add, shuffle, repeat`, "playlist")}
          aria-label="Playlist"
          aria-pressed={panel}
          data-testid="viewer-playlist-toggle"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4h9M2 8h9M2 12h5M12.5 9.5v4M10.5 11.5h4" /></svg>
          {q.items.length > 1 && <span className="font-mono text-[11.5px] tabular-nums" data-testid="viewer-playlist-count">{pos ? `${pos.i}/${pos.n}` : q.items.length}</span>}
        </button>
        {isVideo && !isSound && (
          <>
            <button type="button" className={cn(iconBtn, "@max-[720px]:hidden")} onClick={() => void copyFrame()} title={tip("Copy this frame as a picture", "copy-frame")} aria-label="Copy frame" data-testid="viewer-copy-frame">
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><rect x="2" y="4" width="9" height="9" rx="1.2" /><path d="M5 4V2.8c0-.5.4-.8.8-.8h7.4c.5 0 .8.4.8.8v7.4c0 .5-.4.8-.8.8H11M3.5 11.5l2.5-3 2 2 1-1 1.5 2" /></svg>
            </button>
            <button type="button" className={cn(iconBtn, "@max-[720px]:hidden")} onClick={() => void pinFrame()} title="Pin this frame to screen: stays on top of other apps" aria-label="Pin frame" data-testid="viewer-pin-frame">
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M9.5 2.5l4 4-2 .8-2.3 2.3.3 2.9-1 1-2.4-2.4L3 14.2M6.1 10.1L3.7 7.7l1-1 2.9.3 2.3-2.3z" /></svg>
            </button>
          </>
        )}
        <button type="button" className={cn(iconBtn, clean && "text-accent-fg", "@max-[560px]:hidden")} onClick={() => setClean((c) => !c)} title={tip("Clean view: hide the bars", "clean")} aria-label="Clean view" data-testid="viewer-clean">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><rect x="2" y="3" width="12" height="10" rx="1.2" /><path d="M2 5.5h12M2 10.5h12" strokeDasharray="1.5 1.5" /></svg>
        </button>
        <button type="button" className={iconBtn} onClick={() => props.onFullscreen(!fullscreen)} title={tip(fullscreen ? "Leave full screen" : "Full screen", "fullscreen")} aria-label="Full screen" data-testid="viewer-fullscreen">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5">
            {fullscreen ? <path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" /> : <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" />}
          </svg>
        </button>
        <button type="button" className={cn(iconBtn, bigMenu && "bg-surface-2 text-ink")} onClick={openBigMenu} title="Every control and its key: open, playback, speed, playlist, subtitles, view, cut, share" aria-label="All controls" aria-haspopup="menu" data-testid="viewer-controls">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5"><path d="M2.5 4h11M2.5 8h11M2.5 12h11" /></svg>
        </button>
      </div>
    </div>
  );

  const source = isPicture ? picture : video;
  /**
   * Opening things (a drop, a paste): plain = play them (several become the list), Shift = add to the end,
   * Ctrl or Alt = play next. Dropped on the playlist they are added (Ctrl or Alt: play next). Subtitle files load for this file.
   */
  const openThings = async (things: { path: string; dir?: boolean }[], mods: { shift: boolean; alt: boolean; onList: boolean }) => {
    const { media, subs, skipped } = await q.expand(things);
    if (subs.length) await sub.loadMany(subs);
    if (!media.length) {
      if (!subs.length) props.onToast("warn", "Nothing Lastshot can play there", "It plays video, audio and pictures, and opens folders and M3U playlists.");
      return;
    }
    if (mods.alt) q.playNextMany(media);
    else if (mods.shift || mods.onList) q.addMedia(media, false);
    else {
      q.replaceWith(media);
      if (media.length > 1) {
        setPanel(true);
        modulePrefs.setSide({ tab: "queue" });
      }
    }
    if (skipped) say(`${media.length} added · ${skipped} other ${skipped === 1 ? "file" : "files"} skipped`);
  };
  const openRef = useRef(openThings);
  openRef.current = openThings;
  const onDropFiles = (e: React.DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDropping(false);
    // The Folder tab takes its own drops (move or copy into that folder, as in Files).
    if ((e.target as HTMLElement).closest?.("[data-fv-folder]")) return setDropping(false);
    const mods = { shift: e.shiftKey, alt: e.altKey || e.ctrlKey, onList: !!(e.target as HTMLElement).closest?.("[data-playlist]") };
    const resolved = droppedPaths(e.dataTransfer);
    void (async () => {
      const items = await resolved;
      if (!items.length) return props.onToast("warn", "Could not read the dropped files", "Windows did not say where they are. Use Add files in the playlist.");
      await openThings(items, mods);
    })();
  };
  // Paste a path (or several, one per line, quotes and all), copied files, or a copied picture: they open like a drop.
  // The listener is added once; it reads the latest handlers through refs.
  useEffect(() => {
    if (!active) return;
    // A path with a known file ending is a file; anything else is read as a folder.
    const asThing = (p: string) => ({ path: p, dir: !(LISTED.test(p) || PLAYLIST_FILE.test(p) || SUBTITLE_FILE.test(p)) });
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const lines = (e.clipboardData?.getData("text") ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/^"(.*)"$/, "$1"))
        .filter((l) => /^([a-zA-Z]:[\\/]|\\\\)/.test(l));
      const mods = { shift: false, alt: false, onList: false };
      const image = Array.from(e.clipboardData?.items ?? []).find((i) => i.kind === "file" && i.type.startsWith("image/"));
      if (lines.length) {
        e.preventDefault();
        void openRef.current(lines.map(asThing), mods);
      } else if (image) {
        // A screenshot or copied picture: it is saved as a PNG (Screenshots folder) and shown.
        const file = image.getAsFile();
        if (!file) return;
        e.preventDefault();
        const reader = new FileReader();
        reader.onload = () => {
          void savePng(String(reader.result), stampName("Pasted picture"))
            .then((p) => openRef.current([{ path: p }], mods))
            .catch((err) => props.onToast("err", "Could not open the pasted picture", errText(err)));
        };
        reader.readAsDataURL(file);
      } else if (!Array.from(e.clipboardData?.items ?? []).some((i) => i.kind === "file")) {
        void files.clipboardFiles().then(({ paths }) => paths.length && void openRef.current(paths.map(asThing), mods));
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  // Every file shown goes on the recent list (Open → recent).
  useEffect(() => {
    pushRecent(path);
  }, [path]);
  const addFiles = () => doAddFiles();
  const subsMenu = (): PopMenuItem[] => {
    const at = (video as unknown as { audioTracks?: { length: number; [i: number]: { enabled: boolean; label: string; language: string } } } | null)?.audioTracks;
    const audio: PopMenuItem[] = [];
    if (at && at.length > 1) {
      audio.push("-");
      for (let i = 0; i < at.length; i++) {
        const t = at[i];
        audio.push({
          label: `Audio: ${t.label || t.language || `Track ${i + 1}`}${t.enabled ? "  ✓" : ""}`,
          run: () => {
            for (let k = 0; k < at.length; k++) at[k].enabled = k === i;
          },
        });
      }
    }
    return [
      { label: `Subtitles off${sub.active ? "" : "  ✓"}`, key: kh("subs"), run: () => sub.setActive(null) },
      ...sub.tracks.map(
        (t) =>
          ({
            label: t.image ? `${t.label}  (picture subtitles, not supported yet)` : `${t.label}  ·  ${sub.sourceText[t.source]}${sub.active?.id === t.id ? "  ✓" : ""}`,
            run: () => sub.setActive(t.id),
            off: !!t.image,
          }) as PopMenuItem,
      ),
      { label: "Load a subtitle file (.srt, .vtt, .ass)…", run: () => void sub.pick() },
      { label: `Show subtitles when a video has them${sub.showByDefault ? "  ✓" : ""}`, run: () => sub.setShowByDefault(!sub.showByDefault) },
      "-",
      { label: `Subtitles earlier by 0.1 s${sub.delay ? `  (now ${sub.delay > 0 ? "+" : ""}${sub.delay.toFixed(1)} s)` : ""}`, key: kh("sub-earlier"), run: () => sub.bumpDelay(-0.1), off: !sub.active },
      { label: "Subtitles later by 0.1 s", key: kh("sub-later"), run: () => sub.bumpDelay(0.1), off: !sub.active },
      { label: "Reset the subtitle delay", run: sub.resetDelay, off: !sub.delay },
      { label: "Previous subtitle line", key: kh("sub-prev"), run: () => jumpLine(-1), off: !sub.active },
      { label: "Next subtitle line", key: kh("sub-next"), run: () => jumpLine(1), off: !sub.active },
      { label: `Smaller text (now ${sub.size} %)`, run: () => sub.bumpSize(-1), off: !sub.active },
      { label: "Bigger text", run: () => sub.bumpSize(1), off: !sub.active },
      ...audio,
    ];
  };
  const subFont = Math.max(14, Math.min(72, paneH * 0.045)) * (sub.size / 100);
  return (
    <div
      ref={rootRef}
      className={cn("relative flex h-full w-full flex-col overflow-hidden", fullscreen ? "bg-black" : "bg-app")}
      onPointerMove={floating ? poke : undefined}
      style={floating && !barsShown ? { cursor: "none" } : undefined}
      onDragOver={(e) => {
        if (dragHasFiles(e.dataTransfer)) {
          e.preventDefault();
          setDropping(true);
        }
      }}
      onDragLeave={(e) => e.currentTarget === e.target && setDropping(false)}
      onDrop={onDropFiles}
      data-testid="clip-viewer"
      data-path={path}
    >
      {!floating && top}
      <div className="relative flex min-h-0 flex-1">
      <div ref={paneRef} className="relative min-h-0 min-w-0 flex-1 bg-black" style={scrubMode && isVideo ? { cursor: "ew-resize" } : undefined} onPointerDownCapture={frameDragDown}>
        {dropping && (
          <div className="pointer-events-none absolute inset-2 z-40 grid place-items-center rounded-lg border-2 border-dashed border-accent bg-black/60 text-[13px] font-medium text-white" data-testid="viewer-drop">
            Drop to play · Shift: add to the end · Ctrl or Alt: play next
          </div>
        )}
        {scrubHud && (
          <div className="pointer-events-none absolute left-1/2 top-3 z-20 -translate-x-1/2 rounded-md bg-black/75 px-3 py-1 font-mono text-[12px] text-white" role="status" data-testid="viewer-scrub-hud">
            {scrubHud}
          </div>
        )}
        {isVideo && ready && (
          <video
            key={`${path}#${retry}`}
            ref={videoRef}
            src={assetUrl(path)}
            playsInline
            preload="auto"
            muted
            onEnded={() => {
              // Repeat-one is done in code (Viewer restarts the clip), so a native loop never hides this event.
              if (settings.loopAll && !q.stopAfter) return;
              // An A-B loop whose B is the clip's end: Viewer jumps back to A, this is not the end of the clip.
              if (settings.ab.a !== null && settings.ab.b !== null) return;
              if (q.stopAfter) {
                q.clearStopAfter();
                say("Stopped after this one");
                return;
              }
              walk(1, true);
            }}
            onError={(e) => {
              // A format WebView2 mostly cannot decode (avi, wmv...) fails at once; the retries are for files still being written.
              if (retry < 3 && !walkRef.current && VIEWABLE.test(path)) window.setTimeout(() => setRetry((r) => (r === retry ? r + 1 : r)), 600 * (retry + 1));
              else setMissing({ text: playError(e.currentTarget.error?.code, path, meta?.size_bytes, isSound), kind: e.currentTarget.error?.code === 2 ? "drive-gone" : "other" });
            }}
            className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
          />
        )}
        {isVideo && ready && firstFrame && !isSound && (
          <video key={`t-${path}`} ref={thumbVideo} src={assetUrl(path)} muted playsInline preload="metadata" className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0" aria-hidden="true" />
        )}
        {isVideo && ready && firstFrame && nextIsMedia && nextPath && !isSound && !PICTURE.test(nextPath) && (
          <video key={`n-${nextPath}`} src={assetUrl(nextPath)} muted playsInline preload="auto" className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0" aria-hidden="true" data-testid="viewer-preload" />
        )}
        {isVideo && ready && firstFrame && nextIsMedia && nextPath && isSound && !PICTURE.test(nextPath) && (
          <audio key={`n-${nextPath}`} src={assetUrl(nextPath)} muted preload="auto" aria-hidden="true" data-testid="viewer-preload" />
        )}
        {missing ? (
          <div className="grid h-full place-items-center-safe overflow-y-auto p-4" data-testid="viewer-missing">
            <ErrorCard
              title={`Could not ${isPicture ? "open" : "play"} ${baseName(path)}`}
              text={missing.text}
              kind={missing.kind}
              details={path}
              onRetry={() => {
                setMissing(null);
                setRetry((r) => r + 1);
              }}
              actions={[
                // Its folder (as before EC1), so the user can see what is there instead.
                { label: "Show in folder", run: () => props.onReveal(dirOf(path)), testid: "viewer-missing-folder" },
                ...(q.items.length > 1 ? [{ label: "Next in the list", run: () => void walk(1), testid: "viewer-missing-next" }] : []),
                // Another player cannot open a file that is not there.
                ...(missing.kind === "missing" || missing.kind === "drive-gone" || missing.kind === "share-offline"
                  ? []
                  : [{ label: "Open with the Windows player", run: () => void lastshot.openClip(path), testid: "viewer-missing-external" }]),
                { label: "Close the tab", run: props.onClose, testid: "viewer-missing-close" },
              ]}
            />
          </div>
        ) : (
          <Viewer
            className="absolute inset-0"
            source={source}
            video={isVideo ? video : null}
            fps={fps}
            name={title.replace(/\.[^.]+$/, "")}
            background="dark"
            bar={tools && !isSound ? "show" : "none"}
            barTarget={tools && !isSound && floating ? toolsSlot : null}
            barPlace="top"
            videoBar={false}
            skipKeys={["mirror", "value"]}
            keys={active && !renaming}
            keysWhen={viewerKeysOn}
            frameGestures={isVideo && !isSound ? frameGestures : undefined}
            still={isVideo && !isSound ? stillFrame : undefined}
            stepFrames={isVideo && !isSound ? stepFrames : undefined}
            exportKeys={false}
            spacePlays
            follow="centre"
            settings={settings}
            holdLoop={q.stopAfter}
            onSettingsChange={setSettings}
            apiRef={(a: ViewerApi | null) => {
              api.current = a;
            }}
            onTap={isVideo ? toggle : undefined}
            onContext={(at) => setMenu({ ...at, kind: "pic" })}
            onDoubleClick={dblHandler(dbl, () => props.onFullscreen(!fullscreen), toggle)}
            onStatus={say}
          />
        )}
        {poster && !missing && <img src={poster} alt="" aria-hidden="true" className="pointer-events-none absolute inset-0 z-[1] h-full w-full object-contain" data-testid="viewer-poster" />}
        {isSound && !missing && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center" data-testid="viewer-sound">
            <div className="flex w-full flex-col items-center gap-3 px-8 text-center">
              {!wave && (
                <svg viewBox="0 0 24 24" className="h-16 w-16 fill-none stroke-current text-ink-4" strokeWidth="1.2" aria-hidden="true">
                  <path d="M9 18V5l11-2v13" />
                  <circle cx="6" cy="18" r="3" />
                  <circle cx="17" cy="16" r="3" />
                </svg>
              )}
              <div className="max-w-[80%] truncate text-[15px] font-semibold text-ink-2">{baseName(path).replace(/\.[^.]+$/, "")}</div>
              {wave && dur > 0 && (
                // The whole song as a wave: click or drag to go there, the wheel steps like the bar.
                <div
                  ref={bigWaveRef}
                  className="pointer-events-auto relative h-28 w-full max-w-[1100px] cursor-pointer touch-none"
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    const el = e.currentTarget;
                    el.setPointerCapture(e.pointerId);
                    const at = (x: number) => {
                      const r = el.getBoundingClientRect();
                      seek(((x - r.left) / Math.max(1, r.width)) * dur);
                    };
                    at(e.clientX);
                    const mv = (ev: PointerEvent) => at(ev.clientX);
                    const up = () => {
                      el.removeEventListener("pointermove", mv);
                      el.removeEventListener("pointerup", up);
                      el.removeEventListener("pointercancel", up);
                    };
                    el.addEventListener("pointermove", mv);
                    el.addEventListener("pointerup", up);
                    el.addEventListener("pointercancel", up);
                  }}
                  onWheel={barWheel}
                  data-testid="viewer-sound-wave"
                >
                  <WaveCanvas wave={wave} dur={dur} color="--color-ink-4" className="block h-full w-full opacity-70" />
                  <div ref={bigFillRef} className="pointer-events-none absolute inset-y-0 left-0 overflow-hidden border-r-2 border-white" style={{ width: pct(time) }}>
                    <WaveCanvas wave={wave} dur={dur} color="--color-accent" width={bigW || undefined} className="block h-28 max-w-none" />
                  </div>
                </div>
              )}
              <div className="text-[12px] text-ink-4">{playing ? "Playing" : "Space plays"} · {clock(time)} / {clock(dur)}</div>
            </div>
          </div>
        )}
        {floating && (
          // Clean view and full screen: the top bar and the view tools float over the picture and fade
          // together when the mouse rests (never while it is on them); the picture keeps its whole area.
          <div
            className={cn("absolute inset-x-0 top-0 z-10 transition-opacity duration-300", barsShown ? "opacity-100" : "pointer-events-none opacity-0")}
            onPointerEnter={() => (holdBars.current = true)}
            onPointerLeave={() => {
              holdBars.current = false;
              poke();
            }}
          >
            {top}
            {tools && !isSound && <div ref={setToolsSlot} className="px-2 pb-1" data-testid="viewer-tools-floating" />}
          </div>
        )}
        {floating && transport && (
          <div className={cn("absolute inset-x-0 bottom-0 z-10 transition-opacity duration-300", barsShown ? "opacity-100" : "pointer-events-none opacity-0")}>{transport}</div>
        )}
        {statusMsg && (
          <StatusPill onClose={() => setStatusMsg(null)} className="absolute left-1/2 top-14 z-20 -translate-x-1/2 text-[12px]">
            {statusMsg}
            {statusAct && (
              <button
                type="button"
                className="ml-2 rounded px-1.5 py-0.5 font-medium text-accent-fg hover:bg-white/10"
                onClick={() => {
                  setStatusMsg(null);
                  statusAct.run();
                }}
                data-testid="viewer-status-action"
              >
                {statusAct.label}
              </button>
            )}
          </StatusPill>
        )}
        {sub.lines.length > 0 && !missing && (
          <div
            className="pointer-events-none absolute inset-x-0 z-10 flex flex-col items-center px-6 text-center transition-[bottom] duration-200"
            style={{ bottom: floating && barsShown ? 104 : floating ? 28 : 20, fontSize: subFont, lineHeight: 1.25 }}
            data-testid="viewer-subtitle"
          >
            {sub.lines.map((c, i) => (
              <div
                key={i}
                className={cn("max-w-[90%] whitespace-pre-line font-semibold text-white", c.italic && "italic")}
                style={{ textShadow: "0 0 3px #000, 0 0 3px #000, 1px 1px 2px #000, -1px -1px 2px #000" }}
              >
                {c.text}
              </div>
            ))}
          </div>
        )}
        {resume.offer !== null && !missing && (
          <div className="absolute bottom-3 left-3 z-20 flex items-center gap-1 rounded-lg border border-line-3 bg-black/80 py-1 pl-3 pr-1 text-[12px] text-white shadow-lg" role="status" data-testid="viewer-resume">
            <span className="mr-1">Pick up where you left off?</span>
            <button type="button" className="h-7 rounded-md bg-accent px-2.5 font-semibold hover:bg-accent-hover" onClick={resume.accept} data-testid="viewer-resume-yes">
              Resume from {plainClock(resume.offer)}
            </button>
            <button type="button" className="h-7 rounded-md px-2.5 text-white/80 hover:bg-white/10 hover:text-white" onClick={resume.dismiss} data-testid="viewer-resume-no">
              Start over
            </button>
          </div>
        )}
      </div>
      {panel && (
        <SidePanel
          overlay={narrow}
          count={q.items.length}
          custom={!q.folderMode}
          onFolderOrder={() => {
            q.reset();
            modulePrefs.setSide({ tab: "folder" });
            say("Playing the folder in its order");
          }}
          onMakeList={() => {
            q.freeze();
            say("This folder is now a playlist of its own: reorder, add, save");
          }}
          folderLabel={baseName(sideOrder?.dir ?? dirOf(path)) || "Folder"}
          tip={tip}
          onClose={() => setPanel(false)}
          onKey={(e) => {
            // Space still plays and pauses from the lists (not while typing a name).
            if (e.key === " " && !e.ctrlKey && !e.altKey && !e.defaultPrevented && !(e.target as HTMLElement).closest("input,textarea,select,button,[contenteditable]")) {
              e.preventDefault();
              toggle();
            }
          }}
          folder={
            browserEl ? (
              <div className="flex min-h-0 flex-1 flex-col" data-fv-folder="">
                {browserEl}
              </div>
            ) : null
          }
          playlist={
          <PlaylistPanel
            embedded
            lengthOf={(x) => clips.find((c) => c.path === x)?.duration_seconds}
            items={q.items}
            current={path}
            missing={q.missing}
            folderMode={q.folderMode}
            shuffle={q.shuffle}
            repeat={repeat}
            slideshow={slideshow}
            hasPictures={q.items.some((x) => PICTURE.test(x))}
            tip={tip}
            onPlay={(p) => {
              walkRef.current = null;
              props.onPath(p);
            }}
            onMove={q.move}
            onRemove={q.remove}
            onPlayNext={q.playNext}
            onReveal={props.onReveal}
            onAdd={() => void addFiles()}
            onShuffle={toggleShuffleSay}
            onRepeat={cycleRepeat}
            onSlideshow={toggleSlideshow}
            onInterval={setInterval_}
            onOpenList={() => void q.openList()}
            onSaveList={() => void q.saveList()}
            onClear={() => {
              q.clear();
              say("The list is cleared (undo it in the list's menu)");
            }}
            onReset={q.reset}
            onAddFolder={() => void q.addFolder()}
            onSort={q.sort}
            onShuffleNow={q.shuffleNow}
            stopAfter={q.stopAfter}
            onStopAfter={q.toggleStopAfter}
            canUndo={q.canUndo}
            onUndo={q.undo}
            hasLast={q.hasLast()}
            onRestoreLast={q.restoreLast}
            onCopyPath={(p) => void copyText(p).then(() => say("Path copied"))}
            onClose={() => setPanel(false)}
          />
          }
        />
      )}
      </div>
      {!floating && transport}
      {permDel && (
        <PermanentDelete
          names={[baseName(path)]}
          onConfirm={deleteForGood}
          onCancel={() => setPermDel(false)}
        />
      )}
      {menu?.kind === "more" && <PopMenu at={menu} label="More" items={moreItems()} onClose={() => setMenu(null)} />}
      {menu?.kind === "pic" && <PopMenu at={menu} label="Picture" items={picItems()} onClose={() => setMenu(null)} />}
      {menu?.kind === "open" && <PopMenu at={menu} label="Open" items={openItems()} onClose={() => setMenu(null)} />}
      {bigMenu && <ControlsMenu anchor={bigMenu} label="All controls" sections={bigSections()} onClose={() => setBigMenu(null)} />}
      {menu?.kind === "subs" && <PopMenu at={menu} label="Subtitles and tracks" items={subsMenu()} onClose={() => setMenu(null)} />}
      {menu?.kind === "speed" && (
        <PopMenu
          at={{ x: menu.x, y: Math.max(8, menu.y) }}
          label="Speed"
          items={[
            ...[...SPEEDS].reverse().map((s) => ({ label: `${s}×${s === 1 ? " (normal)" : ""}${s === settings.speed ? "  ✓" : ""}`, run: () => setSpeed(s) }) as PopMenuItem),
            "-",
            { label: `Keep the pitch${prefs.keepPitch ? "  ✓" : ""}`, run: () => setPrefs({ keepPitch: !prefs.keepPitch }) },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
