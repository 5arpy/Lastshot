/**
 * Small decisions of the viewer, kept apart so they can be tested without a
 * DOM renderer.
 */

/**
 * Focus is in the viewer's side panel, or a dialog is open: the viewer's keys
 * wait (the lists have their own keys, a dialog owns Esc and Enter). Read on
 * each key from the focused element, never kept as a flag: a panel closed by
 * its own X, or one that went away when the window turned narrow, leaves the
 * focus on the page and the keys work again at once.
 */
export function keysElsewhere(doc: Pick<Document, "querySelector" | "activeElement"> | undefined = typeof document === "undefined" ? undefined : document): boolean {
  if (!doc) return false;
  if (doc.querySelector('[role="dialog"][aria-modal="true"]')) return true;
  const a = doc.activeElement as HTMLElement | null;
  return !!a?.closest?.("[data-fv-side]");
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
