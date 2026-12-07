/**
 * The inside of a live frame (kind "live"): a part of the screen mirrored
 * live, which you zoom (the −/%/+ chip, Ctrl+drag, the wheel), pan (Alt+drag
 * or the middle button; never a plain drag), move (the strip's grip), keep on
 * top, and draw over.
 *
 * The pixels come from src-tauri/src/live_view.rs as raw packets; they are
 * painted into an off-screen canvas that the shared Viewer shows, so zoom,
 * pan, grid, colour and the right-click menu are the pictures' own. Drawings
 * are the screenshot editor's (AnnotationLayer), kept in the part's own
 * pixels, so they stay on the same spot while the picture moves under them.
 *
 * Frames never take the keyboard focus (the game or app behind keeps it), so
 * zoom and pan use the mouse and the modifiers a pointer event carries
 * (Ctrl, Alt); the keyboard is taken only while the text tool is in use.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AnnotationLayer from "../annotate/AnnotationLayer";
import { drawShape } from "../annotate/draw";
import { DEFAULT_STYLE, PALETTE, type Shape, type Style, type Tool } from "../annotate/shapes";
import Viewer, { DEFAULT_SETTINGS, type ViewerApi } from "../viewer/Viewer";
import { pan, wheelFactor, zoomAt, zoomPercent, type Size, type View } from "../viewer/math";
import { copyPng } from "../viewer/io";
import { saveCanvasAs } from "../lib/snipSave";
import { errSentence } from "../lib/errors";
import { cn } from "../utils/cn";
import { frames, inApp, onFlush, popOutCanvas, type Frame } from "./frames";
import { getScope, releaseScope, setFocusScope } from "../lib/history/scope";
import { stepScope, useScopeVersion } from "../lib/history/panel";
import { UndoSteps } from "../components/UndoSteps";
import { TOAST_EVENT } from "../lib/errorFixes";
import { clampFps, costNote, DEFAULT_FPS, displaySize, FPS_CHOICES, layerView, measuredFps, parseMessage, type LiveRegion, type LiveViewState } from "./live";

/** The drawing tools. Text takes the keyboard while it is chosen (a frame has none otherwise). */
/** What a new drawing is called in the history ("Undone: Draw a box"). */
const DRAW_WORD: Partial<Record<Shape["kind"], string>> = { rect: "Draw a box", ellipse: "Draw an ellipse", line: "Draw a line", arrow: "Draw an arrow", pen: "Draw", highlight: "Highlight", text: "Add text", step: "Add a number step" };

const LIVE_TOOLS: { id: Tool; label: string; d: string }[] = [
  { id: "select", label: "Select and move", d: "M3 2l9 5-4 1.5L6.5 13z" },
  { id: "pen", label: "Pen", d: "M3 13c2-1 3-5 5-6s3 2 5 0" },
  { id: "arrow", label: "Arrow", d: "M3 13L13 3M7 3h6v6" },
  { id: "rect", label: "Rectangle", d: "M2.5 4h11v8h-11z" },
  { id: "ellipse", label: "Ellipse", d: "M8 3.5c3.3 0 6 2 6 4.5s-2.7 4.5-6 4.5S2 10.5 2 8s2.7-4.5 6-4.5z" },
  { id: "highlight", label: "Highlighter", d: "M3 11l6-6 3 3-6 6H3zM9 5l2-2 3 3-2 2" },
  { id: "text", label: "Text (the keyboard is yours while it is chosen)", d: "M3 3h10M8 3v10M6 13h4" },
  { id: "step", label: "Number step", d: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM7 6l1.5-1v6" },
  { id: "redact", label: "Black box", d: "M2.5 5h11v6h-11z" },
];

const tb = "grid h-6 min-w-6 place-items-center rounded px-1 text-[11px] text-white/85 hover:bg-white/15 hover:text-white disabled:opacity-30";

const Ico = ({ d }: { d: string }) => (
  <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);

/** The test pattern of the browser preview (no native capture there). */
function simulate(c: HTMLCanvasElement, w: number, h: number, t: number) {
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const g = c.getContext("2d")!;
  g.fillStyle = "#1b2230";
  g.fillRect(0, 0, w, h);
  g.strokeStyle = "#2f3b52";
  for (let x = 0; x < w; x += 40) (g.beginPath(), g.moveTo(x, 0), g.lineTo(x, h), g.stroke());
  for (let y = 0; y < h; y += 40) (g.beginPath(), g.moveTo(0, y), g.lineTo(w, y), g.stroke());
  g.fillStyle = "#5d72db";
  const bx = ((t / 8) % (w + 80)) - 40;
  g.fillRect(bx, h / 2 - 30, 80, 60);
  g.fillStyle = "#e6e9f2";
  g.font = "16px sans-serif";
  g.fillText(`simulated live view ${w}x${h}  ${(t / 1000).toFixed(1)} s`, 12, 24);
}

type Gesture = { kind: "pan"; x: number; y: number; v: View } | { kind: "zoom"; y: number; at: { x: number; y: number }; v: View };

export default function LiveBody({ frame, say }: { frame: Frame; say: (m: string, action?: { label: string; run: () => void }) => void }) {
  const saved = useMemo(() => (frame.view ?? {}) as LiveViewState, []); // eslint-disable-line react-hooks/exhaustive-deps
  const region: LiveRegion = saved.region ?? { x: frame.x, y: frame.y, w: frame.w, h: frame.h };
  const id = frame.id;

  const canvas = useMemo(() => document.createElement("canvas"), []);
  const [version, setVersion] = useState(0);
  const [size, setSize] = useState<Size>({ w: region.w, h: region.h });
  const [fps, setFps] = useState(clampFps(saved.fps ?? DEFAULT_FPS));
  const [frozen, setFrozen] = useState(!!saved.frozen);
  const [showRec, setShowRec] = useState(!!saved.showRec);
  const [error, setError] = useState("");
  const [tries, setTries] = useState(0);
  const [real, setReal] = useState(0);
  const [menu, setMenu] = useState<"" | "fps">("");
  const [shapes, setShapes] = useState<Shape[]>(saved.shapes ?? []);
  const [draw, setDraw] = useState(false);
  const [tool, setTool] = useState<Tool>("pen");
  const [style, setStyle] = useState<Style>({ ...DEFAULT_STYLE, width: 4, shadow: false });
  const [picked, setPicked] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const shapesRef = useRef(shapes);
  shapesRef.current = shapes;
  const [view, setView] = useState<{ v: View; st: Size } | null>(null);
  const api = useRef<ViewerApi | null>(null);
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const fpsRef = useRef(fps);
  fpsRef.current = fps;
  const showRecRef = useRef(showRec);
  showRecRef.current = showRec;
  const times = useRef<number[]>([]);
  const session = useRef(0);
  const lastSeq = useRef(0);

  // ------------------------------------------------------------ remembering
  const state = useRef<LiveViewState>({ ...saved, region });
  const dirty = useRef(false);
  const timer = useRef(0);
  const saveNow = useCallback(() => {
    window.clearTimeout(timer.current);
    if (!dirty.current || !inApp()) return Promise.resolve();
    dirty.current = false;
    return frames.update(id, { view: state.current, badges: ["live"] }).catch(() => undefined);
  }, [id]);
  const save = useCallback(
    (p: Partial<LiveViewState>) => {
      state.current = { ...state.current, ...p };
      dirty.current = true;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void saveNow(), 700);
    },
    [saveNow],
  );
  useEffect(() => {
    const off = onFlush(saveNow);
    return () => {
      off();
      void saveNow();
    };
  }, [saveNow]);

  const ack = useCallback(
    (seq: number) => {
      if (session.current) void window.__TAURI__?.core.invoke("live_ack", { id, session: session.current, seq }).catch(() => undefined);
    },
    [id],
  );

  // ------------------------------------------------------------ the feed
  useEffect(() => {
    let alive = true;
    setError("");
    session.current = 0;
    const paint = (buf: ArrayBuffer) => {
      const p = parseMessage(buf);
      if (!p || p.kind !== "frame" || !alive) return;
      lastSeq.current = p.seq;
      // Frozen: nothing is painted, but the frame is acknowledged, so the capture never waits on it.
      if (frozenRef.current) return ack(p.seq);
      if (canvas.width !== p.w || canvas.height !== p.h) {
        canvas.width = p.w;
        canvas.height = p.h;
        setSize({ w: p.w, h: p.h });
      }
      const data = new Uint8ClampedArray(buf, 16, p.w * p.h * 4);
      canvas.getContext("2d")!.putImageData(new ImageData(data, p.w, p.h), 0, 0);
      times.current.push(performance.now());
      if (times.current.length > 70) times.current.splice(0, times.current.length - 70);
      setVersion((n) => n + 1);
      ack(p.seq);
    };
    if (!inApp()) {
      // Browser preview: a moving test pattern at the chosen rate.
      const t0 = performance.now();
      const timerId = window.setInterval(() => {
        if (frozenRef.current) return;
        simulate(canvas, region.w, region.h, performance.now() - t0);
        times.current.push(performance.now());
        if (times.current.length > 70) times.current.splice(0, times.current.length - 70);
        setVersion((n) => n + 1);
      }, 1000 / fpsRef.current);
      return () => {
        alive = false;
        window.clearInterval(timerId);
      };
    }
    const t = window.__TAURI__!;
    const Chan = (t.core as unknown as { Channel: new <T>() => { onmessage: (m: T) => void } }).Channel;
    const ch = new Chan<ArrayBuffer | { kind: string; text: string }>();
    ch.onmessage = (m) => {
      if (!alive) return;
      if (m instanceof ArrayBuffer || ArrayBuffer.isView(m)) return paint(m instanceof ArrayBuffer ? m : (m.buffer as ArrayBuffer));
      const n = parseMessage(m);
      if (n?.kind === "error") setError(n.text);
      else if (n?.kind === "note") say(n.text);
    };
    void t.core
      .invoke<{ session: number; warn?: string | null }>("live_start", {
        id,
        x: region.x,
        y: region.y,
        w: region.w,
        h: region.h,
        fps: fpsRef.current,
        showInRecordings: showRecRef.current,
        displayW: frame.w,
        displayH: frame.h,
        onFrame: ch,
      })
      .then((info) => {
        if (!alive) return;
        session.current = info.session;
        if (info.warn) say(info.warn);
        if (frozenRef.current) void t.core.invoke("live_pause", { id, on: true });
        if (lastSeq.current) ack(lastSeq.current);
      })
      .catch((e) => alive && setError(errSentence(e)));
    return () => {
      alive = false;
      void t.core.invoke("live_stop", { id }).catch(() => undefined);
    };
  }, [id, canvas, region.x, region.y, region.w, region.h, tries]); // eslint-disable-line react-hooks/exhaustive-deps

  // The real rate, shown while the menu is open (a still screen sends nothing, and that is fine).
  useEffect(() => {
    if (menu !== "fps") return;
    const i = window.setInterval(() => setReal(measuredFps(times.current, performance.now())), 500);
    return () => window.clearInterval(i);
  }, [menu]);

  const invoke = useCallback((cmd: string, args: Record<string, unknown>) => (inApp() ? window.__TAURI__!.core.invoke(cmd, args).catch(() => undefined) : Promise.resolve(undefined)), []);

  const freeze = useCallback(
    (on: boolean) => {
      setFrozen(on);
      save({ frozen: on });
      void invoke("live_pause", { id, on });
      say(on ? "Frozen: nothing is captured. Draw or zoom, then resume" : "Live again");
    },
    [id, invoke, save, say],
  );
  const setRate = useCallback(
    (n: number) => {
      setFps(n);
      save({ fps: n });
      void invoke("live_fps", { id, fps: n });
      say(`${n} frames a second`);
    },
    [id, invoke, save, say],
  );
  const toggleRec = () => {
    const on = !showRec;
    setShowRec(on);
    save({ showRec: on });
    if (inApp())
      void window.__TAURI__!.core
        .invoke<boolean>("live_show_in_recordings", { id, on })
        .then((ok) => say(on ? "This frame now shows in recordings and the replay (its own spot is left blank in the mirror)" : ok ? "Hidden from recordings and the replay" : "This Windows cannot hide the frame from recordings: its own spot stays blank in the mirror"))
        .catch(() => undefined);
  };
  const repick = useCallback(() => {
    void invoke("live_repick", { id });
    say("Pick the new part of the screen");
  }, [id, invoke, say]);

  // The Pinned pictures list drives a live frame too (freeze, frame rate, another part, zoom).
  const run = useRef({ freeze, setRate, repick });
  run.current = { freeze, setRate, repick };
  useEffect(() => {
    if (!inApp()) return;
    let alive = true;
    const offs: (() => void)[] = [];
    const keep = (p: Promise<() => void>) => void p.then((u) => (alive ? offs.push(u) : u()));
    keep(
      frames.onControl(id, (c) => {
        if (c.op === "liveFreeze") run.current.freeze(!frozenRef.current);
        else if (c.op === "liveFps") run.current.setRate(c.fps);
        else if (c.op === "liveRepick") run.current.repick();
      }),
    );
    keep(
      frames.onCommand(id, (cmd) => {
        const a = api.current;
        if (!a) return;
        if (cmd === "zoomIn") a.zoomBy(1.25);
        else if (cmd === "zoomOut") a.zoomBy(1 / 1.25);
        else if (cmd === "fit") a.fit();
        else if (cmd === "actual") a.zoom100();
      }),
    );
    // The part was moved (from this frame or the snip): remembered for the next start.
    const t = window.__TAURI__!;
    void t.event.listen<LiveRegion>("lastshot://live-region", (e) => {
      if (!alive) return;
      save({ region: e.payload });
      say("Now showing the new part");
    }).then((u) => (alive ? offs.push(u) : u()));
    return () => {
      alive = false;
      offs.forEach((u) => u());
    };
  }, [id, save, say]);

  // ------------------------------------------------------------ what the packet is scaled to
  useEffect(() => {
    if (!view) return;
    const d = displaySize(size.w, size.h, view.v.scale, window.devicePixelRatio || 1);
    const t = window.setTimeout(() => void invoke("live_display", { id, w: d.w, h: d.h }), 300);
    return () => window.clearTimeout(t);
  }, [view, size.w, size.h, id, invoke]);

  // ------------------------------------------------------------ drawings
  /** The drawings before the move or resize in progress (one undo step per gesture). */
  const base = useRef<Shape[] | null>(null);
  // One history for the window (card T16): every drawing change is a named step of this frame's scope, the one
  // Ctrl+Z, Ctrl+Y and the strip's Undo step. The frame is its own window: the main window's history never sees it (R11).
  // Looked up on every render (a map read), so a scope released by a remount is made again (as Viewer does).
  const hist = getScope<Shape[]>(`live:${id}`, { title: "Drawings", kind: "state", group: "Pop-out", rootState: shapesRef.current });
  useScopeVersion(hist);
  useEffect(() => {
    setFocusScope(hist.id);
    return hist.attach((st) => {
      base.current = null;
      setShapes(st);
      save({ shapes: st });
      setPicked((p) => p.filter((x) => st.some((y) => y.id === x)));
    });
  }, [hist, save]);
  useEffect(
    () => () => {
      setFocusScope(null);
      releaseScope(`live:${id}`);
    },
    [id],
  );
  // A history note ("Undone: Draw a box", "Nothing to undo here") shows in the frame's own line: this window has no toasts.
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ title?: string; action?: { label: string; run: () => void } }>).detail;
      if (d?.title) say(d.title, d.action);
    };
    window.addEventListener(TOAST_EVENT, on);
    return () => window.removeEventListener(TOAST_EVENT, on);
  }, [say]);
  const commit = useCallback(
    (next: Shape[], label: string) => {
      const before = base.current ?? shapesRef.current;
      base.current = null;
      setShapes(next);
      save({ shapes: next });
      if (before !== next) hist.record(before, next, label, { noGroup: true });
    },
    [save, hist],
  );
  const undo = () => void stepScope(hist, "undo");
  const clear = () => {
    if (!shapes.length) return;
    commit([], "Clear the drawings");
    setPicked([]);
    say("Drawings cleared (Undo or Ctrl+Z brings them back)");
  };

  // The text tool needs the keyboard; nothing else in a frame does.
  const wantKeys = draw && (tool === "text" || editing !== null);
  useEffect(() => {
    if (!inApp()) return;
    void frames.keys(id, wantKeys).catch(() => undefined);
    return () => {
      void frames.keys(id, false).catch(() => undefined);
    };
  }, [id, wantKeys]);

  // The drawings, painted over the picture with the same maths the export uses.
  const ink = useRef<HTMLCanvasElement | null>(null);
  const lv = useMemo(() => (view ? layerView(view.v, size) : { scale: 1, ox: 0, oy: 0 }), [view, size]);
  useEffect(() => {
    const c = ink.current;
    if (!c || !view) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(view.st.w * dpr);
    const h = Math.round(view.st.h * dpr);
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const g = c.getContext("2d")!;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, w, h);
    g.setTransform(dpr * lv.scale, 0, 0, dpr * lv.scale, dpr * lv.ox, dpr * lv.oy);
    const list = shapes.filter((s) => !s.hidden && s.id !== editing);
    for (const s of [...list.filter((s) => s.kind === "spotlight"), ...list.filter((s) => s.kind !== "spotlight")]) drawShape(g, s, { content: size });
  }, [shapes, view, lv, size, editing]);

  // Zoom and pan by the mouse, with or without drawing: Ctrl+drag scrubs the zoom, Alt+drag or the
  // middle button pans, the wheel zooms. (A plain drag never pans; the strip's grip moves the frame.)
  const gesture = useRef<Gesture | null>(null);
  const onGestureDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('[data-testid="live-tools"]')) return;
    const a = api.current;
    if (!a) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const at = { x: e.clientX - r.left, y: e.clientY - r.top };
    if (e.button === 1 || (e.button === 0 && e.altKey)) gesture.current = { kind: "pan", x: e.clientX, y: e.clientY, v: a.getView() };
    else if (e.button === 0 && e.ctrlKey) gesture.current = { kind: "zoom", y: e.clientY, at, v: a.getView() };
    else return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };
  const onGestureMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    const a = api.current;
    if (!g || !a) return;
    if (g.kind === "pan") a.setView(pan(g.v, e.clientX - g.x, e.clientY - g.y));
    else a.setView(zoomAt(g.v, g.at, Math.pow(1.01, g.y - e.clientY), window.devicePixelRatio || 1));
  };
  const onGestureUp = () => {
    gesture.current = null;
  };
  const onWheel = (e: React.WheelEvent) => {
    const a = api.current;
    if (!a || e.shiftKey || e.ctrlKey) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    a.setView(zoomAt(a.getView(), { x: e.clientX - r.left, y: e.clientY - r.top }, wheelFactor(e.deltaY, e.deltaMode), window.devicePixelRatio || 1));
  };

  // ------------------------------------------------------------ outputs
  /** The picture as it is now with the drawings on it, full resolution. */
  const compose = useCallback((): HTMLCanvasElement => {
    const c = document.createElement("canvas");
    c.width = canvas.width || size.w;
    c.height = canvas.height || size.h;
    const g = c.getContext("2d")!;
    g.drawImage(canvas, 0, 0);
    const list = shapesRef.current.filter((s) => !s.hidden);
    for (const s of [...list.filter((s) => s.kind === "spotlight"), ...list.filter((s) => s.kind !== "spotlight")]) drawShape(g, s, { content: { w: c.width, h: c.height } });
    return c;
  }, [canvas, size]);
  const fail = (what: string) => (e: unknown) => say(`${what}: ${errSentence(e)}`);
  const snapshot = () =>
    void popOutCanvas(compose(), "Snapshot", undefined, { x: frame.x + 24, y: frame.y + 24 })
      .then(() => say("Pinned a picture of it (this frame keeps running)"))
      .catch(fail("Could not pin it"));
  const copy = () =>
    void copyPng(compose().toDataURL("image/png"))
      .then(() => say("Copied the picture with your drawings"))
      .catch(fail("Could not copy"));
  const save2 = () =>
    void saveCanvasAs(compose(), { stem: "Live view", title: "Save the live view as" })
      .then((p) => p && say(`Saved ${p}`))
      .catch(fail("Could not save"));

  const initialFitted = saved.v ? (saved.fit ?? !saved.st) : undefined;
  const nextStep = shapes.filter((x) => x.kind === "step").reduce((m, x) => Math.max(m, x.n ?? 0), 0) + 1;
  const dpr = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  const percent = view ? Math.round(zoomPercent(view.v, dpr)) : 100;

  if (error)
    return (
      <div className="grid h-full place-items-center bg-black/75 p-3 text-center text-[12px] text-white/85" data-testid="live-error">
        <div className="max-w-[320px]">
          <div className="mb-2 font-semibold">The live view stopped</div>
          <div className="mb-3 text-white/70">{error}</div>
          <div className="flex justify-center gap-2">
            <button type="button" className="rounded border border-white/25 px-3 py-1 hover:bg-white/10" onClick={() => setTries((n) => n + 1)}>
              Try again
            </button>
            {inApp() && (
              <button type="button" className="rounded border border-white/25 px-3 py-1 hover:bg-white/10" onClick={repick}>
                Pick the part again
              </button>
            )}
          </div>
        </div>
      </div>
    );

  return (
    <div
      className="absolute inset-0"
      data-testid="live-body"
      data-frozen={frozen ? "1" : "0"}
      data-fps={fps}
      onPointerDownCapture={onGestureDown}
      onPointerMove={onGestureMove}
      onPointerUp={onGestureUp}
      onPointerCancel={onGestureUp}
    >
      <Viewer
        className="absolute inset-0"
        source={canvas}
        version={version}
        name={frame.title}
        background="none"
        bar="none"
        leftDragPans={false}
        keys={false}
        undo={false}
        exportKeys={false}
        follow="scale"
        settings={DEFAULT_SETTINGS}
        apiRef={(a: ViewerApi | null) => {
          api.current = a;
        }}
        initialView={(saved.v as View | undefined) ?? null}
        initialStage={(saved.st as Size | undefined) ?? null}
        initialFitted={initialFitted}
        onViewChange={(v, st, _c, fitted) => {
          setView({ v, st });
          save({ v, st, fit: fitted });
        }}
        onStatus={say}
      />
      <canvas ref={ink} className="pointer-events-none absolute inset-0 h-full w-full" data-testid="live-ink" data-live-shapes={shapes.length} />
      {draw && view && (
        <div className="absolute inset-0" data-testid="live-draw-layer" onWheel={onWheel}>
          <AnnotationLayer
            className="absolute inset-0"
            shapes={shapes}
            content={size}
            view={lv}
            tool={tool}
            style={style}
            selected={picked}
            onSelect={setPicked}
            onChange={(changed, done, label) => {
              const by = new Map(changed.map((x) => [x.id, x]));
              const next = shapesRef.current.map((x) => by.get(x.id) ?? x);
              if (done) return commit(next, label || "Move");
              base.current ??= shapesRef.current;
              setShapes(next);
            }}
            onCreate={(s) => commit([...shapesRef.current, s], DRAW_WORD[s.kind] ?? "Draw")}
            onDelete={(ids) => {
              const gone = new Set(ids);
              commit(shapesRef.current.filter((x) => !gone.has(x.id)), gone.size > 1 ? `Delete ${gone.size} drawings` : "Delete a drawing");
              setPicked([]);
            }}
            editing={editing}
            setEditing={setEditing}
            nextStep={nextStep}
          />
        </div>
      )}
      {frozen && (
        <div className="pointer-events-none absolute left-1.5 top-9 rounded bg-black/60 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-white/85" data-testid="live-frozen-badge">
          Frozen
        </div>
      )}
      {/* The live tools: over the picture's top edge, while the mouse is on the frame (or you are drawing). */}
      <div
        className={cn(
          "absolute inset-x-1 top-1 flex flex-wrap items-center gap-0.5 rounded-md bg-black/65 px-1 py-0.5 backdrop-blur-sm transition-opacity",
          draw || menu ? "opacity-100" : "opacity-0 group-hover/frame:opacity-100",
        )}
        data-testid="live-tools"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button type="button" className={cn(tb, frozen && "bg-white/20")} title={frozen ? "Resume the live view" : "Freeze: stop capturing, keep looking (costs nothing)"} onClick={() => freeze(!frozen)} data-testid="live-freeze">
          <Ico d={frozen ? "M5 3.5v9l7-4.5z" : "M5 3.5v9M11 3.5v9"} />
        </button>
        <button type="button" className={tb} title="Zoom out" onClick={() => api.current?.zoomBy(1 / 1.25)} data-testid="live-zoom-out">
          −
        </button>
        <button type="button" className={cn(tb, "w-11 font-mono")} title="Zoom: click for the whole part, or 100%. Ctrl+drag zooms, Alt+drag or the middle button pans, the wheel zooms" onClick={() => (api.current?.fitted() ? api.current?.zoom100() : api.current?.fit())} data-testid="live-zoom">
          {percent}%
        </button>
        <button type="button" className={tb} title="Zoom in" onClick={() => api.current?.zoomBy(1.25)} data-testid="live-zoom-in">
          +
        </button>
        <button type="button" className={cn(tb, draw && "bg-white/20")} title="Draw on it" onClick={() => setDraw(!draw)} data-testid="live-draw">
          <Ico d="M3 13c2-1 3-5 5-6s3 2 5 0" />
        </button>
        {draw && (
          <>
            {LIVE_TOOLS.map((t) => (
              <button key={t.id} type="button" className={cn(tb, tool === t.id && "bg-white/25")} title={t.label} onClick={() => setTool(t.id)} data-testid={`live-tool-${t.id}`}>
                <Ico d={t.d} />
              </button>
            ))}
            <span className="mx-0.5 flex items-center gap-0.5">
              {PALETTE.slice(0, 5).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Colour ${c}`}
                  title={c}
                  onClick={() => setStyle({ ...style, color: c })}
                  className={cn("h-3.5 w-3.5 rounded-full border", style.color === c ? "border-white" : "border-white/30")}
                  style={{ background: c }}
                />
              ))}
            </span>
            <button type="button" className={tb} title={hist.canUndo ? `Undo: ${hist.tree.cur.name ?? hist.tree.cur.label}` : "Nothing to undo"} aria-label="Undo the last drawing change" disabled={!hist.canUndo} onClick={undo} data-testid="live-undo">
              <Ico d="M5 3L2 6l3 3M2 6h7.5a4 4 0 0 1 0 8H7" />
            </button>
            <UndoSteps scope={hist} testid="live-undo-steps" className={cn(tb, "min-w-0 w-4 px-0 text-[10px]")} />
            <button type="button" className={tb} title="Clear the drawings" disabled={!shapes.length} onClick={clear} data-testid="live-clear">
              <Ico d="M4 4l8 8M12 4l-8 8" />
            </button>
          </>
        )}
        <span className="mx-0.5 h-4 w-px bg-white/20" />
        <button type="button" className={tb} title="Pin a picture of it (with your drawings); this frame keeps running" onClick={snapshot} data-testid="live-snapshot">
          <Ico d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6zM8 8.5V14" />
        </button>
        <button type="button" className={tb} title="Copy the picture with your drawings" onClick={copy} data-testid="live-copy">
          <Ico d="M5 5h8v9H5zM3 11V2h8" />
        </button>
        <button type="button" className={tb} title="Save the picture with your drawings…" onClick={save2} data-testid="live-save">
          <Ico d="M3 2h8l2 2v10H3zM5 2v4h5V2M5 14v-4h6v4" />
        </button>
        {inApp() && (
          <button type="button" className={tb} title="Pick another part of the screen for this frame" onClick={repick} data-testid="live-repick">
            <Ico d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" />
          </button>
        )}
        <button type="button" className={cn(tb, showRec && "bg-white/20")} title={showRec ? "This frame shows in recordings and the replay. Click to hide it from them" : "This frame is hidden from recordings and the replay. Click to show it in them"} onClick={toggleRec} data-testid="live-rec">
          <Ico d="M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4zM8 6.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z" />
        </button>
        <div className="relative ml-auto">
          <button type="button" className={cn(tb, "font-mono")} title="Frame rate" onClick={() => setMenu(menu ? "" : "fps")} data-testid="live-fps">
            {fps} fps
          </button>
          {menu === "fps" && (
            <div className="absolute right-0 top-full z-20 mt-1 w-[230px] rounded-lg border border-white/15 bg-[#14161c] p-1 text-[11px] text-white/85 shadow-2xl" data-testid="live-fps-menu">
              {FPS_CHOICES.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={cn("flex w-full items-center justify-between rounded px-2 py-1 text-left hover:bg-white/10", n === fps && "bg-white/10")}
                  onClick={() => (setRate(n), setMenu(""))}
                >
                  <span>{n} frames a second</span>
                  {n === DEFAULT_FPS && <span className="text-white/50">default</span>}
                </button>
              ))}
              <div className="px-2 pb-1 pt-1.5 leading-snug text-white/60">
                {costNote(size.w, size.h, fps)}. Now: {real} fps.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
