import { useEffect, useRef } from "react";
import { setFieldValue } from "../lib/hubMouse";
import { cn } from "../utils/cn";

/**
 * A dropdown's list, drawn by the page, for the hub's mouse over a game: the
 * native list of a <select> needs the focus (the game would lose it), so a
 * click on one opens this instead, under it, with every choice. A click on a
 * choice sets it as the native list would; a press anywhere else or Esc (the
 * hub's own key) closes it. It is a listbox, so the hub's area includes it and
 * a press on it never reaches the game.
 */
export default function HubSelectList({ el, onClose }: { el: HTMLSelectElement; onClose: () => void }) {
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const away = (e: Event) => {
      if (box.current && e.target instanceof Node && box.current.contains(e.target)) return;
      onClose();
    };
    const esc = () => onClose();
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("lastshot-hub-esc", esc);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      window.removeEventListener("lastshot-hub-esc", esc);
    };
  }, [onClose]);
  const r = el.getBoundingClientRect();
  const below = window.innerHeight - r.bottom;
  const up = below < 180 && r.top > below;
  const opts = Array.from(el.options);
  return (
    <div
      ref={box}
      role="listbox"
      data-esc-layer=""
      data-testid="hub-select-list"
      className="fixed z-[190] max-h-[260px] overflow-y-auto rounded-md border border-white/15 bg-[#1c1e25] p-1 text-[12px] text-white shadow-2xl"
      style={{ left: r.left, minWidth: Math.max(140, r.width), ...(up ? { bottom: window.innerHeight - r.top + 2 } : { top: r.bottom + 2 }) }}
    >
      {opts.map((o, i) => (
        <div
          key={`${o.value}-${i}`}
          role="option"
          aria-selected={i === el.selectedIndex}
          aria-disabled={o.disabled || undefined}
          className={cn("cursor-default truncate rounded px-2 py-1", i === el.selectedIndex ? "bg-[#5d72db]/40" : "", o.disabled && "opacity-40")}
          onClick={() => {
            if (o.disabled) return;
            if (i !== el.selectedIndex) setFieldValue(el, o.value);
            onClose();
          }}
        >
          {o.text}
        </div>
      ))}
    </div>
  );
}
