/**
 * The pure parts of the popup focus model (AK1): which element Tab goes to
 * when it would leave a dialog, and which open popup owns Esc. Kept free of
 * React so the rules are unit-tested; Popup.tsx wires them to the DOM.
 */

export const FOCUSABLE =
  'a[href],button:not(:disabled),input:not(:disabled):not([type="hidden"]),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])';

/** The tabbable, visible elements inside `root`, in DOM order. */
export function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest("[hidden],[inert]") && el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0,
  );
}

/**
 * Where Tab should go inside a trapped dialog, or `null` to let the browser
 * move on by itself. `active` not being in the list (focus on the panel, or
 * outside) sends Tab to the first element, Shift+Tab to the last.
 */
export function cycleTarget<T>(list: T[], active: T | null, shift: boolean): T | null {
  if (!list.length) return null;
  const i = active == null ? -1 : list.indexOf(active);
  if (i < 0) return shift ? list[list.length - 1] : list[0];
  if (!shift && i === list.length - 1) return list[0];
  if (shift && i === 0) return list[list.length - 1];
  return null;
}

/** One open popup layer: a modal owns Esc from anywhere, a popover only while focus is in or nowhere. */
export interface Layer {
  modal: boolean;
  /** Focus is inside this layer, or on the page body. */
  focusIn: () => boolean;
  /** Drawn on screen now (a popup in a hidden tab is not). Missing: drawn. */
  shown?: () => boolean;
}

const stack: Layer[] = [];
/**
 * The depth of the Esc stack shows on the page (data-layers) so the driver's G-esc can count layers
 * without the code (guards.mjs G-esc: a layer that did not join the stack is one Esc cannot peel).
 */
const showDepth = () => {
  if (typeof document !== "undefined") document.documentElement.dataset.layers = String(stack.length);
};

export function layerPush(l: Layer): void {
  stack.push(l);
  showDepth();
}
export function layerPop(l: Layer): void {
  const i = stack.indexOf(l);
  if (i >= 0) stack.splice(i, 1);
  showDepth();
}
/** The topmost layer that may take Esc now: one stack, so one popup closes per press. */
export function escOwner(): Layer | undefined {
  for (let i = stack.length - 1; i >= 0; i--) if (stack[i].modal || stack[i].focusIn()) return stack[i];
  return undefined;
}
/** The topmost modal layer (the one that traps Tab). */
export function topModal(): Layer | undefined {
  for (let i = stack.length - 1; i >= 0; i--) if (stack[i].modal) return stack[i];
  return undefined;
}
export function layerCount(): number {
  return stack.length;
}
/** The open layers drawn on screen: one left open in a hidden tab must not hold the keys of the tab in front. */
export function shownLayerCount(): number {
  return stack.filter((l) => !l.shown || l.shown()).length;
}

/**
 * Esc in a field: only the hub search (marked data-esc-clears) that holds text clears itself first;
 * every other control (range, number, checkbox, an empty field) lets Esc close the layer.
 */
export function escClearsField(el: { getAttribute(n: string): string | null; value?: string } | null | undefined): boolean {
  if (!el) return false;
  // A value box (commitBox) ends itself on Esc and stops there: a layer behind it stays.
  if (el.getAttribute?.("data-commit-box") != null) return true;
  return el.getAttribute?.("data-esc-clears") != null && !!el.value;
}

/** The page may move focus only while its window is the active one (a hub over a game, a pop-out bar). */
export function mayFocus(): boolean {
  return typeof document !== "undefined" && document.hasFocus();
}

/** The nearest container a keyboard user would want back when the opener is gone (a list, a grid, the panel). */
export function focusHome(el: Element | null): HTMLElement | null {
  return (el?.closest('[role="listbox"],[role="grid"],[role="list"],[role="tree"],[role="dialog"],main,[tabindex]') as HTMLElement | null) ?? null;
}

/** The nearest ancestor that can take focus (where focus goes when its opener is gone). */
export function focusableParent(el: Element | null): HTMLElement | null {
  let p = el?.parentElement ?? null;
  while (p && p !== document.body) {
    if (p.matches(FOCUSABLE) || p.hasAttribute("tabindex")) return p;
    p = p.parentElement;
  }
  return null;
}
