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
import { usePopupLayer } from "./Popup";
import { LAYER, type LayerName } from "../lib/layers";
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
  /** Where it sits in the one layer order (src/lib/layers.tsx): a menu or list is `popup` (over a dialog), a panel hung from a bar button is `panel` (under a dialog). */
  layer?: LayerName;
  role?: string;
  label?: string;
  testid?: string;
  popRef?: RefObject<HTMLDivElement | null>;
  onMouseDown?: (e: React.MouseEvent) => void;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  id?: string;
  /** Ends the popup on Esc (a menu or dialog; without it Esc is sent to the popup's own onKeyDown, then counts as a press outside). */
  onClose?: () => void;
  /** A menu or panel (not a suggestion list): on the Esc stack; one Esc calls this and focus returns to the opener with no ring (T33). */
  onEsc?: () => void;
}

/** The key a menu or dialog ends with, sent to its own handler (not a label). */
const END_KEY = "Escape";
const GAP = 6;
const EDGE = 8;

export default function FloatPop(p: Props) {
  const own = useRef<HTMLDivElement | null>(null);
  const ref = p.popRef ?? own;
  usePopupLayer(() => p.onEsc?.(), ref, !!p.onEsc, { capture: true });
  // A menu or panel takes focus when it is shown (a click on its opener leaves focus outside, where Esc would never reach it).
  useLayoutEffect(() => {
    if (!p.onEsc) return;
    const id = requestAnimationFrame(() => {
      const el = ref.current;
      if (!el || el.contains(document.activeElement)) return;
      (el.querySelector<HTMLElement>("[data-autofocus]:not(:disabled), button:not(:disabled), input:not(:disabled)") ?? el).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [!!p.onEsc]); // eslint-disable-line react-hooks/exhaustive-deps
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden", left: 0, top: 0 });
  // A menu or dialog is an Esc layer (card app-keys-after-click T8, T12): Esc closes it with the focus anywhere (a click leaves the focus on its opener), and the focus goes back there.
  // The popup ends itself through the Esc its own onKeyDown already handles, so every member of this component gets it without a change.
  usePopupLayer(
    () => {
      if (p.onClose) return p.onClose();
      ref.current?.dispatchEvent(Object.assign(new KeyboardEvent("keydown", { key: END_KEY, bubbles: true, cancelable: true }), { layerEnd: true }));
      // A popup with no Esc of its own (the search menus) closes as it does on a press outside it.
      requestAnimationFrame(() => ref.current?.isConnected && document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    },
    ref,
    // A popup with its own onEsc is already on the Esc stack above (one layer each, so one Esc never ends two).
    (p.role === "menu" || p.role === "dialog") && !p.onEsc,
    { capture: true, anywhere: true },
  );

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
      tabIndex={p.onEsc ? -1 : undefined}
      data-popup-layer={p.onEsc ? "" : undefined}
      onMouseDown={p.onMouseDown}
      onKeyDown={p.onKeyDown}
      style={{ position: "fixed", zIndex: LAYER[p.layer ?? "popup"], ...style }}
      data-viewer-ui=""
      className={cn(POP_CLASS, "overflow-y-auto overscroll-contain py-1 text-[12.5px]", p.className)}
    >
      {p.children}
    </div>,
    document.body,
  );
}
