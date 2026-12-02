import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  calloutInk,
  type Handle,
  IS_LINE,
  NO_ROTATE,
  type Pt,
  type Shape,
  type Style,
  type Tool,
  addStroke,
  corners,
  fitText,
  fromPts,
  handlePoints,
  hit,
  measureText,
  moveBy,
  penShape,
  resize,
  rotateTo,
  shapeId,
  thin,
  TEXT_PAD,
  fontOf,
  bounds,
  DEFAULT_TAIL,
  bindEnds,
  cloneShapes,
  followBinds,
  linePath,
  untieMoved,
  withGroups,
} from "./shapes";

/**
 * The interactive layer over a picture: draws selection boxes and handles,
 * and turns pointer input into object edits. The host draws the objects
 * themselves (so the preview and the export match) and keeps the list.
 *
 * - Select tool: click to select (Shift/Ctrl adds), drag to move (snaps to
 *   the frame's centre and edges and to other objects; Ctrl stops snapping),
 *   handles resize (Shift keeps the shape, Alt from the centre), the round
 *   handle rotates (Shift snaps to 15°), drag on empty space selects a box.
 *   Double-click a text to edit it.
 * - Other tools: drag to draw; the text tool places a text and starts typing.
 * - Lines and arrows tie to the object an end is dropped on, and follow it
 *   when it moves or changes size (Excalidraw's bound arrows). The middle
 *   handle bends them.
 * - Eraser: drag over objects to remove them (one undo step). Colour picker:
 *   click the picture, the host takes the colour.
 * - Grouped objects select together; Alt+drag (when the host allows it)
 *   drags a copy.
 */

export interface LayerView {
  /** Layer CSS pixels per content pixel. */
  scale: number;
  /** Where content (0, 0) is, in layer CSS pixels. */
  ox: number;
  oy: number;
}

interface Props {
  shapes: Shape[];
  content: { w: number; h: number };
  view: LayerView;
  tool: Tool;
  style: Style;
  selected: string[];
  onSelect: (ids: string[]) => void;
  /** `commit`: false while dragging (preview), true once at the end (one undo step). */
  onChange: (changed: Shape[], commit: boolean, label: string) => void;
  onCreate: (s: Shape) => void;
  onDelete: (ids: string[]) => void;
  editing: string | null;
  setEditing: (id: string | null) => void;
  /** Number for the next step badge. */
  nextStep?: number;
  /** A pen shape new strokes join (so one drawing is one object). */
  penTarget?: string | null;
  /** Lets the host take a pointer-down first (return true to take it). */
  onEmptyPointer?: (e: React.PointerEvent) => boolean;
  /** Called after a shape is made with a one-shot tool (text). */
  onToolDone?: () => void;
  className?: string;
  /** Right-click on an object: the host shows its menu (nothing is done for empty space; the event bubbles on). */
  onContext?: (e: React.MouseEvent, id: string) => void;
  /** Filled with a test "is a handle of the selected object under this pointer?" (so Alt+press on a handle can resize from the centre instead of panning). */
  handleProbe?: React.MutableRefObject<((e: { clientX: number; clientY: number }) => boolean) | null>;
  /** A double-click on no object (the editor's picture: fit ↔ 100 %). */
  onEmptyDoubleClick?: (e: React.MouseEvent) => void;
  /** The pointer over empty space with the select tool (the snip makes it "move": a drag there moves the area). */
  emptyCursor?: string;
  /** Esc during a move / resize / turn / box-select put the objects back: the host drops the half-made undo step. */
  onRevert?: () => void;
  /** The key in effect for an action label ("Lock / unlock"), from the host's shortcut registry. */
  keyFor?: (label: string) => string;
  /** Alt+drag on an object drags a copy (hosts where Alt does not pan). */
  altDuplicates?: boolean;
  /** Several new objects at once (an Alt+drag copy): one undo step; without it each goes through onCreate. */
  onAdd?: (shapes: Shape[]) => void;
  /** The colour of the picture at a content point (the colour picker tool). */
  pickColour?: (pt: Pt) => string | null;
  /** The colour picker took a colour. */
  onPickColour?: (hex: string) => void;
}

type Drag =
  | { kind: "create"; start: Pt; shape: Shape }
  | { kind: "pen"; points: Pt[]; base: Shape | null }
  | { kind: "move"; start: Pt; orig: Shape[]; moved: boolean }
  | { kind: "resize"; h: Handle; s0: Shape }
  | { kind: "rotate"; start: Pt; s0: Shape }
  | { kind: "marquee"; start: Pt; cur: Pt; add: boolean; before: string[] }
  | { kind: "erase"; ids: Set<string> };

const ERASER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20'><circle cx='10' cy='10' r='7' fill='white' fill-opacity='0.35' stroke='black' stroke-width='1.5'/></svg>")}") 10 10, crosshair`;
const DROPPER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='20' height='20' viewBox='0 0 16 16'><path d='M10 2.5l3.5 3.5M11.5 4.5L5 11l-2.5.5.5-2.5L9.5 2.5' fill='white' stroke='black' stroke-width='1.2'/></svg>")}") 2 18, crosshair`;

const HANDLE_CURSOR: Record<string, string> = {
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  p0: "move",
  p1: "move",
  tail: "crosshair",
  mid: "pointer",
  rot: "grab",
};

export default function AnnotationLayer(p: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const drag = useRef<Drag | null>(null);
  const [draft, setDraft] = useState<Shape | null>(null);
  const [marquee, setMarquee] = useState<{ a: Pt; b: Pt } | null>(null);
  const [guides, setGuides] = useState<{ x: number[]; y: number[] }>({ x: [], y: [] });
  const [cursor, setCursor] = useState<string>("default");
  const [erasing, setErasing] = useState<string[]>([]);
  /** The object a dragged line end would tie to (outlined while dragging). */
  const [tieTo, setTieTo] = useState<string | null>(null);
  const { scale, ox, oy } = p.view;
  // Esc while a button is held cancels that drag (Photoshop, Figma, Explorer): what it changed goes back, nothing is added to Undo.
  const pRef = useRef(p);
  pRef.current = p;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const d = drag.current;
      if (e.key !== "Escape" || !d) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      drag.current = null;
      setGuides({ x: [], y: [] });
      setMarquee(null);
      setDraft(null);
      setErasing([]);
      setTieTo(null);
      if (d.kind === "move" || d.kind === "resize" || d.kind === "rotate") pRef.current.onRevert?.();
      else if (d.kind === "marquee") pRef.current.onSelect(d.before);
    };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, []);
  const tol = 6 / Math.max(scale, 1e-3);

  const toContent = (e: { clientX: number; clientY: number }): Pt => {
    const r = ref.current!.getBoundingClientRect();
    return [(e.clientX - r.left - ox) / scale, (e.clientY - r.top - oy) / scale];
  };
  const sx = (x: number) => ox + x * scale;
  const sy = (y: number) => oy + y * scale;

  const byId = new Map(p.shapes.map((s) => [s.id, s]));
  const sel = p.selected.map((id) => byId.get(id)).filter((s): s is Shape => !!s);
  const single = sel.length === 1 && !sel[0].locked ? sel[0] : null;

  const topHit = (pt: Pt): Shape | null => {
    for (let k = p.shapes.length - 1; k >= 0; k--) if (hit(p.shapes[k], pt, tol)) return p.shapes[k];
    return null;
  };

  const handleAt = (pt: Pt): Handle | null => {
    if (!single) return null;
    for (const h of handlePoints(single, 26 / scale)) if (Math.hypot(h.p[0] - pt[0], h.p[1] - pt[1]) <= 8 / scale) return h.h;
    return null;
  };
  if (p.handleProbe) p.handleProbe.current = (e) => !!single && !!handleAt(toContent(e));

  /** Snaps a moving group's box to the frame and other objects. */
  const snapMove = (orig: Shape[], dx: number, dy: number, off: boolean): { dx: number; dy: number } => {
    if (off) {
      setGuides({ x: [], y: [] });
      return { dx, dy };
    }
    const b = bounds(orig.flatMap((s) => corners(s)));
    const xs = [b.x + dx, b.x + b.w / 2 + dx, b.x + b.w + dx];
    const ys = [b.y + dy, b.y + b.h / 2 + dy, b.y + b.h + dy];
    const ids = new Set(orig.map((s) => s.id));
    const tx = [0, p.content.w / 2, p.content.w];
    const ty = [0, p.content.h / 2, p.content.h];
    for (const s of p.shapes) {
      if (ids.has(s.id) || s.hidden) continue;
      const o = bounds(corners(s));
      tx.push(o.x, o.x + o.w / 2, o.x + o.w);
      ty.push(o.y, o.y + o.h / 2, o.y + o.h);
    }
    const lim = 6 / scale;
    let bx: number | null = null;
    let by: number | null = null;
    let ddx = 0;
    let ddy = 0;
    for (const x of xs) for (const t of tx) if (Math.abs(t - x) <= lim && (bx === null || Math.abs(t - x) < Math.abs(ddx))) ((bx = t), (ddx = t - x));
    for (const y of ys) for (const t of ty) if (Math.abs(t - y) <= lim && (by === null || Math.abs(t - y) < Math.abs(ddy))) ((by = t), (ddy = t - y));
    setGuides({ x: bx === null ? [] : [bx], y: by === null ? [] : [by] });
    return { dx: dx + ddx, dy: dy + ddy };
  };

  const down = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (p.editing) {
      // Clicking outside the text being edited finishes it.
      (document.activeElement as HTMLElement | null)?.blur?.();
      return;
    }
    const pt = toContent(e);
    const tool = p.tool;
    if (tool === "select") {
      const h = handleAt(pt);
      if (h && single) {
        drag.current = h === "rot" ? { kind: "rotate", start: pt, s0: single } : { kind: "resize", h, s0: single };
      } else {
        const s = topHit(pt);
        if (s) {
          let ids = p.selected;
          // A grouped object brings its whole group.
          const mine = withGroups(p.shapes, [s.id]);
          if (e.shiftKey || e.ctrlKey) {
            ids = ids.includes(s.id) ? ids.filter((x) => !mine.includes(x)) : [...ids, ...mine.filter((x) => !ids.includes(x))];
            p.onSelect(ids);
          } else if (!ids.includes(s.id)) {
            ids = mine;
            p.onSelect(ids);
          }
          let orig = ids.map((id) => byId.get(id)).filter((x): x is Shape => !!x && !x.locked);
          if (e.altKey && p.altDuplicates && orig.length) {
            // Alt+drag: the copies move, the originals stay (Figma, Excalidraw, PowerPoint).
            const copies = cloneShapes(orig);
            if (p.onAdd) p.onAdd(copies);
            else copies.forEach((c) => p.onCreate(c));
            p.onSelect(copies.map((c) => c.id));
            orig = copies;
          }
          drag.current = { kind: "move", start: pt, orig, moved: false };
        } else {
          if (p.onEmptyPointer?.(e)) return;
          drag.current = { kind: "marquee", start: pt, cur: pt, add: e.shiftKey || e.ctrlKey, before: p.selected };
          if (!e.shiftKey && !e.ctrlKey) p.onSelect([]);
        }
      }
    } else if (tool === "eraser") {
      const ids = new Set<string>();
      const s = topHit(pt);
      if (s && !s.locked) ids.add(s.id);
      drag.current = { kind: "erase", ids };
      setErasing([...ids]);
    } else if (tool === "eyedropper") {
      const c = p.pickColour?.(pt);
      if (c) p.onPickColour?.(c);
      e.preventDefault();
      return;
    } else if (tool === "emoji") {
      // A sticker: a text shape in the emoji font, placed by one click (the picker sets which).
      const size = Math.max(48, p.style.size);
      const s0: Shape = { id: shapeId(), kind: "text", x: pt[0], y: pt[1], w: 10, h: 10, rot: 0, color: "#ffffff", fill: null, width: 0, opacity: 1, text: firstGlyph(p.style.emoji), size, bold: false, italic: false, align: "center", outline: null, shadow: false, font: "emoji" };
      const m = measureText(s0);
      const s = { ...s0, x: pt[0] - m.w / 2, y: pt[1] - m.h / 2, w: m.w, h: m.h };
      p.onCreate(s);
      p.onSelect([s.id]);
      e.preventDefault();
      return;
    } else if (tool === "text" || tool === "callout") {
      const callout = tool === "callout";
      const s0: Shape = {
        id: shapeId(),
        kind: callout ? "callout" : "text",
        x: pt[0],
        y: pt[1],
        w: 10,
        h: 10,
        rot: 0,
        color: p.style.color,
        fill: callout ? (p.style.fill ?? "#ffffff") : p.style.fill,
        width: callout ? Math.min(p.style.width, 6) : 0,
        opacity: p.style.opacity,
        text: "",
        size: callout ? Math.min(p.style.size, 40) : p.style.size,
        bold: callout ? false : p.style.bold,
        italic: p.style.italic,
        font: p.style.font || undefined,
        align: callout ? "center" : p.style.align,
        outline: callout ? null : p.style.outline,
        shadow: callout ? false : p.style.shadow,
        ...(callout ? { tail: DEFAULT_TAIL } : {}),
      };
      const m = measureText({ ...s0, text: "M" });
      const s = { ...s0, y: pt[1] - m.h / 2, w: m.w, h: m.h };
      p.onCreate(s);
      p.onSelect([s.id]);
      p.setEditing(s.id);
      p.onToolDone?.();
      e.preventDefault();
      return;
    } else if (tool === "pen" || tool === "highlight") {
      const base = p.penTarget ? byId.get(p.penTarget) ?? null : null;
      drag.current = { kind: "pen", points: [pt], base: base && base.kind === tool && !base.rot && !base.flipX && !base.flipY ? base : null };
    } else {
      const s: Shape = {
        id: shapeId(),
        kind: tool as Shape["kind"],
        x: pt[0],
        y: pt[1],
        w: 0,
        h: 0,
        rot: 0,
        color: tool === "redact" ? "#000000" : p.style.color,
        fill: tool === "redact" ? "#000000" : p.style.fill,
        width: p.style.width,
        opacity: tool === "blur" || tool === "pixelate" ? 1 : p.style.opacity,
        dash: p.style.dash,
        ...(p.style.dot ? { dot: true } : {}),
        ...(p.style.sketch && ["rect", "ellipse", "diamond", "line", "arrow"].includes(tool) ? { sketch: true, hatch: p.style.hatch } : {}),
        ...((tool === "rect" || tool === "spotlight") && p.style.radius ? { radius: p.style.radius } : {}),
        ...(IS_LINE(tool) && p.style.line === "elbow" ? { elbow: true } : {}),
        ...(tool === "magnifier" ? { zoom: 2, fill: null, color: p.style.color === "#ff4d4f" ? "#ffffff" : p.style.color, width: Math.max(2, Math.min(p.style.width, 8)) } : {}),
        n: p.nextStep,
        ...(tool === "step" ? { fmt: p.style.stepFmt } : {}),
        ...(tool === "arrow" ? { head: p.style.head, double: p.style.double } : {}),
        pts: IS_LINE(tool) ? [pt, pt] : undefined,
        ...(tool === "spotlight" ? { opacity: 0.6, fill: null, width: 0 } : {}),
      };
      if (tool === "step") {
        const r = Math.max(18, p.style.size * 0.45);
        const st = { ...s, x: pt[0] - r, y: pt[1] - r, w: r * 2, h: r * 2 };
        p.onCreate(st);
        p.onSelect([st.id]);
        return;
      }
      drag.current = { kind: "create", start: pt, shape: s };
    }
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  };

  const move = (e: React.PointerEvent) => {
    const pt = toContent(e);
    const d = drag.current;
    if (!d) {
      if (p.tool !== "select") {
        setCursor(p.tool === "eraser" ? ERASER_CURSOR : p.tool === "eyedropper" ? DROPPER_CURSOR : "crosshair");
        return;
      }
      const h = handleAt(pt);
      setCursor(h ? HANDLE_CURSOR[h] : topHit(pt) ? "move" : (p.emptyCursor ?? "default"));
      return;
    }
    if (d.kind === "create") {
      const s = d.shape;
      let shape: Shape;
      if (IS_LINE(s.kind)) {
        let q = pt;
        if (e.shiftKey) {
          const a = Math.round(Math.atan2(pt[1] - d.start[1], pt[0] - d.start[0]) / (Math.PI / 12)) * (Math.PI / 12);
          const len = Math.hypot(pt[0] - d.start[0], pt[1] - d.start[1]);
          q = [d.start[0] + Math.cos(a) * len, d.start[1] + Math.sin(a) * len];
        }
        shape = fromPts(s, [d.start, q]);
        if (pRef.current.style.line === "curved") {
          // A new curved line starts with a gentle bend (drag the middle handle for more).
          const len = Math.hypot(q[0] - d.start[0], q[1] - d.start[1]);
          shape = { ...shape, curve: Math.round(len * 0.25) || undefined };
        }
        const end = bindEnds(p.shapes, shape, tol, ["b"]);
        setTieTo(end.bind?.b?.id ?? null);
      } else {
        let w = pt[0] - d.start[0];
        let h = pt[1] - d.start[1];
        if (e.shiftKey) {
          const m = Math.max(Math.abs(w), Math.abs(h));
          w = Math.sign(w || 1) * m;
          h = Math.sign(h || 1) * m;
        }
        shape = { ...s, x: Math.min(d.start[0], d.start[0] + w), y: Math.min(d.start[1], d.start[1] + h), w: Math.abs(w), h: Math.abs(h) };
      }
      d.shape = shape;
      setDraft(shape);
    } else if (d.kind === "erase") {
      const s = topHit(pt);
      if (s && !s.locked && !d.ids.has(s.id)) {
        d.ids.add(s.id);
        setErasing([...d.ids]);
      }
    } else if (d.kind === "pen") {
      d.points.push(pt);
      const base = { id: "draft", kind: p.tool as Shape["kind"], rot: 0, color: p.style.color, width: p.tool === "highlight" ? Math.max(p.style.width * 3, 14) : p.style.width, opacity: p.style.opacity };
      setDraft(penShape(base, [d.points]));
    } else if (d.kind === "move") {
      if (!d.orig.length) return;
      let dx = pt[0] - d.start[0];
      let dy = pt[1] - d.start[1];
      if (!d.moved && Math.hypot(dx, dy) * scale < 3) return;
      d.moved = true;
      if (e.shiftKey) {
        if (Math.abs(dx) > Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      ({ dx, dy } = snapMove(d.orig, dx, dy, e.ctrlKey));
      const moved = d.orig.map((s) => moveBy(s, dx, dy));
      p.onChange([...moved, ...followBinds(p.shapes, moved)], false, "Move");
    } else if (d.kind === "resize") {
      let next = resize(d.s0, d.h, pt, { shift: e.shiftKey, fromCentre: e.altKey });
      if (IS_LINE(next.kind) && (d.h === "p0" || d.h === "p1")) {
        // A dragged end ties to what it is dropped on (shown while dragging; Ctrl: no tie).
        if (!e.ctrlKey) next = bindEnds(p.shapes, next, tol, [d.h === "p0" ? "a" : "b"]);
        else next = { ...next, bind: next.bind ? { ...next.bind, [d.h === "p0" ? "a" : "b"]: null } : undefined };
        setTieTo((d.h === "p0" ? next.bind?.a?.id : next.bind?.b?.id) ?? null);
      }
      p.onChange([next, ...followBinds(p.shapes, [next])], false, "Resize");
    } else if (d.kind === "rotate") {
      const next = rotateTo(d.s0, d.start, pt, e.shiftKey);
      p.onChange([next, ...followBinds(p.shapes, [next])], false, "Rotate");
    } else if (d.kind === "marquee") {
      d.cur = pt;
      setMarquee({ a: d.start, b: pt });
      const lo: Pt = [Math.min(d.start[0], pt[0]), Math.min(d.start[1], pt[1])];
      const hi: Pt = [Math.max(d.start[0], pt[0]), Math.max(d.start[1], pt[1])];
      const inside = withGroups(
        p.shapes,
        p.shapes
          .filter((s) => !s.hidden)
          .filter((s) => {
            const b = bounds(IS_LINE(s.kind) && s.pts ? linePath(s) : corners(s));
            return b.x < hi[0] && b.x + b.w > lo[0] && b.y < hi[1] && b.y + b.h > lo[1];
          })
          .map((s) => s.id),
      );
      p.onSelect(d.add ? [...new Set([...d.before, ...inside])] : inside);
    }
  };

  const up = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    setGuides({ x: [], y: [] });
    setMarquee(null);
    setDraft(null);
    setErasing([]);
    setTieTo(null);
    if (!d) return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
    if (d.kind === "create") {
      let s = d.shape;
      const tiny = IS_LINE(s.kind) ? Math.hypot(s.w, s.h) * scale < 4 : s.w * scale < 4 || s.h * scale < 4;
      if (tiny && s.kind === "magnifier") {
        // A click places a lens of a useful size.
        const r = Math.max(60, 90 / scale);
        s = { ...s, x: d.start[0] - r, y: d.start[1] - r, w: r * 2, h: r * 2 };
      } else if (tiny) return;
      if (IS_LINE(s.kind)) s = bindEnds(p.shapes, s, tol);
      p.onCreate(s);
      p.onSelect([s.id]);
    } else if (d.kind === "erase") {
      if (d.ids.size) p.onDelete([...d.ids]);
    } else if (d.kind === "pen") {
      const pts = thin(d.points, 1 / scale);
      const width = p.tool === "highlight" ? Math.max(p.style.width * 3, 14) : p.style.width;
      if (d.base) {
        const s = addStroke(d.base, pts);
        p.onChange([s], true, "Draw");
      } else {
        const s = penShape({ id: shapeId(), kind: p.tool as Shape["kind"], rot: 0, color: p.style.color, width, opacity: p.style.opacity }, [pts]);
        p.onCreate(s);
      }
    } else if (d.kind === "move") {
      if (d.moved) {
        // A line moved without what it is tied to lets go of it.
        const movedIds = new Set(d.orig.map((s) => s.id));
        const live = d.orig.map((s) => byId.get(s.id) ?? s).map((s) => (IS_LINE(s.kind) ? untieMoved(s, movedIds) : s));
        p.onChange([...live, ...followBinds(p.shapes, live)], true, "Move");
      }
    } else if (d.kind === "resize" || d.kind === "rotate") {
      const live = byId.get(d.s0.id);
      if (live) p.onChange([live, ...followBinds(p.shapes, [live])], true, d.kind === "resize" ? "Resize" : "Rotate");
    }
  };

  const dbl = (e: React.MouseEvent) => {
    const s = topHit(toContent(e));
    if ((s?.kind === "text" || s?.kind === "callout") && !s.locked && s.font !== "emoji") {
      p.onSelect([s.id]);
      p.setEditing(s.id);
    } else if (!s) p.onEmptyDoubleClick?.(e);
  };

  const editing = p.editing ? byId.get(p.editing) : null;

  return (
    <div
      ref={ref}
      className={p.className ?? "absolute inset-0"}
      style={{ cursor, touchAction: "none" }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={dbl}
      onContextMenu={(e) => {
        if (!p.onContext) return;
        const s = topHit(toContent(e));
        if (!s) return;
        e.preventDefault();
        p.onContext(e, s.id);
      }}
    >
      <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible">
        {draft && <DraftOutline s={draft} sx={sx} sy={sy} />}
        {[...erasing, ...(tieTo ? [tieTo] : [])].map((id, k) => {
          const s = byId.get(id);
          if (!s) return null;
          const tie = k >= erasing.length;
          return (
            <polygon
              key={`x${id}${k}`}
              points={(IS_LINE(s.kind) && s.pts ? linePath(s) : corners(s)).map(([x, y]) => `${sx(x)},${sy(y)}`).join(" ")}
              fill={tie ? "rgba(79,140,255,0.10)" : "rgba(255,77,79,0.18)"}
              stroke={tie ? "#4f8cff" : "#ff4d4f"}
              strokeWidth={2}
              strokeDasharray={tie ? undefined : "4 3"}
            />
          );
        })}
        {sel.map((s) => (
          <polygon
            key={s.id}
            points={(IS_LINE(s.kind) && s.pts ? linePath(s) : corners(s)).map(([x, y]) => `${sx(x)},${sy(y)}`).join(" ")}
            fill="none"
            stroke={s.locked ? "#9aa0ae" : "#4f8cff"}
            strokeWidth={1.5}
            strokeDasharray={s.locked ? "4 3" : undefined}
          />
        ))}
        {single &&
          !(p.editing === single.id) &&
          (() => {
            const hs = handlePoints(single, 26 / scale);
            const top = hs.find((h) => h.h === "n");
            const rot = hs.find((h) => h.h === "rot");
            return (
              <g>
                {top && rot && !NO_ROTATE.has(single.kind) && (
                  <line x1={sx(top.p[0])} y1={sy(top.p[1])} x2={sx(rot.p[0])} y2={sy(rot.p[1])} stroke="#4f8cff" strokeWidth={1.5} />
                )}
                {hs.map((h) =>
                  h.h === "mid" ? (
                    <circle key={h.h} cx={sx(h.p[0])} cy={sy(h.p[1])} r={4.5} fill="#4f8cff" stroke="#fff" strokeWidth={1.5}>
                      <title>Drag to bend</title>
                    </circle>
                  ) : h.h === "rot" ? (
                    <circle key={h.h} cx={sx(h.p[0])} cy={sy(h.p[1])} r={5.5} fill="#fff" stroke="#4f8cff" strokeWidth={1.5} />
                  ) : (
                    <rect key={h.h} x={sx(h.p[0]) - 4.5} y={sy(h.p[1]) - 4.5} width={9} height={9} rx={2} fill="#fff" stroke="#4f8cff" strokeWidth={1.5} />
                  ),
                )}
              </g>
            );
          })()}
        {sel.length === 1 && sel[0].locked && (
          <text x={sx(bounds(corners(sel[0])).x)} y={sy(bounds(corners(sel[0])).y) - 6} fill="#c8ccd6" fontSize={11}>
            {`Locked${p.keyFor?.("Lock / unlock") ? ` (${p.keyFor("Lock / unlock")})` : ""}`}
          </text>
        )}
        {marquee && (
          <rect
            x={sx(Math.min(marquee.a[0], marquee.b[0]))}
            y={sy(Math.min(marquee.a[1], marquee.b[1]))}
            width={Math.abs(marquee.b[0] - marquee.a[0]) * scale}
            height={Math.abs(marquee.b[1] - marquee.a[1]) * scale}
            fill="rgba(79,140,255,0.12)"
            stroke="#4f8cff"
            strokeDasharray="4 3"
          />
        )}
        {guides.x.map((x) => (
          <line key={`gx${x}`} x1={sx(x)} x2={sx(x)} y1={sy(0)} y2={sy(p.content.h)} stroke="#ff4fd8" strokeWidth={1} />
        ))}
        {guides.y.map((y) => (
          <line key={`gy${y}`} y1={sy(y)} y2={sy(y)} x1={sx(0)} x2={sx(p.content.w)} stroke="#ff4fd8" strokeWidth={1} />
        ))}
      </svg>
      {editing && (editing.kind === "text" || editing.kind === "callout") && (
        <TextEditor
          s={editing}
          view={p.view}
          onText={(text, commit) => {
            const next = fitText({ ...editing, text });
            p.onChange([next], commit, "Text");
          }}
          onDone={(text) => {
            p.setEditing(null);
            if (!text.trim()) p.onDelete([editing.id]);
            else p.onChange([fitText({ ...editing, text })], true, "Text");
          }}
        />
      )}
    </div>
  );
}

function DraftOutline({ s, sx, sy }: { s: Shape; sx: (x: number) => number; sy: (y: number) => number }) {
  if (s.kind === "pen" || s.kind === "highlight") {
    const st = s.strokes?.[0] ?? [];
    return (
      <polyline
        points={st.map(([u, v]) => `${sx(s.x + u * s.w)},${sy(s.y + v * s.h)}`).join(" ")}
        fill="none"
        stroke={s.color}
        strokeOpacity={s.kind === "highlight" ? 0.45 : s.opacity}
        strokeWidth={Math.max(1, s.width * ((sx(1) - sx(0)) || 1))}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    );
  }
  if (IS_LINE(s.kind) && s.pts) {
    return <polyline points={linePath(s).map(([x, y]) => `${sx(x)},${sy(y)}`).join(" ")} fill="none" stroke={s.color} strokeWidth={2} strokeDasharray="5 3" />;
  }
  if (s.kind === "diamond") {
    const cx = s.x + s.w / 2;
    const cy = s.y + s.h / 2;
    const pts = [[cx, s.y], [s.x + s.w, cy], [cx, s.y + s.h], [s.x, cy]];
    return <polygon points={pts.map(([x, y]) => `${sx(x)},${sy(y)}`).join(" ")} fill="none" stroke={s.color} strokeWidth={2} strokeDasharray="5 3" />;
  }
  const k = sx(1) - sx(0);
  if (s.kind === "ellipse" || s.kind === "magnifier")
    return <ellipse cx={sx(s.x + s.w / 2)} cy={sy(s.y + s.h / 2)} rx={(s.w / 2) * k} ry={(s.h / 2) * k} fill="none" stroke={s.color} strokeWidth={2} strokeDasharray="5 3" />;
  return <rect x={sx(s.x)} y={sy(s.y)} width={s.w * k} height={s.h * k} fill="none" stroke={s.kind === "blur" || s.kind === "pixelate" ? "#fff" : s.color} strokeWidth={2} strokeDasharray="5 3" />;
}

/** Typing in place: a see-through text box laid exactly over the text. */
function TextEditor({ s, view, onText, onDone }: { s: Shape; view: LayerView; onText: (t: string, commit: boolean) => void; onDone: (t: string) => void }) {
  const ta = useRef<HTMLTextAreaElement | null>(null);
  const [value, setValue] = useState(s.text ?? "");
  const done = useRef(false);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    // No scrolling: the layer sits in an overflow-hidden overlay.
    el.focus({ preventScroll: true });
    el.select();
  }, []);
  useEffect(() => {
    done.current = false;
    return () => void (done.current = true);
  }, []);
  const finish = () => {
    if (done.current) return;
    done.current = true;
    onDone(ta.current?.value ?? value);
  };
  const size = (s.size ?? 64) * view.scale;
  const pad = size * TEXT_PAD;
  return (
    <textarea
      ref={ta}
      value={value}
      spellCheck={false}
      onChange={(e) => {
        setValue(e.target.value);
        onText(e.target.value, false);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" || (e.key === "Enter" && e.ctrlKey)) {
          e.preventDefault();
          finish();
        }
      }}
      onBlur={finish}
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute resize-none overflow-hidden border border-dashed border-[#4f8cff] bg-transparent outline-none"
      style={{
        left: view.ox + s.x * view.scale,
        top: view.oy + s.y * view.scale,
        width: Math.max(40, s.w * view.scale + size * 0.6),
        height: s.h * view.scale,
        transform: `rotate(${s.rot}deg) scale(${s.flipX ? -1 : 1}, ${s.flipY ? -1 : 1})`,
        transformOrigin: `${(s.w * view.scale) / 2}px ${(s.h * view.scale) / 2}px`,
        font: fontOf({ ...s, size }),
        lineHeight: 1.2,
        padding: `${pad + size * 0.08}px ${pad}px ${pad}px`,
        color: s.kind === "callout" ? calloutInk(s) : s.color,
        caretColor: (s.kind === "callout" ? calloutInk(s) : s.color) === "#111111" ? "#000" : "#fff",
        textAlign: s.align ?? "left",
        whiteSpace: "pre",
        WebkitTextStroke: s.kind === "text" && s.outline ? `${Math.max(0.5, size * 0.06)}px ${s.outline}` : undefined,
        paintOrder: "stroke fill",
      }}
    />
  );
}

/** One sticker: the first whole glyph of a remembered value (an old or hand-edited entry cannot make a huge one). */
function firstGlyph(v: unknown): string {
  if (typeof v !== "string" || !v) return "👍";
  try {
    const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<{ segment: string }> } }).Segmenter;
    const first = Seg ? [...new Seg(undefined, { granularity: "grapheme" }).segment(v)][0] : undefined;
    return first?.segment || [...v][0] || "👍";
  } catch {
    return [...v][0] || "👍";
  }
}
