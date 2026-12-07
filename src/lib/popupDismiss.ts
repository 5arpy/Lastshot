/**
 * How a popup menu closes, for every menu in the app (user, 2026-11-29:
 * "buttons that open a popup menu should close it on 2nd click"; NOTES: "a
 * second right-click closes the menu").
 *
 * A menu that closes on any outside mouse-down used to be opened again by the
 * very click that closed it: the press on its own button closed the menu, then
 * the click on that button opened it. Now the press that closes a menu, when it
 * lands on the control (or the row) that opened it, also swallows the click or
 * right-click that follows, so the second click only closes. A press on any
 * other control closes the menu and works as usual (Chrome, Explorer).
 *
 * And {@link fitInWindow}: every popup stays fully inside the window (all four
 * edges, taller than the window = scrolls), whatever the interface size.
 */
import { useLayoutEffect } from "react";

type Pressed = { el: Element | null; at: number };
let last: Pressed = { el: null, at: 0 };
let lastKeyAt = 0;
let installed = false;

/** The press that opened a menu is noted before any menu exists (one capture listener, added on first use). */
function install(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("pointerdown", (e) => (last = { el: e.target instanceof Element ? e.target : null, at: Date.now() }), true);
  window.addEventListener("keydown", () => (lastKeyAt = Date.now()), true);
}
if (typeof window !== "undefined") install();

/** The control or row that was pressed just before a menu opened (null when it was opened by keyboard or a script). */
export function openerNow(now = Date.now()): Element | null {
  install();
  if (!last.el || now - last.at > 1500 || lastKeyAt > last.at) return null;
  return last.el;
}

const INTERACTIVE = 'button,[role="tab"],[role="menuitem"],[role="option"],a,summary,[data-row],[data-menu-opener]';

type Like = { closest?: (s: string) => Element | null; contains?: (n: unknown) => boolean };

/** Is `target` the opener itself, inside it, or the same button / tab / row? */
export function sameOpener(opener: Element | null, target: EventTarget | null): boolean {
  if (!opener || !target) return false;
  const t = target as unknown as Like;
  const o = opener as unknown as Like;
  if (opener === (target as unknown) || o.contains?.(target)) return true;
  const a = o.closest?.(INTERACTIVE);
  const b = t.closest?.(INTERACTIVE);
  return !!a && a === b;
}

/**
 * Swallows the click (or right-click) that completes the press which closed the menu, and only that one: it
 * must land on the opener (or its row), within 700 ms, with no other press in between. Any other click passes.
 */
function swallowNext(type: "click" | "contextmenu", opener: Element | null, press: "mousedown" | "pointerdown" = "mousedown"): void {
  const stop = (e: Event) => {
    if (sameOpener(opener, e.target)) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
    off();
  };
  const timer = window.setTimeout(() => off(), 700);
  function off() {
    window.clearTimeout(timer);
    window.removeEventListener(type, stop, true);
    window.removeEventListener(press, off, true);
  }
  window.addEventListener(type, stop, true);
  // A new press starts something else: nothing is left to swallow.
  window.addEventListener(press, off, true);
}
/**
 * Close on an outside press, on the window losing focus and on a resize.
 * `inside` says which presses belong to the menu (default: none, the menu
 * stops its own mouse-downs). Returns the remover.
 */
export function attachDismiss(opts: { close: () => void; opener?: Element | null; inside?: (target: EventTarget | null) => boolean; onResize?: boolean; press?: "mousedown" | "pointerdown" }): () => void {
  // press "pointerdown" (heard first, in the capture phase) for screens whose own handlers cancel pointerdown, which suppresses the mousedown after it.
  const cap = opts.press === "pointerdown";
  const { close, opener = openerNow(), inside, onResize = true, press = "mousedown" } = opts;
  const down = (e: MouseEvent | PointerEvent) => {
    if (inside?.(e.target)) return;
    close();
    if (sameOpener(opener, e.target)) swallowNext(e.button === 2 ? "contextmenu" : "click", opener, press);
  };
  const quit = () => close();
  window.addEventListener(press, down, cap);
  window.addEventListener("blur", quit);
  if (onResize) window.addEventListener("resize", quit);
  return () => {
    window.removeEventListener(press, down, cap);
    window.removeEventListener("blur", quit);
    if (onResize) window.removeEventListener("resize", quit);
  };
}

/** Pure part of {@link fitInWindow}: how far a box has to move so it sits inside the window, and its max height. */
export function fitOffsets(r: { left: number; top: number; right: number; bottom: number }, vw: number, vh: number, margin = 6): { dx: number; dy: number; maxH: number | null } {
  const maxH = r.bottom - r.top > vh - 2 * margin ? vh - 2 * margin : null;
  const h = maxH ?? r.bottom - r.top;
  const w = r.right - r.left;
  let dx = 0;
  let dy = 0;
  if (r.right > vw - margin) dx = vw - margin - r.right;
  if (r.left + dx < margin) dx = margin - r.left;
  const bottom = r.top + h;
  if (bottom > vh - margin) dy = vh - margin - bottom;
  if (r.top + dy < margin) dy = margin - r.top;
  if (w > vw - 2 * margin) dx = margin - r.left;
  return { dx, dy, maxH };
}

/**
 * Moves a popup (fixed or absolute, any anchor) the least needed so it is
 * fully inside the window; one taller than the window gets a max height and
 * scrolls. Uses the CSS `translate` property, so a popup's own transform stays.
 * Call after layout; it first undoes its own earlier shift.
 */
export function fitInWindow(el: HTMLElement, margin = 6, rightEdge?: () => number | undefined): void {
  if (el.dataset.fitMaxH === undefined) el.dataset.fitMaxH = el.style.maxHeight;
  el.style.translate = "";
  el.style.maxHeight = el.dataset.fitMaxH;
  const first = el.getBoundingClientRect();
  if (!first.width && !first.height) return;
  // `rightEdge`: where the free area ends when something (the viewer's side panel) covers the right of the window.
  const edge = rightEdge?.();
  const vw = edge !== undefined && edge > margin * 2 ? Math.min(window.innerWidth, edge) : window.innerWidth;
  const vh = window.innerHeight;
  const { maxH } = fitOffsets(first, vw, vh, margin);
  if (maxH !== null) {
    el.style.maxHeight = `${maxH}px`;
    el.style.overflowY = "auto";
  }
  const { dx, dy } = fitOffsets(el.getBoundingClientRect(), vw, vh, margin);
  if (dx || dy) el.style.translate = `${dx}px ${dy}px`;
}

/** Keeps a popup inside the window while it is open and when the window changes size. */
export function useFitInWindow(ref: { current: HTMLElement | null }, active = true, deps: readonly unknown[] = [], rightEdge?: () => number | undefined): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    fitInWindow(el, 6, rightEdge);
    const again = () => ref.current && fitInWindow(ref.current, 6, rightEdge);
    window.addEventListener("resize", again);
    // Content that arrives later (a list that loads) changes the size.
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(again) : null;
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", again);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, ref, ...deps]);
}
