/**
 * The viewer: zoom, pan, rotate and inspect a picture or a playing video.
 * Shared by the clip editor, the snip editor and pinned pictures.
 *
 * - Wheel zooms at the cursor (fit … 6400 %), nearest-neighbour above 100 %.
 * - A plain drag never moves the picture (one rule in every Lastshot picture:
 *   moving needs a key). Alt+drag or the middle button pans; Space is never
 *   a pan key. A host may still opt in with `leftDragPans`.
 * - Ctrl+drag or Z+drag zooms around where it was pressed
 *   (right or down = closer), so the wheel is never needed.
 * - Right-click (with `contextMenu`): fit, zoom, turn, copy the frame...
 * - Ctrl+wheel steps frames, Alt+wheel turns the picture. With
 *   `frameGestures` (the clip viewer, a paused clip that is not zoomed) the
 *   plain wheel steps frames instead, and Ctrl+wheel zooms.
 * - Keys: 0 fit · 1 100 % · 2 fill · [ ] turn · H mirror · M value check ·
 *   G grid · C colour picker · D measure · W compare · E colour · Ctrl+0 reset;
 *   video: , . frame (Shift ×10) · J K L speed · A B loop · N onion skin.
 *
 * The picture is drawn on one canvas through a transform (see render.ts);
 * nothing is decoded again when zooming.
 */
import { controlKeepsKey, isTextField } from "../lib/keyFocus";
import { scrubIdle, scrubSeek } from "../lib/scrub";
import ColorField from "../components/ColorField";
import { FrameStepper, holdStep, keyIsRepeating } from "./frameStep";
import { StatusPill } from "../components/Popup";
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { getScope, releaseScope, setFocusScope } from "../lib/history/scope";
import { useScopeVersion } from "../lib/history/panel";
import { useTabActive } from "../lib/tabActive";
import { createPortal } from "react-dom";
import { wheelAction, wheelNotches } from "./wheel";
import {
  DEFAULT_GRID,
  IDENTITY,
  NO_ADJUST,
  actualView,
  clampCrop,
  clampPan,
  fillView,
  fitView,
  followStage,
  flipScreenH,
  flipScreenV,
  frameIndex,
  hex,
  hsl,
  isNeutral,
  loopJump,
  luma,
  nextSpeed,
  pixelAt,
  rotateBy,
  sameView,
  snapAngle,
  stepTime,
  toContent,
  wheelFactor,
  zoomAt,
  zoomPercent,
  type Adjust,
  type GridSpec,
  type LoopRange,
  type Pt,
  type Rect,
  type Size,
  type StageFollow,
  type View,
} from "./math";
import {
  canvasPng,
  contentSize,
  cssFilter,
  drawBase,
  drawCompare,
  drawOverlay,
  frameCanvas,
  naturalSize,
  readPixel,
  sideViews,
  type CompareMode,
  type CompareSource,
  type Ghost,
  type Scene,
} from "./render";
import { copyPng, copyText, savePng, stampName } from "./io";
import { Btn, Chip, I, Icon, Pop, Sep, Slider } from "./ui";
import { cn } from "../utils/cn";
import { onShortcutsChange, splitKeys, effectiveKeys, type Shortcut } from "../lib/shortcuts";
import { VIEWER_GESTURES, vk } from "./keys";
import PopMenu, { type PopMenuItem } from "../components/PopMenu";
import { PAN_HINT, isPanPress, noteAltUsed, useAltHeld } from "../lib/gestures";
import { onHandChange, readHand, setHand as storeHand } from "./hand";
import { useViewerPrefs } from "./prefs";
import { useShortcuts } from "../lib/useShortcuts";
import CropBox, { type CropPhase } from "../annotate/CropBox";
import { errSentence } from "../lib/errors";
import Histogram from "./Histogram";
import { nextShotNumber, renderShotName, usesCounter } from "./shotName";

export interface ViewerSettings {
  adjust: Adjust;
  mono: boolean;
  grid: GridSpec;
  crop: Rect | null;
  speed: number;
  loopAll: boolean;
  ab: LoopRange;
  onion: 0 | 1 | 2;
  /** Shape override, width / height; null = the file's own. */
  aspect?: number | null;
}

export const DEFAULT_SETTINGS: ViewerSettings = {
  adjust: NO_ADJUST,
  mono: false,
  grid: DEFAULT_GRID,
  crop: null,
  speed: 1,
  loopAll: false,
  ab: { a: null, b: null },
  onion: 0,
};

export interface ViewerApi {
  fit: () => void;
  getView: () => View;
  setView: (v: View) => void;
  /** The current frame (cropped), full resolution. */
  frame: () => HTMLCanvasElement | null;
  copyFrame: () => Promise<void>;
  saveFrame: () => Promise<string | null>;
  redraw: () => void;
  stage: () => Size;
  /** Turns by degrees (keeps a fitted picture fitted). */
  turn: (deg: number) => void;
  /** Zooms around the centre. */
  zoomBy: (f: number) => void;
  zoom100: () => void;
  fill: () => void;
  mirror: () => void;
  flipV: () => void;
  /** Resets zoom, turn, flip, colour and crop. */
  resetAll: () => void;
  undo: () => boolean;
  redo: () => boolean;
  /** Whether the view follows the stage as fitted (not zoomed or panned by the user). */
  fitted: () => boolean;
  /** Starts drawing a crop on the picture (the crop tool, as Shift+C). */
  startCrop: () => void;
}

export interface ContentPointer {
  down: (p: Pt, e: React.PointerEvent) => void;
  move: (p: Pt, e: React.PointerEvent) => void;
  up: (p: Pt, e: React.PointerEvent) => void;
}

export interface ViewerProps {
  source: CanvasImageSource | null;
  /** When the source is a video: enables frame tools and redraws per frame. */
  video?: HTMLVideoElement | null;
  fps?: number;
  /** The host has a better crop for this file (a picture: the picture editor's, which saves a copy); else the view crop. */
  onCropRequest?: () => void;
  /** Bump to redraw after the source (a canvas) changed. */
  version?: number;
  /** Base name for saved frames. */
  name?: string;
  /** How a saved frame is named (see shotName.ts); without it: the name, the frame and the time. */
  nameTemplate?: string;
  /** The "reset" placement; default: fit. */
  homeView?: (content: Size, stage: Size, dpr: number) => View;
  /** Start here instead of the home view (a remembered view). */
  initialView?: View | null;
  /** The stage `initialView` was made for: the view is scaled to the stage it gets now. */
  initialStage?: Size | null;
  /** `initialView` was the fitted placement: fit again (keeping its turn and flips). */
  initialFitted?: boolean;
  /** How a view the user zoomed or panned follows a stage that changes size (default "centre"). */
  follow?: StageFollow;
  /** `fitted`: the view is the fitted placement (it follows the stage as such). */
  onViewChange?: (v: View, stage: Size, content: Size, fitted: boolean) => void;
  settings?: ViewerSettings;
  onSettingsChange?: (s: ViewerSettings) => void;
  /** Repeat-one pauses for now: the clip plays to its end once (a "stop after this one" is waiting). */
  holdLoop?: boolean;
  /** A plain left-drag pans (else only Alt+drag / the middle button). Default false: moving needs a key. */
  leftDragPans?: boolean;
  /** Markup on the picture (snip editor): left-button events in picture px. */
  pointer?: ContentPointer;
  /** A click without dragging (e.g. play/pause). */
  onTap?: () => void;
  onDoubleClick?: () => void;
  background?: Scene["background"];
  /** Show the tool bar ("auto": only while the mouse is over the viewer). */
  bar?: "show" | "auto" | "none";
  barPlace?: "top" | "bottom";
  /**
   * "outside" (default): the bar is a row above or below the picture and the
   * picture gets the rest; tools never cover it. "overlay": the bar floats
   * over the picture (only where the picture must fill the whole area, e.g.
   * the snip overlay that lies exactly over the screen).
   */
  barLayout?: "outside" | "overlay";
  /** Renders the bar (as a row) into this element instead, e.g. a frame's tools strip. */
  barTarget?: HTMLElement | null;
  /** "overlay" only: the part of the viewer (CSS px) the floating bar keeps to,
   *  e.g. one monitor of a snip that covers several. Default: all of it. */
  barBox?: { x: number; y: number; w: number; h: number } | null;
  /** Space plays / pauses the video. */
  spacePlays?: boolean;
  /** Right-click shows a menu (fit, zoom, turn, mirror, copy / save the frame). Default off (the snip's right-click cancels). */
  contextMenu?: boolean;
  /** Right-click: the host shows its own menu at this point (replaces `contextMenu`). */
  onContext?: (at: { x: number; y: number }) => void;
  /** Ctrl+Z / Ctrl+Y undo turns, flips, crop and colour (default true). */
  undo?: boolean;
  /** Show the video row (speed, frame step, loop, onion skin). */
  videoBar?: boolean;
  /** Extra buttons at the end of the bar. */
  extra?: ReactNode;
  /** Viewer key ids a host turns off because its own keys use them (the clip viewer keeps H for the clean view and M for mute). */
  skipKeys?: string[];
  /** Keyboard shortcuts (on the window). */
  keys?: boolean;
  /** Asked on each key: false lets it pass (focus is in a host's panel that has its own keys). */
  keysWhen?: (e?: KeyboardEvent) => boolean;
  /**
   * Frame gestures (the clip viewer): while `on` says so (a paused clip, not
   * zoomed), the plain wheel steps a frame (Shift: ten) and Ctrl+wheel zooms,
   * and a plain sideways drag goes to `drag` (px from where it began) instead
   * of panning. A click without a drag is still a tap.
   */
  frameGestures?: { on: (how: "drag" | "wheel") => boolean; drag: (dx: number, shift: boolean, phase: "move" | "end") => void; wheelSign?: () => number };
  /**
   * Pre-render (the clip viewer): while the video is paused, a picture of the frame on show
   * that is already decoded, at least `minW` device px across (null: draw the video).
   */
  still?: (minW: number) => CanvasImageSource | null;
  /** Frame steps (keys, wheel, buttons) go to the host, which can show pre-rendered frames at once. */
  stepFrames?: (n: number) => void;
  /** Ctrl+C copies / Ctrl+S saves the frame. */
  exportKeys?: boolean;
  className?: string;
  apiRef?: Ref<ViewerApi>;
  /** Called with a status line (copied, saved, …); default: shown in the viewer. */
  onStatus?: (msg: string) => void;
}

type Drag =
  | { kind: "pan"; x0: number; y0: number; v0: View; moved: boolean; tap: boolean }
  /** Scrubby zoom around `at` (Photoshop's Z+drag, the editor's Ctrl+drag). */
  | { kind: "zoom"; x0: number; y0: number; v0: View; at: Pt; moved: boolean; byZ: boolean }
  | { kind: "measure"; a: Pt }
  | { kind: "wipe" }
  | { kind: "host" }
  /** A sideways drag that steps frames (`frameGestures`). */
  | { kind: "frames"; x0: number; y0: number; moved: boolean; vertical: boolean };

const isTyping = isTextField;

const SETTING_WORDS: Record<string, string> = { speed: "Speed", ab: "A to B loop", mono: "Value check", grid: "Grid", crop: "Crop", adjust: "Colour", loopAll: "Loop", onion: "Onion skin" };
/** "Colour", "Grid"…: what a change of these settings is called in the history. */
const settingLabel = (p: Partial<ViewerSettings>): string => {
  const k = Object.keys(p);
  return k.length ? k.map((x) => SETTING_WORDS[x] ?? x).join(", ") : "Change";
};

export default function Viewer(props: ViewerProps) {
  const {
    source,
    video,
    fps = 30,
    version = 0,
    name = "Lastshot",
    leftDragPans = false,
    background = "dark",
    bar = "show",
    barPlace = "top",
    videoBar = !!props.video,
    keys = true,
    exportKeys = true,
    barLayout = "outside",
    follow = "centre",
    spacePlays = false,
    undo: undoOn = true,
  } = props;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  // Three stacked canvases: picture (CSS filter), compare B (CSS clip or
  // blend), overlays. Filters and blends then run in the GPU compositor.
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cmpRef = useRef<HTMLCanvasElement | null>(null);
  const ovlRef = useRef<HTMLCanvasElement | null>(null);
  /** Until this time, draw with cheap smoothing (zooming / panning). */
  const busyUntil = useRef(0);
  const settleTimer = useRef(0);
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  const [rawNatural, setNatural] = useState<Size>(() => naturalSize(source));

  // ---------------------------------------------------------------- settings
  const [ownSettings, setOwnSettings] = useState<ViewerSettings>(props.settings ?? DEFAULT_SETTINGS);
  const settings = props.settings ?? ownSettings;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const applySettings = useCallback(
    (next: ViewerSettings) => {
      settingsRef.current = next;
      if (props.onSettingsChange) props.onSettingsChange(next);
      else setOwnSettings(next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.onSettingsChange],
  );
  // Undo / redo of the things a user sets (colour, grid, crop, turn, flips;
  // not zoom and pan). Slider drags count as one step.
  type Snap = { s: ViewerSettings; rot: number; flipH: boolean; flipV: boolean };
  const sid = useId();
  const scopeId = `viewer:${sid}`;
  const hist = getScope<Snap>(scopeId, { title: "Picture", kind: "state", group: "Viewer" });
  useScopeVersion(hist);
  const viewForSnap = useRef<View | null>(null);
  const snapNow = (): Snap => {
    const v = viewForSnap.current;
    return { s: settingsRef.current, rot: v?.rot ?? 0, flipH: !!v?.flipH, flipV: !!v?.flipV };
  };
  /**
   * Call BEFORE a change: the step is recorded once the change has been made
   * (a moment later, same tick). A slider drag is one step (the group window
   * in the undo settings); every step is a node of this picture's history tree.
   */
  const remember = useCallback(
    (coalesce = false, label = "Change") => {
      const prev = snapNow();
      queueMicrotask(() => {
        const next = snapNow();
        if (prev.s === next.s && prev.rot === next.rot && prev.flipH === next.flipH && prev.flipV === next.flipV) return;
        hist.record(prev, next, label, coalesce ? { group: "settings:" + label } : { noGroup: true });
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hist],
  );
  const tabOn = useTabActive();
  useEffect(() => {
    if (undoOn && tabOn) setFocusScope(scopeId);
  }, [undoOn, tabOn, scopeId]);
  useEffect(() => () => releaseScope(scopeId), [scopeId]);
  const patch = useCallback(
    (p: Partial<ViewerSettings>) => {
      remember(true, settingLabel(p));
      applySettings({ ...settingsRef.current, ...p });
    },
    [applySettings, remember],
  );

  // An aspect override stretches the picture to that shape (a 4:3 file that is really 16:9); a crop wins over it.
  const aspect = settings.aspect ?? null;
  const natural = useMemo<Size>(() => (aspect && !settings.crop && rawNatural.w > 0 && rawNatural.h > 0 ? { w: Math.max(1, Math.round(rawNatural.h * aspect)), h: rawNatural.h } : rawNatural), [rawNatural, aspect, settings.crop]);
  const content = useMemo(() => contentSize(natural, settings.crop), [natural, settings.crop]);

  // ---------------------------------------------------------------- view
  const home = useCallback(
    (c: Size, s: Size) => (props.homeView ? props.homeView(c, s, dpr) : fitView(c, s)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.homeView, dpr],
  );
  const [view, setViewState] = useState<View>(IDENTITY);
  const viewRef = useRef<View>(IDENTITY);
  viewForSnap.current = viewRef.current;
  const placed = useRef(false);
  const setView = useCallback(
    (v: View) => {
      viewRef.current = v;
      viewForSnap.current = v;
      setViewState(v);
    },
    [],
  );

  // Tools (not remembered).
  const [inspector, setInspector] = useState(false);
  const [measuring, setMeasuring] = useState(false);
  const [cropping, setCropping] = useState(false);
  const [compare, setCompare] = useState<CompareMode>("off");
  const [compareWith, setCompareWith] = useState<CompareSource | null>(null);
  const [wipe, setWipe] = useState(0.5);
  const [hover, setHover] = useState<{ p: Pt; at: Pt; rgba: [number, number, number, number] | null } | null>(null);
  const [measureLine, setMeasureLine] = useState<{ a: Pt; b: Pt } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [pop, setPop] = useState<null | "grid" | "colour" | "rotate" | "compare" | "help" | "zoom">(null);
  /** The grid's columns and rows move together (square cells on a square picture). */
  const [gridLink, setGridLink] = useState(false);
  const [status, setStatusMsg] = useState<string | null>(null);
  const [overBar, setOverBar] = useState(false);
  const [inside, setInside] = useState(false);
  const [ghosts, setGhosts] = useState<Ghost[]>([]);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const dragRef = useRef<Drag | null>(null);
  const [ctxAt, setCtxAt] = useState<{ x: number; y: number } | null>(null);
  /** Z is held: a drag zooms. */
  const zRef = useRef(false);
  const [zHeld, setZHeld] = useState(false);
  // Hand mode: the plain wheel zooms at the pointer and a plain drag pans (no Ctrl or Alt). One value for the session,
  // shared by every open viewer (main window, own window, hub); "Always start in Hand mode" is its default.
  const [vPrefs] = useViewerPrefs();
  const [handRaw, setHandRaw] = useState(() => readHand(vPrefs.handAlways));
  useEffect(() => onHandChange(setHandRaw), []);
  /** Not where the host owns the pointer (the snip's drawing tools). */
  const handAllowed = !props.pointer;
  const handOn = handRaw && handAllowed;
  const [zoomFlash, setZoomFlash] = useState(false);
  const flashTimer = useRef(0);
  const flashZoom = () => {
    setZoomFlash(true);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setZoomFlash(false), 1300);
  };
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);

  const say = useCallback(
    (msg: string) => {
      if (props.onStatus) return props.onStatus(msg);
      setStatusMsg(msg);
      window.setTimeout(() => setStatusMsg((m) => (m === msg ? null : m)), 2600);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.onStatus],
  );

  // ---------------------------------------------------------------- size
  // The stage element keeps its place in the tree whatever bar is shown (see the return), and
  // it is watched through a callback ref anyway: a stage that is re-made (a bar opening, the host
  // re-mounting) is measured again at once. Before, a tools bar opening re-made the stage and the
  // observer kept watching the old element, so the canvas kept its old height and was squeezed.
  const stageRO = useRef<ResizeObserver | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const setWrap = useCallback((el: HTMLDivElement | null) => {
    if (wrapRef.current === el) return;
    wrapRef.current = el;
    stageRO.current?.disconnect();
    stageRO.current = null;
    if (!el) return;
    const measure = () => {
      const st = { w: el.clientWidth, h: el.clientHeight };
      setStage((o) => (o.w === st.w && o.h === st.h ? o : st));
      setDpr(window.devicePixelRatio || 1);
      // Draw at the new size before this frame is painted (React re-renders after the paint):
      // never a frame of the old bitmap stretched over the new box.
      const sc = sceneRef.current;
      if (sc && (sc.stage.w !== st.w || sc.stage.h !== st.h)) {
        sceneRef.current = { ...sc, stage: st };
        drawNowRef.current();
      }
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    stageRO.current = ro;
    measure();
  }, []);
  useEffect(() => () => stageRO.current?.disconnect(), []);

  useEffect(() => {
    setNatural(naturalSize(source));
    if (!video) return;
    const on = () => setNatural(naturalSize(video));
    video.addEventListener("loadedmetadata", on);
    video.addEventListener("resize", on);
    return () => {
      video.removeEventListener("loadedmetadata", on);
      video.removeEventListener("resize", on);
    };
  }, [source, video, version]);

  // First placement, and keeping the picture placed while the stage resizes:
  // a fitted picture stays fitted, a zoomed or panned one follows the stage
  // as `follow` says (frames: it scales with the window).
  const userMoved = useRef(false);
  const userMovedHint = useRef(false);
  const lastStage = useRef<Size>({ w: 0, h: 0 });
  /** The fitted placement, keeping the view's turn and flips. */
  const placeHome = useCallback(
    (c: Size, st: Size, v: View) => {
      if (props.homeView) {
        const h = home(c, st);
        return { ...h, rot: v.rot, flipH: v.flipH, flipV: v.flipV };
      }
      return fitView(c, st, v);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.homeView, home],
  );
  useEffect(() => {
    if (stage.w <= 0 || stage.h <= 0 || content.w <= 0 || content.h <= 0) return;
    if (!placed.current) {
      placed.current = true;
      const iv = props.initialView;
      if (iv && props.initialFitted) {
        userMoved.current = false;
        setView(placeHome(content, stage, iv));
      } else if (iv) {
        userMoved.current = true;
        const from = props.initialStage;
        setView(from && from.w > 0 && from.h > 0 ? followStage(iv, from, stage, content, follow) : iv);
      } else setView(home(content, stage));
    } else if (!userMoved.current) {
      setView(placeHome(content, stage, viewRef.current));
    } else if (lastStage.current.w > 0 && (lastStage.current.w !== stage.w || lastStage.current.h !== stage.h)) {
      setView(followStage(viewRef.current, lastStage.current, stage, content, follow));
    }
    lastStage.current = stage;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage.w, stage.h, content.w, content.h]);

  const move = useCallback(
    (v: View) => {
      userMoved.current = true;
      busyUntil.current = performance.now() + 140;
      setView(clampPan(v, content, stage, { x: Math.max(48, Math.round(stage.w / 2)), y: Math.max(48, Math.round(stage.h / 2)) }));
    },
    [content, stage, setView],
  );

  useEffect(() => {
    props.onViewChange?.(view, stage, content, !userMoved.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, stage, content]);

  // ---------------------------------------------------------------- drawing
  const raf = useRef(0);
  const stillRef = useRef(props.still);
  stillRef.current = props.still;
  const stepRef = useRef(props.stepFrames);
  stepRef.current = props.stepFrames;
  const sceneRef = useRef<Scene | null>(null);
  sceneRef.current = {
    source,
    natural,
    crop: settings.crop,
    view,
    stage,
    dpr,
    adjust: settings.adjust,
    mono: settings.mono,
    grid: settings.grid,
    background,
    compare,
    compareWith,
    wipe,
    ghosts: playing ? [] : ghosts,
    ghostOpacity: 0.45,
    hoverPixel: inspector && hover ? hover.p : null,
    measureLine,
    quality: "high",
  };
  const draw = useCallback(() => {
    raf.current = 0;
    const base = sceneRef.current;
    if (!base) return;
    const now = performance.now();
    const busy = now < busyUntil.current || (!!video && !video.paused);
    const s: Scene = { ...base, quality: busy ? "low" : "high" };
    // A paused clip with its frame prepared: that picture, never a frame that is still being sought.
    if (video && video.paused && stillRef.current && s.source) {
      // Sharp enough: as wide as it is seen, or as the clip itself (a picture shown larger than the
      // clip gets no more detail from the video). A smaller one (made small to fit the memory)
      // bridges only until the video's own seek lands.
      const st = stillRef.current(Math.min(s.natural.w, Math.ceil(s.natural.w * s.view.scale * s.dpr)) - 2) ?? (video.seeking ? stillRef.current(0) : null);
      if (st) s.source = st;
    }
    if (busy && !(video && !video.paused)) {
      // One sharp redraw once things settle.
      window.clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(() => redrawRef.current(), Math.max(16, busyUntil.current - now + 10));
    }
    const W = Math.max(1, Math.round(s.stage.w * s.dpr));
    const H = Math.max(1, Math.round(s.stage.h * s.dpr));
    const layers: [HTMLCanvasElement | null, (g: CanvasRenderingContext2D, s: Scene) => void, boolean][] = [
      [canvasRef.current, drawBase, s.background !== "dark"],
      [cmpRef.current, drawCompare, true],
      [ovlRef.current, drawOverlay, true],
    ];
    for (const [c, fn, alpha] of layers) {
      if (!c) continue;
      if (c.width !== W || c.height !== H) {
        c.width = W;
        c.height = H;
      }
      const g = c.getContext("2d", { alpha });
      if (!g) continue;
      try {
        fn(g, s);
      } catch {
        /* a video with no frame yet */
      }
    }
    drawn.current++;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video]);
  const redrawRef = useRef<() => void>(() => undefined);
  const drawNowRef = useRef<() => void>(() => undefined);
  drawNowRef.current = draw;
  const drawn = useRef(0);
  const redraw = useCallback(() => {
    if (!raf.current) raf.current = requestAnimationFrame(draw);
  }, [draw]);
  redrawRef.current = redraw;
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      window.clearTimeout(settleTimer.current);
      raf.current = 0;
    },
    [],
  );
  useEffect(redraw);

  // Per video frame while playing.
  useEffect(() => {
    if (!video) return;
    let alive = true;
    type RVFC = (cb: () => void) => number;
    const rvfc = (video as unknown as { requestVideoFrameCallback?: RVFC }).requestVideoFrameCallback?.bind(video);
    const tick = () => {
      if (!alive) return;
      setTime(video.currentTime);
      redraw();
      if (rvfc) rvfc(tick);
    };
    if (rvfc) rvfc(tick);
    const sync = () => {
      setPlaying(!video.paused);
      setTime(video.currentTime);
      redraw();
    };
    const evs = ["play", "pause", "seeked", "loadeddata", "timeupdate", "ratechange"];
    evs.forEach((e) => video.addEventListener(e, sync));
    sync();
    return () => {
      alive = false;
      evs.forEach((e) => video.removeEventListener(e, sync));
    };
  }, [video, redraw]);

  // Speed and loops.
  useEffect(() => {
    if (video) video.playbackRate = settings.speed;
  }, [video, settings.speed]);
  useEffect(() => {
    if (!video) return;
    let id = 0;
    const loopAll = settings.loopAll && !props.holdLoop;
    const loop = () => {
      if (!video.paused) {
        const j = loopJump(video.currentTime, video.duration || 0, loopAll, settings.ab);
        if (j !== null) video.currentTime = j;
      }
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    const ended = () => {
      if (loopAll || (settings.ab.a !== null && settings.ab.b !== null)) {
        video.currentTime = settings.ab.a !== null && settings.ab.b !== null ? Math.min(settings.ab.a, settings.ab.b) : 0;
        void video.play().catch(() => undefined);
      }
    };
    video.addEventListener("ended", ended);
    return () => {
      cancelAnimationFrame(id);
      video.removeEventListener("ended", ended);
    };
  }, [video, settings.loopAll, settings.ab, props.holdLoop]);

  // Onion skin: hidden copies of the video parked on the neighbouring frames.
  const ghostVids = useRef<HTMLVideoElement[]>([]);
  useEffect(() => {
    const n = video ? settings.onion : 0;
    if (!n || !video) {
      ghostVids.current.forEach((g) => {
        g.removeAttribute("src");
        g.load();
      });
      ghostVids.current = [];
      setGhosts([]);
      return;
    }
    const offsets = n === 1 ? [-1, 1] : [-2, -1, 1, 2];
    const vids = offsets.map(() => {
      const g = document.createElement("video");
      g.crossOrigin = "anonymous";
      g.muted = true;
      g.preload = "auto";
      g.src = video.currentSrc || video.src;
      return g;
    });
    ghostVids.current = vids;
    let alive = true;
    const park = () => {
      if (!video.paused) return;
      const dur = video.duration || 0;
      vids.forEach((g, i) => {
        const t = stepTime(video.currentTime, offsets[i], fps, dur);
        if (Math.abs(g.currentTime - t) > 1e-3) g.currentTime = t;
      });
    };
    const ready = () => {
      if (!alive) return;
      setGhosts(
        vids
          .map((g, i) => ({ source: g as CanvasImageSource, offset: offsets[i], ok: g.readyState >= 2 }))
          .filter((g) => g.ok)
          .map(({ source, offset }) => ({ source, offset })),
      );
    };
    vids.forEach((g) => {
      g.addEventListener("seeked", ready);
      g.addEventListener("loadeddata", () => park());
    });
    video.addEventListener("seeked", park);
    video.addEventListener("pause", park);
    park();
    return () => {
      alive = false;
      video.removeEventListener("seeked", park);
      video.removeEventListener("pause", park);
      vids.forEach((g) => {
        g.removeAttribute("src");
        g.load();
      });
    };
  }, [video, settings.onion, fps]);

  // ---------------------------------------------------------------- actions
  const fit = useCallback(() => {
    userMoved.current = false;
    // The host's home place when it has one (the snip: as on the screen).
    setView(placeHome(content, stage, { ...viewRef.current }));
  }, [content, stage, setView, placeHome]);
  const zoom100 = useCallback(() => move(actualView(stage, viewRef.current, dpr)), [stage, dpr, move]);
  const fill = useCallback(() => move(fillView(content, stage, viewRef.current)), [content, stage, move]);
  const resetAll = useCallback(() => {
    remember(false, "Reset the picture");
    userMoved.current = false;
    setView(home(content, stage));
    applySettings({ ...settingsRef.current, adjust: NO_ADJUST, mono: false, crop: null });
    setCompare("off");
  }, [content, stage, home, applySettings, remember, setView]);
  const centre = (): Pt => ({ x: stage.w / 2, y: stage.h / 2 });
  const zoomBy = (f: number, at?: Pt) => move(zoomAt(viewRef.current, at ?? centre(), f, dpr, fitView(content, stage).scale / 4));
  /** A turn or flip: a fitted picture stays fitted. */
  const reorient = (v: View) => {
    if (!userMoved.current) setView(placeHome(content, stage, v));
    else move(v);
  };
  const turn = (deg: number) => {
    remember(false, deg > 0 ? "Turn right" : "Turn left");
    reorient(rotateBy(viewRef.current, deg));
  };
  const mirror = () => {
    remember(false, "Flip left to right");
    setView(flipScreenH(viewRef.current));
  };
  const flipVert = () => {
    remember(false, "Flip top to bottom");
    setView(flipScreenV(viewRef.current));
  };
  /** Puts a recorded picture state back (the history tree calls this on undo, redo and jumps). */
  const putBack = useRef<(sn: Snap) => void>(() => undefined);
  putBack.current = (sn) => {
    applySettings(sn.s);
    reorient({ ...viewRef.current, rot: sn.rot, flipH: sn.flipH, flipV: sn.flipV });
  };
  useEffect(() => hist.attach((sn) => putBack.current(sn)), [hist]);
  const undoStep = () => {
    const ok = hist.canUndo;
    const label = hist.tree.undoLabel;
    if (ok) void hist.undo();
    say(ok ? `Undone: ${label ?? "last change"}` : "Nothing to undo");
    return ok;
  };
  const redoStep = () => {
    const ok = hist.canRedo;
    const label = hist.tree.redoLabel;
    if (ok) void hist.redo();
    say(ok ? `Redone: ${label ?? "change"}` : "Nothing to redo");
    return ok;
  };

  const frame = useCallback((): HTMLCanvasElement | null => {
    if (!source || natural.w <= 0) return null;
    try {
      // The video is still seeking to a frame shown from the prepared ones: that frame is what is
      // on screen, so that is what is copied, pinned and saved (the video would give the previous one).
      const st = video && video.paused && video.seeking ? stillRef.current?.(0) : null;
      return frameCanvas(st ?? source, natural, settingsRef.current.crop);
    } catch {
      return null;
    }
  }, [source, natural, video]);

  const copyFrame = useCallback(async () => {
    const c = frame();
    if (!c) return say("Nothing to copy yet");
    try {
      say("Copying…");
      await copyPng(await canvasPng(c));
      say(`Copied ${c.width}×${c.height} picture`);
    } catch (e) {
      say(`Could not copy: ${errSentence(e)}`);
    }
  }, [frame, say]);

  const saveFrame = useCallback(async () => {
    const c = frame();
    if (!c) {
      say("Nothing to save yet");
      return null;
    }
    try {
      say("Saving…");
      const fr = video ? frameIndex(video.currentTime, fps) : undefined;
      const file = props.nameTemplate
        ? renderShotName(props.nameTemplate, { name, frame: fr, timeS: video ? video.currentTime : undefined, w: c.width, h: c.height, n: usesCounter(props.nameTemplate) ? nextShotNumber() : 1 })
        : stampName(name, fr === undefined ? "" : `f${fr}`);
      const path = await savePng(await canvasPng(c), file);
      say(`Saved ${path.split(/[\\/]/).pop()}`);
      return path;
    } catch (e) {
      say(`Could not save: ${errSentence(e)}`);
      return null;
    }
  }, [frame, say, name, video, fps, props.nameTemplate]);

  useImperativeHandle(
    props.apiRef,
    () => ({
      fit,
      getView: () => viewRef.current,
      setView: (v: View) => move(v),
      frame,
      copyFrame,
      saveFrame,
      redraw,
      stage: () => stage,
      turn,
      zoomBy: (f: number) => zoomBy(f),
      zoom100,
      fill,
      mirror,
      flipV: flipVert,
      resetAll,
      undo: undoStep,
      redo: redoStep,
      fitted: () => !userMoved.current,
      startCrop: () => setCropping(true),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fit, move, frame, copyFrame, saveFrame, redraw, stage, content, dpr, zoom100, fill, resetAll],
  );

  // Video helpers
  const fpsRef2 = useRef(fps);
  fpsRef2.current = fps;
  const ownStep = useRef<{ v: HTMLVideoElement; st: FrameStepper } | null>(null);
  const step = useCallback(
    (n: number) => {
      if (!video) return;
      if (stepRef.current) return stepRef.current(n);
      // Hosts without a pre-render (pop-out, live): the same stepper, from the frame last put on show, one seek at a time.
      video.pause();
      if (!ownStep.current || ownStep.current.v !== video) {
        const st = new FrameStepper({
          fps: () => fpsRef2.current,
          duration: () => video.duration || 0,
          videoTime: () => video.currentTime,
          neighbour: () => null,
          has: () => false,
          seek: (t) => scrubSeek(video, t),
          idle: () => scrubIdle(video) && !video.seeking,
          hold: () => undefined,
          held: () => null,
          fallback: (t, k) => stepTime(t, k, fpsRef2.current, video.duration || 0),
        });
        ownStep.current = { v: video, st };
      }
      ownStep.current.st.step(n, keyIsRepeating());
    },
    [video],
  );
  /** Hold-to-repeat handlers of the four step buttons (made once, calling the latest step). */
  const stepNow = useRef(step);
  stepNow.current = step;
  const holds = useRef<Record<number, ReturnType<typeof holdStep>>>({});
  for (const n of [-10, -1, 1, 10]) holds.current[n] ??= holdStep(() => stepNow.current(n));
  const setSpeed = (s: number) => patch({ speed: s });
  const markA = () => video && patch({ ab: { ...settingsRef.current.ab, a: video.currentTime } });
  const markB = () => video && patch({ ab: { ...settingsRef.current.ab, b: video.currentTime } });

  const takeCompareFromFrame = () => {
    const c = frame();
    if (!c) return;
    setCompareWith({ source: c, size: { w: c.width, h: c.height } });
    if (compare === "off") setCompare("wipe");
    say("Compare: this frame is now B. Move on and look.");
  };
  const loadCompareFile = (f: File | Blob) => {
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => {
      setCompareWith({ source: img, size: { w: img.naturalWidth, h: img.naturalHeight } });
      if (compare === "off") setCompare("wipe");
    };
    img.onerror = () => say("That file is not a picture");
    img.src = url;
  };
  const fileInput = useRef<HTMLInputElement | null>(null);

  // ---------------------------------------------------------------- pointer
  const stagePt = (e: { clientX: number; clientY: number }): Pt => {
    const r = wrapRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  /** Stage point → picture px (picture = the uncropped source). */
  const picPt = (p: Pt, v: View = viewRef.current): Pt => {
    let vv = v;
    if (compare === "side" && compareWith) {
      const sv = sideViews(v, stage);
      vv = p.x < sv.half ? sv.left : sv.right;
    }
    const c = toContent(vv, content, p);
    const crop = settingsRef.current.crop;
    return crop ? { x: c.x + crop.x, y: c.y + crop.y } : c;
  };

  const updateHover = (p: Pt) => {
    if (!inspector || !source) {
      if (hover) setHover(null);
      return;
    }
    let vv = viewRef.current;
    if (compare === "side" && compareWith) {
      const sv = sideViews(vv, stage);
      vv = p.x < sv.half ? sv.left : sv.right;
    }
    const px = pixelAt(vv, content, p);
    if (!px) return setHover(null);
    const crop = settingsRef.current.crop;
    const sx = px.x + (crop?.x ?? 0);
    const sy = px.y + (crop?.y ?? 0);
    setHover({ p: px, at: p, rgba: readPixel(source, sx, sy) });
  };

  const leftPans = leftDragPans || handOn;
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button === 1) e.preventDefault();
    const p = stagePt(e);
    // Z+drag (any tool), or Ctrl+drag where nothing else takes the left
    // button: zoom. Alt+drag or the middle button: pan with any tool.
    const zooming = e.button === 0 && (zRef.current || (e.ctrlKey && !e.altKey && !props.pointer && !measuring && !cropping));
    const panning = !zooming && isPanPress(e);
    if (panning && e.altKey) noteAltUsed();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    if (zooming) {
      dragRef.current = { kind: "zoom", x0: e.clientX, y0: e.clientY, v0: viewRef.current, at: p, moved: false, byZ: zRef.current };
      return;
    }
    if (panning) {
      dragRef.current = { kind: "pan", x0: e.clientX, y0: e.clientY, v0: viewRef.current, moved: false, tap: false };
      return;
    }
    if (e.button !== 0) return;
    if (compare === "wipe" && compareWith && Math.abs(p.x - wipe * stage.w) < 10) {
      dragRef.current = { kind: "wipe" };
      return;
    }
    if (measuring) {
      const a = picPt(p);
      dragRef.current = { kind: "measure", a };
      setMeasureLine({ a, b: a });
      return;
    }
    if (props.pointer) {
      dragRef.current = { kind: "host" };
      props.pointer.down(picPt(p), e);
      return;
    }
    if (props.frameGestures?.on("drag") && !inspector && !handOn) {
      dragRef.current = { kind: "frames", x0: e.clientX, y0: e.clientY, moved: false, vertical: false };
      return;
    }
    dragRef.current = { kind: "pan", x0: e.clientX, y0: e.clientY, v0: viewRef.current, moved: false, tap: true };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    const p = stagePt(e);
    if (!d) return updateHover(p);
    // The release was missed (outside the window, capture lost): the drag ends here, the hover never pans.
    if (e.pointerType === "mouse" && e.buttons === 0 && d.kind !== "host") {
      endDragQuietly(e);
      return updateHover(p);
    }
    if (d.kind === "zoom") {
      const dx = e.clientX - d.x0;
      const dy = e.clientY - d.y0;
      if (!d.moved && Math.hypot(dx, dy) < 3) return;
      d.moved = true;
      move(zoomAt(d.v0, d.at, Math.exp((dx + dy) * 0.008), dpr, fitView(content, stage).scale / 4));
      return;
    }
    if (d.kind === "pan") {
      const dx = e.clientX - d.x0;
      const dy = e.clientY - d.y0;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      if (!leftPans && d.tap) {
        // A plain drag never moves the picture, and is not a click either (no play / pause on release).
        d.moved = true;
        // On a zoomed picture: say once which key moves it.
        if (Math.hypot(dx, dy) > 14 && !userMovedHint.current && userMoved.current) {
          userMovedHint.current = true;
          say(`${PAN_HINT} or the middle button moves around the picture`);
        }
        return;
      }
      d.moved = true;
      move({ ...d.v0, x: d.v0.x + dx, y: d.v0.y + dy });
      updateHover(p);
    } else if (d.kind === "measure") {
      let b = picPt(p);
      if (e.shiftKey) {
        // Lock to 0/45/90°.
        const ang = Math.atan2(b.y - d.a.y, b.x - d.a.x);
        const snap = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(b.x - d.a.x, b.y - d.a.y);
        b = { x: d.a.x + Math.cos(snap) * len, y: d.a.y + Math.sin(snap) * len };
      }
      setMeasureLine({ a: d.a, b });
    } else if (d.kind === "wipe") {
      setWipe(Math.min(1, Math.max(0, p.x / Math.max(1, stage.w))));
    } else if (d.kind === "host") {
      props.pointer?.move(picPt(p), e);
    } else if (d.kind === "frames") {
      if (d.vertical) return;
      if (!d.moved) {
        const dx0 = e.clientX - d.x0;
        const dy0 = e.clientY - d.y0;
        if (Math.hypot(dx0, dy0) < 5) return;
        // Mostly up or down: not a frame drag, and not a tap either.
        if (Math.abs(dy0) > Math.abs(dx0)) {
          d.vertical = true;
          return;
        }
        // Count from here, so the few px it took to start never step frames.
        d.moved = true;
        d.x0 = e.clientX;
      }
      props.frameGestures?.drag(e.clientX - d.x0, e.shiftKey, "move");
    }
  };

  /** A drag the system took away (touch takeover, capture lost): it ends, a frame drag tells the host. */
  const endDragQuietly = (e: React.PointerEvent) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (d?.kind === "frames" && d.moved) props.frameGestures?.drag(e.clientX - d.x0, false, "end");
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    const p = stagePt(e);
    if (d.kind === "zoom" && !d.moved && d.byZ) {
      // Z+click zooms in at that point, Z+Alt+click out (Photoshop).
      move(zoomAt(viewRef.current, d.at, e.altKey ? 0.5 : 2, dpr, fitView(content, stage).scale / 4));
    } else if (d.kind === "frames" && (d.moved || d.vertical)) {
      if (d.moved) props.frameGestures?.drag(e.clientX - d.x0, e.shiftKey, "end");
    } else if (((d.kind === "pan" && d.tap) || d.kind === "zoom" || d.kind === "frames") && !d.moved) {
      if (inspector && hover?.rgba) {
        const h = hex(hover.rgba[0], hover.rgba[1], hover.rgba[2]);
        void copyText(h);
        setPicked((l) => [h, ...l.filter((x) => x !== h)].slice(0, 10));
        say(`Copied ${h}`);
      } else props.onTap?.();
    } else if (d.kind === "host") {
      props.pointer?.up(picPt(p), e);
    }
  };

  /** The crop box changed: live while dragging (one undo step per drag), or a step at once. */
  const cropStart = useRef<Snap | null>(null);
  const cropChange = (r: Rect | null, phase: CropPhase) => {
    if (phase === "start") {
      cropStart.current = snapNow();
      return;
    }
    if (phase === "once") remember(false, "Crop");
    applySettings({ ...settingsRef.current, crop: r ? clampCrop(r, natural) : null });
    if (phase === "end") {
      const prev = cropStart.current;
      cropStart.current = null;
      if (prev) queueMicrotask(() => {
        const next = snapNow();
        if (prev.s.crop !== next.s.crop) hist.record(prev, next, "Crop", { noGroup: true });
      });
    }
  };

  // After a crop, fit the new content.
  useEffect(() => {
    if (!userMoved.current && stage.w > 0 && content.w > 0) setView(home(content, stage));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.crop]);

  // Wheel: zoom at the cursor; Ctrl = frame scrub; Alt = turn. Non-passive.
  const wheelRef = useRef<(e: WheelEvent) => void>(() => undefined);
  const notches = useRef(wheelNotches());
  wheelRef.current = (e: WheelEvent) => {
    if ((e.target as HTMLElement | null)?.closest?.("[data-viewer-ui]")) return;
    e.preventDefault();
    const p = stagePt(e);
    // See wheel.ts: on a paused clip the plain wheel steps frames (while not zoomed) and Ctrl+wheel always zooms.
    // Hand mode: the wheel only zooms (Ctrl+wheel is a touchpad pinch there); Alt still turns.
    const act = handOn ? (e.altKey ? "turn" : "zoom") : wheelAction({ video: !!video, framesMode: !!props.frameGestures?.on("wheel"), fitted: !userMoved.current, ctrl: e.ctrlKey, alt: e.altKey });
    if (act === "frames") {
      // Shift+wheel arrives as a sideways scroll on Windows; a touchpad's small deltas add up to whole steps.
      const n = notches.current(e.deltaY || e.deltaX, e.deltaMode);
      if (n) step(n * (e.shiftKey ? 10 : 1) * (props.frameGestures?.wheelSign?.() ?? 1));
      return;
    }
    if (act === "turn") {
      const v = rotateBy(viewRef.current, (e.deltaY > 0 ? 1 : -1) * (e.shiftKey ? 1 : 5), p);
      move({ ...v, rot: snapAngle(v.rot, 0.5) });
      return;
    }
    move(zoomAt(viewRef.current, p, wheelFactor(e.deltaY, e.deltaMode), dpr, fitView(content, stage).scale / 4));
    if (handOn) flashZoom();
    updateHover(p);
  };
  // On the root (which never changes): the stage below it may be re-made, and a host may send a
  // wheel event to the viewer's element (the snip's drawing layer does).
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const h = (e: WheelEvent) => {
      if (!wrapRef.current?.contains(e.target as Node) && e.target !== el) return;
      wheelRef.current(e);
    };
    el.addEventListener("wheel", h, { passive: false });
    return () => el.removeEventListener("wheel", h);
  }, []);

  // ---------------------------------------------------------------- keys
  // On the app's shortcut registry (scope "viewer"): rebindable in
  // Settings, listed in the cheat sheet, never while typing.
  const toggleVideo = () => {
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };
  const cycleGrid = () => {
    const order: GridSpec["kind"][] = ["off", "thirds", "custom"];
    const cur = settingsRef.current.grid;
    patch({ grid: { ...cur, kind: order[(order.indexOf(cur.kind) + 1) % 3] } });
  };
  const cycleCompare = () => {
    if (!compareWith) return takeCompareFromFrame();
    const order: CompareMode[] = ["off", "wipe", "diff", "side"];
    setCompare(order[(order.indexOf(compare) + 1) % order.length]);
  };
  const toggleHand = () => {
    const on = !handOn;
    storeHand(on);
    flashZoom();
  };
  const hasVideo = () => !!video;
  const shortcuts: Shortcut[] = [
    { ...vk("fit"), run: fit },
    { ...vk("actual"), run: zoom100 },
    { ...vk("fill"), run: fill },
    { ...vk("hand"), run: toggleHand, when: () => handAllowed },
    { ...vk("zoom-in"), run: () => zoomBy(1.5) },
    { ...vk("zoom-out"), run: () => zoomBy(1 / 1.5) },
    { ...vk("turn-right"), run: () => turn(90) },
    { ...vk("turn-left"), run: () => turn(-90) },
    { ...vk("turn-right-15"), run: () => turn(15) },
    { ...vk("turn-left-15"), run: () => turn(-15) },
    { ...vk("mirror"), run: mirror },
    { ...vk("flip"), run: flipVert },
    { ...vk("value"), run: () => patch({ mono: !settingsRef.current.mono }) },
    { ...vk("grid"), run: cycleGrid },
    {
      ...vk("picker"),
      run: () => {
        setInspector((v) => !v);
        setMeasuring(false);
      },
    },
    { ...vk("crop"), run: () => (props.onCropRequest ? props.onCropRequest() : setCropping((c) => !c)) },
    {
      ...vk("measure"),
      run: () => {
        setMeasuring((v) => !v);
        setMeasureLine(null);
        setInspector(false);
      },
    },
    { ...vk("compare"), run: cycleCompare },
    { ...vk("colour"), run: () => setPop((p) => (p === "colour" ? null : "colour")) },
    { ...vk("copy"), run: () => void copyFrame(), when: () => exportKeys && !window.getSelection()?.toString() },
    { ...vk("save"), run: () => void saveFrame(), when: () => exportKeys },
    { ...vk("reset"), run: resetAll },
    { ...vk("undo"), run: () => void undoStep(), when: () => undoOn && hist.canUndo },
    { ...vk("redo"), run: () => void redoStep(), when: () => undoOn && hist.canRedo },
    { ...vk("play"), when: hasVideo, run: () => (setSpeed(1), toggleVideo()) },
    { ...vk("slower"), when: hasVideo, run: () => setSpeed(nextSpeed(settingsRef.current.speed, -1)) },
    // L on a paused clip starts it going forward (as in an editor); on a playing one it steps the speed up.
    { ...vk("faster"), when: hasVideo, run: () => (video?.paused ? (setSpeed(Math.max(1, settingsRef.current.speed)), toggleVideo()) : setSpeed(nextSpeed(settingsRef.current.speed, 1))) },
    { ...vk("frame-back"), when: hasVideo, run: () => step(-1) },
    { ...vk("frame-on"), when: hasVideo, run: () => step(1) },
    { ...vk("frame-back-10"), when: hasVideo, run: () => step(-10) },
    { ...vk("frame-on-10"), when: hasVideo, run: () => step(10) },
    { ...vk("loop"), when: hasVideo, run: () => patch({ loopAll: !settingsRef.current.loopAll }) },
    { ...vk("loop-a"), when: hasVideo, run: () => void markA() },
    { ...vk("loop-b"), when: hasVideo, run: () => void markB() },
    { ...vk("loop-clear"), when: hasVideo, run: () => patch({ ab: { a: null, b: null } }) },
    { ...vk("onion"), when: hasVideo, run: () => patch({ onion: ((settingsRef.current.onion + 1) % 3) as 0 | 1 | 2 }) },
  ];
  // The mouse gestures, for the cheat sheet (never matched to keys).
  const gestures: Shortcut[] = VIEWER_GESTURES.filter((g) => leftPans || !g.leftDrag).map(({ id, keys, label }) => ({ id, keys, label, group: "Mouse", mouse: true, run: () => undefined }));
  const keysWhenRef = useRef(props.keysWhen);
  keysWhenRef.current = props.keysWhen;
  const gated = shortcuts
    .filter((x) => !props.skipKeys?.includes(x.id as string))
    .map((x) => ({ ...x, when: () => (keysWhenRef.current?.() ?? true) && (x.when ? x.when() : true) }));
  useShortcuts("viewer", [...gated, ...gestures], keys);
  // Tooltips follow rebinding.
  const [, setKeysVersion] = useState(0);
  useEffect(() => onShortcutsChange(() => setKeysVersion((n) => n + 1)), []);
  const tip = (id: string, label: string) => {
    const sc = shortcuts.find((x) => x.id === id);
    const first = sc && keys && !props.skipKeys?.includes(id) ? splitKeys(effectiveKeys("viewer", sc))[0] : undefined;
    return first ? `${label} (${first})` : label;
  };

  // Space plays / pauses (with `spacePlays`); it is never held for panning.
  // Ctrl+V while comparing loads picture B.
  useEffect(() => {
    if (!keys) return;
    const down = (e: KeyboardEvent) => {
      if (keysWhenRef.current && !keysWhenRef.current(e)) return;
      if (e.code === "KeyZ" && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target) && !zRef.current) {
        zRef.current = true;
        setZHeld(true);
      }
      if (e.code !== "Space" || isTyping(e.target) || !spacePlays || !video || controlKeepsKey(e)) return;
      e.preventDefault();
      if (e.repeat) return;
      if (video.paused) void video.play().catch(() => undefined);
      else video.pause();
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "KeyZ" && zRef.current) {
        zRef.current = false;
        setZHeld(false);
      }
      if (e.code === "Space" && spacePlays && video && !isTyping(e.target) && !controlKeepsKey(e)) e.preventDefault();
    };
    const blur = () => {
      zRef.current = false;
      setZHeld(false);
    };
    const paste = (e: ClipboardEvent) => {
      if (compare === "off") return;
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith("image/"));
      const f = item?.getAsFile();
      if (f) {
        e.preventDefault();
        loadCompareFile(f);
      }
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    window.addEventListener("paste", paste);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
      window.removeEventListener("paste", paste);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, compare, spacePlays, video]);

  // ---------------------------------------------------------------- render
  const pct = Math.round(zoomPercent(view, dpr));
  const pictureFilter = cssFilter(settings);
  const atHome = stage.w > 0 && content.w > 0 && sameView(view, home(content, stage));
  // Outside the picture the bar keeps its row (the picture never jumps).
  const showBar = bar === "show" || (bar === "auto" && (barLayout === "outside" || inside || overBar || pop !== null));
  const s = settings;
  const fmtPct = (v: number) => `${Math.round(v * 100)}%`;
  const total = video && video.duration ? Math.max(1, Math.round(video.duration * fps)) : 0;
  const portal = !!props.barTarget && bar !== "none";
  const outside = barLayout === "outside" && bar !== "none" && !portal;
  const rowBar = outside || portal;
  // One row of tools: what does not fit hides behind ⋯ (opened, the row wraps instead).
  const toolsRow = useRef<HTMLDivElement>(null);
  const [toolsMore, setToolsMore] = useState<"none" | "some" | "open">("none");
  useLayoutEffect(() => {
    const row = toolsRow.current;
    const host = row?.parentElement;
    if (!row || !host) return;
    const fit = () => {
      const kids = Array.from(row.children).filter((k) => !(k as HTMLElement).dataset.more) as HTMLElement[];
      kids.forEach((k) => (k.style.display = ""));
      if (toolsMore === "open") return;
      const limit = host.clientWidth - 2;
      if (row.scrollWidth <= limit + 1) {
        if (toolsMore !== "none") setToolsMore("none");
        return;
      }
      let i = 0;
      while (i < kids.length && kids[i].offsetLeft + kids[i].offsetWidth <= limit - 34) i++;
      for (let j = i; j < kids.length; j++) kids[j].style.display = "none";
      if (toolsMore !== "some") setToolsMore("some");
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(host);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolsMore, showBar, !!video, compare, inspector, cropping, measuring, props.extra]);
  const swatches =
    picked.length > 0 && inspector ? (
      <div data-viewer-ui className={cn("z-20 flex gap-1 rounded-lg border border-white/10 bg-[#14161c]/85 p-1", rowBar ? "w-fit" : "absolute bottom-2 left-2")} onPointerDown={(e) => e.stopPropagation()}>
        {picked.map((h) => (
          <button
            key={h}
            type="button"
            title={`${h}: click to copy again`}
            onClick={() => {
              void copyText(h);
              say(`Copied ${h}`);
            }}
            className="h-5 w-5 rounded border border-white/30"
            style={{ background: h }}
          />
        ))}
      </div>
    ) : null;
  const hint = null;
  const barEl =
    bar !== "none" ? (
        <div
          data-viewer-ui
          onPointerEnter={() => setOverBar(true)}
          onPointerLeave={() => setOverBar(false)}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className={cn(
            rowBar
              ? cn("relative z-20 flex shrink-0 flex-col gap-1 bg-[#101217] px-1.5 py-1", barPlace === "top" ? "border-b border-white/10" : "border-t border-white/10")
              : cn("absolute z-20 flex flex-col gap-1 transition-opacity duration-150", props.barBox ? "" : cn("left-2 right-2", barPlace === "top" ? "top-2" : "bottom-2")),
            // Menus open upwards from a bar at the bottom.
            barPlace === "bottom" && "[&_.viewer-pop]:bottom-full [&_.viewer-pop]:mb-1 [&_.viewer-pop]:mt-0",
            showBar ? "opacity-100" : "pointer-events-none opacity-0",
          )}
          style={
            !rowBar && props.barBox
              ? barPlace === "top"
                ? { left: props.barBox.x + 8, width: props.barBox.w - 16, top: props.barBox.y + 8 }
                : { left: props.barBox.x + 8, width: props.barBox.w - 16, top: props.barBox.y + props.barBox.h - 8, transform: "translateY(-100%)" }
              : undefined
          }
        >
          <div
            ref={toolsRow}
            className={cn("relative flex w-fit max-w-full items-center gap-0.5 rounded-lg border border-white/10 bg-[#14161c]/85 p-0.5 text-white shadow-lg backdrop-blur", toolsMore === "open" ? "flex-wrap" : "flex-nowrap")}
            data-testid="viewer-tools-row"
          >
            <div className="relative">
              <Btn wide title="Zoom: Z+drag at the cursor (or Ctrl+wheel). Click for presets, + and −" onClick={() => setPop(pop === "zoom" ? null : "zoom")}>
                <span className="w-11 font-mono">{pct}%</span>
              </Btn>
              <Pop open={pop === "zoom"} onClose={() => setPop(null)} className="min-w-[300px]">
                <div className="mb-1.5 flex items-center gap-1">
                  <Chip onClick={() => zoomBy(1 / 1.5)} title={tip("zoom-out", "Zoom out")}>
                    −
                  </Chip>
                  <span className="min-w-[24px]" />
                  <Chip onClick={() => zoomBy(1.5)} title={tip("zoom-in", "Zoom in")}>
                    +
                  </Chip>
                </div>
                <Slider
                  label="Zoom"
                  reset={100}
                  value={pct}
                  min={2}
                  max={6400}
                  step={1}
                  curve={3}
                  unit="%"
                  fmt={(v) => `${Math.round(v)}%`}
                  onChange={(v) => move(zoomAt(viewRef.current, centre(), v / 100 / dpr / viewRef.current.scale, dpr))}
                  title="Drag to zoom (Shift: fine). Double-click: 100 %. Right-click: type a value"
                />
                <div className="mt-1 flex flex-wrap gap-1">
                  {[25, 50, 100, 200, 400, 800, 1600, 3200, 6400].map((z) => (
                    <Chip key={z} on={pct === z} onClick={() => move(zoomAt(viewRef.current, centre(), z / 100 / dpr / viewRef.current.scale, dpr))}>
                      {z}%
                    </Chip>
                  ))}
                </div>
              </Pop>
            </div>
            <Btn title={tip("fit", "Fit the whole picture")} on={atHome} onClick={fit}>
              <Icon d={I.fit} />
            </Btn>
            <Btn wide title={tip("actual", "100 %: the picture at its own size")} on={pct === 100} onClick={zoom100}>
              1:1
            </Btn>
            <Btn title={tip("fill", "Fill the view")} onClick={fill}>
              <Icon d={I.fill} />
            </Btn>
            {handAllowed && (
              <Btn title={tip("hand", "Hand: the wheel zooms at the pointer and a drag moves the picture, no Ctrl or Alt")} on={handOn} onClick={toggleHand} testid="viewer-hand">
                <Icon d={I.hand} />
              </Btn>
            )}
            <Sep />
            <Btn title={tip("turn-left", "Turn left 90°")} onClick={() => turn(-90)}>
              <Icon d={I.rotL} />
            </Btn>
            <Btn title={tip("turn-right", "Turn right 90°")} onClick={() => turn(90)}>
              <Icon d={I.rotR} />
            </Btn>
            <div className="relative">
              <Btn title="Turn freely (Alt+wheel; Shift+Alt+wheel for 1°)" on={view.rot % 90 !== 0} onClick={() => setPop(pop === "rotate" ? null : "rotate")}>
                <Icon d={I.free} />
              </Btn>
              <Pop open={pop === "rotate"} onClose={() => setPop(null)}>
                <Slider label="Angle" reset={0} value={view.rot} min={-180} max={180} step={0.5} unit="°" fmt={(v) => `${v}°`} onChange={(v) => move({ ...viewRef.current, rot: v })} />
                <div className="mt-1 flex gap-1">
                  <Chip onClick={() => turn(-15)} title={tip("turn-left-15", "Turn left 15°")}>
                    ↺ 15°
                  </Chip>
                  <Chip onClick={() => turn(15)} title={tip("turn-right-15", "Turn right 15°")}>
                    ↻ 15°
                  </Chip>
                </div>
                <div className="mt-1 flex gap-1">
                  {[-90, -45, -15, 0, 15, 45, 90].map((a) => (
                    <Chip key={a} on={view.rot === a} onClick={() => move({ ...viewRef.current, rot: a })}>
                      {a}°
                    </Chip>
                  ))}
                </div>
              </Pop>
            </div>
            <Btn title={tip("mirror", "Mirror left↔right: an artist's mirror check")} on={view.flipH} onClick={mirror}>
              <Icon d={I.mirror} />
            </Btn>
            <Btn title={tip("flip", "Flip upside down")} on={view.flipV} onClick={flipVert}>
              <Icon d={I.flipV} />
            </Btn>
            <Sep />
            <Btn title={tip("value", "Value check: show only light and dark")} on={s.mono} onClick={() => patch({ mono: !s.mono })}>
              <Icon d={I.value} />
            </Btn>
            <div className="relative">
              <Btn title={tip("grid", "Grid: thirds or your own")} on={s.grid.kind !== "off"} onClick={() => setPop(pop === "grid" ? null : "grid")}>
                <Icon d={I.grid} />
              </Btn>
              <Pop open={pop === "grid"} onClose={() => setPop(null)} className="min-w-[250px]">
                <div className="mb-1.5 flex gap-1">
                  {(["off", "thirds", "custom"] as const).map((k) => (
                    <Chip key={k} on={s.grid.kind === k} onClick={() => patch({ grid: { ...s.grid, kind: k } })}>
                      {k === "off" ? "Off" : k === "thirds" ? "Thirds" : "Custom"}
                    </Chip>
                  ))}
                </div>
                {s.grid.kind === "custom" && (
                  <>
                    <Slider label="Columns" reset={4} value={s.grid.cols} min={1} max={32} step={1} onChange={(v) => patch({ grid: { ...s.grid, cols: v, ...(gridLink ? { rows: v } : {}) } })} />
                    <Slider label="Rows" reset={4} value={s.grid.rows} min={1} max={32} step={1} onChange={(v) => patch({ grid: { ...s.grid, rows: v, ...(gridLink ? { cols: v } : {}) } })} />
                    <div className="flex justify-end pb-0.5">
                      <Chip on={gridLink} onClick={() => setGridLink((l) => !l)} title="Columns and rows move together">
                        Link
                      </Chip>
                    </div>
                  </>
                )}
                <Slider label="Opacity" reset={0.7} value={s.grid.opacity} min={0.1} max={1} step={0.05} scale={100} unit="%" fmt={fmtPct} onChange={(v) => patch({ grid: { ...s.grid, opacity: v } })} />
                <div className="mt-1 flex items-center gap-2">
                  <span className="w-[74px] text-white/65">Colour</span>
                  {["#00e5ff", "#ff3b6b", "#ffd60a", "#7cff6b", "#ffffff", "#000000"].map((c) => (
                    <button
                      key={c}
                      type="button"
                      title={c}
                      onClick={() => patch({ grid: { ...s.grid, color: c } })}
                      className={cn("h-4 w-4 rounded-full border", s.grid.color === c ? "border-white" : "border-white/25")}
                      style={{ background: c }}
                    />
                  ))}
                  <ColorField onDark aria-label="Grid colour" value={s.grid.color} onChange={(c) => patch({ grid: { ...s.grid, color: c } })} className="h-4 w-5 shrink-0 rounded border border-white/25" />
                </div>
                <label className="mt-1.5 flex items-center gap-2 text-white/75">
                  <input type="checkbox" checked={s.grid.diagonals} onChange={(e) => patch({ grid: { ...s.grid, diagonals: e.target.checked } })} />
                  Diagonals
                </label>
              </Pop>
            </div>
            <Btn
              title={tip("picker", "Colour picker: hover for x, y and colour; click copies the hex")}
              on={inspector}
              onClick={() => {
                setInspector(!inspector);
                setMeasuring(false);
              }}
            >
              <Icon d={I.picker} />
            </Btn>
            <Btn
              title={tip("measure", "Measure: drag a line for its length and angle in px; Shift locks to 45°")}
              on={measuring}
              onClick={() => {
                setMeasuring(!measuring);
                setMeasureLine(null);
                setInspector(false);
              }}
            >
              <Icon d={I.measure} />
            </Btn>
            <Btn title={tip("crop", s.crop ? "Crop: drag a new box, or right-click to remove the crop" : "Crop: drag a box over the part to keep")} on={cropping || !!s.crop} onClick={() => (props.onCropRequest ? props.onCropRequest() : setCropping(!cropping))}>
              <span onContextMenu={(e) => (e.preventDefault(), patch({ crop: null }))}>
                <Icon d={I.crop} />
              </span>
            </Btn>
            <div className="relative">
              <Btn title={tip("compare", "Compare two pictures: wipe, difference or side by side")} on={compare !== "off" && !!compareWith} onClick={() => setPop(pop === "compare" ? null : "compare")}>
                <Icon d={I.compare} />
              </Btn>
              <Pop open={pop === "compare"} onClose={() => setPop(null)} className="min-w-[260px]">
                <div className="mb-1 text-white/60">Picture B</div>
                <div className="flex flex-wrap gap-1">
                  <Chip onClick={takeCompareFromFrame} title={tip("compare", "Use what is shown now as B")}>
                    This frame
                  </Chip>
                  <Chip onClick={() => fileInput.current?.click()} title="Pick a picture file as B">
                    A file…
                  </Chip>
                  <Chip
                    title="Paste a picture as B (or press Ctrl+V while comparing)"
                    onClick={() =>
                      void navigator.clipboard
                        ?.read?.()
                        .then(async (items) => {
                          for (const it of items) {
                            const t = it.types.find((x) => x.startsWith("image/"));
                            if (t) return loadCompareFile(await it.getType(t));
                          }
                          say("No picture on the clipboard");
                        })
                        .catch(() => say("Press Ctrl+V to paste a picture"))
                    }
                  >
                    Clipboard
                  </Chip>
                </div>
                <div className="mb-1 mt-2 text-white/60">Show</div>
                <div className="flex flex-wrap gap-1">
                  {(["off", "wipe", "diff", "side"] as const).map((m) => (
                    <Chip key={m} on={compare === m} onClick={() => setCompare(m)}>
                      {m === "off" ? "Off" : m === "wipe" ? "Wipe" : m === "diff" ? "Difference" : "Side by side"}
                    </Chip>
                  ))}
                </div>
                {compare === "wipe" && <Slider label="Wipe" reset={0.5} value={wipe} min={0} max={1} step={0.01} scale={100} unit="%" fmt={fmtPct} onChange={setWipe} title="Or drag the line on the picture" />}
                {!compareWith && compare !== "off" && <div className="mt-1.5 text-amber-300/90">Pick a picture B first.</div>}
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) loadCompareFile(f);
                    e.target.value = "";
                  }}
                />
              </Pop>
            </div>
            <div className="relative">
              <Btn title={tip("colour", "Colour: brightness, contrast, saturation, gamma, sharpness, hue, invert, tint")} on={!isNeutral(s.adjust)} onClick={() => setPop(pop === "colour" ? null : "colour")}>
                <Icon d={I.colour} />
              </Btn>
              <Pop open={pop === "colour"} onClose={() => setPop(null)} className="min-w-[270px]">
                <AdjustPanel value={s.adjust} onChange={(adjust) => patch({ adjust })} />
                <Histogram source={() => sourceRef.current} filter={pictureFilter} playing={!!video && !video.paused} version={`${playing ? 0 : time}:${version}`} />
              </Pop>
            </div>
            <Sep />
            <Btn title={exportKeys ? tip("copy", "Copy this frame as a picture") : "Copy this frame as a picture"} onClick={() => void copyFrame()}>
              <Icon d={I.copy} />
            </Btn>
            <Btn title={exportKeys ? tip("save", "Save this frame as a lossless PNG in the Screenshots folder") : "Save this frame as a lossless PNG"} onClick={() => void saveFrame()}>
              <Icon d={I.save} />
            </Btn>
            <Btn title={tip("undo", "Undo")} disabled={!hist.canUndo} onClick={() => void undoStep()}>
              <Icon d={I.undo} />
            </Btn>
            <Btn title={tip("redo", "Redo")} disabled={!hist.canRedo} onClick={() => void redoStep()}>
              <Icon d={I.redo} />
            </Btn>
            <Btn title={tip("reset", "Reset zoom, turn, flip, colour and crop")} onClick={resetAll}>
              <Icon d={I.reset} />
            </Btn>
            {props.extra}
            <div className="relative">
              <Btn title="All shortcuts" on={pop === "help"} onClick={() => setPop(pop === "help" ? null : "help")}>
                <Icon d={I.help} />
              </Btn>
              <Pop open={pop === "help"} onClose={() => setPop(null)} className="right-0 min-w-[300px]">
                <Help video={!!video} list={keys ? shortcuts : []} frames={!!props.frameGestures} />
              </Pop>
            </div>
            {toolsMore !== "none" && (
              // The tools that do not fit one row wait behind ⋯ (a second row only when asked for).
              <span data-more="1" className="shrink-0" data-testid="viewer-tools-more">
                <Btn title={toolsMore === "open" ? "Fewer tools (one row)" : "More tools"} on={toolsMore === "open"} onClick={() => setToolsMore((m) => (m === "open" ? "some" : "open"))}>
                  <span className="w-4 text-center font-bold leading-none">{toolsMore === "open" ? "‹" : "⋯"}</span>
                </Btn>
              </span>
            )}
          </div>

          {video && videoBar && (
            <div className="flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-white/10 bg-[#14161c]/85 p-0.5 text-white shadow-lg backdrop-blur">
              <Btn title={tip("play", video.paused ? "Play at normal speed" : "Pause")} onClick={() => (setSpeed(1), toggleVideo())}>
                <Icon d={video.paused ? "M5 3l8 5-8 5z" : "M5 3h2v10H5zM9 3h2v10H9z"} />
              </Btn>
              <Btn title={tip("frame-back-10", "Back 10 frames")} onClick={() => step(-10)} hold={holds.current[-10]}>
                <Icon d={I.prev10} />
              </Btn>
              <Btn title={tip("frame-back", "Back one frame") + " · Ctrl+wheel scrubs"} onClick={() => step(-1)} hold={holds.current[-1]}>
                <Icon d={I.prev} />
              </Btn>
              <span className="px-1 font-mono text-[10px] text-white/75" title="Frame number">
                {frameIndex(time, fps)}
                {total ? ` / ${total}` : ""}
              </span>
              <Btn title={tip("frame-on", "Forward one frame")} onClick={() => step(1)} hold={holds.current[1]}>
                <Icon d={I.next} />
              </Btn>
              <Btn title={tip("frame-on-10", "Forward 10 frames")} onClick={() => step(10)} hold={holds.current[10]}>
                <Icon d={I.next10} />
              </Btn>
              <Sep />
              <Btn title={tip("slower", "Slower")} onClick={() => setSpeed(nextSpeed(s.speed, -1))}>
                −
              </Btn>
              <Btn wide title="Speed; click for normal" on={s.speed !== 1} onClick={() => setSpeed(1)}>
                <span className="font-mono">{s.speed}×</span>
              </Btn>
              <Btn title={tip("faster", "Faster")} onClick={() => setSpeed(nextSpeed(s.speed, 1))}>
                +
              </Btn>
              <Sep />
              <Btn title={tip("loop", "Loop the whole clip")} on={s.loopAll} onClick={() => patch({ loopAll: !s.loopAll })}>
                <Icon d={I.loop} />
              </Btn>
              <Btn wide title={tip("loop-a", "Loop from here: set A")} on={s.ab.a !== null} onClick={markA}>
                A{s.ab.a !== null ? ` ${s.ab.a.toFixed(2)}` : ""}
              </Btn>
              <Btn wide title={tip("loop-b", "Loop to here: set B")} on={s.ab.b !== null} onClick={markB}>
                B{s.ab.b !== null ? ` ${s.ab.b.toFixed(2)}` : ""}
              </Btn>
              {(s.ab.a !== null || s.ab.b !== null) && (
                <Btn title={tip("loop-clear", "Clear the A–B loop")} onClick={() => patch({ ab: { a: null, b: null } })}>
                  ✕
                </Btn>
              )}
              <Sep />
              <Btn wide title={tip("onion", "Onion skin: ghost the frames before (red) and after (green) while paused")} on={s.onion > 0} onClick={() => patch({ onion: ((s.onion + 1) % 3) as 0 | 1 | 2 })}>
                <Icon d={I.onion} />
                {s.onion > 0 && <span className="ml-0.5 font-mono">{s.onion}</span>}
              </Btn>
            </div>
          )}
          {rowBar && swatches}
          {rowBar && hint}
        </div>
    ) : null;
  /** The right-click menu: the viewer's own actions, with the user's keys. */
  const ctxItems = (): PopMenuItem[] => {
    const row = (id: string, label: string, off?: boolean): PopMenuItem => {
      const sc = shortcuts.find((x) => x.id === id);
      const key = sc ? (splitKeys(effectiveKeys("viewer", sc))[0] ?? "") : "";
      return { label, key: key || undefined, run: () => sc?.run?.(), off: off || !sc };
    };
    const out: PopMenuItem[] = [row("fit", "Fit the whole picture"), row("actual", "100 %"), row("fill", "Fill the view"), row("zoom-in", "Zoom in"), row("zoom-out", "Zoom out"), "-", row("turn-right", "Turn right 90°"), row("mirror", "Mirror left to right"), row("flip", "Flip upside down")];
    if (exportKeys) out.push("-", row("copy", "Copy this frame as a picture"), row("save", "Save this frame as PNG"));
    out.push("-", row("reset", "Reset zoom, turn and colour"));
    return out;
  };
  const altHeld = useAltHeld(inside);
  const cursor = zHeld || dragRef.current?.kind === "zoom" ? "zoom-in" : dragRef.current?.kind === "pan" && dragRef.current.moved ? "grabbing" : altHeld ? "grab" : measuring || cropping || inspector || props.pointer ? "crosshair" : handOn ? "grab" : dragRef.current?.kind === "frames" || props.frameGestures?.on("drag") ? "ew-resize" : leftPans ? "grab" : "default";

  const stageEl = (
    <div
      ref={setWrap}
      className="relative min-h-0 w-full flex-1 touch-none select-none overflow-hidden"
      style={{ cursor }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={endDragQuietly}
      onLostPointerCapture={(e) => dragRef.current && dragRef.current.kind !== "host" && endDragQuietly(e)}
      onPointerEnter={() => setInside(true)}
      onPointerLeave={() => {
        setInside(false);
        setHover(null);
      }}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest("[data-viewer-ui]")) return;
        // Hand mode: a double-click on a zoomed or moved picture goes back to the fit (a fitted one: the host's own action).
        if (handOn && !measuring && !cropping && userMoved.current) {
          fit();
          flashZoom();
          return;
        }
        if (props.onDoubleClick) return props.onDoubleClick();
        if (props.pointer || measuring || cropping) return;
        const p = stagePt(e);
        if (pct < 99) move(zoomAt(viewRef.current, p, 1 / dpr / viewRef.current.scale, dpr));
        else fit();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if ((e.target as HTMLElement).closest("[data-viewer-ui]")) return;
        if (props.onContext) props.onContext({ x: e.clientX, y: e.clientY });
        else if (props.contextMenu) setCtxAt({ x: e.clientX, y: e.clientY });
      }}
      data-viewer
    >
      <div className="absolute inset-0" style={{ isolation: "isolate" }}>
        <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" style={{ filter: pictureFilter === "none" ? undefined : pictureFilter }} />
        <canvas
          ref={cmpRef}
          className="absolute inset-0 h-full w-full"
          style={{
            display: compareWith && (compare === "wipe" || compare === "diff") ? undefined : "none",
            filter: pictureFilter === "none" ? undefined : pictureFilter,
            mixBlendMode: compare === "diff" ? "difference" : undefined,
            clipPath: compare === "wipe" ? `inset(0 0 0 ${(wipe * 100).toFixed(2)}%)` : undefined,
          }}
        />
        <canvas ref={ovlRef} className="absolute inset-0 h-full w-full" />
      </div>
      {!rowBar && barEl}

      {inspector && hover && hover.rgba && (
        <PixelLabel x={hover.p.x + (s.crop?.x ?? 0)} y={hover.p.y + (s.crop?.y ?? 0)} rgba={hover.rgba} at={hover.at} stage={stage} />
      )}

      {!rowBar && swatches}

      {zoomFlash && stage.w > 0 && (
        <div data-testid="viewer-zoom-readout" className="pointer-events-none absolute right-2 top-2 z-30 rounded-md bg-black/60 px-2 py-0.5 font-mono text-[11px] text-white/90">
          {handOn ? `Hand · ${pct}%` : `Hand off · ${pct}%`}
        </div>
      )}
      {status && (
        <StatusPill onClose={() => setStatusMsg(null)} className="absolute bottom-2 left-1/2 z-30 -translate-x-1/2 text-[11px]">{status}</StatusPill>
      )}
      {!rowBar && hint}
      {ctxAt && (
        // The menu is in the viewer's React tree: keep its pointer events from starting a pan.
        <div data-viewer-ui style={{ display: "contents" }} onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onPointerMove={(e) => e.stopPropagation()}>
          <PopMenu at={ctxAt} label="Picture" items={ctxItems()} onClose={() => setCtxAt(null)} />
        </div>
      )}
      <EscCancel active={measuring} onCancel={() => (setMeasuring(false), setMeasureLine(null))} />
      {cropping && natural.w > 0 && (
        // The one crop tool (the picture editor's and the video editor's): the whole picture, the box over it.
        <div data-viewer-ui className="absolute inset-0 z-[40]" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
          <CropBox
            size={natural}
            value={settings.crop}
            title={video ? "Crop the video's view" : "Crop"}
            paint={(c) => {
              const src = sourceRef.current;
              if (src) c.getContext("2d")?.drawImage(src, 0, 0, c.width, c.height);
            }}
            subscribe={
              video
                ? (f) => {
                    video.addEventListener("seeked", f);
                    video.addEventListener("timeupdate", f);
                    return () => {
                      video.removeEventListener("seeked", f);
                      video.removeEventListener("timeupdate", f);
                    };
                  }
                : undefined
            }
            onChange={(r, phase) => cropChange(r, phase)}
            onDone={() => {
              userMoved.current = false;
              placed.current = true;
              setCropping(false);
            }}
            onCancel={() => setCropping(false)}
          />
        </div>
      )}
    </div>
  );
  // One tree for every bar: the stage is always the root's second child, so opening or closing a
  // bar never re-makes the canvases (a re-made canvas drew at the old size and was stretched).
  return (
    <div ref={rootRef} className={cn("relative flex h-full w-full flex-col overflow-hidden", props.className)} data-viewer-root>
      {outside && barPlace === "top" ? barEl : null}
      {stageEl}
      {outside && barPlace === "bottom" ? barEl : null}
      {portal ? createPortal(barEl, props.barTarget!) : null}
    </div>
  );
}

function EscCancel({ active, onCancel }: { active: boolean; onCancel: () => void }) {
  useEffect(() => {
    if (!active) return;
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, [active, onCancel]);
  return null;
}

function PixelLabel({ x, y, rgba, at, stage }: { x: number; y: number; rgba: [number, number, number, number]; at: Pt; stage: Size }) {
  const [r, g, b, a] = rgba;
  const h = hex(r, g, b);
  const [hh, ss, ll] = hsl(r, g, b);
  const left = at.x + 180 > stage.w ? at.x - 176 : at.x + 18;
  const top = at.y + 96 > stage.h ? at.y - 92 : at.y + 18;
  return (
    <div className="pointer-events-none absolute z-20 w-[160px] rounded-md border border-white/15 bg-black/85 p-1.5 font-mono text-[10px] leading-4 text-white shadow-xl" style={{ left, top }}>
      <div className="flex items-center gap-1.5">
        <span className="h-6 w-6 shrink-0 rounded border border-white/40" style={{ background: h }} />
        <div>
          <div className="text-[11px] font-semibold">{h}</div>
          <div className="text-white/70">
            x {x} · y {y}
          </div>
        </div>
      </div>
      <div className="mt-0.5 text-white/80">
        rgb({r}, {g}, {b}){a < 255 ? ` · a ${a}` : ""}
      </div>
      <div className="text-white/60">
        hsl({hh}, {ss}%, {ll}%) · value {Math.round((luma(r, g, b) / 255) * 100)}%
      </div>
      <div className="text-white/45">click copies the hex</div>
    </div>
  );
}

function AdjustPanel({ value, onChange }: { value: Adjust; onChange: (a: Adjust) => void }) {
  const set = (p: Partial<Adjust>) => onChange({ ...value, ...p });
  const pc = (v: number) => `${Math.round(v * 100)}%`;
  return (
    <div>
      <Slider label="Brightness" value={value.brightness} min={0} max={3} step={0.01} reset={1} scale={100} unit="%" fmt={pc} onChange={(v) => set({ brightness: v })} />
      <Slider label="Contrast" value={value.contrast} min={0} max={3} step={0.01} reset={1} scale={100} unit="%" fmt={pc} onChange={(v) => set({ contrast: v })} />
      <Slider label="Saturation" value={value.saturation} min={0} max={3} step={0.01} reset={1} scale={100} unit="%" fmt={pc} onChange={(v) => set({ saturation: v })} />
      <Slider label="Gamma" value={value.gamma} min={0.3} max={3} step={0.01} reset={1} fmt={(v) => v.toFixed(2)} title="Mid-tones: above 1 lifts dark scenes without washing out the highlights" onChange={(v) => set({ gamma: v })} />
      <Slider label="Sharpness" value={value.sharpness} min={0} max={1} step={0.01} reset={0} scale={100} unit="%" fmt={pc} onChange={(v) => set({ sharpness: v })} />
      <Slider label="Hue" value={value.hue} min={-180} max={180} step={1} reset={0} unit="°" fmt={(v) => `${v}°`} onChange={(v) => set({ hue: v })} />
      <Slider label="Grayscale" reset={0} value={value.grayscale} min={0} max={1} step={0.01} scale={100} unit="%" fmt={pc} onChange={(v) => set({ grayscale: v })} />
      <Slider label="Tint" reset={0} value={value.tintAmount} min={0} max={1} step={0.01} scale={100} unit="%" fmt={pc} onChange={(v) => set({ tintAmount: v })} />
      <div className="mt-1 flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-white/75">
          <input type="checkbox" checked={value.invert} onChange={(e) => set({ invert: e.target.checked })} />
          Invert
        </label>
        <label className="flex items-center gap-1.5 text-white/75" title="Tint colour">
          Tint
          <ColorField onDark aria-label="Tint colour" value={value.tint} onChange={(c) => set({ tint: c, tintAmount: value.tintAmount || 0.4 })} className="h-4 w-6 shrink-0 rounded border border-white/25" />
        </label>
        <button type="button" onClick={() => onChange(NO_ADJUST)} className="ml-auto rounded bg-white/10 px-2 py-0.5 hover:bg-white/20">
          Reset
        </button>
      </div>
      <div className="mt-1 text-[10px] text-white/45">Double-click a slider to centre it.</div>
    </div>
  );
}

function Help({ video, list, frames }: { video: boolean; list: Shortcut[]; frames?: boolean }) {
  const mouse: [string, string][] = [
    ["Wheel", "zoom at the cursor"],
    ["Ctrl / Z + drag", "zoom (right or down = closer)"],
    [`${PAN_HINT} · middle-drag`, "move around the picture (a plain drag never moves it)"],
    ["Right-click", "menu: fit, zoom, turn, copy the frame"],
    ["Alt+wheel", "turn freely (Shift: 1°)"],
    ["Double-click", "fit ↔ 100 %"],
  ];
  if (video && frames) mouse.push(["Wheel · Shift+drag", "paused and not zoomed: step frames (Ctrl+wheel zooms)"]);
  else if (video) mouse.push(["Ctrl+wheel", "scrub frames"]);
  const rows = list.filter((x) => video || x.group !== "Video").map((x) => [splitKeys(effectiveKeys("viewer", x)).join(" · "), x.label] as [string, string]);
  return (
    <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
      {[...mouse, ...rows.filter(([k]) => k)].map(([k, v]) => (
        <div key={k + v} className="contents">
          <span className="whitespace-nowrap font-mono text-[10px] text-white">{k}</span>
          <span className="text-white/65">{v}</span>
        </div>
      ))}
    </div>
  );
}
