/**
 * Opening things in tabs, the way a browser does (user, 2026-12-01: "ctrl +
 * click or middle click a module in home page should open it in new tab ...
 * i specifically said 'like browser'").
 *
 * ONE rule for every link-like thing in the app (a Home tile, a Settings
 * category, a folder in a sidebar, a notification's Open, a recent clip):
 * mark it `data-open="<address>"` (a path, or `lastshot://...`) and it gets
 *
 *   Ctrl+click, middle-click        a new tab behind this one, right after it
 *   Ctrl+Shift+click, Shift+middle  a new tab in front
 *   Shift+click                     a new window
 *   Ctrl+Enter / Ctrl+Shift+Enter / Shift+Enter   the same, from the keyboard
 *   right-click                     "Open in new tab / new window", Copy link
 *   plain click                     whatever the element did before
 *
 * Rows that Ctrl/Shift-click to SELECT (Files lists) do not carry the
 * attribute; they have their own middle-click and menu rows.
 */

export type OpenHow = "background" | "front" | "window";

interface Mods {
  button?: number;
  ctrlKey: boolean;
  metaKey?: boolean;
  shiftKey: boolean;
  altKey?: boolean;
}

/** Which way a click, middle-click or Enter opens a link; null: a plain one (the element's own action). */
export function openHowOf(e: Mods, kind: "click" | "aux" = "click"): OpenHow | null {
  if (kind === "aux") return e.button === 1 ? (e.shiftKey ? "front" : "background") : null;
  if (e.button !== undefined && e.button !== 0) return null;
  if (e.altKey) return null;
  const ctrl = e.ctrlKey || !!e.metaKey;
  if (ctrl && e.shiftKey) return "front";
  if (ctrl) return "background";
  if (e.shiftKey) return "window";
  return null;
}

export interface OpenAsk {
  address: string;
  how: OpenHow;
  /** The name for messages ("Settings is already open"). */
  name?: string;
}

/** The event the app listens for: a place to open in a tab (also fired by Files' address bar and menus). */
export const EVT_OPEN_TAB = "lastshot:open-tab";

export function openInTab(address: string, how: OpenHow, name?: string): void {
  if (!address) return;
  window.dispatchEvent(new CustomEvent<OpenAsk>(EVT_OPEN_TAB, { detail: { address, how, name } }));
}

const linkOf = (t: EventTarget | null): HTMLElement | null => {
  if (!(t instanceof Element)) return null;
  const el = t.closest<HTMLElement>("[data-open]");
  // A button inside a link-like card (Show in folder, Edit) keeps its own meaning.
  const inner = t.closest("button, a, input, select, textarea");
  return el && inner && inner !== el && el.contains(inner) ? null : el;
};
const addressOf = (el: HTMLElement) => el.dataset.open ?? "";
const nameOf = (el: HTMLElement) => el.dataset.openName || undefined;

/**
 * The delegated listeners (one per window). `menu` shows the right-click
 * menu for a link. Returns the remover.
 */
export function installOpenGestures(menu: (at: { x: number; y: number }, ask: { address: string; name?: string }) => void): () => void {
  const swallow = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  };
  const onDown = (e: MouseEvent) => {
    // A middle press would start the browser's auto-scroll.
    if (e.button === 1 && linkOf(e.target)) e.preventDefault();
  };
  const onClick = (e: MouseEvent) => {
    const el = linkOf(e.target);
    const how = el && openHowOf(e, "click");
    if (!el || !how) return;
    swallow(e);
    openInTab(addressOf(el), how, nameOf(el));
  };
  const onAux = (e: MouseEvent) => {
    const el = linkOf(e.target);
    const how = el && openHowOf(e, "aux");
    if (!el || !how) return;
    swallow(e);
    openInTab(addressOf(el), how, nameOf(el));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter") return;
    const el = linkOf(e.target);
    // Only a focused link itself (not a text box inside it).
    if (!el || e.target !== el) return;
    const how = openHowOf({ ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey });
    if (!how) return;
    swallow(e);
    openInTab(addressOf(el), how, nameOf(el));
  };
  const onMenu = (e: MouseEvent) => {
    const el = linkOf(e.target);
    if (!el || el.dataset.openMenu === "own") return;
    swallow(e);
    menu({ x: e.clientX, y: e.clientY }, { address: addressOf(el), name: nameOf(el) });
  };
  document.addEventListener("mousedown", onDown, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("auxclick", onAux, true);
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("contextmenu", onMenu, true);
  return () => {
    document.removeEventListener("mousedown", onDown, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("auxclick", onAux, true);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("contextmenu", onMenu, true);
  };
}

/** The tooltip tail every opener shares. */
export const OPEN_HINT = "Ctrl+click or middle-click: new tab";
