import { isTextField } from "../lib/keyFocus";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../utils/cn";
import { CROP_ASPECTS } from "../lib/edit";
import { Slider } from "../components/ValueControl";
import NumberField from "../components/NumberField";
import type { Rect } from "./scene";

/**
 * The one crop tool (the picture editor, the viewer, the video editor's look):
 * the whole picture with the box over it, the outside dimmed. The box's edge is
 * two-toned (a white line on a dark one), so it shows on a white, a black or a
 * busy picture alike; the corners and sides carry handles you can grab, and
 * while you drag it shows its size and place and a thirds grid.
 * - Drag inside the box: move it (Shift: along one line). Drag a handle or an
 *   edge: size it (Shift keeps its shape, Alt sizes it about the middle). Drag
 *   outside it: a new box (Shift: a square).
 * - Shapes: Free, Original, 16:9, 9:16, 1:1, 4:3 (a fixed shape keeps the box
 *   that shape, with a size slider); typed width and height.
 * - Arrows move it 1 px (Shift 10), Ctrl+arrows size it. Enter or a
 *   double-click applies, Esc puts the crop back as it was.
 * Values are in the source's pixels; null = the whole picture.
 */
export type CropPhase = "start" | "live" | "end" | "once";

const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
type H = (typeof HANDLES)[number];
const MIN = 4;
/** The grab area of a handle, in screen px (the drawn bracket is smaller than what you can hit). */
const HIT = 32;
const SHAPES: { id: string; w: number; h: number; hint: string }[] = [
  { id: "free", w: 0, h: 0, hint: "Any shape: drag the corners and sides" },
  { id: "original", w: -1, h: -1, hint: "The picture's own shape" },
  ...CROP_ASPECTS.filter((a) => a.w).map((a) => ({ id: a.id as string, w: a.w as number, h: a.h as number, hint: a.hint as string })),
];

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** A box kept inside W×H, at least MIN px. */
export function fitInside(r: Rect, W: number, H: number): Rect {
  const w = clamp(Math.round(r.w), MIN, W);
  const h = clamp(Math.round(r.h), MIN, H);
  return { x: clamp(Math.round(r.x), 0, W - w), y: clamp(Math.round(r.y), 0, H - h), w, h };
}

/** Sizes a box by one handle; `ratio` (w/h) keeps its shape; `centre` sizes about the middle. */
export function dragHandle(r0: Rect, h: string, dx: number, dy: number, W: number, H: number, ratio: number | null, centre = false): Rect {
  let x0 = r0.x;
  let y0 = r0.y;
  let x1 = r0.x + r0.w;
  let y1 = r0.y + r0.h;
  if (h.includes("w")) x0 += dx;
  if (h.includes("e")) x1 += dx;
  if (h.includes("n")) y0 += dy;
  if (h.includes("s")) y1 += dy;
  if (centre) {
    if (h.includes("w")) x1 -= dx;
    if (h.includes("e")) x0 -= dx;
    if (h.includes("n")) y1 -= dy;
    if (h.includes("s")) y0 -= dy;
  }
  let w = Math.max(MIN, x1 - x0);
  let hh = Math.max(MIN, y1 - y0);
  if (ratio && ratio > 0) {
    const sides = h.length === 1;
    if (sides && (h === "e" || h === "w")) hh = w / ratio;
    else if (sides) w = hh * ratio;
    else if (w / hh > ratio) hh = w / ratio;
    else w = hh * ratio;
    // Keep inside: shrink both.
    const lim = Math.min(W / w, H / hh, 1);
    w *= lim;
    hh *= lim;
    const cx = (r0.x * 2 + r0.w) / 2;
    const cy = (r0.y * 2 + r0.h) / 2;
    if (centre || h === "n" || h === "s") x0 = cx - w / 2;
    else if (h.includes("w")) x0 = r0.x + r0.w - w;
    else x0 = r0.x;
    if (centre || h === "e" || h === "w") y0 = cy - hh / 2;
    else if (h.includes("n")) y0 = r0.y + r0.h - hh;
    else y0 = r0.y;
    return { x: clamp(x0, 0, W - w), y: clamp(y0, 0, H - hh), w, h: hh };
  }
  // Free: clamp each side to the picture.
  x0 = clamp(Math.min(x0, x0 + w), 0, W);
  y0 = clamp(Math.min(y0, y0 + hh), 0, H);
  w = Math.min(w, W - x0);
  hh = Math.min(hh, H - y0);
  return { x: x0, y: y0, w, h: hh };
}

/** The biggest box of a shape, `size` (0.2-1) of it, centred on `at`. */
export function shapeBox(W: number, H: number, ratio: number, size: number, at: [number, number]): Rect {
  const w0 = W / H > ratio ? H * ratio : W;
  const w = w0 * size;
  const h = w / ratio;
  return { x: clamp(at[0] - w / 2, 0, W - w), y: clamp(at[1] - h / 2, 0, H - h), w, h };
}

export default function CropBox(p: {
  size: { w: number; h: number };
  value: Rect | null;
  /** Draws the whole source into the canvas (its size is set). */
  paint: (c: HTMLCanvasElement) => void;
  /** Repaint when the source changes (a playing video). */
  subscribe?: (f: () => void) => () => void;
  onChange: (r: Rect | null, phase: CropPhase) => void;
  onDone: () => void;
  onCancel: () => void;
  title?: string;
  /** More controls on the bar (an "Export short" button…). */
  extra?: React.ReactNode;
  /** The shape to start with ("free", "original", "16:9"…). */
  shape?: string;
  onShape?: (id: string) => void;
  /** The arrow keys belong to the host (the editor steps frames with them) unless a box handle was clicked last. */
  arrowsWhenFocused?: boolean;
}) {
  const W = Math.max(1, p.size.w);
  const H = Math.max(1, p.size.h);
  const host = useRef<HTMLDivElement | null>(null);
  const cv = useRef<HTMLCanvasElement | null>(null);
  const [area, setArea] = useState({ w: 0, h: 0, bar: 44 });
  const barRef = useRef<HTMLDivElement | null>(null);
  const [shape, setShapeRaw] = useState(p.shape ?? "free");
  const setShape = (id: string) => {
    setShapeRaw(id);
    p.onShape?.(id);
  };
  /** While a drag is on: what is dragged and whether Shift holds the shape (for the readout and the thirds). */
  const [live, setLive] = useState<{ what: string; lock: boolean } | null>(null);
  const [hotH, setHotH] = useState<string | null>(null);
  // The open crop is a draft (card T25): the host sees one change, on apply, and only when the box moved.
  // Esc leaves the host as it was; Ctrl+Z / Ctrl+Y step the box while it is open.
  const start = useRef(p.value);
  const [draft, setDraftS] = useState<Rect | null>(p.value);
  const draftRef = useRef(draft);
  const back = useRef<(Rect | null)[]>([]);
  const fwd = useRef<(Rect | null)[]>([]);
  const setDraft = (d: Rect | null, step: boolean) => {
    if (step && JSON.stringify(d) !== JSON.stringify(draftRef.current)) {
      back.current.push(draftRef.current);
      fwd.current = [];
    }
    draftRef.current = d;
    setDraftS(d);
  };
  // The host's value changed while open (its own Undo button): the box follows and starts again from there.
  const seen = useRef(JSON.stringify(p.value));
  useEffect(() => {
    const now = JSON.stringify(p.value);
    if (now === seen.current) return;
    seen.current = now;
    start.current = p.value;
    back.current = [];
    fwd.current = [];
    draftRef.current = p.value;
    setDraftS(p.value);
  }, [p.value]);
  const r = draft ?? { x: 0, y: 0, w: W, h: H };
  const rRef = useRef(r);
  rRef.current = r;
  const pRef = useRef(p);
  pRef.current = p;

  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    // The bar wraps onto a second row when narrow (a host with its own tools open): the picture starts below it.
    const read = () => setArea({ w: el.clientWidth, h: el.clientHeight, bar: barRef.current?.offsetHeight ?? 44 });
    const ro = new ResizeObserver(read);
    ro.observe(el);
    if (barRef.current) ro.observe(barRef.current);
    read();
    return () => ro.disconnect();
  }, []);

  const top = Math.max(44, area.bar);
  const s = area.w > 0 ? Math.min((area.w - 32) / W, (area.h - top - 16) / H) : 0;
  const dw = W * s;
  const dh = H * s;
  const ox = (area.w - dw) / 2;
  const oy = top + (area.h - top - dh) / 2;

  useEffect(() => {
    const paint = () => {
      const c = cv.current;
      if (!c || dw < 1) return;
      c.width = Math.max(1, Math.round(dw * (window.devicePixelRatio || 1)));
      c.height = Math.max(1, Math.round(dh * (window.devicePixelRatio || 1)));
      pRef.current.paint(c);
    };
    paint();
    return p.subscribe?.(paint);
  }, [dw, dh, p.subscribe]);

  const ratioOf = (id: string): number | null => {
    const x = SHAPES.find((q) => q.id === id);
    if (!x || !x.w) return null;
    return x.w < 0 ? W / H : x.w / x.h;
  };
  const fixed = ratioOf(shape);
  const sizeNow = fixed ? r.w / (W / H > fixed ? H * fixed : W) : 1;

  /** A change of the box: "live" moves it during a drag (the drag's start made the step), the rest are one step each. */
  const emit = (next: Rect | null, phase: CropPhase) => {
    const full = !next || (next.x <= 0 && next.y <= 0 && next.w >= W && next.h >= H);
    setDraft(full ? null : fitInside(next, W, H), phase !== "live" && phase !== "end");
  };

  /** Esc or Cancel: the host never changed, so nothing goes back and no step is made; a drag in progress ends. */
  const dragOff = useRef<(() => void) | null>(null);
  const cancel = () => {
    dragOff.current?.();
    pRef.current.onCancel();
  };
  /** Enter, Apply or a double-click: one step on the host, only when the box differs from where it started. */
  const done = () => {
    dragOff.current?.();
    const d = draftRef.current;
    if (JSON.stringify(d) !== JSON.stringify(start.current)) {
      start.current = d;
      seen.current = JSON.stringify(d);
      pRef.current.onChange(d, "once");
    }
    pRef.current.onDone();
  };
  const doneRef = useRef(done);
  doneRef.current = done;
  /** Esc during a drag: only that drag goes back (one layer per Esc). */
  const dragUndo = useRef<(() => void) | null>(null);
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  useEffect(() => () => dragOff.current?.(), []);

  // Keys: Enter applies, Esc puts it back, arrows move or size.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (host.current && host.current.getClientRects().length === 0) return; // a crop in a tab that is not showing never takes a key from the tab that is
      if (isTextField(t)) return;
      const low = e.key.toLowerCase();
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopImmediatePropagation();
        doneRef.current();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (dragUndo.current) dragUndo.current();
        else cancelRef.current();
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (low === "z" || low === "y")) {
        // Inside the open crop Ctrl+Z steps the box (the tab's history waits until it is applied or cancelled).
        e.preventDefault();
        e.stopImmediatePropagation();
        const redo = low === "y" || e.shiftKey;
        const from = redo ? fwd.current : back.current;
        const to = redo ? back.current : fwd.current;
        if (!from.length || dragUndo.current) return;
        to.push(draftRef.current);
        const d = from.pop()!;
        draftRef.current = d;
        setDraftS(d);
      } else if (e.key.startsWith("Arrow")) {
        if (pRef.current.arrowsWhenFocused && !(document.activeElement as HTMLElement | null)?.dataset?.cropHot) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const st = e.shiftKey ? 10 : 1;
        const dx = e.key === "ArrowLeft" ? -st : e.key === "ArrowRight" ? st : 0;
        const dy = e.key === "ArrowUp" ? -st : e.key === "ArrowDown" ? st : 0;
        const c = rRef.current;
        emit(e.ctrlKey ? { ...c, w: c.w + dx, h: c.h + dy } : { ...c, x: c.x + dx, y: c.y + dy }, "once");
      }
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [W, H]);

  const toPx = (e: { clientX: number; clientY: number }): [number, number] => {
    const b = host.current!.getBoundingClientRect();
    return [clamp((e.clientX - b.left - ox) / s, 0, W), clamp((e.clientY - b.top - oy) / s, 0, H)];
  };

  const drag = (e: React.PointerEvent, what: H | "move" | "new") => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).focus?.();
    const a = toPx(e);
    const r0 = rRef.current;
    // The whole picture is the box: there is nothing to move, so a drag inside draws a new box (as in every other cropper).
    if (what === "move" && r0.w >= W && r0.h >= H) what = "new";
    let last: Rect = r0;
    const before = draftRef.current;
    let moved = false;
    setLive({ what, lock: e.shiftKey });
    const mv = (ev: PointerEvent) => {
      const b = toPx(ev);
      setLive((l) => (l && l.lock === ev.shiftKey ? l : { what, lock: ev.shiftKey }));
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const keep = fixed ?? (ev.shiftKey ? r0.w / r0.h : null);
      if (what === "move") {
        // Shift: only along the way you started dragging.
        const ax = ev.shiftKey && Math.abs(dy) > Math.abs(dx) ? 0 : dx;
        const ay = ev.shiftKey && Math.abs(dx) >= Math.abs(dy) ? 0 : dy;
        last = { ...r0, x: clamp(r0.x + ax, 0, W - r0.w), y: clamp(r0.y + ay, 0, H - r0.h) };
      }
      else if (what === "new") {
        let w = Math.abs(dx);
        let h = Math.abs(dy);
        const want = fixed ?? (ev.shiftKey ? 1 : null);
        if (want) {
          if (w / Math.max(h, 1e-6) > want) h = w / want;
          else w = h * want;
        }
        const x = dx < 0 ? a[0] - w : a[0];
        const y = dy < 0 ? a[1] - h : a[1];
        last = { x: clamp(x, 0, W), y: clamp(y, 0, H), w: Math.min(w, W - clamp(x, 0, W)), h: Math.min(h, H - clamp(y, 0, H)) };
      } else last = dragHandle(r0, what, dx, dy, W, H, keep, ev.altKey);
      if (last.w >= MIN && last.h >= MIN) {
        // The drag's first move is its one step; the rest move the box.
        emit(last, moved ? "live" : "once");
        moved = true;
      }
    };
    const off = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      dragOff.current = null;
      dragUndo.current = null;
      setLive(null);
    };
    const up = () => {
      off();
      // A click outside the box without a drag (too small a box) leaves it as it was.
      if (what === "new" && (last.w < MIN || last.h < MIN) && moved) {
        if (back.current[back.current.length - 1] === before) back.current.pop();
        draftRef.current = before;
        setDraftS(before);
      }
    };
    dragOff.current = off;
    dragUndo.current = () => {
      off();
      if (!moved) return;
      if (back.current[back.current.length - 1] === before) back.current.pop();
      draftRef.current = before;
      setDraftS(before);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const bx = ox + r.x * s;
  const by = oy + r.y * s;
  const bw = r.w * s;
  const bh = r.h * s;
  const handles = HANDLES.filter((h) => !fixed || h.length === 2);
  const hp = (h: string): [number, number] => [bx + (h.includes("w") ? 0 : h.includes("e") ? bw : bw / 2), by + (h.includes("n") ? 0 : h.includes("s") ? bh : bh / 2)];
  const cursorOf = (h: string) => (h === "n" || h === "s" ? "ns-resize" : h === "e" || h === "w" ? "ew-resize" : h === "nw" || h === "se" ? "nwse-resize" : "nesw-resize");

  // An open tool layer declares its end keys (card T25): G-keys then accepts a toggle change only from these keys while it shows.
  return (
    <div ref={host} className="absolute inset-0 z-[30] select-none bg-[#0b0c10]" data-testid="crop-box" data-layer-keys="Enter Escape">
      <div ref={barRef} className="absolute inset-x-0 top-0 z-[3] flex min-h-11 flex-wrap items-center justify-center gap-1.5 border-b border-white/10 bg-[#16181f]/95 px-2 py-1 text-[11.5px] text-white/80">
        <span className="mr-1 font-semibold">{p.title ?? "Crop"}</span>
        {SHAPES.map((a) => (
          <button
            key={a.id}
            type="button"
            title={a.hint}
            onClick={() => {
              setShape(a.id);
              const want = ratioOf(a.id);
              if (want) emit(shapeBox(W, H, want, 1, [r.x + r.w / 2, r.y + r.h / 2]), "once");
            }}
            className={cn("rounded-md border px-2 py-0.5", shape === a.id ? "border-[#5d72db] bg-[#5d72db]/25 text-white" : "border-white/15 text-white/70 hover:text-white")}
          >
            {a.id === "free" ? "Free" : a.id === "original" ? "Original" : a.id}
          </button>
        ))}
        {fixed && (
          <Slider
            min={20}
            max={100}
            unit=" %"
            readout="none"
            onDark
            value={Math.round(clamp(sizeNow, 0.2, 1) * 100)}
            defaultValue={100}
            aria-label="Size of the box"
            hostUndo
            title="Size of the box"
            onChange={(v) => emit(shapeBox(W, H, fixed, v / 100, [r.x + r.w / 2, r.y + r.h / 2]), "once")}
            className="w-24"
          />
        )}
        <PxField label="Width" value={Math.round(r.w)} max={W} onCommit={(v) => emit({ ...r, w: v, h: fixed ? v / fixed : r.h }, "once")} />
        <span className="text-white/40">×</span>
        <PxField label="Height" value={Math.round(r.h)} max={H} onCommit={(v) => emit({ ...r, h: v, w: fixed ? v * fixed : r.w }, "once")} />
        <button type="button" onClick={() => emit(null, "once")} className="rounded-md px-2 py-0.5 text-white/60 hover:text-white" title="The whole picture again">
          Reset
        </button>
        {/* A host button on the bar (Export short) acts on the box as it shows: the draft is applied first. */}
        {p.extra && (
          <span
            className="contents"
            onClickCapture={() => {
              const d = draftRef.current;
              if (JSON.stringify(d) === JSON.stringify(start.current)) return;
              start.current = d;
              seen.current = JSON.stringify(d);
              pRef.current.onChange(d, "once");
            }}
          >
            {p.extra}
          </span>
        )}
        <button
          type="button"
          onClick={cancel}
          className="rounded-md border border-white/15 px-2.5 py-0.5 text-white/75 hover:text-white"
          title="Cancel (Esc)"
        >
          Cancel
        </button>
        <button type="button" onClick={done} className="rounded-md bg-[#5d72db] px-2.5 py-0.5 font-semibold text-white hover:bg-[#6c80e6]" title="Apply (Enter)" data-testid="crop-done">
          Apply
        </button>
      </div>
      <canvas ref={cv} className="absolute" style={{ left: ox, top: oy, width: dw, height: dh }} />
      {/* Outside the box: a drag draws a new one. */}
      <div className="absolute cursor-crosshair" style={{ left: ox, top: oy, width: dw, height: dh }} onPointerDown={(e) => drag(e, "new")} />
      <svg className="pointer-events-none absolute inset-0" width={Math.max(0, area.w)} height={Math.max(0, area.h)}>
        {/* The picture's own edge, so a dark picture on the dark background still shows where it ends. */}
        <rect x={ox - 0.5} y={oy - 0.5} width={dw + 1} height={dh + 1} fill="none" stroke="rgba(255,255,255,0.22)" strokeWidth={1} />
        <path d={`M${ox},${oy}h${dw}v${dh}h${-dw}z M${bx},${by}v${bh}h${bw}v${-bh}z`} fill="rgba(0,0,0,0.58)" fillRule="evenodd" />
        {/* The edge in two tones: dark under, white over, so it is seen on anything. */}
        <rect x={bx} y={by} width={bw} height={bh} fill="none" stroke="rgba(0,0,0,0.85)" strokeWidth={4} data-testid="crop-edge-dark" />
        <rect x={bx} y={by} width={bw} height={bh} fill="none" stroke="#fff" strokeWidth={1.5} data-testid="crop-edge-light" />
        {live &&
          [1, 2].map((k) => (
            <g key={k} data-testid="crop-thirds">
              <line stroke="rgba(0,0,0,0.5)" strokeWidth={3} x1={bx + (bw * k) / 3} x2={bx + (bw * k) / 3} y1={by} y2={by + bh} />
              <line stroke="rgba(0,0,0,0.5)" strokeWidth={3} y1={by + (bh * k) / 3} y2={by + (bh * k) / 3} x1={bx} x2={bx + bw} />
              <line stroke="rgba(255,255,255,0.75)" strokeWidth={1} x1={bx + (bw * k) / 3} x2={bx + (bw * k) / 3} y1={by} y2={by + bh} />
              <line stroke="rgba(255,255,255,0.75)" strokeWidth={1} y1={by + (bh * k) / 3} y2={by + (bh * k) / 3} x1={bx} x2={bx + bw} />
            </g>
          ))}
      </svg>
      <div className="absolute cursor-move outline-none" tabIndex={-1} data-crop-hot="1" style={{ left: bx, top: by, width: bw, height: bh }} onPointerDown={(e) => drag(e, "move")} onDoubleClick={done} title="Drag to move; double-click to apply" />
      {/* Whole edges size it too (not only the handles). */}
      {(["n", "s", "e", "w"] as const)
        .filter(() => !fixed)
        .map((h) => {
          const horiz = h === "n" || h === "s";
          return (
            <div
              key={`edge-${h}`}
              className="absolute z-[1]"
              style={{
                left: horiz ? bx + HIT / 2 : (h === "w" ? bx : bx + bw) - 7,
                top: horiz ? (h === "n" ? by : by + bh) - 7 : by + HIT / 2,
                width: horiz ? Math.max(0, bw - HIT) : 14,
                height: horiz ? 14 : Math.max(0, bh - HIT),
                cursor: cursorOf(h),
              }}
              onPointerEnter={() => setHotH(h)}
              onPointerLeave={() => setHotH((x) => (x === h ? null : x))}
              onPointerDown={(e) => drag(e, h)}
            />
          );
        })}
      {handles.map((h) => {
        const [x, y] = hp(h);
        const corner = h.length === 2;
        // Sides: a bar, only when the side is long enough to hold it beside the corners.
        if (!corner && ((h === "n" || h === "s") && bw < 70 || (h === "e" || h === "w") && bh < 70)) return null;
        const on = hotH === h || live?.what === h;
        const dx = h.includes("w") ? 1 : h.includes("e") ? -1 : 0;
        const dy = h.includes("n") ? 1 : h.includes("s") ? -1 : 0;
        const L = Math.min(20, Math.max(7, Math.min(bw, bh) / 3));
        const d = corner
          ? `M${HIT / 2},${HIT / 2 + dy * L}V${HIT / 2}H${HIT / 2 + dx * L}`
          : h === "n" || h === "s"
            ? `M${HIT / 2 - 13},${HIT / 2}H${HIT / 2 + 13}`
            : `M${HIT / 2},${HIT / 2 - 13}V${HIT / 2 + 13}`;
        return (
          <span
            key={h}
            tabIndex={-1}
            data-crop-hot="1"
            data-handle={h}
            className="absolute z-[2] outline-none"
            style={{ left: x - HIT / 2, top: y - HIT / 2, width: HIT, height: HIT, cursor: cursorOf(h) }}
            onPointerEnter={() => setHotH(h)}
            onPointerLeave={() => setHotH((q) => (q === h ? null : q))}
            onPointerDown={(e) => drag(e, h)}
          >
            <svg width={HIT} height={HIT} viewBox={`0 0 ${HIT} ${HIT}`} className="pointer-events-none block overflow-visible">
              <path d={d} fill="none" stroke="rgba(0,0,0,0.85)" strokeWidth={on ? 9 : 8} strokeLinecap="square" />
              <path d={d} fill="none" stroke={on ? "#9fb0ff" : "#fff"} strokeWidth={on ? 5 : 4} strokeLinecap="square" />
            </svg>
          </span>
        );
      })}
      {live && <Readout box={r} at={{ x: bx, y: by, w: bw, h: bh }} area={area} top={top} lock={live.lock} fixed={!!fixed} />}
      <div className="pointer-events-none absolute bottom-2 left-1/2 max-w-[96%] -translate-x-1/2 truncate rounded bg-black/65 px-2 py-0.5 font-mono text-[10.5px] text-white/75">
        {Math.round(r.w)} × {Math.round(r.h)} · at {Math.round(r.x)}, {Math.round(r.y)} · Shift keeps the shape · Alt from the middle · Enter applies · Esc cancels
      </div>
    </div>
  );
}

/** Size and place beside the box while it is dragged, kept inside the window (above the box, or below it near the top). */
function Readout({ box, at, area, top, lock, fixed }: { box: Rect; at: { x: number; y: number; w: number; h: number }; area: { w: number; h: number }; top: number; lock: boolean; fixed: boolean }) {
  const W = 128;
  const H = 38;
  const x = Math.max(6, Math.min(area.w - W - 6, at.x + at.w / 2 - W / 2));
  const above = at.y - H - 10 >= top + 4;
  const y = above ? at.y - H - 10 : Math.min(area.h - H - 30, at.y + 10);
  return (
    <div className="pointer-events-none absolute z-[4] rounded-md border border-white/25 bg-black/85 px-2 py-1 text-center font-mono text-white shadow-lg" style={{ left: x, top: y, width: W }} data-testid="crop-readout">
      <div className="text-[12px] font-semibold leading-tight">
        {Math.round(box.w)} × {Math.round(box.h)}
      </div>
      <div className="text-[10px] leading-tight text-white/65">
        {Math.round(box.x)}, {Math.round(box.y)}
        {lock || fixed ? " · shape kept" : ""}
      </div>
    </div>
  );
}

function PxField({ label, value, max, onCommit }: { label: string; value: number; max: number; onCommit: (v: number) => void }) {
  return (
    <span onKeyDown={(e) => e.stopPropagation()}>
      <NumberField aria-label={`${label} in px`} value={value} min={MIN} max={max} step={1} digits={0} unit="px" defaultValue={max} onChange={(v) => onCommit(Math.round(v))} className="h-6 w-14 rounded border border-white/15 bg-black/30 px-1 text-center font-mono text-[11px] text-white focus:border-[#5d72db] focus:outline-none" />
    </span>
  );
}
