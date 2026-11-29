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
import { cn } from "../utils/cn";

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
}

function focusInto(root: HTMLElement) {
  if (root.contains(document.activeElement) && document.activeElement !== root) return; // an autoFocus child already has it
  const first =
    root.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ??
    Array.from(root.querySelectorAll<HTMLElement>("input:not(:disabled):not([type=hidden]),textarea:not(:disabled),select:not(:disabled)")).find((el) => el.getClientRects().length > 0);
  if (!mayFocus()) return;
  (first ?? root).focus({ preventScroll: true });
}

function grabOpener(): { el: HTMLElement | null; parent: HTMLElement | null; home: HTMLElement | null } {
  const el = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  return el && el !== document.body ? { el, parent: focusableParent(el), home: focusHome(el.parentElement) } : { el: null, parent: null, home: null };
}

/** Focus back to where it was; falls back to the opener's nearest focusable parent when the opener is gone. */
function focusBack(o: { el: HTMLElement | null; parent: HTMLElement | null; home: HTMLElement | null }) {
  if (!mayFocus()) return;
  // The opener, else its nearest focusable parent, else the list or panel it lived in (never body).
  for (const c of [o.el, o.parent, o.home]) {
    if (!c || !document.contains(c)) continue;
    if (c.tabIndex < 0 && !c.hasAttribute("tabindex")) c.setAttribute("tabindex", "-1");
    c.focus?.({ preventScroll: true });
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
  const { modal = false, focusIn = false, restore = true, capture = false } = opts;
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
      focusIn: () => {
        const at = document.activeElement;
        return !root || !at || at === document.body || root.contains(at);
      },
    };
    layerPush(layer);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || escOwner() !== layer) return;
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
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
    window.addEventListener("keydown", key, capture);
    if (modal) document.addEventListener("focusin", stray);
    return () => {
      window.removeEventListener("keydown", key, capture);
      if (modal) document.removeEventListener("focusin", stray);
      layerPop(layer);
      if (restore) focusBack(opener);
    };
  }, [ref, active, modal, focusIn, restore, capture, first]);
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
  z = "z-[80]",
  testid,
  backdropClose = true,
}: {
  title?: ReactNode;
  /** The accessible name when there is no visible title. */
  label?: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  z?: string;
  testid?: string;
  backdropClose?: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  usePopupLayer(onClose, ref, true, { modal: true, focusIn: true });
  return (
    <div
      className={cn("fixed inset-0 grid place-items-center bg-black/55 p-4 backdrop-blur-sm", z)}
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
