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
import { isTextField } from "../lib/keyFocus";
import { volumeStyle, type VolumeStyle } from "../lib/valueControl";
import { StatusPill, usePopupLayer } from "../components/Popup";
import SpeedButton from "./SpeedButton";
import SoundBadge from "../components/SoundBadge";
import ErrorCard from "../components/ErrorCard";
import { errText, explainError, type ErrKind } from "../lib/errors";
import { frameDragTime, onScrubLanded, scrubFactor, scrubIdle, scrubSeek, sweepTime } from "../lib/scrub";
import { DECODABLE, LISTED, PICTURE, SOUND, VIEWABLE } from "./viewable";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Viewer, { DEFAULT_SETTINGS, type ViewerApi, type ViewerSettings } from "./Viewer";
import { assetUrl, lastshot, mediaServed } from "../lib/bridge";
import { dblHandler, useMediaDoubleClick } from "../lib/dblclick";
import { formatBytes, formatDuration } from "../lib/format";
import { runJob, JobCancelled, shrinkEvent } from "../lib/jobs";
import { currentKey, keyHint, withKeys } from "../lib/shortcuts";
import { useShortcuts } from "../lib/useShortcuts";
import type { ClipMetadata } from "../lib/types";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";
import PermanentDelete from "../components/PermanentDelete";
import { describeDelete } from "../lib/permDelete";
import { describeRecycle, recycleSafely } from "../lib/safeDelete";
import { cn } from "../utils/cn";
import { fs as files } from "../lib/files";
import { onAsked, restoredHere, waitsForUser } from "./startGate";
import { readTabPlace, writeTabPlace } from "./tabPlace";
import { keyOf, useLibraryDelta, useWatchDir } from "../lib/libraryStore";

import { CLIPVIEW_SCOPE, ck } from "./clipKeys";
import { useQuickEdit } from "./QuickEdit";
import { isEmpty as editEmpty } from "./cutEdit";
import { clock as plainClock, clockMs, parseClock } from "../lib/timefmt";
import { trackLookFromHeader } from "./subTrackLook";
import PlaylistPanel, { SLIDE_PAUSED_TIP } from "./PlaylistPanel";
import { useListCommands } from "./listKeys";
import { popOutCanvas } from "../popout/frames";
import SidePanel from "./SidePanel";
import { useBarFit } from "./barFit";
import { afterDeleteStep, keysElsewhere } from "./viewerGate";
import { modulePrefs, useModulePrefs } from "../fileview/prefs";
import { useQueue } from "./useQueue";
import { useSubtitles } from "./useSubtitles";
import { useResume } from "./useResume";
import { droppedPaths, dragHasFiles } from "../lib/files";
import { PLAYLIST_FILE, SUBTITLE_FILE, baseName, dirOf, parseInterval, type Repeat } from "./playlist";
import { type MenuRow, type MenuRow as MenuRowC, type MenuSection } from "./ControlsMenu";
import { buildClipMenuTree, clipLabel, clipRow, subjectOf, type ClipActionId, type ClipHandlers, type Subject } from "../lib/clipActions";
import { sharedHandlers } from "../lib/clipOps";
import { neighbourCue } from "./subs";
import { PRERENDER_MB, PRERENDER_MODES, pushRecent, readPrefs as readPrefsNow, readRecent, useViewerPrefs } from "./prefs";
import { SPEEDS, nextSpeed, NO_ADJUST, isNeutral as adjustNeutral, type Adjust } from "./math";
import MediaPanel, { type PanelTab } from "./MediaPanel";
import { useAudioFx } from "./useAudioFx";
import { VOLUME_MAXES, volumeCurve } from "./audioFx";
import { trackMenuRows, useSoundTracks } from "./useSoundTracks";
import { SoundTracksButton } from "./SoundTracksList";
import { getSink, sinkChoices, thisKind } from "../lib/sink";
import { pickChoice } from "../components/LastshotSoundRow";
import { useMediaInfo } from "./useMediaInfo";
import { useMediaSession } from "./useMediaSession";
import { onSubStyleChange, pictureRect, readSubStyle, writeSubStyle, type SubStyle } from "./subStyle";
import { aspectLabel, audioLabel, audioTracks, chapterAt, chapterJump, fpsLabel, infoRows, nextAspect } from "./mediaFacts";
import type { FileTrack } from "../lib/types";
import { copyText, savePng, stampName, withoutSourceTs } from "./io";
import { RESUME_MIN_DURATION, type ResumeMode } from "./resume";
import { LOUD_PREROLL, cancelWave, loadWave, loudFrom, moveWave, firstUnread, nextLoud, waveNow, waveSoFar, wantWaveAt, type Wave } from "./wave";
import WaveCanvas from "./WaveCanvas";
import { usePreparedFrames } from "./usePreparedFrames";
import { fmtMB, forgetIndex, frameIndexAt, framePts, framePtsNear, framePtsWhen, planSize } from "./frameCache";
import { stepTime, sameView, fitView, fillView, actualView } from "./math";
import { FrameStepper, holdStep, keyIsRepeating } from "./frameStep";
import { wheelNotches } from "./wheel";
import { takeQueue } from "./handoff";
import { cacheThumbnail, getCachedThumbnail } from "../lib/thumbCache";
import { findMoved, movedPath, type Known } from "./identity";
import { dockAsked, docksHidden as docksHiddenBy, isSilent, mediaShown, muteToggled, playlistShown } from "./toggleState";
import { Knob, Slider } from "../components/ValueControl";
import AnimBar from "./AnimBar";
import { ShareButton } from "../components/ShareMenu";
import { shareInput, shareOps, type ShareSubject } from "../lib/shareOps";
import { shareAvailable, shareChannels, shareSettingsMb, shareToDiscord, shareVerbHandlers } from "../lib/shareHub";
import { askText } from "../lib/textAsk";
import { openInTab } from "../lib/openGesture";
import { openCompare } from "../lib/compareUi";
import { clearCover, coverOf, setCover } from "../lib/covers";
import { library as libraryStore } from "../lib/libraryStore";
import Visualizer from "./Visualizer";
import { useReplayGain } from "./useReplayGain";
import { crossfadeStart, playTail } from "./crossfade";
import { VIZ_NAMES, nextViz } from "./vizMath";
import { openAnimated, type AnimVideo } from "./anim";
import { listenSeek } from "../notes/seekBus";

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

/** Failures that mean the file is not reachable (not a format problem): their card names the fix. */
const GONE_KINDS: ReadonlySet<ErrKind> = new Set<ErrKind>(["missing", "drive-gone", "share-offline"]);

const tip = (label: string, id: string) => withKeys(label, CLIPVIEW_SCOPE, id);

const kh = (id: string) => keyHint(CLIPVIEW_SCOPE, id);

/** What the viewer plays or shows (WebView2 can decode these). */
export { VIEWABLE };
/** File names in the order File Explorer sorts them ("clip 2" before "clip 10"). */
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

/** A plain drag on a paused picture: px of travel per frame (1 px is too twitchy to stop on a frame). */
const DRAG_PX_PER_FRAME = 2;
/** The one look of a pressed toggle in the bar, kept under the pointer (hover never takes the accent away; F25). */
const LIT = "bg-accent/15 text-accent-fg hover:bg-accent/25 hover:text-accent-fg";
const ZEN_MSG = "Everything hidden: Ctrl+H or Esc brings it back";
const KEPT_MSG = "Playlist shown until you leave this mode";
/** The steps of "hide the bars after" (seconds; 0 = they stay). */
const BAR_DELAYS = [1, 2, 3, 5, 10, 0];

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
  onToast: (tone: "ok" | "info" | "warn" | "err", title: string, body?: string, action?: { label: string; run: () => void }, more?: { label: string; run: () => void }[], file?: string) => void;
  /** `limitMb`: the size limit chosen in the Share menu (default: Settings). */
  onShare: (clip: ClipMetadata, range?: { start: number; end: number }, limitMb?: number) => Promise<void> | void;
  onCopy: (clip: ClipMetadata) => Promise<void> | void;
  onToggleFavorite: (clip: ClipMetadata) => Promise<void> | void;
  onReveal: (path: string) => void;
  onPopOut?: (clip: ClipMetadata) => void;
  /** "add": into the editor's media bin; "open": a new project with it (`range`: only that part; `intent`: Make vertical short, or the Export panel). */
  onEditor: (paths: string[], mode: "add" | "open", opts?: { range?: { start: number; end: number }; parts?: [number, number][]; intent?: "vertical" | "export" }) => void;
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
  onOrder: (paths: string[], filtered?: boolean) => void;
  /** The list renamed or moved items ([from, to]): the viewer and the playlist follow. */
  onMoved: (pairs: [string, string][]) => void;
}

// Its keys are listed in Settings → Shortcuts before it is first opened.
import "../annotate/markupKeys";
/** The picture editor (marks, crop, turn): loaded the first time it is opened. */
const PictureEditor = lazy(() => import("../annotate/PictureEditor"));
const SubOverlay = lazy(() => import("./SubOverlay"));
import type { SubGeo } from "./SubOverlay";
const SubStylePanel = lazy(() => import("./SubStylePanel"));

export default function ClipViewer(props: ClipViewerProps) {
  const { path, active, clips, fullscreen } = props;
  const [meta, setMeta] = useState<ClipMetadata | null>(() => clips.find((c) => c.path === path) ?? null);
  // Why the file is not showing, and what kind of failure (sets the card's fix buttons).
  const [missing, setMissing] = useState<{ text: string; kind: ErrKind } | null>(null);
  const missingNow = useRef(missing);
  missingNow.current = missing;
  // A clip opened right after it was saved can still be being written:
  // load it again a few times before saying it can't be played.
  const [retry, setRetry] = useState(0);
  /** The file changed on disk under the viewer (a quick-edit overwrite, its Undo): the element loads it afresh. */
  const [reloadN, setReloadN] = useState(0);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [picture, setPicture] = useState<HTMLImageElement | null>(null);
  const isPicture = PICTURE.test(path);
  /** A sound file (mp3, flac...), by its name. `isSound` below also counts a video played as sound only. */
  const fileSound = SOUND.test(path);
  // Files from anywhere (Open with, the address bar): let the window read
  // this one first. Library files are readable already, so they start at once.
  const [readable, setReadable] = useState<string | null>(() => (clips.some((c) => c.path === path) && mediaServed() ? path : null));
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
  const [volStyle, setVolStyle] = useState<VolumeStyle>(() => volumeStyle());
  useEffect(() => {
    const f = () => setVolStyle(volumeStyle());
    window.addEventListener("lastshot-volstyle", f);
    window.addEventListener("storage", f);
    return () => {
      window.removeEventListener("lastshot-volstyle", f);
      window.removeEventListener("storage", f);
    };
  }, []);
  const dbl = useMediaDoubleClick();
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [dur, setDur] = useState(0);
  const [vol, setVol] = useState(readVolume);
  const [cut, setCut] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  // Clean view (the bars float) is remembered per kind: a picture and a video each keep their own choice.
  const [clean, setCleanRaw] = useState(() => {
    const p = readPrefsNow();
    return PICTURE.test(path) ? p.cleanPicture : p.cleanVideo;
  });
  const [barsShown, setBarsShown] = useState(true);
  const [topShown, setTopShown] = useState(true);
  const [idle, setIdle] = useState(false);
  const [zen, setZen] = useState(false);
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
  const isSound = fileSound || (!isPicture && prefs.audioOnly);
  const setClean = (v: boolean | ((c: boolean) => boolean)) => {
    const on = typeof v === "function" ? v(cleanRef.current) : v;
    cleanRef.current = on;
    setCleanRaw(on);
    setPrefs(isPicture ? { cleanPicture: on } : { cleanVideo: on });
  };
  const cleanRef = useRef(clean);
  cleanRef.current = clean;
  // Moving from a picture to a video (or back): the new kind's own choice comes with it.
  const kindShown = useRef(isPicture);
  useEffect(() => {
    if (kindShown.current === isPicture) return;
    kindShown.current = isPicture;
    const p = readPrefsNow();
    setCleanRaw(isPicture ? p.cleanPicture : p.cleanVideo);
  }, [isPicture]);
  const [estFps, setEstFps] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [permDel, setPermDel] = useState(false);
  const [onTop, setOnTop] = useState(false);
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  // The sound wave (the seek bar, and big in the sound pane): read after the first frame, in the background.
  const [fileWave, setWave] = useState<Wave | null>(null);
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
  // The floating peek belongs to the narrow mode: widening the window ends it, so narrowing again starts closed (as at the start).
  useEffect(() => {
    if (!narrow) setPeek(false);
  }, [narrow]);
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
  const [sideFilter, setSideFilter] = useState(false);
  const [sideOrder, setSideOrder] = useState<{ dir: string; list: string[] } | null>(null);
  const [paneH, setPaneH] = useState(500);
  const [paneW, setPaneW] = useState(800);
  /** The subtitle style panel, and the mode where the subtitle box is dragged and resized on the picture. */
  const [subPanel, setSubPanel] = useState(false);
  const [subEdit, setSubEdit] = useState(false);
  /** Where the picture is in the pane (zoom, pan, turn): the subtitles are typeset onto it. Kept outside React state so a pan does not re-render the whole viewer. */
  const subGeoSrc = useMemo(() => {
    let geo: SubGeo | null = null;
    const ls = new Set<() => void>();
    return {
      get: () => geo,
      subscribe: (cb: () => void) => {
        ls.add(cb);
        return () => void ls.delete(cb);
      },
      set: (g: SubGeo | null) => {
        geo = g;
        ls.forEach((f) => f());
      },
    };
  }, []);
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
  /** The hover picture has been drawn at least once for this clip (else the tile says it is loading, never black). */
  const [thumbHas, setThumbHas] = useState(false);
  /** The file whose hover-picture decoder is mounted (at the first hover over the seek bar, not when the file opens). */
  const [thumbOn, setThumbOn] = useState<string | null>(null);
  useEffect(() => setThumbHas(false), [path]);
  const idleTimer = useRef(0);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const bigFillRef = useRef<HTMLDivElement | null>(null);
  const floating = clean || fullscreen || zen || prefs.floatBars;
  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setPaneH(el.clientHeight);
      setPaneW(el.clientWidth);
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
  // What the file says about itself (tracks, chapters, the container's own frame rate, which beats a guess).
  const mediaInfo = useMediaInfo(path, !isPicture);
  const infoFps = mediaInfo?.tracks.find((t) => t.kind === "video")?.fps || 0;
  const fps = infoFps || meta?.fps || estFps || 30;
  const fpsRef = useRef(fps);
  fpsRef.current = fps;
  /** The one frame-step mechanism (frameStep.ts): what is on show while stepping, and the bridge picture. */
  const stepper = useRef<FrameStepper | null>(null);
  useEffect(() => void keyIsRepeating(), []); // hooks the key listener before the first step
  // Sound the viewer shapes itself: ReplayGain from the tags, fades, a crossfade and the analyser for the visualizer.
  const soundy = isSound || (!isPicture && prefs.replayGain !== "off");
  const rg = useReplayGain(path, prefs.replayGain, prefs.rgPreamp, !isPicture && soundy);
  const vizOn = isSound && prefs.visualizer !== "off";
  // The clip's separate sound tracks join the sound route while they play (useSoundTracks below).
  const [tracksRoute, setTracksRoute] = useState(false);
  const fxs = useAudioFx(video, { analyser: vizOn, fadeMs: prefs.fadeMs, gainDb: rg.db, route: prefs.crossfadeMs > 0 || tracksRoute });
  const [subStyle, setSubStyleState] = useState<SubStyle>(readSubStyle);
  useEffect(() => onSubStyleChange(() => setSubStyleState(readSubStyle())), []);
  const subStyleRef = useRef(subStyle);
  subStyleRef.current = subStyle;
  const setSubStyle = (p: Partial<SubStyle>) => {
    const n = { ...subStyleRef.current, ...p };
    subStyleRef.current = n;
    setSubStyleState(n);
    writeSubStyle(n);
  };
  const [mediaPanel, setMediaPanel] = useState(false);
  // Clean view and full screen give the picture the whole window: every docked panel steps aside (Ctrl+H, "zen", does too).
  // Asking for a panel while they hide shows it again until that mode ends.
  const [peekDocks, setPeekDocks] = useState(false);
  // Not reset by Ctrl+H: asking for a dock while everything hides ends Ctrl+H and peeks in the same step (askDock below).
  // A dock that was on before the mode and is hidden again during its peek steps aside only until the mode ends (dockAsked).
  const [modeOff, setModeOff] = useState({ panel: false, media: false });
  useEffect(() => {
    setPeekDocks(false);
    setModeOff({ panel: false, media: false });
  }, [clean, fullscreen]);
  const beforeMode = useRef({ panel: false, media: false });
  if (!clean && !fullscreen) beforeMode.current = { panel, media: mediaPanel };
  const docksHidden = docksHiddenBy({ zen, clean, fullscreen, peekDocks });
  // What is DRAWN, not what was asked for: every lit button, menu tick, label, tooltip and aria-pressed reads these, never the wish flags
  // `panel`, `mediaPanel` or `tools` (they stay true while a mode hides the panel). The rules live in toggleState.ts.
  const playlistOn = playlistShown(panel && !modeOff.panel, docksHidden);
  const mediaOn = mediaShown(mediaPanel && !modeOff.media, docksHidden, isPicture);
  const toolsShown = tools && !isSound && !zen && !missing;
  // Asking for a dock while the mode hides them shows it (and ends hide-everything); asking again hides it.
  const askDock = (set: (v: boolean | ((o: boolean) => boolean)) => void, shown: boolean, which: "panel" | "media") => {
    const s = dockAsked({ shown, hidden: docksHidden, zen, inMode: clean || fullscreen, onBeforeMode: beforeMode.current[which] });
    if (s.endZen) setZen(false);
    if (s.peek) setPeekDocks(true);
    setModeOff((o) => (o[which] === s.stepAside ? o : { ...o, [which]: s.stepAside }));
    if (s.open !== null) set(s.open);
  };
  // The peek's toast goes with the peeked playlist.
  const dropKeptMsg = () => setStatusMsg((x) => (x === KEPT_MSG ? null : x));
  const hidePanel = () => {
    dropKeptMsg();
    askDock(setPanel, true, "panel");
  };
  const togglePanel = () => {
    // Your own list while the Folder tab shows: the button is unlit; a click opens the Playlist tab (the panel stays).
    if (ownOnFolder) {
      modulePrefs.setSide({ tab: "queue" });
      return;
    }
    if (docksHidden && !zen) say(KEPT_MSG);
    else if (listLit) dropKeptMsg();
    askDock(setPanel, listLit, "panel");
  };
  /** Show the side panel (a list was dropped on the viewer): when a mode hides the docks it comes back the way the button brings it. */
  const showPanel = () => askDock(setPanel, false, "panel");
  const toggleMedia = () => askDock(setMediaPanel, mediaOn, "media");
  // The chevron on the bottom bar sits under the middle of the picture, not of the window (panels may take room at the sides).
  const [chevX, setChevX] = useState<number | null>(null);
  useEffect(() => {
    const pane = paneRef.current;
    const bar = rootRef.current?.querySelector('[data-testid="viewer-transport"]');
    if (!pane || !bar || typeof ResizeObserver === "undefined") return;
    const upd = () => {
      const pr = pane.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      setChevX(pr.width > 0 ? Math.round(pr.left + pr.width / 2 - br.left) : null);
    };
    upd();
    const ro = new ResizeObserver(upd);
    ro.observe(pane);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [panel, mediaPanel, docksHidden, floating]);
  const [panelTab, setPanelTab] = useState<PanelTab>("sound");
  /** A sound track chosen with the switch: the file is copied (no re-encode) with only that track, and plays from the temp copy. */
  const [audioSwitch, setAudioSwitch] = useState<{ for: string; pick: number; tmp: string } | null>(null);
  const [audioBusy, setAudioBusy] = useState(false);
  const resumeAt = useRef<{ t: number; play: boolean } | null>(null);
  const srcPath = audioSwitch && audioSwitch.for === path ? audioSwitch.tmp : path;
  const audioPick = audioSwitch && audioSwitch.for === path ? audioSwitch.pick : null;
  // A clip with several sound tracks (game, voice chat, mic): a mixer with mute, solo and a volume each.
  const tracks = useSoundTracks({ path, info: mediaInfo, video, fx: fxs, show: mediaOn && panelTab === "tracks" });
  // The bar's wave is what plays: some tracks muted, the wave of the heard ones.
  const wave = tracks.heardWave(fileWave);
  useEffect(() => setTracksRoute(tracks.needsRoute), [tracks.needsRoute]);
  /** The bar's tracks button and its menu row: the media panel at its Tracks tab, or closed when it shows. */
  /** The bar's EQ button: the media panel on its Sound tab (equalizer, presets, boost, balance), or closed again. */
  const toggleSoundPanel = () => {
    if (mediaOn && panelTab === "sound") return toggleMedia();
    setPanelTab("sound");
    if (!mediaOn) toggleMedia();
  };
  const toggleTracksPanel = () => {
    if (mediaOn && panelTab === "tracks") return toggleMedia();
    setPanelTab("tracks");
    if (!mediaOn) toggleMedia();
  };
  // Picture colour: global (follows you from file to file) or only for this file.
  const [adjustPerFile, setAdjustPerFile] = useState(() => {
    try {
      return localStorage.getItem("lastshot.viewer.adjustScope") === "file";
    } catch {
      return false;
    }
  });

  // Metadata: from the library, else read from the file.
  useEffect(() => {
    const m = clips.find((c) => c.path === path);
    if (m) {
      setMeta(m);
      return;
    }
    // A picture or a song is not the video before it: its size and frame rate are not shown.
    setMeta(null);
    if (isPicture || fileSound) return;
    let alive = true;
    lastshot
      .openVideoFile(path)
      .then((c) => alive && setMeta(c))
      // Gone: say so at once instead of retrying the player for seconds.
      .catch((e) => {
        if (!alive) return;
        // Not there, or its drive or share is gone: the card names it and its fix.
        const ex = explainError(e, { path });
        if (GONE_KINDS.has(ex.kind)) setMissing({ text: ex.text, kind: ex.kind });
      });
    return () => {
      alive = false;
    };
  }, [path, clips, isPicture, fileSound]);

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

  // Picture colour per file: when "only for this file" is on, each file keeps its own and gets it back.
  const adjustKey = "lastshot.viewer.adjustByFile";
  useEffect(() => {
    if (!adjustPerFile) return;
    try {
      const m = JSON.parse(localStorage.getItem(adjustKey) ?? "{}");
      const a = m[path] as { adjust?: Adjust; aspect?: number | null } | undefined;
      setSettings((s) => ({ ...s, adjust: a?.adjust ? { ...NO_ADJUST, ...a.adjust } : NO_ADJUST, aspect: a?.aspect ?? null }));
    } catch {
      /* none */
    }
  }, [path, adjustPerFile]);
  useEffect(() => {
    if (!adjustPerFile) return;
    try {
      const m = JSON.parse(localStorage.getItem(adjustKey) ?? "{}");
      if (adjustNeutral(settings.adjust) && !settings.aspect) delete m[path];
      else m[path] = { adjust: settings.adjust, aspect: settings.aspect ?? null };
      const keys = Object.keys(m);
      if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete m[k];
      localStorage.setItem(adjustKey, JSON.stringify(m));
    } catch {
      /* private mode */
    }
  }, [settings.adjust, settings.aspect, adjustPerFile, path]);
  const setPerFile = (on: boolean) => {
    setAdjustPerFile(on);
    try {
      localStorage.setItem("lastshot.viewer.adjustScope", on ? "file" : "all");
    } catch {
      /* private mode */
    }
  };

  // A picture opens as a picture.
  useEffect(() => {
    if (!isPicture || !ready) {
      setPicture(null);
      return;
    }
    // Stepping through pictures quickly: a load that finishes after we moved on is ignored.
    let alive = true;
    // Loaded as a readable picture first (the histogram, the pixel inspector and copy need its pixels); if the
    // protocol would not allow that, it loads the plain way, as before.
    let img = new Image();
    let plain = false;
    const load = () => {
      img = new Image();
      if (!plain) img.crossOrigin = "anonymous";
      img.onload = () => alive && setPicture(img);
      img.onerror = () => {
        if (!alive) return;
        if (!plain) {
          plain = true;
          return load();
        }
        setMissing({ text: "This picture could not be opened. Was it moved or deleted, or is it a format Lastshot cannot show?", kind: "other" });
      };
      img.src = assetUrl(path);
    };
    load();
    return () => {
      alive = false;
      img.onload = null;
      img.onerror = null;
    };
    // `retry`: "Try again" loads the picture again.
  }, [path, isPicture, ready, retry]);

  // A GIF, WebP or APNG that moves: played like a video through a stand-in element (anim.ts). A still one stays a picture.
  const [anim, setAnim] = useState<AnimVideo | null>(null);
  useEffect(() => {
    setAnim(null);
    if (!isPicture || !ready) return;
    let alive = true;
    let made: AnimVideo | null = null;
    void openAnimated(assetUrl(path), path, meta?.size_bytes).then(async (a) => {
      if (!a) return;
      if (!alive) return a.dispose();
      made = a;
      void a.scan();
      await a.first;
      if (!alive) return;
      setAnim(a);
      if (readPrefsNow().animAutoplay) void a.play();
    });
    return () => {
      alive = false;
      made?.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, isPicture, ready, retry]);
  // Leaving the tab pauses it (a hidden GIF burns no CPU); coming back carries on if it was playing.
  const animWas = useRef(false);
  useEffect(() => {
    if (!anim) return;
    if (!active) {
      animWas.current = !anim.paused;
      anim.pause();
    } else if (animWas.current) {
      animWas.current = false;
      void anim.play();
    }
  }, [active, anim]);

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
  // A file changed under the viewer (a quick-edit overwrite, its Undo) reads its wave afresh, in the library or not.
  const waveVer = reloadN ? `${libClip?.size_bytes ?? ""}#${reloadN}` : libClip?.size_bytes;
  // A very long or big video (over 3 hours or 4 GB): its wave reads the whole file, so by default it is read
  // only while paused (it stops on Play and starts again at the next pause); a setting can make it always or never.
  const bigFile = !isSound && (dur > 3 * 3600 || (meta?.size_bytes ?? 0) > 4 * 1024 ** 3);
  const waveHeld = bigFile && (prefs.waveBig === "off" || (prefs.waveBig === "paused" && playing));
  const wantWave = !isPicture && (prefs.wave || isSound) && !libClip?.writing && !waveHeld;
  // Time moved into a part of the wave not read yet (a scrub, a jump): that part is read next.
  const waveAskedAt = useRef(0);
  useEffect(() => {
    if (!wave?.have || !(wave.rate > 0)) return;
    const i = Math.floor(time * wave.rate);
    if (wave.have[i] || Date.now() - waveAskedAt.current < 400) return;
    waveAskedAt.current = Date.now();
    wantWaveAt(path, time, waveVer);
  }, [wave, Math.floor(time / 2)]);
  const waveFor = useRef("");
  const durHint = useRef(dur);
  durHint.current = dur;
  useEffect(() => {
    // A new file starts with whatever is known of its wave; the same file (a pause after a play, say) keeps what it has.
    const done = waveNow(path, waveVer);
    const fileKey = `${path}|${waveVer ?? ""}`;
    if (waveFor.current !== fileKey) {
      waveFor.current = fileKey;
      setWave(done ?? waveSoFar(path, waveVer));
    } else if (done) setWave(done);
    // Stage 2: never before the first frame (a sound file has no frame: it starts once it is readable).
    if (!wantWave || !ready || (!isSound && !firstFrame) || done) return;
    let dead = false;
    let asked = false;
    const t = window.setTimeout(() => {
      asked = true;
      // The lane shows at once (empty) and fills left to right as Rust decodes; the bar works meanwhile.
      void loadWave(path, undefined, waveVer, (w) => !dead && setWave(w), durHint.current).then((w) => {
        asked = false;
        if (!dead) setWave(w === "none" ? null : w);
      });
    }, 250);
    return () => {
      dead = true;
      window.clearTimeout(t);
      if (asked) cancelWave(path, waveVer);
    };
  }, [path, wantWave, ready, waveVer, firstFrame, isSound]);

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
      // Stepping through pre-rendered frames: the clock shows the frame on show, not the seek behind it.
      const pic = video.paused ? frames.held.current ?? stepper.current?.bridge ?? null : null;
      setTime(pic !== null ? pic : video.currentTime);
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

  // Leaving the tab: by default a video or sound keeps playing (a song while you work elsewhere); the
  // viewer setting "When I leave the viewer tab" can pause it instead. Coming back never restarts or seeks it.
  useEffect(() => {
    if (!active && video && !video.paused && prefs.leaveTab === "pause") video.pause();
  }, [active, video, prefs.leaveTab]);

  // The path that just ended by itself: the next item of the list carries on playing even when this tab is in the
  // background (a playlist or a song list keeps going while you work elsewhere; before, it stopped paused at 0:00).
  const keepGoing = useRef(false);
  useEffect(() => {
    if (active || playing) keepGoing.current = false;
  }, [active, playing]);
  // Play on open (muted autoplay is not needed: the user asked to watch).
  useEffect(() => {
    if (!video || !(active || keepGoing.current) || !prefs.autoplay) return;
    // Tabs restored at start never play by themselves (nobody asked to watch yet): the clip shows its first frame and
    // waits (Space plays). A file just opened (Open with Lastshot, Explorer, a drop) plays as always (startGate.ts).
    if (restoredHere(props.tabId, path)) {
      // The command line's list can answer after this mounted: a file the user opened still plays then.
      const off = onAsked(() => {
        if (restoredHere(props.tabId, path)) return;
        off();
        if (video.paused && video.currentTime < 0.5) void video.play().catch(() => undefined);
      });
      return off;
    }
    // A renamed file that was paused stays paused.
    const c = carry.current;
    if (c && keyOf(c.path) === keyOf(path) && !c.play) return;
    const go = () => void video.play().catch(() => undefined);
    if (video.readyState >= 2) go();
    else video.addEventListener("loadeddata", go, { once: true });
    return () => video.removeEventListener("loadeddata", go);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, path]);

  // A tab restored at start comes back paused at the spot it was left (tabPlace.ts); every tab keeps its spot.
  useEffect(() => {
    if (!video || isPicture || isSound) return;
    const id = props.tabId;
    const back = restoredHere(id, path) ? readTabPlace(id, path) : null;
    const place = () => {
      if (back !== null && Number.isFinite(video.duration) && back > 0 && back < video.duration && video.currentTime < 0.5) video.currentTime = back;
    };
    if (back !== null) {
      if (video.readyState >= 1) place();
      else video.addEventListener("loadedmetadata", place, { once: true });
    }
    const save = () => {
      if (video.readyState >= 1) writeTabPlace(id, path, held.current ?? video.currentTime);
    };
    const iv = window.setInterval(() => !video.paused && save(), 2000);
    const evs = ["pause", "seeked"];
    evs.forEach((e) => video.addEventListener(e, save));
    window.addEventListener("pagehide", save);
    window.addEventListener("beforeunload", save);
    return () => {
      save();
      window.clearInterval(iv);
      video.removeEventListener("loadedmetadata", place);
      evs.forEach((e) => video.removeEventListener(e, save));
      window.removeEventListener("pagehide", save);
      window.removeEventListener("beforeunload", save);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, path]);

  // After a sound-track switch the new element carries on where the old one was.
  useEffect(() => {
    const r = resumeAt.current;
    if (!video || !r) return;
    resumeAt.current = null;
    const go = () => {
      video.currentTime = r.t;
      if (r.play) void video.play().catch(() => undefined);
    };
    if (video.readyState >= 1) go();
    else video.addEventListener("loadedmetadata", go, { once: true });
    return () => video.removeEventListener("loadedmetadata", go);
  }, [video]);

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
    sayTimer.current = window.setTimeout(() => setStatusMsg((x) => (x === m ? null : x)), act ? 7000 : 2000);
  }, []);
  useEffect(() => () => window.clearTimeout(sayTimer.current), []);

  // ------------------------------------------------------------ bars
  // The bars (top and bottom) float over the picture in full screen, clean view, "hide everything" (zen)
  // and, by a setting, in a window too. They hide when the mouse rests, come back on a move (or only at
  // the top and bottom edge, by a setting), stay while the pointer or the keyboard focus is on them and
  // (by a setting) while paused. Zen hides all of it, the panel and the pointer too; keys still work.
  // The pointer is on the floating bars (the view tools among them): they stay while it is there.
  const [controlsRow, setControlsRow] = useState<HTMLDivElement | null>(null);
  // T42: the names of what is hidden, so the number on All controls is counted from the same rows its menu lists.
  const [shedKey, setShedKey] = useState("");
  const [shedRows, setShedRows] = useState(0);
  const onFit = useCallback((_n: number, names: string[]) => setShedKey(names.join("|")), []);
  useBarFit(controlsRow, onFit);
  // T21: a pressed toggle that did not fit the bar (Shuffle, Repeat, Playlist, View tools at 900 px or
  // 150 %) still says it is on: All controls carries a dot and names it. Read from the DOM the bar fit
  // marks, so any toggle that gains aria-pressed joins without a list kept here.
  const [shedOn, setShedOn] = useState("");
  useEffect(() => {
    if (!controlsRow) return;
    const read = () =>
      setShedOn(
        Array.from(controlsRow.querySelectorAll<HTMLElement>("[data-shed][aria-pressed=true], [data-shed] [aria-pressed=true]"))
          .map((e) => e.getAttribute("aria-label") || e.title || "")
          .filter(Boolean)
          .join(", "),
      );
    read();
    const mo = new MutationObserver(read);
    mo.observe(controlsRow, { subtree: true, attributes: true, attributeFilter: ["data-shed", "aria-pressed"] });
    return () => mo.disconnect();
  }, [controlsRow]);
  // T21: which zoom is drawn, so All controls > View ticks Fit / 100 % / Fill as the view tools do.
  const [zoomDrawn, setZoomDrawn] = useState(0); // bits: 1 fit, 2 100 %, 4 fill
  const holdBars = useRef(false);
  /** After the chevron hides the bars, the pointer is still where the bars were: a move there must not bring them straight back. */
  const quietUntil = useRef(0);
  const delayMs = Math.max(0, prefs.barsDelay) * 1000;
  /** The pointer is pressed on a bar (scrubbing, dragging a slider), or the bars were used a moment ago (wheel, keys). */
  const barDown = useRef(false);
  const barUsedAt = useRef(0);
  const useBar = useCallback(() => {
    barUsedAt.current = Date.now();
  }, []);
  const hideBars = useCallback(() => {
    // Never while the pointer is on a bar (even a still one the bar appeared under: that has no pointer-enter), while a
    // press or a drag is on it, or just after the wheel or a key worked it: look again a moment later.
    const hovered = !!rootRef.current?.querySelector("[data-viewer-bar]:hover");
    const used = Date.now() - barUsedAt.current < Math.max(1500, delayMs);
    if (holdBars.current || barDown.current || hovered || used) {
      window.clearTimeout(idleTimer.current);
      idleTimer.current = window.setTimeout(hideBars, 400);
      return;
    }
    setBarsShown(false);
    setTopShown(false);
    setIdle(true);
  }, [delayMs]);
  /** Shows the bars (`which`) and starts the countdown to hide them; `ms` shortens the countdown. */
  const poke = useCallback(
    (which: "both" | "top" | "bottom" | "none" = "both", ms?: number) => {
      if (which !== "none" && which !== "top") setBarsShown(true);
      if (which !== "none" && which !== "bottom") setTopShown(true);
      setIdle(false);
      window.clearTimeout(idleTimer.current);
      if (!floating) return;
      const base = delayMs > 0 ? delayMs : 0;
      const wait = ms !== undefined ? (base > 0 ? Math.min(base, ms) : ms) : base;
      // 0 = the bars stay (the pointer still hides itself after a while when they are hidden).
      if (wait > 0) idleTimer.current = window.setTimeout(hideBars, wait);
      else if (which === "none") idleTimer.current = window.setTimeout(() => setIdle(true), 2000);
    },
    [floating, delayMs, hideBars],
  );
  // Seeking from the keyboard shows the bars for a moment (as in mpv and PotPlayer) so the position can be seen.
  useEffect(() => {
    if (!floating || !active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || isTextField(e.target)) return;
      if (/^(ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|,|\.|j|l|J|L)$/.test(e.key)) {
        barUsedAt.current = Date.now();
        poke("bottom");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [floating, active, poke]);
  // A press that started on a bar (the seek bar, a slider) keeps the bars until it ends, wherever the pointer goes.
  useEffect(() => {
    const up = () => {
      if (!barDown.current) return;
      barDown.current = false;
      barUsedAt.current = Date.now();
      poke();
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [poke]);
  /** The pointer moved over the viewer: a move brings the bars back, or only the edge does. */
  const rootMove = (e: React.PointerEvent) => {
    if (!floating) return;
    const r = rootRef.current?.getBoundingClientRect();
    const edge = r && prefs.barsEdge ? (e.clientY >= r.bottom - 8 ? "bottom" : e.clientY <= r.top + 8 ? "top" : null) : null;
    // Hidden everything comes back when the pointer goes to the bottom edge (so there is always a way back with the mouse).
    if (zen && r && e.clientY >= r.bottom - 6 && Date.now() > quietUntil.current) {
      setZen(false);
      return;
    }
    if (Date.now() < quietUntil.current) return;
    if (zen) return poke("none");
    if (edge) return poke(edge);
    if (prefs.barsEdgeOnly) {
      // Bars already up stay up while the pointer is about; a move alone never raises them.
      return poke(barsShown || topShown ? "both" : "none");
    }
    poke("both");
  };
  useEffect(() => {
    setBarsShown(!zen);
    setTopShown(!zen);
    setIdle(false);
    holdBars.current = false;
    if (floating) poke(zen || prefs.barsEdgeOnly ? "none" : "both");
    return () => window.clearTimeout(idleTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [floating, zen, prefs.barsEdgeOnly, delayMs]);
  // Playback started: the bars go in about a second (they were shown for the key or click that started it).
  // Paused: they come back (and stay, when the setting says so).
  useEffect(() => {
    if (!floating || zen) return;
    if (playing) {
      if (!holdBars.current && !prefs.barsEdgeOnly) poke("both", 1000);
      else if (prefs.barsEdgeOnly) poke("none");
    } else if (prefs.barsKeepPaused) {
      window.clearTimeout(idleTimer.current);
      setBarsShown(true);
      setTopShown(true);
    } else if (!prefs.barsEdgeOnly) poke("both");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);
  // A paused clip with the setting on never hides its bars.
  const keepUp = prefs.barsKeepPaused && !playing && !zen;
  const barsUp = barsShown || keepUp;
  const topUp = topShown || keepUp;
  const cursorGone = floating && idle && !barsUp && !topUp && prefs.hideCursor && !holdBars.current;

  // ------------------------------------------------------------ pre-render
  // A part of the clip decoded ahead into memory: , . and scrubbing inside it show the frame at
  // once instead of waiting for a seek (every player stutters there). Asked for (U, the bar button,
  // the menu), or by itself a small window around the playhead once you step or scrub (the default),
  // or around every pause (a setting). Never before the first frame or while playing.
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
    mode: prefs.prerender,
    budgetMB: prefs.prerenderMB,
    span: prefs.prerenderSpan,
    waits: () => waitsForUser(props.tabId, path),
    fileVer: libClip ? `${libClip.size_bytes}:${libClip.created_unix_ms}:${libClip.duration_seconds}` : undefined,
  });
  const held = frames.held;
  const nudgeRef = useRef(frames.nudge);
  nudgeRef.current = frames.nudge;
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
        if (frames.cache.status.explicit) say("Zoomed in past the pre-rendered size: the video draws these frames (steps may wait for the seek)");
      }),
    [frames.cache, say],
  );

  // ------------------------------------------------------------ transport
  const seek = useCallback(
    (t: number) => {
      if (!video) return;
      const d = Number.isFinite(video.duration) ? video.duration : dur;
      let to = Math.max(0, Math.min(d || 0, t));
      // Paused: the bar lands inside a real frame of the file (just after its start), so the frame on show is the one
      // the next , or . counts from (between two frames, or next to a dropped frame, the player's pick and ours differed
      // by one). The frame times around here are read now (a few ms) when they are not known yet.
      if (video.paused) {
        const p = framePtsNear(path, to, 1);
        if (p && p.length) {
          const j = frameIndexAt(p, to);
          if (j >= 0) to = Math.min(d || to, p[j] + 0.3 / Math.max(1, fpsRef.current));
        }
      }
      // Paused inside the pre-rendered part: that frame shows now, the video's seek follows.
      const inCache = video.paused && frames.cache.has(to);
      const prevHeld = held.current;
      stepper.current?.reset(true);
      frames.hold(inCache ? to : null);
      // Leaving the pre-render for the video's own seek: the held picture stays until that seek has landed.
      if (inCache) stepper.current?.reset();
      else if (prevHeld !== null) stepper.current?.handover(prevHeld, !scrubIdle(video) || video.seeking);
      if (inCache) frames.cache.focus(to);
      scrubSeek(video, to);
      time0.current = to;
      setTime(to);
      if (held.current !== null) api.current?.redraw();
    },
    [video, dur, path, frames.cache, frames.hold, held],
  );
  /** Frame steps (keys, wheel, buttons, menu rows): one mechanism, see frameStep.ts. */
  const stepper0 = useMemo(
    () =>
      new FrameStepper({
        fps: () => fpsRef.current,
        duration: () => (video && Number.isFinite(video.duration) ? video.duration : dur) || 0,
        videoTime: () => video?.currentTime ?? 0,
        neighbour: (t, n) => frames.cache.neighbour(t, n),
        has: (t) => frames.cache.has(t),
        seek: (t) => {
          if (!video) return;
          frames.cache.focus(t);
          scrubSeek(video, t);
          time0.current = t;
        },
        idle: () => !video || (scrubIdle(video) && !video.seeking),
        hold: (t) => frames.hold(t),
        held: () => held.current,
        fallback: (t, n) => {
          const d0 = (video && Number.isFinite(video.duration) ? video.duration : dur) || 0;
          const p = framePtsNear(path, t, n);
          if (p && p.length) {
            // The file's real frame times (VFR, 29.97): the frame `n` away, landing inside it.
            const j = Math.max(0, Math.min(p.length - 1, frameIndexAt(p, t) + n));
            return p[j] + 0.3 / Math.max(1, fpsRef.current);
          }
          return stepTime(t, n, Math.max(1, fpsRef.current), d0);
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [video, dur, frames.cache, frames.hold, held],
  );
  stepper.current = stepper0;
  // The file's real frame times are read (no decoding) once it is open, so a first step is exact too.
  useEffect(() => {
    if (video && active && !isPicture && !isSound) framePts(path);
  }, [video, active, isPicture, isSound, path]);
  // The video landed on the frame a step asked for: the bridge picture goes, the exact frame shows.
  useEffect(() => {
    if (!video) return;
    return onScrubLanded(video, () => {
      if (video.seeking) return;
      if (stepper0.landed()) {
        setTime(video.currentTime);
        api.current?.redraw();
      }
    });
  }, [video, stepper0]);
  // Playing or a seek from anywhere else: the stepping state is let go; a seek that landed lets the bridge go.
  useEffect(() => {
    if (!video) return;
    const play = () => stepper0.reset();
    const seeked = () => {
      if (stepper0.bridge !== null && scrubIdle(video) && !video.seeking) {
        stepper0.landed();
        api.current?.redraw();
      }
    };
    video.addEventListener("play", play);
    video.addEventListener("seeked", seeked);
    return () => {
      video.removeEventListener("play", play);
      video.removeEventListener("seeked", seeked);
    };
  }, [video, stepper0]);
  const waitPts = useRef<Promise<unknown> | null>(null);
  const ptsWaited = useRef(false);
  const stepFrames = useCallback(
    (n: number) => {
      if (!video) return;
      video.pause();
      const rep = keyIsRepeating();
      // Outside the pre-render with the file's frame times around here not read yet (just opened, or a new place in a
      // fragmented file): the step waits for them (a few ms, at most 400) instead of stepping by the fps, which shows
      // one frame twice next to a dropped frame. A held key's repeats are dropped meanwhile; a tap is kept.
      const cur = stepper0.shown();
      const waited = ptsWaited.current;
      ptsWaited.current = false;
      if (!waited && frames.cache.neighbour(cur, n) === null) {
        if (waitPts.current) {
          if (!rep) void waitPts.current.then(() => stepNow.current(n));
          return;
        }
        const w = framePtsWhen(path, cur, n);
        if (w) {
          const done = Promise.race([w, new Promise((r) => window.setTimeout(r, 400))]).finally(() => {
            if (waitPts.current === done) waitPts.current = null;
          });
          waitPts.current = done;
          void done.then(() => {
            ptsWaited.current = true;
            stepNow.current(n);
          });
          return;
        }
      }
      const r = stepper0.step(n, rep);
      if (!r) return;
      setTime(r.held ? r.to : stepper0.bridge ?? stepper0.shown());
      if (r.held || stepper0.bridge !== null) api.current?.redraw();
      // A step: pre-render the frames around here (unless it is off), so the next steps are instant.
      frames.nudge(n > 0 ? 1 : -1);
    },
    [video, path, stepper0, frames.cache, frames.nudge],
  );
  // A seek or a play that waits for data longer than 300 ms (the first seek into a cold 700 MB file): a small spinner on
  // the picture says the frame is on its way, so the old picture never reads as the place you are.
  const [slowSeek, setSlowSeek] = useState(false);
  useEffect(() => {
    if (!video) return;
    let t = 0;
    const wait = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => setSlowSeek((video.seeking || (!video.paused && video.readyState < 3)) && held.current === null), 300);
    };
    // A seek still under way keeps its clock: while playing, "canplay" and "playing" can come before the seek lands
    // (a 418 ms seek showed no spinner). Only a file that went away ends it at once.
    const done = () => {
      if (video.seeking) return;
      window.clearTimeout(t);
      setSlowSeek(false);
    };
    const gone = () => {
      window.clearTimeout(t);
      setSlowSeek(false);
    };
    const evs: [string, () => void][] = [["seeking", wait], ["waiting", wait], ["seeked", done], ["playing", done], ["canplay", done], ["emptied", gone], ["pause", done], ["error", gone]];
    evs.forEach(([e, f]) => video.addEventListener(e, f));
    return () => {
      window.clearTimeout(t);
      evs.forEach(([e, f]) => video.removeEventListener(e, f));
      setSlowSeek(false);
    };
  }, [video, held]);
  const stepNow = useRef(stepFrames);
  stepNow.current = stepFrames;
  const holdBack = useMemo(() => holdStep(() => stepNow.current(-1)), []);
  const holdOn = useMemo(() => holdStep(() => stepNow.current(1)), []);
  const stillFrame = useCallback(
    (minW: number) => {
      if (!video) return null;
      // Handed over from a pre-rendered frame to the video's own seek: that frame stays until the video lands.
      const br = stepper.current?.bridge ?? null;
      if (held.current === null && br !== null) {
        const p = frames.cache.get(br, 0);
        if (p) return p;
      }
      const t = held.current ?? video.currentTime;
      // Compact frames are JPEGs: once the video's own seek has landed on the frame, its exact picture shows.
      if (frames.cache.lossy && !video.seeking && Math.abs(video.currentTime - t) < 0.5 / Math.max(1, fpsRef.current)) return null;
      return frames.cache.get(t, minW);
    },
    [video, frames.cache, held],
  );
  // A compact frame near the playhead became a picture: draw it if it is the one on show.
  useEffect(() => frames.cache.onHot(() => held.current !== null && api.current?.redraw()), [frames.cache, held]);
  /** Seconds of this clip the pre-render memory holds at the size it is seen (Infinity: all of it). */
  const prFit = (): number => {
    const v = video;
    if (!v || !v.videoWidth) return Infinity;
    const el = paneRef.current;
    const k = window.devicePixelRatio || 1;
    const sz = planSize({ w: v.videoWidth, h: v.videoHeight }, { w: (el?.clientWidth || 1280) * k, h: (el?.clientHeight || 720) * k }, 1, Infinity);
    const f = Math.max(1, fpsRef.current);
    const budget = prefs.prerenderMB * 1024 * 1024;
    const d = dur || v.duration || 0;
    if (d * f * sz.w * sz.h * 4 <= budget) return Infinity;
    // Kept compact (JPEG, about 0.35 bytes a pixel) with room for the pictures around the playhead.
    return Math.max(1, (budget * 0.7) / (sz.w * sz.h * 0.35) / f);
  };
  /** The part to pre-render: the in-out cut, else the A-B loop, else the whole clip (or as much as fits, around the playhead). */
  const prepRange = (): { from: number; to: number; what: string } => {
    const d = dur || video?.duration || 0;
    if (cut.a !== null && cut.b !== null && Math.abs(cut.b - cut.a) > 0.05) return { from: Math.min(cut.a, cut.b), to: Math.max(cut.a, cut.b), what: "the in–out part" };
    const l = settings.ab;
    if (l.a !== null && l.b !== null && Math.abs(l.b - l.a) > 0.05) return { from: Math.min(l.a, l.b), to: Math.max(l.a, l.b), what: "the A–B loop" };
    const fit = prFit();
    if (d <= fit) return { from: 0, to: d, what: "the whole clip" };
    const at = held.current ?? video?.currentTime ?? 0;
    const from = Math.max(0, Math.min(d - fit, at - fit / 3));
    return { from, to: Math.min(d, from + fit), what: `${clock(fit)} from here (what the ${fmtMB(prefs.prerenderMB * 1024 * 1024)} memory holds)` };
  };
  const prepareFrames = (which?: "all" | "part") => {
    if (!video || !isVideo || isSound) return;
    const st = frames.cache.status;
    // One key or click goes round: make it, pause it (what is made stays), carry on, free it.
    if (!which && st.explicit && st.state === "preparing") {
      frames.pause();
      return say(`Pre-render paused at ${Math.round((st.done / Math.max(1, st.total)) * 100)}%: what is done already works. Press again to carry on`);
    }
    if (!which && st.explicit && st.state === "paused" && st.done > 0) {
      frames.resume();
      return say("Pre-render carries on");
    }
    if (!which && st.explicit && st.state === "ready") {
      frames.clear();
      return say("Pre-render freed");
    }
    const r = which === "all" ? { from: 0, to: dur || video.duration || 0, what: "the whole clip" } : prepRange();
    if (!(r.to > r.from)) return say("The clip's length is not known yet");
    frames.prepare({ from: r.from, to: r.to }, true);
    say(video.paused ? `Pre-rendering ${r.what}` : `Pre-render of ${r.what} starts when you pause (never while playing)`);
  };
  /** Frees the pre-render in any state (also a part being made or paused). */
  const freeFrames = () => {
    frames.clear();
    say("Pre-render freed");
  };
  const seekRef = useRef(seek);
  seekRef.current = seek;
  const toggle = useCallback(() => {
    if (!video) return;
    if (video.paused) {
      // Stepped through pre-rendered frames: play from the frame on show, not from where the seek got to.
      if (held.current !== null && Math.abs(video.currentTime - held.current) > 1e-3) video.currentTime = held.current;
      if (video.ended) video.currentTime = 0;
      void video.play().catch(() => undefined);
    } else video.pause();
  }, [video, held]);
  /** The playing time right now (the `time` state is up to 125 ms old while playing); the frame on show when stepping. */
  const now = () => (video ? held.current ?? video.currentTime : time);
  /** The bar's speed readout is a typed field right now ("Type a speed…"). */
  const [speedTyping, setSpeedTyping] = useState(false);
  const setSpeed = (s: number) => {
    setSettings((x) => ({ ...x, speed: s }));
    if (s > 4) say(`Speed ${s}×: the sound may be silent above about 4×`);
  };
  // Sleep timer: pauses after N minutes (the stop after the one playing is a separate switch).
  const [sleepEnd, setSleepEnd] = useState<number | null>(null);
  const [sleepLeft, setSleepLeft] = useState(0);
  const setSleep = (min: number) => {
    setSleepEnd(min > 0 ? Date.now() + min * 60000 : null);
    setSleepLeft(min);
    say(min > 0 ? `Sleep timer: pausing in ${min} min` : "Sleep timer off");
  };
  useEffect(() => {
    if (sleepEnd === null) return;
    const id = window.setInterval(() => {
      const left = Math.ceil((sleepEnd - Date.now()) / 60000);
      if (left <= 0) {
        setSleepEnd(null);
        setSleepLeft(0);
        video?.pause();
        say("Sleep timer: paused");
      } else setSleepLeft(left);
    }, 5000);
    return () => window.clearInterval(id);
  }, [sleepEnd, video]);
  // One volume control from 0 to the chosen loudest (800 % by default, the Sound tab): up to 100 % is the player's volume,
  // above it the boost, behind a limiter that holds peaks under -1 dBFS. 100 % sits in the middle of the travel.
  const volMax = prefs.volMax;
  const volCurve = volumeCurve(volMax);
  const volLevel = vol.muted ? 0 : Math.round(vol.v * 100 * fxs.fx.boost);
  /** Silent is what is heard: muted, or the level at 0. The mute button, its tooltip and aria-pressed all read this. */
  const silent = isSilent(vol);
  /** Mute / unmute; from a level of 0 the sound comes back at 100 % (flipping the flag alone would change nothing you hear). */
  const toggleMute = () => setVol(muteToggled);
  const setLevel = (n: number) => {
    const l = Math.max(0, Math.min(volMax, n));
    setVol({ v: Math.min(1, l / 100), muted: false });
    const boost = Math.max(1, l / 100);
    if (boost !== fxs.fx.boost) fxs.setFx({ boost });
  };
  /** Up / Down: 5 points up to 100 %, then about 1 dB a press (110, 125... 800), so the top is a few presses away. */
  const volBy = (d: number) => {
    const up = d > 0;
    const big = up ? volLevel >= 100 : volLevel > 100;
    const step = big ? Math.max(5, Math.round((volLevel * 0.12) / 5) * 5) : Math.round(Math.abs(d) * 100);
    let to = Math.round((volLevel + (up ? step : -step)) / 5) * 5;
    if (!up && volLevel > 100 && to < 100) to = 100;
    // The stop at 100 %: a press from below ends on it, the next one goes on (the same stop the knob and the wheel have).
    if (up && volLevel < 100 && to > 100) to = 100;
    to = Math.max(0, Math.min(volMax, to));
    setLevel(to);
    const top = VOLUME_MAXES[VOLUME_MAXES.length - 1];
    say(`Volume ${to}%${to > 100 ? " (boost, limited)" : ""}${to === volMax && up ? (volMax < top ? `: the loudest set here (the Sound tab, Loudest, goes up to ${top} %)` : ": the loudest") : ""}`);
  };
  // The loudest lowered under the level playing: the level comes down with it.
  useEffect(() => {
    if (volLevel > volMax) setLevel(volMax);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volMax]);

  // ------------------------------------------------------------ clip list
  const orderFn = props.order;
  const siblings = useCallback((): string[] => {
    // Only what plays: a subtitle file or a text in the folder is not an item of the play order.
    const playable = (l: string[]) => (l.every((x) => LISTED.test(x)) ? l : l.filter((x) => x === path || LISTED.test(x)));
    const dir = dirOf(path);
    // What the Folder tab shows, in its order (the list and the playlist agree), also when the file on show is not in it (then the count reads the number only).
    if (panel && sideOrder && sideOrder.dir.toLowerCase() === dir.toLowerCase() && sideOrder.list.length) return playable(sideOrder.list);
    const o = orderFn();
    if (o.includes(path)) return playable(o);
    const lib = clips
      .filter((c) => dirOf(c.path) === dir)
      .sort((a, b) => b.created_unix_ms - a.created_unix_ms)
      .map((c) => c.path);
    if (lib.includes(path)) return lib;
    // A file from anywhere: its folder, by name, like a photo viewer.
    return folder?.dir === dir ? playable(folder.list) : [];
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
  // Redraw when the animated picture's loop changes (its own bar writes it too): one loop owner, read by every Repeat look.
  const [, animTick] = useState(0);
  useEffect(() => {
    if (!anim) return;
    const f = () => animTick((n) => n + 1);
    anim.addEventListener("ratechange", f);
    return () => anim.removeEventListener("ratechange", f);
  }, [anim]);
  /** How the list moves on: the clip's own repeat flag, then the list's. */
  const flowRepeat: Repeat = settings.loopAll ? "one" : q.repeatAll ? "all" : "off";
  /** What the Repeat button shows. An animated picture loops by its own `anim.loop` (the AnimBar's Loop button writes the same flag), so "this one" IS that flag. */
  const repeat: Repeat = anim && isPicture ? (anim.loop ? "one" : q.repeatAll ? "all" : "off") : flowRepeat;
  // The playlist itself is on show: the panel is drawn and (for a list of your own) its tab is the one in front.
  const ownOnFolder = playlistOn && !q.folderMode && sideP.tab === "folder";
  const listLit = playlistOn && !ownOnFolder;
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
      const n = q.neighbourOf(d, auto, flowRepeat);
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
    [q, flowRepeat, path, video, props, say],
  );
  const pos = useMemo(() => {
    const i = q.items.indexOf(path);
    return i < 0 ? null : { i: i + 1, n: q.items.length };
  }, [q.items, path]);
  const itemsRef = useRef(q.items);
  itemsRef.current = q.items;
  const sub = useSubtitles({ path, enabled: !isPicture, time, say, onToast: props.onToast });
  // What comes back with the resume place besides the time: the sound track, the subtitle track and the speed.
  // The tracks are only known a moment after the file loads, so they wait here until they are.
  const pendingExtra = useRef<{ a?: number; u?: string } | null>(null);
  const sizeRef = useRef<number | undefined>(undefined);
  sizeRef.current = meta?.size_bytes;
  const resume = useResume(video, path, say, plainClock, {
    size: () => sizeRef.current,
    capture: () => ({ s: settingsRef2.current.speed, a: audioPickRef.current ?? undefined, u: subActiveRef.current }),
    apply: (e) => {
      if (e.s && Math.abs(e.s - settingsRef2.current.speed) > 1e-6) setSpeed(e.s);
      pendingExtra.current = { a: e.a, u: e.u };
      applyPending();
    },
  });
  const cycleRepeat = () => {
    // off -> the whole list -> this one -> off (VLC, Spotify, Windows Media Player)
    if (anim && isPicture) {
      // This one = the animation's own loop; the whole list = the list's flag.
      if (repeat === "off") q.setRepeatAll(true);
      else if (repeat === "all") {
        q.setRepeatAll(false);
        anim.loop = true;
      } else anim.loop = false;
      anim.dispatchEvent(new Event("ratechange"));
    } else if (repeat === "off") q.setRepeatAll(true);
    else if (repeat === "all") {
      q.setRepeatAll(false);
      setSettings((x) => ({ ...x, loopAll: true }));
    } else setSettings((x) => ({ ...x, loopAll: false }));
    say(`Repeat: ${repeat === "off" ? "the whole list" : repeat === "all" ? "this one" : "off"}`);
  };
  const toggleSlideshow = () => {
    setSlideshow((s) => {
      say(s.on ? "Slideshow stopped" : `Slideshow: a picture every ${s.interval} s`);
      return { ...s, on: !s.on };
    });
  };
  /** On, but a video is showing: nothing advances until the next picture (the button shows it halfway, not fully lit). */
  const slidePaused = slideshow.on && !isPicture;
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
    q.markMissing(path, missing.text);
    const w = walkRef.current;
    // Only a file that is not there is passed over: one that is there but will not play stops the walk on its error card,
    // so one press of Next moves one item and "not found" is never said of a file that exists (F53).
    const gone = missing.kind === "missing" || missing.kind === "drive-gone" || missing.kind === "share-offline";
    if (w && gone && w.n < q.items.length - 1) {
      w.n += 1;
      say(`Skipped ${baseName(path)}: not found`);
      stepRef.current(w.dir, false);
    } else if (gone) walkRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing]);
  useEffect(() => {
    if (picture || dur > 0) walkRef.current = null;
  }, [picture, dur]);
  // Preload the next item so the gap at its start is as small as it can be.
  const nextPath = q.neighbourOf(1, true, flowRepeat);
  // Previous / Next look dead at the ends of a list that is in order (Repeat off); with Repeat list, shuffle or a file that is not in the list they stay live.
  const noPrev = pos !== null && !q.shuffle && q.neighbourOf(-1, false, flowRepeat) === null;
  const noNext = pos !== null && !q.shuffle && q.neighbourOf(1, false, flowRepeat) === null;
  const endTip = (d: 1 | -1) => (pos && pos.n === 1 ? "No other clips here" : d > 0 ? "That was the last one" : "This is the first one");
  useEffect(() => {
    if (!nextPath || nextPath === path || isPicture === undefined) return;
    void lastshot.allowMedia([nextPath]).catch(() => undefined);
    if (PICTURE.test(nextPath)) {
      const img = new Image();
      img.src = assetUrl(nextPath);
    }
  }, [nextPath, path, isPicture]);
  const nextIsMedia = !!nextPath && nextPath !== path && !PICTURE.test(nextPath) && dur > 0;
  // The next video's start is read 4 s after this one's first frame (never while it opens), unless turned off.
  const [preloadOf, setPreloadOf] = useState<string | null>(null);
  const preloadNow = prefs.preloadNext && preloadOf === path;
  useEffect(() => {
    if (!firstFrame || !prefs.preloadNext) return;
    const t = window.setTimeout(() => setPreloadOf(path), 4000);
    return () => window.clearTimeout(t);
  }, [firstFrame, path, prefs.preloadNext]);
  // Crossfade: near the end of a song the next one starts and fades in while this one's tail fades out.
  const crossedAt = useRef<string | null>(null);
  useEffect(() => {
    if (!video || !isSound || prefs.crossfadeMs <= 0 || !nextPath || nextPath === path || !SOUND.test(nextPath)) return;
    const on = () => {
      if (video.currentTime < 1) crossedAt.current = null;
      if (video.paused || crossedAt.current === path || q.stopAfter) return;
      const at = crossfadeStart(video.duration, prefs.crossfadeMs);
      if (at === null || video.currentTime < at) return;
      crossedAt.current = path;
      const ms = Math.max(200, Math.min(prefs.crossfadeMs, (video.duration - video.currentTime) * 1000 + 50));
      playTail(path, video.currentTime, ms, video.muted ? 0 : video.volume, video.playbackRate);
      fxs.fadeInNext(ms);
      walk(1, true);
    };
    video.addEventListener("timeupdate", on);
    return () => video.removeEventListener("timeupdate", on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, isSound, prefs.crossfadeMs, nextPath, path, q.stopAfter]);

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
    // Parts removed from the middle: the in-out span would bring them back, so the cut is made by quick edit (as Ctrl+C does).
    if (qe.parts > 1) return void qe.save("share");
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
    if (qe.parts > 1) return void qe.save("clips");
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
  const share = () => void (qe.parts > 1 ? qe.save("share") : props.onShare(clipOrFile(), range()));
  /** The Share menu's facts and verbs for the clip on show (and its marked part). */
  const shareSubject = (): ShareSubject => {
    const c = clipOrFile();
    return { path, title: c.title, game: c.game, createdMs: c.created_unix_ms, sizeBytes: c.size_bytes, seconds: dur || c.duration_seconds, width: c.width || video?.videoWidth || 0, height: c.height || video?.videoHeight || 0, fps, hasAudio: c.has_audio, video: isVideo && !isSound };
  };
  const shareMenuInput = (mb: number) => shareInput(shareSubject(), mb, range(), lastshot.isTauri(), shareChannels());
  const shareMenuOps = () =>
    shareOps(shareSubject(), range(), {
      copy: () => void copy(),
      shrink: (mb) => void (qe.parts > 1 ? qe.save("share") : props.onShare(clipOrFile(), range(), mb)),
      discord: shareAvailable() ? (mb, ch) => shareToDiscord(clipOrFile(), range(), mb, ch) : undefined,
      edit: (intent) => props.onEditor([path], "open", { intent, range: range() }),
      toast: (tone, title, body) => props.onToast(tone, title, body),
      native: lastshot.isTauri(),
    });
  /** The card's picture: this frame (or, cleared, the automatic one), at once everywhere the library shows it. */
  const setCoverHere = async (on: boolean) => {
    const t = on ? (video?.currentTime ?? 0) : undefined;
    if (t === undefined) clearCover(path);
    else setCover(path, t);
    try {
      const data = await lastshot.getClipThumbnail(path, t ?? 1);
      if (data) {
        cacheThumbnail(path, data);
        libraryStore.patch([path], (c) => ({ ...c, thumbnail: data }));
      }
      say(on ? "This frame is the cover" : "The cover is automatic again");
    } catch (e) {
      props.onToast("err", "Could not set the cover", errText(e));
    }
  };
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
  /**
   * Mark up: the picture editor over the viewer (arrows, text, blur, crop...). A picture is edited as itself
   * (Save writes a marked copy next to it); a video's frame is taken at full size and saved next to the clip.
   */
  const [markup, setMarkup] = useState<{ source: { path: string } | { png: string }; name: string; dir: string; startCrop: boolean } | null>(null);
  const openMarkup = (startCrop = false) => {
    const stem = baseName(path).replace(/\.[^.]+$/, "");
    if (isPicture) return setMarkup({ source: { path }, name: stem, dir: dirOf(path), startCrop });
    if (isSound) return;
    video?.pause();
    const c = api.current?.frame();
    if (!c) return say("No frame to mark up yet");
    try {
      const at = clock(now()).replace(/[:.]/g, "-");
      setMarkup({ source: { png: c.toDataURL("image/png") }, name: `${stem} frame ${at}`, dir: dirOf(path), startCrop });
    } catch (e) {
      props.onToast("err", "Could not take the frame", errText(e));
    }
  };
  const annotateFrame = async () => openMarkup();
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
    return letGo();
  };
  /** Lets go of the file (WebView2 holds it open while it plays); the returned function takes it back. */
  const letGo = () => {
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
  // Quick edit (E, the Quick edit button, I / O): the bar becomes a cutting bar, a row of edit tools under it.
  const qe = useQuickEdit({
    path,
    fileKey: keyOf(path),
    dur,
    fps,
    video,
    isSound: fileSound,
    keysOn: () => active && !renaming && !markup && viewerKeysOn(),
    now,
    seek: (t) => seek(t),
    say,
    toast: props.onToast,
    changed: props.onChanged,
    tabId: props.tabId,
    crop: () => {
      const c = settings.crop;
      const w = video?.videoWidth ?? 0;
      const h = video?.videoHeight ?? 0;
      return c && w > 0 && h > 0 ? { x: c.x / w, y: c.y / h, w: c.w / w, h: c.h / h } : null;
    },
    turn: () => api.current?.getView().rot ?? 0,
    startCrop: () => api.current?.startCrop(),
    turnBy: (deg) => api.current?.turn(deg),
    gain: () => (vol.muted ? 1 : volLevel / 100),
    setSpeed,
    saveFrame: async () => (await api.current?.saveFrame()) ?? null,
    openEditor: (r, parts) => props.onEditor([path], "open", r ? { range: r, ...(parts && parts.length > 1 ? { parts } : {}) } : undefined),
    release: letGo,
    reload: () => setReloadN((n) => n + 1),
    openPath: (p) => props.onPath(p),
    setCut,
    cutNow: () => cut,
  });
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
  /** Files back from the Recycle Bin (Undo on a delete) return to the list at the place they left. */
  const unforget = (back: [string, number][]) => {
    const put = (l: string[]) => {
      const out = l.slice();
      for (const [p, i] of [...back].sort((x, y) => x[1] - y[1])) if (!out.includes(p)) out.splice(i < 0 || i > out.length ? out.length : i, 0, p);
      return out;
    };
    if (q.folderMode) setFolder((f) => (f ? { ...f, list: put(f.list) } : f));
    else q.reorder(put(itemsRef.current), "Bring back from the Recycle Bin");
    props.onChanged();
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
  const viewerKeysOn = useCallback((e?: KeyboardEvent) => !keysElsewhere(undefined, e ?? currentKey() ?? undefined), []);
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
  const setSideOrderFor = useCallback((list: string[], filtered = false) => {
    // A search or a kind filter in the panel hides rows: the play order stays the whole folder, the count says the filter is on (F54).
    setSideFilter(filtered);
    if (filtered) return;
    const media = list.filter((x) => LISTED.test(x));
    const dir = media.length ? dirOf(media[0]) : "";
    setSideOrder((o) => (o && o.dir === dir && o.list.length === media.length && o.list.every((x, i) => x === media[i]) ? o : dir ? { dir, list: media } : null));
  }, []);
  // Stable for the Folder tab (it is a big list: it must not redraw on every time tick).
  const sideFns = useRef({ playFromSide, queueFromSide, leaveSide, releaseForDelete, afterGone, followAll: (p: [string, string][], n: boolean) => followAllRef.current(p, n), nextAfter: () => nextAfter.current });
  sideFns.current = { playFromSide, queueFromSide, leaveSide, releaseForDelete, afterGone, followAll: (p, n) => followAllRef.current(p, n), nextAfter: () => nextAfter.current };
  const browserFn = props.browser;
  const clipByPath = useMemo(() => new Map(clips.map((c) => [c.path, c])), [clips]);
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

  // A narrow viewer cannot hold both panels and a picture worth looking at: opening the media panel puts the playlist away.
  useEffect(() => {
    const w = rootRef.current?.clientWidth ?? 9999;
    if (mediaPanel && w < 1100) setPanel(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaPanel]);

  // ------------------------------------------------------------ keys
  // Every viewer key also waits while focus is in the side panel (its lists have their own keys)
  // and while a dialog is open (the dialog owns Esc, Enter and the rest).
  const k = (id: string, run: () => void, when?: () => boolean) => ({ ...ck(id), run, when: () => viewerKeysOn() && (when ? when() : true) });
  const isVideo = !isPicture;
  // The subtitle style panel belongs to a video: a picture on show has nothing to style, so it is closed (not left open over it, nor lit later).
  useEffect(() => {
    if (isPicture) {
      setSubPanel(false);
      setSubEdit(false);
    }
  }, [isPicture]);
  /** Hide everything (bars, pointer, panel, messages) or bring it back; the one message that stays says how to undo. */
  /** A video plays as sound only (and back): the picture is not drawn, the wave or a visualizer shows instead. */
  const toggleAudioOnly = () => {
    const on = !prefs.audioOnly;
    setPrefs({ audioOnly: on });
    say(on ? "Audio only: the picture is hidden" : "The picture is back");
  };
  /** The visualizer for sound: off (the file's wave), bars, an oscilloscope, a circle. */
  const cycleViz = () => {
    const v = nextViz(prefs.visualizer);
    setPrefs({ visualizer: v });
    say(`Visualizer: ${VIZ_NAMES[v]}`);
  };
  const toggleZen = () => {
    if (zen) {
      setZen(false);
      return;
    }
    setZen(true);
    say(ZEN_MSG, { label: "Show", run: () => setZen(false) });
  };
  // T20 (F2): a mode toast goes the moment its mode ends (Ctrl+H, Esc, Show, the bottom edge, leaving clean view or full screen).
  useEffect(() => {
    if (!zen) setStatusMsg((x) => (x === ZEN_MSG ? null : x));
  }, [zen]);
  const inMode = clean || fullscreen;
  useEffect(() => {
    if (!inMode) setStatusMsg((x) => (x === KEPT_MSG ? null : x));
  }, [inMode]);
  // Notes: "N" adds a time-stamped line to this clip's note; a note's [1:42] asks this viewer to jump.
  const noteHere = async () => {
    try {
      const { noteAt } = await import("../notes/clipNote");
      await noteAt(path, meta?.title || path.split(/[\\/]/).pop() || "", isVideo ? now() : null, meta?.duration_seconds);
      say("Added to this clip's note (Notes tab)");
    } catch (e) {
      say(`Could not add the note: ${String(e)}`);
    }
  };
  useEffect(() => listenSeek(path, (t) => seekRef.current(t)), [path]);
  const listDialog = useListCommands({ items: q.items, path, missing: q.missing, repeat, shuffle: q.shuffle, keysOn: viewerKeysOn, say, play: (p) => { walkRef.current = null; props.onPath(p); }, addMedia: q.addMedia, expand: q.expand, reorder: q.reorder, undo: q.undo, saveList: () => void q.saveList(), openList: () => void q.openList(), forget, unforget });
  useShortcuts(
    CLIPVIEW_SCOPE,
    [
      // A picture has no time: the arrows walk the folder, like the Windows Photos viewer.
      k("back-5", () => (isVideo ? seek(now() - 5) : void walk(-1))),
      k("on-5", () => (isVideo ? seek(now() + 5) : void walk(1))),
      k("back-1", () => seek(now() - 1), () => isVideo),
      k("on-1", () => seek(now() + 1), () => isVideo),
      k("start", () => (isVideo ? seek(0) : anim?.toFrame(0)), () => isVideo || !!anim),
      k("end", () => (isVideo ? seek(dur) : anim?.toFrame(anim.frames - 1)), () => isVideo || !!anim),
      k("vol-up", () => volBy(0.05), () => isVideo),
      k("vol-down", () => volBy(-0.05), () => isVideo),
      k("mute", toggleMute, () => isVideo),
      k("note-at", () => void noteHere(), () => !!meta),
      k("fullscreen", () => props.onFullscreen(!fullscreen)),
      k("clean", () => (zen ? setZen(false) : setClean((c) => !c))),
      k("zen", toggleZen),
      k("exit", () => (zen ? setZen(false) : fullscreen ? props.onFullscreen(false) : clean ? setClean(false) : props.onBack?.()), () => zen || fullscreen || clean || !!props.onBack),
      k("prev", () => void walk(-1)),
      k("next", () => void walk(1)),
      k("playlist", () => togglePanel()),
      k("shuffle", () => toggleShuffleSay()),
      k("repeat", cycleRepeat),
      k("slideshow", toggleSlideshow, () => q.items.some((x) => PICTURE.test(x))),
      k("scrub-mode", () => {
        setScrubMode((m) => !m);
        say(scrubMode ? "Scrub mode off" : "Scrub mode: drag on the picture to sweep through the clip");
      }, () => isVideo),
      k("goto", () => setEditTime(clock(now(), false)), () => isVideo),
      k("subs", sub.toggle, () => isVideo),
      k("sub-style", () => setSubPanel((o) => !o), () => isVideo),
      k("sub-earlier", () => sub.bumpDelay(-0.1), () => isVideo && !!sub.active),
      k("sub-later", () => sub.bumpDelay(0.1), () => isVideo && !!sub.active),
      k("star", () => meta && void props.onToggleFavorite(meta), () => !!meta),
      k("rename", () => setRenaming(baseName(path))),
      k("delete", () => void remove()),
      k("delete-permanent", () => void remove(true)),
      k("in", qe.startHere, () => isVideo),
      k("out", qe.endHere, () => isVideo),
      k("quick-edit", qe.toggleOn, () => isVideo),
      k("clear-cut", () => {
        setCut({ a: null, b: null });
        if (!editEmpty(qe.edit)) qe.clear();
      }, () => cut.a !== null || cut.b !== null || !editEmpty(qe.edit)),
      // A cut with parts removed in the middle is more than one in-out part: Copy, Save and Share go through quick edit.
      k("copy", () => void (qe.parts > 1 ? qe.save("share") : copy())),
      k("copy-frame", () => void copyFrame()),
      k("save-part", () => void (!editEmpty(qe.edit) ? qe.save("clips") : savePart()), () => isVideo),
      k("share", () => (qe.parts > 1 ? void qe.save("share") : share()), () => isVideo),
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
      k("media-panel", () => toggleMedia(), () => !isPicture),
      k("speed-up-fine", () => fineSpeed(0.05), () => isVideo),
      k("speed-down-fine", () => fineSpeed(-0.05), () => isVideo),
      k("chapter-prev", () => jumpChapter(-1), () => isVideo),
      k("chapter-next", () => jumpChapter(1), () => isVideo),
      k("audio-track", () => cycleAudio(), () => isVideo),
      k("aspect", () => cycleAspect(), () => isVideo && !isSound),
      k("audio-only", () => toggleAudioOnly(), () => !isPicture && !fileSound),
      k("visualizer", () => cycleViz(), () => isSound),
      k("mark-prev", () => jumpMark(-1), () => isVideo),
      k("mark-next", () => jumpMark(1), () => isVideo),
      k("loud-prev", () => jumpLoud(-1), () => isVideo),
      k("loud-next", () => jumpLoud(1), () => isVideo),
      k("markup", () => openMarkup(), () => !isSound),
    ],
    active && !renaming && !markup,
  );

  /** The next (or previous) loud moment in the wave: a shot, a shout (half a second before it). */
  const lastLoud = useRef<{ path: string; t: number; at: number } | null>(null);
  /** The previous / next mark; a mark just behind the playhead is skipped, so Back from a mark goes to the one before. */
  const jumpMark = (dir: 1 | -1) => {
    const t = now();
    const to = dir > 0 ? markers.find((m) => m > t + 0.25) : [...markers].reverse().find((m) => m < t - 0.75);
    if (to === undefined) return say(markers.length ? (dir > 0 ? "No mark after this" : "No mark before this") : "This clip has no marks");
    seek(to);
  };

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
    if (w && !w.have) return go(w);
    if (w) {
      // Still being read: a moment found before the unread part is certain; otherwise that part is read first, then it goes.
      const from = loudFrom(lastLoud.current && lastLoud.current.path === path ? lastLoud.current : null, now());
      const t = nextLoud(w, from, dir);
      const un = firstUnread(w, Math.round(from * w.rate), dir);
      if (t !== null && (un === null || (dir > 0 ? t * w.rate < un : t * w.rate > un))) return go(w);
      wantWaveAt(path, un === null ? from : un / w.rate, waveVer);
    }
    say(w?.progress !== undefined ? `Reading the sound wave… ${Math.round(w.progress * 100)}%` : "Reading the sound wave…");
    const at = path;
    void loadWave(path, undefined, waveVer, undefined, dur).then((x) => {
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
  /** The wheel over the bar (or the sound wave): 5 s a notch, Shift 1 s, Ctrl one frame; up = later (the setting flips it). */
  const barNotches = useRef(wheelNotches());
  const barWheel = (e: React.WheelEvent) => {
    // A touchpad's small deltas add up to whole notches (one swipe is not 30 jumps of 5 s).
    const n = barNotches.current(e.deltaY || e.deltaX, e.deltaMode);
    if (!n) return;
    const dir = prefs.wheelUpForward ? -n : n;
    seek(now() + dir * (e.ctrlKey ? 1 / fps : e.shiftKey ? 1 : 5));
  };
  /** A fine scrub is on (the pointer is away from the bar): the hover picture follows the playhead, not the pointer's x. */
  const scrubFine = useRef(false);
  const scrubDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (e.shiftKey) return loopDrag(e);
    if (thumbOn !== path) setThumbOn(path);
    const was = video && !video.paused;
    const startT = time0.current;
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
        scrubFine.current = false;
        setScrubHud(null);
        return;
      }
      const w = scrubRef.current?.getBoundingClientRect().width || 1;
      const to = anchorT + ((ev.clientX - anchorX) / w) * dur * factor;
      const dir = Math.sign(to - time0.current);
      seek(to);
      scrubFine.current = true;
      // Fine scrub goes frame by frame: pre-render the frames around here (unless it is off).
      nudgeRef.current(dir);
      const at = Math.max(0, Math.min(dur, to));
      setHover({ x: dur ? (at / dur) * w : 0, t: at });
      thumbWant.current = at;
      drawThumb();
      setScrubHud(`Fine scrub ${factor === 0.25 ? "¼" : factor === 0.08 ? "1/12" : "1/50"} speed · ${clock(Math.max(0, Math.min(dur, to)), true, fps)}`);
    };
    // Esc during the drag puts the picture back where it was (same as every value control).
    const esc = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.stopPropagation();
      seek(startT);
      cancel();
    };
    window.addEventListener("keydown", esc, true);
    const off = () => {
      window.removeEventListener("keydown", esc, true);
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      dragOff.current = null;
    };
    const up = () => {
      off();
      scrubFine.current = false;
      setScrubHud(null);
      if (was) void video?.play().catch(() => undefined);
    };
    // A cancelled pointer (a touch taken over, the window losing the capture) ends the drag too.
    const cancel = () => {
      off();
      scrubFine.current = false;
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
  const gest = useRef({ video, fps, dur, wheel: prefs.pausedWheel, sound: isSound, upFwd: prefs.wheelUpForward });
  gest.current = { video, fps, dur, wheel: prefs.pausedWheel, sound: isSound, upFwd: prefs.wheelUpForward };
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
      /** The wheel's notches to frames: up goes forward unless the setting flips it. */
      wheelSign: () => (gest.current.upFwd ? -1 : 1),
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
        const dir = Math.sign(to - v.currentTime);
        seekRef.current(to);
        // A frame drag: pre-render the frames around here (unless it is off).
        if (dir) nudgeRef.current(dir);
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
    // A pre-rendered frame: drawn at once, no seek.
    const ready = frames.cache.peek(thumbWant.current);
    if (ready) {
      const ctx = c.getContext("2d");
      if (ctx) {
        c.width = 160;
        c.height = Math.round((160 * ready.height) / ready.width) || 90;
        ctx.drawImage(ready, 0, 0, c.width, c.height);
        thumbWant.current = null;
        thumbSeq.current++;
        setThumbHas(true);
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
      // Not when a pre-rendered frame for a later hover was drawn meanwhile.
      if (ctx && v.videoWidth && seq === thumbSeq.current) {
        c.width = 160;
        c.height = Math.round((160 * v.videoHeight) / v.videoWidth) || 90;
        ctx.drawImage(v, 0, 0, c.width, c.height);
        setThumbHas(true);
      }
      thumbBusy.current = false;
      if (thumbWant.current !== null) drawThumb();
    };
    v.addEventListener("seeked", done);
    v.currentTime = t;
  }, [frames.cache]);
  const scrubHover = (e: React.PointerEvent) => {
    const r = scrubRef.current?.getBoundingClientRect();
    if (!r || scrubFine.current) return;
    if (thumbOn !== path) setThumbOn(path);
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
  const chapters = mediaInfo?.chapters ?? [];
  const jumpChapter = (dir: 1 | -1) => {
    if (!chapters.length) return say("This file has no chapters");
    const t = chapterJump(chapters, now(), dir);
    if (t === null) return say("No later chapter");
    seek(t);
    const i = chapterAt(chapters, t);
    say(`Chapter ${i + 1} of ${chapters.length}: ${chapters[i].title}`);
  };
  /** Plays another sound track: a temporary copy with that track only (stream copy), carried on from where it was. */
  const pickAudio = async (t: FileTrack | null) => {
    if (audioBusy) return;
    if (t === null) {
      if (audioSwitch) {
        resumeAt.current = { t: now(), play: !!video && !video.paused };
        setAudioSwitch(null);
        say("Sound track: the file's own choice");
      }
      return;
    }
    if (t.remuxIndex === null) return say(`${t.codec} cannot be switched to yet`);
    if (audioPick === t.remuxIndex) return;
    setAudioBusy(true);
    say(`Preparing sound track ${t.index + 1}…`);
    try {
      const tmp = await lastshot.audioVariant(path, t.remuxIndex);
      resumeAt.current = { t: now(), play: !!video && !video.paused };
      setAudioSwitch({ for: path, pick: t.remuxIndex, tmp });
      say(`Sound track: ${audioLabel(t)}`);
    } catch (e) {
      say(`Could not switch the sound track: ${String(e)}`);
    } finally {
      setAudioBusy(false);
    }
  };
  // Resume's extras (see `useResume` above): what is read each time it saves, and what is put back once the tracks are known.
  const settingsRef2 = useRef(settings);
  settingsRef2.current = settings;
  const audioPickRef = useRef(audioPick);
  audioPickRef.current = audioPick;
  const subActiveRef = useRef<string | undefined>(undefined);
  subActiveRef.current = sub.tracks.length ? (sub.active?.id ?? "") : undefined;
  const applyPending = () => {
    const p = pendingExtra.current;
    if (!p) return;
    if (p.a !== undefined && mediaInfo) {
      const t = audioTracks(mediaInfo).find((x) => x.remuxIndex === p.a);
      if (t && audioPickRef.current !== p.a) void pickAudio(t);
      p.a = undefined;
    }
    if (p.u !== undefined && sub.tracks.length) {
      if (p.u === "") sub.setActive(null);
      else if (sub.tracks.some((x) => x.id === p.u && !x.image)) sub.setActive(p.u);
      p.u = undefined;
    }
    if (p.a === undefined && p.u === undefined) pendingExtra.current = null;
  };
  useEffect(() => {
    pendingExtra.current = null;
  }, [path]);
  useEffect(() => {
    applyPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaInfo, sub.tracks]);
  const cycleAudio = () => {
    if (tracks.set.rows.length) return say(tracks.cycle());
    const a = audioTracks(mediaInfo);
    if (a.length < 2) return say(a.length ? "This file has only one sound track" : "No sound tracks listed for this file");
    const ok = a.filter((x) => x.remuxIndex !== null);
    if (ok.length < 2) return say("The other sound tracks are in a format that cannot be switched to yet");
    const at = ok.findIndex((x) => x.remuxIndex === (audioPick ?? 0));
    void pickAudio(ok[(at + 1) % ok.length]);
  };
  const cycleAspect = () => {
    const r = nextAspect(settings.aspect ?? null);
    setSettings((s) => ({ ...s, aspect: r }));
    say(`Shape: ${aspectLabel(r)}`);
  };
  useMediaSession({
    // A video playing in a background tab keeps its media keys and the system "now playing".
    active: (active || playing) && !isPicture,
    title: baseName(path).replace(/\.[^.]+$/, ""),
    video,
    onPrev: () => void walk(-1),
    onNext: () => void walk(1),
    onSeek: (t) => seek(t),
  });
  const fineSpeed = (d: number) => {
    const s = Math.max(0.1, Math.min(16, Math.round((settings.speed + d) * 100) / 100));
    setSpeed(s);
    say(`Speed ${s}×`);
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
    // Kept on but hidden by hide-everything: one click shows it, as the unlit light promises.
    if (zen && tools && !isSound) return setZen(false);
    setTools((t) => {
      try {
        localStorage.setItem("lastshot.viewer.tools", t ? "0" : "1");
      } catch {
        /* a convenience */
      }
      return !t;
    });
  };
  // The toggled View tools bar is a layer: one Esc closes it (after any menu above it), card T8; focus stays where it is.
  usePopupLayer(toggleTools, undefined, tools && !isSound && !isPicture, { restore: false });
  const cycleResume = () => {
    const next = resume.mode === "ask" ? "always" : resume.mode === "always" ? "never" : "ask";
    resume.setMode(next);
    say(next === "never" ? "Files start from the beginning" : next === "always" ? `Files over ${RESUME_MIN_DURATION} s resume at once` : `Files over ${RESUME_MIN_DURATION} s offer to resume`);
  };

  /** The full menu: every control with its key, so nothing lives only on the keyboard. */
  const fr = frames.status;
  const frPct = fr.total > 0 ? Math.min(100, Math.round((fr.done / fr.total) * 100)) : 0;
  const frModeLabel = PRERENDER_MODES.find((m) => m.value === prefs.prerender)?.label ?? "When I step or scrub";
  /** What the pre-render button says on hover. */
  const frRange = fr.range ? `${clock(fr.range.from)}–${clock(fr.range.to)}` : "";
  const frTip =
    (fr.state === "error" && fr.error ? `Not pre-rendered: ${fr.error}. ` : fr.note && fr.state !== "idle" && !(fr.state === "paused" && fr.explicit) ? `${fr.note}. ` : "") +
    (fr.state === "preparing"
      ? `Pre-rendering ${frRange}… ${frPct}% (${fmtMB(fr.bytes)}): click to pause (what is done stays)`
      : fr.state === "paused" && fr.done === 0 && fr.explicit
        ? `Pre-render of ${frRange} waits for a pause. Click to cancel`
        : fr.state === "paused"
          ? `Pre-render paused at ${frPct}% (${frRange}, ${fmtMB(fr.bytes)})${fr.explicit && fr.note ? `: ${fr.note.toLowerCase()}` : ""}. What is done works already; click to carry on, the cross frees it`
          : fr.state === "ready" && fr.range
            ? `Pre-rendered ${frRange} (${fmtMB(fr.bytes)}${fr.size ? `, ${fr.size.w}×${fr.size.h}` : ""}${fr.compact ? ", kept compact" : ""}${fr.explicit ? "" : ", by itself"}). Comma and Period step at once there. ${fr.explicit ? "Click to free it" : `Click to pre-render ${prepRange().what}`}`
            : `Pre-render decodes the video ahead into memory so frame-by-frame steps and scrubbing are instant. Click: ${prepRange().what} (set I and O, or A and B, for a part). By itself: ${frModeLabel.toLowerCase()} (right-click to change)`);
    /** Opens the controls menu at its Pre-render section (the mode and memory settings are there). */
  const openFramesMenu = () => {
    // The Pre-render button is hidden in a narrow window (a zero rect): the controls button, else the window's top right.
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
        `Pre-rendered ${fr.range ? `${clock(fr.range.from)}–${clock(fr.range.to)}` : "here"} (${fmtMB(fr.bytes)}): Comma and Period step at once.${fr.note ? ` ${fr.note}.` : ""}`,
        fr.note ? { label: "Set memory", run: openFramesMenu } : undefined,
      );
    else if (fr.state === "error") say(`Not pre-rendered${fr.error ? `: ${fr.error}` : ""}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fr.state]);
  /** The All controls menu as one short column: what the bar had no room for first (open at its side), then short groups as side panels. */
  const droppedRef = useRef(0);
  const bigItems = (): PopMenuItem[] => {
    const secs = bigSections();
    const SHORT: Record<string, string> = { "Pre-render": "Pre-render", "Seek bar": "Seek bar", "Subtitles and sound": "Subtitles and sound", "Bars and pointer": "Bars", "Cut, copy and share": "Cut and share", "This file": "This file" };
    const short = (t: string) => SHORT[Object.keys(SHORT).find((k) => t.startsWith(k)) ?? ""] ?? t.replace(/\s*\(.*$/, "");
    const clean = (l: string) => l.replace(/\s*\((click|off|the|then|prepared)[^)]*\)?/i, "").replace(/ by themselves$/, ", automatic").replace(/^(.{3,28}?): .{12,}$/, (m, h) => (m.length > 36 ? h : m));
    const seen = new Set<string>();
    const toLeaf = (r: MenuRow): PopMenuItem => ({ label: clean(r.label), key: r.key, check: r.on, off: r.off, danger: r.danger, title: r.label, run: r.run });
    const help = secs.find((x) => x.title === "What the bar shows");
    const groups: PopMenuItem[] = secs
      .filter((x) => x !== help)
      .map((x) => {
        const sub: PopMenuItem[] = [];
        for (const r of x.rows) {
          const k = r.label + "|" + (r.key ?? "");
          if (seen.has(r.label) && !r.key) continue;
          seen.add(r.label);
          void k;
          sub.push(toLeaf(r));
        }
        return { label: short(x.title), sub, title: x.title === "Seek bar (Shift+drag on it: an A–B loop; wheel 5 s, Shift 1 s, Ctrl a frame)" ? help?.rows.map((r) => r.label).join(String.fromCharCode(10)) + String.fromCharCode(10) + x.title : x.title } as PopMenuItem;
      });
    // The controls the bar had no room for, found among the rows by what the bar's own button says.
    const MAP: [RegExp, RegExp][] = [
      [/Previous in the list/, /^Previous in the list/], [/Next in the list/, /^Next in the list/], [/frame back/i, /^One frame back/], [/frame on/i, /^One frame on/],
      [/^Pre-render/, /^(Pre-render (the|about|\d)|Pause pre-render|Carry on pre-render|Free the pre-render|Cancel the pre-render)/], [/^Cut/, /^Cut: in/], [/^Cut/, /^Cut: out/], [/Scrub mode/, /^Scrub mode/], [/Audio only/, /^Audio only/],
      [/^Subtitles/, /^Subtitles: o/], [/^Speed/, /^Faster/], [/^Speed/, /^Slower/], [/^A–B/, /^Loop: /], [/View tools/, /^View tools/], [/^Shuffle/, /^Shuffle/], [/^Repeat/, /^Repeat/],
      [/^(Copy frame)/, /^Copy this frame/], [/^Pin frame/, /^Pin to screen/], [/^Clean view/, /^Clean view/], [/^Sound tracks/, /^Sound tracks:/], [/^Hide every/, /^Hide everything/], [/^(100%|Volume|Click to type)/, /^Louder/], [/^(100%|Volume)/, /^Quieter/],
    ];
    const gone = Array.from(controlsRow?.querySelectorAll<HTMLElement>("[data-shed]") ?? []).map((e) => e.getAttribute("aria-label") || e.title || e.textContent || "");
    const flat = secs.flatMap((x) => x.rows);
    const dropped: PopMenuItem[] = [];
    const used = new Set<MenuRow>();
    for (const [a, b] of MAP) {
      if (!gone.some((g) => a.test(g.trim()))) continue;
      const r = flat.find((x) => b.test(x.label) && !used.has(x));
      if (r) (used.add(r), dropped.push(toLeaf(r)));
    }
    droppedRef.current = dropped.length;
    return [...(dropped.length ? [{ label: `Not on the bar (${dropped.length})`, sub: dropped, title: "These did not fit the bar at this width" } as PopMenuItem] : []), ...groups];
  };
  // T42: One number: the badge and the tooltip on All controls are the length of the menu's "Not on the bar" list.
  useEffect(() => {
    bigItems();
    setShedRows(shedKey ? droppedRef.current : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shedKey]);
  const soundOutRows = (): MenuRow[] => {
    const k = thisKind();
    const sk = getSink();
    const list = sinkChoices(sk.state, k, sk.win, sk.outputs);
    return list.length < 2 ? [] : list.map((c) => ({ label: c.pick === "same" ? c.label.replace(/^Same as Lastshot/, "Play where Lastshot plays") : `Play on ${c.label}`, on: c.on, run: () => pickChoice(k, c) }));
  };
  // A picture has no playback: every row that would only be greyed for it (and the legends of the seek bar) is left out, and a section with nothing left too.
  const bigSections = (): MenuSection[] => bigSectionsAll().map((x) => ({ ...x, rows: x.rows.filter((r) => !r.hide && !(isPicture && r.off)) })).filter((x) => !isPicture || (x.rows.length > 0 && !/^(Seek bar|Speed and loop|What the bar shows)/.test(x.title)));
  const bigSectionsAll = (): MenuSection[] => {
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
          { label: "Previous mark", key: kh("mark-prev"), off: !v || !markers.length, run: () => jumpMark(-1) },
          { label: "Next mark", key: kh("mark-next"), off: !v || !markers.length, run: () => jumpMark(1) },
          { label: "Previous loud moment", key: kh("loud-prev"), off: !v, run: () => jumpLoud(-1) },
          { label: "Next loud moment", key: kh("loud-next"), off: !v, run: () => jumpLoud(1) },
        ],
      },
      {
        title: "Pre-render (decodes ahead so frame steps and scrubbing are instant)",
        rows: [
          {
            label:
              fr.explicit && fr.state === "preparing"
                ? `Pause pre-render (${frPct}%; what is done stays)`
                : fr.explicit && fr.state === "paused" && fr.done === 0
                  ? "Cancel the pre-render that waits for a pause"
                  : fr.explicit && fr.state === "paused"
                    ? `Carry on pre-render (paused at ${frPct}%)`
                    : fr.explicit && fr.state === "ready"
                      ? `Free the pre-render (${fmtMB(fr.bytes)})`
                      : `Pre-render ${prepRange().what}`,
            key: kh("prepare-frames"),
            off: !v || isSound,
            run: () => (fr.explicit && fr.state === "paused" && fr.done === 0 ? freeFrames() : prepareFrames()),
          },
          { label: `Free the pre-render${fr.bytes ? ` (${fmtMB(fr.bytes)})` : ""}`, off: !v || isSound || fr.state === "idle", run: freeFrames },
          ...(settings.ab.a !== null && settings.ab.b !== null && !(cut.a !== null && cut.b !== null)
            ? []
            : [{ label: "Pre-render the whole clip", off: !v || isSound || prepRange().what === "the whole clip", run: () => prepareFrames("all") }]),
          // When it starts by itself: one checked row per choice (the current one is always visible).
          ...PRERENDER_MODES.map((m) => ({
            label: `By itself: ${m.label.charAt(0).toLowerCase()}${m.label.slice(1)}`,
            on: prefs.prerender === m.value,
            off: !v || isSound,
            run: () => {
              setPrefs({ prerender: m.value });
              say(`Pre-render by itself: ${m.label}`);
            },
          })),
          // The memory, one checked row per size (a size typed in Settings shows as its own row).
          ...(PRERENDER_MB.includes(prefs.prerenderMB) ? PRERENDER_MB : [...PRERENDER_MB, prefs.prerenderMB].sort((x, y) => x - y)).map((mb) => ({
            label: `Memory: ${mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}`,
            on: prefs.prerenderMB === mb,
            off: !v || isSound,
            run: () => setPrefs({ prerenderMB: mb }),
          })),
          // What it is, and how to pick the part (shown, not clickable).
          { label: "Decodes ahead so frame steps are instant", off: true, run: () => undefined },
          { label: "Set I–O or A–B to pre-render just that part", off: true, run: () => undefined },
        ],
      },
      {
        title: "Seek bar (Shift+drag on it: an A–B loop; wheel 5 s, Shift 1 s, Ctrl a frame)",
        rows: [
          { label: "Show the sound as a wave", on: prefs.wave, off: !v || isSound, run: () => setPrefs({ wave: !prefs.wave }) },
          { label: "Show the clip's markers", on: prefs.barMarkers, off: !v, run: () => setPrefs({ barMarkers: !prefs.barMarkers }) },
          { label: "Frame number in the bar's hover", on: prefs.frameNo, off: !v || isSound, run: () => setPrefs({ frameNo: !prefs.frameNo }) },
          { label: "Wheel up goes forward (frames, the bar, the wave; off: down goes forward)", on: prefs.wheelUpForward, run: () => setPrefs({ wheelUpForward: !prefs.wheelUpForward }) },
          { label: "Always start in Hand mode (H: the wheel zooms, a drag moves the picture)", on: prefs.handAlways, off: isSound, run: () => setPrefs({ handAlways: !prefs.handAlways }) },
          { label: "Wheel on a paused clip steps frames (off: zooms)", on: prefs.pausedWheel === "frames", off: !v || isSound, run: () => setPrefs({ pausedWheel: prefs.pausedWheel === "frames" ? "zoom" : "frames" }) },
        ],
      },
      {
        // A legend for the bar's small signs (the user could not tell what they were).
        title: "What the bar shows",
        rows: [
          { label: "[ I ] and [ O ]: where the part starts and ends (keys I and O); copy, save or cut the part in ⋯", off: true, run: () => undefined },
          { label: "Green diamonds on the seek bar: the clip's marks (the mark key, in the replay or a recording); [ and ] jump between them", off: true, run: () => undefined },
          { label: "Green strip under the seek bar: what is pre-rendered (Pre-render, key U); bright when you asked for it", off: true, run: () => undefined },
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
          ...(ab.a !== null && ab.b !== null && !isSound ? [{ label: "Pre-render the A–B loop (instant steps inside it)", off: !v || !(cut.a === null || cut.b === null), run: () => prepareFrames() }] : []),
          { label: "Loop the whole clip", key: vh("loop"), on: settings.loopAll, hide: isPicture, off: !v, run: () => setSettings((s) => ({ ...s, loopAll: !s.loopAll })) },
          { label: "Play when a file opens", on: prefs.autoplay, run: () => setPrefs({ autoplay: !prefs.autoplay }) },
          { label: `Resume where you left off: ${resume.mode}`, run: cycleResume, off: !v },
          { label: "Show the time left instead of the total", on: prefs.remaining, off: !v, run: () => setPrefs({ remaining: !prefs.remaining }) },
        ],
      },
      {
        title: "Playlist",
        rows: [
          { label: listLit ? "Close the playlist" : "Show the playlist", key: kh("playlist"), on: listLit, run: () => togglePanel() },
          { label: "Shuffle", key: kh("shuffle"), on: q.shuffle, run: toggleShuffleSay },
          { label: `Repeat: ${repeat === "off" ? "off" : repeat === "one" ? "this one" : "the whole list"}`, key: kh("repeat"), on: repeat !== "off", run: cycleRepeat },
          { label: "Stop after the one playing", on: q.stopAfter, run: q.toggleStopAfter },
          { label: slidePaused ? SLIDE_PAUSED_TIP : slideshow.on ? "Stop the slideshow" : "Slideshow (pictures advance)", key: kh("slideshow"), on: slideshow.on && !slidePaused, off: !q.items.some((x) => PICTURE.test(x)), run: toggleSlideshow },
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
          { label: "Media panel: sound effects, picture, tracks, chapters, info", key: kh("media-panel"), on: mediaOn, off: isPicture, run: () => toggleMedia() },
          ...trackMenuRows(tracks, { open: mediaOn && panelTab === "tracks", key: kh("audio-track"), off: !v || audioTracks(mediaInfo).length < 2, panel: toggleTracksPanel, cycle: cycleAudio }),
          { label: "Previous chapter", key: kh("chapter-prev"), off: !v || !chapters.length, run: () => jumpChapter(-1) },
          { label: "Next chapter", key: kh("chapter-next"), off: !v || !chapters.length, run: () => jumpChapter(1) },
          { label: silent ? "Unmute" : "Mute", key: kh("mute"), off: !v, run: toggleMute },
          { label: "Note at this moment", key: kh("note-at"), run: () => void noteHere() },
          { label: "Louder", key: kh("vol-up"), off: !v, run: () => volBy(0.05) },
          { label: "Quieter", key: kh("vol-down"), off: !v, run: () => volBy(-0.05) },
          // Where this window's sound plays (the same choice as the Sound panel's "Plays on").
          ...soundOutRows(),
        ],
      },
      {
        title: "View",
        rows: [
          { label: "View tools: zoom, turn, grid, colour, crop…", key: kh("tools"), on: toolsShown, run: toggleTools },
          { label: "Fit the whole picture", key: vh("fit"), on: !!(zoomDrawn & 1), off: isSound || !!missing, run: () => a?.fit() },
          { label: "100 %", key: vh("actual"), on: !!(zoomDrawn & 2), off: isSound || !!missing, run: () => a?.zoom100() },
          { label: "Fill the view", key: vh("fill"), on: !!(zoomDrawn & 4), off: isSound || !!missing, run: () => a?.fill() },
          { label: "Turn right 90°", key: vh("turn-right"), run: () => a?.turn(90) },
          { label: "Mirror left to right", run: () => a?.mirror() },
          { label: "Flip upside down", key: vh("flip"), run: () => a?.flipV() },
          { label: `Shape: ${aspectLabel(settings.aspect ?? null)} (click for the next: 16:9, 4:3, 21:9…)`, key: kh("aspect"), on: !!settings.aspect, off: !v || isSound, run: cycleAspect },
          { label: "Audio only: play a video as sound, hide the picture", key: kh("audio-only"), on: prefs.audioOnly, hide: isPicture, off: !v || fileSound, run: toggleAudioOnly },
          { label: `Visualizer for sound: ${VIZ_NAMES[prefs.visualizer]} (click for the next)`, key: kh("visualizer"), on: prefs.visualizer !== "off", hide: isPicture, off: !v || !isSound, run: cycleViz },
          { label: "Reset zoom, turn and colour", key: vh("reset"), run: () => a?.resetAll() },
          { label: "Clean view: bars float and hide when the mouse rests", key: kh("clean"), on: clean, run: () => setClean((c) => !c) },
          { label: "Hide everything: bars, pointer, panel, messages", key: kh("zen"), on: zen, run: toggleZen },
          { label: fullscreen ? "Leave full screen" : "Full screen", key: kh("fullscreen"), run: () => props.onFullscreen(!fullscreen) },
          { label: "Keep this window on top", key: kh("on-top"), on: onTop, run: () => void toggleOnTop() },
        ],
      },
      {
        title: "Bars and pointer (the bars float in full screen and clean view)",
        rows: [
          { label: "The bars float over the picture in a window too", on: prefs.floatBars, run: () => setPrefs({ floatBars: !prefs.floatBars }) },
          {
            label: `Hide the bars after ${prefs.barsDelay > 0 ? `${prefs.barsDelay} s` : "never (they stay)"} without a mouse move (click for the next)`,
            run: () => setPrefs({ barsDelay: BAR_DELAYS[(Math.max(0, BAR_DELAYS.indexOf(prefs.barsDelay)) + 1) % BAR_DELAYS.length] }),
          },
          { label: "Keep the bars while paused (off: a paused frame is clean too)", on: prefs.barsKeepPaused, run: () => setPrefs({ barsKeepPaused: !prefs.barsKeepPaused }) },
          { label: "Only the top and bottom edge bring the bars back (off: any mouse move)", on: prefs.barsEdgeOnly, run: () => setPrefs({ barsEdgeOnly: !prefs.barsEdgeOnly }) },
          { label: "Touching the top or bottom edge shows that bar", on: prefs.barsEdge, run: () => setPrefs({ barsEdge: !prefs.barsEdge }) },
          { label: "The pointer hides with the bars", on: prefs.hideCursor, run: () => setPrefs({ hideCursor: !prefs.hideCursor }) },
        ],
      },
      {
        title: "Cut, copy and share",
        rows: [
          { label: "Quick edit: cut, crop, turn, speed, save or overwrite", key: kh("quick-edit"), on: qe.on, off: !v, run: qe.toggleOn },
          { label: "The clip starts here (quick edit)", key: kh("in"), off: !v, run: qe.startHere },
          { label: "The clip ends here (quick edit)", key: kh("out"), off: !v, run: qe.endHere },
          { label: "Keep the whole clip (clear the cut)", key: kh("clear-cut"), off: cut.a === null && cut.b === null && editEmpty(qe.edit), run: () => (setCut({ a: null, b: null }), editEmpty(qe.edit) ? undefined : qe.clear()) },
          ...pickRows("open-editor", "add-to-edit", "pin", "trim", "open-default", "copy", "copy-discord", "save-as"),
          { label: "Save the clip without that part", off: !v || !hasCut, run: () => void removePart() },
          { label: "Copy this frame as a picture", key: kh("copy-frame"), off: isSound, run: () => void copyFrame() },
          { label: "Save this frame as PNG", off: isSound, run: () => void saveFrame() },
          { label: isPicture ? "Mark up: arrows, text, blur, crop…" : "Mark up this frame: arrows, text, blur…", key: kh("markup"), off: isSound, run: () => void annotateFrame() },
        ],
      },
      {
        title: "This file",
        rows: [
          ...pickRows("star", "tag", "untag", "rename", "show-folder", "copy-path", "delete"),
          // Shift+Delete is its own row here (this menu has no Shift click): same verb, its permanent form.
          ...pickRows("delete", true).map((r) => ({ ...r, key: kh("delete-permanent") })),
        ],
      },
    ];
  };
  // The clip's verbs come from the one registry (lib/clipActions.ts); this window only says how it does each.
  const sharedOps = sharedHandlers({ say: (tone, title, body) => props.onToast(tone, title, body), changed: props.onChanged });
  const clipSubject = (shift = false): Subject => ({
    ...subjectOf([path], { library: () => !!meta, starred: !!meta?.favorite, native: lastshot.isTauri(), shift, busy: { ...(range() ? {} : { trim: `Set in (${kh("in")}) and out (${kh("out")}) first` }), ...(coverOf(path) === undefined ? { "clear-cover": "No cover set: the card shows its automatic frame" } : {}) } }),
    part: hasCut,
  });
  /** What a playlist row can do besides the list verbs (the row menu): star, share, rename, open in a tab, delete. Each acts on that row's own file. */
  const rowOps = (p: string): ClipHandlers => ({
    star: sharedOps.star,
    // The same verbs and commands Files uses (sharedHandlers / fs.properties), each on this row's own file.
    copy: sharedOps.copy,
    "open-default": sharedOps["open-default"],
    "open-with": sharedOps["open-with"],
    "open-editor": () => props.onEditor([p], "open"),
    "add-to-edit": () => props.onEditor([p], "add"),
    properties: () => void files.properties(p).catch((e) => props.onToast("err", "Could not show Properties", errText(e))),
    "copy-discord": (s) => shareVerbHandlers((x) => clipByPath.get(x))["copy-discord"]?.(s),
    "open-new-tab": () => void openInTab(p, "background", baseName(p)),
    rename: () =>
      void askText({ title: "Rename", ok: "Rename", value: baseName(p), stem: true }).then(async (name) => {
        const clean = name?.trim();
        if (!clean || clean === baseName(p)) return;
        try {
          follow(p, await lastshot.renameLibraryItem(p, clean));
          props.onChanged();
        } catch (e) {
          props.onToast("err", "Could not rename", errText(e));
        }
      }),
    delete: async () => {
      if (p === path) return void removeNow();
      try {
        const r = await recycleSafely([p]);
        if (r.kept.length) {
          if (r.report?.failed.length) {
            const d = describeRecycle(r);
            props.onToast(d.tone === "info" ? "warn" : d.tone, d.title, d.body);
          }
          return;
        }
        props.onToast(r.deleted.length ? "warn" : "ok", r.deleted.length ? "Deleted permanently" : "Moved to the Recycle Bin", baseName(p));
        forget(p);
        props.onChanged();
      } catch (e) {
        props.onToast("err", "Could not delete", errText(e));
      }
    },
  });
  const clipHandlers: ClipHandlers = {
    ...sharedOps,
    "open-editor": () => props.onEditor([path], "open"),
    "add-to-edit": () => props.onEditor([path], "add"),
    ...(props.onPopOut ? { pin: (s: Subject) => (s.kinds[0] === "picture" ? sharedOps.pin?.(s) : void props.onPopOut?.(clipOrFile())) } : {}),
    trim: () => void savePart(),
    copy: () => void copy(),
    "copy-discord": share,
    "export-parts": (s) => shareVerbHandlers((p) => (p === path && meta ? meta : undefined))["export-parts"]?.(s),
    "set-cover": () => void setCoverHere(true),
    "clear-cover": () => void setCoverHere(false),
    "make-vertical": () => void shareMenuOps().vertical?.(shareSettingsMb()),
    "make-gif": () => void shareMenuOps().gif?.(shareSettingsMb()),
    "copy-caption": () => void shareMenuOps().caption?.(shareSettingsMb()),
    // One clip is on show: the second comes from a file picker (the library's list is the other way in: select two, Compare).
    compare: () =>
      void (async () => {
        try {
          const { open } = await import("@tauri-apps/plugin-dialog");
          const f = await open({ multiple: false, title: "Compare with…", filters: [{ name: "Videos", extensions: ["mp4", "m4v", "mkv", "mov", "webm"] }] });
          if (typeof f === "string") openCompare({ a: path, b: f, fpsA: meta?.fps, fpsB: props.clips.find((c) => c.path === f)?.fps });
        } catch (e) {
          props.onToast("err", "Could not open the picker", errText(e));
        }
      })(),
    star: () => meta && void props.onToggleFavorite(meta),
    rename: () => setRenaming(title),
    "show-folder": () => props.onReveal(path),
    delete: (_s, ev) => void remove(!!ev?.shiftKey),
  };
  /** Registry verbs as rows of the big menu (it has no per-row Shift: Delete permanently is its own row). */
  const pickRows = (...args: (ClipActionId | boolean)[]): MenuRowC[] => {
    const shift = args[args.length - 1] === true;
    const ids = args.filter((x): x is ClipActionId => typeof x === "string");
    return ids.flatMap((id) => {
      const r = clipRow(id, "viewer", clipSubject(shift), clipHandlers);
      return r ? [{ label: r.label, key: r.key, off: r.off, danger: r.danger, run: () => r.run({ shiftKey: shift }) }] : [];
    });
  };
  const toggleShuffleSay = () => {
    q.toggleShuffle();
    say(q.shuffle ? "Shuffle off" : "Shuffle on");
  };

  const moreItems = (playerTop: PopMenuItem[] = []): PopMenuItem[] => [
    // The clip's own verbs: the one registry (lib/clipActions.ts), the same words, keys, order and side panels as Files, Home and the hub.
    ...(buildClipMenuTree("viewer", clipSubject(), clipHandlers) as PopMenuItem[]),
    "-",
    ...(isSound
      ? []
      : [
          {
            label: "This frame",
            sub: [
              { label: "Copy this frame as a picture", key: kh("copy-frame"), run: () => void copyFrame() },
              { label: "Pin this frame to screen", title: "On top of other apps", run: () => void pinFrame() },
              { label: "Save this frame as PNG", run: () => void saveFrame() },
              { label: isPicture ? "Mark up: arrows, text, blur, crop…" : "Mark up this frame…", key: kh("markup"), run: () => void annotateFrame() },
            ],
          } as PopMenuItem,
        ]),
    {
      label: "Player",
      sub: [
        ...playerTop,
        ...(props.onNewWindow ? [{ label: "Move to a window of its own", run: props.onNewWindow } as PopMenuItem] : []),
        { label: "Keep this window on top", check: onTop, key: kh("on-top"), run: () => void toggleOnTop() },
        ...(isPicture ? [] : [{ label: "Keep playing when I leave this tab", check: prefs.leaveTab === "play", run: () => setPrefs({ leaveTab: prefs.leaveTab === "play" ? "pause" : "play" }) } as PopMenuItem, "-" as PopMenuItem]),
        ...((isPicture ? [] : (["ask", "always", "never"] as ResumeMode[])).map((m) => ({
          label: m === "ask" ? "Resume where I left off: ask me" : m === "always" ? "Resume where I left off: always" : "Resume where I left off: never",
          check: resume.mode === m,
          run: () => {
            resume.setMode(m);
            say(m === "never" ? "Files start from the beginning" : m === "always" ? `Files over ${RESUME_MIN_DURATION} s resume at once` : `Files over ${RESUME_MIN_DURATION} s offer to resume`);
          },
        })) as PopMenuItem[]),
      ],
    },
  ];

  /** Right-click on the picture: playback and view first, then everything the "…" menu has. */
  const picItems = (): PopMenuItem[] => {
    const a = api.current;
    const hidden = zen || (floating && !barsShown && !topShown);
    return [
      // The way back to the controls is always near the top: with everything hidden this is the one item that matters.
      ...(isVideo ? [{ label: playing ? "Pause" : "Play", key: "Space", run: toggle } as PopMenuItem] : []),
      ...(isSound ? [{ label: `Visualizer: ${VIZ_NAMES[prefs.visualizer]} (next)`, run: cycleViz } as PopMenuItem] : []),
      // Hidden: the way back is first. Shown: hiding them is in the Player panel.
      ...(hidden ? [{ label: "Show the controls", key: kh("zen"), run: () => (setZen(false), poke("both")) } as PopMenuItem] : []),
      { label: fullscreen ? "Leave full screen" : "Full screen", key: kh("fullscreen"), run: () => props.onFullscreen(!fullscreen) } as PopMenuItem,
      {
        label: isSound ? "Playlist" : "View and playlist",
        sub: [
          ...(isSound
            ? []
            : ([
                { label: "Fit the whole picture", check: !!(zoomDrawn & 1), off: !!missing, run: () => a?.fit() },
                { label: "100 %", check: !!(zoomDrawn & 2), off: !!missing, run: () => a?.zoom100() },
                { label: "Fill the view", check: !!(zoomDrawn & 4), off: !!missing, run: () => a?.fill() },
                { label: "Turn right 90°", run: () => a?.turn(90) },
                { label: "Mirror left to right", run: () => a?.mirror() },
                { label: toolsShown ? "Hide the view tools" : "Show the view tools", key: kh("tools"), run: toggleTools },
                "-",
              ] as PopMenuItem[])),
          { label: "Previous in the list", key: kh("prev"), run: () => void walk(-1), off: props.clips.length < 2 },
          { label: "Next in the list", key: kh("next"), run: () => void walk(1), off: props.clips.length < 2 },
        ],
      } as PopMenuItem,
      "-",
      ...moreItems(hidden ? [] : [{ label: "Hide the controls", key: kh("zen"), run: toggleZen } as PopMenuItem, "-"]),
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
      onPointerMove={() => poke()}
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
          {(missing
            ? // T46: a file that never loaded has no picture facts: its own size when the folder knows it, and the plain words.
              [(() => {
                const f = folderSeen.current?.facts.get(keyOf(path));
                return f?.size ? formatBytes(f.size) : null;
              })(), missing.kind === "missing" ? "not there" : GONE_KINDS.has(missing.kind) ? "its drive or share is not reachable" : isPicture ? "could not read the picture" : "could not be played"]
            : isPicture && picture
            ? // A picture has no clip facts: its own size and the file's, as Photos shows them.
              [`${picture.naturalWidth}×${picture.naturalHeight}`, (() => {
                const f = folderSeen.current?.facts.get(keyOf(path));
                return f?.size ? formatBytes(f.size) : null;
              })()]
            : [meta?.width && meta?.height ? `${meta.width}×${meta.height}` : null, meta?.fps || infoFps ? fpsLabel(infoFps || meta?.fps || 0) : null, meta?.size_bytes ? formatBytes(meta.size_bytes) : null]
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
          title={tip(clipLabel("star", "viewer", { starred: meta.favorite }), "star")}
          aria-label={clipLabel("star", "viewer", { starred: meta.favorite })}
          aria-pressed={meta.favorite}
        >
          <svg viewBox="0 0 16 16" className={cn("h-4 w-4", meta.favorite ? "fill-current" : "fill-none stroke-current")} strokeWidth="1.3">
            <path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" />
          </svg>
        </button>
      )}
      {!isSound && (
        <button type="button" className={cn(textBtn, "@max-[620px]:hidden")} onClick={() => openMarkup()} title={tip(isPicture ? "Mark up: arrows, text, blur, steps, crop (saves a copy)" : "Mark up this frame: arrows, text, blur (saves a picture next to the clip)", "markup")} data-testid="viewer-markup">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 13.5l7.5-7.5M10 6V2.5M10 6h3.5M2.5 13.5h4M2.5 13.5v-4" /></svg>
          <span className="@max-[1000px]:hidden">Mark up</span>
        </button>
      )}
      <button type="button" className={cn(textBtn, "@max-[520px]:hidden")} onClick={() => props.onEditor([path], "add")} title={tip("Add to the edit: it waits in the editor's media bin (drag it onto the timeline from there)", "to-editor")} data-testid="viewer-to-editor">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.4"><path d="M2.5 4h11M2.5 8h6M2.5 12h8M12 9.5v5M9.5 12h5" /></svg>
        <span className="@max-[900px]:hidden">{clipLabel("add-to-edit", "viewer")}</span>
      </button>
      {isVideo && (
        <button type="button" className={cn(textBtn, qe.on && LIT)} onClick={qe.toggleOn} aria-pressed={qe.on} title={tip(qe.on ? "Leave quick edit (the cut stays until you clear it)" : "Quick edit: cut parts out, crop, turn, speed, then save, overwrite or copy for Discord, right here", "quick-edit")} data-testid="viewer-quick-edit">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.4" strokeLinecap="round"><circle cx="4" cy="4.5" r="2" /><circle cx="4" cy="11.5" r="2" /><path d="M5.6 5.6L14 12.5M5.6 10.4L14 3.5" /></svg>
          <span className="@max-[700px]:hidden">Quick edit</span>
        </button>
      )}
      {isVideo && !fileSound && (
        <button type="button" className={cn(textBtn, "@max-[560px]:hidden")} onClick={() => props.onEditor([path], "open", { range: range() })} title={tip("Editor: open it in the full editor for text, music, effects and many clips (the in–out part when set)", "open-editor")} data-testid="viewer-edit">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round"><path d="M2 14l2.5-.5 8-8-2-2-8 8zM9.5 4.5l2 2" /></svg>
          <span className="@max-[900px]:hidden">Editor</span>
        </button>
      )}
      {isVideo && !isSound && (
        <button type="button" className={cn(textBtn, "@max-[1100px]:hidden")} onClick={() => props.onEditor([path], "open", { intent: "vertical", range: range() })} title="Make vertical short: a 9:16 window you drag over the picture, then one export for Shorts, TikTok and Reels" data-testid="viewer-vertical">
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinejoin="round"><rect x="4.5" y="1.5" width="7" height="13" rx="1.2" /></svg>
          Vertical
        </button>
      )}
      {isVideo && !fileSound && (
        <ShareButton
          input={shareMenuInput}
          ops={shareMenuOps()}
          settingsMb={shareSettingsMb()}
          testid="viewer-share"
          title={tip("Share: copy, shrink for Discord (it shows the size first), export, make a vertical short, GIF (the in–out part when set)", "share")}
          className={textBtn}
        >
          <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.4"><path d="M8 2v8M4.5 5.5L8 2l3.5 3.5M3 10v3h10v-3" /></svg>
          <span className="@max-[800px]:hidden">Share</span>
        </ShareButton>
      )}
      <button
        type="button"
        className="flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 text-[12px] font-semibold text-white transition-colors hover:bg-accent-hover"
        onClick={() => void copy()}
        title={tip(hasCut ? "Copy the in–out part (lossless), ready to paste" : "Copy the clip, ready to paste", "copy")}
        data-testid="viewer-copy"
      >
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5"><rect x="5" y="5" width="8.5" height="8.5" rx="1.2" /><path d="M3 10.5V3.8C3 3.3 3.3 3 3.8 3h6.7" /></svg>
        {clipLabel("copy", "viewer", { part: hasCut })}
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
      className={cn("@container relative shrink-0 px-3 pb-2 pt-1.5", floating ? "bg-gradient-to-t from-black/80 to-transparent text-white" : "border-t border-line bg-surface")}
      data-viewer-bar=""
      onPointerMove={() => poke()}
      onFocus={() => poke()}
      // A press, the wheel or a key on the bar counts as using it: it stays (the wheel and keys never move the pointer).
      onPointerDownCapture={() => ((barDown.current = true), useBar())}
      onWheelCapture={() => (useBar(), poke())}
      onKeyDownCapture={() => (useBar(), poke())}
      // A pointer resting on the bar keeps it (else it fades under the pointer and the next click hits the picture).
      onPointerEnter={() => (holdBars.current = true)}
      onPointerLeave={() => {
        holdBars.current = false;
        // The chevron just hid the bars from under the pointer: that is a leave, not the pointer using the bars.
        if (Date.now() >= quietUntil.current) poke();
      }}
      // The wheel anywhere on the bars seeks like it does on the seek bar (the bar and the volume slider have their own).
      onWheel={(e) => {
        if ((e.target as HTMLElement).closest('[data-testid="viewer-scrub"], [data-testid="viewer-anim-seek"], input, [role="slider"], select')) return;
        if (isVideo) barWheel(e);
        else if (anim) anim.step((e.deltaY > 0 ? 1 : -1) * (prefs.wheelUpForward ? -1 : 1));
      }}
      data-testid="viewer-transport"
    >
      {/* The chevron: hides the bars now (they come back on a mouse move); in a plain window it starts the clean view. */}
      <button
        type="button"
        className={cn("absolute -top-3.5 left-1/2 z-10 grid h-3.5 w-10 -translate-x-1/2 place-items-center rounded-t-md border border-b-0", floating ? "border-white/15 bg-black/50 text-white/70 hover:text-white" : "border-line bg-surface text-ink-4 hover:text-ink")}
        onClick={() => {
          quietUntil.current = Date.now() + 1500;
          holdBars.current = false;
          window.clearTimeout(idleTimer.current);
          setBarsShown(false);
          setTopShown(false);
          setIdle(true);
          if (!floating) setClean(true);
        }}
        title={floating ? "Hide the bars (a mouse move brings them back)" : tip("Clean view: the bars float over the picture and hide when the mouse rests", "clean")}
        aria-label="Hide the bars"
        data-testid="viewer-bars-chevron"
        style={chevX !== null && !floating ? { left: chevX } : undefined}
      >
        <svg viewBox="0 0 12 6" className="h-1.5 w-3 fill-none stroke-current" strokeWidth="1.5"><path d="M1 1l5 4 5-4" /></svg>
      </button>
      {isPicture && anim && (
        <AnimBar
          anim={anim}
          wheelSign={prefs.wheelUpForward ? -1 : 1}
          floating={floating}
          speed={settings.speed}
          keyTip={withKeys}
          onSpeed={setSpeed}
          onSpeedReset={() => (setMenu(null), setSpeed(1))}
          speedTyping={speedTyping}
          onSpeedTyping={setSpeedTyping}
          onSpeedMenu={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const h = (SPEEDS.length + 2) * 28 + 9 + 12;
            setMenu({ x: r.left - 40, y: Math.max(8, r.top - 4 - h), kind: "speed" });
          }}
        />
      )}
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
          {fr.done > 0 &&
            dur > 0 &&
            // What is pre-rendered (strips under the bar, with or without the wave): frames step and scrub at once there.
            // Drawn from the frames really held, so it grows outward from the playhead and moves with it.
            frames.cache.spans().map((sp, i) => (
              <div
                key={i}
                className={cn("pointer-events-none absolute bottom-0 h-1 rounded-full", fr.explicit ? "bg-emerald-400/80" : "bg-emerald-400/40")}
                style={{ left: pct(sp.from), width: `max(2px, ${pct(Math.max(0, Math.min(dur, sp.to) - sp.from))})` }}
                data-testid="viewer-prepared-band"
                title={`Pre-rendered ${frRange} (${fmtMB(fr.bytes)})`}
              />
            ))}
          {hasCut && !qe.on && (
            <div className="absolute top-1/2 h-2.5 -translate-y-1/2 rounded-sm bg-accent/45 ring-1 ring-accent" style={{ left: pct(Math.min(cutA!, cutB!)), width: `calc(${pct(Math.abs(cutB! - cutA!))})` }} title="The kept part (E: quick edit)" />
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
          {dur > 0 && chapters.slice(1).map((c, i) => (
            <div key={`ch${i}`} className="pointer-events-none absolute top-0.5 h-7 w-0.5 -translate-x-1/2 bg-white/55" style={{ left: pct(c.start) }} title={c.title} data-testid="viewer-chapter-tick" />
          ))}
          {prefs.barMarkers && markers.map((m, i) => (
            <div key={i} className="pointer-events-none absolute top-1 h-2 w-2 -translate-x-1/2 rotate-45 bg-emerald-400" style={{ left: pct(m) }} title={`Marker ${clock(m)}`} data-testid="viewer-marker" />
          ))}
          {hover && dur > 0 && barW > 0 && Math.abs(hover.x - (time / dur) * barW) > 2 && (() => {
            // YouTube-style: the stretch between the playhead and the pointer is filled fainter (forward, in the colour; back, the played part darkens).
            const px = (time / dur) * barW;
            const fwd = hover.x > px;
            const x0 = Math.min(px, hover.x);
            const w = Math.abs(hover.x - px);
            return showWave ? (
              <div className="pointer-events-none absolute top-1 h-6 overflow-hidden" style={{ left: x0, width: w }} data-testid="viewer-hover-fill">
                <div style={{ marginLeft: -x0, opacity: fwd ? 0.45 : 1 }}>
                  <WaveCanvas wave={wave!} dur={dur} color={fwd ? "--color-accent" : "rgba(0,0,0,0.45)"} width={barW} className="block h-6 max-w-none" />
                </div>
              </div>
            ) : (
              <div className={cn("pointer-events-none absolute top-1/2 h-1.5 -translate-y-1/2 group-hover:h-2", fwd ? "bg-white/35" : "bg-black/35")} style={{ left: x0, width: w }} data-testid="viewer-hover-fill" />
            );
          })()}
          <div ref={knobRef} className={cn("pointer-events-none absolute -translate-x-1/2 bg-white shadow", showWave ? "top-0.5 h-7 w-0.5 rounded-full" : "top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full")} style={{ left: pct(time) }} />
          {hover && showWave && wave?.have && wave.progress !== undefined && !wave.have[Math.floor(hover.t * wave.rate)] && (
            <div className="pointer-events-none absolute -top-5 z-20 -translate-x-1/2 whitespace-nowrap rounded bg-black/80 px-1.5 py-0.5 text-[10.5px] text-white/80" style={{ left: hover.x }} data-testid="viewer-wave-loading">
              Loading wave {Math.round(wave.progress * 100)}%
            </div>
          )}
          {hover && (
            // Where a click would land: a fainter line than the playhead's, so the two never get mixed up.
            <div
              className={cn("pointer-events-none absolute -translate-x-1/2 rounded-full bg-white/40", showWave ? "top-0.5 h-7 w-0.5" : "top-1/2 h-4 w-0.5 -translate-y-1/2")}
              style={{ left: hover.x }}
              data-testid="viewer-hover-line"
            />
          )}
          <div
            className={cn("pointer-events-none absolute bottom-9 z-20 -translate-x-1/2 overflow-hidden rounded-md border border-line-3 bg-black shadow-lg", !hover && "hidden")}
            style={{ left: Math.max(isSound ? 40 : 84, Math.min((scrubRef.current?.clientWidth ?? 0) - (isSound ? 40 : 84), hover?.x ?? 0)) }}
            data-testid="viewer-hover"
          >
            {!isSound && (
              <div className="relative">
                {/* The canvas stays mounted: the last picture shows at once; before the first one, it says it is loading (never a black tile). */}
                <canvas ref={thumbCanvas} width={160} height={90} className="block w-40" />
                {!thumbHas && <div className="absolute inset-0 grid place-items-center bg-black text-[10.5px] text-white/60" data-testid="viewer-hover-loading">Loading the picture…</div>}
              </div>
            )}
            <div className={cn("bg-black/80 px-1.5 py-0.5 text-center font-mono text-[10.5px] text-white", isSound && "min-w-16")}>
              {hover ? clockMs(snap(hover.t)) : ""}
              {hover && chapters.length > 0 && chapterAt(chapters, hover.t) >= 0 ? ` · ${chapters[chapterAt(chapters, hover.t)].title}` : ""}
              {hover && prefs.frameNo && !isSound ? ` · f ${Math.round(snap(hover.t) * fps)}` : ""}
              {hover && fr.range && fr.done > 0 && hover.t >= fr.range.from && hover.t <= fr.range.to ? " · frames ready" : ""}
            </div>
          </div>
          {qe.bar}
        </div>
      )}
      {qe.row}
      {/* Controls. Left: where you are and how you move. Right: what you can switch. The rest is in the menu at the far right. */}
      <div ref={setControlsRow} className="mt-1 flex items-center gap-0.5 [&>*]:shrink-0">
        <button data-prio="10" type="button" className={cn(iconBtn, noPrev && "opacity-40")} onClick={() => void walk(-1)} title={noPrev ? endTip(-1) : tip("Previous in the list", "prev")} aria-disabled={noPrev || undefined} aria-label="Previous in the list" data-testid="viewer-prev">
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
        <button data-prio="10" type="button" className={cn(iconBtn, noNext && "opacity-40")} onClick={() => void walk(1)} title={noNext ? endTip(1) : tip("Next in the list", "next")} aria-disabled={noNext || undefined} aria-label="Next in the list" data-testid="viewer-next">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M10.5 3H12v10h-1.5zM3 3v10l6.5-5z" /></svg>
        </button>
        {isVideo && !isSound && (
          <>
            <button data-prio="6" type="button" className={cn(iconBtn, "")} {...holdBack} title={withKeys("One frame back", "viewer", "frame-back")} aria-label="One frame back">
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><path d="M3 3h1.5v10H3zM13 3v10L6 8z" /></svg>
            </button>
            <button data-prio="6" type="button" className={cn(iconBtn, "")} {...holdOn} title={withKeys("One frame on", "viewer", "frame-on")} aria-label="One frame on">
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><path d="M11.5 3H13v10h-1.5zM3 3v10l7-5z" /></svg>
            </button>
            {!isSound && (
              <button data-prio="6"
                type="button"
                className={cn(textBtn, "relative h-7 gap-1 px-1.5 text-[11.5px]", fr.explicit && fr.state !== "idle" && "text-accent-fg", fr.explicit && fr.state === "ready" && "bg-accent/15")}
                onClick={() => prepareFrames()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openFramesMenu();
                }}
                title={tip(frTip + (fr.done > 0 ? ". The green line under the seek bar is what is pre-rendered: frame steps and scrubbing are instant there" : ""), "prepare-frames")}
                aria-label="Pre-render"
                aria-pressed={fr.explicit && fr.state === "ready"}
                data-testid="viewer-prepare-frames"
                data-state={fr.state}
              >
                {/* A film strip with a bolt: decoded ahead. */}
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.3">
                  <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
                  <path d="M4.5 2.5v11M11.5 2.5v11" />
                  <path d="M8.6 5 7 8.2h2L7.4 11" strokeLinejoin="round" />
                </svg>
                {/* A name and the state, readable at a glance (the user could not find an icon alone). */}
                <span data-prio="1" className="">Pre-render</span>
                {fr.explicit && fr.state === "preparing" ? (
                  <span className="rounded bg-accent px-1 font-mono text-[10px] leading-[14px] text-white" data-testid="viewer-prepare-progress">
                    {frPct}%
                  </span>
                ) : fr.explicit && fr.state === "paused" ? (
                  <span className="flex items-center gap-0.5 rounded bg-amber-500 px-1 font-mono text-[10px] leading-[14px] text-black" data-testid="viewer-prepare-paused">
                    <svg viewBox="0 0 16 16" className="h-2.5 w-2.5 fill-current"><path d="M4 3h3v10H4zM9 3h3v10H9z" /></svg>
                    {frPct}%
                  </span>
                ) : fr.explicit && fr.state === "ready" && fr.range ? (
                  <span data-prio="1" className="font-mono text-[10px] text-emerald-400" data-testid="viewer-prepare-range">
                    {clock(fr.range.from)}–{clock(fr.range.to)}
                  </span>
                ) : null}
              </button>
            )}
            {!isSound && fr.explicit && (fr.state === "preparing" || fr.state === "paused") && (
              <button data-prio="6"
                type="button"
                className={cn(iconBtn, "h-7 w-5")}
                onClick={freeFrames}
                title="Stop and free the pre-render"
                aria-label="Free the pre-render"
                data-testid="viewer-prepare-free"
              >
                <svg viewBox="0 0 16 16" className="h-3 w-3 fill-none stroke-current" strokeWidth="1.6"><path d="M4 4l8 8M12 4l-8 8" /></svg>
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
                {clock(time, true, fps)}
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
          <div data-prio={hasCut || !editEmpty(qe.edit) ? 9 : 4} className={cn("mr-1 flex items-center gap-0.5 rounded-lg px-0.5", floating ? "" : "bg-app/60")} role="group" aria-label="Cut">
            <button type="button" className={cn(textBtn, "h-7 px-2 font-mono")} onClick={qe.startHere} title={tip("The clip starts here (opens quick edit)", "in")} data-testid="viewer-in">
              [ I
            </button>
            <button type="button" className={cn(textBtn, "h-7 px-2 font-mono")} onClick={qe.endHere} title={tip("The clip ends here (opens quick edit)", "out")} data-testid="viewer-out">
              O ]
            </button>
            {!qe.on && !editEmpty(qe.edit) && (
              <>
                <button type="button" className={cn(textBtn, "h-7 px-1.5 font-mono text-[11px] text-accent-fg")} onClick={() => qe.setOn(true)} title={tip(`The cut on this clip: ${clock(qe.keptSecs)} kept${qe.parts > 1 ? ` in ${qe.parts} parts` : ""}. Click: quick edit`, "quick-edit")} data-testid="viewer-cut-chip">
                  {clock(qe.keptSecs)}
                  {qe.parts > 1 ? ` · ${qe.parts}` : ""}
                </button>
                <button type="button" className={cn(textBtn, "h-7")} onClick={() => void qe.save("clips")} title={tip("Save the cut as a new clip (lossless when it can be)", "save-part")} data-testid="viewer-save-part">
                  {clipLabel("trim", "viewer")}
                </button>
                <button type="button" className={cn(iconBtn, "h-7 w-7")} onClick={() => (setCut({ a: null, b: null }), qe.clear())} title={tip("Keep the whole clip (clear the cut; Ctrl+Z in quick edit brings it back)", "clear-cut")} aria-label="Clear the cut" data-testid="viewer-cut-clear">
                  <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 stroke-current" strokeWidth="1.4"><path d="M2 2l6 6M8 2l-6 6" /></svg>
                </button>
              </>
            )}
          </div>
        )}
        {isPicture && q.items.some((x) => PICTURE.test(x)) && q.items.length > 1 && (
          <button type="button" className={cn(iconBtn, slideshow.on && LIT)} onClick={toggleSlideshow} title={tip(slideshow.on ? "Stop the slideshow" : `Slideshow: a picture every ${slideshow.interval} s`, "slideshow")} aria-label="Slideshow" aria-pressed={slideshow.on} data-testid="viewer-slideshow-top">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4.5 2.8v10.4L13 8z" /></svg>
          </button>
        )}
        {isVideo && (
          <button data-prio="2" type="button" className={cn(iconBtn, "h-7 w-7", scrubMode && "bg-accent/20 text-accent-fg")} onClick={() => setScrubMode((m) => !m)} title={tip("Scrub mode: drag on the picture to sweep through the clip (Shift+drag: frame by frame)", "scrub-mode")} aria-pressed={scrubMode} aria-label="Scrub mode" data-testid="viewer-scrub-mode">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M1.5 8h13M4 5.5L1.5 8 4 10.5M12 5.5L14.5 8 12 10.5" /></svg>
          </button>
        )}
        {isVideo && !fileSound && (
          <button data-prio="2" type="button" className={cn(iconBtn, "h-7 w-7", prefs.audioOnly && "bg-accent/20 text-accent-fg")} onClick={toggleAudioOnly} title={tip("Audio only: play the sound, hide the picture", "audio-only")} aria-pressed={prefs.audioOnly} aria-label="Audio only" data-testid="viewer-audio-only">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2.5 9.5V8a5.5 5.5 0 0111 0v1.5M2.5 9.5h2v4h-2zM11.5 9.5h2v4h-2z" /></svg>
          </button>
        )}
        {isSound && (
          <button data-prio="2" type="button" className={cn(iconBtn, "h-7 w-7", prefs.visualizer !== "off" && "bg-accent/20 text-accent-fg")} onClick={cycleViz} aria-pressed={prefs.visualizer !== "off"} title={tip(`Visualizer: ${VIZ_NAMES[prefs.visualizer]} (click for the next)`, "visualizer")} aria-label="Visualizer" data-testid="viewer-visualizer-btn">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M2 9h1.6v4H2zM5 5h1.6v8H5zM8 2.5h1.6V13H8zM11 6.5h1.6V13H11zM14 9h-.1v4H14z" /></svg>
          </button>
        )}
        {isVideo && (
          <button
            data-prio="9"
            type="button"
            className={cn(textBtn, "h-7 px-1.5 font-mono text-[11px]", sub.active && "text-accent-fg")}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: Math.max(8, r.left - 120), y: Math.max(8, r.top - 330), kind: "subs" });
            }}
            title={withKeys("Subtitles and audio tracks", CLIPVIEW_SCOPE, "subs")}
            aria-label="Subtitles"
            aria-pressed={!!sub.active}
            data-testid="viewer-subs"
          >
            CC{sub.active ? " ✓" : ""}
          </button>
        )}
        {isVideo && (
          <span data-prio="9" className="inline-flex">
            <SpeedButton
              speed={settings.speed}
              onSpeed={setSpeed}
              onReset={() => (setMenu(null), setSpeed(1))}
              typing={speedTyping}
              onTyping={setSpeedTyping}
              className={cn(textBtn, "h-7 w-12 justify-center font-mono", settings.speed !== 1 && "text-accent-fg")}
              onMenu={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                // The menu's real height (rows of 28, one divider, padding), so it sits right above the button at any window height; PopMenu scrolls it when the window is shorter.
                const h = (SPEEDS.length + 2) * 28 + 9 + 12;
                setMenu({ x: r.left - 40, y: Math.max(8, r.top - 4 - h), kind: "speed" });
              }}
              title={withKeys("Speed. Click: the list. Drag sideways to change it (Shift: fine). Double-click: normal. J slower, L faster, Backspace normal", "viewer", "faster")}
              testid="viewer-speed"
            />
          </span>
        )}
        {isVideo && (
          <button data-prio="5"
            type="button"
            className={cn(textBtn, "h-7 px-2 font-mono text-[11px]", (ab.a !== null || ab.b !== null) && "text-amber-400")}
            onClick={markLoop}
            title={withKeys("A–B loop: first click sets A, the second B, the third clears", "viewer", "loop-a")}
            data-testid="viewer-ab"
          >
            {ab.a === null ? "A–B" : ab.b === null ? "A–…" : "A–B ✓"}
          </button>
        )}
        <button data-prio="5"
          type="button"
          className={cn(iconBtn, "", toolsShown && LIT, isSound && "hidden")}
          onClick={toggleTools}
          title={tip("View tools: zoom, turn, mirror, grid, colour, crop, compare", "tools")}
          aria-label="View tools"
          aria-pressed={toolsShown}
          data-testid="viewer-tools-toggle"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7" /><circle cx="10.5" cy="4.5" r="1.5" /><circle cx="5.5" cy="11.5" r="1.5" /></svg>
        </button>
        {listActive && (
          <button data-prio="3" type="button" className={cn(iconBtn, "", q.shuffle && LIT)} onClick={toggleShuffleSay} title={tip(q.shuffle ? "Shuffle: on" : "Shuffle: off", "shuffle")} aria-pressed={q.shuffle} aria-label="Shuffle" data-testid="viewer-bar-shuffle">
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4.5h2.5c3 0 4 7 7 7H14M2 11.5h2.5c1 0 1.8-.8 2.5-2M9 6.5c.7-1.2 1.5-2 2.5-2H14M12.5 3l1.8 1.5-1.8 1.5M12.5 10l1.8 1.5-1.8 1.5" /></svg>
          </button>
        )}
        <button data-prio="3" type="button" className={cn(iconBtn, "relative", repeat !== "off" && LIT)} onClick={cycleRepeat} aria-pressed={repeat !== "off"} title={tip(repeat === "off" ? "Repeat: off" : repeat === "one" ? "Repeat: this one" : "Repeat: the whole list", "repeat")} aria-label={`Repeat ${repeat}`} data-testid="viewer-bar-repeat">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M3 7V6a2 2 0 012-2h8M11 1.5L13.2 4 11 6.5M13 9v1a2 2 0 01-2 2H3M5 9.5L2.8 12 5 14.5" /></svg>
          {repeat === "one" && <span className="pointer-events-none absolute bottom-0.5 right-0.5 text-[9px] font-bold leading-none">1</span>}
        </button>
        {isVideo && (
          <div className="group/vol flex items-center">
            <button type="button" className={iconBtn} onClick={toggleMute} onDoubleClick={() => setLevel(100)} title={tip(silent ? "Unmute (double-click: volume 100%)" : "Mute (double-click: volume 100%)", "mute")} aria-label="Mute" aria-pressed={silent} data-testid="viewer-mute">
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4">
                <path d="M2.5 6h2.5L8.5 3v10L5 10H2.5z" className="fill-current" />
                {silent ? <path d="M11 6l3.5 4M14.5 6L11 10" /> : <path d="M11 5.5c1 1.4 1 3.6 0 5M12.8 4c1.8 2.3 1.8 5.7 0 8" />}
              </svg>
            </button>
            {volStyle === "slider" && (
            <span data-prio="8" className="contents">
              <Slider
                min={0}
                max={volMax}
                curve={volCurve}
                unit="%"
                id="viewer-volume"
                value={volLevel}
                defaultValue={100}
                hotAbove={100}
                onChange={setLevel}
                className="w-48"
                wheelOver
                wheelStep={5}
                aria-label="Volume"
                loudness="percent"
                title={`Volume ${volLevel}% of up to ${volMax}%${volLevel > 100 ? " (boost: peaks held under -1 dBFS)" : ""}. ${withKeys("Volume", CLIPVIEW_SCOPE, "vol-up")}. Drag, Shift fine, Ctrl coarse, wheel. It stops at 100%: push on to go louder. Double-click 100%, click the number or right-click to type`}
              />
            </span>
            )}
            {/* The knob is the default at every width; the slider is a setting, and a narrow bar falls back to the knob. */}
            <span className={volStyle === "slider" ? "hidden [[data-shed]+&]:inline-flex" : "inline-flex"} data-testid="viewer-volume-knob">
              <Knob size={28} hotAbove={100} id="viewer-volume" min={0} max={volMax} curve={volCurve} unit="%" value={volLevel} defaultValue={100} onChange={setLevel} readout="side" wheelOver wheelStep={5} loudness="percent" aria-label="Volume" title={`Volume ${volLevel}% of up to ${volMax}%${volLevel > 100 ? " (boost: peaks held under -1 dBFS)" : ""}. Drag up or down, Shift fine, Ctrl coarse, wheel. It stops at 100%: push on to go louder. Double-click 100%, click the number or right-click to type`} />
            </span>
          </div>
        )}
        {isVideo && (
          <button data-prio="6" type="button" className={cn(textBtn, "h-7 px-2", (fxs.active || (mediaOn && panelTab === "sound")) && LIT)} onClick={toggleSoundPanel} aria-pressed={mediaOn && panelTab === "sound"} title={tip(`Sound: equalizer with Footsteps and your own presets, boost up to ${prefs.volMax} %, Tame boom (badly mixed bass), balance, night mode${fxs.fx.eqOn ? " (the equalizer is on)" : ""}. The Picture tab beside it: brightness, contrast, colour`, "media-panel")} data-testid="viewer-eq-btn">
            EQ
          </button>
        )}
        {isVideo && <SoundTracksButton t={tracks} open={mediaOn && panelTab === "tracks"} onClick={toggleTracksPanel} className={textBtn} lit={LIT} tip={(s) => tip(s, "audio-track")} />}
        {/* The playlist: always here, with where you are in it. */}
        <button
          type="button"
          className={cn(textBtn, "h-8 gap-1.5 px-2", listLit ? LIT : panel && "ring-1 ring-inset ring-accent/50")}
          onClick={() => togglePanel()}
          title={tip(listLit ? "Close the playlist" : `Playlist: ${q.items.length} ${q.items.length === 1 ? "item" : "items"}. Reorder, add, shuffle, repeat`, "playlist")}
          aria-label="Playlist"
          aria-pressed={listLit}
          data-testid="viewer-playlist-toggle"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 4h9M2 8h9M2 12h5M12.5 9.5v4M10.5 11.5h4" /></svg>
          <span className="relative inline-block w-[5.5ch] text-center font-mono text-[11.5px] tabular-nums" data-testid="viewer-playlist-count" title={sideFilter && playlistOn && q.folderMode ? "The search narrows the list: the count is of what is shown" : undefined}>{pos && q.items.length > 0 ? `${pos.i}/${pos.n}` : q.items.length || ""}{sideFilter && playlistOn && q.folderMode ? <span className="absolute -right-0.5 top-0 h-1.5 w-1.5 rounded-full bg-accent"><span className="sr-only"> · filter on</span></span> : null}</span>
          <span className="inline-block h-1.5 w-1.5 shrink-0" data-testid="viewer-stop-slot">{q.stopAfter && <span data-testid="viewer-stop-dot" role="img" aria-label="Stops after the one playing" title="Stops after the one playing" className="block h-1.5 w-1.5 rounded-full bg-danger" />}</span>
        </button>
        {isVideo && !isSound && (
          <>
            <button data-prio="2" type="button" className={cn(iconBtn, "")} onClick={() => void copyFrame()} title={tip("Copy this frame as a picture", "copy-frame")} aria-label="Copy frame" data-testid="viewer-copy-frame">
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><rect x="2" y="4" width="9" height="9" rx="1.2" /><path d="M5 4V2.8c0-.5.4-.8.8-.8h7.4c.5 0 .8.4.8.8v7.4c0 .5-.4.8-.8.8H11M3.5 11.5l2.5-3 2 2 1-1 1.5 2" /></svg>
            </button>
            <button data-prio="2" type="button" className={cn(iconBtn, "")} onClick={() => void pinFrame()} title="Pin this frame to screen: stays on top of other apps" aria-label="Pin frame" data-testid="viewer-pin-frame">
              <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M9.5 2.5l4 4-2 .8-2.3 2.3.3 2.9-1 1-2.4-2.4L3 14.2M6.1 10.1L3.7 7.7l1-1 2.9.3 2.3-2.3z" /></svg>
            </button>
          </>
        )}
        <button type="button" className={cn(iconBtn, zen && "text-accent-fg")} aria-pressed={zen} onClick={toggleZen} title={tip("Hide everything: bars, pointer and panel (the keys keep working; Esc brings them back)", "zen")} aria-label="Hide everything" data-testid="viewer-zen">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4zM3 13L13 3" strokeLinecap="round" /></svg>
        </button>
        <button data-prio="7" type="button" className={cn(iconBtn, clean && "text-accent-fg", "")} aria-pressed={clean} onClick={() => setClean((c) => !c)} title={tip("Clean view: hide the bars", "clean")} aria-label="Clean view" data-testid="viewer-clean">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><rect x="2" y="3" width="12" height="10" rx="1.2" /><path d="M2 5.5h12M2 10.5h12" strokeDasharray="1.5 1.5" /></svg>
        </button>
        <button type="button" className={cn(iconBtn, fullscreen && "text-accent-fg")} aria-pressed={fullscreen} onClick={() => props.onFullscreen(!fullscreen)} title={tip(fullscreen ? "Leave full screen" : "Full screen", "fullscreen")} aria-label="Full screen" data-testid="viewer-fullscreen">
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5">
            {fullscreen ? <path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" /> : <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" />}
          </svg>
        </button>
        <button type="button" onClick={openBigMenu} title={(shedRows ? `${shedRows} controls did not fit the bar: they are all in this menu, with their keys` : "Every control and its key: open, playback, speed, playlist, subtitles, view, cut, share") + (shedOn ? `\nOn, not on the bar: ${shedOn}` : "")} aria-label="All controls" aria-haspopup="menu" data-testid="viewer-controls" className={cn(iconBtn, "relative", bigMenu && "bg-surface-2 text-ink")}>
          {shedRows > 0 && <span className="absolute right-0 top-0 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-accent px-0.5 text-[9px] font-bold leading-none text-white" data-testid="viewer-controls-more">{shedRows}</span>}
          {shedOn && <span className="absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full bg-accent ring-2 ring-black/60" data-testid="viewer-controls-on" role="img" aria-label={`On, not on the bar: ${shedOn}`} title={`On, not on the bar: ${shedOn}`} />}
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5"><path d="M2.5 4h11M2.5 8h11M2.5 12h11" /></svg>
        </button>
      </div>
    </div>
  );

  const source = isPicture ? (anim ? anim.canvas : picture) : video;
  /**
   * Opening things (a drop, a paste): plain = play them (several become the list), Shift = add to the end,
   * Ctrl or Alt = play next. Dropped on the playlist they are added after the row under the pointer (Shift: at the end, Ctrl or Alt: play next). Subtitle files load for this file.
   */
  const openThings = async (things: { path: string; dir?: boolean }[], mods: { shift: boolean; alt: boolean; onList: boolean; after?: number }) => {
    const { media, subs, skipped } = await q.expand(things);
    if (subs.length) await sub.loadMany(subs);
    if (!media.length) {
      if (!subs.length) props.onToast("warn", "Nothing Lastshot can play there", "It plays video, audio and pictures, and opens folders and M3U playlists.");
      return;
    }
    // Adding what is already in the list: it is not added twice, the list says so and the first one is shown.
    if ((mods.alt || mods.shift || mods.onList) && q.items.length > 0) {
      const have = new Set(q.items);
      const dup = media.filter((m) => have.has(m));
      if (dup.length === media.length) {
        // Nothing new: the row is shown and flashes, the clip on show plays on, and the toast offers "Add it again".
        q.addMedia(media, false);
        return;
      }
    }
    if (mods.alt) q.playNextMany(media);
    else if (mods.onList && !mods.shift && mods.after !== undefined) q.addMedia(media, false, mods.after);
    else if (mods.shift || mods.onList) q.addMedia(media, false);
    else {
      q.replaceWith(media);
      if (media.length > 1) {
        showPanel();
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
    const onRow = (e.target as HTMLElement).closest?.("[data-testid=viewer-playlist-row]");
    const rows = onRow ? Array.from(onRow.parentElement?.querySelectorAll(":scope > [data-testid=viewer-playlist-row]") ?? []) : [];
    const mods = { shift: e.shiftKey, alt: e.altKey || e.ctrlKey, onList: !!(e.target as HTMLElement).closest?.("[data-playlist]"), after: onRow && rows.indexOf(onRow) >= 0 ? rows.indexOf(onRow) + 1 : undefined };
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
      if (isTextField(t)) return;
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
      "-",
      { label: "Subtitle style…  (font, colour, edge, background, place)", key: kh("sub-style"), run: () => setSubPanel(true), off: !sub.active },
      { label: `Use my style instead of the file's${subStyle.override ? "  ✓" : ""}`, run: () => setSubStyle({ override: !subStyle.override }), off: !sub.active?.header },
      { label: "Move and resize the subtitles on the picture (Alt+drag moves them any time)", run: () => { setSubPanel(true); setSubEdit(true); }, off: !sub.active || (!!sub.active.header && !subStyle.override) },
      { label: "Put the subtitles back in their usual place", run: () => setSubStyle({ box: null }), off: !subStyle.box },
      ...audio,
    ];
  };
  const picRect = pictureRect(paneW, paneH, video?.videoWidth || 0, video?.videoHeight || 0);
  return (
    <div
      ref={rootRef}
      className={cn("relative flex h-full w-full flex-col overflow-hidden", fullscreen ? "bg-black" : "bg-app")}
      onPointerMove={floating ? rootMove : undefined}
      style={cursorGone ? { cursor: "none" } : undefined}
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
        {slowSeek && (
          <div className="pointer-events-none absolute left-1/2 top-1/2 z-20 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black/60 p-2.5" role="status" aria-label="Loading this frame" title="Loading this frame" data-testid="viewer-seeking">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
          </div>
        )}
        {scrubHud && (
          <div className="pointer-events-none absolute left-1/2 top-14 z-20 -translate-x-1/2 rounded-md bg-black/75 px-3 py-1 font-mono text-[12px] text-white" role="status" data-testid="viewer-scrub-hud">
            {scrubHud}
          </div>
        )}
        {isVideo && ready && (
          <video
            key={`${srcPath}#${retry}#${reloadN}`}
            ref={videoRef}
            src={assetUrl(srcPath)}
            crossOrigin="anonymous"
            data-testid="viewer-video"
            data-active={active ? "1" : "0"}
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
              keepGoing.current = !active;
              walk(1, true);
            }}
            onError={(e) => {
              // The disk already said the file is gone (or its drive or share): that card stays, no retries, no "trying again".
              if (missingNow.current && GONE_KINDS.has(missingNow.current.kind)) return;
              // A format WebView2 mostly cannot decode (avi, wmv...) fails at once; the retries are for files still being written.
              if (retry < 3 && DECODABLE.test(path)) {
                if (retry === 0) say(`Could not open ${baseName(path)} yet: trying again`);
                window.setTimeout(() => setRetry((r) => (r === retry ? r + 1 : r)), 600 * (retry + 1));
                return;
              }
              const code = e.currentTarget.error?.code;
              const said = { text: playError(code, path, meta?.size_bytes, fileSound), kind: (code === 2 ? "drive-gone" : "other") as ErrKind };
              // A file that went away fails like an unsupported format (the media server answers 404): ask the disk
              // before blaming the format, so a deleted or moved file never reads "cannot decode this MP4".
              const asked = path;
              void lastshot
                .openVideoFile(path)
                .then(() => pathNow.current === asked && setMissing(said))
                .catch((err) => {
                  if (pathNow.current !== asked) return;
                  const ex = explainError(err, { path });
                  setMissing(GONE_KINDS.has(ex.kind) ? { text: ex.text, kind: ex.kind } : said);
                });
            }}
            className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
          />
        )}
        {isVideo && ready && firstFrame && !isSound && thumbOn === path && (
          <video key={`t-${path}`} ref={thumbVideo} src={assetUrl(path)} muted playsInline preload="metadata" onLoadedMetadata={drawThumb} className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0" aria-hidden="true" />
        )}
        {/* The next video: only its start (metadata), once this one has played or sat for a few seconds; a setting turns it off. */}
        {isVideo && ready && firstFrame && preloadNow && nextIsMedia && nextPath && !isSound && !PICTURE.test(nextPath) && (
          <video key={`n-${nextPath}`} src={assetUrl(nextPath)} muted playsInline preload="metadata" className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0" aria-hidden="true" data-testid="viewer-preload" />
        )}
        {isVideo && ready && firstFrame && prefs.preloadNext && nextIsMedia && nextPath && isSound && !PICTURE.test(nextPath) && (
          <audio key={`n-${nextPath}`} src={assetUrl(nextPath)} muted preload="auto" aria-hidden="true" data-testid="viewer-preload" />
        )}
        {missing ? (
          <div className="grid h-full place-items-center-safe overflow-y-auto p-4" style={{ paddingBottom: "max(1rem, var(--toast-lift, 0px))" }} data-testid="viewer-missing">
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
                // The same ends as the bar's Previous / Next (dimmed, with why), and the way back too (F55).
                ...(q.items.length > 1
                  ? [
                      { label: "Previous in the list", run: () => void walk(-1), testid: "viewer-missing-prev", off: noPrev, title: noPrev ? endTip(-1) : undefined },
                      { label: "Next in the list", run: () => void walk(1), testid: "viewer-missing-next", off: noNext, title: noNext ? endTip(1) : undefined },
                    ]
                  : []),
                // Another player cannot open a file that is not there.
                ...(missing.kind === "missing" || missing.kind === "drive-gone" || missing.kind === "share-offline"
                  ? []
                  : [{ label: "Open with the Windows player", run: () => void lastshot.openClip(path), testid: "viewer-missing-external" }]),
                { label: "Copy the error", run: () => void copyText(`${baseName(path)}: ${missing.text}`).then(() => say("Error copied")), testid: "viewer-missing-copy" },
                { label: "Close the tab", run: props.onClose, testid: "viewer-missing-close" },
              ]}
            />
          </div>
        ) : (
          <Viewer
            className="absolute inset-0"
            source={isSound ? null : source}
            onViewChange={(v, stage, content) => {
              const ok = content.w > 0 && content.h > 0 && stage.w > 0;
              const z = ok ? (sameView(v, fitView(content, stage, v)) ? 1 : 0) | (sameView(v, actualView(stage, v, window.devicePixelRatio || 1)) ? 2 : 0) | (sameView(v, fillView(content, stage, v)) ? 4 : 0) : 0;
              setZoomDrawn(z);
              const pane = paneRef.current;
              const st = pane?.querySelector("[data-viewer]") as HTMLElement | null;
              if (!pane || !st || !content.w || !content.h) return subGeoSrc.set(null);
              const a = pane.getBoundingClientRect();
              const b = st.getBoundingClientRect();
              const w = content.w * v.scale;
              const h = content.h * v.scale;
              subGeoSrc.set({ rect: { x: b.left - a.left + v.x - w / 2, y: b.top - a.top + v.y - h / 2, w, h }, rot: v.rot });
            }}
            video={isVideo ? video : anim ? (anim as unknown as HTMLVideoElement) : null}
            fps={anim && isPicture ? anim.fps : fps}
            name={title.replace(/\.[^.]+$/, "")}
            nameTemplate={prefs.shotName}
            background="dark"
            bar={tools && !isSound ? "show" : "none"}
            barTarget={tools && !isSound && floating ? toolsSlot : null}
            barPlace="top"
            videoBar={false}
            skipKeys={isVideo ? ["mirror", "value", "colour"] : ["mirror", "value"]}
            keys={active && !renaming && !markup}
            onCropRequest={isPicture && !anim ? () => openMarkup(true) : undefined}
            keysWhen={viewerKeysOn}
            frameGestures={isVideo && !isSound ? frameGestures : undefined}
            still={isVideo && !isSound ? stillFrame : undefined}
            stepFrames={isVideo && !isSound ? stepFrames : anim && isPicture ? anim.step.bind(anim) : undefined}
            exportKeys={false}
            spacePlays
            follow="centre"
            settings={settings}
            holdLoop={q.stopAfter}
            onSettingsChange={setSettings}
            apiRef={(a: ViewerApi | null) => {
              api.current = a;
            }}
            onTap={isVideo ? toggle : anim ? () => (anim.paused ? void anim.play() : anim.pause()) : undefined}
            onContext={(at) => setMenu({ ...at, kind: "pic" })}
            onDoubleClick={dblHandler(dbl, () => props.onFullscreen(!fullscreen), toggle)}
            onStatus={say}
          />
        )}
        {markup && (
          <Suspense fallback={null}>
            <PictureEditor
              source={markup.source}
              name={markup.name}
              dir={markup.dir}
              startCrop={markup.startCrop}
              onToast={props.onToast}
              onClose={(saved) => {
                setMarkup(null);
                if (saved && saved !== path) props.onPath(saved);
                else if (saved) setRetry((r) => r + 1);
              }}
            />
          </Suspense>
        )}
        {poster && !missing && <img src={poster} alt="" aria-hidden="true" className="pointer-events-none absolute inset-0 z-[1] h-full w-full object-contain" data-testid="viewer-poster" />}
        {isSound && !missing && (
          <div className={cn("pointer-events-none absolute inset-0 grid place-items-center", !fileSound && "bg-black")} data-testid="viewer-sound">
            {vizOn && prefs.visualizer !== "off" && <Visualizer style={prefs.visualizer} analyser={fxs.getAnalyser} playing={playing} className="absolute inset-0 h-full w-full" />}
            <div className="relative flex w-full flex-col items-center gap-3 px-8 text-center">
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
              {!fileSound && (
                <button type="button" className="pointer-events-auto rounded-md bg-white/10 px-2.5 py-1 text-[11.5px] text-white/80 hover:bg-white/20 hover:text-white" onClick={() => setPrefs({ audioOnly: false })} title={tip("Show the picture again", "audio-only")} data-testid="viewer-audio-only-chip">
                  Audio only · show the picture ({kh("audio-only") || "Alt+V"})
                </button>
              )}
            </div>
          </div>
        )}
        {floating && (
          // Clean view and full screen: the top bar and the view tools float over the picture and fade
          // together when the mouse rests (never while it is on them); the picture keeps its whole area.
          <div
            className={cn("absolute inset-x-0 top-0 z-10 transition-opacity duration-300", topUp ? "opacity-100" : "pointer-events-none opacity-0")}
            data-viewer-bar=""
            onFocus={() => poke()}
            onPointerDownCapture={() => ((barDown.current = true), useBar())}
            onWheelCapture={() => (useBar(), poke())}
            onKeyDownCapture={() => (useBar(), poke())}
            onPointerEnter={() => (holdBars.current = true)}
            onPointerLeave={() => {
              holdBars.current = false;
              if (Date.now() >= quietUntil.current) poke();
            }}
          >
            {top}
            {tools && !isSound && <div ref={setToolsSlot} className="px-2 pb-1" data-testid="viewer-tools-floating" />}
          </div>
        )}
        {floating && transport && (
          <div className={cn("absolute inset-x-0 bottom-0 z-10 transition-opacity duration-300", barsUp ? "opacity-100" : "pointer-events-none opacity-0")}>{transport}</div>
        )}
        {floating && transport && !barsUp && !zen && (
          // The bars are hidden: a faint tab at the bottom edge brings them back for a mouse (the edge and a move do too).
          <button type="button" className="absolute bottom-0 left-1/2 z-10 grid h-3 w-10 -translate-x-1/2 place-items-center rounded-t-md bg-black/40 text-white/60 opacity-40 transition-opacity hover:opacity-100" onClick={() => poke("both")} title="Show the bars" aria-label="Show the bars" data-testid="viewer-bars-tab">
            <svg viewBox="0 0 12 6" className="h-1.5 w-3 fill-none stroke-current" strokeWidth="1.5"><path d="M1 5l5-4 5 4" /></svg>
          </button>
        )}
        {statusMsg && (!zen || statusMsg === ZEN_MSG) && (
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
        {(sub.lines.length > 0 || subEdit) && !missing && isVideo && (
          <Suspense fallback={null}>
            <SubOverlay
              rect={picRect}
              geo={subGeoSrc}
              lines={sub.lines}
              header={sub.active?.header}
              style={subStyle}
              size={sub.size}
              time={time}
              delay={sub.delay}
              clearBottom={floating && barsUp ? 104 : floating ? 28 : 20}
              paneH={paneH}
              editing={subEdit}
              onBox={(box) => setSubStyle({ box })}
              onExit={() => setSubEdit(false)}
            />
          </Suspense>
        )}
        {subPanel && !missing && (
          <Suspense fallback={null}>
            <SubStylePanel
              style={subStyle}
              size={sub.size}
              delay={sub.delay}
              styledTrack={!!sub.active?.header}
              trackLook={trackLookFromHeader(sub.active?.header)}
              onStyle={setSubStyle}
              onSize={sub.setSize}
              onDelay={sub.setDelay}
              onEdit={() => setSubEdit((e) => !e)}
              onClose={() => {
                setSubPanel(false);
                setSubEdit(false);
              }}
            />
          </Suspense>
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
        {mediaOn && (
          <MediaPanel
            docked
            tab={panelTab}
            onTab={setPanelTab}
            onClose={() => askDock(setMediaPanel, true, "media")}
            keyHint={kh("media-panel")}
            fx={fxs.fx}
            setFx={fxs.setFx}
            resetFx={fxs.reset}
            tamed={fxs.tamed}
            adjust={settings.adjust}
            setAdjust={(adjust) => setSettings((s) => ({ ...s, adjust }))}
            aspect={settings.aspect ?? null}
            setAspect={(aspect) => setSettings((s) => ({ ...s, aspect }))}
            perFile={adjustPerFile}
            setPerFile={setPerFile}
            info={mediaInfo}
            time={time}
            seek={seek}
            audioPick={audioPick}
            tracks={tracks}
            trackKey={kh("audio-track")}
            audioBusy={audioBusy}
            onPickAudio={(t) => void pickAudio(t)}
            rows={infoRows({ name: baseName(path), info: mediaInfo, size: meta?.size_bytes ?? 0, duration: dur, width: meta?.width ?? 0, height: meta?.height ?? 0, fps })}
            clock={(x) => clock(x)}
            video={video}
            speed={settings.speed}
            setSpeed={setSpeed}
            keepPitch={prefs.keepPitch}
            setKeepPitch={(on) => setPrefs({ keepPitch: on })}
            sleepLeft={sleepLeft}
            setSleep={setSleep}
            prefs={prefs}
            setPrefs={setPrefs}
            rg={rg}
            playing={playing}
          />
        )}
      {playlistOn && (
        <SidePanel
          overlay={false}
          narrow={narrow}
          count={q.items.length}
          shuffle={q.shuffle}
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
            folderElsewhere={!!sideOrder && sideOrder.dir.toLowerCase() !== dirOf(path).toLowerCase()}
          tip={tip}
          onClose={hidePanel}
          onKey={(e) => {
            // Space still plays and pauses from a list that owns the viewer's keys (the Folder tab; not while typing a name).
            // Where the viewer's keys already act (the Playlist tab's list, T22) they play it: once, never twice.
            if (e.key === " " && !e.ctrlKey && !e.altKey && !e.defaultPrevented && !viewerKeysOn(e.nativeEvent) && !isTextField(e.target) && !(e.target as HTMLElement).closest("button")) {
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
            lengthOf={(x) => clipByPath.get(x)?.duration_seconds}
            items={q.items}
            current={path}
            missing={q.missing}
            folderMode={q.folderMode}
            shuffle={q.shuffle}
            repeat={repeat}
            slideshow={slideshow}
            slidePaused={slidePaused}
            hasPictures={q.items.some((x) => PICTURE.test(x))}
            tip={tip}
            onPlay={(p) => {
              walkRef.current = null;
              props.onPath(p);
            }}
            onMove={q.move}
            onRemove={q.remove}
            onRemoveMany={q.removeMany}
            missingWhy={q.missingWhy}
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
            }}
            onReset={q.reset}
            onFolderOrder={() => {
              q.reset();
              modulePrefs.setSide({ tab: "folder" });
              say("Playing the folder in its order");
            }}
            onAddFolder={() => void q.addFolder()}
            onReorder={q.reorder}
            onNote={say}
            clipStat={(x) => {
              const c = clipByPath.get(x);
              return c ? { size: c.size_bytes, modifiedMs: c.created_unix_ms } : undefined;
            }}
            onShuffleNow={q.shuffleNow}
            stopAfter={q.stopAfter}
            onStopAfter={q.toggleStopAfter}
            canUndo={q.canUndo}
            onUndo={q.undo}
            canRedo={q.canRedo}
            onRedo={q.redo}
            hasLast={q.hasLast()}
            onRestoreLast={q.restoreLast}
            onCopyPath={(p) => void copyText(p).then(() => say("Path copied"))}
            rowOps={rowOps}
            onLeave={leaveSide}
            rowFacts={(x) => ({ library: clipByPath.has(x), starred: !!clipByPath.get(x)?.favorite })}
            onClose={hidePanel}
          />
          }
        />
      )}
      </div>
      {!floating && transport}
      {listDialog}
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
      {bigMenu && <PopMenu at={{ x: Math.max(8, bigMenu.right - 256), y: bigMenu.top }} above={bigMenu.top - 6} openFirst label="All controls" items={bigItems()} onClose={() => setBigMenu(null)} />}
      {menu?.kind === "subs" && <PopMenu at={menu} label="Subtitles and tracks" items={subsMenu()} onClose={() => setMenu(null)} />}
      {menu?.kind === "speed" && (
        <PopMenu
          at={{ x: menu.x, y: Math.max(8, menu.y) }}
          label="Speed"
          items={[
            // A custom speed (1.15×) shows as the current one, on top.
            ...(SPEEDS.some((s) => Math.abs(s - settings.speed) < 1e-6) ? [] : ([{ label: `${settings.speed}× (current)  ✓`, run: () => undefined }] as PopMenuItem[])),
            ...[...SPEEDS].reverse().map((s) => ({ label: `${s}×${s === 1 ? " (normal)" : ""}${s === settings.speed ? "  ✓" : ""}`, run: () => setSpeed(s) }) as PopMenuItem),
            { label: "Type a speed…", run: () => setSpeedTyping(true) },
            "-",
            { label: `Keep the pitch${prefs.keepPitch ? "  ✓" : ""}`, run: () => setPrefs({ keepPitch: !prefs.keepPitch }) },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
