/**
 * The controls row of the viewer's bottom bar re-lays out by priority (user, 2026-12-01: "bottom bar buttons
 * overlap with playlist"). Every optional control carries `data-prio` (1 goes first, 10 last); when the row is
 * wider than its bar, controls are hidden one at a time, lowest priority first (rightmost first among equals),
 * until it fits, and come back when there is room again. A hidden control is still in the All controls menu and
 * has its key. No guessing from the window width: it measures the row, so a wide side panel, a split tab,
 * 150 % scale and a long time text are all handled the same way.
 */
import { useLayoutEffect } from "react";

/** The order controls are hidden in (pure, so it is tested): priority up, and the rightmost first among equals. */
export function shedOrder(prios: number[]): number[] {
  return prios.map((p, i) => [p, i] as const).sort((a, b) => a[0] - b[0] || b[1] - a[1]).map(([, i]) => i);
}

const overflows = (row: HTMLElement) => {
  if (row.scrollWidth > row.clientWidth + 0.5) return true;
  const last = Array.from(row.children).reverse().find((c) => (c as HTMLElement).getClientRects().length > 0) as HTMLElement | undefined;
  return !!last && last.getBoundingClientRect().right > row.getBoundingClientRect().right + 0.5;
};

/** Hides optional controls until the row fits. Idempotent; returns how many are hidden. */
export function fitRow(row: HTMLElement): number {
  const els = Array.from(row.querySelectorAll<HTMLElement>("[data-prio]"));
  const had = els.some((e) => e.hasAttribute("data-shed"));
  if (!had && !overflows(row)) return 0;
  for (const e of els) e.removeAttribute("data-shed");
  if (!overflows(row)) return 0;
  let n = 0;
  for (const i of shedOrder(els.map((e) => Number(e.dataset.prio) || 5))) {
    els[i].setAttribute("data-shed", "");
    n++;
    if (!overflows(row)) break;
  }
  return n;
}

/** `row` is state (a callback ref): the bar moves between the docked and the floating place, which is a new element. */
export function useBarFit(row: HTMLElement | null, onCount?: (n: number) => void): void {
  useLayoutEffect(() => {
    if (!row || typeof ResizeObserver === "undefined") return;
    let timer = 0;
    const later = () => {
      if (!timer) timer = window.setTimeout(() => ((timer = 0), fitRow(row)), 90);
    };
    onCount?.(fitRow(row));
    // The bar's own width (a panel opens, the window changes) and what is inside it (the time text, a part marked).
    const ro = new ResizeObserver(later);
    ro.observe(row);
    const mo = new MutationObserver(later);
    mo.observe(row, { childList: true, subtree: true, characterData: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.clearTimeout(timer);
    };
  }, [row, onCount]);
}
