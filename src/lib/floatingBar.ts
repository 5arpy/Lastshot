/**
 * One contract for every bar that floats over the screen inside our own
 * overlay pages (the snip's control bar, the mark bar, ...): move it by its
 * grip, collapse it to a tiny button (and back), lock it, put it back
 * (double-click the grip), and it remembers all of that per monitor. The
 * native bars (recording bar, frame bars) follow the same rules in
 * `src-tauri/src/floating.rs`.
 *
 * One store for all of them (CAP-071): the app's `floating.json` (Rust,
 * `floating.rs`), the same file the recording bar and the Draw bar use. The
 * page keeps a copy read once (`primeFloat`), so a bar is placed in its first
 * frame; every change goes back to the file. In a plain browser (previews,
 * tests) it is the page's own storage instead.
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

/** The app's store, as read once: kind -> places per monitor, collapsed, locked (the Rust `Places`). */
type Stored = { at: Record<string, [number, number]>; mini: boolean; locked: boolean };
let store: Record<string, Stored> | null = null;
type TauriGlobal = { core: { invoke: <T>(c: string, a?: Record<string, unknown>) => Promise<T> }; event?: { listen: (e: string, h: () => void) => Promise<unknown> } };
const tauriGlobal = () => (typeof window !== "undefined" ? (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__ : undefined);
const tauriCore = () => tauriGlobal()?.core;

/** Reads the app's store once (call early: the snip window does on load). */
export function primeFloat(): Promise<void> {
  const core = tauriCore();
  if (!core) return Promise.resolve();
  return core
    .invoke<Record<string, Stored>>("float_places")
    .then((m) => {
      store = m ?? {};
      // Places kept in this page's storage before the one store: moved in once (the old entries stay).
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          const hit = k?.startsWith(KEY) ? /^(.+)@(.+)$/.exec(k.slice(KEY.length)) : null;
          if (!hit || store[hit[1]]?.at?.[hit[2]]) continue;
          const v = JSON.parse(localStorage.getItem(k!) ?? "null") as Partial<FloatState> | null;
          if (v && (v.at || v.collapsed || v.locked)) saveFloat(hit[1], hit[2], { at: v.at ?? null, collapsed: !!v.collapsed, locked: !!v.locked });
        }
      } catch {
        /* storage blocked */
      }
    })
    .catch(() => undefined);
}
if (tauriCore()) {
  void primeFloat();
  // Settings › Put every bar back: this page's copy goes too.
  void tauriGlobal()?.event?.listen("lastshot://float-reset", () => {
    store = {};
  });
}

/** Reads what is remembered for a bar on a monitor (never throws). */
export function loadFloat(kind: string, mon: string): FloatState {
  if (store) {
    const s = store[kind];
    if (!s) return FLOAT_DEFAULT;
    const xy = s.at?.[mon];
    return { at: xy ? { x: xy[0], y: xy[1] } : null, collapsed: !!s.mini, locked: !!s.locked };
  }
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
  const core = tauriCore();
  if (core) {
    // Collapsed and locked belong to the bar (every screen), its place to the screen.
    const cur: Stored = store?.[kind] ?? { at: {}, mini: false, locked: false };
    const at = { ...cur.at };
    if (s.at) at[mon] = [Math.round(s.at.x), Math.round(s.at.y)];
    else delete at[mon];
    store = { ...(store ?? {}), [kind]: { at, mini: s.collapsed, locked: s.locked } };
    void core.invoke("float_set", { kind, monitor: mon, at: s.at ? [Math.round(s.at.x), Math.round(s.at.y)] : null, mini: s.collapsed, locked: s.locked }).catch(() => undefined);
    return;
  }
  try {
    if (!s.at && !s.collapsed && !s.locked) localStorage.removeItem(`${KEY}${kind}@${mon}`);
    else localStorage.setItem(`${KEY}${kind}@${mon}`, JSON.stringify(s));
  } catch {
    /* storage blocked */
  }
}

/** Every bar keeps this many px from the screen's edges (its rounded corners and shadow stay whole). */
export const EDGE = 8;

/** Where a bar of `size` goes in `work` (work-relative px): where the user put it, else `home` (the bar's own default, e.g. under the area), else centred `top` px from the top; always whole on the screen. */
export function floatPlace(st: FloatState, size: { w: number; h: number }, work: { w: number; h: number }, top = 16, home?: { x: number; y: number } | null): { x: number; y: number } {
  const raw = st.at ?? home ?? { x: (work.w - size.w) / 2, y: top };
  return {
    x: Math.round(Math.max(Math.max(0, Math.min(EDGE, (work.w - size.w) / 2)), Math.min(raw.x, Math.max(0, work.w - size.w - EDGE)))),
    y: Math.round(Math.max(Math.max(0, Math.min(EDGE, (work.h - size.h) / 2)), Math.min(raw.y, Math.max(0, work.h - size.h - EDGE)))),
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
export function useFloatingBar(kind: string, work: Rect, top = 16, home?: { x: number; y: number } | null) {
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
  const place = live ?? floatPlace(st, size, work, top, home);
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
    /** The bar's measured size (px). */
    size,
    collapsed: st.collapsed,
    locked: st.locked,
    moved: st.at !== null,
    toggleCollapsed: () => update({ collapsed: !st.collapsed }),
    toggleLocked: () => update({ locked: !st.locked }),
    reset: () => update({ at: null }),
    grip,
  };
}
