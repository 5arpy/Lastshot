/**
 * The one layer order of the app (user, 2026-12-07: "notification panel opens
 * behind all ui things. i already said this multiple times before, yet it
 * still hapens. not jsut notificationpanel, other things too").
 *
 * Why it kept coming back: every floating thing picked its own z-index and sat
 * inside whatever part of the page opened it. A panel inside the title bar can
 * never rise above the page under the bar (the bar is one stacking context, the
 * page another), whatever number it carries.
 *
 * The rule, kept by src/lib/layers.guard.test.ts and the overlap guard:
 *  1. Anything that floats over the page (panel, dialog, menu, toast, tooltip)
 *     is drawn through <Portal> into <body>, so no bar, card, transform or
 *     overflow on the way can put it behind the page.
 *  2. Its z-index comes from the scale below, never a number of its own.
 *  3. A thing opened later from another one sits above it: a menu opened in a
 *     dialog is over the dialog, a tip is over everything.
 *  Page content keeps its small local numbers (z-10 .. z-60) and is always below the scale.
 *  Windows with a page of their own (snip overlay, pop-outs, live hub) keep their own order inside that one page.
 */
import { createPortal } from "react-dom";
import type { ReactNode } from "react";

/** The order, lowest first. Page content is below `panel`. */
export const LAYER = {
  /** Anchored panels hanging from a bar button: notifications, jobs, history, tab hover card. */
  panel: 800,
  /** A modal dialog with its dimmed backdrop. */
  dialog: 900,
  /** Toasts: over a dialog, under any menu. */
  toast: 950,
  /** Menus, dropdowns, pickers, suggestion lists: over a dialog (a select inside one). */
  popup: 1000,
  /** Tooltips and value notes: over everything. */
  tip: 1100,
} as const;

export type LayerName = keyof typeof LAYER;

/** The same scale as Tailwind classes (written out in full so Tailwind sees them). */
export const Z = {
  panel: "z-[800]",
  dialog: "z-[900]",
  toast: "z-[950]",
  popup: "z-[1000]",
  tip: "z-[1100]",
} as const;

/**
 * Draws its children at the top of the page (in <body>). A press inside still counts as the viewer's own
 * controls (data-viewer-ui), so a menu opened from the viewer never plays or pauses it.
 */
export function Portal({ children }: { children: ReactNode }) {
  // Drawn to a string (a test, no page): there is no body to move to, so it stays where it is.
  if (typeof document === "undefined") return <>{children}</>;
  return createPortal(
    <div data-layer-root="" data-viewer-ui="" style={{ display: "contents" }}>
      {children}
    </div>,
    document.body,
  );
}
