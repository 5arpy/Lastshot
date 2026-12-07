import { useEffect, useRef } from "react";
import { usePopupLayer } from "./Popup";
import { attachDismiss, openerNow, useFitInWindow } from "../lib/popupDismiss";
import { cn } from "../utils/cn";
import { Portal } from "../lib/layers";

/** Small pieces of the Clips explorer's chrome: icons and the drop-down menu. */

const PATHS: Record<string, string> = {
  back: "M19 12H5m6-6-6 6 6 6",
  forward: "M5 12h14m-6-6 6 6-6 6",
  up: "M12 19V5m-6 6 6-6 6 6",
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6",
  search: "M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zm9 2-4-4",
  newfolder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10.5v5m-2.5-2.5h5",
  cut: "M7 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zm0 9a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM6.5 9l12.5 9M6.5 15 19 6",
  copy: "M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  paste: "M9 4h6v3H9zM15 5.5h2.5a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V6.5a1 1 0 0 1 1-1H9",
  rename: "M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17zM14.5 7.5l3 3",
  share: "M12 15V4m0 0L8 8m4-4 4 4M5 13v6a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6",
  trash: "M4 7h16M10 11v6m4-6v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3",
  sort: "M7 4v16m0 0-3-3m3 3 3-3M17 20V4m0 0-3 3m3-3 3 3",
  view: "M3 5h7v7H3zM14 5h7v7h-7zM3 15h7v5H3zM14 15h7v5h-7z",
  filter: "M4 5h16l-6 8v6l-4-2v-4z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  pane: "M3 5h18v14H3zM15 5v14",
  nav: "M3 5h18v14H3zM9 5v14",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  details: "M4 6h16M4 12h16M4 18h16",
  undo: "M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
  redo: "M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3",
  history: "M6 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4M6 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4M18 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4M6 8v8M6 12h10",
  close: "M6 6l12 12M18 6 6 18",
  check: "m5 12 5 5 9-10",
  chevron: "m6 9 6 6 6-6",
};

export function Ic({ name, className }: { name: keyof typeof PATHS | string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("h-4 w-4 shrink-0", className)} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name] ?? ""} />
    </svg>
  );
}

export type DropItem = { title?: string; label: string; key?: string; run: (ev?: { shiftKey: boolean }) => void; off?: boolean; check?: boolean; danger?: boolean } | "-";

/** A menu under a button or at the pointer: arrows move, Enter picks, Esc and an outside click close it. */
export function DropMenu({ x, y, items, onClose, width = 224, label }: { x: number; y: number; items: DropItem[]; onClose: (refocus: boolean) => void; width?: number; label?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const opener = useRef<Element | null>(openerNow());
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // On the Esc stack as ONE layer (two registrations counted it twice: G-esc stack 0 -> 2): one Esc closes it, focus goes back to the opener with no ring (T33).
  usePopupLayer(() => closeRef.current(false), ref, true, { capture: true });
  useEffect(() => attachDismiss({ close: () => onClose(false), opener: opener.current }), [onClose]);
  useFitInWindow(ref, true);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    const btns = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") onClose(true);
    else if (e.key === "ArrowDown") btns[(i + 1) % btns.length]?.focus();
    else if (e.key === "ArrowUp") btns[(i - 1 + btns.length) % btns.length]?.focus();
    else if (e.key === "Home") btns[0]?.focus();
    else if (e.key === "End") btns[btns.length - 1]?.focus();
    else if (e.key === "Tab") onClose(true);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <Portal>
<div
      ref={ref}
      role="menu"
      aria-label={label}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={onKey}
      style={{ left: x, top: y, width }}
      className="fixed z-[1000] max-h-[80vh] overflow-y-auto rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl"
    >
      {items.map((m, i) =>
        m === "-" ? (
          <div key={i} className="my-1 h-px bg-line" />
        ) : (
          <button
            key={i}
            type="button"
            role={m.check === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={m.check}
            disabled={m.off}
            title={m.title}
            onClick={(e) => {
              onClose(true);
              m.run({ shiftKey: e.shiftKey });
            }}
            className={cn("flex w-full items-center justify-between px-3 py-1.5 text-left outline-none hover:bg-surface-3 focus:bg-surface-3 disabled:opacity-35", m.danger ? "text-danger" : "text-ink")}
          >
            <span className="flex items-center">
              {m.check !== undefined && <span className="inline-block w-4 text-accent-fg">{m.check ? "✓" : ""}</span>}
              {m.label}
            </span>
            {m.key && <span className="ml-3 font-mono text-[10px] text-ink-3">{m.key}</span>}
          </button>
        ),
      )}
    </div>
</Portal>
  );
}

/** Filter | Find, the one switch beside every file box: filter this list in place, or find files below its folders (Ctrl+F in the box flips it). */
export function FilterFindSwitch({ find, onFlip, findTip, filterTip, className }: { find: boolean; onFlip: () => void; findTip: string; filterTip: string; className?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={find}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onFlip}
      title={find ? `${findTip}. Click or Ctrl+F to only filter this list` : `${filterTip}. Click or Ctrl+F to find files too`}
      data-testid="search-mode"
      className={cn("flex h-5 shrink-0 overflow-hidden rounded border border-line text-[10.5px] font-medium", className)}
    >
      <span className={cn("px-1.5 leading-[18px]", !find ? "bg-accent/20 text-accent-fg" : "text-ink-4")}>Filter</span>
      <span className={cn("px-1.5 leading-[18px]", find ? "bg-accent/20 text-accent-fg" : "text-ink-4")}>Find</span>
    </button>
  );
}
