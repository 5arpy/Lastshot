import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePopupLayer } from "./Popup";
import { useMenuKeys } from "../lib/menuKeys";
import { attachDismiss, openerNow, useFitInWindow } from "../lib/popupDismiss";
import { cn } from "../utils/cn";
import { Portal, Z } from "../lib/layers";

type Leaf = {
  label: string;
  key?: string;
  run: (ev?: { shiftKey: boolean }) => void;
  off?: boolean;
  danger?: boolean;
  /** The tooltip: what it does, or why it is off. */
  title?: string;
  /** A tick row (true = ticked, false = not): a checkbox in the menu. */
  check?: boolean;
  sub?: undefined;
};
type Branch = { label: string; sub: PopMenuItem[]; off?: boolean; title?: string };
/** One menu row; "-" is a divider; a row with `sub` opens a panel at its side (hover, click, Enter or Right arrow). */
export type PopMenuItem = Leaf | Branch | "-";

const ROW = "flex w-full items-center justify-between gap-3 px-3 py-[3px] text-left outline-none hover:bg-surface-3 focus:bg-surface-3 disabled:opacity-35";
const ITEM = '[role="menuitem"]:not(:disabled),[role="menuitemcheckbox"]:not(:disabled)';

/** A list where some rows have a tick keeps one column for it: the rows without a tick are indented by the same width (C7). */
const hasTick = (list: PopMenuItem[]) => list.some((m) => m !== "-" && !m.sub && (m as Leaf).check !== undefined);

function Row({ m, close, tick }: { m: Leaf; close: () => void; tick?: boolean }) {
  return (
    <button
      type="button"
      role={m.check === undefined ? "menuitem" : "menuitemcheckbox"}
      aria-checked={m.check}
      disabled={m.off}
      title={m.title}
      onClick={(e) => {
        close();
        m.run({ shiftKey: e.shiftKey });
      }}
      className={cn(ROW, m.danger ? "text-danger" : "text-ink")}
    >
      <span className="truncate">
        {m.check !== undefined ? <span className="inline-block w-4">{m.check ? "✓" : ""}</span> : tick ? <span className="inline-block w-4" aria-hidden="true" /> : null}
        {m.label}
      </span>
      {m.key && <span className="shrink-0 font-mono text-[10px] text-ink-3">{m.key}</span>}
    </button>
  );
}

/**
 * The one right-click / keyboard menu (user, 2026-12-01: "right click menu is
 * too tall ... menus inside it that open another panel to the side"). Opens at
 * a point and always stays on screen (shifted, never cut off). Rows with `sub`
 * open a panel at the side: after a short hover (so a diagonal move toward the
 * panel does not close it), on click, Enter or the Right arrow; Left or Esc
 * closes just that panel. Up/Down/Home/End move, Enter runs, Esc / Tab / an
 * outside click close, and focus returns where it was (lib/menuKeys.ts).
 */
export default function PopMenu({ at, items, onClose, label, above, openFirst }: { at: { x: number; y: number }; items: PopMenuItem[]; onClose: () => void; label?: string; /** Sit above this y (a menu that opens upward from a bar button). */ above?: number; /** Start with the first side panel open. */ openFirst?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [open, setOpen] = useState<number | null>(() => (openFirst ? items.findIndex((m) => m !== "-" && !!m.sub) : null) ?? null);
  // findIndex gives -1 when there is none
  useEffect(() => void (openRef.current === -1 && setOpen(null)), []);
  const openRef = useRef(open);
  openRef.current = open;
  const [scroll, setScroll] = useState(false);
  const hasSub = items.some((m) => m !== "-" && m.sub);
  const timer = useRef<number | undefined>(undefined);
  const cancel = useCallback(() => window.clearTimeout(timer.current), []);
  const later = useCallback((ms: number, f: () => void) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(f, ms);
  }, []);
  useEffect(() => cancel, [cancel]);
  // Esc closes one level (the side panel first), then the menu; focus returns (usePopupLayer).
  const escape = useCallback(() => {
    const k = openRef.current;
    if (k !== null) {
      setOpen(null);
      ref.current?.querySelector<HTMLElement>(`[data-menu-row="${k}"]`)?.focus({ preventScroll: true });
    } else closeRef.current();
  }, []);
  usePopupLayer(escape, ref, true, { capture: true });
  const menuKeys = useMenuKeys(ref, onClose, () => setOpen(null));
  // Closes on an outside press, and a press on the control that opened it only closes (no re-open).
  const opener = useRef<Element | null>(openerNow());
  // Opened with the mouse: the first row has focus but no ring (it would look selected) until a key is pressed.
  const [byMouse, setByMouse] = useState(() => opener.current !== null);
  useEffect(() => attachDismiss({ close: () => closeRef.current(), opener: opener.current }), []);
  // Fully inside the window, measured (not guessed from the row count).
  useFitInWindow(ref, true);
  // A menu with side panels cannot clip them, so it scrolls only when the window is shorter than the menu itself.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && hasSub) setScroll(el.scrollHeight > window.innerHeight - 12);
  }, [hasSub, items.length]);
  return (
<Portal>
    <div
      ref={ref}
      role="menu"
      data-popup-layer=""
      aria-label={label}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      data-by-mouse={byMouse ? "" : undefined}
      onKeyDown={(e) => {
        if (byMouse && e.key !== "Shift" && e.key !== "Control") setByMouse(false);
        menuKeys(e);
      }}
      style={above !== undefined ? { left: at.x, bottom: window.innerHeight - above, maxHeight: above - 8 } : { left: at.x, top: at.y, maxHeight: window.innerHeight - 12 }}
      className={cn("fixed w-max min-w-[16rem] max-w-[min(28rem,calc(100vw-16px))] rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl", Z.popup, (!hasSub || scroll) && "overflow-y-auto")}
    >
      {items.map((m, i) =>
        m === "-" ? (
          <div key={i} className="my-1 h-px bg-line" />
        ) : m.sub ? (
          <SubRow key={i} k={i} m={m} open={open === i} setOpen={setOpen} later={later} cancel={cancel} close={onClose} />
        ) : (
          <div key={i} onMouseEnter={() => openRef.current !== null && later(260, () => setOpen(null))}>
            <Row m={m} close={onClose} tick={hasTick(items)} />
          </div>
        ),
      )}
    </div>
    </Portal>
  );
}

function SubRow({ k, m, open, setOpen, later, cancel, close }: { k: number; m: Branch; open: boolean; setOpen: (n: number | null) => void; later: (ms: number, f: () => void) => void; cancel: () => void; close: () => void }) {
  const panel = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<{ left: boolean; dy: number; maxH: number | null }>({ left: false, dy: 0, maxH: null });
  // The panel opens at the right of its row; near the right edge it flips to the left, near the bottom it slides up, and a panel taller than the window scrolls.
  useLayoutEffect(() => {
    const el = panel.current;
    if (!open || !el) {
      setPlace({ left: false, dy: 0, maxH: null });
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    el.style.top = "-5px";
    const r = el.getBoundingClientRect();
    const row = el.parentElement!.getBoundingClientRect();
    const left = r.right > vw - 6 && row.left + 2 - r.width > 6;
    const maxH = r.height > vh - 12 ? vh - 12 : null;
    const h = maxH ?? r.height;
    let top = r.top;
    if (top + h > vh - 6) top = vh - 6 - h;
    if (top < 6) top = 6;
    setPlace({ left, dy: top - r.top, maxH });
  }, [open]);
  return (
    <div className="relative" onMouseEnter={() => (cancel(), open ? undefined : later(110, () => setOpen(k)))} onMouseLeave={() => !open && cancel()}>
      <button
        type="button"
        role="menuitem"
        data-menu-row={k}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={m.off}
        title={m.title}
        onClick={(e) => {
          cancel();
          setOpen(k);
          // From the keyboard (Enter / Space) the first row of the panel takes focus.
          if (e.detail === 0) requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>(ITEM)?.focus({ preventScroll: true }));
        }}
        className={cn(ROW, "text-ink", open && "bg-surface-3")}
      >
        <span className="truncate">{m.label}</span>
        <span className="shrink-0 text-ink-3">›</span>
      </button>
      {open && (
        <div
          ref={panel}
          role="menu"
          data-submenu=""
          aria-label={m.label}
          onMouseEnter={cancel}
          style={{ top: -5 + place.dy, ...(place.left ? { right: "calc(100% - 2px)" } : { left: "calc(100% - 2px)" }), maxHeight: place.maxH ?? undefined }}
          className={cn("absolute z-10 w-72 rounded-lg border border-line-3 bg-surface-2 py-1 shadow-xl", place.maxH && "overflow-y-auto")}
        >
          {(() => { const ticks = hasTick(m.sub); return m.sub.map((s, j) => (s === "-" ? <div key={j} className="my-1 h-px bg-line" /> : s.sub ? null : <Row key={j} m={s} close={close} tick={ticks} />)); })()}
        </div>
      )}
    </div>
  );
}
