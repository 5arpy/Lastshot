/**
 * The viewer's full menu: every control and its key, in labelled sections, so nothing
 * lives only on a keyboard shortcut. Opens above (or below) a button, in columns when
 * there is room, scrolls when there is not. Arrows move, Enter runs, Esc closes.
 */
import { useEffect, useRef } from "react";
import { usePopupLayer } from "../components/Popup";
import { cn } from "../utils/cn";
import { attachDismiss, useFitInWindow } from "../lib/popupDismiss";
import { Portal } from "../lib/layers";

export interface MenuRow {
  label: string;
  /** The key shown on the right (already formatted, e.g. "Ctrl+O"). */
  key?: string;
  /** Shown with a check mark (a toggle that is on). */
  on?: boolean;
  off?: boolean;
  /** Left out of the menu: a row that can never apply to this file (video-only rows on a picture). */
  hide?: boolean;
  danger?: boolean;
  run: () => void;
}
export interface MenuSection {
  title: string;
  rows: MenuRow[];
}

export default function ControlsMenu({
  anchor,
  sections,
  onClose,
  label,
  below = false,
}: {
  /** The button's box: the menu lines up with its right edge, above it (or below). */
  anchor: { right: number; top: number; bottom: number };
  sections: MenuSection[];
  onClose: () => void;
  label: string;
  below?: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const back = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    back.current = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    // A second click on the button that opened it only closes it (lib/popupDismiss).
    const off = attachDismiss({ close: () => closeRef.current(), inside: (t) => !!ref.current?.contains(t as Node) });
    return () => {
      off();
      back.current?.focus?.({ preventScroll: true });
    };
  }, []);
  useFitInWindow(ref);
  // Esc is the stack's (one layer per press, from anywhere while this is the top one); the focus goes back through `back` below.
  usePopupLayer(onClose, ref, true, { anywhere: true, restore: false });
  const onKey = (e: React.KeyboardEvent) => {
    const list = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Tab") onClose();
    else if (e.key === "ArrowDown") list[(i + 1) % list.length]?.focus();
    else if (e.key === "ArrowUp") list[(i - 1 + list.length) % list.length]?.focus();
    else if (e.key === "Home") list[0]?.focus();
    else if (e.key === "End") list[list.length - 1]?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const W = Math.min(window.innerWidth - 16, 600);
  const left = Math.max(8, Math.min(anchor.right - W, window.innerWidth - W - 8));
  // Two columns when there is room; sections go to the shorter column, in order.
  const colCount = W >= 520 ? 2 : 1;
  const cols: MenuSection[][] = Array.from({ length: colCount }, () => []);
  const heights = new Array(colCount).fill(0);
  for (const s of sections) {
    const k = heights.indexOf(Math.min(...heights));
    cols[k].push(s);
    heights[k] += s.rows.length + 2;
  }
  const style: React.CSSProperties = below
    ? { left, width: W, top: anchor.bottom + 6, maxHeight: window.innerHeight - anchor.bottom - 14 }
    : { left, width: W, bottom: window.innerHeight - anchor.top + 6, maxHeight: anchor.top - 14 };
  return (
    <Portal>
<div
      ref={ref}
      role="menu"
      aria-label={label}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKey}
      style={{ ...style, gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
      className="fixed z-[1000] overflow-y-auto rounded-lg border border-line-3 bg-surface-2 p-1.5 text-[12px] shadow-xl grid items-start gap-x-1.5"
      data-testid="viewer-controls-menu"
    >
      {cols.map((col, ci) => (
        <div key={ci} className="min-w-0">
      {col.map((s) => (
        <div key={s.title} className="mb-1.5">
          <div className="px-2.5 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wide text-ink-4">{s.title}</div>
          {s.rows.map((r, i) => (
            <button
              key={i}
              type="button"
              role="menuitem"
              disabled={r.off}
              onClick={() => {
                onClose();
                r.run();
              }}
              className={cn(
                "flex w-full items-center justify-between gap-3 rounded px-2.5 py-1 text-left outline-none hover:bg-surface-3 focus:bg-surface-3 disabled:opacity-35",
                r.danger ? "text-danger" : "text-ink",
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                <span className={cn("w-3 shrink-0 text-[11px] text-accent-fg", !r.on && "opacity-0")}>✓</span>
                <span className="truncate">{r.label}</span>
              </span>
              {r.key && <span className="shrink-0 font-mono text-[10px] text-ink-3">{r.key}</span>}
            </button>
          ))}
        </div>
      ))}
        </div>
      ))}
    </div>
</Portal>
  );
}
