import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import AnnotationLayer from "../annotate/AnnotationLayer";
import type { ImageCache } from "../annotate/draw";
import type { Shape, Style, Tool } from "../annotate/shapes";
import { CROP_ASPECTS, type CropAspect, resizeCrop } from "../lib/edit";
import type { CropRect } from "../lib/types";
import { end } from "../timeline/model";
import type { EditPhase } from "../timeline/TimelineView";
import { cn } from "../utils/cn";
import { baseBox, boxOf, cornersOf, drawFrame, hitsPlaced, picturesAt, placement, shapesAt, type PicBox } from "./compose";
import { type Handle, MAX_FACTOR, angleTo, dragHandle, picFromBox, snapBox, toCanvas } from "./transform";
import type { Player } from "./player";
import { type EdItem, type EdProject, type Picture, outputFps, outputSize } from "./project";
import { urlOf } from "./store";
import { type PView, FIT, dragFactor, isFit, layout, zoomAround, zoomToPercent } from "./previewView";
import { isTextField as isTyping } from "../lib/shortcuts";
import { PAN_HINT, isPanPress, noteAltUsed, useAltHeld, wheelScrubDelta } from "../lib/gestures";
import { editorKey } from "./keyTables";

/**
 * The picture: what export makes at the playhead, drawn on a canvas, with
 * the annotation layer on top (draw, select, move, resize, turn, type) and
 * handles to move and size a selected clip or picture (picture in picture).
 * Crop mode shows the whole source with a crop box to drag.
 */

export type SafeZone = "off" | "title" | "vertical";

export interface PreviewProps {
  p: EdProject;
  player: Player;
  images: ImageCache;
  imgVer: number;
  selection: Set<string>;
  onSelect: (ids: Set<string>) => void;
  tool: Tool;
  style: Style;
  onShapes: (changed: Shape[], commit: boolean, label: string) => void;
  onCreateShape: (s: Shape) => void;
  onDeleteItems: (ids: string[]) => void;
  editing: string | null;
  setEditing: (id: string | null) => void;
  onPic: (id: string, patch: Partial<Picture>, phase: EditPhase, label: string) => void;
  crop: { id: string; aspect: CropAspect } | null;
  setCrop: (c: { id: string; aspect: CropAspect } | null) => void;
  /** Preview resolution: 1 full, 0.5 half, 0.25 quarter. */
  quality: number;
  safe: SafeZone;
  onFocus: () => void;
  onToolDone: () => void;
  penTarget: string | null;
  empty: React.ReactNode;
  /** Zoom and pan of the picture (FIT = the whole picture). */
  view: PView;
  onView: (v: PView) => void;
  /** Filled with the zoom controls for the transport bar. */
  apiRef?: React.MutableRefObject<PreviewApi | null>;
  /** The picture's size on screen in percent, when it changes. */
  onPercent?: (pct: number) => void;
  /** The Hand tool is on: a plain left-drag pans (and clicks do not select). */
  hand?: boolean;
  /** Seconds one wheel notch over the picture moves the playhead (follows the timeline zoom). */
  wheelStep?: () => number;
  /** Right-click: the clip under the pointer (null: the picture itself); the object layer asks first for objects. */
  onContext?: (e: React.MouseEvent, itemId: string | null) => void;
}

export interface PreviewApi {
  /** Picture size on screen, in percent of its own pixels. */
  percent: () => number;
  /** An exact percent around the middle. */
  zoomTo: (pct: number) => void;
  zoomBy: (f: number) => void;
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

export default function Preview(P: PreviewProps) {
  const { p, player } = P;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [area, setArea] = useState({ w: 640, h: 360 });
  const { w: W, h: H } = outputSize(p);
  const { scale, dw, dh, ox, oy } = layout(area, W, H, P.view);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const pct = Math.round(scale * 100);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setArea({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---------------------------------------------------------------- drawing
  const latest = useRef(P);
  latest.current = P;
  useEffect(() => latest.current.onPercent?.(pct), [pct]);
  const raf = useRef(0);
  const draw = useCallback(() => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => {
      const c = canvasRef.current;
      const L = latest.current;
      if (!c) return;
      const { w, h } = outputSize(L.p);
      // The size on screen (zoomed in, never more than the output's own pixels).
      const s = Math.min(scaleRef.current, 4);
      const dpr = window.devicePixelRatio || 1;
      const k = Math.max(0.05, Math.min(1, (s * dpr) * L.quality));
      const cw = Math.max(2, Math.round(w * k));
      const ch = Math.max(2, Math.round(h * k));
      if (c.width !== cw) c.width = cw;
      if (c.height !== ch) c.height = ch;
      const g = c.getContext("2d");
      if (!g) return;
      drawFrame(g, L.p, L.player.time, w, h, k, { video: (it) => L.player.videoOf(it), image: L.images.get, urlOf }, L.editing);
    });
  }, []);

  useEffect(() => {
    player.onFrame = draw;
    return () => {
      if (player.onFrame === draw) player.onFrame = null;
    };
  }, [player, draw]);
  useEffect(draw, [draw, p, P.imgVer, P.quality, P.editing, dw, dh]);

  // Which annotation objects are on screen (changes as the playhead moves).
  const [visKey, setVisKey] = useState("");
  useEffect(() => {
    const upd = () => {
      const k = shapesAt(latest.current.p, player.time)
        .map((x) => x.item.id)
        .join(",");
      setVisKey((o) => (o === k ? o : k));
    };
    upd();
    return player.subscribe(upd);
  }, [player, p]);
  const visible = useMemo(() => {
    const ids = new Set(visKey ? visKey.split(",") : []);
    // Keep the object being typed into or selected on screen.
    return p.tl.items.filter((i) => i.kind === "shape" && i.shape && (ids.has(i.id) || i.id === P.editing)).map((i) => i.shape!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visKey, p.tl.items, P.editing]);
  // Annotation objects in drawing order.
  const ordered = useMemo(() => {
    const order = shapesAt(p, player.time).map((x) => x.item.id);
    return [...visible].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  const nextStep = useMemo(() => {
    let n = 0;
    for (const i of p.tl.items) if (i.shape?.kind === "step") n = Math.max(n, i.shape.n ?? 0);
    return n + 1;
  }, [p.tl.items]);
  const selectedShapes = [...P.selection].filter((id) => visible.some((s) => s.id === id));

  // ---------------------------------------------------- picture handles
  const selPic: EdItem | null = useMemo(() => {
    if (P.selection.size !== 1) return null;
    const it = p.tl.items.find((i) => P.selection.has(i.id));
    if (!it || (it.kind !== "video" && it.kind !== "image")) return null;
    return it;
  }, [p.tl.items, P.selection]);
  const [, setT] = useState(0);
  useEffect(() => player.subscribe(() => setT((x) => (selPic ? x + 1 : x))), [player, selPic]);
  const picShown = selPic && player.time >= selPic.start - 1e-6 && player.time < end(selPic);
  const placeOf = (it: EdItem) => placement(it, it.width || 1920, it.height || 1080, W, H);
  const picBox = (it: EdItem): PicBox => boxOf(placeOf(it));
  /** Guide lines while a picture is moved or sized: frame pixels. */
  const [guides, setGuides] = useState<{ x: number | null; y: number | null } | null>(null);
  /** What the held keys do while a handle is dragged (shown by the picture). */
  const [dragNote, setDragNote] = useState<string | null>(null);

  const toOut = (e: { clientX: number; clientY: number }) => {
    const r = boxRef.current!.getBoundingClientRect();
    return [(e.clientX - r.left - ox) / scale, (e.clientY - r.top - oy) / scale] as const;
  };

  const dragPic = (it: EdItem, e: { clientX: number; clientY: number; ctrlKey: boolean; shiftKey: boolean }, mode: "move" | "rotate" | Handle) => {
    const nw = it.width || 1920;
    const nh = it.height || 1080;
    const box0 = picBox(it);
    const base = baseBox(it, nw, nh, W, H);
    const lockPref = it.pic?.lock !== false;
    const [x0, y0] = toOut(e);
    const label = mode === "move" ? "Move picture" : mode === "rotate" ? "Turn picture" : "Size picture";
    let started = false;
    const mv = (ev: PointerEvent) => {
      const [x, y] = toOut(ev);
      if (!started) {
        if (Math.hypot(x - x0, y - y0) * scale < 3) return;
        started = true;
        P.onPic(it.id, {}, "start", label);
      }
      const round = (v: number) => Math.round(v * 10000) / 10000;
      if (mode === "move") {
        let b: PicBox = { ...box0, cx: box0.cx + (x - x0), cy: box0.cy + (y - y0) };
        let g: { x: number | null; y: number | null } = { x: null, y: null };
        // Ctrl is the key that moves (held from the press); Shift turns snapping off, as on the timeline.
        if (!ev.shiftKey) {
          const s = snapBox(b, W, H, 8 / scale);
          b = { ...b, cx: s.cx, cy: s.cy };
          g = { x: s.guideX, y: s.guideY };
        }
        setGuides(g.x === null && g.y === null ? null : g);
        setDragNote(ev.shiftKey ? "Shift: no snapping" : "Shift: no snapping (snaps to the edges and the middle)");
        P.onPic(it.id, { cx: round(b.cx / W), cy: round(b.cy / H) }, "live", label);
      } else if (mode === "rotate") {
        let a = angleTo(box0, x, y, ev.shiftKey ? 15 : 0);
        // A quarter turn is easy to hit (Ctrl: free).
        if (!ev.ctrlKey && !ev.shiftKey) for (const q of [-180, -90, 0, 90, 180]) if (Math.abs(a - q) < 3) a = q;
        if (a === 180) a = -180;
        setDragNote(`${Math.round(a)}° · Shift: steps of 15° · Ctrl: no snapping`);
        P.onPic(it.id, { angle: a || undefined }, "live", label);
      } else {
        const lock = lockPref !== ev.shiftKey;
        const b = dragHandle(box0, mode, x, y, { lock, fromCentre: ev.ctrlKey, max: Math.max(W, H) * MAX_FACTOR });
        setDragNote(`${Math.round(b.w)} × ${Math.round(b.h)}${lock ? " · ratio kept" : " · free"} · Shift: ${lock ? "free" : "keep ratio"} · Ctrl: from the centre`);
        const f = picFromBox(b, base, W, H);
        P.onPic(it.id, { scale: f.scale, scaleY: f.scaleY, cx: f.cx, cy: f.cy }, "live", label);
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      setGuides(null);
      setDragNote(null);
      if (started) P.onPic(it.id, {}, "end", label);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };

  /**
   * A click on the picture where there is no annotation selects the clip there. Moving it needs
   * a key (the user's rule for every picture: a plain drag never moves a clip by accident):
   * Ctrl+drag moves it (Photoshop's Ctrl = Move tool), and its handles size and turn it.
   * A plain drag on a selected clip only says which key moves it.
   */
  const onEmptyPointer = (e: React.PointerEvent): boolean => {
    if (P.tool !== "select") return false;
    const [x, y] = toOut(e);
    const pics = picturesAt(p, player.time).filter((i) => !p.tl.tracks.find((t) => t.id === i.track)?.locked);
    for (let k = pics.length - 1; k >= 0; k--) {
      const it = pics[k];
      if (!hitsPlaced(placeOf(it), x, y)) continue;
      if (e.ctrlKey) {
        if (!P.selection.has(it.id) || P.selection.size !== 1) P.onSelect(new Set([it.id]));
        dragPic(it, e, "move");
      } else {
        if (!P.selection.has(it.id)) P.onSelect(new Set([it.id]));
        hintMove(e);
      }
      return true;
    }
    return false;
  };
  /** A plain drag on a clip: nothing moves; a note says Ctrl+drag does it. */
  // A hint's listeners and timer go with the picture (closing the editor mid-press leaves nothing behind).
  const hintOff = useRef<(() => void) | null>(null);
  useEffect(() => () => hintOff.current?.(), []);
  const hintMove = (e: { clientX: number; clientY: number }) => {
    hintOff.current?.();
    const x0 = e.clientX;
    const y0 = e.clientY;
    let shown = false;
    let timer = 0;
    const mv = (ev: PointerEvent) => {
      // The release was missed (outside the window): it ends like a release.
      if (ev.pointerType === "mouse" && ev.buttons === 0) return up();
      if (shown || Math.hypot(ev.clientX - x0, ev.clientY - y0) < 8) return;
      shown = true;
      setDragNote("Ctrl+drag moves the clip · Alt+drag moves around the picture");
    };
    const ends = ["pointerup", "pointercancel", "lostpointercapture"] as const;
    const detach = () => {
      window.removeEventListener("pointermove", mv);
      ends.forEach((n) => window.removeEventListener(n, up));
      window.removeEventListener("blur", up);
    };
    const off = () => {
      detach();
      window.clearTimeout(timer);
      hintOff.current = null;
    };
    const up = () => {
      detach();
      if (shown) timer = window.setTimeout(() => setDragNote((n) => (n?.startsWith("Ctrl+drag moves") ? null : n)), 1600);
    };
    hintOff.current = off;
    window.addEventListener("pointermove", mv);
    ends.forEach((n) => window.addEventListener(n, up));
    window.addEventListener("blur", up);
  };

  // ------------------------------------------------- zoom and pan (no wheel needed)
  // Z+drag zooms, Alt+drag (or the Hand tool, or the middle button) pans.
  // Space is never taken here: it plays / pauses.
  const keysHeld = useRef({ z: false, over: false, lastKeyAt: 0, lastCode: "" });
  const [zHeld, setZHeld] = useState(false);
  const [overPic, setOverPic] = useState(false);
  const altHeld = useAltHeld(overPic);
  const viewRef = useRef(P.view);
  viewRef.current = P.view;
  const areaRef = useRef(area);
  areaRef.current = area;
  const [panning, setPanning] = useState(false);
  const handleProbe = useRef<((e: { clientX: number; clientY: number }) => boolean) | null>(null);
  if (P.apiRef)
    P.apiRef.current = {
      percent: () => Math.round(scaleRef.current * 100),
      zoomTo: (pct) => P.onView(zoomToPercent(areaRef.current, W, H, viewRef.current, pct)),
      zoomBy: (f) => P.onView(zoomAround(areaRef.current, W, H, viewRef.current, { x: areaRef.current.w / 2, y: areaRef.current.h / 2 }, f)),
    };
  // Z held before the pointer comes onto the picture still counts (as in the viewer): it only matters on the picture.
  const previewShown = () => !!document.querySelector<HTMLElement>('[data-testid="editor-preview"]')?.offsetParent;
  useEffect(() => {
    const k = keysHeld.current;
    const down = (e: KeyboardEvent) => {
      k.lastKeyAt = performance.now();
      k.lastCode = e.code;
      if (isTyping(e.target)) return;
      if (e.code === "KeyZ" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && (k.over || previewShown())) {
        k.z = true;
        setZHeld(true);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "KeyZ") {
        k.z = false;
        setZHeld(false);
      }
    };
    const blur = () => {
      k.z = false;
      setZHeld(false);
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", blur);
    };
  }, []);
  // Ctrl+wheel zooms at the pointer (a native listener: React's wheel is passive).
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const o = outputSize(latest.current.p);
      latest.current.onView(zoomAround(areaRef.current, o.w, o.h, viewRef.current, { x: e.clientX - r.left, y: e.clientY - r.top }, Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015))));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  /** Z+drag (zoom), Alt+drag / the Hand tool / the middle button (pan): taken before the drawing layer. */
  const onGesture = (e: React.PointerEvent) => {
    // The zoom buttons are buttons: Alt+click or Z+click on them is a click, never a pan or a zoom around them.
    if ((e.target as Element).closest?.('[data-testid="editor-preview-zoom"]')) return;
    const k = keysHeld.current;
    // The last key pressed repeats its keydown while held (at least once a
    // second). A Z that isn't the one repeating, with no modifier held,
    // lost its key-up somewhere: it no longer counts as held.
    const recent = (code: string) => k.lastCode === code && performance.now() - k.lastKeyAt < 1500;
    const mods = e.ctrlKey || e.altKey || e.shiftKey;
    if (k.z && !mods && !recent("KeyZ")) {
      k.z = false;
      setZHeld(false);
    }
    const zoom = e.button === 0 && k.z;
    let pan = !zoom && isPanPress(e, !!P.hand);
    // Alt on a handle of the selected object keeps its own meaning (resize from the centre).
    if (pan && e.button === 0 && e.altKey && !P.hand && handleProbe.current?.(e)) pan = false;
    if (!zoom && !pan) return;
    e.preventDefault();
    e.stopPropagation();
    if (pan && e.altKey) noteAltUsed();
    const r = boxRef.current!.getBoundingClientRect();
    const at = { x: e.clientX - r.left, y: e.clientY - r.top };
    const v0 = viewRef.current;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let moved = false;
    const zoomOut = e.altKey;
    if (pan) setPanning(true);
    const mv = (ev: PointerEvent) => {
      // The release was missed (outside the window): the pan or zoom ends, the hover never moves the picture.
      if (ev.pointerType === "mouse" && ev.buttons === 0) return done();
      const dx = ev.clientX - x0;
      const dy = ev.clientY - y0;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      if (zoom) P.onView(zoomAround(areaRef.current, W, H, v0, at, dragFactor(dx, dy)));
      else P.onView({ ...v0, x: v0.x + dx, y: v0.y + dy });
    };
    let ended = false;
    const done = () => {
      if (ended) return;
      ended = true;
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", done);
      window.removeEventListener("pointercancel", done);
      setPanning(false);
      // Z+click: closer; Z+Alt+click: farther (Photoshop).
      if (zoom && !moved && k.z) P.onView(zoomAround(areaRef.current, W, H, v0, at, zoomOut ? 0.5 : 2));
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", done);
    window.addEventListener("pointercancel", done);
  };

  // ---------------------------------------------------------------- crop
  const cropItem = P.crop ? p.tl.items.find((i) => i.id === P.crop!.id) ?? null : null;

  return (
    <div
      ref={boxRef}
      className="relative h-full w-full overflow-hidden bg-[#0b0c10]"
      style={zHeld ? { cursor: "zoom-in" } : panning ? { cursor: "grabbing" } : altHeld || P.hand ? { cursor: "grab" } : undefined}
      data-testid="editor-preview"
      onPointerDownCapture={(e) => {
        P.onFocus();
        onGesture(e);
      }}
      onPointerEnter={() => {
        keysHeld.current.over = true;
        setOverPic(true);
      }}
      onPointerLeave={() => {
        keysHeld.current.over = false;
        setOverPic(false);
      }}
      onAuxClick={(e) => e.button === 1 && e.preventDefault()}
      onWheel={(e) => {
        // An extra, never needed (the scroll bar and the arrow keys do the same):
        // the wheel over the picture moves time by a useful step, relative to the
        // timeline zoom (Shift: one frame). Not while playing.
        if (e.ctrlKey || e.altKey || player.playing) return;
        const fps = Math.max(1, Math.round(outputFps(p)));
        const d = wheelScrubDelta(e.deltaY, e.deltaMode, e.shiftKey, P.wheelStep?.() ?? 1, fps);
        if (d) player.seek(player.time + d);
      }}
      onContextMenu={(e) => {
        // The picture's own right-click menu (the object layer asks first, for what is under the pointer).
        if (cropItem || !P.onContext || e.defaultPrevented) return;
        e.preventDefault();
        const [x, y] = toOut(e);
        const pics = picturesAt(p, player.time).filter((i) => !p.tl.tracks.find((t) => t.id === i.track)?.locked);
        let hit: string | null = null;
        for (let k = pics.length - 1; k >= 0 && !hit; k--) {
          if (hitsPlaced(placeOf(pics[k]), x, y)) hit = pics[k].id;
        }
        P.onContext(e, hit);
      }}
    >
      <canvas
        ref={canvasRef}
        className="absolute bg-black shadow-[0_0_0_1px_rgba(255,255,255,0.06)]"
        style={{ left: ox, top: oy, width: dw, height: dh, imageRendering: P.quality < 1 ? "auto" : undefined }}
      />
      {!p.tl.items.length && <div className="absolute inset-0 grid place-items-center">{P.empty}</div>}
      {!cropItem && (overPic || !isFit(P.view)) && (
        // Zoom with buttons too (no wheel needed): − and + around the middle, the % goes back to the whole picture.
        <div className="absolute right-2 top-2 z-[4] flex items-center overflow-hidden rounded-md border border-white/15 bg-black/60 font-mono text-[10.5px] text-white/85" onPointerDownCapture={(e) => e.stopPropagation()} data-testid="editor-preview-zoom">
          <button type="button" className="px-1.5 py-0.5 hover:bg-black/80" title="Zoom out (also Z+Alt+click)" onClick={() => P.onView(zoomAround(areaRef.current, W, H, viewRef.current, { x: areaRef.current.w / 2, y: areaRef.current.h / 2 }, 1 / 1.5))}>
            −
          </button>
          <button
            type="button"
            onClick={() => P.onView(FIT)}
            disabled={isFit(P.view)}
            title={`Back to the whole picture (zoom: Z+drag, these buttons or Ctrl+wheel; pan: ${PAN_HINT}, the Hand tool or the middle button)`}
            className="border-x border-white/10 px-2 py-0.5 hover:bg-black/80 disabled:hover:bg-transparent"
            data-testid="editor-preview-fit"
          >
            {Math.round(scale * 100)}%{isFit(P.view) ? "" : " · Fit"}
          </button>
          <button type="button" className="px-1.5 py-0.5 hover:bg-black/80" title="Zoom in (also Z+click or Z+drag)" onClick={() => P.onView(zoomAround(areaRef.current, W, H, viewRef.current, { x: areaRef.current.w / 2, y: areaRef.current.h / 2 }, 1.5))}>
            +
          </button>
        </div>
      )}
      {!cropItem && (
        <AnnotationLayer
          keyFor={editorKey}
          className="absolute inset-0"
          shapes={ordered}
          content={{ w: W, h: H }}
          view={{ scale, ox, oy }}
          tool={P.tool}
          style={P.style}
          selected={selectedShapes}
          onSelect={(ids) => P.onSelect(new Set(ids))}
          onChange={P.onShapes}
          onCreate={P.onCreateShape}
          onDelete={P.onDeleteItems}
          editing={P.editing}
          setEditing={P.setEditing}
          nextStep={nextStep}
          penTarget={P.penTarget}
          onEmptyPointer={onEmptyPointer}
          onEmptyDoubleClick={(e) => {
            // Double-click on the picture: close up, double-click again: the whole picture (Photos, Photoshop, Figma).
            if (P.tool !== "select" || P.hand) return;
            if (!isFit(P.view)) return P.onView(FIT);
            const r = boxRef.current!.getBoundingClientRect();
            P.onView(zoomAround(areaRef.current, W, H, viewRef.current, { x: e.clientX - r.left, y: e.clientY - r.top }, scale < 0.95 ? 1 / scale : 2));
          }}
          onToolDone={P.onToolDone}
          onContext={(e, id) => P.onContext?.(e, id)}
          handleProbe={handleProbe}
        />
      )}
      {!cropItem && selPic && picShown && P.tool === "select" && (
        <PicHandles
          box={picBox(selPic)}
          scale={scale}
          ox={ox}
          oy={oy}
          locked={selPic.pic?.lock !== false}
          guides={guides}
          note={dragNote}
          frame={{ w: W, h: H }}
          area={area}
          onDrag={(e, mode) => dragPic(selPic, e, mode)}
          onLock={() => P.onPic(selPic.id, { lock: selPic.pic?.lock === false ? undefined : false }, "once", "Keep proportions")}
        />
      )}
      {P.safe !== "off" && !cropItem && <SafeZones kind={P.safe} x={ox} y={oy} w={dw} h={dh} />}
      {cropItem && (
        <CropOverlay
          key={cropItem.id}
          it={cropItem}
          area={area}
          aspect={P.crop!.aspect}
          setAspect={(a) => P.setCrop({ id: cropItem.id, aspect: a })}
          source={() => (cropItem.kind === "video" ? player.videoOf(cropItem) : cropItem.path ? P.images.get(urlOf(cropItem.path)) : null)}
          onCrop={(c, phase) => P.onPic(cropItem.id, { crop: c }, phase, "Crop")}
          onDone={() => P.setCrop(null)}
          player={player}
        />
      )}
    </div>
  );
}

const HANDLE_AT: Record<Handle, [number, number]> = { nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0] };

/** The cursor for a handle once the box is turned: the nearest of the four resize cursors. */
function cursorFor(h: Handle, angle: number): string {
  const [hx, hy] = HANDLE_AT[h];
  const a = (((Math.atan2(hy, hx) * 180) / Math.PI + angle) % 180 + 180) % 180; // an axis, so 0..180
  const k = Math.round(a / 45) % 4;
  return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][k];
}

function PicHandles({
  box,
  scale,
  ox,
  oy,
  locked,
  guides,
  note,
  frame,
  area,
  onDrag,
  onLock,
}: {
  box: PicBox;
  scale: number;
  ox: number;
  oy: number;
  locked: boolean;
  guides: { x: number | null; y: number | null } | null;
  note: string | null;
  frame: { w: number; h: number };
  /** The preview's own size: the turn handle, the lock and the note stay inside it (a full-frame clip has no room around it). */
  area: { w: number; h: number };
  onDrag: (e: React.PointerEvent, mode: "move" | "rotate" | Handle) => void;
  onLock: () => void;
}) {
  const at = (lx: number, ly: number) => {
    const [x, y] = toCanvas(box, lx, ly);
    return [ox + x * scale, oy + y * scale] as const;
  };
  const corners = cornersOf(box).map(([x, y]) => [ox + x * scale, oy + y * scale] as const);
  const [tx, ty] = at(0, -box.h / 2);
  const r = (box.angle * Math.PI) / 180;
  // 26 px above the top edge, along the box's own up direction; inside the box when the preview has no room above it.
  const up = ty - Math.cos(r) * 26 < 10 ? -1 : 1;
  const rotAt = [tx + Math.sin(r) * 26 * up, ty - Math.cos(r) * 26 * up] as const;
  const down = (mode: "move" | "rotate" | Handle) => (e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    onDrag(e, mode);
  };
  const [lx, ly] = at(0, box.h / 2);
  // Under the box when there is room, else inside it above the bottom handle; the note goes under the lock, or above it.
  const below = ly + 30 <= area.h;
  const lockTop = below ? ly + 10 : ly - 34;
  const noteTop = below && lockTop + 46 <= area.h ? lockTop + 24 : lockTop - 26;
  const noteX = area.w > 400 ? Math.max(200, Math.min(area.w - 200, lx)) : area.w / 2;
  return (
    <>
      {/* The picture's box as an area (BASICS: Area / frame on screen): left, top, width, height before the free angle. */}
      <div
        data-kind="area"
        data-testid="pic-area"
        className="pointer-events-none absolute z-[2]"
        style={{ left: ox + (box.cx - box.w / 2) * scale, top: oy + (box.cy - box.h / 2) * scale, width: box.w * scale, height: box.h * scale, transform: `rotate(${box.angle}deg)` }}
      />
      <svg className="pointer-events-none absolute inset-0 z-[3] h-full w-full overflow-visible">
        <polygon points={corners.map((c) => c.join(",")).join(" ")} fill="none" stroke="rgb(56 189 248)" strokeDasharray="5 3" />
        <line x1={tx} y1={ty} x2={rotAt[0]} y2={rotAt[1]} stroke="rgb(56 189 248)" />
        {guides?.x != null && <line x1={ox + guides.x * scale} x2={ox + guides.x * scale} y1={oy} y2={oy + frame.h * scale} stroke="#f0abfc" strokeDasharray="4 3" />}
        {guides?.y != null && <line y1={oy + guides.y * scale} y2={oy + guides.y * scale} x1={ox} x2={ox + frame.w * scale} stroke="#f0abfc" strokeDasharray="4 3" />}
      </svg>
      {(Object.keys(HANDLE_AT) as Handle[]).map((h) => {
        const [hx, hy] = HANDLE_AT[h];
        const [x, y] = at((hx * box.w) / 2, (hy * box.h) / 2);
        const edge = hx === 0 || hy === 0;
        return (
          <span
            key={h}
            title={`${edge ? "Drag to size this side" : "Drag to size from this corner"} · ${locked ? "the proportions are kept (Shift: free)" : "free (Shift: keep the proportions)"} · Ctrl: from the centre`}
            data-testid={`pic-handle-${h}`}
            className={cn("absolute z-[3] rounded-sm border border-sky-500 bg-white", edge ? "h-2.5 w-2.5" : "h-3 w-3")}
            style={{ left: x - (edge ? 5 : 6), top: y - (edge ? 5 : 6), cursor: cursorFor(h, box.angle) }}
            onPointerDown={down(h)}
          />
        );
      })}
      <span
        title="Drag to turn the picture (Shift: steps of 15 degrees, Ctrl: no snapping). Exact angle: the Picture panel."
        data-testid="pic-handle-rotate"
        className="absolute z-[3] grid h-4 w-4 place-items-center rounded-full border border-sky-500 bg-white text-[9px] leading-none text-sky-600"
        style={{ left: rotAt[0] - 8, top: rotAt[1] - 8, cursor: "grab" }}
        onPointerDown={down("rotate")}
      >
        ⟳
      </span>
      <button
        type="button"
        title={locked ? "Proportions are kept when sizing (click to size width and height freely)" : "Width and height size freely (click to keep the proportions)"}
        aria-pressed={locked}
        aria-label="Keep proportions"
        data-testid="pic-lock"
        className={cn("absolute z-[4] grid h-5 w-5 place-items-center rounded border text-[10px]", locked ? "border-sky-500 bg-sky-500 text-white" : "border-sky-500 bg-white text-sky-600")}
        style={{ left: lx - 10, top: lockTop }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={onLock}
      >
        {locked ? "=" : "≠"}
      </button>
      {note && (
        <div className="pointer-events-none absolute z-[4] -translate-x-1/2 whitespace-nowrap rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10.5px] text-white" style={{ left: noteX, top: noteTop }} data-testid="pic-note">
          {note}
        </div>
      )}
    </>
  );
}

function SafeZones({ kind, x, y, w, h }: { kind: SafeZone; x: number; y: number; w: number; h: number }) {
  return (
    <svg className="pointer-events-none absolute" style={{ left: x, top: y }} width={w} height={h}>
      {kind === "title" ? (
        <>
          <rect x={w * 0.05} y={h * 0.05} width={w * 0.9} height={h * 0.9} fill="none" stroke="rgba(255,255,255,0.45)" strokeDasharray="6 4" />
          <rect x={w * 0.1} y={h * 0.1} width={w * 0.8} height={h * 0.8} fill="none" stroke="rgba(255,214,102,0.6)" strokeDasharray="6 4" />
          <line x1={w / 2 - 10} x2={w / 2 + 10} y1={h / 2} y2={h / 2} stroke="rgba(255,255,255,0.5)" />
          <line y1={h / 2 - 10} y2={h / 2 + 10} x1={w / 2} x2={w / 2} stroke="rgba(255,255,255,0.5)" />
        </>
      ) : (
        <>
          {/* Shorts / TikTok / Reels: the app covers the top, the bottom and the right side. */}
          <rect x={0} y={0} width={w} height={h * 0.12} fill="rgba(255,77,79,0.18)" />
          <rect x={0} y={h * 0.72} width={w} height={h * 0.28} fill="rgba(255,77,79,0.18)" />
          <rect x={w * 0.84} y={h * 0.12} width={w * 0.16} height={h * 0.6} fill="rgba(255,77,79,0.18)" />
          <text x={6} y={14} fill="rgba(255,255,255,0.7)" fontSize={10}>
            Covered by app buttons on vertical video apps
          </text>
        </>
      )}
    </svg>
  );
}

/** The crop box over the whole source picture. */
function CropOverlay({
  it,
  area,
  aspect,
  setAspect,
  source,
  onCrop,
  onDone,
  player,
}: {
  it: EdItem;
  area: { w: number; h: number };
  aspect: CropAspect;
  setAspect: (a: CropAspect) => void;
  source: () => CanvasImageSource | null;
  onCrop: (c: CropRect | null, phase: EditPhase) => void;
  onDone: () => void;
  player: Player;
}) {
  const nw = it.width || 1920;
  const nh = it.height || 1080;
  const top = 44;
  const s = Math.min((area.w - 32) / nw, (area.h - top - 16) / nh);
  const dw = nw * s;
  const dh = nh * s;
  const ox = (area.w - dw) / 2;
  const oy = top + (area.h - top - dh) / 2;
  const r = it.pic?.crop ?? { x: 0, y: 0, w: 1, h: 1 };
  const c = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const paint = () => {
      const cv = c.current;
      const src = source();
      if (!cv || !src) return;
      cv.width = Math.round(dw);
      cv.height = Math.round(dh);
      cv.getContext("2d")!.drawImage(src, 0, 0, cv.width, cv.height);
    };
    paint();
    return player.subscribe(paint);
  }, [dw, dh, source, player]);

  const ratio = (a: CropAspect) => {
    const x = CROP_ASPECTS.find((q) => q.id === a);
    return x && x.w ? x.w / x.h : null;
  };
  /** The biggest box of an aspect, centred where the box is now. */
  const fitAspect = (a: CropAspect, size = 1): CropRect => {
    const want = ratio(a);
    if (!want) return r;
    const src = nw / nh;
    const w = (want < src ? want / src : 1) * size;
    const h = (want < src ? 1 : src / want) * size;
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    return { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
  };
  const sizeOf = () => {
    const want = ratio(aspect);
    if (!want) return 1;
    const src = nw / nh;
    return r.w / (want < src ? want / src : 1);
  };

  const drag = (e: React.PointerEvent, edge: string | null) => {
    e.stopPropagation();
    e.preventDefault();
    const x0 = e.clientX;
    const y0 = e.clientY;
    const r0 = r;
    const fixed = ratio(aspect);
    onCrop(r0, "start");
    const mv = (ev: PointerEvent) => {
      const dx = (ev.clientX - x0) / dw;
      const dy = (ev.clientY - y0) / dh;
      let next: CropRect;
      if (!edge) {
        next = { ...r0, x: clamp(r0.x + dx, 0, 1 - r0.w), y: clamp(r0.y + dy, 0, 1 - r0.h) };
      } else if (fixed) {
        // Fixed shape: corners size the box around its centre.
        const sx = edge.includes("e") ? dx : edge.includes("w") ? -dx : 0;
        const sy = edge.includes("s") ? dy : edge.includes("n") ? -dy : 0;
        const grow = Math.max(sx * nw, sy * nh) * 2;
        const k = clamp((r0.w * nw + grow) / (r0.w * nw), 0.05, 10);
        let w = r0.w * k;
        let h = r0.h * k;
        const lim = Math.min(1 / w, 1 / h, 1);
        if (lim < 1) ((w *= lim), (h *= lim));
        const cx = r0.x + r0.w / 2;
        const cy = r0.y + r0.h / 2;
        next = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
      } else {
        next = resizeCrop(r0, edge, dx, dy);
      }
      onCrop(next, "live");
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      onCrop(latestR.current, "end");
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };
  const latestR = useRef<CropRect | null>(r);
  latestR.current = it.pic?.crop ?? null;

  const bx = ox + r.x * dw;
  const by = oy + r.y * dh;
  const bw = r.w * dw;
  const bh = r.h * dh;
  const handles = ["nw", "n", "ne", "e", "se", "s", "sw", "w"].filter((h) => !ratio(aspect) || h.length === 2);
  const hp = (h: string): [number, number] => [bx + (h.includes("w") ? 0 : h.includes("e") ? bw : bw / 2), by + (h.includes("n") ? 0 : h.includes("s") ? bh : bh / 2)];
  const pxW = Math.round(r.w * nw);
  const pxH = Math.round(r.h * nh);

  return (
    <div
      className="absolute inset-0 z-[5] bg-[#0b0c10]"
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === "Escape") onDone();
      }}
    >
      <div className="absolute inset-x-0 top-0 flex h-10 flex-wrap items-center justify-center gap-1.5 border-b border-line bg-surface/90 px-2 text-[11.5px]">
        <span className="mr-1 font-semibold text-ink-2">Crop</span>
        {CROP_ASPECTS.map((a) => (
          <button
            key={a.id}
            type="button"
            title={a.hint}
            onClick={() => {
              setAspect(a.id);
              if (a.w) onCrop(fitAspect(a.id), "once");
            }}
            className={cn("rounded-md border px-2 py-0.5", aspect === a.id ? "border-accent bg-accent/15 text-accent-fg" : "border-line text-ink-2 hover:text-ink")}
          >
            {a.id === "free" ? "Free" : a.id}
          </button>
        ))}
        {ratio(aspect) && (
          <input
            type="range"
            min={20}
            max={100}
            value={Math.round(sizeOf() * 100)}
            title="Size of the box"
            onChange={(e) => onCrop(fitAspect(aspect, Number(e.target.value) / 100), "once")}
            className="w-24 accent-[var(--color-accent)]"
          />
        )}
        <span className="font-mono text-[10.5px] text-ink-4">
          {pxW}×{pxH}
        </span>
        <button type="button" onClick={() => onCrop(null, "once")} className="rounded-md px-2 py-0.5 text-ink-3 hover:text-ink">
          Reset
        </button>
        <button type="button" onClick={onDone} className="rounded-md bg-accent px-2.5 py-0.5 font-semibold text-white hover:bg-accent-hover" title="Done (Enter)">
          Done
        </button>
      </div>
      <canvas ref={c} className="absolute" style={{ left: ox, top: oy, width: dw, height: dh }} />
      <svg className="pointer-events-none absolute inset-0" width={area.w} height={area.h}>
        <path d={`M${ox},${oy}h${dw}v${dh}h${-dw}z M${bx},${by}v${bh}h${bw}v${-bh}z`} fill="rgba(0,0,0,0.6)" fillRule="evenodd" />
        <rect x={bx} y={by} width={bw} height={bh} fill="none" stroke="#fff" strokeWidth={1.5} />
        {[1, 2].map((k) => (
          <g key={k} stroke="rgba(255,255,255,0.35)">
            <line x1={bx + (bw * k) / 3} x2={bx + (bw * k) / 3} y1={by} y2={by + bh} />
            <line y1={by + (bh * k) / 3} y2={by + (bh * k) / 3} x1={bx} x2={bx + bw} />
          </g>
        ))}
      </svg>
      <div className="absolute cursor-move" style={{ left: bx, top: by, width: bw, height: bh }} onPointerDown={(e) => drag(e, null)} onDoubleClick={onDone} />
      {handles.map((h) => {
        const [x, y] = hp(h);
        return (
          <span
            key={h}
            className="absolute z-[2] h-3 w-3 rounded-sm border border-black/40 bg-white"
            style={{ left: x - 6, top: y - 6, cursor: h === "n" || h === "s" ? "ns-resize" : h === "e" || h === "w" ? "ew-resize" : h === "nw" || h === "se" ? "nwse-resize" : "nesw-resize" }}
            onPointerDown={(e) => drag(e, h)}
          />
        );
      })}
    </div>
  );
}
