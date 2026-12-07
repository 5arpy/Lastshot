/**
 * Small decisions of the viewer, kept apart so they can be tested without a
 * DOM renderer.
 */

/**
 * Parts of the side panel that own their keys while focused: the viewer's keys
 * wait there. The Folder tab (Files in the panel: its arrows, Enter and
 * type-ahead are shortcuts of its own scope), a text field, an open menu, the
 * width handle and a slider. The Playlist tab's list is not one of them: it
 * takes its own keys (arrows, Enter, Delete, Home/End, letters, Ctrl+Z/Y) with
 * preventDefault, so Space, K, PageDown... still reach the viewer from it.
 */
export const SIDE_KEY_OWNERS = '.explorer-root, input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="menu"], [role="menubar"], [role="separator"][tabindex], [role="slider"], [role="tree"], [role="grid"], [role="dialog"]';

import { isTextField } from "../lib/keyFocus";
import { shownLayerCount } from "../lib/focusTrap";

/** Some element matching `sel` is drawn (a test document without layout counts as drawn). */
function drawn(doc: Pick<Document, "querySelector">, sel: string): boolean {
  const all = (doc as Partial<Document>).querySelectorAll ? Array.from((doc as Document).querySelectorAll(sel)) : [doc.querySelector(sel)].filter(Boolean);
  return all.some((el) => !el || typeof (el as Element).getClientRects !== "function" || (el as Element).getClientRects().length > 0);
}
import { lastKeyNow, reachedByKeys } from "./keyReach";
export { setLastKeyForTest } from "./keyReach";

type El = HTMLElement & { matches?: (s: string) => boolean; getClientRects?: () => { length: number } };

/**
 * The viewer's keys wait (F43, T22): a dialog is open (it owns Esc and Enter);
 * focus is in a part of the side panel that owns its keys (SIDE_KEY_OWNERS);
 * or a control reached by the keyboard (Tab, the arrows) gets Enter, which
 * presses it, as YouTube does. Everywhere else they act at once: on
 * a side panel button after a click (Repeat, Shuffle, a column header, a row x),
 * after a menu closed and gave focus back to its button, in the Playlist tab's
 * list for the keys it does not use. Read on each key from the focused element,
 * never kept as a flag: a panel closed by its X, or one hidden by a mode, leaves
 * the keys working at once.
 */
/** The plain keys a list in the side panel keeps (moving, opening, deleting, renaming); every other plain key, Left, Right, Space, J K L , . and the letters, goes on to the viewer. */
export const SIDE_LIST_KEYS = /^(ArrowUp|ArrowDown|Home|End|PageUp|PageDown|Enter|Delete|F2|Escape|Tab|ContextMenu)$/;

export function keysElsewhere(doc: Pick<Document, "querySelector" | "activeElement"> | undefined = typeof document === "undefined" ? undefined : document, key?: { key: string; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean; shiftKey?: boolean }): boolean {
  if (!doc) return false;
  // Only what is on screen counts: a dialog, menu or popup left open in a hidden tab must not take the keys of the tab in front.
  if (drawn(doc, '[role="dialog"][aria-modal="true"]')) return true;
  // An app layer (a popup) or a menu opened by the mouse leaves focus elsewhere; its panel keys (Ctrl+I) must not act behind it. Esc stays the layer's own.
  if (shownLayerCount() > 0 || drawn(doc, '[role="menu"]')) return true;
  const a = doc.activeElement as El | null;
  if (!a || !a.closest) return false;
  // Focus left on something no longer drawn (a panel hidden by clean view, full screen, Everything hidden): the keys are the viewer's.
  if (a.getClientRects && a.getClientRects().length === 0) return false;
  // Enter only: Space stays play and pause everywhere (the app keeps a clicked button from taking Space).
  const pressKey = (key ? key.key : lastKeyNow()) === "Enter";
  if (pressKey && reachedByKeys(a) && a.closest('button, [role="button"], [role="tab"], [role="menuitem"], [role="option"], a[href], summary, input[type="checkbox"], input[type="radio"]')) return true;
  if (!a.closest("[data-fv-side]")) return false;
  if (!a.closest(SIDE_KEY_OWNERS) && a.closest('button, [role="button"], [role="tab"], [data-playlist]')) return false;
  // Without a key (old callers) an owner holds every key. Text fields, menus, sliders and dialogs keep every key;
  // a list (Files, a tree, a grid) keeps only its own (SIDE_LIST_KEYS, a modifier, Shift+arrows, Q: queue the row) and the rest go on to the viewer.
  if (!key) return true;
  if (isTextField(a) || a.closest('[role="menu"], [role="menubar"], [role="separator"][tabindex], [role="slider"], [role="dialog"]')) return true;
  return !!(key.ctrlKey || key.altKey || key.metaKey) || SIDE_LIST_KEYS.test(key.key) || !!(key.shiftKey && /^Arrow|^Home$|^End$/.test(key.key)) || /^[qQ]$/.test(key.key);
}

/**
 * Where the viewer goes once the file on show was deleted: the next file, or
 * (no next one, or "after Delete: close the viewer") back to Files when it was
 * opened from there in the same tab, else it closes.
 */
export function afterDeleteStep(o: { next: string | null; afterDelete: "next" | "close"; hasBack: boolean }): "next" | "back" | "close" {
  if (o.next && o.afterDelete !== "close") return "next";
  return o.hasBack ? "back" : "close";
}
