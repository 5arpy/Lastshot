import { useEffect, useRef } from "react";
import { usePopupLayer } from "./Popup";
import { useMenuKeys } from "../lib/menuKeys";
import { attachDismiss, openerNow, useFitInWindow } from "../lib/popupDismiss";
import { cn } from "../utils/cn";

/** One menu row; "-" is a divider. */
export type PopMenuItem = { label: string; key?: string; run: (ev?: { shiftKey: boolean }) => void; off?: boolean; danger?: boolean } | "-";

/**
 * A small right-click / keyboard menu: opens at a point, arrows and
 * Home/End move, Enter runs, Escape / Tab / a click outside close it, and
 * focus goes back where it was (keys: lib/menuKeys.ts, shared with the editor menu).
 */
export default function PopMenu({
  at,
  items,
  onClose,
  label,
}: {
  at: { x: number; y: number };
  items: PopMenuItem[];
  onClose: () => void;
  label?: string;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Esc (one stack, capture phase so the page behind never sees it) and the focus return.
  usePopupLayer(onClose, ref, true, { capture: true });
  const menuKeys = useMenuKeys(ref, onClose);
  // Closes on an outside press, and a press on the control that opened it only closes (no re-open).
  const opener = useRef<Element | null>(openerNow());
  useEffect(() => attachDismiss({ close: () => closeRef.current(), opener: opener.current }), []);
  // Fully inside the window, measured (not guessed from the row count).
  useFitInWindow(ref, true);
  const onKey = menuKeys;
  return (
    <div
      ref={ref}
      role="menu"
      data-popup-layer=""
      aria-label={label}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKey}
      style={{
        left: at.x,
        top: at.y,
        maxHeight: window.innerHeight - 12,
      }}
      className="fixed z-[80] w-64 overflow-y-auto rounded-lg border border-line-3 bg-surface-2 py-1 text-[12px] shadow-xl"
    >
      {items.map((m, i) =>
        m === "-" ? (
          <div key={i} className="my-1 h-px bg-line" />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            disabled={m.off}
            onClick={(e) => {
              onClose();
              m.run({ shiftKey: e.shiftKey });
            }}
            className={cn(
              "flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left outline-none hover:bg-surface-3 focus:bg-surface-3 disabled:opacity-35",
              m.danger ? "text-danger" : "text-ink",
            )}
          >
            <span className="truncate">{m.label}</span>
            {m.key && <span className="shrink-0 font-mono text-[10px] text-ink-3">{m.key}</span>}
          </button>
        ),
      )}
    </div>
  );
}
