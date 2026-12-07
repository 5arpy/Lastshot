/**
 * The popup system (user, 2026-11-20: "any popup or notif should have an x
 * to close it. unacceptable to not have"). Every dialog, panel, toast, hint
 * and banner uses these, so the x, the Esc key, the tooltip and the focus
 * return come for free. Never draw a popup without one of them.
 *
 *  - CloseX: the x button. `corner` pins it top-right (give the content
 *    `pr-8` so it never covers anything); without `corner` it sits inline
 *    in a header row.
 *  - useEscClose: Esc closes (only when the popup, or nothing, has focus),
 *    and focus goes back to where it was when the popup closes.
 *  - Dialog: backdrop + panel + title row with the x + Esc + focus return.
 *  - PopPanel: an anchored panel (popover, side panel, inline card) with the
 *    x in its corner.
 */
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { cycleTarget, escOwner, focusHome, mayFocus, focusableParent, focusables, layerPop, layerPush, topModal, type Layer } from "../lib/focusTrap";
import { MENU_ITEM } from "../lib/menuKeys";
import { fieldOwnsEsc, isTypingTarget } from "../lib/keyFocus";
import { cn } from "../utils/cn";
import { Portal, Z } from "../lib/layers";

export const CLOSE_LABEL = "Close";
export const CLOSE_TITLE = "Close (Esc)";

export function CloseX({
  onClick,
  corner = false,
  label = CLOSE_LABEL,
  className,
  testid = "popup-x",
  autoFocus,
}: {
  onClick: () => void;
  corner?: boolean;
  label?: string;
  className?: string;
  testid?: string;
  autoFocus?: boolean;
}) {
  return (
    <button
      type="button"
      // A press on the x never reaches what is under it (a drag area, a backdrop that closes).
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      aria-label={label}
      title={CLOSE_TITLE}
      data-testid={testid}
      data-closex=""
      autoFocus={autoFocus}
      className={cn(
        "grid h-6 w-6 shrink-0 place-items-center rounded-md text-[13px] leading-none text-ink-3 outline-none hover:bg-white/10 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent",
        corner && "absolute right-1.5 top-1.5 z-10",
        className,
      )}
    >
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none" />
      </svg>
    </button>
  );
}

/** What a popup does about focus and keys (all optional; Dialog turns them all on). */
export interface LayerOpts {
  /** A modal owns Esc from anywhere and traps Tab; a popover only reacts while focus is in it. Default false. */
  modal?: boolean;
  /** Move focus into the popup on open: its `data-autofocus` child, else the first field, else the panel. */
  focusIn?: boolean;
  /** Return focus to the opener on close (also when the opener was removed: its nearest focusable parent). Default true. */
  restore?: boolean;
  /** Listen in the capture phase (a window whose own keys must not see Esc and Tab). */
  capture?: boolean;
  /** A popover that takes Esc with the focus anywhere (a click left it on the opener), while it is the top layer. Default false. */
  anywhere?: boolean;
}

function focusInto(root: HTMLElement) {
  if (root.contains(document.activeElement) && document.activeElement !== root) return; // an autoFocus child already has it
  const first =
    root.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ??
    Array.from(root.querySelectorAll<HTMLElement>("input:not(:disabled):not([type=hidden]),textarea:not(:disabled),select:not(:disabled)")).find((el) => el.getClientRects().length > 0);
  if (!mayFocus()) return;
  (first ?? root).focus({ preventScroll: true });
}

type Opener = {
  el: HTMLElement | null;
  parent: HTMLElement | null;
  home: HTMLElement | null;
  /** The opener was clicked (keyFocus marked it data-by-pointer, T10). */
  pointer?: boolean;
  /** The opener showed a focus ring when the popup opened (it was reached with Tab). */
  ring?: boolean;
};

function grabOpener(): Opener {
  const el = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  return el && el !== document.body
    ? { el, parent: focusableParent(el), home: focusHome(el.parentElement), pointer: el.hasAttribute("data-by-pointer"), ring: el.matches(":focus-visible") }
    : { el: null, parent: null, home: null };
}

/** A control that was clicked open gets its focus back with no ring (Esc is a key press, so the browser would draw one); one reached with Tab keeps it. */
function focusQuiet(c: HTMLElement, ring: boolean | undefined) {
  if (ring !== false) return c.focus({ preventScroll: true });
  c.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
  if (!c.matches(":focus-visible")) return;
  // A WebView without the focusVisible option: the ring is hidden until the next key (index.css [data-no-ring]).
  c.setAttribute("data-no-ring", "");
  const off = () => c.removeAttribute("data-no-ring");
  c.addEventListener("blur", off, { once: true });
  window.addEventListener("keydown", off, { once: true, capture: true });
}

/** Focus back to where it was; falls back to the opener's nearest focusable parent when the opener is gone. */
function focusBack(o: Opener) {
  if (!mayFocus()) return;
  // The opener, else its nearest focusable parent, else the list or panel it lived in (never body).
  for (const c of [o.el, o.parent, o.home]) {
    if (!c || !document.contains(c)) continue;
    if (c.tabIndex < 0 && !c.hasAttribute("tabindex")) c.setAttribute("tabindex", "-1");
    // A clicked opener (and a parent or list standing in for it) gets focus back with no ring; one reached with Tab keeps it.
    focusQuiet(c, c === o.el ? o.ring : false);
    if (c === o.el && o.pointer) c.setAttribute("data-by-pointer", ""); // opened by a click: keyFocus let go of it on the Esc, the ring stays off (T10)
    return;
  }
}

/**
 * The one popup-layer hook (AK1). Registers the popup on the Esc stack (the
 * topmost eligible popup closes, one per press), and for a modal also traps
 * Tab, pulls stray focus back and moves focus in on open. On close focus
 * returns to the opener. `ref` is the popup's element.
 */
export function usePopupLayer(onClose: () => void, ref?: RefObject<HTMLElement | null>, active = true, opts: LayerOpts = {}) {
  const { modal = false, focusIn = false, restore = true, capture = false, anywhere = false } = opts;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // A modal mounts open, so its opener is read while rendering, before any autoFocus
  // child moves focus; a popover that opens later reads it when it becomes active.
  const [first] = useState(() => grabOpener());
  useLayoutEffect(() => {
    if (!active) return;
    const opener = modal ? first : grabOpener();
    const root = ref?.current ?? null;
    if (focusIn && root) focusInto(root);
    const layer: Layer = {
      modal,
      shown: () => !root || (root.isConnected && root.getClientRects().length > 0),
      focusIn: () => {
        if (anywhere || root?.getAttribute("role") === "menu") return true; // a menu is the top thing on screen: Esc closes it, though a click left the focus on its opener
        const at = document.activeElement;
        return !root || !at || at === document.body || root.contains(at);
      },
    };
    layerPush(layer);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || (e as KeyboardEvent & { layerEnd?: boolean }).layerEnd || fieldOwnsEsc(e) || escOwner() !== layer) return; // layerEnd: the Esc a layer sends its own popup to end itself
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") && root?.getAttribute("role") === "menu" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.defaultPrevented && !root.contains(document.activeElement) && escOwner() === layer) {
        // A click left the focus on the opener: the first arrow (Home, End) steps into the open menu (card T11), whoever built its rows.
        const rows = Array.from(root.querySelectorAll<HTMLElement>(MENU_ITEM)).filter((r) => r.closest('[role="menu"]') === root && r.getClientRects().length > 0);
        const row = e.key === "ArrowDown" || e.key === "Home" ? rows[0] : rows[rows.length - 1];
        if (row) {
          e.preventDefault();
          e.stopPropagation();
          row.focus({ preventScroll: true });
        }
      } else if (e.key === "Tab" && modal && root && topModal() === layer) {
        const list = focusables(root);
        const target = cycleTarget(list, document.activeElement as HTMLElement | null, e.shiftKey);
        if (!list.length) {
          e.preventDefault();
          root.focus({ preventScroll: true });
        } else if (target) {
          e.preventDefault();
          target.focus({ preventScroll: true });
        }
      }
    };
    // Focus that lands outside the topmost modal (a click on the page behind, a script) comes back in.
    const stray = (e: FocusEvent) => {
      if (!modal || !root || topModal() !== layer || !mayFocus()) return;
      const t = e.target as Node | null;
      if (t && t !== document.body && !root.contains(t) && document.contains(t) && !(t as HTMLElement).closest?.("[data-popup-layer]")) focusInto(root);
    };
    // A menu whose own keys do not cover a navigation key (nobody took it): it still moves between the rows (card T11).
    const nav = (e: KeyboardEvent) => {
      if (!(e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || root?.getAttribute("role") !== "menu") return;
      const at = document.activeElement as HTMLElement | null;
      if (!at || !root.contains(at) || isTypingTarget(at) || escOwner() !== layer) return;
      const rows = Array.from(root.querySelectorAll<HTMLElement>(MENU_ITEM)).filter((r) => r.closest('[role="menu"]') === at.closest('[role="menu"]') && r.getClientRects().length > 0);
      const i = rows.indexOf(at);
      if (i < 0) return;
      const to = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : e.key === "ArrowDown" ? (i + 1) % rows.length : (i - 1 + rows.length) % rows.length;
      e.preventDefault();
      rows[to]?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", key, capture);
    window.addEventListener("keydown", nav);
    if (modal) document.addEventListener("focusin", stray);
    return () => {
      window.removeEventListener("keydown", key, capture);
      window.removeEventListener("keydown", nav);
      if (modal) document.removeEventListener("focusin", stray);
      layerPop(layer);
      if (restore) focusBack(opener);
    };
  }, [ref, active, modal, focusIn, restore, capture, anywhere, first]);
}

/**
 * Esc closes the popup; focus returns to where it was when the popup opened.
 * `ref` is the popup's element: for a popover Esc only counts when focus is
 * inside it or nowhere (the page body), so a popup behind another one does
 * not steal it.
 */
export function useEscClose(onClose: () => void, ref?: RefObject<HTMLElement | null>, active = true) {
  usePopupLayer(onClose, ref, active);
}

/** A modal dialog: dim backdrop (a click on it closes), panel, title row with the x. */
export function Dialog({
  title,
  label,
  onClose,
  children,
  className,
  testid,
  backdropClose = true,
}: {
  title?: ReactNode;
  /** The accessible name when there is no visible title. */
  label?: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  testid?: string;
  backdropClose?: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  usePopupLayer(onClose, ref, true, { modal: true, focusIn: true });
  return (
    <Portal>
    <div
      className={cn("fixed inset-0 grid place-items-center bg-black/55 p-4 backdrop-blur-sm", Z.dialog)}
      onMouseDown={(e) => backdropClose && e.target === e.currentTarget && onClose()}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-labelledby={label == null && title != null ? titleId : undefined}
        tabIndex={-1}
        data-testid={testid}
        data-kind="dialog"
        data-popup-layer=""
        className={cn("relative max-h-full w-full max-w-[460px] overflow-y-auto rounded-2xl border border-line outline-none bg-surface p-5 shadow-2xl", className)}
      >
        <CloseX corner onClick={onClose} />
        {title != null && <h2 id={titleId} className="pr-8 text-[16px] font-semibold text-ink">{title}</h2>}
        {children}
      </div>
    </div>
    </Portal>
  );
}

/** An anchored panel or inline card with the x in its corner; `className` places it. */
export function PopPanel({
  label,
  onClose,
  children,
  className,
  role = "dialog",
  testid,
  esc = true,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  role?: "dialog" | "status" | "alert";
  testid?: string;
  esc?: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEscClose(onClose, ref, esc);
  return (
    <div ref={ref} role={role} aria-label={label} data-testid={testid} className={cn("relative", className)}>
      <CloseX corner onClick={onClose} />
      {children}
    </div>
  );
}

/** A short message pill over a picture or a page ("Copied", "Saved"): text + the x. Place it with `className`. */
export function StatusPill({ children, onClose, className, testid }: { children: ReactNode; onClose: () => void; className?: string; testid?: string }) {
  return (
    <div role="status" data-testid={testid} className={cn("pointer-events-auto flex items-center gap-1 rounded-md bg-black/80 py-0.5 pl-2.5 pr-0.5 text-white", className)}>
      <span className="min-w-0">{children}</span>
      <CloseX onClick={onClose} testid="status-x" className="text-white/70 hover:text-white" />
    </div>
  );
}

/**
 * An inline warning or info card (low disk, a device problem, "restart to
 * apply") that the user can close. The card inside needs `pr-9` so the x
 * never covers its text. It stays closed until the screen is opened again.
 * `resetOn` shows it again when the message changes.
 */
export function Banner({ children, className, resetOn }: { children: ReactNode; className?: string; resetOn?: string | number | null }) {
  const [shut, setShut] = useState<string | number | null | undefined>(undefined);
  if (shut !== undefined && shut === (resetOn ?? null)) return null;
  return (
    <div className={cn("relative", className)} data-kind="banner">
      {children}
      <CloseX corner onClick={() => setShut(resetOn ?? null)} testid="banner-x" />
    </div>
  );
}
