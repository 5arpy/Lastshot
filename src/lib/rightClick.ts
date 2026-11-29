/**
 * Right-click is always cancellable: while a menu is open, a right-click
 * on the same spot (the thing the menu belongs to) or on nothing new only
 * closes it (every menu closes on an outside mouse-down by itself); the
 * `contextmenu` that follows is swallowed. A right-click on a DIFFERENT
 * thing moves the menu there, so people can right-click down a list, one
 * item after another, like Explorer and Chrome.
 *
 * One guard for every window and every menu component: a menu is anything
 * with role="menu" that is on screen. Right-clicking the menu itself, or a
 * text field's own edit menu, is not touched.
 */

/** The pure rule (tested): armed by a right mouse-down, spent by the next contextmenu. */
export function createRightClickGuard(now: () => number = () => performance.now(), window_ms = 2500) {
  let armedAt = -Infinity;
  return {
    /** A mouse button went down. `menuOpen`: a menu was open before this click; `insideMenu`: it landed in a menu. */
    down(button: number, menuOpen: boolean, insideMenu: boolean, sameSpot = true) {
      armedAt = button === 2 && menuOpen && !insideMenu && sameSpot ? now() : -Infinity;
    },
    /** A contextmenu is about to open: true = swallow it (it only closed a menu). */
    contextmenu(): boolean {
      const hit = now() - armedAt <= window_ms;
      armedAt = -Infinity;
      return hit;
    },
  };
}

const menuOpen = (): boolean => {
  for (const el of Array.from(document.querySelectorAll('[role="menu"]'))) if (el.getClientRects().length > 0) return true;
  return false;
};

/**
 * What a right-click "belongs to": the nearest list row, tile or tree item, else the nearest
 * named panel. Empty space of one panel (the picture area) is all the same thing, so a second
 * right-click anywhere in it closes the menu; the next row of a list is a different thing.
 */
const OWNER = '[data-entry],[role="row"],[role="option"],[role="treeitem"],[data-clip],[data-ctx],[data-ruler],[data-testid]';
export function sameOwner(a: Element | null, b: Element | null): boolean {
  const oa = a?.closest?.(OWNER);
  return !!oa && oa === b?.closest?.(OWNER);
}

let installed = false;

export function installRightClickCancel(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const g = createRightClickGuard();
  // Where the last menu-opening right-click landed.
  let last: { el: Element | null; x: number; y: number } | null = null;
  window.addEventListener(
    // pointerdown, not mousedown: a menu that closes on pointerdown is already gone by mousedown.
    "pointerdown",
    (e: PointerEvent) => {
      const el = e.target as Element | null;
      const same = !!last && (last.el === el || !!(el && last.el && (el.contains(last.el) || last.el.contains(el)) && el !== document.body && el !== document.documentElement) || Math.hypot(e.clientX - last.x, e.clientY - last.y) < 16 || sameOwner(last.el, el));
      g.down(e.button, menuOpen(), !!el?.closest?.('[role="menu"]'), same);
    },
    true,
  );
  window.addEventListener(
    "contextmenu",
    (e) => {
      if (g.contextmenu()) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (!(e.target as Element | null)?.closest?.('[role="menu"]')) last = { el: e.target as Element | null, x: e.clientX, y: e.clientY };
    },
    true,
  );
}
