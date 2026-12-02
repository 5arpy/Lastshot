import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CloseX } from "../components/Popup";
import AnnotationLayer from "../annotate/AnnotationLayer";
import { drawShape } from "../annotate/draw";
import { type Pt, type Shape, type Style, PALETTE, hit, moveBy, shapeId } from "../annotate/shapes";
import { monitorAt, monitorsOf } from "../components/snipGeo";
import { drawKeymap } from "../editor/keys";
import { DRAW_KEYS, keyOfLabel, matchKey, toRegistry } from "../editor/keyTables";
import { isTauri, lastshot, showCurrentWindow } from "../lib/bridge";
import { setShortcutOverrides } from "../lib/shortcuts";
import { useShortcuts } from "../lib/useShortcuts";
import { APP_SCOPE, ak } from "../lib/appKeys";
import ShortcutsOverlay from "../components/ShortcutsOverlay";
import type { PresentInfo } from "../lib/types";
import DrawToolbar, { type DrawBarCmd, type DrawBarState, ICON, svg } from "./DrawToolbar";
import { type Scope, getScope, setFocusScope } from "../lib/history/scope";
import { panel as historyPanel, useScopeVersion } from "../lib/history/panel";
import { cn } from "../utils/cn";
import PopMenu from "../components/PopMenu";
import { openPage } from "../lib/shell";
import { errSentence } from "../lib/errors";
import {
  type DrawPrefs,
  type DrawTool,
  along,
  ZOOM_START,
  boardCss,
  clampBar,
  fadeAlpha,
  parseDrawPrefs,
  stepWidth,
  stepZoom,
  toggleBoard,
  zoomTransform,
} from "./drawPrefs";

/**
 * Draw on screen (presentation mode): a transparent window over the live
 * screens (the snip bar's Draw, D). Pen, highlighter, eraser (X), arrows,
 * lines, boxes, ellipses, text, number steps and a spotlight, all movable
 * with V.
 *
 * - Mouse mode (M): the drawing stays, clicks go to the apps under it; the
 *   bar still takes clicks (a tool brings drawing back).
 * - C clears, I hides / shows the drawing, W / K a white or black board,
 *   1-7 colours, [ ] pen width, Ctrl+Z / Ctrl+Y, Ctrl+S snips the screen
 *   with the drawing. Esc deselects, then stops drawing. F1 or ? lists
 *   every key (all of them can be changed in Settings › Shortcuts).
 * - More (⋯): the board, and ink that fades away after a few seconds.
 * - The last drawing is kept when it closes: "Bring back" restores it.
 *
 * Shapes are in the window's physical pixels (like the snip's picture).
 */

const PREFS_KEY = "lastshot.draw.prefs";
const LAST_KEY = "lastshot.draw.last";

function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStore(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage off or full: only a convenience */
  }
}

function readLast(): Shape[] | null {
  try {
    const v = JSON.parse(readStore(LAST_KEY) ?? "null") as unknown;
    return Array.isArray(v) && v.length ? (v as Shape[]) : null;
  } catch {
    return null;
  }
}

/** In a plain browser (`?present`): the page is the whole "screen". */
function demoInfo(): PresentInfo {
  const d = window.devicePixelRatio || 1;
  return { width: Math.round(window.innerWidth * d), height: Math.round(window.innerHeight * d), monitors: [], home: 0 };
}


export default function PresentWindow() {
  // The user's keys (Settings → Shortcuts → Draw on screen).
  useEffect(() => {
    if (isTauri())
      void lastshot
        .getSettings()
        .then((s) => setShortcutOverrides(s.shortcuts))
        .catch(() => undefined);
  }, []);
  const [info, setInfo] = useState<PresentInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [prefs, setPrefsState] = useState<DrawPrefs>(() => parseDrawPrefs(readStore(PREFS_KEY)));
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const [shapes, setShapesState] = useState<Shape[]>([]);
  const shapesRef = useRef<Shape[]>([]);
  shapesRef.current = shapes;
  const [picked, setPickedState] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const editingRef = useRef<string | null>(null);
  editingRef.current = editing;
  const [mouse, setMouse] = useState(false);
  /**
   * The drawing as it was last kept (Enter / M, or going to the mouse).
   * Esc throws away what came after it and gives the mouse back.
   */
  const kept = useRef<Shape[]>([]);
  // Giving the mouse back in any way (M, the toolbar) keeps the drawing.
  useEffect(() => {
    if (mouse) kept.current = shapesRef.current;
  }, [mouse]);
  /** ZoomIt: a still of one screen, magnified. Ink drawn on it is its own (gone when it ends); `base` is the drawing from before, kept out of sight meanwhile. */
  const [zoom, setZoom] = useState<{ src: string; mon: { x: number; y: number; w: number; h: number }; level: number; fx: number; fy: number; held: boolean; base: string[] } | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const zoomBusy = useRef(false);
  /** Where the pointer was last (CSS px of the window). */
  const lastPtr = useRef({ x: 0, y: 0 });
  const [hidden, setHidden] = useState(false);
  const hiddenRef = useRef(false);
  hiddenRef.current = hidden;
  /** A toolbar menu is open; `closeMenus` is bumped to close it. */
  const [menuOpen, setMenuOpen] = useState(false);
  const [closeMenus, setCloseMenus] = useState(0);
  const closeMenu = useCallback(() => setCloseMenus((n) => n + 1), []);
  /** The right-click menu on the drawing (select, duplicate, delete…). */
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null);
  const [snipping, setSnipping] = useState(false);
  const [barPos, setBarPos] = useState<{ x: number; y: number } | null>(null);
  const [last, setLast] = useState<Shape[] | null>(readLast);
  /** This drawing's history: a tree (Ctrl+Z, Ctrl+Y; the history panel shows the branches). */
  const hist = useRef<Scope<Shape[]>>(getScope<Shape[]>("draw", { title: "Drawing", kind: "state", group: "Draw on screen", rootState: [] }));
  useScopeVersion(hist.current);
  useEffect(() => {
    setFocusScope("draw");
    return hist.current.attach((st) => {
      gesture.current = null;
      setEditing(null);
      setShapes(st);
    });
  }, []);
  const gesture = useRef<Shape[] | null>(null);
  const [, setHv] = useState(0);
  const born = useRef(new Map<string, number>());
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const shown = useRef(false);

  const { tool, style, board, fade } = prefs;
  // Physical pixels per CSS pixel.
  const scale = info ? info.width / Math.max(1, view.w) : window.devicePixelRatio || 1;
  const mons = useMemo(() => monitorsOf(info), [info]);
  const home = Math.max(0, Math.min(mons.length - 1, info?.home ?? 0));
  // The bar starts at the top of the screen the mouse was on.
  const work = useMemo(() => {
    const m = mons[home] ?? { x: 0, y: 0, w: view.w * scale, h: view.h * scale };
    return { x: m.x / scale, y: m.y / scale, w: m.w / scale, h: m.h / scale };
  }, [mons, home, scale, view]);

  const setPrefs = useCallback((p: Partial<DrawPrefs>) => {
    setPrefsState((cur) => {
      const next = { ...cur, ...p };
      writeStore(PREFS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const setStyle = useCallback((p: Partial<Style>) => setPrefs({ style: { ...prefsRef.current.style, ...p } }), [setPrefs]);
  // Only the select tool selects: drawing never leaves handles on the screen.
  const setPicked = useCallback((ids: string[]) => {
    setPickedState(prefsRef.current.tool === "select" || !ids.length ? ids : []);
  }, []);

  // ------------------------------------------------------------ objects + undo
  const setShapes = (next: Shape[]) => {
    shapesRef.current = next;
    setShapesState(next);
    setHv((x) => x + 1);
  };
  const commitShapes = useCallback((next: Shape[], phase: "live" | "end" | "once", label: string) => {
    const cur = shapesRef.current;
    if (phase === "live") {
      if (!gesture.current) gesture.current = cur;
    } else if (phase === "end") {
      const before = gesture.current ?? cur;
      gesture.current = null;
      if (before !== next) hist.current.record(before, next, label);
    } else {
      hist.current.record(cur, next, label);
    }
    setShapes(next);
  }, []);
  const undo = useCallback(() => void hist.current.undo(), []);
  const redo = useCallback(() => void hist.current.redo(), []);
  const clear = useCallback(() => {
    if (!shapesRef.current.length) return;
    setEditing(null);
    setPickedState([]);
    commitShapes([], "once", "Clear");
  }, [commitShapes]);
  /** Changes the selected objects (one undo step). */
  const editPicked = useCallback(
    (fn: (s: Shape) => Shape, label: string) => {
      if (!picked.length) return;
      const ids = new Set(picked);
      commitShapes(shapesRef.current.map((s) => (ids.has(s.id) && !s.locked ? fn(s) : s)), "once", label);
    },
    [picked, commitShapes],
  );

  // A tool, a colour or a width also applies to what is selected, and
  // picking a tool always comes back from mouse mode and shows the drawing.
  const chooseTool = useCallback(
    (t: DrawTool) => {
      setPrefs({ tool: t });
      if (t !== "select") setPickedState([]);
      setMouse(false);
      setHidden(false);
      closeMenu();
    },
    [setPrefs, closeMenu],
  );
  const chooseColour = useCallback(
    (c: string) => {
      setStyle({ color: c });
      editPicked((s) => ({ ...s, color: c }), "Colour");
    },
    [setStyle, editPicked],
  );
  const chooseWidth = useCallback(
    (w: number) => {
      const v = Math.max(1, Math.min(200, Math.round(w)));
      setStyle({ width: v });
      editPicked((s) => (s.kind === "text" || s.kind === "step" ? s : { ...s, width: v }), "Width");
    },
    [setStyle, editPicked],
  );

  // ------------------------------------------------------------ load + show
  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    let alive = true;
    (isTauri() ? lastshot.presentInfo() : Promise.resolve(demoInfo()))
      .then((i) => alive && setInfo(i))
      .catch((e) => alive && setError(errSentence(e)));
    const onResize = () => setView((v) => (v.w === window.innerWidth && v.h === window.innerHeight ? v : { w: window.innerWidth, h: window.innerHeight }));
    window.addEventListener("resize", onResize);
    // The window may have been sized between the first render and now, and
    // may still be on its way: read its size again, now and shortly after.
    onResize();
    const again = [100, 400, 1200].map((ms) => window.setTimeout(onResize, ms));
    return () => {
      alive = false;
      again.forEach((t) => window.clearTimeout(t));
      window.removeEventListener("resize", onResize);
    };
  }, []);
  useEffect(() => {
    if ((!info && !error) || shown.current) return;
    shown.current = true;
    requestAnimationFrame(() => requestAnimationFrame(() => void showCurrentWindow()));
  }, [info, error]);

  // ------------------------------------------------------------ painting
  const paint = useCallback(() => {
    const c = canvasRef.current;
    if (!c || !info) return;
    if (c.width !== info.width || c.height !== info.height) {
      c.width = info.width;
      c.height = info.height;
    }
    const g = c.getContext("2d")!;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    if (hiddenRef.current) return;
    const now = performance.now();
    const f = prefsRef.current.fade;
    // Spotlights dim the screen, never the ink: they go underneath.
    const list = shapesRef.current;
    const ordered = [...list.filter((s) => s.kind === "spotlight"), ...list.filter((s) => s.kind !== "spotlight")];
    for (const s of ordered) {
      if (s.id === editingRef.current || s.hidden || zoomRef.current?.base.includes(s.id)) continue;
      const a = f > 0 ? fadeAlpha(now - (born.current.get(s.id) ?? now), f) : 1;
      if (a <= 0) continue;
      drawShape(g, a < 1 ? { ...s, opacity: s.opacity * a } : s, { content: { w: c.width, h: c.height } });
    }
  }, [info]);

  // When each object appeared (for fading ink).
  useLayoutEffect(() => {
    const now = performance.now();
    const ids = new Set(shapes.map((s) => s.id));
    for (const s of shapes) if (!born.current.has(s.id)) born.current.set(s.id, now);
    for (const id of [...born.current.keys()]) if (!ids.has(id)) born.current.delete(id);
    paint();
  }, [shapes, editing, hidden, fade, paint, zoom !== null]);

  // Fading ink: redraw while something fades, drop what has gone.
  useEffect(() => {
    if (!(fade > 0) || !shapes.length) return;
    let raf = 0;
    const tick = () => {
      const now = performance.now();
      const total = fade * 1000;
      let fading = false;
      const gone: string[] = [];
      for (const s of shapesRef.current) {
        if (s.id === editingRef.current) continue;
        const age = now - (born.current.get(s.id) ?? now);
        if (age >= total) gone.push(s.id);
        else if (age > (total * 2) / 3) fading = true;
      }
      if (gone.length) {
        const g = new Set(gone);
        setPickedState((p) => p.filter((id) => !g.has(id)));
        setShapes(shapesRef.current.filter((s) => !g.has(s.id)));
      } else if (fading) paint();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [fade, shapes.length, paint]);

  // ------------------------------------------------------------ closing, snipping
  const close = useCallback(() => {
    if (shapesRef.current.length) writeStore(LAST_KEY, JSON.stringify(shapesRef.current));
    void lastshot.presentClose();
  }, []);
  const restore = useCallback(() => {
    if (!last) return;
    commitShapes([...shapesRef.current, ...last.map((s) => ({ ...s, id: shapeId() }))], "once", "Bring back");
    setLast(null);
  }, [last, commitShapes]);
  const snip = useCallback(async () => {
    closeMenu();
    setPickedState([]);
    setEditing(null);
    setMouse(false);
    setSnipping(true);
    // The bar leaves the picture first.
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))));
    try {
      await lastshot.presentSnip();
    } catch (e) {
      setError(errSentence(e));
    } finally {
      setSnipping(false);
    }
  }, []);

  // ------------------------------------------------------------ mouse mode
  const reportThrough = useCallback(() => {
    if (!isTauri()) return;
    if (!mouse) {
      void lastshot.presentThrough(false, null).catch(() => undefined);
      return;
    }
    const r = barRef.current?.getBoundingClientRect();
    const bar: [number, number, number, number] | null = r ? [r.left * scale, r.top * scale, r.width * scale, r.height * scale] : null;
    void lastshot.presentThrough(true, bar).catch(() => undefined);
  }, [mouse, scale, info?.bar_window]);
  useEffect(() => {
    reportThrough();
  }, [reportThrough, barPos]);
  useEffect(() => {
    const el = barRef.current;
    if (!el || !mouse) return;
    const ro = new ResizeObserver(() => reportThrough());
    ro.observe(el);
    return () => ro.disconnect();
  }, [mouse, reportThrough]);
  useEffect(() => {
    if (mouse) {
      setPickedState([]);
      closeMenu();
    }
  }, [mouse, closeMenu]);

  // ------------------------------------------------------------ keyboard
  const [sheet, setSheet] = useState<null | "keys" | "commands">(null);
  const toggleSheet = useCallback((m: "keys" | "commands") => {
    setMouse(false); // the list takes clicks
    setSheet((s) => (s === m ? null : m));
  }, []);
  /** The screen the bar is on (CSS px), for the key list. */
  const sheetBox = () => {
    const r = barRef.current?.getBoundingClientRect();
    const m = r ? mons[monitorAt(mons, (r.left + r.width / 2) * scale, (r.top + r.height / 2) * scale)] : undefined;
    return m ? { left: m.x / scale, top: m.y / scale, width: m.w / scale, height: m.h / scale } : { left: work.x, top: work.y, width: work.w, height: work.h };
  };
  const leaveZoom = useCallback(() => {
    const z = zoomRef.current;
    if (!z) return;
    const keep = new Set(z.base);
    const next = shapesRef.current.filter((s) => keep.has(s.id));
    setZoom(null);
    if (next.length !== shapesRef.current.length) {
      setEditing(null);
      setPickedState([]);
      commitShapes(next, "once", "Zoom out");
    }
  }, [commitShapes]);
  const toggleZoom = useCallback(async () => {
    if (zoomRef.current) return leaveZoom();
    if (!isTauri() || !info || zoomBusy.current) return;
    const p = lastPtr.current;
    const m = mons[monitorAt(mons, p.x * scale, p.y * scale)] ?? mons[home];
    if (!m) return;
    zoomBusy.current = true;
    const wasHidden = hiddenRef.current;
    // The still shows the screen without the drawing (it comes back un-magnified after).
    setHidden(true);
    await new Promise((r) => window.setTimeout(r, 90));
    try {
      const src = await lastshot.presentGrab(m.x, m.y, m.w, m.h);
      setPickedState([]);
      setMouse(false);
      setZoom({
        src,
        mon: { x: m.x / scale, y: m.y / scale, w: m.w / scale, h: m.h / scale },
        level: ZOOM_START,
        fx: (p.x * scale - m.x) / m.w,
        fy: (p.y * scale - m.y) / m.h,
        held: false,
        base: shapesRef.current.map((s) => s.id),
      });
    } catch (e) {
      setError(errSentence(e));
    } finally {
      setHidden(wasHidden);
      zoomBusy.current = false;
    }
  }, [info, mons, home, scale, leaveZoom]);
  const drawList = toRegistry(
    drawKeymap({
      zoom: () => void toggleZoom(),
      undo,
      redo,
      selectAll: () => {
        setPrefs({ tool: "select" });
        setPickedState(shapesRef.current.map((s) => s.id));
      },
      duplicate: () => {
        const ids = new Set(picked);
        const copies = shapesRef.current.filter((x) => ids.has(x.id)).map((x) => ({ ...moveBy(x, 16 * scale, 16 * scale), id: shapeId(), locked: false }));
        if (!copies.length) return;
        commitShapes([...shapesRef.current, ...copies], "once", "Duplicate");
        setPickedState(copies.map((c) => c.id));
      },
      del: () => {
        const ids = new Set(picked);
        commitShapes(shapesRef.current.filter((s) => !ids.has(s.id) || s.locked), "once", "Delete");
        setPickedState([]);
      },
      nudge: (dx, dy) => editPicked((s) => moveBy(s, dx * scale, dy * scale), "Nudge"),
      tool: (x) => chooseTool(x as DrawTool),
      clear,
      ink: () => setHidden((h) => !h),
      mouse: () => setMouse((m) => !m),
      board: (b) => setPrefs({ board: toggleBoard(prefsRef.current.board, b) }),
      width: (dir) => chooseWidth(stepWidth(prefsRef.current.style.width, dir)),
      colour: (n) => PALETTE[n] && chooseColour(PALETTE[n]),
      snip: () => void snip(),
      picked: () => picked.length > 0,
      // Esc, one layer back: a menu, the selection, then what was drawn
      // since it was last kept (gone, and the mouse is back), then the
      // mouse back with the drawing kept; with no drawing at all, Draw closes.
      escape: () => {
        if (zoomRef.current) leaveZoom();
        else if (menuOpen) closeMenu();
        else if (picked.length) setPickedState([]);
        else if (shapesRef.current.length !== kept.current.length || shapesRef.current.some((x, i) => x !== kept.current[i])) {
          commitShapes(kept.current, "once", "Cancel the drawing");
          setMouse(true);
        } else if (shapesRef.current.length) setMouse(true);
        else close();
      },
      keep: () => {
        kept.current = shapesRef.current;
        setPickedState([]);
        setMouse(true);
      },
    }),
  );
  // Registered too, so F1 / ? and the command list show (and run) them.
  useShortcuts("draw", drawList, !!info);
  /** Runs a Draw action by its label (the right-click menu). */
  const runDraw = (label: string) => drawList.find((x) => x.label === label)?.run();
  useShortcuts(APP_SCOPE, [
    { ...ak("cheat-sheet"), run: () => toggleSheet("keys") },
    { ...ak("commands"), run: () => toggleSheet("commands") },
  ]);
  // Capture phase, so the drawing's keys win over the page's.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editingRef.current || sheet) return; // typing in a text, or the key list is open
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      const hit = matchKey("draw", drawList, e);
      if (!hit) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      hit.run();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  // ------------------------------------------------------------ eraser
  // Drag over drawings to remove them: one undo step per drag.
  const erasing = useRef<{ last: Pt } | null>(null);
  const eraseAt = (from: Pt, to: Pt) => {
    const tol = 8 * scale;
    const pts = along(from, to, tol / 2);
    const gone = new Set(shapesRef.current.filter((s) => !s.locked && pts.some((p) => hit(s, p, tol))).map((s) => s.id));
    if (gone.size) commitShapes(shapesRef.current.filter((s) => !gone.has(s.id)), "live", "Erase");
  };
  const onEraseDown = (e: React.PointerEvent) => {
    if (tool !== "eraser" || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const p: Pt = [e.clientX * scale, e.clientY * scale];
    erasing.current = { last: p };
    eraseAt(p, p);
  };
  const onEraseMove = (e: React.PointerEvent) => {
    const d = erasing.current;
    if (!d) return;
    const p: Pt = [e.clientX * scale, e.clientY * scale];
    eraseAt(d.last, p);
    d.last = p;
  };
  const onEraseUp = () => {
    if (!erasing.current) return;
    erasing.current = null;
    if (gesture.current) commitShapes(shapesRef.current, "end", "Erase");
  };

  // Ctrl + wheel: pen width (ZoomIt), anywhere on the window.
  const onWheel = (e: React.WheelEvent) => {
    // While zoomed the wheel zooms (ZoomIt); Ctrl+wheel stays the pen width.
    if (zoomRef.current && !e.ctrlKey) {
      const dir = e.deltaY < 0 ? 1 : -1;
      setZoom((z) => (z ? { ...z, level: stepZoom(z.level, dir) } : z));
      return;
    }
    if (!e.ctrlKey || mouse) return;
    chooseWidth(stepWidth(prefsRef.current.style.width, e.deltaY < 0 ? 1 : -1));
  };

  // ------------------------------------------------------------ the bar
  const dragBar = useRef<{ dx: number; dy: number } | null>(null);
  const onGripDown = (e: React.PointerEvent) => {
    const r = barRef.current?.getBoundingClientRect();
    if (!r || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragBar.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
  };
  const onGripMove = (e: React.PointerEvent) => {
    const d = dragBar.current;
    const r = barRef.current?.getBoundingClientRect();
    if (!d || !r) return;
    setBarPos(clampBar(e.clientX - d.dx, e.clientY - d.dy, r.width, r.height, view.w, view.h));
  };
  const onGripUp = () => {
    dragBar.current = null;
  };
  const barStyle: React.CSSProperties = barPos
    ? { left: barPos.x, top: barPos.y, maxWidth: view.w - 8 }
    : { left: work.x + work.w / 2, top: work.y + 12, transform: "translateX(-50%)", maxWidth: work.w - 16 };
  // While something is recorded, the bar starts next to the recorded area
  // and the recording's own bar: above them, else below, never on them
  // (so it is not in an area recording and does not hide Stop).
  const placedAround = useRef(false);
  useLayoutEffect(() => {
    const a = info?.avoid;
    const r = barRef.current?.getBoundingClientRect();
    if (!a || !r || !r.width || placedAround.current || barPos) return;
    placedAround.current = true;
    const box = { x: a.x / scale, y: a.y / scale, w: a.w / scale, h: a.h / scale };
    const x = Math.max(work.x + 8, Math.min(work.x + work.w - r.width - 8, box.x + box.w / 2 - r.width / 2));
    const above = box.y - 10 - r.height;
    const below = box.y + box.h + 10;
    if (above >= work.y + 4) setBarPos({ x, y: above });
    else if (below + r.height <= work.y + work.h - 4) setBarPos({ x, y: below });
  }, [info, scale, work, barPos]);


  const keyOf = (label: string) => keyOfLabel("draw", DRAW_KEYS, label);
  const penCursor = useMemo(() => {
    if (tool === "eraser") {
      const ring = "<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'><circle cx='10' cy='10' r='8' fill='white' fill-opacity='0.25' stroke='black' stroke-opacity='0.7'/><circle cx='10' cy='10' r='7' fill='none' stroke='white'/></svg>";
      return `url("data:image/svg+xml,${encodeURIComponent(ring)}") 10 10, cell`;
    }
    if (tool !== "pen" && tool !== "highlight") return null;
    const w = tool === "highlight" ? Math.max(style.width * 3, 14) : style.width;
    const r = Math.max(2, Math.min(30, w / scale / 2));
    const size = Math.ceil(r * 2 + 4);
    const c = size / 2;
    const dot = `<svg xmlns='http://www.w3.org/2000/svg' width='${size}' height='${size}'><circle cx='${c}' cy='${c}' r='${r}' fill='${style.color}' fill-opacity='${tool === "highlight" ? 0.45 : 1}' stroke='white' stroke-opacity='0.8'/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(dot)}") ${Math.round(c)} ${Math.round(c)}, crosshair`;
  }, [tool, style.width, style.color, scale]);

  // ------------------------------------------------------------ the toolbar
  const barState: DrawBarState = {
    tool,
    mouse,
    color: style.color,
    width: style.width,
    canUndo: hist.current.canUndo,
    canRedo: hist.current.canRedo,
    count: shapes.length,
    hidden,
    canRestore: !!last && !shapes.length,
    board,
    fade,
    closeMenus,
  };
  const onBarCmd = (c: DrawBarCmd) => {
    switch (c.t) {
      case "tool":
        return chooseTool(c.id);
      case "colour":
        return chooseColour(c.c);
      case "width":
        return chooseWidth(c.w);
      case "undo":
        return undo();
      case "redo":
        return redo();
      case "clear":
        return clear();
      case "hidden":
        return setHidden(c.on);
      case "mouse":
        return setMouse(c.on);
      case "snip":
        return void snip();
      case "restore":
        return restore();
      case "board":
        return setPrefs({ board: c.b });
      case "zoom":
        return void toggleZoom();
      case "fade":
        return setPrefs({ fade: c.s });
      case "keys":
        closeMenu();
        return toggleSheet("keys");
      case "close":
        return close();
      case "menu":
        return setMenuOpen(c.open);
      case "key":
        // Pressed while the toolbar's window had the focus: handled as if pressed here.
        return void window.dispatchEvent(new KeyboardEvent("keydown", { key: c.key, code: c.code, ctrlKey: c.ctrl, shiftKey: c.shift, altKey: c.alt, bubbles: true, cancelable: true }));
    }
  };
  // The toolbar in its own window: it is told what to show, and its clicks come back here.
  const barWindow = !!info?.bar_window;
  const barJson = JSON.stringify(barState);
  useEffect(() => {
    if (barWindow) void lastshot.drawBarState(JSON.parse(barJson) as DrawBarState).catch(() => undefined);
  }, [barWindow, barJson]);
  const onBarCmdRef = useRef(onBarCmd);
  onBarCmdRef.current = onBarCmd;
  const mouseRef = useRef(mouse);
  mouseRef.current = mouse;
  useEffect(() => {
    if (!barWindow) return;
    const off = lastshot.onDrawBarCmd((c) => {
      onBarCmdRef.current(c);
      // The keyboard goes back to the drawing (its keys), unless the mouse
      // is working the apps under it.
      if (c.t !== "menu" && c.t !== "key" && c.t !== "close" && c.t !== "mouse" && !mouseRef.current) void showCurrentWindow();
    });
    return () => {
      void off.then((f) => f());
    };
  }, [barWindow]);
  // Menus open towards the middle of the window (up when the bar is low).
  const low = (barRef.current?.getBoundingClientRect().top ?? 0) > view.h / 2;
  const layerView = useMemo(() => ({ scale: 1 / scale, ox: 0, oy: 0 }), [scale]);

  return (
    <div
      className="fixed inset-0 overflow-hidden select-none"
      style={{ background: boardCss(board) }}
      data-testid="draw-root"
      data-count={shapes.length}
      data-mouse={mouse ? "1" : "0"}
      onWheel={onWheel}
      onPointerMove={(e) => {
        lastPtr.current = { x: e.clientX, y: e.clientY };
        // The pointer moves the magnified view until a click holds it.
        const z = zoomRef.current;
        if (z && !z.held && e.buttons === 0) setZoom({ ...z, fx: (e.clientX - z.mon.x) / z.mon.w, fy: (e.clientY - z.mon.y) / z.mon.h });
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!mouse) setCtx({ x: e.clientX, y: e.clientY });
      }}
    >
      {ctx && (
        <PopMenu
          at={ctx}
          label="Drawing"
          onClose={() => setCtx(null)}
          items={[
            { label: "Undo", key: keyOf("Undo"), run: undo },
            { label: "Redo", key: keyOf("Redo"), run: redo },
            { label: "History tree: every step and branch", run: () => historyPanel.open("tab", "draw") },
            "-",
            { label: "Select all", key: keyOf("Select all"), run: () => runDraw("Select all"), off: !shapes.length },
            { label: "Duplicate", key: keyOf("Duplicate"), run: () => runDraw("Duplicate"), off: !picked.length },
            { label: "Delete", key: keyOf("Delete"), run: () => runDraw("Delete"), off: !picked.length },
            "-",
            { label: "Clear the drawing", key: keyOf("Clear the drawing"), run: clear, off: !shapes.length, danger: true },
          ]}
        />
      )}
      {penCursor && <style>{`[data-draw-layer] > div { cursor: ${penCursor} !important; }`}</style>}
      {zoom && (
        <div className="pointer-events-none absolute overflow-hidden bg-black" style={{ left: zoom.mon.x, top: zoom.mon.y, width: zoom.mon.w, height: zoom.mon.h }} data-testid="draw-zoom" data-level={zoom.level} data-held={zoom.held ? "1" : "0"}>
          <img src={zoom.src} alt="" draggable={false} style={{ width: zoom.mon.w, height: zoom.mon.h, transformOrigin: "0 0", transform: zoomTransform(zoom.level, zoom.fx, zoom.fy, zoom.mon.w, zoom.mon.h) }} />
        </div>
      )}
      <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" data-testid="draw-canvas" />
      {info && (
        <div
          data-draw-layer=""
          className="absolute inset-0"
          style={{ pointerEvents: mouse ? "none" : "auto" }}
          onPointerDownCapture={(e) => {
            // A click on the magnified view holds it still: now it is drawn on.
            if (zoomRef.current && !zoomRef.current.held) setZoom((z) => (z ? { ...z, held: true } : z));
            // A click that closes a menu only closes it.
            if (menuOpen) {
              closeMenu();
              e.stopPropagation();
              e.preventDefault();
              return;
            }
            onEraseDown(e);
          }}
          onPointerMove={onEraseMove}
          onPointerUp={onEraseUp}
          onPointerCancel={onEraseUp}
        >
          <AnnotationLayer
            keyFor={keyOf}
            className="absolute inset-0"
            shapes={zoom ? shapes.filter((x) => !zoom.base.includes(x.id)) : shapes}
            content={{ w: info.width, h: info.height }}
            view={layerView}
            tool={tool === "eraser" ? "select" : tool}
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
              setHidden(false);
              setLast(null);
              commitShapes([...shapesRef.current, x], "once", "Add");
            }}
            onDelete={(ids) => {
              const set = new Set(ids);
              commitShapes(shapesRef.current.filter((x) => !set.has(x.id)), "once", "Delete");
              setPickedState([]);
            }}
            editing={editing}
            setEditing={setEditing}
            nextStep={shapes.filter((x) => x.kind === "step").reduce((m, x) => Math.max(m, x.n ?? 0), 0) + 1}
            onRevert={() => {
              if (!gesture.current) return;
              const back = gesture.current;
              gesture.current = null;
              setShapes(back);
            }}
          />
        </div>
      )}

      {!barWindow && (
      <div
        ref={barRef}
        className={cn(
          // w-max: an absolute box near the right edge would otherwise wrap early.
          "absolute z-20 flex w-max flex-wrap items-center gap-0.5 rounded-xl border border-white/10 bg-[#1c1e25]/95 p-1 text-[12px] text-white shadow-2xl",
          snipping && "invisible",
        )}
        style={barStyle}
        data-testid="draw-bar"
        onPointerDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        <DrawToolbar
          s={barState}
          act={onBarCmd}
          low={low}
          grip={
            <div
              className="grid h-8 w-5 shrink-0 cursor-grab place-items-center text-white/40 active:cursor-grabbing"
              title="Drag to move the bar"
              onPointerDown={onGripDown}
              onPointerMove={onGripMove}
              onPointerUp={onGripUp}
              onPointerCancel={onGripUp}
              onDoubleClick={() => setBarPos(null)}
            >
              {svg(ICON.grip, "h-4 w-4 stroke-[2.5]")}
            </div>
          }
        />
      </div>
      )}

      {sheet && (
        <>
          <div className="absolute inset-0 z-[89]" onPointerDown={(e) => (e.stopPropagation(), setSheet(null))} />
          {/* On the screen the bar is on (the list is "fixed" inside this box). */}
          <div className="absolute z-[90]" style={{ ...sheetBox(), transform: "translateZ(0)" }} data-testid="draw-sheet">
            <ShortcutsOverlay
              mode={sheet}
              onClose={() => setSheet(null)}
              onEdit={() => {
                void openPage("lastshot://settings/shortcuts");
                close();
              }}
            />
          </div>
        </>
      )}

      {error && (
        <div role="alert" className="absolute bottom-6 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-lg bg-[#3a1d22] py-2 pl-3 pr-2 text-[12px] text-white shadow-2xl">
          {error}
          <CloseX onClick={() => setError(null)} className="text-white/70" />
        </div>
      )}
    </div>
  );
}
