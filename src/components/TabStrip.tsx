/**
 * The tab strip, like Chrome's and Edge's, in row 1 of the window.
 *
 * - Tabs are 240 px at most and shrink evenly as more open; past the
 *   smallest size the strip scrolls (wheel, the ‹ › buttons, fades at the
 *   edges) and the active tab is kept in view. The + sits right after the
 *   last tab and never slides under the window buttons.
 * - Pinned tabs are icons at the left and never scroll away.
 * - Closing with the mouse keeps the widths until the mouse leaves the
 *   strip, so the next tab's x lands under the cursor.
 * - Drag along the strip to reorder (the others slide aside), off the strip
 *   for a window of its own, onto another window's strip to dock it. Esc
 *   puts it back.
 * - Right-click: every tab action. A card after a moment on hover tells the
 *   tab's place and state. The ˅ button (and the menu) searches all tabs.
 *
 * Tabs move between windows through src-tauri/src/shell.rs, which owns the
 * layout and moves the dragged window with the real cursor.
 */
import { isClosable } from "../lib/tabClose";
import { CloseX } from "./Popup";
import { useFitInWindow } from "../lib/popupDismiss";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "../utils/cn";
import { MAIN, shell, tabAddress, tabIcon, tabKind, tabTitle, type ShellLayout, type ShellWin, type TabId } from "../lib/shell";
import { PAGES, getClipsRoot, pageIcon, pageTitle } from "../lib/pages";
import { shownPath } from "../lib/pathDisplay";
import TabIcon from "./TabIcon";
import { keyHint, withKeys } from "../lib/shortcuts";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import { dragHasFiles } from "../lib/files";
import { dropSlot, tabRects } from "../lib/tabDrop";
import { errText } from "../lib/errors";
import { tabLabelsById } from "../lib/tabLabels";
import { Portal } from "../lib/layers";

interface Props {
  tabs: TabId[];
  active: TabId;
  /** This window's label. */
  label: string;
  /** All app windows (for "Move to …"). */
  windows: ShellWin[];
  counts?: Partial<Record<TabId, number>>;
  /** The whole layout (tab titles, pinned and closed tabs). */
  layout: ShellLayout;
  /** Tabs of this window with running work (a spinner; they never unload). */
  busy?: Set<TabId>;
  /** Tabs of this window that are unloaded (dimmed; they load on click). */
  unloaded?: Set<TabId>;
  /** The tab showing a live recording (a red dot). */
  recording?: TabId | null;
  onSelect: (tab: TabId) => void;
  onClose: (tab: TabId) => void;
  /** Closes every other tab of this window (pinned ones stay). */
  onCloseOthers: (tab: TabId) => void;
  onReopen: () => void;
  onDuplicate?: (tab: TabId) => void;
  /** Unloads `tab`, or every other tab when `others`. */
  onUnload: (tab: TabId, others: boolean) => void;
  /** The + button's "Open a clip or picture...". */
  onOpenFile?: () => void;
  /** The + button: a new tab at the end. */
  onNewTab?: () => void;
  /** "New tab to the right" of this tab. */
  onNewTabAfter?: (tab: TabId) => void;
  /** Ctrl+Shift+PgUp / PgDn (the menu's Move left / right). */
  onMoveBy?: (d: -1 | 1) => void;
  /** Changes each time the app asks for the tab search (its key, the ⋯ menu). */
  searchAsk?: number;
  /** A short message for the user (a toast). */
  onNote: (title: string, body?: string) => void;
  /** Turned off in the browser preview (one window only). */
  native: boolean;
}

/** Tab widths, like Chrome's. */
export const TAB_MAX = 240;
export const TAB_MIN = 52;
/** The active tab never gets narrower than this (a readable name). */
export const ACTIVE_MIN = 168;
const PIN_W = 40;
/** Below this, an inactive tab shows its icon only and the active one its x only. */
const TAB_TINY = 72;
/** Room for the + button after the tabs. */
const PLUS_W = 36;
/** Room for ‹ › and ˅ while the strip scrolls. */
const OVER_W = 3 * 24;
/** The always-present tab search button (after + while the tabs fit). */
const SEARCH_W = 24;
/** Pixels a press must move before it becomes a drag. */
const DRAG_START = 5;
/** How far off the strip (up or down) a tab tears out. */
const TEAR_OFF = 36;

/** The width of each unpinned tab, and whether the strip has to scroll. */
export function tabWidth(room: number, count: number): { w: number; scroll: boolean } {
  if (count <= 0) return { w: TAB_MAX, scroll: false };
  const fit = Math.floor(room / count);
  if (fit >= TAB_MIN) return { w: Math.min(TAB_MAX, fit), scroll: false };
  return { w: TAB_MIN, scroll: true };
}

/** Where a tab dropped at `x` (inside a row of equal `w`-wide slots starting at 0) goes. */
export function slotAt(x: number, w: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.floor(x / w)));
}

interface Drag {
  tab: TabId;
  pinned: boolean;
  pointer: number;
  x0: number;
  y0: number;
  /** Where the press was inside the tab. */
  off: [number, number];
  mode: "press" | "reorder" | "out";
  /** The tab's place in its group at the start. */
  from: number;
  /** The tab's left inside its group at the start (layout, no scroll). */
  left0: number;
  /** The dragged window (after a tear-out). */
  win: Promise<string | null> | null;
  ended: boolean;
  /** Main's last tab: said once per drag. */
  warned: boolean;
  lastX: number;
}

/** A name for a window in menus: its tabs. */
export function windowName(w: ShellWin, layout?: ShellLayout): string {
  return w.label === MAIN ? "Main window" : `Window with ${w.tabs.map((t) => tabTitle(t, layout)).join(", ")}`;
}

export default function TabStrip(props: Props) {
  const { tabs, active, label, windows, counts, layout, busy, unloaded, onSelect, onClose, onNote, native } = props;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef(new Map<TabId, HTMLButtonElement>());
  const boxRefs = useRef(new Map<TabId, HTMLDivElement>());
  const dragOpen = useRef(0);
  const drag = useRef<Drag | null>(null);
  /** Removes the window listeners of the drag in progress. */
  const detach = useRef<(() => void) | null>(null);
  const [order, setOrder] = useState<TabId[] | null>(null);
  const [dragging, setDragging] = useState<TabId | null>(null);
  const [dragDx, setDragDx] = useState(0);
  const [hintAt, setHintAt] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ tab: TabId; at: { x: number; y: number } } | null>(null);
  const [plusAt, setPlusAt] = useState<{ x: number; y: number } | null>(null);
  const [search, setSearch] = useState<{ x: number; y: number } | null>(null);
  /** Width kept after closing with the mouse, until the mouse leaves the strip. */
  const [frozen, setFrozen] = useState<number | null>(null);
  const [room, setRoom] = useState(800);
  const [edges, setEdges] = useState({ left: false, right: false });
  const [card, setCard] = useState<{ tab: TabId; x: number; y: number } | null>(null);
  const cardTimer = useRef(0);
  const cardUp = useRef(0);
  /** Names with the folder added where two tabs would read the same. */
  const labels = useMemo(() => tabLabelsById(layout.windows.flatMap((x) => x.tabs).map((t) => ({ id: t, address: tabAddress(t, layout) }))), [layout, getClipsRoot()]);
  const nameOf = (t: TabId) => labels.get(t) ?? tabTitle(t, layout);
  const pinnedSet = useMemo(() => new Set(layout.pinned ?? []), [layout.pinned]);
  const shown = order ?? tabs;
  const pinnedTabs = shown.filter((t) => pinnedSet.has(t));
  const rest = shown.filter((t) => !pinnedSet.has(t));
  const isMain = label === MAIN;

  // How wide the tabs are: the room in the title bar, shared evenly.
  const fit = tabWidth(room - pinnedTabs.length * PIN_W - PLUS_W - SEARCH_W, rest.length);
  // The active tab keeps a readable name (Chrome's way): when the share is too narrow, it takes ACTIVE_MIN and the others share the rest.
  const avail = room - pinnedTabs.length * PIN_W - PLUS_W - SEARCH_W;
  const activeBig = frozen === null && rest.includes(active) && rest.length > 1 && fit.w < ACTIVE_MIN;
  const fitRest = activeBig ? tabWidth(avail - ACTIVE_MIN, rest.length - 1) : fit;
  const w = frozen ?? fitRest.w;
  const activeW = activeBig ? ACTIVE_MIN : w;
  const scrolls = fit.scroll || fitRest.scroll || (frozen !== null && frozen * rest.length > room - pinnedTabs.length * PIN_W - PLUS_W - SEARCH_W);
  const tiny = w < TAB_TINY;

  useLayoutEffect(() => {
    const host = rootRef.current?.parentElement;
    if (!host) return;
    const measure = () => setRoom(host.clientWidth - 8);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  // A new layout replaces any preview.
  useEffect(() => setOrder(null), [tabs]);

  // Drop hints from a tab dragged over this strip.
  useEffect(() => {
    if (!native) return;
    let off: (() => void) | undefined;
    let alive = true;
    void shell.onHint((i) => setHintAt(i)).then((u) => (alive ? (off = u) : u()));
    return () => {
      alive = false;
      off?.();
    };
  }, [native]);

  // Files dragged over the title bar (from Explorer or Files): a line where
  // they would open, and the Editor's tab lights up when it takes them (the
  // drop itself is App.tsx's).
  const [fileDrag, setFileDrag] = useState<{ slot: number; onTab: TabId | null; shift: boolean } | null>(null);
  useEffect(() => {
    let timer = 0;
    const clear = () => {
      window.clearTimeout(timer);
      setFileDrag(null);
    };
    const over = (e: DragEvent) => {
      const el = e.target as HTMLElement | null;
      if (!dragHasFiles(e.dataTransfer) || !el?.closest?.('[data-testid="titlebar"]')) {
        if (timer) clear();
        return;
      }
      const t = tabRects(rootRef.current?.ownerDocument);
      const onTab = el.closest?.('[role="tab"]') as HTMLElement | null;
      const id = onTab?.dataset.tab ?? null;
      const editor = id && tabKind(id, layoutRef.current) === "editor" ? id : null;
      setFileDrag({ slot: dropSlot(e.clientX, t.rects, t.pinned), onTab: editor, shift: e.shiftKey });
      window.clearTimeout(timer);
      timer = window.setTimeout(clear, 400); // dragover repeats while the mouse is over the bar
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", clear);
    window.addEventListener("dragend", clear);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", clear);
      window.removeEventListener("dragend", clear);
      window.clearTimeout(timer);
    };
  }, []);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // Tell the app where this strip and its tabs are, for drops from other windows.
  const report = useCallback(() => {
    const el = rootRef.current;
    if (!el || !native) return;
    const r = el.getBoundingClientRect();
    const s = scrollRef.current?.getBoundingClientRect();
    const rects = tabs
      .map((t) => tabRefs.current.get(t)?.getBoundingClientRect())
      .filter((x): x is DOMRect => !!x)
      // A tab scrolled out of sight counts at the strip's edge.
      .map((x) => [s ? Math.max(s.left, Math.min(s.right, x.left)) : x.left, s ? Math.max(s.left, Math.min(s.right, x.right)) : x.right] as [number, number]);
    void shell.reportStrip([r.left, r.top, r.right, r.bottom], rects).catch(() => undefined);
  }, [tabs, native]);
  useLayoutEffect(() => {
    report();
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    window.addEventListener("resize", report);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", report);
    };
  }, [report, w]);

  // ------------------------------------------------------------ scrolling
  const readEdges = useCallback(() => {
    const s = scrollRef.current;
    if (!s) return;
    const left = s.scrollLeft > 1;
    const right = s.scrollLeft + s.clientWidth < s.scrollWidth - 1;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  }, []);
  useLayoutEffect(readEdges, [readEdges, w, rest.length, room]);
  // The active tab always comes into view (a new tab, Ctrl+Tab, Ctrl+9, the search list).
  useEffect(() => {
    const el = boxRefs.current.get(active);
    const s = scrollRef.current;
    if (!el || !s || pinnedSet.has(active)) return;
    // Measured from the scroller itself (offsetLeft depends on which parent is
    // positioned, which put the new tab out of view at 20+ tabs), after the
    // tabs have taken their new widths.
    const reveal = (behavior: ScrollBehavior) => {
      const l = el.getBoundingClientRect().left - s.getBoundingClientRect().left + s.scrollLeft;
      const pad = 32; // clear of the ‹ › buttons and the fade
      const wide = el.getBoundingClientRect().width;
      if (l < s.scrollLeft + pad) s.scrollTo({ left: Math.max(0, l - pad), behavior });
      else if (l + wide > s.scrollLeft + s.clientWidth - pad) s.scrollTo({ left: l + wide - s.clientWidth + pad, behavior });
    };
    const id = requestAnimationFrame(() => reveal("smooth"));
    // Once the widths, the arrows and the scroller's size have settled (40
    // tabs opened one after another), check again and correct at once.
    const again = window.setTimeout(() => reveal("auto"), 320);
    return () => {
      cancelAnimationFrame(id);
      window.clearTimeout(again);
    };
  }, [active, rest.length, w, pinnedSet, scrolls, room]);
  // The wheel scrolls the strip sideways (up/left = left), like Edge and Firefox.
  useEffect(() => {
    const s = scrollRef.current;
    if (!s) return;
    const onWheel = (e: WheelEvent) => {
      if (s.scrollWidth <= s.clientWidth) return;
      e.preventDefault();
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      s.scrollLeft += e.deltaMode === 1 ? d * 40 : d;
    };
    s.addEventListener("wheel", onWheel, { passive: false });
    return () => s.removeEventListener("wheel", onWheel);
  }, []);
  const scrollBy = (d: number) => scrollRef.current?.scrollBy({ left: d * Math.max(w * 2, 160), behavior: "smooth" });

  // ------------------------------------------------------------ the others slide (FLIP)
  const lefts = useRef(new Map<TabId, number>());
  useLayoutEffect(() => {
    const next = new Map<TabId, number>();
    for (const [id, el] of boxRefs.current) next.set(id, el.offsetLeft);
    for (const [id, x] of next) {
      const was = lefts.current.get(id);
      const el = boxRefs.current.get(id);
      if (was === undefined || was === x || !el || id === dragging) continue;
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) continue;
      el.animate([{ transform: `translateX(${was - x}px)` }, { transform: "translateX(0)" }], { duration: 160, easing: "cubic-bezier(.2,.8,.2,1)" });
    }
    lefts.current = next;
  });

  const finish = useCallback(() => {
    drag.current = null;
    detach.current?.();
    detach.current = null;
    setDragging(null);
    setDragDx(0);
    setHintAt(null);
  }, []);

  /** The drag left the strip: the tab (or this whole window) follows the cursor. */
  const tearOut = (d: Drag, e: PointerEvent) => {
    if (isMain && tabs.length === 1) {
      if (!d.warned) onNote("This is the window's only tab", "Open another tab first, then drag one out. Closing this tab closes the window.");
      d.warned = true;
      return;
    }
    d.mode = "out";
    setOrder(null);
    setDragDx(0);
    const own = tabRefs.current.get(d.tab)?.getBoundingClientRect();
    const first = rootRef.current?.getBoundingClientRect();
    const grab: [number, number] = [(first?.left ?? 0) + d.off[0], (own?.top ?? e.clientY) + d.off[1]];
    d.win = shell.tearOut(d.tab, grab).catch((err) => {
      onNote("Could not move the tab", errText(err));
      return null;
    });
    void (async () => {
      const win = await d.win;
      if (!win) return finish();
      // Follow the cursor until the button comes up.
      while (drag.current === d && !d.ended) {
        await shell.dragTo(win, grab).catch(() => null);
        await new Promise((r) => requestAnimationFrame(() => r(null)));
      }
    })();
  };

  const onPointerDown = (e: React.PointerEvent, tab: TabId) => {
    if (e.button !== 0) return;
    hideCard();
    onSelect(tab);
    if (!native) return;
    const r = e.currentTarget.getBoundingClientRect();
    const isPinned = pinnedSet.has(tab);
    const group = isPinned ? pinnedTabs : rest;
    drag.current = {
      tab,
      pinned: isPinned,
      pointer: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      off: [e.clientX - r.left, e.clientY - r.top],
      mode: "press",
      from: group.indexOf(tab),
      left0: boxRefs.current.get(tab)?.offsetLeft ?? 0,
      win: null,
      ended: false,
      warned: false,
      lastX: e.clientX,
    };
    // The whole window follows the drag (pointer capture alone can be lost
    // when the strip re-renders, and the pointer leaves the strip to tear out).
    detach.current?.();
    const mv = (ev: PointerEvent) => moveRef.current(ev);
    const up = (ev: PointerEvent) => endRef.current(ev);
    window.addEventListener("pointermove", mv, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    detach.current = () => {
      window.removeEventListener("pointermove", mv, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
    try {
      rootRef.current?.setPointerCapture(e.pointerId);
    } catch {
      /* the window listeners carry the drag */
    }
  };

  /** Puts the dragged tab where the cursor is, inside its group. */
  const place = (d: Drag, clientX: number) => {
    const groupEl = d.pinned ? rootRef.current : scrollRef.current;
    const box = boxRefs.current.get(d.tab);
    if (!groupEl || !box) return;
    const g = groupEl.getBoundingClientRect();
    const slot = d.pinned ? PIN_W : w;
    const group = tabs.filter((t) => pinnedSet.has(t) === d.pinned);
    const scroll = d.pinned ? 0 : groupEl.scrollLeft;
    // The tab's middle, in the group's own coordinates.
    const mid = clientX - d.off[0] + slot / 2 - g.left + scroll;
    const at = slotAt(mid, slot, group.length);
    const others = group.filter((t) => t !== d.tab);
    const nextGroup = [...others.slice(0, at), d.tab, ...others.slice(at)];
    const next = d.pinned ? [...nextGroup, ...tabs.filter((t) => !pinnedSet.has(t))] : [...tabs.filter((t) => pinnedSet.has(t)), ...nextGroup];
    setOrder((o) => (o && o.join() === next.join() ? o : next));
    // The dragged tab follows the cursor exactly; its slot moves under it.
    setDragDx(clientX - d.off[0] - (g.left - scroll + at * slot));
  };

  const onPointerMove = (e: PointerEvent) => {
    const d = drag.current;
    if (!d || d.pointer !== e.pointerId || d.mode === "out") return;
    d.lastX = e.clientX;
    if (d.mode === "press") {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < DRAG_START) return;
      d.mode = "reorder";
      setDragging(d.tab);
    }
    const s = rootRef.current?.getBoundingClientRect();
    const off = !!s && (e.clientY < s.top - TEAR_OFF || e.clientY > s.bottom + TEAR_OFF || e.clientX < 0 || e.clientX > window.innerWidth);
    if (off && !(isMain && tabs.length === 1 && d.warned)) {
      tearOut(d, e);
      if ((d.mode as Drag["mode"]) === "out") return;
    }
    place(d, e.clientX);
  };

  // Near the strip's edges while dragging, it scrolls.
  useEffect(() => {
    if (!dragging || !scrolls) return;
    const t = window.setInterval(() => {
      const d = drag.current;
      const s = scrollRef.current;
      if (!d || d.mode !== "reorder" || d.pinned || !s) return;
      const r = s.getBoundingClientRect();
      const v = d.lastX < r.left + 28 ? -10 : d.lastX > r.right - 28 ? 10 : 0;
      if (!v) return;
      s.scrollLeft += v;
      place(d, d.lastX);
      readEdges();
    }, 16);
    return () => window.clearInterval(t);
  });

  const end = (e: PointerEvent | null) => {
    const d = drag.current;
    if (!d || d.ended || (e && d.pointer !== e.pointerId)) return;
    d.ended = true;
    if (d.mode === "reorder") {
      const now = order ?? tabs;
      if (now.join() !== tabs.join()) void shell.reorder(now).catch(() => setOrder(null));
      else setOrder(null);
      finish();
    } else if (d.mode === "out") {
      const tab = d.tab;
      void (async () => {
        const win = await d.win;
        if (win) await shell.drop(win, tab).catch((err) => onNote("Could not dock the tab", errText(err)));
        finish();
      })();
    } else finish();
  };

  const moveRef = useRef(onPointerMove);
  moveRef.current = onPointerMove;
  const endRef = useRef(end);
  endRef.current = end;
  useEffect(() => () => detach.current?.(), []);

  // Escape cancels a drag: the tab goes back where it was.
  useEffect(() => {
    if (!dragging) return;
    const onKey = (e: KeyboardEvent) => {
      const d = drag.current;
      if (e.key !== "Escape" || !d) return;
      e.preventDefault();
      e.stopPropagation();
      d.ended = true;
      setOrder(null);
      if (d.mode === "out") {
        void (async () => {
          const win = await d.win;
          if (win && win !== label) await shell.moveTab(d.tab, label, d.from).catch(() => undefined);
          finish();
        })();
      } else finish();
      try {
        rootRef.current?.releasePointerCapture(d.pointer);
      } catch {
        /* already released */
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [dragging, label, finish]);

  // ------------------------------------------------------------ closing
  /** Closed with the mouse: the widths stay until the mouse leaves the strip (Chrome). */
  const closeByMouse = (id: TabId) => {
    if (!pinnedSet.has(id)) setFrozen(w);
    hideCard();
    onClose(id);
  };

  // ------------------------------------------------------------ hover card
  function hideCard() {
    window.clearTimeout(cardTimer.current);
    setCard((c) => {
      if (c) cardUp.current = Date.now();
      return null;
    });
  }
  const hoverTab = (id: TabId) => {
    if (drag.current) return;
    window.clearTimeout(cardTimer.current);
    const el = tabRefs.current.get(id);
    if (!el) return;
    const show = () => {
      const r = el.getBoundingClientRect();
      setCard({ tab: id, x: Math.max(4, Math.min(r.left, window.innerWidth - 284)), y: r.bottom + 6 });
    };
    // Instantly while a card is up (or was a moment ago), else after a pause.
    if (card || Date.now() - cardUp.current < 400) show();
    else cardTimer.current = window.setTimeout(show, 550);
  };
  useEffect(() => () => window.clearTimeout(cardTimer.current), []);
  // The card leaves with the pointer, whatever way it leaves (F13): off the strip, out of the window, a click, a key, the wheel, the window losing focus.
  useEffect(() => {
    if (!card) return;
    const move = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-kind=tab]")) hideCard();
    };
    const off = () => hideCard();
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerdown", off, true);
    window.addEventListener("keydown", off, true);
    window.addEventListener("wheel", off, true);
    window.addEventListener("blur", off);
    document.documentElement.addEventListener("mouseleave", off);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerdown", off, true);
      window.removeEventListener("keydown", off, true);
      window.removeEventListener("wheel", off, true);
      window.removeEventListener("blur", off);
      document.documentElement.removeEventListener("mouseleave", off);
    };
  }, [!!card]);

  // ------------------------------------------------------------ menus
  const k = (id: string) => keyHint("global", id) || undefined;
  const menuItems = (tab: TabId): PopMenuItem[] => {
    const items: PopMenuItem[] = [];
    const alone = tabs.length === 1;
    const isPinned = pinnedSet.has(tab);
    const i = tabs.indexOf(tab);
    const right = tabs.slice(i + 1).filter((t) => !pinnedSet.has(t));
    if (props.onNewTabAfter) items.push({ label: "New tab to the right", key: k("new-tab"), run: () => props.onNewTabAfter!(tab) });
    items.push("-");
    if (props.onDuplicate && ["home", "explorer"].includes(tabKind(tab, layout))) items.push({ label: "Duplicate", run: () => props.onDuplicate!(tab) });
    items.push({ label: isPinned ? "Unpin tab" : "Pin tab", run: () => void shell.pin(tab, !isPinned).catch((e) => onNote("Could not pin the tab", errText(e))) });
    items.push({
      label: "Sleep this tab (frees memory)",
      off: tab === active || !!busy?.has(tab) || !!unloaded?.has(tab),
      run: () => props.onUnload(tab, false),
    });
    items.push({ label: "Sleep other tabs", off: tabs.every((t) => t === tab || unloaded?.has(t) || busy?.has(t)), run: () => props.onUnload(tab, true) });
    items.push("-");
    // Ctrl+Shift+U (or its rebinding) undocks from the main window and docks back from the others.
    items.push({
      label: "Move to new window",
      key: isMain ? k("tab-new-window") : undefined,
      off: alone,
      run: () => void shell.moveTab(tab, "new").catch((e) => onNote("Could not move the tab", errText(e))),
    });
    for (const win of windows.filter((x) => x.label !== label)) {
      items.push({
        label: win.label === MAIN ? "Move to main window" : `Move to ${windowName(win, layout)}`,
        key: win.label === MAIN ? k("tab-new-window") : undefined,
        off: isMain && alone,
        run: () => void shell.moveTab(tab, win.label).catch((e) => onNote("Could not move the tab", errText(e))),
      });
    }
    if (tabs.length > 1 && props.onMoveBy && tab === active) {
      const grp = tabs.filter((t) => pinnedSet.has(t) === isPinned);
      const gi = grp.indexOf(tab);
      items.push({ label: "Move tab left", key: k("move-tab-left"), off: gi <= 0, run: () => props.onMoveBy!(-1) });
      items.push({ label: "Move tab right", key: k("move-tab-right"), off: gi >= grp.length - 1, run: () => props.onMoveBy!(1) });
    }
    items.push("-");
    items.push({ label: "Close tab", key: k("close-tab"), off: isPinned, run: () => onClose(tab) });
    items.push({ label: "Close other tabs", off: tabs.filter((t) => t !== tab && !pinnedSet.has(t)).length === 0, run: () => props.onCloseOthers(tab) });
    items.push({ label: "Close tabs to the right", off: right.length === 0, run: () => right.forEach((t) => onClose(t)) });
    const clipTabs = tabs.filter((t) => tabKind(t, layout) === "viewer" && !pinnedSet.has(t));
    if (clipTabs.length > 1) items.push({ label: `Close all clip and picture tabs (${clipTabs.length})`, run: () => clipTabs.forEach((t) => onClose(t)) });
    items.push({ label: "Reopen closed tab", key: k("reopen-tab"), run: () => props.onReopen() });
    if (!isMain) {
      items.push("-");
      items.push({ label: "Close window", run: () => void shell.closeWindow() });
    }
    return items.filter((x, j, a) => x !== "-" || (j > 0 && a[j - 1] !== "-" && j < a.length - 1));
  };

  /** Right-click on +: the pages and open a file. */
  const plusItems = (): PopMenuItem[] => {
    const items: PopMenuItem[] = PAGES.map((p) => ({ label: p.name, run: () => void shell.open(p.address, { at: "tab", from: active }).catch((e) => onNote("Could not open the tab", errText(e))) }));
    items.push("-");
    if (props.onOpenFile) items.push({ label: "Open a clip or picture…", key: k("open-file"), run: props.onOpenFile });
    return items;
  };

  const openMenuFor = (tab: TabId, x?: number, y?: number) => {
    hideCard();
    const r = tabRefs.current.get(tab)?.getBoundingClientRect();
    setMenu({ tab, at: { x: x ?? (r ? r.left : 8), y: y ?? (r ? r.bottom + 2 : 40) } });
  };

  // The search button toggles: a click while it is open closes it (the outside
  // press already closed it a moment before this click).
  const searchClosedAt = useRef(0);
  const closeSearch = () => {
    setSearch(null);
    searchClosedAt.current = Date.now();
  };
  const openSearch = (r: DOMRect) => {
    if (Date.now() - searchClosedAt.current < 250) return;
    setSearch({ x: Math.max(8, r.right - 300), y: r.bottom + 4 });
  };
  // The app asks for the tab search (its key or the ⋯ menu).
  const firstAsk = useRef(props.searchAsk);
  useEffect(() => {
    if (props.searchAsk === firstAsk.current) return;
    const r = rootRef.current?.getBoundingClientRect();
    setSearch({ x: Math.max(8, (r?.left ?? 8) + 8), y: (r?.bottom ?? 38) + 4 });
  }, [props.searchAsk]);

  // ------------------------------------------------------------ one tab
  const renderTab = (id: TabId) => {
    const on = active === id;
    const pin = pinnedSet.has(id);
    const title = nameOf(id);
    const isBusy = !!busy?.has(id);
    const off = !!unloaded?.has(id) && !on;
    const group = pin ? pinnedTabs : rest;
    const gi = group.indexOf(id);
    const prev = gi > 0 ? group[gi - 1] : null;
    const closable = isClosable({ pinned: pin }); // the last tab too: closing it closes the window (like a browser)
    const kind = tabIcon(id, layout);
    const isRec = props.recording === id;
    const tinyHere = on && activeBig ? false : tiny;
    const iconOnly = !pin && tinyHere && !on;
    const xOnly = !pin && tinyHere && on && closable;
    const isDragged = dragging === id;
    const n = counts?.[id];
    const tabLabel = [title, n !== undefined ? `${n} items` : "", isBusy ? "working" : "", isRec ? "recording" : "", pin ? "pinned" : "", off ? "sleeping" : ""].filter(Boolean).join(", ");
    return (
      <div
        key={id}
        ref={(el) => {
          if (el) boxRefs.current.set(id, el);
          else boxRefs.current.delete(id);
        }}
        className={cn("no-drag relative flex h-[34px] shrink-0 items-end", isDragged && "z-30")}
        style={{ width: pin ? PIN_W : on ? activeW : w, transform: isDragged && dragDx ? `translateX(${dragDx}px)` : undefined }}
      >
        {/* A thin divider between two tabs that are not active (Chrome). */}
        {prev && !on && prev !== active && !isDragged && <span className="pointer-events-none absolute left-0 top-[12px] h-[18px] w-px bg-line-2" aria-hidden="true" />}
        <button
          ref={(el) => {
            if (el) tabRefs.current.set(id, el);
            else tabRefs.current.delete(id);
          }}
          type="button"
          role="tab"
          data-kind="tab"
          aria-selected={on}
          aria-label={tabLabel}
          aria-setsize={shown.length}
          aria-posinset={shown.indexOf(id) + 1}
          data-tab={id}
          data-tab-kind={tabKind(id, layout)}
          data-pinned={pin ? "1" : undefined}
          tabIndex={on ? 0 : -1}
          onPointerDown={(e) => onPointerDown(e, id)}
          onPointerEnter={() => hoverTab(id)}
          onPointerLeave={hideCard}
          onClick={() => onSelect(id)}
          // Dragging a clip or file over a tab opens it after a moment
          // (browsers, Explorer, the taskbar), so a clip from Clips can
          // be dropped on the Editor's timeline.
          onDragEnter={() => {
            if (on) return;
            window.clearTimeout(dragOpen.current);
            dragOpen.current = window.setTimeout(() => onSelect(id), 450);
          }}
          onDragLeave={() => window.clearTimeout(dragOpen.current)}
          onDrop={() => window.clearTimeout(dragOpen.current)}
          onAuxClick={(e) => {
            if (e.button === 1 && closable) {
              e.preventDefault();
              closeByMouse(id);
            }
          }}
          onMouseDown={(e) => {
            // No autoscroll circle on a middle press.
            if (e.button === 1) e.preventDefault();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (native) openMenuFor(id, e.clientX, e.clientY);
          }}
          onKeyDown={(e) => {
            if (native && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
              e.preventDefault();
              e.stopPropagation();
              openMenuFor(id);
            } else if (e.key === "Delete" && closable && !(isMain && tabs.length === 1)) {
              e.preventDefault();
              onClose(id);
            } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              // Arrow keys move along the strip (tablist pattern).
              e.preventDefault();
              e.stopPropagation();
              const n = shown[(shown.indexOf(id) + (e.key === "ArrowRight" ? 1 : -1) + shown.length) % shown.length];
              onSelect(n);
              tabRefs.current.get(n)?.focus();
            } else if (e.key === "Home" || e.key === "End") {
              e.preventDefault();
              const n = e.key === "Home" ? shown[0] : shown[shown.length - 1];
              onSelect(n);
              tabRefs.current.get(n)?.focus();
            }
          }}
          className={cn(
            "group relative flex h-[30px] w-full min-w-0 touch-none items-center gap-2 rounded-t-[9px] text-[12px] transition-[background-color,color]",
            pin || iconOnly || xOnly ? "justify-center px-0" : closable ? "pl-2.5 pr-1" : "px-2.5",
            on ? "tab-on z-10 bg-surface text-ink" : "text-ink-3 hover:bg-surface/40 hover:text-ink-2",
            !on && "mb-[3px] h-[28px] rounded-[8px]",
            off && "opacity-55",
            isDragged && "shadow-lg",
            fileDrag?.onTab === id && "ring-2 ring-accent",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
          )}
        >
          {!xOnly && (
            <span className="relative grid h-4 w-4 shrink-0 place-items-center">
              {isBusy ? (
                <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" aria-label="Working" />
              ) : (
                <TabIcon kind={kind} className={cn("h-4 w-4", on ? "text-accent-fg" : "")} />
              )}
              {isRec && <span className="absolute -right-1 -top-1 h-2 w-2 animate-rec rounded-full border border-chrome bg-red-500" aria-label="Recording" />}
            </span>
          )}
          {!pin && !iconOnly && !xOnly && (
            <span className={cn("min-w-0 flex-1 truncate text-left", off && "italic", on && "font-medium")} style={{ maskImage: "linear-gradient(90deg,#000 calc(100% - 14px),transparent)" }}>
              {title}
            </span>
          )}
          {!pin && !tinyHere && on && counts?.[id] !== undefined && w > 130 && (
            <span className="shrink-0 rounded-full bg-accent/20 px-1.5 font-mono text-[10px] text-accent-fg">{counts[id]}</span>
          )}
          {closable && !iconOnly && (
            <span
              role="button"
              tabIndex={-1}
              aria-label={`Close ${title}`}
              title={withKeys(`Close ${title}`, "global", "close-tab")}
              data-tab-close={id}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                closeByMouse(id);
              }}
              className={cn(
                "grid h-5 w-5 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-surface-4 hover:text-ink",
                // Inactive tabs give the close button's room to the name until hovered (Chrome).
                on || frozen !== null ? "grid" : "hidden group-hover:grid group-focus-visible:grid",
              )}
            >
              <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 stroke-current" strokeWidth="1.4" aria-hidden="true">
                <path d="M2 2l6 6M8 2l-6 6" />
              </svg>
            </span>
          )}
        </button>
      </div>
    );
  };

  const fade = scrolls
    ? `linear-gradient(90deg, ${edges.left ? "transparent 0, #000 28px" : "#000 0"}, ${edges.right ? "#000 calc(100% - 28px), transparent 100%" : "#000 100%"})`
    : undefined;
  const arrow = "no-drag mb-[5px] grid h-6 w-6 shrink-0 place-items-center rounded-full text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent";
  const cardTab = card && tabs.includes(card.tab) ? card.tab : null;
  const cardAddress = cardTab ? tabAddress(cardTab, layout) : "";

  return (
    <div
      ref={rootRef}
      role="tablist"
      aria-label="Tabs"
      className="relative flex h-full min-w-0 items-end"
      data-testid="tab-strip"
      data-tab-width={w}
      data-scrolls={scrolls ? "1" : undefined}
      data-frozen={frozen !== null ? "1" : undefined}
      data-file-drop={fileDrag ? String(fileDrag.slot) : undefined}
      onPointerLeave={() => setFrozen(null)}
    >
      {/* Pinned tabs: always in view. */}
      {pinnedTabs.length > 0 && <div className="flex shrink-0 items-end">{pinnedTabs.map(renderTab)}</div>}
      {scrolls && (
        <button type="button" className={arrow} disabled={!edges.left} onClick={() => scrollBy(-1)} aria-label="Scroll the tabs left" title="Scroll the tabs left (or use the mouse wheel on the tabs)">
          <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 fill-none stroke-current" strokeWidth="1.5">
            <path d="M6.5 2L3.5 5l3 3" />
          </svg>
        </button>
      )}
      <div
        ref={scrollRef}
        className="relative flex h-full min-w-0 items-end overflow-x-auto overflow-y-hidden"
        style={{ scrollbarWidth: "none", maskImage: fade, WebkitMaskImage: fade, width: scrolls ? Math.max(0, room - pinnedTabs.length * PIN_W - PLUS_W - OVER_W) : undefined }}
        onScroll={readEdges}
        data-testid="tab-scroller"
      >
        {rest.map(renderTab)}
      </div>
      {fileDrag && (
        <Portal>
<span
          style={{ left: (rootRef.current?.getBoundingClientRect().left ?? 0) + 8, top: (rootRef.current?.getBoundingClientRect().bottom ?? 0) + 4 }}
          className="pointer-events-none fixed z-[1100] whitespace-nowrap rounded-md border border-line bg-surface-2 px-2 py-1 text-xs text-ink shadow-lg"
          data-testid="tab-drop-hint"
          role="status"
        >
          {fileDrag.onTab ? "Drop to add to the Editor" : fileDrag.shift ? "Drop: each file opens in its own tab" : "Drop to open here. Several files become one playlist; hold Shift for one tab each"}
        </span>
</Portal>
      )}
      {(hintAt !== null || (fileDrag && !fileDrag.onTab)) && (
        <span
          className="pointer-events-none absolute bottom-1 z-40 h-6 w-0.5 rounded bg-accent"
          style={{ left: (() => {
            const at = hintAt ?? fileDrag?.slot ?? 0;
            const t = tabs[at];
            const r = t ? tabRefs.current.get(t)?.getBoundingClientRect() : tabRefs.current.get(tabs[tabs.length - 1])?.getBoundingClientRect();
            const o = rootRef.current?.getBoundingClientRect().left ?? 0;
            return r ? (t ? r.left : r.right) - o - 1 : 0;
          })() }}
          aria-hidden="true"
        />
      )}
      {scrolls && (
        <>
          <button type="button" className={arrow} disabled={!edges.right} onClick={() => scrollBy(1)} aria-label="Scroll the tabs right" title="Scroll the tabs right (or use the mouse wheel on the tabs)">
            <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 fill-none stroke-current" strokeWidth="1.5">
              <path d="M3.5 2l3 3-3 3" />
            </svg>
          </button>
          <button
            type="button"
            className={arrow}
            onClick={(e) => openSearch(e.currentTarget.getBoundingClientRect())}
            aria-label="Search tabs"
            title={withKeys(`Search tabs (${tabs.length} open)`, "global", "tab-search")}
            data-testid="tab-search-button"
          >
            <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 fill-none stroke-current" strokeWidth="1.5">
              <path d="M2 3.5l3 3 3-3" />
            </svg>
          </button>
        </>
      )}
      <button
        type="button"
        className="no-drag mb-[3px] ml-1 grid h-7 w-7 shrink-0 place-items-center rounded-full text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink"
        title={withKeys("New tab", "global", "new-tab") + " · right-click for pages and files"}
        aria-label={props.onNewTab ? "New tab" : "Open a tab"}
        data-testid="tab-plus"
        onClick={(e) => {
          if (props.onNewTab) return props.onNewTab();
          const r = e.currentTarget.getBoundingClientRect();
          setPlusAt({ x: r.left, y: r.bottom + 2 });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setPlusAt({ x: e.clientX, y: e.clientY + 2 });
        }}
      >
        <svg viewBox="0 0 12 12" className="h-3 w-3 stroke-current" strokeWidth="1.5" aria-hidden="true">
          <path d="M6 1.5v9M1.5 6h9" />
        </svg>
      </button>

      {!scrolls && (
        <button
          type="button"
          className={cn(arrow, "ml-0.5")}
          onClick={(e) => openSearch(e.currentTarget.getBoundingClientRect())}
          aria-label="Search tabs"
          title={withKeys(`Search tabs (${tabs.length} open)`, "global", "tab-search")}
          data-testid="tab-search-button"
        >
          <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 fill-none stroke-current" strokeWidth="1.5">
            <path d="M2 3.5l3 3 3-3" />
          </svg>
        </button>
      )}
      {cardTab && card && (
        <Portal>
<div
          className="pointer-events-none fixed z-[1100] w-[280px] rounded-xl border border-line bg-surface-2 px-3 py-2.5 text-[12px] shadow-2xl"
          style={{ left: card.x, top: card.y }}
          role="tooltip"
          data-testid="tab-card"
        >
          <div className="line-clamp-3 font-semibold text-ink [overflow-wrap:anywhere]">{nameOf(cardTab)}</div>
          <div className="mt-0.5 break-all text-[11px] text-ink-4">{cardAddress.startsWith("lastshot://") ? cardAddress : shownPath(cardAddress)}</div>
          {(isBusy(cardTab) || unloaded?.has(cardTab) || pinnedSet.has(cardTab) || props.recording === cardTab) && (
            <div className="mt-1.5 space-y-0.5 border-t border-line pt-1.5 text-[11px] text-ink-3">
              {props.recording === cardTab && <div className="text-red-400">● Recording</div>}
              {isBusy(cardTab) && <div>Working: see the jobs list</div>}
              {unloaded?.has(cardTab) && cardTab !== active && <div>Sleeping to free memory: click to wake it</div>}
              {pinnedSet.has(cardTab) && <div>Pinned</div>}
            </div>
          )}
          {native && <div className="mt-1.5 text-[10.5px] text-ink-4">{(() => { const i = shown.indexOf(cardTab); const n = i < 0 ? 0 : i < 8 ? i + 1 : i === shown.length - 1 ? 9 : 0; /* Ctrl+9 is the last tab */ return n ? `Ctrl+${n} comes here · ` : ""; })()}Delete or middle-click closes · drag off for its own window · right-click for more</div>}
        </div>
</Portal>
      )}
      {menu && <PopMenu at={menu.at} label={`${nameOf(menu.tab)} tab`} items={menuItems(menu.tab)} onClose={() => setMenu(null)} />}
      {plusAt && <PopMenu at={plusAt} label="Open a tab" items={plusItems()} onClose={() => setPlusAt(null)} />}
      {search && (
        <TabSearch
          nameOf={nameOf}
          at={search}
          layout={layout}
          here={label}
          active={active}
          onPick={(t) => {
            closeSearch();
            onSelect(t);
          }}
          onReopen={(i) => {
            closeSearch();
            void shell.reopenClosed(i).catch(() => undefined);
          }}
          onClose={closeSearch}
        />
      )}
    </div>
  );

  function isBusy(t: TabId) {
    return !!busy?.has(t);
  }
}

/** Search every open tab (all windows): type to filter, ↑↓, Enter goes there. */
function TabSearch({ at, layout, here, active, nameOf, onPick, onReopen, onClose }: { onReopen: (index: number) => void; nameOf: (t: TabId) => string; at: { x: number; y: number }; layout: ShellLayout; here: string; active: TabId; onPick: (t: TabId) => void; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [pick, setPick] = useState(0);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const all = layout.windows.flatMap((win) => win.tabs.map((t) => ({ t, win })));
  const list = all.filter(({ t }) => {
    const s = q.trim().toLowerCase();
    if (!s) return true;
    return nameOf(t).toLowerCase().includes(s) || tabAddress(t, layout).toLowerCase().includes(s);
  });
  // Recently closed tabs (newest first) follow the open ones: Enter on one brings it back with its history (Ctrl+Shift+T takes the same list).
  const [closedAll, setClosedAll] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    void shell.closedList().then((l) => alive && setClosedAll(l), () => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const closed = closedAll
    .map((address, index) => ({ address, index, name: pageTitle(address) }))
    .filter((c) => {
      const s = q.trim().toLowerCase();
      return !s || c.name.toLowerCase().includes(s) || c.address.toLowerCase().includes(s);
    })
    .slice(0, 8);
  const total = list.length + closed.length;
  useEffect(() => setPick(0), [q]);
  useFitInWindow(boxRef, true);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, [onClose]);
  return (
    <Portal>
<div
      ref={boxRef}
      className="no-drag fixed z-[1000] w-[300px] overflow-hidden rounded-xl border border-line bg-surface-2 shadow-2xl"
      style={{ left: Math.min(at.x, window.innerWidth - 308), top: at.y }}
      role="dialog"
      aria-label="Search tabs"
      data-testid="tab-search"
    >
      <div className="flex items-center border-b border-line pr-1.5">
      <input
        autoFocus
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search tabs"
        spellCheck={false}
        className="h-9 min-w-0 flex-1 bg-transparent px-3 text-[12.5px] text-ink outline-none placeholder:text-ink-4"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (total) setPick((i) => (i + (e.key === "ArrowDown" ? 1 : total - 1)) % total);
          } else if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            const it = list[pick];
            if (it) onPick(it.t);
            else if (closed[pick - list.length]) onReopen(closed[pick - list.length].index);
          }
        }}
      />
      <CloseX onClick={onClose} />
      </div>
      <div className="max-h-[360px] overflow-y-auto py-1">
        {list.length === 0 && closed.length === 0 && <div className="px-3 py-2 text-[12px] text-ink-4">No open tab matches</div>}
        {list.map(({ t, win }, i) => (
          <button
            key={t}
            type="button"
            onMouseEnter={() => setPick(i)}
            onClick={() => onPick(t)}
            className={cn("flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[12.5px]", i === pick ? "bg-accent/12 text-ink" : "text-ink-2")}
          >
            <TabIcon kind={tabIcon(t, layout)} className="h-3.5 w-3.5 shrink-0 text-ink-4" />
            <span className={cn("min-w-0 flex-1 truncate", t === active && win.label === here && "font-semibold")}>{nameOf(t)}</span>
            {win.label !== here && <span className="shrink-0 text-[10.5px] text-ink-4">{win.label === MAIN ? "Main window" : "Other window"}</span>}
          </button>
        ))}
        {closed.length > 0 && (
          <div className="px-3 pb-0.5 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-ink-4" data-testid="tab-search-closed-head">
            Recently closed
          </div>
        )}
        {closed.map((c, j) => {
          const i = list.length + j;
          return (
            <button
              key={c.index}
              type="button"
              data-testid="tab-search-closed"
              onMouseEnter={() => setPick(i)}
              onClick={() => onReopen(c.index)}
              title={c.address}
              className={cn("flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[12.5px]", i === pick ? "bg-accent/12 text-ink" : "text-ink-2")}
            >
              <TabIcon kind={pageIcon(c.address)} className="h-3.5 w-3.5 shrink-0 text-ink-4" />
              <span className="min-w-0 flex-1 truncate">{c.name}</span>
              <span className="shrink-0 text-[10.5px] text-ink-4">Reopen</span>
            </button>
          );
        })}
      </div>
    </div>
</Portal>
  );
}
