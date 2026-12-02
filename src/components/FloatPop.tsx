/**
 * A popup that floats over everything (address suggestions, folder lists,
 * search options): drawn at the top of the page (a portal), so no bar or
 * list layer can cover it, in its own solid colour with a strong border and
 * shadow, a small gap from what opened it, inside the window on every side
 * (below the anchor when it fits, else above; never wider than the window).
 *
 * User, 2026-12-01: "the path opens its suggestion or something under it
 * which blends in the other ui and stuff weirdly. unacceptable. same with
 * search bar."
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "../utils/cn";

/** The look every floating popup shares (also for the ones drawn without this component). */
export const POP_CLASS =
  "rounded-xl border border-pop-line bg-pop text-ink shadow-[0_22px_50px_-12px_rgba(0,0,0,0.55),0_6px_16px_-6px_rgba(0,0,0,0.35)] ring-1 ring-black/10";

interface Props {
  /** What it hangs from (re-measured on scroll and resize). */
  anchor: RefObject<HTMLElement | null> | (() => DOMRect | null);
  children: ReactNode;
  /** At least the anchor's width (default), or a fixed width. */
  width?: number | "anchor";
  minWidth?: number;
  maxWidth?: number;
  /** Line up with the anchor's left (default) or right edge. */
  align?: "left" | "right";
  className?: string;
  role?: string;
  label?: string;
  testid?: string;
  popRef?: RefObject<HTMLDivElement | null>;
  onMouseDown?: (e: React.MouseEvent) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  id?: string;
}

const GAP = 6;
const EDGE = 8;

export default function FloatPop(p: Props) {
  const own = useRef<HTMLDivElement | null>(null);
  const ref = p.popRef ?? own;
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden", left: 0, top: 0 });

  useLayoutEffect(() => {
    const place = () => {
      const r = typeof p.anchor === "function" ? p.anchor() : (p.anchor.current?.getBoundingClientRect() ?? null);
      const el = ref.current;
      if (!r || !el) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const want = p.width === undefined || p.width === "anchor" ? Math.max(r.width, p.minWidth ?? 0) : p.width;
      const w = Math.min(Math.max(want, p.minWidth ?? 0), p.maxWidth ?? Infinity, vw - EDGE * 2);
      let left = p.align === "right" ? r.right - w : r.left;
      left = Math.max(EDGE, Math.min(left, vw - EDGE - w));
      const below = vh - r.bottom - GAP - EDGE;
      const above = r.top - GAP - EDGE;
      const natural = el.scrollHeight;
      const down = below >= Math.min(natural, 240) || below >= above;
      const maxH = Math.max(80, down ? below : above);
      const h = Math.min(natural, maxH);
      const next: CSSProperties = { left: Math.round(left), top: Math.round(down ? r.bottom + GAP : r.top - GAP - h), width: Math.round(w), maxHeight: Math.round(maxH), visibility: "visible" };
      // Only a real move re-renders (this runs after every render).
      setStyle((cur) => (cur.left === next.left && cur.top === next.top && cur.width === next.width && cur.maxHeight === next.maxHeight && cur.visibility === "visible" ? cur : next));
    };
    place();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    if (ref.current) ro?.observe(ref.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
    // Re-placed whenever what it shows changes.
  });

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      ref={ref}
      id={p.id}
      role={p.role}
      aria-label={p.label}
      data-testid={p.testid}
      data-floatpop=""
      onMouseDown={p.onMouseDown}
      onKeyDown={p.onKeyDown}
      style={{ position: "fixed", zIndex: 1000, ...style }}
      className={cn(POP_CLASS, "overflow-y-auto overscroll-contain py-1 text-[12.5px]", p.className)}
    >
      {p.children}
    </div>,
    document.body,
  );
}
