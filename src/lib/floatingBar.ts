/**
 * One contract for every bar that floats over the screen inside our own
 * overlay pages (the snip's control bar, the mark bar, ...): move it by its
 * grip, collapse it to a tiny button (and back), lock it, put it back
 * (double-click the grip), and it remembers all of that per monitor. The
 * native bars (recording bar, frame bars) follow the same rules in
 * `src-tauri/src/floating.rs`.
 *
 * Pure rules first (they have tests), then the React hook that uses them.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { monitorKey, snapWidget, type Rect } from "../components/hubLayout";

export interface FloatState {
  /** Top left of the bar inside the work area (px); null = the default place. */
  at: { x: number; y: number } | null;
  /** Collapsed to a tiny button. */
  collapsed: boolean;
  /** Cannot be dragged. */
  locked: boolean;
}

export const FLOAT_DEFAULT: FloatState = { at: null, collapsed: false, locked: false };
const KEY = "lastshot.float.";

/** Reads what is remembered for a bar on a monitor (never throws). */
export function loadFloat(kind: string, mon: string): FloatState {
  try {
    const raw = localStorage.getItem(`${KEY}${kind}@${mon}`);
    if (!raw) return FLOAT_DEFAULT;
    const v = JSON.parse(raw) as Partial<FloatState>;
    const at = v.at && Number.isFinite(v.at.x) && Number.isFinite(v.at.y) ? { x: v.at.x, y: v.at.y } : null;
    return { at, collapsed: v.collapsed === true, locked: v.locked === true };
  } catch {
    return FLOAT_DEFAULT;
  }
}

export function saveFloat(kind: string, mon: string, s: FloatState) {
  try {
    if (!s.at && !s.collapsed && !s.locked) localStorage.removeItem(`${KEY}${kind}@${mon}`);
    else localStorage.setItem(`${KEY}${kind}@${mon}`, JSON.stringify(s));
  } catch {
    /* storage blocked */
  }
}

/** Where a bar of `size` goes in `work` (work-relative px): where the user put it, else centred `top` px from the top; always whole on the screen. */
export function floatPlace(st: FloatState, size: { w: number; h: number }, work: { w: number; h: number }, top = 16): { x: number; y: number } {
  const raw = st.at ?? { x: (work.w - size.w) / 2, y: top };
  return {
    x: Math.round(Math.max(0, Math.min(raw.x, Math.max(0, work.w - size.w)))),
    y: Math.round(Math.max(0, Math.min(raw.y, Math.max(0, work.h - size.h)))),
  };
}

/** The place after a drag: kept whole on the screen and snapped to its edges and middle (within `lim` px). */
export function floatDrag(start: { x: number; y: number }, dx: number, dy: number, size: { w: number; h: number }, work: { w: number; h: number }, lim = 10): { x: number; y: number } {
  const r = { x: start.x + dx, y: start.y + dy, w: size.w, h: size.h };
  const s = snapWidget(r, [], work, lim);
  // The middle of the screen is a natural place too.
  const mid = (work.w - size.w) / 2;
  const x = Math.abs(s.x - mid) <= lim ? mid : s.x;
  return floatPlace({ at: { x, y: s.y }, collapsed: false, locked: false }, size, work);
}

/** Whether two boxes (same space) overlap: the bar over the area being captured. */
export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * The hook. `work` is the screen's work area in the page's px; positions
 * are relative to it. Spread `grip` on the handle (or on the collapsed
 * button: a press that moves is a drag, a press that does not is a click).
 */
export function useFloatingBar(kind: string, work: Rect, top = 16) {
  const mon = monitorKey(work);
  const [st, setSt] = useState<FloatState>(() => loadFloat(kind, mon));
  useEffect(() => setSt(loadFloat(kind, mon)), [kind, mon]);
  const ref = useRef<HTMLElement | null>(null);
  const [size, setSize] = useState({ w: 320, h: 40 });
  // Measured while the bar shows; the collapsed button has its own size.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const take = () => setSize((o) => (o.w === el.offsetWidth && o.h === el.offsetHeight ? o : { w: el.offsetWidth, h: el.offsetHeight }));
    take();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(take);
    ro.observe(el);
    return () => ro.disconnect();
  });
  const update = useCallback(
    (p: Partial<FloatState>) =>
      setSt((s) => {
        const n = { ...s, ...p };
        saveFloat(kind, mon, n);
        return n;
      }),
    [kind, mon],
  );
  const [live, setLive] = useState<{ x: number; y: number } | null>(null);
  const place = live ?? floatPlace(st, size, work, top);
  const drag = useRef<{ id: number; px: number; py: number; start: { x: number; y: number }; moved: boolean } | null>(null);
  const grip = {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      if (st.locked && !st.collapsed) return;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      drag.current = { id: e.pointerId, px: e.clientX, py: e.clientY, start: place, moved: false };
    },
    onPointerMove: (e: React.PointerEvent) => {
      const d = drag.current;
      if (!d || d.id !== e.pointerId) return;
      const dx = e.clientX - d.px;
      const dy = e.clientY - d.py;
      if (!d.moved && Math.hypot(dx, dy) < 4) return;
      if (st.locked) return;
      d.moved = true;
      setLive(floatDrag(d.start, dx, dy, size, work));
    },
    onPointerUp: (e: React.PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (!d || d.id !== e.pointerId) return;
      if (d.moved) {
        const at = floatDrag(d.start, e.clientX - d.px, e.clientY - d.py, size, work);
        setLive(null);
        update({ at });
      } else if (st.collapsed) {
        update({ collapsed: false });
      }
    },
    onPointerCancel: () => {
      drag.current = null;
      setLive(null);
    },
    /** Double-click: back to the default place. */
    onDoubleClick: () => update({ at: null }),
  };
  return {
    ref,
    /** left / top in the page's px. */
    style: { left: work.x + place.x, top: work.y + place.y } as const,
    box: { x: work.x + place.x, y: work.y + place.y, w: size.w, h: size.h } as Rect,
    collapsed: st.collapsed,
    locked: st.locked,
    moved: st.at !== null,
    toggleCollapsed: () => update({ collapsed: !st.collapsed }),
    toggleLocked: () => update({ locked: !st.locked }),
    reset: () => update({ at: null }),
    grip,
  };
}
