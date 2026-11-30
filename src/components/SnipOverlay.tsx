import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CloseX } from "./Popup";
import { attachDismiss, fitInWindow } from "../lib/popupDismiss";
import ErrorCard from "./ErrorCard";
import { errSentence } from "../lib/errors";
import { escClearsField } from "../lib/focusTrap";
import SnipHub, { pinnedWidgets } from "./SnipHub";
import QuickSettings from "./QuickSettings";
import type { AppSettings } from "../lib/types";
import { lastshot, isTauri, showCurrentWindow } from "../lib/bridge";

/**
 * The app's settings, kept by the layer's page between opens (it lives as
 * long as the hidden window): an open shows at once, without asking for
 * them again.
 */
let settingsCache: AppSettings | null = null;
let settingsWatched = false;
function watchSettings(apply: (s: AppSettings) => void) {
  if (settingsWatched || !isTauri()) return;
  settingsWatched = true;
  void lastshot.onSettings((s) => {
    settingsCache = s;
    apply(s);
  });
}
import type { SnipCapture, SnipWindowRect } from "../lib/types";
import { cn } from "../utils/cn";
import { AREA_SIZES, HANDLES, dragRatio, lastAreaIn, monitorAt, monitorsOf, moveBox, pickBox, resizeBox, resizeBoxMods, sizeBox, type Handle } from "./snipGeo";
import SnipRuler from "./SnipRuler";
import { comboRest, modGestures } from "./snipMods";
import { effectiveKeys, splitKeys } from "../lib/shortcuts";
import { RULER_TOLERANCES, lineText, snapLine } from "./snipMeasure";
import { qrInfo } from "./snipQr";
import { COLOUR_FORMATS, colourText, hexOf, parseColour, linesLabel, OCR_DEFAULT, ocrLanguageMenu, ocrTable, ocrText, privateBoxes, WINDOWS_OCR_LANGUAGES, type ColourFormat } from "./snipText";
import Viewer, { type ViewerApi } from "../viewer/Viewer";
import { popOutCanvas } from "../popout/frames";
import { popOutLive, regionOf } from "../popout/live";
import { normAngle, viewForRect, type View } from "../viewer/math";
import AnnotationLayer, { type LayerView } from "../annotate/AnnotationLayer";
import { drawShape } from "../annotate/draw";
import StyleControls, { TOOLS } from "../annotate/StyleControls";
import { type Shape, type Style, type Tool, DEFAULT_STYLE, PALETTE, align, flip, moveBy, reorder, rotateBy, shapeId } from "../annotate/shapes";
import { cleanToolStyles } from "../annotate/toolStyle";
import { History } from "../timeline/history";
import { postToEditor } from "../editor/inbox";
import { SNIP_TOOL_KEYS, snipKeymap, type SnipActions } from "../editor/keys";
import { SNIP_KEYS, keyOfLabel, matchKey, toRegistry } from "../editor/keyTables";
import { setShortcutOverrides, type Shortcut as Reg } from "../lib/shortcuts";
import { useShortcuts } from "../lib/useShortcuts";
import { APP_SCOPE, ak } from "../lib/appKeys";
import ShortcutsOverlay from "./ShortcutsOverlay";
import { openPage } from "../lib/shell";
import { LIVE_CSS, startHubMouse } from "../lib/hubMouse";
import { addPoint, clampPts, cutOut, outlineBox, sameBox, usableOutline, type Box, type Pt } from "./snipFree";
import { onWhite, saveCanvasAs } from "../lib/snipSave";
import { overlaps, useFloatingBar } from "../lib/floatingBar";

/**
 * Full-screen snipping overlay. It runs in its own borderless window that
 * covers the snipped screens (by default every monitor at once) and shows a
 * frozen picture of them. The bar at the top of the screen the mouse was on
 * switches between Screenshot and Record.
 *
 * 1. Pick: drag a box (it may cross screens; Shift: a square, Ctrl: 16:9, Ctrl+Shift: 4:3), click a
 *    window, click the desktop or press F for the screen under the mouse,
 *    Shift+F for all, L for the last area. A magnifier with the pixel's
 *    colour follows the mouse (M). Or:
 *    - Text (T): drag a box, its text is copied (Windows' own OCR);
 *    - Colour (C): click anywhere, its colour is copied;
 *    - Draw (D): draw on the live screens (`present/PresentWindow.tsx`).
 * 2. Screenshot: the area keeps handles (and arrows move it, Ctrl+arrows
 *    size it, or type a size); mark it up with the shared annotation
 *    objects. Every object can be selected, moved, sized, turned and
 *    restyled; Ctrl+Z / Ctrl+Y. Enter / Ctrl+C copies, Ctrl+S saves (and
 *    copies), Ctrl+Shift+C copies the text in it. A QR code in the area
 *    shows its link.
 *    Record: Enter / Start recording records that area until stopped.
 * Esc cancels. F1 or ? lists every key.
 *
 * Opened by the "last area" or "window in front" hotkey, it snips that
 * area at once and closes without ever showing.
 *
 * All coordinates below are in the captured image's physical pixels; the page
 * scales them to CSS pixels only for display.
 */

type Mode = "shot" | "rec";
/** What a drag or click does before an area is picked: snip, copy text, pick a colour, measure, or a scrolling capture. */
type PickTool = "area" | "text" | "colour" | "ruler" | "scroll" | "free" | "live";
type Rect = { x: number; y: number; w: number; h: number };

const STYLE_KEY = "lastshot.snip.style";
const LAST_KEY = "lastshot.snip.last";
function loadStyle(): Style {
  try {
    const v = localStorage.getItem(STYLE_KEY);
    return v ? { ...DEFAULT_STYLE, ...(JSON.parse(v) as Partial<Style>) } : DEFAULT_STYLE;
  } catch {
    return DEFAULT_STYLE;
  }
}
/** What each drawing tool last used (ShareX, Greenshot): red arrows and a yellow highlighter stay that way. */
const TOOL_STYLE_KEY = "lastshot.snip.toolStyle";
const PER_TOOL: (keyof Style)[] = ["color", "fill", "width", "opacity", "size", "dash", "font", "stepFmt", "head", "double"];
/** The Dim chip nearest a stored value (a hand-set 0.4 still shows one). */
const nearestDim = (d: number) => ([0.25, 0.55, 0.8] as const).reduce((a, b) => (Math.abs(b - d) < Math.abs(a - d) ? b : a));
function readToolStyles(): Record<string, Partial<Style>> {
  try {
    return cleanToolStyles(JSON.parse(localStorage.getItem(TOOL_STYLE_KEY) ?? "{}"));
  } catch {
    return {};
  }
}

/** A remembered choice (magnifier, hints, …); private mode just forgets. */
function readPref(key: string, def: string): string {
  try {
    return localStorage.getItem(`lastshot.snip.${key}`) ?? def;
  } catch {
    return def;
  }
}
function writePref(key: string, v: string) {
  try {
    localStorage.setItem(`lastshot.snip.${key}`, v);
  } catch {
    /* a preference only */
  }
}
function readLast(): Rect | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) ?? "null") as Rect | null;
    return v && v.w > 0 && v.h > 0 ? v : null;
  } catch {
    return null;
  }
}

/** Snip keys for the drawing tools, as the user set them (B stays blur here; Shift+B pixelates). */
function keyOf(t: Tool): string | undefined {
  const label = SNIP_TOOL_KEYS.find((x) => x.tool === t)?.label;
  return (label && keyOfLabel("snip", SNIP_KEYS, label)) || undefined;
}
/** "Undo (Ctrl+Z)": a label with the snip key in effect. */
const tipOf = (text: string, label = text) => {
  const k = keyOfLabel("snip", SNIP_KEYS, label);
  return k ? `${text} (${k})` : text;
};
const keyText = (label: string) => keyOfLabel("snip", SNIP_KEYS, label);

/** The tools on the bar; the rest are under "More tools" (every key works). */
const MAIN_TOOLS: Tool[] = ["select", "text", "callout", "rect", "arrow", "pen", "highlight", "step", "blur", "redact"];
const MORE_TOOLS: Tool[] = TOOLS.map((t) => t.id).filter((t) => !MAIN_TOOLS.includes(t));

/** A stand-in picture so the overlay can be tried in a plain browser. */
function demoCapture(): SnipCapture {
  const w = Math.round(window.innerWidth * window.devicePixelRatio);
  const h = Math.round(window.innerHeight * window.devicePixelRatio);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#1d2340");
  grad.addColorStop(1, "#3a1d40");
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);
  g.fillStyle = "#e4e6ee";
  g.font = `${Math.round(28 * window.devicePixelRatio)}px sans-serif`;
  if (!isTauri()) g.fillText("Demo screen (browser preview)", 60, 90);
  g.fillStyle = "#2a2d37";
  g.fillRect(w * 0.1, h * 0.2, w * 0.45, h * 0.5);
  g.fillRect(w * 0.6, h * 0.3, w * 0.3, h * 0.4);
  return {
    image: c.toDataURL("image/png"),
    width: w,
    height: h,
    windows: [
      { x: Math.round(w * 0.6), y: Math.round(h * 0.3), w: Math.round(w * 0.3), h: Math.round(h * 0.4), title: "Small window" },
      { x: Math.round(w * 0.1), y: Math.round(h * 0.2), w: Math.round(w * 0.45), h: Math.round(h * 0.5), title: "Big window" },
    ],
  };
}

/** Pictures pasted into the snip (Ctrl+V), loaded before their object is made. */
const pastedPictures = new Map<string, HTMLImageElement>();
const PASTED_ENV = { image: (src: string) => pastedPictures.get(src) ?? null };

/** The selected part of the screen plus all objects, at full resolution. */
function render(g: CanvasRenderingContext2D, img: HTMLImageElement, sel: Rect, shapes: Shape[], skip: string | null) {
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.imageSmoothingEnabled = true;
  g.clearRect(0, 0, sel.w, sel.h);
  g.drawImage(img, sel.x, sel.y, sel.w, sel.h, 0, 0, sel.w, sel.h);
  for (const s of shapes) if (s.id !== skip && !s.hidden) drawShape(g, s, PASTED_ENV);
}

/** One pixel of the frozen picture. */
const pixelCanvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
function pixelAt(img: HTMLImageElement, x: number, y: number): [number, number, number] {
  if (!pixelCanvas) return [0, 0, 0];
  pixelCanvas.width = 1;
  pixelCanvas.height = 1;
  const g = pixelCanvas.getContext("2d", { willReadFrequently: true })!;
  g.clearRect(0, 0, 1, 1);
  g.drawImage(img, Math.floor(x), Math.floor(y), 1, 1, 0, 0, 1, 1);
  const d = g.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2]];
}

/** Opens a link from a QR code (web links only). */
function openLink(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  void window.__TAURI__?.core.invoke("plugin:opener|open_url", { url }).catch(() => undefined);
}

/**
 * The magnifier (ShareX / Snagit style): the pixels around the cursor,
 * enlarged with a pixel grid and the centre pixel outlined, plus its
 * position and colour.
 */
function Magnifier({ img, px, py, origin, at, big, fmt }: { img: HTMLImageElement; px: number; py: number; origin: [number, number]; at: { left: number; top: number }; big: boolean; fmt: ColourFormat }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const cells = big ? 17 : 15;
  const cell = big ? 10 : 9;
  const size = cells * cell;
  const [rgb, setRgb] = useState<[number, number, number]>([0, 0, 0]);
  useLayoutEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(size * dpr)) {
      c.width = Math.round(size * dpr);
      c.height = Math.round(size * dpr);
    }
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.imageSmoothingEnabled = false;
    g.fillStyle = "#000";
    g.fillRect(0, 0, size, size);
    // The source square, clipped to the picture (black outside it).
    const half = Math.floor(cells / 2);
    const sx = Math.floor(px) - half;
    const sy = Math.floor(py) - half;
    const x0 = Math.max(0, sx);
    const y0 = Math.max(0, sy);
    const x1 = Math.min(img.naturalWidth, sx + cells);
    const y1 = Math.min(img.naturalHeight, sy + cells);
    if (x1 > x0 && y1 > y0) g.drawImage(img, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * cell, (y0 - sy) * cell, (x1 - x0) * cell, (y1 - y0) * cell);
    g.strokeStyle = "rgba(255,255,255,0.10)";
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 1; i < cells; i++) {
      g.moveTo(i * cell + 0.5, 0);
      g.lineTo(i * cell + 0.5, size);
      g.moveTo(0, i * cell + 0.5);
      g.lineTo(size, i * cell + 0.5);
    }
    g.stroke();
    g.strokeStyle = "#000";
    g.strokeRect(half * cell - 0.5, half * cell - 0.5, cell + 1, cell + 1);
    g.strokeStyle = "#fff";
    g.strokeRect(half * cell + 0.5, half * cell + 0.5, cell - 1, cell - 1);
    setRgb(pixelAt(img, px, py));
  }, [img, px, py, cells, cell, size]);
  const hex = hexOf(...rgb);
  return (
    <div className="pointer-events-none absolute z-30 overflow-hidden rounded-lg border border-white/25 bg-[#14161c] shadow-2xl" style={at} data-testid="snip-magnifier">
      <canvas ref={ref} style={{ width: size, height: size, display: "block" }} />
      <div className="flex items-center gap-1.5 px-1.5 py-1 font-mono text-[10.5px] leading-tight text-white/85" style={{ width: size }}>
        <span className="h-3 w-3 shrink-0 rounded-sm border border-white/40" style={{ background: hex }} />
        <span className="min-w-0 flex-1 truncate">{fmt === "hex" ? hex : colourText(...rgb, fmt)}</span>
      </div>
      <div className="px-1.5 pb-1 font-mono text-[10px] text-white/55">
        {Math.floor(px) + origin[0]}, {Math.floor(py) + origin[1]}
      </div>
    </div>
  );
}

export default function SnipOverlay({ seq = 0 }: { seq?: number } = {}) {
  // The user's keys (Settings → Shortcuts → Snip).
  // The app's settings too: a recording's sound and countdown are on the
  // "Record this area" bar. Kept between opens; read once.
  const [appSettings, setAppSettings] = useState<AppSettings | null>(settingsCache);
  useEffect(() => {
    const apply = (s: AppSettings) => {
      if (lastshot.isTauri()) setShortcutOverrides(s.shortcuts);
      setAppSettings(s);
    };
    watchSettings((s) => setShortcutOverrides(s.shortcuts));
    if (settingsCache) return apply(settingsCache);
    void lastshot
      .getSettings()
      .then((s) => {
        settingsCache = s;
        apply(s);
      })
      .catch(() => undefined);
  }, []);
  const [capture, setCapture] = useState<SnipCapture | null>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  // A failure: what failed, the error, and how to try it again. Over a taken
  // picture it is a card on top (the area and the markup stay); with no
  // picture it is the whole layer.
  const [error, setError] = useState<{ title: string; err: unknown; retry?: () => void } | null>(null);
  const errorRef = useRef(error);
  errorRef.current = error;
  const [loadTry, setLoadTry] = useState(0);
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight });
  // Picking phase.
  const [hover, setHover] = useState<SnipWindowRect | null>(null);
  const [drag, setDrag] = useState<{ x1: number; y1: number; x2: number; y2: number; square: boolean | number; alt: boolean } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const prevPick = useRef<[number, number] | null>(null);
  /** Space is down: while a box is dragged it moves instead of growing (Photoshop, ShareX, Windows snipping); while marking up, a drag moves the area. */
  const spaceHeld = useRef(false);
  const [pick, setPick] = useState<PickTool>("area");
  const pickRef = useRef<PickTool>("area");
  pickRef.current = pick;
  // Freeform: the outline being drawn, and the finished one (image pixels) with the box it was drawn for.
  const [outline, setOutline] = useState<Pt[] | null>(null);
  const [lasso, setLasso] = useState<{ pts: Pt[]; box: Box } | null>(null);
  const outlineRef = useRef(outline);
  outlineRef.current = outline;
  // The ruler: how near a colour still counts as the same (RULER_TOLERANCES), and what a click copies.
  const [rulerTol, setRulerTol] = useState(1);
  const rulerText = useRef("");
  const onRulerText = useCallback((t: string) => {
    rulerText.current = t;
  }, []);
  /** Drawings would be lost by a scrolling capture: S once more starts it anyway. */
  const scrollArmed = useRef(0);
  const [cursor, setCursor] = useState<{ cx: number; cy: number; px: number; py: number } | null>(null);
  // The pixel inspector (magnifier with the colour) is off until asked for.
  const [mag, setMagState] = useState(() => readPref("magnifier", "0") === "1");
  /** How dark the frozen picture goes outside the box (a remembered choice; some like it light to read the screen). */
  const [dim, setDimState] = useState(() => {
    const v = Number(readPref("dim", "0.55"));
    return v >= 0.1 && v <= 0.9 ? v : 0.55;
  });
  const setDim = (v: number) => {
    setDimState(v);
    writePref("dim", String(v));
  };
  const [cross, setCrossState] = useState(() => readPref("crosshair", "0") === "1");
  const [hints, setHintsState] = useState(() => readPref("hints", "1") === "1");
  const [fmt, setFmtState] = useState<ColourFormat>(() => (COLOUR_FORMATS as string[]).includes(readPref("colourFormat", "hex")) ? (readPref("colourFormat", "hex") as ColourFormat) : "hex");
  // English unless the user picks another language (an old "mine" choice reads as English).
  const [lang, setLangState] = useState(() => readPref("ocrLang", OCR_DEFAULT) || OCR_DEFAULT);
  const [langs, setLangs] = useState<{ tag: string; name: string }[]>([]);
  const [addLang, setAddLang] = useState<{ tag: string; busy: boolean; err?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Editing phase.
  const [sel, setSel] = useState<Rect | null>(null);
  const selRef = useRef<Rect | null>(null);
  selRef.current = sel;
  // Select / move first, like Lightshot, ShareX and Snagit: a drag inside the area moves it; R, A, T... or the bar pick a drawing tool.
  const [tool, setTool] = useState<Tool>("select");
  const [style, setStyleState] = useState<Style>(loadStyle);
  const [shapes, setShapesState] = useState<Shape[]>([]);
  const shapesRef = useRef<Shape[]>([]);
  shapesRef.current = shapes;
  const [picked, setPicked] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  /** The right-click menu on the picked area (Copy, Save, start over...). Esc or a second right-click closes it. */
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const [pop, setPop] = useState<null | "style" | "colour" | "tools" | "more" | "size">(() => (readPref("styleOpen", "0") === "1" ? "style" : null));
  // Menus close on an outside press and stay inside the screen (popupDismiss: the second click on the opener only closes).
  // "pointerdown": the layer cancels its own pointerdowns, which suppresses the mousedown after them.
  useEffect(() => {
    if (!pop || pop === "style") return;
    return attachDismiss({ close: () => setPop(null), press: "pointerdown", inside: (t) => !!(t as Element | null)?.closest?.("[data-pop]"), onResize: false });
  }, [pop]);
  useLayoutEffect(() => {
    if (pop) document.querySelectorAll<HTMLElement>("[data-pop]").forEach((el) => fitInWindow(el));
  }, [pop]);
  const [viewTools, setViewToolsState] = useState(() => readPref("viewTools", "0") === "1");
  const [space, setSpace] = useState(false);
  /** Modifier keys held right now, and whether the picked area is being dragged: the chip says what they do. */
  const [held, setHeld] = useState({ shift: false, alt: false, ctrl: false, space: false });
  const [areaDragging, setAreaDragging] = useState(false);
  /** Z is held: a drag zooms the view (the drawing tools let it through). */
  const [holdZ, setHoldZ] = useState(false);
  const [vv, setVv] = useState<View | null>(null);
  const hist = useRef(new History<Shape[]>());
  const gesture = useRef<Shape[] | null>(null);
  const [, setHv] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("shot");
  const [qr, setQr] = useState<string[]>([]);
  /** Which code the QR chip shows when the area has more than one. */
  const [qrAt, setQrAt] = useState(0);
  const [sheet, setSheet] = useState<null | "keys" | "commands">(null);
  /** The hub is open over the frozen screen (Alt+S again, Tab, or its button). */
  const [hub, setHub] = useState(false);
  const hubRef = useRef(false);
  hubRef.current = hub;
  /**
   * The capture layer: opened on the hub (Alt+S) or the hub was used. Esc
   * then steps back one layer at a time (selection → picking → hub →
   * closed), and a copy goes back to the hub instead of closing.
   */
  const layered = useRef(false);
  /** The hub was opened (Tab, its button) over picking or a selection: Esc closes it and lands back there, one layer at a time. */
  const hubOver = useRef(false);
  const openHub = () => {
    if (!hubRef.current) hubOver.current = !layered.current || !!selRef.current || pickRef.current !== "area";
    setHub(true);
  };
  if (hub) layered.current = true;
  /** What the hub says when it comes back after an action ("Copied"). */
  const [hubNote, setHubNote] = useState<string | null>(null);
  const viewer = useRef<ViewerApi | null>(null);
  /** Opened by the "last area" / "window in front" hotkey: snip at once. */
  const autoFinish = useRef(false);
  const instantDone = useRef(false);

  // The marked-up selection at full resolution. The viewer shows it (zoom,
  // pan, turn, inspect); at rest it sits exactly over the frozen screen.
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  if (!canvasRef.current && typeof document !== "undefined") canvasRef.current = document.createElement("canvas");
  const [canvasVersion, setCanvasVersion] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const zoomedRef = useRef(false);
  zoomedRef.current = zoomed;
  /** The area moved while the view was at rest: put the view on it again. */
  const refit = useRef(false);
  const shown = useRef(false);

  // Physical pixels per CSS pixel.
  const scale = capture ? capture.width / view.w : window.devicePixelRatio || 1;
  // The monitors in the picture (one when the snip covers one screen), the
  // one the mouse was on, and where the mouse is now (picture px).
  const mons = useMemo(() => monitorsOf(capture), [capture]);
  const home = Math.max(0, Math.min(mons.length - 1, capture?.home ?? 0));
  const pointer = useRef<[number, number] | null>(null);
  const origin: [number, number] = capture?.origin ?? [0, 0];
  const picBounds = useMemo(() => ({ x: 0, y: 0, w: capture?.width ?? 1, h: capture?.height ?? 1 }), [capture]);

  const setMag = (on: boolean) => {
    setMagState(on);
    writePref("magnifier", on ? "1" : "0");
  };
  const setCross = (on: boolean) => {
    setCrossState(on);
    writePref("crosshair", on ? "1" : "0");
  };
  const setHints = (on: boolean) => {
    setHintsState(on);
    writePref("hints", on ? "1" : "0");
  };
  const setFmt = (f: ColourFormat) => {
    setFmtState(f);
    writePref("colourFormat", f);
  };
  const setLang = (l: string) => {
    setLangState(l);
    writePref("ocrLang", l);
  };
  const setViewTools = (on: boolean) => {
    setViewToolsState(on);
    writePref("viewTools", on ? "1" : "0");
  };
  const say = useCallback((m: string) => setNotice(m), []);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const toolRef = useRef<Tool>("select");
  toolRef.current = tool;
  const setStyle = (p: Partial<Style>) =>
    setStyleState((st) => {
      const next = { ...st, ...p };
      try {
        localStorage.setItem(STYLE_KEY, JSON.stringify(next));
        const t = toolRef.current;
        if (t !== "select" && t !== "emoji") {
          // Remember it for this tool (only what the user changed).
          const all = readToolStyles();
          const mine: Partial<Style> = { ...all[t] };
          for (const k of PER_TOOL) if (k in p) (mine as Record<string, unknown>)[k] = p[k];
          all[t] = mine;
          localStorage.setItem(TOOL_STYLE_KEY, JSON.stringify(all));
        }
      } catch {
        /* private mode */
      }
      return next;
    });
  // The sticker grid lives in the style panel: choosing the emoji tool shows it.
  useEffect(() => {
    if (tool === "emoji") setPop("style");
  }, [tool]);
  // Picking a tool brings back what that tool used last.
  useEffect(() => {
    if (tool === "select") return;
    const mine = readToolStyles()[tool];
    if (!mine || !Object.keys(mine).length) return;
    setStyleState((st) => ({ ...st, ...mine }));
  }, [tool]);

  /** Object edits: one undo step per click or per drag. */
  const commitShapes = useCallback((next: Shape[], phase: "live" | "end" | "once", label: string) => {
    const cur = shapesRef.current;
    if (phase === "live") {
      if (!gesture.current) gesture.current = cur;
    } else if (phase === "end") {
      const before = gesture.current ?? cur;
      gesture.current = null;
      if (before !== next) hist.current.push(before, label);
    } else {
      hist.current.push(cur, label);
    }
    shapesRef.current = next;
    setShapesState(next);
    setHv((x) => x + 1);
  }, []);
  /** Moves and resizes of the area, in step with the marks' history: Ctrl+Z undoes the last one when no mark was added after it. */
  const areaOps = useRef<{ n: number; before: Rect; after: Rect }[]>([]);
  const areaRedo = useRef<{ n: number; before: Rect; after: Rect }[]>([]);
  const areaApply = useRef<(r: Rect) => void>(() => undefined);
  const recordArea = useCallback((before: Rect, after: Rect) => {
    if (before.x === after.x && before.y === after.y && before.w === after.w && before.h === after.h) return;
    areaOps.current.push({ n: hist.current.past.length, before, after });
    areaRedo.current = [];
  }, []);
  const undo = useCallback(() => {
    const top = areaOps.current[areaOps.current.length - 1];
    if (top && top.n === hist.current.past.length) {
      areaOps.current.pop();
      areaRedo.current.push(top);
      areaApply.current(top.before);
      return;
    }
    const prev = hist.current.undo(shapesRef.current);
    if (!prev) return;
    shapesRef.current = prev;
    setShapesState(prev);
    setEditing(null);
    setHv((x) => x + 1);
  }, []);
  const redo = useCallback(() => {
    const t = areaRedo.current[areaRedo.current.length - 1];
    if (t && t.n === hist.current.past.length) {
      areaRedo.current.pop();
      areaOps.current.push(t);
      areaApply.current(t.after);
      return;
    }
    const next = hist.current.redo(shapesRef.current);
    if (!next) return;
    shapesRef.current = next;
    setShapesState(next);
    setHv((x) => x + 1);
  }, []);
  const editPicked = useCallback(
    (fn: (s: Shape) => Shape, label: string) => {
      if (!picked.length) return false;
      const ids = new Set(picked);
      commitShapes(shapesRef.current.map((s) => (ids.has(s.id) && !s.locked ? fn(s) : s)), "once", label);
      return true;
    },
    [picked, commitShapes],
  );
  const duplicatePicked = useCallback(() => {
    const ids = new Set(picked);
    const copies = shapesRef.current.filter((x) => ids.has(x.id)).map((x) => ({ ...moveBy(x, 16 * scale, 16 * scale), id: shapeId(), locked: false }));
    if (!copies.length) return;
    commitShapes([...shapesRef.current, ...copies], "once", "Duplicate");
    setPicked(copies.map((c) => c.id));
  }, [picked, scale, commitShapes]);

  // ------------------------------------------------------------ load
  useEffect(() => {
    let alive = true;
    let url: string | null = null;
    const load = async () => {
      try {
        // The picture comes as raw bytes (a BMP file): no PNG, no base64,
        // and the decode runs off this thread.
        let c: SnipCapture;
        if (isTauri()) {
          const [cap, bytes] = await Promise.all([lastshot.snipGetCapture(), lastshot.snipPicture()]);
          // Closed while the picture came: nothing to keep (a URL made now
          // would hold the whole picture for the rest of the session).
          if (!alive) return;
          url = URL.createObjectURL(new Blob([bytes], { type: "image/bmp" }));
          c = { ...cap, image: url };
        } else {
          c = demoCapture();
        }
        if (!alive) return;
        const image = new Image();
        image.src = c.image;
        try {
          await image.decode();
        } catch {
          if (alive) setError({ title: "Could not take the screenshot", err: "The picture of the screen could not be read. Try again.", retry: () => setLoadTry((n) => n + 1) });
          return;
        }
        if (!alive) {
          image.src = "";
          return;
        }
        // Pictures pasted into an earlier screenshot go with it.
        pastedPictures.clear();
        setCapture(c);
        setMode(c.start_mode === "rec" || c.start_mode === "resnip" ? "rec" : "shot");
        if (c.start_mode === "hub") {
          layered.current = true;
          setHub(true);
        }
        setPick(c.start_mode === "text" ? "text" : c.start_mode === "colour" ? "colour" : c.start_mode === "free" ? "free" : c.start_mode === "live" ? "live" : "area");
        setView({ w: window.innerWidth, h: window.innerHeight });
        setImg(image);
      } catch (e) {
        if (alive) setError({ title: "Could not take the screenshot", err: e, retry: () => setLoadTry((n) => n + 1) });
      }
    };
    void load();
    const onResize = () => setView({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => {
      alive = false;
      window.removeEventListener("resize", onResize);
      if (url) URL.revokeObjectURL(url);
    };
  }, [loadTry]);
  // Over a game the layer has no focus (the game would minimise): its mouse
  // comes from the hub's input window and hook (every press on the screen
  // is the layer's while it is up), Esc from the hub's own key, played on
  // the page as the real ones would be. Typing needs the focus: fields say so.
  const noFocus = !!capture?.nofocus;
  useEffect(() => {
    if (!noFocus || !isTauri()) return;
    let alive = true;
    const style = document.createElement("style");
    style.textContent = LIVE_CSS;
    document.head.appendChild(style);
    document.body.classList.add("live-hub");
    const mouse = startHubMouse({
      onTip: () => undefined,
      onNeedsTyping: () => alive && setNotice("Typing needs Lastshot in front, and the game could minimise. Copy or save the screenshot, then type in Lastshot's window."),
    });
    const r = window.devicePixelRatio || 1;
    void lastshot.snipLiveAreas([[0, 0, Math.round(window.innerWidth * r), Math.round(window.innerHeight * r)]]).catch(() => undefined);
    // Esc goes to the page's own Esc handling (a popover, the hub, then close).
    const offEsc = lastshot.onHubEsc(() => {
      if (!alive) return;
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
      void lastshot.snipLive("kept").catch(() => undefined);
    });
    return () => {
      alive = false;
      mouse.stop();
      void offEsc.then((f) => f());
      style.remove();
      document.body.classList.remove("live-hub");
    };
  }, [noFocus]);
  // The snip shortcut pressed again while the layer is open: back to the
  // hub from anywhere in it (nothing is lost: the snip waits under it), and
  // from the hub it closes the layer.
  useEffect(() => {
    if (!isTauri()) return;
    const off = lastshot.onSnipHub(() => {
      if (hubRef.current) void lastshot.snipCancel();
      else setHub(true);
    });
    return () => {
      void off.then((f) => f());
    };
  }, []);
  // Text languages: English, the others Windows has ("More languages"), and "Add a language…".
  useEffect(() => {
    if (pick === "text" && isTauri() && !langs.length) void lastshot.ocrLanguages().then(setLangs, () => undefined);
  }, [pick, langs.length]);

  // Show the window only once the frozen picture is on screen, so the user
  // never sees a black or half-drawn overlay. A "snip at once" hotkey never
  // shows it (unless it has nothing to snip).
  const instant = capture?.start_mode === "last" || capture?.start_mode === "window";
  // The window is kept hidden between opens: the app shows it (and logs the
  // time from the press) once this open's picture is painted.
  const showNow = useCallback(() => (isTauri() && seq ? lastshot.snipShown(seq) : showCurrentWindow()), [seq]);
  const reveal = useCallback(() => {
    if (shown.current) return;
    shown.current = true;
    requestAnimationFrame(() => requestAnimationFrame(() => void showNow()));
  }, [showNow]);
  useEffect(() => {
    if (img && !instant) reveal();
  }, [img, instant, reveal]);
  useEffect(() => {
    if (error) void showNow();
  }, [error, showNow]);

  const cancel = useCallback(() => {
    if (isTauri()) void lastshot.snipCancel();
    else window.close();
  }, []);
  /** Draw on the live screens instead (this overlay closes). */
  const drawOnScreen = useCallback(() => {
    if (isTauri()) void lastshot.snipDraw().catch((e) => setError({ title: "Could not start drawing on the screen", err: e }));
    else location.search = "?present";
  }, []);

  // ------------------------------------------------------------ editing canvas
  useLayoutEffect(() => {
    const c = canvasRef.current;
    if (!c || !img || !sel) return;
    if (c.width !== sel.w || c.height !== sel.h) {
      c.width = sel.w;
      c.height = sel.h;
    }
    const g = c.getContext("2d")!;
    render(g, img, sel, shapes, editing);
    if (lasso && sameBox(lasso.box, sel)) cutOut(g, lasso.pts, lasso.box);
    setCanvasVersion((v) => v + 1);
  }, [img, sel, shapes, editing, lasso]);

  const toImage = (e: React.PointerEvent | PointerEvent): [number, number] => {
    const x = Math.round(e.clientX * scale);
    const y = Math.round(e.clientY * scale);
    return [
      Math.max(0, Math.min(capture?.width ?? x, x)),
      Math.max(0, Math.min(capture?.height ?? y, y)),
    ];
  };

  const windowAt = (x: number, y: number): SnipWindowRect | null =>
    capture?.windows.find((w) => x >= w.x && y >= w.y && x < w.x + w.w && y < w.y + w.h) ?? null;

  const select = useCallback((r: Rect) => {
    setLasso(null);
    setSel({ x: r.x, y: r.y, w: Math.max(1, r.w), h: Math.max(1, r.h) });
    shapesRef.current = [];
    setShapesState([]);
    hist.current.clear();
    areaOps.current = [];
    areaRedo.current = [];
    setPicked([]);
    setEditing(null);
    setDrag(null);
    setHover(null);
    setQr([]);
    setPop((p) => (p === "style" ? p : null));
  }, []);

  /** After an action in the capture layer: a clean snip under the hub, which says what happened. */
  function backToHub(note: string | null) {
    setSel(null);
    setLasso(null);
    shapesRef.current = [];
    setShapesState([]);
    hist.current.clear();
    setPicked([]);
    setEditing(null);
    setQr([]);
    setPop(null);
    setBusy(null);
    setMode("shot");
    setPick("area");
    setHubNote(note);
    setHub(true);
  }
  /** Esc with nothing else to close: one layer back (selection → picking → hub → closed). */
  function stepBack() {
    if (outlineRef.current) return setOutline(null);
    if (addLang) return setAddLang(null);
    if (dragRef.current) return setDrag(null);
    if (ctxRef.current) return setCtx(null);
    if (selRef.current) {
      setSel(null);
      setLasso(null);
      shapesRef.current = [];
      setShapesState([]);
      hist.current.clear();
      setPicked([]);
      setQr([]);
      setPop(null);
      return;
    }
    // A pick tool (text, colour, ruler, scroll) steps back to plain picking first.
    if (pickRef.current !== "area") return setPick("area");
    if (layered.current) return backToHub(null);
    cancel();
  }

  /**
   * The area moves or changes size; the objects stay on what they mark
   * (they are kept relative to the area, so they shift back by its move,
   * in the undo history too).
   */
  const changeArea = useCallback((next: Rect) => {
    const cur = selRef.current;
    if (!cur) return;
    if (!zoomedRef.current) refit.current = true;
    const ox = next.x - cur.x;
    const oy = next.y - cur.y;
    if (ox || oy) {
      const shift = (list: Shape[]) => list.map((s) => moveBy(s, -ox, -oy));
      const moved = shift(shapesRef.current);
      shapesRef.current = moved;
      setShapesState(moved);
      for (const st of [...hist.current.past, ...hist.current.future]) st.state = shift(st.state);
      if (gesture.current) gesture.current = shift(gesture.current);
    }
    setSel({ ...next, w: Math.max(1, next.w), h: Math.max(1, next.h) });
  }, []);
  areaApply.current = changeArea;

  useEffect(() => {
    if (!refit.current) return;
    refit.current = false;
    viewer.current?.fit();
  }, [sel]);

  /** Every screen in the picture (Shift+F). */
  const selectAll = useCallback(() => {
    if (capture) select({ x: 0, y: 0, w: capture.width, h: capture.height });
  }, [capture, select]);
  /** The screen under the mouse (F, a click on the desktop). */
  const selectScreen = useCallback(
    (at?: [number, number] | null) => {
      const p = at ?? pointer.current;
      const m = mons[p ? monitorAt(mons, p[0], p[1]) : home];
      if (m) select(m);
    },
    [mons, home, select],
  );
  /** The last area snipped (L), when it is on these screens. */
  const selectLast = useCallback(() => {
    if (!capture) return false;
    const r = lastAreaIn(readLast(), capture.origin ?? [0, 0], capture);
    if (r) select(r);
    else say("No last area on these screens yet.");
    return !!r;
  }, [capture, select, say]);
  /** Remembers the area (desktop px) for "the last area again". */
  const rememberArea = useCallback(
    (r: Rect) => {
      try {
        localStorage.setItem(LAST_KEY, JSON.stringify({ x: r.x + origin[0], y: r.y + origin[1], w: r.w, h: r.h }));
      } catch {
        /* private mode */
      }
    },
    [origin],
  );

  // Re-snip from the recording bar: the same area, selected to adjust.
  const resnipDone = useRef(false);
  useEffect(() => {
    if (!img || !capture || capture.start_mode !== "resnip" || resnipDone.current) return;
    resnipDone.current = true;
    const r = lastAreaIn(readLast(), capture.origin ?? [0, 0], capture);
    if (r) select(r);
    say("Move or resize the area, then Enter to record again (Esc: pick a new one).");
  }, [img, capture, select, say]);

  // The "last area" / "window in front" hotkeys: snip at once.
  useEffect(() => {
    if (!img || !capture || instantDone.current || !instant) return;
    instantDone.current = true;
    const r = capture.start_mode === "last" ? lastAreaIn(readLast(), capture.origin ?? [0, 0], capture) : (capture.active ?? null);
    if (r) {
      autoFinish.current = true;
      select(r);
    } else {
      say(capture.start_mode === "last" ? "No last area on these screens yet: drag one." : "No window in front: click one.");
      reveal();
    }
  }, [img, capture, instant, select, say, reveal]);

  // ------------------------------------------------------------ finish
  /** Pins the snip (with its markup) where it was taken, as a pop-out frame. */
  const popOut = useCallback(async () => {
    const c = canvasRef.current;
    if (!c || !sel || busy || !isTauri()) return;
    setBusy("Popping out…");
    try {
      rememberArea(sel);
      type Pos = { x: number; y: number };
      const w = window.__TAURI__?.window?.getCurrentWindow() as unknown as { outerPosition?: () => Promise<Pos> } | undefined;
      const at = (await w?.outerPosition?.().catch(() => null)) ?? { x: 0, y: 0 };
      await popOutCanvas(c, "Screenshot", undefined, { x: at.x + sel.x, y: at.y + sel.y });
      await lastshot.snipCancel();
    } catch (e) {
      setError({ title: "Could not pin the screenshot", err: e, retry: () => void popOutRef.current() });
      setBusy(null);
    }
  }, [sel, busy, rememberArea]);
  const popOutRef = useRef(popOut);
  popOutRef.current = popOut;

  /** Mirrors the area live into a pop-out frame (zoom, draw over it, keep it on top); no picture is taken. */
  const popOutLiveArea = useCallback(
    async (area?: Rect) => {
      const a = area ?? sel;
      if (!a || busy || !isTauri()) return;
      setBusy("Opening the live view…");
      try {
        rememberArea(a);
        type Pos = { x: number; y: number };
        const w = window.__TAURI__?.window?.getCurrentWindow() as unknown as { outerPosition?: () => Promise<Pos> } | undefined;
        const at = await w?.outerPosition?.().catch(() => null);
        // Never a guess: a wrong origin would mirror another part of the screen.
        if (!at) throw new Error("Lastshot could not tell where this screenshot is on the screen. Try again.");
        const r = regionOf(at, a);
        // Picked from a live frame's "Pick the part again": that frame moves; no new one opens.
        const again = await window.__TAURI__?.core.invoke<string | null>("live_take_repick").catch(() => null);
        if (again) await window.__TAURI__?.core.invoke("live_set_region", { id: again, x: r.x, y: r.y, w: r.w, h: r.h });
        else await popOutLive(r, "Live view");
        await lastshot.snipCancel();
      } catch (e) {
        setError({ title: "Could not open the live view", err: e, retry: () => void popOutLiveRef.current(a) });
        setBusy(null);
      }
    },
    [sel, busy, rememberArea],
  );
  const popOutLiveRef = useRef(popOutLiveArea);
  popOutLiveRef.current = popOutLiveArea;

  const finish = useCallback(
    /** `toEditor`: saved, then opened in the main window's editor. */
    async (save: boolean, toEditor = false, keep = false) => {
      const c = canvasRef.current;
      if (!c || !sel || busy) return;
      setBusy(save ? "Saving…" : "Copying…");
      rememberArea(sel);
      const stay = (layered.current && !toEditor) || keep;
      try {
        const png = c.toDataURL("image/png");
        if (isTauri()) {
          const s = await lastshot.getSettings().catch(() => null);
          const jpg =
            s?.screenshotFormat === "jpg" ? (lasso && sameBox(lasso.box, sel) ? onWhite(c) : c).toDataURL("image/jpeg", (s.screenshotQuality ?? 90) / 100) : undefined;
          const done = await lastshot.snipFinish(png, true, save || toEditor, jpg, stay);
          if (stay && keep) {
            // Copy without closing: the snip stays as it is, for the next copy or a save.
            setBusy(null);
            say(done.copied ? "Copied: paste it with Ctrl+V. The screenshot stays open." : "Saved to Screenshots. The screenshot stays open.");
            return;
          }
          if (stay) {
            backToHub(done.copied ? (done.path ? "Copied and saved: paste it with Ctrl+V" : "Copied: paste it with Ctrl+V") : "Saved to Screenshots");
            return;
          }
          if (toEditor && done.path) {
            // The editor queue waits for the main window if it is not up yet.
            postToEditor([done.path], { mode: "open" });
            await openPage("lastshot://editor");
          }
        } else {
          const a = document.createElement("a");
          a.href = png;
          a.download = "Lastshot_demo.png";
          a.click();
          setBusy(null);
        }
      } catch (e) {
        setError({ title: save || toEditor ? "Could not save the screenshot" : "Could not copy the screenshot", err: e, retry: () => void finishRef.current(save, toEditor, keep) });
        setBusy(null);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sel, busy, rememberArea, lasso],
  );
  const finishRef = useRef(finish);
  finishRef.current = finish;
  /** Save as...: the Windows save dialog (PNG or JPG by the name, the last folder remembered), then copied and closed like Save. */
  const saveAs = useCallback(async () => {
    const c = canvasRef.current;
    if (!c || !sel || busy) return;
    if (!isTauri()) return void finishRef.current(true);
    if (noFocus) return say("Save as needs a window to ask in: over a full-screen game use Save (it goes to the Screenshots folder).");
    setBusy("Choose where to save…");
    try {
      const s = await lastshot.getSettings().catch(() => null);
      const path = await saveCanvasAs(c, { stem: "Screenshot", autoName: true, copy: s?.screenshotCopy !== false, announce: true, quality: s?.screenshotQuality ?? 90, title: "Save screenshot as" });
      if (!path) {
        setBusy(null);
        return;
      }
      rememberArea(sel);
      if (layered.current) backToHub(`Saved as ${path.split(/[\\/]/).pop()}`);
      else await lastshot.snipCancel();
    } catch (e) {
      setError({ title: "Could not save the screenshot", err: e, retry: () => void saveAsRef.current() });
      setBusy(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, busy, rememberArea, noFocus, say]);
  const saveAsRef = useRef(saveAs);
  saveAsRef.current = saveAs;
  // The hotkey's area is drawn: copy it (and save, as set) and close.
  useEffect(() => {
    if (autoFinish.current && sel && canvasVersion > 0) {
      autoFinish.current = false;
      void finish(false);
    }
  }, [canvasVersion, sel, finish]);

  const startRecording = useCallback(async () => {
    if (!sel || busy) return;
    setBusy("Starting…");
    rememberArea(sel);
    try {
      if (isTauri()) await lastshot.snipRecord(sel);
      else window.close();
    } catch (e) {
      setError({ title: "Could not start recording", err: e, retry: () => void startRecordingRef.current() });
      setBusy(null);
    }
  }, [sel, busy, rememberArea]);
  const startRecordingRef = useRef(startRecording);
  startRecordingRef.current = startRecording;

  /** Copies the text in an area (Windows' OCR); a table keeps columns apart with tabs. */
  const copyText = useCallback(
    async (r: Rect, table = false) => {
      if (busy) return;
      if (!isTauri()) return say("Text recognition works in the installed app.");
      setBusy("Reading text…");
      try {
        const res = await lastshot.snipOcr(r, lang || undefined);
        const text = table ? ocrTable(res) : ocrText(res);
        if (!text.trim()) {
          setBusy(null);
          say("No text found there. Try a bigger area, or another text language (…).");
          return;
        }
        rememberArea(r);
        const stay = layered.current;
        await lastshot.snipCopyText(text, table ? "Table copied" : "Text copied", `${linesLabel(text)}: paste with Ctrl+V.`, stay);
        if (stay) backToHub(`${table ? "Table" : "Text"} copied (${linesLabel(text)}): paste it with Ctrl+V`);
      } catch (e) {
        setBusy(null);
        say(errSentence(e));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [busy, lang, say, rememberArea],
  );
  /** Black boxes over e-mails, phone and card numbers, IBANs and IPs in the area (one undo step). */
  const hidePrivate = useCallback(async () => {
    if (!sel || busy) return;
    if (!isTauri()) return say("Text recognition works in the installed app.");
    setBusy("Looking for personal details…");
    try {
      const res = await lastshot.snipOcr(sel, lang || undefined);
      const hits = privateBoxes(res);
      setBusy(null);
      if (!hits.length) return say("No e-mails, phone or card numbers found.");
      const pad = 2 * scale;
      const boxes: Shape[] = hits.map((h) => ({
        id: shapeId(),
        kind: "redact",
        x: h.box.x - sel.x - pad,
        y: h.box.y - sel.y - pad,
        w: h.box.w + 2 * pad,
        h: h.box.h + 2 * pad,
        rot: 0,
        color: "#000000",
        width: 0,
        opacity: 1,
      }));
      commitShapes([...shapesRef.current, ...boxes], "once", "Hide personal details");
      say(`Hid ${hits.length} detail${hits.length === 1 ? "" : "s"}. Ctrl+Z brings them back.`);
    } catch (e) {
      setBusy(null);
      say(errSentence(e));
    }
  }, [sel, busy, lang, scale, say, commitShapes]);
  /** Copies the colour of a picture pixel in the chosen format. */
  const copyColour = useCallback(
    async (x: number, y: number) => {
      if (!img) return;
      const rgb = pixelAt(img, x, y);
      const text = colourText(...rgb, fmt);
      if (!isTauri()) return say(`${text} (copy works in the installed app)`);
      setBusy("Copying…");
      const stay = layered.current;
      await lastshot.snipCopyText(text, `Copied ${text}`, "Paste it with Ctrl+V.", stay).then(
        () => stay && backToHub(`Copied ${text}`),
        (e) => {
          setBusy(null);
          say(errSentence(e));
        },
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [img, fmt, say],
  );

  /** The ruler's click: copies what it shows; the snip stays open for the next measure. */
  const copyMeasure = (text: string) => {
    if (!text) return;
    if (!isTauri()) return say(`${text} (copy works in the installed app)`);
    void lastshot.snipCopyText(text, `Copied ${text}`, "Paste it with Ctrl+V.", true).then(
      () => say(`Copied ${text}`),
      (e) => say(errSentence(e)),
    );
  };

  /**
   * Scrolling capture of `area` (ShareX / Snagit): the snip closes, Lastshot
   * scrolls the window under the area (or the user does) and stitches one
   * tall picture. Never over a full-screen game.
   */
  const startScroll = async (area: Rect, manual: boolean) => {
    if (!isTauri()) return say("Scrolling screenshots work in the installed app.");
    if (layered.current || noFocus) return say("A scrolling screenshot can't be taken over a full-screen game.");
    if (shapesRef.current.length && Date.now() - scrollArmed.current > 4000) {
      scrollArmed.current = Date.now();
      return say("A scrolling screenshot takes a new picture of the window, so these drawings are not kept. Choose it again to start.");
    }
    scrollArmed.current = 0;
    setBusy("Starting…");
    await lastshot.snipScroll({ x: area.x, y: area.y, w: area.w, h: area.h }, manual).catch((e) => {
      setBusy(null);
      say(errSentence(e));
    });
  };

  // A QR code in the area: show its text (decoded on the frozen pixels,
  // shortly after the area settles).
  useEffect(() => {
    // The last area's code never stays on a new area, and a late answer
    // for an old area is dropped.
    setQr((q) => (q.length ? [] : q));
    if (!sel || mode !== "shot" || !isTauri()) return;
    let live = true;
    const t = window.setTimeout(() => {
      void lastshot.snipQr(sel).then(
        (codes) => {
          if (!live) return;
          setQr(codes);
          setQrAt(0);
        },
        () => live && setQr([]),
      );
    }, 350);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [sel, mode]);

  // Ctrl+V while marking up: the picture on the clipboard becomes an object
  // (a logo, a second screenshot, a face cam still), in the middle of the
  // area, at most 80 % of it, selected so a drag moves it.
  useEffect(() => {
    if (!sel || mode !== "shot" || editing) return;
    const onPaste = (e: ClipboardEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable=true]")) return;
      const file = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === "file" && i.type.startsWith("image/"))?.getAsFile();
      if (!file) return;
      e.preventDefault();
      if (file.size > 40 * 1024 * 1024) return say("That picture is too big to paste (over 40 MB).");
      const area = selRef.current;
      if (!area) return;
      const reader = new FileReader();
      reader.onload = () => {
        const src = String(reader.result);
        const pic = new Image();
        pic.onload = () => {
          if (pic.naturalWidth * pic.naturalHeight > 50_000_000) return say("That picture is too big to paste (over 50 megapixels).");
          pastedPictures.set(src, pic);
          const k = Math.min(1, (area.w * 0.8) / pic.naturalWidth, (area.h * 0.8) / pic.naturalHeight);
          const w = Math.max(1, Math.round(pic.naturalWidth * k));
          const h = Math.max(1, Math.round(pic.naturalHeight * k));
          const shape: Shape = { id: shapeId(), kind: "image", src, x: Math.round((area.w - w) / 2), y: Math.round((area.h - h) / 2), w, h, rot: 0, color: "#ffffff", width: 0, opacity: 1 };
          commitShapes([...shapesRef.current, shape], "once", "Paste");
          setTool("select");
          setPicked([shape.id]);
          say(k < 1 ? "Picture pasted (made smaller to fit): drag it, its corners size it" : "Picture pasted: drag it, its corners size it");
        };
        pic.onerror = () => say("That picture could not be read.");
        pic.src = src;
      };
      reader.readAsDataURL(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, mode, editing]);

  // ------------------------------------------------------------ keys
  const toggleSheet = useCallback((m: "keys" | "commands") => setSheet((s) => (s === m ? null : m)), []);
  const phase = !sel ? "pick" : mode === "rec" ? "rec" : "mark";
  const actions: SnipActions = {
    undo,
    redo,
    copy: () => void finish(false),
    save: () => void finish(true),
    saveAs: () => void saveAs(),
    copyKeep: () => void finish(false, false, true),
    toEditor: () => void finish(true, true),
    popOut: () => void popOut(),
    selectAll: () => setPicked(shapesRef.current.map((s) => s.id)),
    duplicate: duplicatePicked,
    lock: () => void editPicked((s) => ({ ...s, locked: !s.locked }), "Lock"),
    order: (dir) => commitShapes(reorder(shapesRef.current, new Set(picked), dir), "once", "Order"),
    rotate: (deg) => void editPicked((s) => rotateBy(s, deg), "Turn"),
    flip: (axis) => void editPicked((s) => flip(s, axis), "Flip"),
    enter: () => {
      const txt = shapesRef.current.find((s) => picked.includes(s.id) && s.kind === "text");
      if (txt) setEditing(txt.id);
      else void finish(false);
    },
    del: () => {
      const ids = new Set(picked);
      commitShapes(shapesRef.current.filter((s) => !ids.has(s.id) || s.locked), "once", "Delete");
      setPicked([]);
    },
    nudge: (dx, dy) => editPicked((s) => moveBy(s, dx * scale, dy * scale), "Nudge"),
    opacity: (v) => editPicked((s) => ({ ...s, opacity: v }), "Opacity"),
    tool: (t) => setTool(t as Tool),
    picked: () => picked.length > 0,
    copyText: () => sel && void copyText(sel),
    // Esc, one layer at a time: a menu, then the selected objects, then the drawing tool (back to Select),
    // then the area, then picking, then the hub.
    escape: () => {
      if (ctx) setCtx(null);
      else if (pop) setPop(null);
      else if (picked.length) {
        setPicked([]);
        setTool("select");
      } else if (sel && tool !== "select" && mode === "shot") setTool("select");
      else stepBack();
    },
    area: (dx, dy, resize) => {
      if (!sel) return;
      const px = Math.round(dx * scale) || dx;
      const py = Math.round(dy * scale) || dy;
      const next = resize ? resizeBox(sel, "se", px, py, picBounds, 1) : moveBox(sel, px, py, picBounds);
      recordArea(sel, next);
      changeArea(next);
    },
    screen: () => selectScreen(),
    allScreens: selectAll,
    hovered: () => hover && select(hover),
    draw: drawOnScreen,
    textMode: () => setPick((p) => (p === "text" ? "area" : "text")),
    colourMode: () => setPick((p) => (p === "colour" ? "area" : "colour")),
    rulerMode: () => setPick((p) => (p === "ruler" ? "area" : "ruler")),
    freeMode: () => setPick((p) => (p === "free" ? "area" : "free")),
    scrollMode: () => (layered.current || noFocus ? say("A scrolling screenshot can't be taken over a full-screen game.") : setPick((p) => (p === "scroll" ? "area" : "scroll"))),
    scroll: () => mode === "shot" && sel && void startScroll(sel, false),
    lastArea: () => void selectLast(),
    scrollManual: () => mode === "shot" && sel && isTauri() && !noFocus && !layered.current && void startScroll(sel, true),
    copyTable: () => sel && void copyText(sel, true),
    hidePrivate: () => void hidePrivate(),
    crosshair: () => setCross(!cross),
    delay: (s) => isTauri() && void lastshot.snipDelay(s, mode).catch((e) => say(errSentence(e))),
    magnifier: () => setMag(!mag),
    hints: () => setHints(!hints),
    // Esc closes the "Add a language" box first, then steps back a layer.
    cancel: stepBack,
    record: () => void startRecording(),
  };
  const keyList = toRegistry(snipKeymap(actions));
  /** The keys of this phase: "pick" before an area, "rec" for a recording, else marking up. */
  const inPhase = (s: Reg, p: string) => (p === "pick" ? s.context === "pick" : p === "rec" ? s.context === "rec" : s.context !== "pick" && s.context !== "rec");
  // Registered too, so F1 / ? and the command list show (and run) them.
  useShortcuts(
    "snip",
    keyList.map((s) => ({ ...s, when: () => !busy && inPhase(s, phase) && (!s.when || s.when()) })),
    !!img && !hub,
  );
  useShortcuts(APP_SCOPE, [
    { ...ak("cheat-sheet"), run: () => toggleSheet("keys") },
    { ...ak("commands"), run: () => toggleSheet("commands") },
  ]);

  useEffect(() => {
    const upd = (e: KeyboardEvent) => setHeld((h) => (h.shift === e.shiftKey && h.alt === e.altKey && h.ctrl === e.ctrlKey && h.space === (e.code === "Space" ? e.type === "keydown" : h.space) ? h : { shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, space: e.code === "Space" ? e.type === "keydown" : h.space }));
    const clear = () => setHeld({ shift: false, alt: false, ctrl: false, space: false });
    window.addEventListener("keydown", upd, true);
    window.addEventListener("keyup", upd, true);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", upd, true);
      window.removeEventListener("keyup", upd, true);
      window.removeEventListener("blur", clear);
    };
  }, []);

  // Capture phase: the snip's keys win over the viewer's; keys the snip
  // does not use (0 fit, 1 actual size, ...) still reach the viewer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A failure card on top: Esc goes back to the snip; the snip's keys rest.
      if (errorRef.current) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setError(null);
        }
        return;
      }
      if (editing || sheet) return; // typing in a text, or the key list is open
      // Tab: the hub, and back. While it is open the snip's keys rest; Esc closes everything.
      if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !busy) {
        e.preventDefault();
        e.stopPropagation();
        if (hubRef.current) setHub(false);
        else openHub();
        return;
      }
      if (hubRef.current) {
        if (e.key === "Escape" && !e.altKey && !e.shiftKey) {
          // The hub search holding text clears first (its own handler); every other control lets Esc close a layer.
          if (escClearsField(e.target as HTMLInputElement | null)) return;
          e.preventDefault();
          e.stopPropagation();
          // One layer back: an open popover in a widget first, then the hub.
          if (document.querySelector("[data-esc-layer]")) window.dispatchEvent(new Event("lastshot-hub-esc"));
          else if (hubOver.current) {
            hubOver.current = false;
            setHub(false);
          } else cancel();
        }
        return;
      }
      // Alt+Esc (or Shift+Esc): straight back to the hub from any depth.
      if (e.key === "Escape" && (e.altKey || e.shiftKey) && !busy) {
        e.preventDefault();
        e.stopPropagation();
        setPop(null);
        hubOver.current = false;
        setHub(true);
        return;
      }
      if (busy && e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      // Q: the bar collapses to a tiny button and back; Shift+Q locks it (it can cover exactly what you need).
      if (e.code === "KeyQ" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat) {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) fbRef.current.toggleLocked();
        else fbRef.current.toggleCollapsed();
        return;
      }
      // Space held: a drag moves the box being drawn, or the picked area. Never a pan key, never a zoom key.
      if (e.code === "Space" && !e.ctrlKey && !e.altKey && !e.metaKey && phase !== "rec" && !e.repeat) {
        spaceHeld.current = true;
        e.preventDefault();
        return;
      }
      if (e.code === "Space" && phase !== "rec") {
        e.preventDefault();
        return;
      }
      // Alt while a box is being dragged: it grows from where it was pressed. Keep the window menu out of it.
      if (phase === "pick" && e.key === "Alt") {
        e.preventDefault();
        return;
      }
      // Hold Alt: drag to pan; the viewer underneath does it (Space is not a pan key).
      if (phase === "mark" && e.key === "Alt" && !e.ctrlKey && !e.shiftKey) {
        setSpace(true);
        return;
      }
      // Hold Z: drag to zoom; the viewer underneath does it.
      if (phase === "mark" && e.code === "KeyZ" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        setHoldZ(true);
        return;
      }
      const hit = matchKey("snip", keyList.filter((s) => inPhase(s, phase)), e);
      if (!hit) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      hit.run();
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        setSpace(false);
        e.preventDefault();
      }
      if (e.code === "Space") spaceHeld.current = false;
      if (e.code === "KeyZ") setHoldZ(false);
    };
    const onBlur = () => {
      spaceHeld.current = false;
      setSpace(false);
      setHoldZ(false);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", onUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keyup", onUp, true);
      window.removeEventListener("blur", onBlur);
    };
  });

  // ------------------------------------------------------------ picking pointer
  const onPickDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || busy) return;
    (e.target as Element).setPointerCapture(e.pointerId);
    const [x, y] = toImage(e);
    if (pick === "free") {
      setOutline([[x, y]]);
      return;
    }
    prevPick.current = [x, y];
    setDrag({ x1: x, y1: y, x2: x, y2: y, square: dragRatio(e), alt: e.altKey });
  };
  const onPickMove = (e: React.PointerEvent) => {
    const [x, y] = toImage(e);
    pointer.current = [x, y];
    setCursor({ cx: e.clientX, cy: e.clientY, px: x, py: y });
    if (outline) {
      // The button was let go where we could not see it (Alt+Tab): the outline is over.
      if (e.buttons === 0) setOutline(null);
      else setOutline((o) => (o ? addPoint(o, [x, y], 2 * scale) : o));
      return;
    }
    if (drag) {
      if (spaceHeld.current) {
        // Space: the whole box follows the mouse (its start moves too).
        const [px, py] = prevPick.current ?? [x, y];
        setDrag({ ...drag, x1: drag.x1 + x - px, y1: drag.y1 + y - py, x2: x, y2: y, square: dragRatio(e), alt: e.altKey });
      } else setDrag({ ...drag, x2: x, y2: y, square: dragRatio(e), alt: e.altKey });
      prevPick.current = [x, y];
    } else setHover(pick === "colour" || pick === "ruler" || pick === "free" ? null : windowAt(x, y));
  };
  const onPickUp = (e: React.PointerEvent) => {
    if (outline) {
      const pts = clampPts(outline, capture?.width ?? 1, capture?.height ?? 1);
      setOutline(null);
      if (!usableOutline(pts, 6 * scale)) {
        say("Draw a shape around what you want: hold the button and go all the way round.");
        return;
      }
      const box = outlineBox(pts)!;
      select(box);
      setLasso({ pts, box });
      setPick("area");
      return;
    }
    if (!drag) return;
    const [x, y] = toImage(e);
    // The ratio and Alt as the preview showed them: letting go of Ctrl just before the button must not change the box.
    const r = pickBox(drag.x1, drag.y1, x, y, drag.square, drag.alt, picBounds);
    setDrag(null);
    const click = r.w < 6 * scale && r.h < 6 * scale;
    if (pick === "ruler") {
      // A click copies the spacing under the mouse; a drag, the line.
      const [ex, ey] = e.shiftKey ? snapLine(Math.floor(drag.x1), Math.floor(drag.y1), Math.floor(x), Math.floor(y)) : [Math.floor(x), Math.floor(y)];
      copyMeasure(click ? rulerText.current : lineText(Math.floor(drag.x1), Math.floor(drag.y1), ex, ey));
      return;
    }
    if (pick === "colour") {
      void copyColour(x, y);
      return;
    }
    // A click: the window under the cursor, or that screen.
    const area = click ? (windowAt(x, y) ?? mons[monitorAt(mons, x, y)] ?? null) : r;
    if (!area) return;
    if (pick === "text") void copyText(area);
    else if (pick === "scroll") void startScroll(area, false);
    else if (pick === "live") void popOutLiveRef.current(area);
    else select(area);
  };

  // ------------------------------------------------------------ handles
  /**
   * ONE gesture for every way to move or size the picked area: the corner and
   * edge handles, the edges themselves, the grip, a plain drag inside it and
   * Space+drag. Shift keeps its proportions, Alt sizes about the centre, Esc
   * puts it back. (The recording frame and Draw objects follow the same keys.)
   */
  const startAreaDrag = (kind: Handle | "move", e: { clientX: number; clientY: number }) => {
    const start = selRef.current;
    if (!start) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    setAreaDragging(true);
    const mv = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) * scale;
      const dy = (ev.clientY - y0) * scale;
      changeArea(kind === "move" ? moveBox(start, dx, dy, picBounds) : resizeBoxMods(start, kind, dx, dy, picBounds, { shift: ev.shiftKey, alt: ev.altKey }, 4));
    };
    const end = (cancelled = false) => {
      setAreaDragging(false);
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("keydown", key, true);
      if (!cancelled && selRef.current) recordArea(start, selRef.current);
    };
    const up = () => end();
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      changeArea(start);
      end(true);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("keydown", key, true);
  };
  const onHandleDown = (kind: Handle | "move") => (e: React.PointerEvent) => {
    if (e.button !== 0 || !sel) return;
    e.stopPropagation();
    e.preventDefault();
    startAreaDrag(kind, e);
  };

  // ------------------------------------------------------------ layout
  const css = (r: Rect) => ({ left: r.x / scale, top: r.y / scale, width: r.w / scale, height: r.h / scale });
  const cssRect = (r: Rect) => ({ x: r.x / scale, y: r.y / scale, w: r.w / scale, h: r.h / scale });
  const live: Rect | null = sel ? sel : pick === "ruler" ? null : drag ? pickBox(drag.x1, drag.y1, drag.x2, drag.y2, drag.square, drag.alt, picBounds) : pick === "colour" ? null : hover;
  const liveCss = live ? css(live) : null;

  // ------------------------------------------------------------ objects layer
  /** Where the selection's pixels are on screen (follows the viewer's zoom). */
  const layerView: LayerView | null = !sel
    ? null
    : !zoomed || !vv
      ? { scale: 1 / scale, ox: sel.x / scale, oy: sel.y / scale }
      : vv.rot === 0 && !vv.flipH && !vv.flipV
        ? { scale: vv.scale, ox: vv.x - (sel.w / 2) * vv.scale, oy: vv.y - (sel.h / 2) * vv.scale }
        : null; // turned or mirrored: inspect only
  /** Clicking outside the selection with nothing drawn starts over. */
  const onLayerDownCapture = (e: React.PointerEvent) => {
    // Space held: a drag moves the area, whatever tool is on (Photoshop / ShareX habit).
    if (e.button === 0 && spaceHeld.current && sel && !zoomed) {
      e.stopPropagation();
      e.preventDefault();
      startAreaDrag("move", e);
      return;
    }
    // Alt+drag inside the area that is not zoomed has nothing to pan: it moves the area, like a plain drag.
    if (e.button === 0 && e.altKey && sel && !zoomed && !busy) {
      const r = css(sel);
      if (e.clientX >= r.left && e.clientY >= r.top && e.clientX <= r.left + r.width && e.clientY <= r.top + r.height) {
        e.stopPropagation();
        e.preventDefault();
        startAreaDrag("move", e);
        return;
      }
    }
    // Alt+drag pans the viewer underneath, whether or not the layer had let go of the mouse yet.
    if (e.button === 0 && e.altKey && sel && viewer.current) {
      e.stopPropagation();
      e.preventDefault();
      const v0 = viewer.current.getView();
      const x0 = e.clientX;
      const y0 = e.clientY;
      const mv = (ev: PointerEvent) => viewer.current?.setView({ ...v0, x: v0.x + ev.clientX - x0, y: v0.y + ev.clientY - y0 });
      const up = () => {
        window.removeEventListener("pointermove", mv);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
      };
      window.addEventListener("pointermove", mv);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
      return;
    }
    if (!sel || zoomed || e.button !== 0 || shapesRef.current.length || busy) return;
    const r = css(sel);
    if (e.clientX >= r.left && e.clientY >= r.top && e.clientX <= r.left + r.width && e.clientY <= r.top + r.height) return;
    e.stopPropagation();
    e.preventDefault();
    setSel(null);
    setLasso(null);
    setQr([]);
    onPickDown(e);
  };

  // The screen the work is on: the selection's (by its middle), else the
  // one the mouse was on. Bars stay on it (never in the black between
  // monitors of different sizes).
  const work = useMemo(() => {
    const m = mons[sel ? monitorAt(mons, sel.x + sel.w / 2, sel.y + sel.h / 2) : home] ?? { x: 0, y: 0, w: view.w * scale, h: view.h * scale };
    return { x: m.x / scale, y: m.y / scale, w: m.w / scale, h: m.h / scale };
  }, [mons, sel, home, scale, view]);
  // The pick bar: moves, collapses to a tiny button (Q), locks (Shift+Q), remembered per monitor.
  const fb = useFloatingBar("snip-bar", work);
  const fbRef = useRef(fb);
  fbRef.current = fb;
  // The live hub over the desktop closes itself when idle (Settings: Close an idle hub after): never mid-use.
  const idleMin = appSettings?.idleHubMinutes ?? 2;
  const idleOk = capture?.start_mode === "bar" && !noFocus && idleMin > 0 && !sel && !drag && !hub && !editing && !busy && pick === "area" && !fb.locked && !sheet && !pop && pinnedWidgets().length === 0;
  const [fade, setFade] = useState(false);
  useEffect(() => {
    setFade(false);
    if (!idleOk || !isTauri()) return;
    let t = 0;
    let t2 = 0;
    const arm = () => {
      window.clearTimeout(t);
      window.clearTimeout(t2);
      setFade(false);
      t = window.setTimeout(() => {
        setFade(true);
        t2 = window.setTimeout(() => cancel(), 600);
      }, idleMin * 60000);
    };
    arm();
    const ev = ["pointermove", "pointerdown", "keydown", "wheel"];
    ev.forEach((e) => window.addEventListener(e, arm, true));
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(t2);
      ev.forEach((e) => window.removeEventListener(e, arm, true));
    };
  }, [idleOk, idleMin, cancel]);
  // The mark bar's real height (it wraps on a narrow screen), so the placement never lets it cover the area's size label or the edge.
  const markBar = useRef<HTMLDivElement | null>(null);
  const [barH, setBarH] = useState(44);
  useLayoutEffect(() => {
    const h = markBar.current?.offsetHeight;
    if (h && Math.abs(h - barH) > 1) setBarH(h);
  });
  const toolbarStyle = useMemo(() => {
    if (!sel) return undefined;
    const r = css(sel);
    const B = work;
    const below = r.top + r.height + 10;
    // Below the box, else above it; never under the picking bar at the top
    // (16 + 48 px) or the viewer's bar at the bottom (~56 px). A box that
    // fills the screen gets the tools inside it, under the picking bar.
    const bottomGap = viewTools ? 56 : 12;
    const top =
      below + barH < B.y + B.h - bottomGap ? below : r.top - barH - 34 > B.y + 72 ? r.top - barH - 34 : Math.max(r.top + 10, B.y + 72);
    const left = Math.max(B.x + 8, Math.min(r.left, B.x + B.w - 660));
    return { top, left, maxWidth: B.w - 16 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, scale, work, viewTools, barH]);

  // The monitor under the mouse, for the magnifier's side.
  const magAt = useMemo(() => {
    if (!cursor) return null;
    const m = mons[monitorAt(mons, cursor.px, cursor.py)];
    const B = m ? { x: m.x / scale, y: m.y / scale, w: m.w / scale, h: m.h / scale } : work;
    const size = (pick === "colour" ? 170 : 135) + 4;
    const tall = size + 40;
    const left = cursor.cx + 20 + size > B.x + B.w ? cursor.cx - 20 - size : cursor.cx + 20;
    const top = cursor.cy + 20 + tall > B.y + B.h ? cursor.cy - 20 - tall : cursor.cy + 20;
    return { left, top };
  }, [cursor, mons, scale, work, pick]);

  // The one error card (EC1). Over a taken picture it sits on top and Back
  // (or Esc, or its x) returns to the snip with the area and markup intact;
  // with no picture, Close ends the snip.
  const kept = !!(capture && img);
  const errCard = error && (
    <ErrorCard
      tone="dark"
      autoFocus
      title={error.title}
      error={error.err}
      onRetry={
        error.retry
          ? () => {
              const again = error.retry!;
              setError(null);
              again();
            }
          : undefined
      }
      actions={[...(kept ? [{ label: "Back to the screenshot", run: () => setError(null), testid: "snip-error-back" }] : []), { label: "Close", run: cancel, testid: "snip-error-close" }]}
      testid="snip-error"
    />
  );
  if (error && !kept) {
    return (
      <div className="fixed inset-0 grid place-items-center-safe overflow-y-auto bg-black/80 p-4 text-white" role="alertdialog" aria-label={error.title}>
        {errCard}
      </div>
    );
  }
  // Nothing until the picture is ready (the window is still hidden; were it
  // shown, a transparent page is invisible, never a black screen).
  if (!capture || !img) return null;

  /** A double-click on the finished area copies and closes (ShareX's quick capture). Only a screenshot with the Select tool, nothing picked and no held key: never a recording, never while drawing or typing. */
  const quickCopy = () => {
    if (mode === "shot" && tool === "select" && !picked.length && !editing && !busy && !space && !holdZ && !held.shift && !held.ctrl && !held.alt) void finish(false);
  };
  const barBtn = "flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1.5 text-white/85 hover:bg-white/10 disabled:opacity-40";
  const menuItem = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] text-white/85 hover:bg-white/10 disabled:opacity-40";
  const menuKey = (k: string) => (k ? <span className="ml-auto pl-3 font-mono text-[10.5px] text-white/40">{k}</span> : null);
  const check = (on: boolean) => <span className="w-3 text-center text-[10px] text-[#9fb0ff]">{on ? "✓" : ""}</span>;
  /** What the held keys do right now (shown while a box is being drawn or sized). */
  const modText = (() => {
    const parts: string[] = [];
    if (drag || areaDragging) {
      if (held.alt) parts.push("Alt: from the centre");
      if (drag && held.ctrl) parts.push(held.shift ? "Ctrl+Shift: 4:3" : "Ctrl: 16:9");
      else if (held.shift) parts.push(drag ? "Shift: square" : "Shift: keep the shape");
      if (held.space && (drag || !areaDragging)) parts.push("Space: move the box");
    }
    return parts.join(" · ");
  })();
  const pickHint =
    pick === "free"
      ? "Hold the button and go round what you want: freeform (the rest is see-through)"
      : pick === "live"
      ? "Drag over the part to mirror live (a video in a browser tab, a game map…), or click a window: it pops out in a frame"
      : pick === "text"
      ? "Drag a box over text, or click a window: its text is copied"
      : pick === "colour"
        ? `Click anywhere: its colour is copied (${fmt.toUpperCase()})`
        : pick === "ruler"
          ? "Point between edges to measure; drag a line (Shift: straight). A click copies it"
          : pick === "scroll"
            ? hover
              ? `Drag over the part that scrolls, or click: scrolling screenshot of “${hover.title.slice(0, 32)}”`
              : "Drag over the part of a window that scrolls (or click the window)"
            : hover
          ? `Click: ${mode === "rec" ? "record" : "snip"} “${hover.title.slice(0, 32)}”`
          : `Drag a box or click a window to ${mode === "rec" ? "record" : "snip"}`;
  const hintKeys: [string, string][] = (
    [
      ["The window under the mouse", "window"],
      ["This whole screen", "screen"],
      ...(mons.length > 1 ? ([["Every screen at once", "all screens"]] as [string, string][]) : []),
      ["The last area again", "last area"],
      ["Copy text: drag a box over it", "text"],
      ["Pick a colour", "colour"],
      ["Ruler: measure between edges", "ruler"],
      ["Freeform: draw round what you want", "freeform"],
      ["Scrolling screenshot: pick the part that scrolls", "scrolling"],
      ["Draw on the screen", "draw"],
      ["Magnifier on / off", "magnifier"],
    ] as [string, string][]
  )
    .map(([label, what]) => [keyText(label), what] as [string, string])
    .filter(([k]) => !!k);
  const sheetKey = "F1";
  /** Gesture lines and the keys that use exactly the held modifiers (empty when none is held). */
  const modChip = (() => {
    const h = { shift: held.shift, ctrl: held.ctrl, alt: held.alt };
    if (!h.shift && !h.ctrl && !h.alt) return [] as string[];
    const lines = modGestures({ phase, pick, zoomed }, h);
    const keys: string[] = [];
    const prefix = `${[h.ctrl && "Ctrl", h.shift && "Shift", h.alt && "Alt"].filter(Boolean).join("+")}+`;
    for (const s of keyList) {
      if (s.mouse || !inPhase(s, phase) || (s.when && !s.when())) continue;
      for (const c of splitKeys(effectiveKeys("snip", s))) {
        const rest = comboRest(c, h);
        if (!rest || /^(Arrow|\d$)/.test(rest)) continue;
        keys.push(`${prefix}${rest} ${s.label.charAt(0).toLowerCase()}${s.label.slice(1)}`);
        break;
      }
    }
    if (keys.length) lines.push(keys.slice(0, 6).join(" · "));
    return lines;
  })();

  return (
    <div
      className="fixed inset-0 select-none overflow-hidden bg-black"
      style={{ cursor: sel ? "default" : pick === "colour" ? "cell" : "crosshair" }}
      onContextMenu={(e) => {
        // Right-click on the picked area: its menu (the habit of every editor); with no area the picking layer cancels.
        if (!sel || hub || busy || editing || (e.target as HTMLElement).closest("[data-testid=snip-bar]")) return;
        e.preventDefault();
        setPop(null);
        setCtx({ x: e.clientX, y: e.clientY });
      }}
    >
      <img src={capture.image} alt="" draggable={false} className="pointer-events-none absolute inset-0 h-full w-full" />

      {/* Dim everything except the live rectangle. */}
      {zoomed && sel ? null : liveCss ? (
        <div
          className="pointer-events-none absolute rounded-[1px]"
          data-kind={sel ? "area" : undefined}
          data-testid={sel ? "snip-area" : undefined}
          style={{
            ...liveCss,
            boxShadow: `0 0 0 99999px rgba(5,6,10,${dim})`,
            outline: sel ? "1px solid rgba(255,255,255,0.9)" : pick === "text" ? "2px dashed #f5c542" : pick === "live" ? "2px dashed #4cc38a" : pick === "scroll" ? "2px dashed #6b80e4" : "2px solid #6b80e4",
          }}
        />
      ) : (
        <div className="pointer-events-none absolute inset-0" style={{ background: `rgba(5,6,10,${pick === "colour" || pick === "ruler" ? 0.15 : dim})` }} />
      )}

      {!sel && (
        <>
          <div
            className="absolute inset-0"
            onPointerDown={onPickDown}
            onPointerMove={onPickMove}
            onPointerUp={onPickUp}
            onPointerLeave={() => setCursor(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              cancel();
            }}
          />
          {cross && cursor && (
            <>
              <div className="pointer-events-none absolute inset-x-0 h-px bg-white/45" style={{ top: cursor.cy }} />
              <div className="pointer-events-none absolute inset-y-0 w-px bg-white/45" style={{ left: cursor.cx }} />
            </>
          )}
          {outline && outline.length > 1 && (
            <svg className="pointer-events-none absolute inset-0 h-full w-full" data-testid="snip-outline">
              <polygon points={outline.map(([x, y]) => `${x / scale},${y / scale}`).join(" ")} fill="rgba(107,128,228,0.18)" stroke="#fff" strokeWidth="1.5" strokeDasharray="5 4" strokeLinejoin="round" />
            </svg>
          )}
          {drag && liveCss && live && (
            <div
              className="pointer-events-none absolute rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] text-white"
              style={{ left: liveCss.left, top: Math.max(0, liveCss.top - 22) }}
            >
              {live.w} × {live.h}
              {modText && <span className="ml-2 text-[#9fb0ff]">{modText}</span>}
            </div>
          )}
          {pick === "ruler" && cursor && img && !busy && (
            <SnipRuler
              img={img}
              px={cursor.px}
              py={cursor.py}
              scale={scale}
              tol={RULER_TOLERANCES[rulerTol]}
              // A line only once the press moved (a click measures the spacing).
              line={drag && Math.max(Math.abs(drag.x2 - drag.x1), Math.abs(drag.y2 - drag.y1)) >= 6 * scale ? { x1: drag.x1, y1: drag.y1 } : null}
              snap={held.shift}
              onText={onRulerText}
            />
          )}
          {cursor && magAt && (mag || pick === "colour") && !busy && (
            <Magnifier img={img} px={cursor.px} py={cursor.py} origin={origin} at={magAt} big={pick === "colour"} fmt={fmt} />
          )}
          {/* Key hints (ShareX style), faint; H hides them. Never in the picture. */}
          {hints && !hub && pick === "area" && !drag && (
            <div
              className="absolute z-10 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full bg-black/45 py-0.5 pl-3 pr-1 text-[11px] text-white/60"
              style={{ left: work.x + work.w / 2, top: work.y + work.h - 40, maxWidth: work.w - 24 }}
              data-testid="snip-hints"
            >
              <span className="min-w-0 overflow-hidden text-ellipsis">
              {hintKeys.map(([k, what]) => (
                <span key={what} className="mr-2.5">
                  <span className="font-mono text-white/80">{k}</span> {what}
                </span>
              ))}
              <span className="mr-2.5">
                <span className="font-mono text-white/80">{sheetKey}</span> all keys
              </span>
              <span>
                <span className="font-mono text-white/80">{keyText("Key hints on / off")}</span> hide this
              </span>
              </span>
              <CloseX testid="snip-hints-x" onClick={() => setHints(false)} className="text-white/70" />
            </div>
          )}
        </>
      )}

      {/* What Shift, Ctrl and Alt do right now: the gestures, then the keys that use exactly the held modifiers. */}
      {modChip.length > 0 && !drag && !areaDragging && !hub && !sheet && !editing && (
        <div
          className="pointer-events-none absolute z-30 flex -translate-x-1/2 flex-col items-center gap-0.5 rounded-lg bg-black/80 px-3 py-1.5 text-center text-[11.5px] text-[#c9d2ff] shadow-xl"
          style={{ left: work.x + work.w / 2, top: work.y + work.h - 104, maxWidth: work.w - 24 }}
          data-testid="snip-mod-chip"
        >
          {modChip.map((l) => (
            <span key={l}>{l}</span>
          ))}
        </div>
      )}
      {!drag && !hub && fb.collapsed && (
        <button
          ref={fb.ref as React.RefObject<HTMLButtonElement>}
          type="button"
          {...fb.grip}
          onKeyDown={(e) => e.key === "Enter" && fb.toggleCollapsed()}
          className="absolute z-20 grid h-8 w-8 touch-none place-items-center rounded-lg border border-white/15 bg-[#1c1e25]/95 text-white/80 shadow-2xl hover:text-white"
          style={fb.style}
          title={tipOf("Show the capture bar (click). Drag to move it, double-click: back to the top", "Collapse the bar to a tiny button, and back")}
          aria-label="Show the capture bar"
          data-testid="snip-bar-mini"
        >
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round">
            <path d="M2.5 4h11M2.5 8h11M2.5 12h7" />
          </svg>
        </button>
      )}
      {!drag && !hub && !fb.collapsed && (
        <div
          ref={fb.ref as React.RefObject<HTMLDivElement>}
          className={cn(
            "absolute z-20 flex w-max flex-wrap items-center justify-center gap-1 rounded-xl border border-white/10 bg-[#1c1e25]/95 p-1.5 text-[12px] text-white shadow-2xl transition-opacity duration-500",
            fade && "!opacity-0",
            // Over the area you picked it steps back (full again under the mouse), so it never hides what you capture.
            sel && overlaps(fb.box, cssRect(sel)) && "opacity-40 hover:opacity-100",
          )}
          style={{ ...fb.style, maxWidth: work.w - 16 }}
          data-testid="snip-bar"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div
            {...fb.grip}
            className={cn("grid h-7 w-4 shrink-0 touch-none place-items-center text-white/35", fb.locked ? "cursor-not-allowed" : "cursor-grab hover:text-white/80")}
            title={fb.locked ? tipOf("The bar is locked", "Lock the bar where it is, or unlock it") : "Drag to move the bar (it stays there on this screen) · double-click: back to the top"}
            data-testid="snip-bar-grip"
          >
            <svg viewBox="0 0 6 14" className="h-3.5 w-1.5 fill-current">
              <circle cx="1.5" cy="2" r="1" /><circle cx="4.5" cy="2" r="1" /><circle cx="1.5" cy="7" r="1" /><circle cx="4.5" cy="7" r="1" /><circle cx="1.5" cy="12" r="1" /><circle cx="4.5" cy="12" r="1" />
            </svg>
          </div>
          <button
            type="button"
            title={`Capture hub: recent clips, save replay, quick settings, Home (Tab${capture.hub_key ? `, or ${capture.hub_key} again` : ""})`}
            disabled={!!busy}
            onClick={openHub}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-white/75 hover:bg-white/10 hover:text-white"
            data-testid="snip-hub-open"
          >
            <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current">
              <rect x="2" y="2" width="5" height="5" rx="1.2" />
              <rect x="9" y="2" width="5" height="5" rx="1.2" />
              <rect x="2" y="9" width="5" height="5" rx="1.2" />
              <rect x="9" y="9" width="5" height="5" rx="1.2" />
            </svg>
            Hub
          </button>
          <div className="mx-0.5 h-6 w-px bg-white/15" />
          <div className="flex rounded-lg bg-black/30 p-0.5">
            {(
              [
                ["shot", "Screenshot", "M2 5h3l1.5-2h3L11 5h3v8H2zM8 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z"],
                ["rec", "Record", "M8 13A5 5 0 1 0 8 3a5 5 0 0 0 0 10z"],
              ] as const
            ).map(([id, label, icon]) => (
              <button
                key={id}
                type="button"
                disabled={!!busy}
                aria-pressed={mode === id}
                title={id === "rec" ? "Record: drag an area to record" : "Screenshot: take a picture"}
                onClick={() => {
                  setMode(id);
                  if (id === "rec") setPick("area");
                }}
                className={cn(
                  "flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors",
                  mode === id ? "bg-[#5d72db] text-white" : "text-white/70 hover:bg-white/10",
                )}
              >
                <svg
                  viewBox="0 0 16 16"
                  className={cn("h-3.5 w-3.5", id === "rec" ? "fill-current" : "fill-none stroke-current")}
                  strokeWidth="1.5"
                >
                  <path d={icon} />
                </svg>
                {label}
              </button>
            ))}
          </div>
          {!sel && mode === "shot" && (
            <>
              <button
                type="button"
                title={tipOf("Copy text: drag a box over it, or click a window", "Copy text: drag a box over it")}
                disabled={!!busy}
                onClick={actions.textMode}
                className={cn(barBtn, pick === "text" && "bg-white/15 text-white")}
                data-testid="snip-text"
              >
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round">
                  <path d="M3 4V2.5h10V4M8 2.5v11M6 13.5h4" />
                </svg>
                Text
              </button>
              <button
                type="button"
                title={tipOf("Pick a colour: click anywhere, its colour is copied", "Pick a colour")}
                disabled={!!busy}
                onClick={actions.colourMode}
                className={cn(barBtn, pick === "colour" && "bg-white/15 text-white")}
                data-testid="snip-colour"
              >
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10 2.5l3.5 3.5-1.5 1.5-3.5-3.5zM9 6l-6 6v1.5h1.5l6-6" />
                </svg>
                Colour
              </button>
              <button
                type="button"
                title={tipOf("Ruler: point between edges to measure, drag a line; a click copies it", "Ruler: measure between edges")}
                disabled={!!busy}
                onClick={actions.rulerMode}
                className={cn(barBtn, pick === "ruler" && "bg-white/15 text-white")}
                data-testid="snip-ruler-mode"
              >
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2 10.5L10.5 2 14 5.5 5.5 14zM5 7.5l1.5 1.5M7 5.5l1 1M9 3.5l1.5 1.5" />
                </svg>
                Ruler
              </button>
              <button
                type="button"
                title={tipOf("Freeform: draw round what you want; the rest turns see-through", "Freeform: draw round what you want")}
                disabled={!!busy}
                onClick={actions.freeMode}
                className={cn(barBtn, pick === "free" && "bg-white/15 text-white")}
                data-testid="snip-free-mode"
              >
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 9c-1-3 1-6 4-6s3 2 6 2 1 4-1 6-4 2-6 2-2-3-3-4z" strokeDasharray="2 2" />
                </svg>
                Free
              </button>
              {!noFocus && !layered.current && (
                <button
                  type="button"
                  title={tipOf("Scrolling screenshot: pick the part of a window that scrolls; Lastshot scrolls it and makes one tall screenshot", "Scrolling screenshot: pick the part that scrolls")}
                  disabled={!!busy}
                  onClick={actions.scrollMode}
                  className={cn(barBtn, pick === "scroll" && "bg-white/15 text-white")}
                  data-testid="snip-scroll-mode"
                >
                  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4 2h8v12H4zM8 5v6M6 9l2 2 2-2" />
                  </svg>
                  Scroll
                </button>
              )}
            </>
          )}
          {!sel && (
            <button
              type="button"
              title={tipOf("Draw on the live screen: pen, arrows, boxes, text, spotlight", "Draw on the screen")}
              disabled={!!busy}
              onClick={drawOnScreen}
              className={barBtn}
              data-testid="snip-draw"
            >
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 13c2-1 3-5 5-6s3 2 5 0" />
              </svg>
              Draw
            </button>
          )}
          {!sel && pick === "colour" && (
            <div className="flex rounded-lg bg-black/30 p-0.5" title="What a click copies" role="group" aria-label="What a click copies">
              {COLOUR_FORMATS.map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFmt(f)}
                  className={cn("rounded-md px-2 py-1 font-mono text-[11px]", fmt === f ? "bg-white/20 text-white" : "text-white/65 hover:bg-white/10")}
                >
                  {f.toUpperCase()}
                </button>
              ))}
            </div>
          )}
          {!sel && pick === "ruler" && (
            <div className="flex rounded-lg bg-black/30 p-0.5" title="How near a colour still counts as the same (Exact for flat UI, Loose for photos and soft edges)">
              {["Exact", "Near", "Loose"].map((t, i) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setRulerTol(i)}
                  className={cn("rounded-md px-2 py-1 text-[11px]", rulerTol === i ? "bg-white/20 text-white" : "text-white/65 hover:bg-white/10")}
                  data-testid={`snip-ruler-tol-${i}`}
                >
                  {t}
                </button>
              ))}
            </div>
          )}
          {!sel && pick === "text" && (() => {
            const m = ocrLanguageMenu(langs, lang);
            return (
              <span className="relative">
                <select
                  value={m.value}
                  onChange={(e) => (e.target.value === "+add" ? setAddLang({ tag: m.addable.find((l) => l.tag.startsWith("en"))?.tag ?? m.addable[0]?.tag ?? "", busy: false }) : setLang(e.target.value))}
                  title="Text language (English unless you pick another)"
                  data-testid="snip-ocr-lang"
                  className="rounded-lg border border-white/15 bg-black/30 px-1.5 py-1 text-[11px] text-white/85"
                >
                  <option value="en">English{m.english || !langs.length ? "" : " (not installed)"}</option>
                  {m.more.length > 0 && (
                    <optgroup label="More languages">
                      {m.more.map((l) => (
                        <option key={l.tag} value={l.tag}>
                          {l.name || l.tag}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <option value="+add">Add a language…</option>
                </select>
                {addLang && (
                  <div className="absolute left-0 top-full z-30 mt-2 w-[300px] rounded-lg border border-white/15 bg-[#14161c] p-3 text-[11.5px] leading-relaxed text-white/80 shadow-2xl" data-testid="snip-ocr-add">
                    <div className="mb-1 flex items-start justify-between gap-2 font-semibold text-white">
                      Read text in another language
                      <CloseX onClick={() => setAddLang(null)} className="h-5 w-5 text-white/70" />
                    </div>
                    <p>Windows reads text in the languages it has. Add one here: Windows asks once for admin rights, then downloads it (a few MB).</p>
                    <div className="mt-2 flex items-center gap-1.5">
                      <select value={addLang.tag} onChange={(e) => setAddLang({ ...addLang, tag: e.target.value, err: undefined })} className="min-w-0 flex-1 rounded-md border border-white/15 bg-black/40 px-1.5 py-1 text-white/90">
                        {m.addable.map((l) => (
                          <option key={l.tag} value={l.tag}>
                            {l.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={addLang.busy || !addLang.tag}
                        onClick={() => {
                          const tag = addLang.tag;
                          setAddLang({ ...addLang, busy: true, err: undefined });
                          lastshot.ocrInstallLanguage(tag).then(
                            (list) => {
                              setLangs(list);
                              setLang(tag);
                              setAddLang(null);
                              say(`Added. Text is now read in ${WINDOWS_OCR_LANGUAGES.find((l) => l.tag === tag)?.name ?? tag}.`);
                            },
                            (e) => setAddLang((a) => (a ? { ...a, busy: false, err: errSentence(e) } : a)),
                          );
                        }}
                        className="rounded-md bg-[#4f7cff] px-2 py-1 font-semibold text-white disabled:opacity-50"
                      >
                        {addLang.busy ? "Adding…" : "Add"}
                      </button>
                    </div>
                    {addLang.err && <p className="mt-1.5 text-[#ffd479]">{addLang.err}</p>}
                    <div className="mt-2 flex justify-end">
                      <button type="button" onClick={() => setAddLang(null)} className="rounded-md px-2 py-0.5 text-white/70 hover:text-white">
                        Close
                      </button>
                    </div>
                  </div>
                )}
              </span>
            );
          })()}
          <div className="mx-1 h-6 w-px bg-white/15" />
          {/* On a small screen the hint goes; the buttons (and ✕) always fit. */}
          <span className={cn("max-w-[420px] truncate whitespace-nowrap px-1 text-white/75", work.w < 820 && "hidden", notice && "text-[#ffd479]")} data-testid="snip-hint">
            {busy ?? notice ?? (sel ? (mode === "rec" ? "Drag to move or size · click outside to start over" : "Drag to move or size · pick a tool to mark up · double-click copies and closes · click outside to start over") : pickHint)}
          </span>
          {!sel && (
            <>
              <button type="button" title={tipOf(mons.length > 1 ? "This whole screen" : "The whole screen", "This whole screen")} disabled={!!busy} onClick={() => selectScreen(null)} className={barBtn} data-testid="snip-screen">
                Full screen
              </button>
              {mons.length > 1 && (
                <button type="button" title={tipOf("Every screen at once")} disabled={!!busy} onClick={selectAll} className={barBtn} data-testid="snip-all">
                  All screens
                </button>
              )}
            </>
          )}
          {!sel && (
            <div className="relative">
              <button type="button" title="More: last area, delay, magnifier, keys" onClick={() => setPop(pop === "more" ? null : "more")} className={cn(barBtn, pop === "more" && "bg-white/15")} data-testid="snip-pick-more">
                ⋯
              </button>
              {pop === "more" && (
                <div data-pop="" className="absolute right-0 top-full z-30 mt-1 w-[250px] rounded-lg border border-white/10 bg-[#1c1e25] p-1 shadow-2xl" data-testid="snip-pick-menu">
                  <button type="button" className={menuItem} onClick={() => (setPop(null), void selectLast())}>
                    {check(false)}The last area again{menuKey(keyText("The last area again"))}
                  </button>
                  {([[3, "Screenshot in 3 seconds", keyText("Screenshot in 3 seconds")], [5, "Screenshot in 5 seconds", keyText("Screenshot in 5 seconds")], [10, "Screenshot in 10 seconds", keyText("Screenshot in 10 seconds")]] as const).map(([s, delayLabel, delayKey]) => (
                    <button
                      key={s}
                      type="button"
                      className={menuItem}
                      disabled={!isTauri()}
                      onClick={() => void lastshot.snipDelay(s, mode).catch((e) => say(errSentence(e)))}
                      data-testid={`snip-delay-${s}`}
                    >
                      {check(false)}{mode === "rec" ? `Record in ${s} seconds` : delayLabel}{menuKey(delayKey)}
                    </button>
                  ))}
                  <div className="my-1 h-px bg-white/10" />
                  <button type="button" className={menuItem} onClick={() => setMag(!mag)}>
                    {check(mag)}Magnifier{menuKey(keyText("Magnifier on / off"))}
                  </button>
                  <button type="button" className={menuItem} onClick={() => setCross(!cross)}>
                    {check(cross)}Crosshair lines{menuKey(keyText("Crosshair lines on / off"))}
                  </button>
                  <div className="flex items-center gap-1 px-2 py-1.5 text-[12px] text-white/70" title="How dark everything outside the box is">
                    <span className="w-3" />
                    <span className="mr-auto">Dim</span>
                    {([["Light", 0.25], ["Medium", 0.55], ["Dark", 0.8]] as const).map(([l, v]) => (
                      <button key={l} type="button" className={cn("rounded px-1.5 py-0.5 text-[11px]", nearestDim(dim) === v ? "bg-white/20 text-white" : "hover:bg-white/10")} onClick={() => setDim(v)} data-testid={`snip-dim-${l.toLowerCase()}`}>
                        {l}
                      </button>
                    ))}
                  </div>
                  <div className="px-2 pb-1 pt-0.5 pl-7 text-[10.5px] leading-snug text-white/40">While dragging: Shift keeps a square, Ctrl makes 16:9, Ctrl+Shift makes 4:3, Alt draws from the centre.</div>
                  <button
                    type="button"
                    className={menuItem}
                    title="Draw Lastshot's own bars, frames and overlays into screenshots and recordings (for tutorials). Off by default."
                    onClick={() =>
                      void lastshot
                        .updateSettings({ showUiInCaptures: !appSettings?.showUiInCaptures })
                        .then(setAppSettings)
                        .catch((e) => say(errSentence(e)))
                    }
                    data-testid="snip-ui-in-captures"
                  >
                    {check(!!appSettings?.showUiInCaptures)}Show Lastshot's bars in captures
                  </button>
                  <button type="button" className={menuItem} onClick={() => setHints(!hints)}>
                    {check(hints)}Key hints at the bottom{menuKey(keyText("Key hints on / off"))}
                  </button>
                  <button type="button" className={menuItem} onClick={() => (setPop(null), toggleSheet("keys"))}>
                    {check(false)}All keys{menuKey(sheetKey)}
                  </button>
                </div>
              )}
            </div>
          )}
          {sel && (
            <button
              type="button"
              title={shapesRef.current.length ? "Pick a different area (the marks you drew are dropped)" : "Pick a different area (Esc steps back to picking)"}
              disabled={!!busy}
              onClick={() => stepBack()}
              className={barBtn}
              data-testid="snip-repick"
            >
              <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M2.5 2.5v4h4M3 6.5a5.5 5.5 0 1 1-.5 4" />
              </svg>
              Re-pick
            </button>
          )}
          <button
            type="button"
            title={tipOf(fb.locked ? "Unlock the bar so it can be moved" : "Lock the bar where it is", "Lock the bar where it is, or unlock it")}
            aria-label={fb.locked ? "Unlock the bar" : "Lock the bar"}
            aria-pressed={fb.locked}
            onClick={fb.toggleLocked}
            className={cn("grid h-7 w-7 place-items-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white", fb.locked && "bg-white/15 text-white")}
            data-testid="snip-bar-lock"
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round">
              <rect x="3.5" y="7" width="9" height="6.5" rx="1.3" />
              <path d={fb.locked ? "M5.5 7V5a2.5 2.5 0 0 1 5 0v2" : "M5.5 7V5a2.5 2.5 0 0 1 4.9-.7"} />
            </svg>
          </button>
          <button
            type="button"
            title={tipOf("Collapse the bar to a tiny button: it covers nothing, one click or the key brings it back", "Collapse the bar to a tiny button, and back")}
            aria-label="Collapse the bar"
            onClick={fb.toggleCollapsed}
            className="grid h-7 w-7 place-items-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white"
            data-testid="snip-bar-collapse"
          >
            <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round">
              <path d="M3.5 8h9" />
            </svg>
          </button>
          <button
            type="button"
            title={`All keys for this screen (${sheetKey} or ?)`}
            aria-label="All keys"
            onClick={() => toggleSheet("keys")}
            className={cn("grid h-7 w-7 place-items-center rounded-lg font-semibold text-white/75 hover:bg-white/10 hover:text-white", sheet && "bg-white/15 text-white")}
            data-testid="snip-keys"
          >
            ?
          </button>
          <button
            type="button"
            title={tipOf("Cancel", sel ? (mode === "rec" ? "Cancel the recording" : "Drop the selection, or cancel") : "Cancel the screenshot")}
            onClick={cancel}
            className="rounded-lg px-2 py-1.5 text-white/70 hover:bg-white/10"
          >
            ✕
          </button>
        </div>
      )}

      {sel && (
        <>
          {zoomed && <div className="pointer-events-none absolute inset-0 bg-[#0a0c10]" />}
          {/* The selection in the viewer: wheel zooms (to single pixels),
              Alt+drag or the middle button pans. The viewer's own tools
              (turn, mirror, picker, measure…) are behind "Zoom and view
              tools" in the … menu; their keys always work. */}
          <Viewer
            className="absolute inset-0"
            source={canvasRef.current}
            version={canvasVersion}
            name="Lastshot screenshot"
            background="none"
            leftDragPans={false}
            bar={viewTools ? "show" : "none"}
            barPlace="bottom"
            // The picture lies exactly over the screen here, so the bar floats.
            barLayout="overlay"
            barBox={work}
            exportKeys={false}
            apiRef={viewer}
            homeView={(c) => viewForRect(c, cssRect(sel))}
            onViewChange={(v, _st, _c, fitted) => {
              setVv(v);
              // "Zoomed" = the user moved the view (or turned / mirrored it).
              // Not a comparison with the area's place: while the area is
              // being resized the view lags it by a frame, and that must not
              // hide the handles mid-drag.
              setZoomed(!fitted || Math.abs(normAngle(v.rot)) > 0.01 || v.flipH || v.flipV);
            }}
            onDoubleClick={quickCopy}
          />
          {lasso && layerView && sel && sameBox(lasso.box, sel) && (
            <svg className="pointer-events-none absolute inset-0 h-full w-full" data-testid="snip-lasso">
              {/* The part of the box outside the outline: dimmed like the rest of the screen; the outline is dashed. */}
              <path
                fillRule="evenodd"
                fill={`rgba(5,6,10,${dim})`}
                d={`M${layerView.ox},${layerView.oy}h${sel.w * layerView.scale}v${sel.h * layerView.scale}h${-sel.w * layerView.scale}z ${lasso.pts.map(([x, y], i) => `${i ? "L" : "M"}${layerView.ox + (x - sel.x) * layerView.scale},${layerView.oy + (y - sel.y) * layerView.scale}`).join(" ")}z`}
                stroke="rgba(255,255,255,0.9)"
                strokeWidth="1"
                strokeDasharray="5 4"
              />
            </svg>
          )}
          {mode === "shot" && layerView && (
            <div
              className={cn("absolute inset-0", viewTools && "bottom-12")}
              style={{ pointerEvents: space || holdZ ? "none" : "auto" }}
              onPointerDownCapture={onLayerDownCapture}
              onWheel={(e) => {
                // The wheel zooms the viewer underneath.
                const el = e.currentTarget.previousElementSibling as HTMLElement | null;
                el?.dispatchEvent(
                  new WheelEvent("wheel", { deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, clientX: e.clientX, clientY: e.clientY, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, bubbles: true, cancelable: true }),
                );
              }}
              onDoubleClick={quickCopy}
            >
              <AnnotationLayer
                keyFor={keyText}
                className="absolute inset-0"
                shapes={shapes}
                content={{ w: sel.w, h: sel.h }}
                view={layerView}
                tool={tool}
                style={style}
                selected={picked}
                onSelect={setPicked}
                onChange={(changed, commit) => {
                  const by = new Map(changed.map((x) => [x.id, x]));
                  commitShapes(
                    shapesRef.current.map((x) => by.get(x.id) ?? x),
                    commit ? (gesture.current ? "end" : "once") : "live",
                    "Edit",
                  );
                }}
                onCreate={(x) => {
                  commitShapes([...shapesRef.current, x], "once", "Add");
                  setPicked([x.id]);
                }}
                onDelete={(ids) => {
                  const set = new Set(ids);
                  commitShapes(shapesRef.current.filter((x) => !set.has(x.id)), "once", "Delete");
                  setPicked([]);
                }}
                editing={editing}
                setEditing={setEditing}
                nextStep={shapes.filter((x) => x.kind === "step").reduce((m, x) => Math.max(m, x.n ?? 0), 0) + 1}
                penTarget={(tool === "pen" || tool === "highlight") && picked.length === 1 && shapes.find((x) => x.id === picked[0])?.kind === tool ? picked[0] : null}
                onToolDone={() => setTool("select")}
                emptyCursor={zoomed ? undefined : "move"}
                onEmptyPointer={(e) => {
                  // A plain drag on empty space inside the area moves the area (Lightshot, Snagit, ShareX);
                  // Shift / Ctrl keep the box-select of objects.
                  if (zoomed || e.shiftKey || e.ctrlKey || e.altKey) return false;
                  e.preventDefault();
                  setPicked([]);
                  startAreaDrag("move", e);
                  return true;
                }}
                onRevert={() => {
                  if (!gesture.current) return;
                  shapesRef.current = gesture.current;
                  gesture.current = null;
                  setShapesState(shapesRef.current);
                  setHv((x) => x + 1);
                }}
              />
            </div>
          )}

          {/* The area's handles and its size (drag ⠿ to move it; or drag inside it). */}
          {!zoomed && liveCss && (
            <>
              {mode === "rec" && (
                <div
                  className="absolute z-[12]"
                  style={{ ...liveCss, cursor: "move" }}
                  title="Drag to move the area. Start recording with the Start recording button or Enter."
                  onPointerDown={onHandleDown("move")}
                  data-testid="snip-rec-move"
                />
              )}
              {/* The whole edges size it, not only the little handles (Photoshop, ShareX). */}
              {(["n", "s", "w", "e"] as Handle[]).map((h) => {
                const horiz = h === "n" || h === "s";
                const T = 10;
                return (
                  <div
                    key={"edge-" + h}
                    className="absolute z-[14]"
                    style={{
                      left: horiz ? liveCss.left : (h === "w" ? liveCss.left : liveCss.left + liveCss.width) - T / 2,
                      top: horiz ? (h === "n" ? liveCss.top : liveCss.top + liveCss.height) - T / 2 : liveCss.top,
                      width: horiz ? liveCss.width : T,
                      height: horiz ? T : liveCss.height,
                      cursor: horiz ? "ns-resize" : "ew-resize",
                    }}
                    onPointerDown={onHandleDown(h)}
                    data-testid={"snip-edge-" + h}
                  />
                );
              })}
              {HANDLES.map((h) => {
                const x = h.includes("w") ? liveCss.left : h.includes("e") ? liveCss.left + liveCss.width : liveCss.left + liveCss.width / 2;
                const y = h.includes("n") ? liveCss.top : h.includes("s") ? liveCss.top + liveCss.height : liveCss.top + liveCss.height / 2;
                const cur = h === "n" || h === "s" ? "ns-resize" : h === "e" || h === "w" ? "ew-resize" : h === "nw" || h === "se" ? "nwse-resize" : "nesw-resize";
                return (
                  <div
                    key={h}
                    className="absolute z-[15] h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-[2px] border border-[#2a3050] bg-white shadow"
                    style={{ left: x, top: y, cursor: cur }}
                    onPointerDown={onHandleDown(h)}
                    data-testid={`snip-handle-${h}`}
                  />
                );
              })}
              <div
                className="absolute z-[15] flex items-center overflow-visible rounded-md bg-black/75 font-mono text-[11px] text-white shadow"
                style={{ left: liveCss.left, top: liveCss.top >= work.y + 96 ? liveCss.top - 26 : liveCss.top + 6 }}
                onPointerDown={(e) => e.stopPropagation()}
              >
                <span
                  className="cursor-move px-1.5 py-0.5 text-white/60 hover:text-white"
                  title="Drag to move the area (or drag inside it, or hold Space; arrow keys nudge, Ctrl+arrows size it)"
                  onPointerDown={onHandleDown("move")}
                  data-testid="snip-move"
                >
                  ⠿ Move
                </span>
                <button type="button" className="rounded-r-md px-1.5 py-0.5 hover:bg-white/15" title="Type a size, or pick one" onClick={() => setPop(pop === "size" ? null : "size")} data-testid="snip-size">
                  {sel.w} × {sel.h}
                </button>
                {areaDragging && modText && <span className="px-1.5 text-[#9fb0ff]">{modText}</span>}
                {pop === "size" && (
                  <SizePop
                    sel={sel}
                    origin={origin}
                    onPos={(x, y) => {
                      const next = moveBox(sel, x - origin[0] - sel.x, y - origin[1] - sel.y, picBounds);
                      recordArea(sel, next);
                      changeArea(next);
                    }}
                    onSize={(w, h) => {
                      const next = sizeBox(sel, w, h, picBounds);
                      recordArea(sel, next);
                      changeArea(next);
                    }}
                    onClose={() => setPop(null)}
                  />
                )}
              </div>
            </>
          )}

          {zoomed && !viewTools && (
            <button
              type="button"
              className="absolute z-20 -translate-x-1/2 rounded-full bg-black/75 px-3 py-1 text-[11.5px] text-white/85 hover:bg-black/90"
              style={{ left: work.x + work.w / 2, top: work.y + work.h - 44 }}
              title="Back to the area as it lies on the screen (0)"
              onClick={() => viewer.current?.fit()}
              data-testid="snip-unzoom"
            >
              Zoomed: back to fit <span className="font-mono text-white/50">0</span>
            </button>
          )}

          {mode === "rec" ? (
            <div
              className="absolute z-10 flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#1c1e25]/95 p-1.5 text-white shadow-2xl"
              style={toolbarStyle}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <span className="whitespace-nowrap px-2 text-[12px] text-white/80">
                Record this area · <span className="font-mono">{sel.w} × {sel.h}</span>
              </span>
              {appSettings && (
                <QuickSettings
                  tone="overlay"
                  className="flex-nowrap"
                  settings={appSettings}
                  which={["sound", "countdown"]}
                  drop={(toolbarStyle?.top ?? 0) > work.y + work.h / 2 ? "up" : "down"}
                  onPatch={(p) =>
                    lastshot
                      .updateSettings(p)
                      .then(setAppSettings)
                      .catch((e) => say(errSentence(e)))
                  }
                  onAdvanced={(section) => {
                    void openPage(`lastshot://settings/${section}`);
                    cancel();
                  }}
                />
              )}
              <button
                type="button"
                title={tipOf("Cancel", "Cancel the recording")}
                onClick={cancel}
                className="rounded-lg px-2 py-1.5 text-[12px] text-white/80 hover:bg-white/10"
              >
                Cancel
              </button>
              <button
                type="button"
                title={`${tipOf("Start recording")}. Stop it from the control bar, the Home page or the record shortcut.`}
                disabled={!!busy}
                onClick={() => void startRecording()}
                className="flex items-center gap-1.5 rounded-lg bg-[#5d72db] px-3 py-1.5 text-[12px] font-semibold hover:bg-[#6f83e8] disabled:opacity-60"
              >
                <span className="h-2 w-2 rounded-full bg-[#ff6b70]" />
                {busy ?? "Start recording"}
              </button>
            </div>
          ) : (
            <div
              ref={markBar}
              className="absolute z-10 flex flex-wrap items-center gap-1 rounded-xl border border-white/10 bg-[#1c1e25]/95 p-1.5 text-white shadow-2xl"
              style={toolbarStyle}
              onPointerDown={(e) => e.stopPropagation()}
              data-testid="snip-markup-bar"
            >
              {MAIN_TOOLS.map((id) => {
                const t = TOOLS.find((x) => x.id === id)!;
                return (
                  <button
                    key={t.id}
                    type="button"
                    title={`${t.label}${keyOf(t.id) ? ` (${keyOf(t.id)})` : ""}`}
                    aria-label={t.label}
                    aria-pressed={tool === t.id}
                    onClick={() => setTool(t.id)}
                    className={cn("grid h-8 w-8 place-items-center rounded-lg transition-colors", tool === t.id ? "bg-[#5d72db] text-white" : "text-white/75 hover:bg-white/10")}
                    data-testid={`snip-tool-${t.id}`}
                  >
                    <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                      <path d={t.icon} />
                    </svg>
                  </button>
                );
              })}
              <div className="relative">
                {(() => {
                  const cur = MORE_TOOLS.includes(tool) ? TOOLS.find((x) => x.id === tool) : null;
                  return (
                    <button
                      type="button"
                      title={cur ? `${cur.label} (more tools: ellipse, line, pixelate, spotlight)` : "More tools: ellipse, line, pixelate, spotlight"}
                      aria-label={cur ? `${cur.label}, more tools` : "More tools"}
                      onClick={() => setPop(pop === "tools" ? null : "tools")}
                      className={cn("flex h-8 items-center gap-0.5 rounded-lg px-1.5 transition-colors", cur ? "bg-[#5d72db] text-white" : "text-white/75 hover:bg-white/10")}
                      data-testid="snip-more-tools"
                    >
                      {cur ? (
                        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                          <path d={cur.icon} />
                        </svg>
                      ) : (
                        <span className="text-[12px]">More</span>
                      )}
                      <span className="text-[9px]">▾</span>
                    </button>
                  );
                })()}
                {pop === "tools" && (
                  <div data-pop="" className="absolute left-0 top-full z-30 mt-1 w-[210px] rounded-lg border border-white/10 bg-[#1c1e25] p-1 shadow-2xl">
                    {MORE_TOOLS.map((id) => {
                      const t = TOOLS.find((x) => x.id === id)!;
                      return (
                        <button key={id} type="button" className={cn(menuItem, tool === id && "bg-white/10")} onClick={() => (setTool(id), setPop(null))}>
                          <svg viewBox="0 0 16 16" className="h-4 w-4 shrink-0 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                            <path d={t.icon} />
                          </svg>
                          {t.label}
                          {menuKey(keyOf(id) ?? "")}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="mx-1 h-6 w-px bg-white/15" />
              <div className="relative">
                <button
                  type="button"
                  title="Colour (also changes the selected objects)"
                  onClick={() => setPop(pop === "colour" ? null : "colour")}
                  className={cn("grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10", pop === "colour" && "bg-white/10")}
                  data-testid="snip-colour-btn"
                >
                  <span className="h-4 w-4 rounded-full border-2 border-white/70" style={{ background: style.color }} />
                </button>
                {pop === "colour" && (
                  <div data-pop="" className="absolute left-0 top-full z-30 mt-1 flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#1c1e25] p-2 shadow-2xl">
                    {PALETTE.map((c) => (
                      <button
                        key={c}
                        type="button"
                        title={c}
                        onClick={() => {
                          setStyle({ color: c });
                          editPicked((x) => ({ ...x, color: c }), "Colour");
                          setPop(null);
                        }}
                        className={cn("h-5 w-5 rounded-full border-2 transition-transform", style.color === c ? "scale-110 border-white" : "border-white/20 hover:scale-105")}
                        style={{ background: c }}
                      />
                    ))}
                    <input
                      type="color"
                      value={/^#[0-9a-f]{6}$/i.test(style.color) ? style.color : "#ff4d4f"}
                      title="Any colour"
                      aria-label="Any colour"
                      onChange={(e) => {
                        setStyle({ color: e.target.value });
                        editPicked((x) => ({ ...x, color: e.target.value }), "Colour");
                      }}
                      className="h-6 w-7 cursor-pointer rounded bg-transparent"
                    />
                    <HexField
                      value={style.color}
                      onApply={(c) => {
                        setStyle({ color: c });
                        editPicked((x) => ({ ...x, color: c }), "Colour");
                      }}
                    />
                  </div>
                )}
              </div>
              <button
                type="button"
                title="Style: width, fill, text size, outline, opacity, turn, flip, order, lock"
                onClick={() => {
                  const open = pop !== "style";
                  setPop(open ? "style" : null);
                  writePref("styleOpen", open ? "1" : "0");
                }}
                className={cn("rounded-lg px-2 py-1.5 text-[12px]", pop === "style" ? "bg-white/15 text-white" : "text-white/80 hover:bg-white/10")}
                data-testid="snip-style"
              >
                Style ▾
              </button>
              <div className="mx-1 h-6 w-px bg-white/15" />
              <button
                type="button"
                title={tipOf(hist.current.undoLabel ? `Undo ${hist.current.undoLabel.toLowerCase()}` : "Undo", "Undo")}
                disabled={!hist.current.undoLabel}
                aria-label="Undo"
                onClick={undo}
                className="grid h-8 w-8 place-items-center rounded-lg text-white/80 hover:bg-white/10 disabled:opacity-30"
                data-testid="snip-undo"
              >
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 3L2 6l3 3M2 6h7.5a4 4 0 0 1 0 8H7" />
                </svg>
              </button>
              <div className="relative">
                <button
                  type="button"
                  title="More: copy text, redo, pin to screen, editor, view tools"
                  onClick={() => setPop(pop === "more" ? null : "more")}
                  className={cn("grid h-8 w-8 place-items-center rounded-lg text-white/80 hover:bg-white/10", pop === "more" && "bg-white/15")}
                  data-testid="snip-more"
                >
                  ⋯
                </button>
                {pop === "more" && (
                  <div data-pop="" className="absolute right-0 top-full z-30 mt-1 w-[270px] rounded-lg border border-white/10 bg-[#1c1e25] p-1 shadow-2xl" data-testid="snip-more-menu">
                    <button type="button" className={menuItem} disabled={!hist.current.redoLabel} onClick={() => (setPop(null), redo())}>
                      {check(false)}Redo{menuKey(keyText("Redo"))}
                    </button>
                    <button type="button" className={menuItem} disabled={!shapes.length} onClick={() => (setPop(null), actions.selectAll())}>
                      {check(false)}Select all objects{menuKey(keyText("Select all objects"))}
                    </button>
                    <button type="button" className={menuItem} onClick={() => (setPop(null), actions.copyKeep())} data-testid="snip-copy-keep">
                      {check(false)}Copy, keep the screenshot open{menuKey(keyText("Copy and keep open"))}
                    </button>
                    <button type="button" className={menuItem} onClick={() => (setPop(null), actions.saveAs())} data-testid="snip-save-as-item">
                      {check(false)}Save as… (pick the folder and format){menuKey(keyText("Save as"))}
                    </button>
                    <div className="my-1 h-px bg-white/10" />
                    <button type="button" className={menuItem} onClick={() => (setPop(null), void copyText(sel))} data-testid="snip-copy-text">
                      {check(false)}Copy the text in it{menuKey(keyText("Copy the text in it"))}
                    </button>
                    <button type="button" className={menuItem} onClick={() => (setPop(null), void copyText(sel, true))} data-testid="snip-copy-table">
                      {check(false)}Copy the text as a table{menuKey(keyText("Copy the text as a table"))}
                    </button>
                    <button type="button" className={menuItem} onClick={() => (setPop(null), void hidePrivate())} data-testid="snip-hide-private">
                      {check(false)}Hide e-mails, phone and card numbers{menuKey(keyText("Hide e-mails, phone and card numbers"))}
                    </button>
                    {isTauri() && !noFocus && !layered.current && (
                      <>
                        <div className="my-1 h-px bg-white/10" />
                        <button type="button" className={menuItem} onClick={() => (setPop(null), sel && void startScroll(sel, false))} data-testid="snip-scroll">
                          {check(false)}Scrolling screenshot: Lastshot scrolls it{menuKey(keyText("Scrolling screenshot of this area"))}
                        </button>
                        <button type="button" className={menuItem} onClick={() => (setPop(null), sel && void startScroll(sel, true))} data-testid="snip-scroll-manual">
                          {check(false)}Scrolling screenshot: I scroll it myself{menuKey(keyText("Scrolling screenshot: I scroll it myself"))}
                        </button>
                      </>
                    )}
                    <div className="my-1 h-px bg-white/10" />
                    {isTauri() && (
                      <button type="button" className={menuItem} onClick={() => (setPop(null), void popOut())}>
                        {check(false)}Pin to screen: on top of other apps{menuKey(keyText("Pin to screen"))}
                      </button>
                    )}
                    {isTauri() && (
                      <button type="button" className={menuItem} onClick={() => (setPop(null), void popOutLiveArea())} data-testid="snip-pop-live">
                        {check(false)}Pin live: mirror this area in a frame
                      </button>
                    )}
                    <button type="button" className={menuItem} onClick={() => (setPop(null), void finish(true, true))}>
                      {check(false)}Open in the editor{menuKey(keyText("Open in the editor"))}
                    </button>
                    <div className="my-1 h-px bg-white/10" />
                    <button type="button" className={menuItem} onClick={() => setViewTools(!viewTools)} data-testid="snip-view-tools">
                      {check(viewTools)}Zoom and view tools (turn, mirror, picker, measure)
                    </button>
                    <button type="button" className={menuItem} onClick={() => (setPop(null), toggleSheet("keys"))}>
                      {check(false)}All keys{menuKey(sheetKey)}
                    </button>
                    <button type="button" className={menuItem} onClick={cancel}>
                      {check(false)}Cancel{menuKey("Esc")}
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                title={`Copy and keep the screenshot open${keyText("Copy and keep open") ? ` (${keyText("Copy and keep open")})` : ""}: paste it, then go on marking up`}
                aria-label="Copy and keep open"
                disabled={!!busy}
                onClick={actions.copyKeep}
                className="grid h-8 w-8 place-items-center rounded-lg text-white/80 hover:bg-white/10 disabled:opacity-30"
                data-testid="snip-copy-keep"
              >
                <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5.5 5.5h7v8h-7zM3.5 10.5v-8h7" />
                </svg>
              </button>
              <button
                type="button"
                title={tipOf("Save to the Screenshots folder and copy", "Save, copy and close")}
                disabled={!!busy}
                onClick={() => void finish(true)}
                className="rounded-lg border border-white/15 px-2.5 py-1.5 text-[12px] font-medium hover:bg-white/10 disabled:opacity-50"
              >
                Save
              </button>
              <button
                type="button"
                title={(() => { const k = keyText("Copy and close"); return `Copy to the clipboard and close (${k && k !== "Enter" ? `${k}, Enter, or a double-click on the area` : "Enter, or a double-click on the area"})`; })()}
                disabled={!!busy}
                onClick={() => void finish(false)}
                className="rounded-lg bg-[#5d72db] px-3 py-1.5 text-[12px] font-semibold hover:bg-[#6b80e4] disabled:opacity-60"
                data-testid="snip-copy"
              >
                {busy ?? "Copy"}
              </button>
            </div>
          )}
          {mode === "shot" && qr.length > 0 && toolbarStyle && (
            <div
              className="absolute z-10 flex max-w-[520px] items-center gap-1.5 rounded-lg border border-white/10 bg-[#1c1e25]/95 px-2 py-1 text-[11.5px] text-white shadow-2xl"
              style={{ top: toolbarStyle.top > (sel.y / scale) ? toolbarStyle.top + barH + 6 : toolbarStyle.top - 34, left: toolbarStyle.left }}
              onPointerDown={(e) => e.stopPropagation()}
              data-testid="snip-qr"
            >
              {(() => {
                const raw = qr[Math.min(qrAt, qr.length - 1)];
                const q = qrInfo(raw);
                return (
                  <>
                    <span className="rounded bg-white/15 px-1 font-mono text-[10px]">{q.kind === "wifi" ? "Wi-Fi" : "QR"}</span>
                    <span className="min-w-0 flex-1 truncate" title={q.kind === "wifi" ? q.label : raw}>
                      {q.label}
                    </span>
                    {qr.length > 1 && (
                      <button type="button" className="rounded px-1.5 py-0.5 font-mono text-[10.5px] text-white/70 hover:bg-white/10" onClick={() => setQrAt((i) => (i + 1) % qr.length)} title="The next code in the area" data-testid="snip-qr-next">
                        {Math.min(qrAt, qr.length - 1) + 1}/{qr.length} ›
                      </button>
                    )}
                    {q.link && (
                      <button type="button" className="rounded px-1.5 py-0.5 hover:bg-white/10" onClick={() => openLink(q.link!)} title="Open the link in your browser">
                        Open
                      </button>
                    )}
                    <button
                      type="button"
                      className="rounded px-1.5 py-0.5 hover:bg-white/10"
                      onClick={() => void lastshot.snipCopyText(q.copy, q.kind === "wifi" ? (q.copyLabel === "Copy password" ? "Wi-Fi password copied" : "Wi-Fi name copied") : "QR code text copied", q.kind === "wifi" ? q.label : q.copy).catch((e) => say(errSentence(e)))}
                    >
                      {q.copyLabel}
                    </button>
                  </>
                );
              })()}
            </div>
          )}
          {mode === "shot" && pop === "style" && (
            <div
              className="absolute z-10 max-h-[60vh] w-[270px] overflow-y-auto rounded-xl border border-white/10 bg-[#1c1e25]/95 p-3 text-white shadow-2xl"
              style={{ top: (toolbarStyle?.top ?? 60) + barH + 8, left: toolbarStyle?.left ?? 8 }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className="-mb-1 flex justify-end">
                <CloseX onClick={() => setPop(null)} className="h-5 w-5 text-white/70" />
              </div>
              <StyleControls
                keyFor={keyText}
                selected={shapes.filter((x) => picked.includes(x.id))}
                style={style}
                onStyle={setStyle}
                tool={tool}
                onPatch={(fn, commit) => {
                  const ids = new Set(picked);
                  commitShapes(shapesRef.current.map((x) => (ids.has(x.id) ? { ...x, ...fn(x) } : x)), commit ? (gesture.current ? "end" : "once") : "live", "Style");
                }}
                arrange={{
                  flip: (axis) => void editPicked((x) => flip(x, axis), "Flip"),
                  rotate: (deg) => void editPicked((x) => rotateBy(x, deg), "Turn"),
                  duplicate: duplicatePicked,
                  remove: () => {
                    const ids = new Set(picked);
                    commitShapes(shapesRef.current.filter((x) => !ids.has(x.id)), "once", "Delete");
                    setPicked([]);
                  },
                  order: (dir) => commitShapes(reorder(shapesRef.current, new Set(picked), dir), "once", "Order"),
                  lock: () => void editPicked((x) => ({ ...x, locked: !x.locked }), "Lock"),
                  align: (how) => {
                    const ids = new Set(picked);
                    const moved = align(shapesRef.current.filter((x) => ids.has(x.id)), how, { w: sel.w, h: sel.h });
                    const by = new Map(moved.map((x) => [x.id, x]));
                    commitShapes(shapesRef.current.map((x) => by.get(x.id) ?? x), "once", "Align");
                  },
                }}
              />
            </div>
          )}
        </>
      )}
      {(hub || pinnedWidgets().length > 0) && (
        <SnipHub
          pinnedOnly={!hub}
          note={hubNote}
          work={work}
          keys={{
            hub: capture.hub_key || undefined,
            snip: capture.hub_key || undefined,
            draw: keyText("Draw on the screen") || undefined,
            text: keyText("Copy text: drag a box over it") || undefined,
            colour: keyText("Pick a colour") || undefined,
          }}
          onKeys={() => toggleSheet("keys")}
          onBack={() => {
            hubOver.current = false;
            setHubNote(null);
            setHub(false);
          }}
          onClose={cancel}
          onAction={(a) => {
            setHubNote(null);
            setHub(false);
            if (a === "draw") return drawOnScreen();
            if (a === "rec-screen") {
              // The screen the mouse is on, at once.
              const m = mons[home] ?? { x: 0, y: 0, w: capture.width, h: capture.height };
              setBusy("Starting…");
              void lastshot.snipRecord({ x: m.x, y: m.y, w: m.w, h: m.h }).catch((e) => {
                setError({ title: "Could not start recording", err: e });
                setBusy(null);
              });
              return;
            }
            setSel(null);
            setLasso(null);
            setMode(a === "rec-area" ? "rec" : "shot");
            setLasso(null);
            setPick(a === "text" ? "text" : a === "colour" ? "colour" : a === "free" ? "free" : a === "live" ? "live" : "area");
          }}
        />
      )}

      {ctx && sel && (
        <>
          {/* A click, or a second right-click, anywhere else only closes the menu. */}
          <div
            className="absolute inset-0 z-[91]"
            onPointerDown={(e) => (e.stopPropagation(), e.button === 0 && setCtx(null))}
            onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), setCtx(null))}
          />
          <div
            role="menu"
            className="absolute z-[92] w-[260px] rounded-lg border border-white/10 bg-[#1c1e25] p-1 text-[12px] text-white shadow-2xl"
            style={{ left: Math.min(ctx.x, view.w - 270), top: Math.min(ctx.y, view.h - (mode === "rec" ? 130 : 360)) }}
            data-testid="snip-ctx"
          >
            {mode === "rec" ? (
              <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void startRecording())}>
                {check(false)}Start recording{menuKey(keyText("Start recording"))}
              </button>
            ) : (
              <>
                <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void finish(false))}>
                  {check(false)}Copy{menuKey("Enter")}
                </button>
                <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void finish(false, false, true))}>
                  {check(false)}Copy, keep open{menuKey(keyText("Copy and keep open"))}
                </button>
                <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void finish(true))}>
                  {check(false)}Save{menuKey(keyText("Save, copy and close"))}
                </button>
                <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void saveAs())}>
                  {check(false)}Save as…{menuKey(keyText("Save as"))}
                </button>
                <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void copyText(sel))}>
                  {check(false)}Copy the text in it{menuKey(keyText("Copy the text in it"))}
                </button>
                {isTauri() && (
                  <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void popOut())}>
                    {check(false)}Pin to screen: on top{menuKey(keyText("Pin to screen"))}
                  </button>
                )}
                {isTauri() && (
                  <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void popOutLiveArea())}>
                    {check(false)}Pin live: mirror this area
                  </button>
                )}
                <button type="button" role="menuitem" className={menuItem} onClick={() => (setCtx(null), void finish(true, true))}>
                  {check(false)}Open in the editor{menuKey(keyText("Open in the editor"))}
                </button>
              </>
            )}
            <div className="my-1 h-px bg-white/10" />
            <button type="button" role="menuitem" className={menuItem} onClick={() => ((ctxRef.current = null), setCtx(null), stepBack())}>
              {check(false)}Pick another area{menuKey("Esc")}
            </button>
            <button type="button" role="menuitem" className={menuItem} onClick={cancel}>
              {check(false)}Close the snip
            </button>
          </div>
        </>
      )}

      {sheet && (
        <>
          {/* A click anywhere else closes the list (never starts a snip). */}
          <div className="absolute inset-0 z-[89]" onPointerDown={(e) => (e.stopPropagation(), setSheet(null))} />
          {/* On the work screen only (the list is "fixed" inside this box). */}
          <div className="absolute z-[90]" style={{ left: work.x, top: work.y, width: work.w, height: work.h, transform: "translateZ(0)" }} data-testid="snip-sheet">
            <ShortcutsOverlay
              mode={sheet}
              context="snip"
              onClose={() => setSheet(null)}
              onEdit={() => {
                void openPage("lastshot://settings/shortcuts");
                cancel();
              }}
            />
          </div>
        </>
      )}
      {errCard && (
        <div className="fixed inset-0 z-[200] grid place-items-center bg-black/55 p-4" role="alertdialog" aria-label={error?.title}>
          {errCard}
        </div>
      )}
    </div>
  );
}

/** A colour typed by hand (#ff8800, f80, rgb(255,136,0)): Enter or leaving the field sets it; a wrong one turns red and changes nothing. */
function HexField({ value, onApply }: { value: string; onApply: (hex: string) => void }) {
  const [text, setText] = useState(value);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setText(value);
    setBad(false);
  }, [value]);
  const commit = () => {
    const c = parseColour(text);
    if (!c) return void setBad(text.trim() !== "" && text.trim() !== value);
    setBad(false);
    if (c !== value.toLowerCase()) onApply(c);
  };
  return (
    <input
      value={text}
      onChange={(e) => (setText(e.target.value), setBad(false))}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
        if (e.key === "Escape") (setText(value), (e.target as HTMLInputElement).blur());
      }}
      onBlur={commit}
      aria-label="Colour as hex or rgb"
      title="Type a colour: #ff8800, f80 or rgb(255, 136, 0), then Enter"
      aria-invalid={bad || undefined}
      spellCheck={false}
      className={cn("w-[76px] rounded border bg-black/40 px-1.5 py-1 font-mono text-[11px] text-white focus:outline-none", bad ? "border-red-400" : "border-white/15 focus:border-white/40")}
      data-testid="snip-colour-hex"
    />
  );
}

/** Typed width and height for the area, plus common sizes. */
function SizePop({ sel, origin, onSize, onPos, onClose }: { sel: Rect; origin: [number, number]; onSize: (w: number, h: number) => void; onPos: (x: number, y: number) => void; onClose: () => void }) {
  const [w, setW] = useState(String(sel.w));
  const [h, setH] = useState(String(sel.h));
  // Position in desktop pixels (the corner of the area), like the numbers a screenshot tool reports.
  const [px, setPx] = useState(String(sel.x + origin[0]));
  const [py, setPy] = useState(String(sel.y + origin[1]));
  useEffect(() => {
    setW(String(sel.w));
    setH(String(sel.h));
    setPx(String(sel.x + origin[0]));
    setPy(String(sel.y + origin[1]));
  }, [sel.w, sel.h, sel.x, sel.y, origin]);
  const apply = () => {
    const W = Number(w);
    const H = Number(h);
    if (W > 0 && H > 0 && (W !== sel.w || H !== sel.h)) onSize(W, H);
  };
  const applyPos = () => {
    const X = Number(px);
    const Y = Number(py);
    if (Number.isFinite(X) && Number.isFinite(Y) && px !== "" && py !== "" && px !== "-" && py !== "-" && (X !== sel.x + origin[0] || Y !== sel.y + origin[1])) onPos(X, Y);
  };
  const field = (v: string, set: (s: string) => void, label: string, signed = false, commit: () => void = apply) => (
    <input
      value={v}
      onChange={(e) => set(e.target.value.replace(signed ? /[^\d-]/g : /[^\d]/g, ""))}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
        if (e.key === "Escape") onClose();
      }}
      onBlur={commit}
      aria-label={label}
      inputMode="numeric"
      className="w-16 rounded border border-white/15 bg-black/40 px-1.5 py-1 text-right font-mono text-[12px] text-white focus:border-white/40 focus:outline-none"
    />
  );
  return (
    <div data-pop="" className="absolute left-0 top-full z-30 mt-1 w-[230px] rounded-lg border border-white/10 bg-[#1c1e25] p-2 font-sans text-[12px] text-white shadow-2xl" data-testid="snip-size-pop">
      <div className="-mt-1 mb-0.5 flex justify-end">
        <CloseX onClick={onClose} className="h-5 w-5 text-white/70" />
      </div>
      <div className="flex items-center gap-1.5">
        {field(w, setW, "Width")}
        <span className="text-white/50">×</span>
        {field(h, setH, "Height")}
        <span className="text-[11px] text-white/50">px</span>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5" title="Where its top-left corner is on the desktop">
        {field(px, setPx, "Left (x)", true, applyPos)}
        <span className="text-white/50">,</span>
        {field(py, setPy, "Top (y)", true, applyPos)}
        <span className="text-[11px] text-white/50">at</span>
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        {AREA_SIZES.map((s) => (
          <button key={s.label} type="button" className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[10.5px] hover:bg-white/20" onClick={() => onSize(s.w, s.h)}>
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
}
