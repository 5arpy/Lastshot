/**
 * Keyboard model for a menu (AK2), shared by PopMenu, the editor Menu and the
 * pop-out frame menu: the first row takes focus on open, Up/Down move (wrapping),
 * Home/End jump, ArrowRight opens a submenu, ArrowLeft closes it, Tab closes
 * (unless the menu also holds fields, like the frame menu's Look page).
 * Esc and the focus return belong to usePopupLayer.
 */
import { useLayoutEffect, type KeyboardEvent as ReactKeyEvent, type RefObject } from "react";

export const MENU_ITEM = '[role="menuitem"]:not(:disabled),[role="menuitemcheckbox"]:not(:disabled),[role="menuitemradio"]:not(:disabled)';

/** Which row a navigation key goes to (pure, so it is tested). `null` = not a navigation key. */
export function menuMove(count: number, at: number, key: string): number | null {
  if (count <= 0) return null;
  if (key === "ArrowDown") return at < 0 ? 0 : (at + 1) % count;
  if (key === "ArrowUp") return at < 0 ? count - 1 : (at - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

const typed = { text: "", at: 0 };

/** The row a typed prefix goes to (pure, tested): the next row after `at` whose label (tick and spaces skipped) starts with it, wrapping; one letter repeated cycles. `null` = none. */
export function typeAhead(labels: string[], at: number, text: string): number | null {
  const clean = (s: string) => s.replace(/^[\s✓]+/, "").toLowerCase();
  const same = text.length > 1 && [...text].every((ch) => ch === text[0]);
  const prefix = same ? text[0] : text;
  for (let k = 1; k <= labels.length; k++) {
    const i = (at + k + labels.length) % labels.length;
    if (clean(labels[i]).startsWith(prefix)) return i;
  }
  return null;
}

/** The rows of the menu level that holds `from` (a submenu is its own level). */
function level(root: HTMLElement, from: Element | null): HTMLElement[] {
  const menu = (from?.closest('[role="menu"]') as HTMLElement | null) ?? root;
  return Array.from(menu.querySelectorAll<HTMLElement>(MENU_ITEM)).filter((el) => el.closest('[role="menu"]') === menu && el.getClientRects().length > 0);
}

/**
 * Returns the `onKeyDown` for the menu's root. `onClose` closes the whole menu;
 * `onLeaveSub` closes the open submenu (focus goes back to its parent row).
 */
/** Focus the first row of the menu (after a page change replaced the rows). */
export function focusFirstRow(root: HTMLElement | null) {
  if (root) level(root, null)[0]?.focus({ preventScroll: true });
}

export function useMenuKeys(ref: RefObject<HTMLElement | null>, onClose: () => void, onLeaveSub?: () => void, tabCloses = true) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (root && !root.contains(document.activeElement)) level(root, null)[0]?.focus({ preventScroll: true });
  }, [ref]);
  return (e: ReactKeyEvent) => {
    const root = ref.current;
    if (!root || e.altKey || e.ctrlKey || e.metaKey) return;
    const at = document.activeElement as HTMLElement | null;
    // A field inside the menu keeps its own arrows, Home and End (the caret, the value).
    if (at && /^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName) && e.key !== "Tab") return;
    const rows = level(root, at);
    let go = menuMove(rows.length, at ? rows.indexOf(at) : -1, e.key);
    // A letter jumps to the next row that starts with it (Explorer, Chrome); a second letter within a second extends the prefix.
    if (go == null && e.key.length === 1 && e.key !== " " && !e.shiftKey) {
      const now = Date.now();
      typed.text = now - typed.at < 900 ? typed.text + e.key.toLowerCase() : e.key.toLowerCase();
      typed.at = now;
      go = typeAhead(rows.map((r) => r.textContent ?? ""), at ? rows.indexOf(at) : -1, typed.text);
    }
    if (go != null) rows[go].focus({ preventScroll: true });
    else if (e.key === "ArrowRight" && at?.getAttribute("aria-haspopup") === "menu") {
      at.click();
      // The submenu mounts on the click; its first row takes focus once it is there.
      requestAnimationFrame(() => at.parentElement?.querySelector<HTMLElement>('[role="menu"]')?.querySelector<HTMLElement>(MENU_ITEM)?.focus({ preventScroll: true }));
    } else if (e.key === "ArrowLeft" && at?.closest('[role="menu"]') !== root && onLeaveSub) {
      const parent = at?.closest('[role="menu"]')?.parentElement?.querySelector<HTMLElement>('[aria-haspopup="menu"]');
      onLeaveSub();
      parent?.focus({ preventScroll: true });
    } else if (e.key === "Tab" && tabCloses) onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
}
