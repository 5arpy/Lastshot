// Who owns a key press (card app-keys-after-click). One rule for every window,
// installed once in main.tsx, so no surface guesses from the event target:
//   text     a text box: it owns all keys except Esc, Tab and the media keys
//   gesture  a drag in progress: it owns Esc
//   control  a control reached with Tab: it keeps only its own keys (a ring shows)
//   surface  everything else, including a control that was only clicked:
//            a click never keeps the keys, so Space , . J K L and the arrows act on the surface.
// A clicked control gives the keys back at the first key (not on the click: a native
// select would close), by moving focus to the nearest [data-key-root] (else the body)
// before any handler runs.

/** The one place that knows which targets take typed text. */
export const isTextField = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  if (el.tagName !== "INPUT") return false;
  const type = (el as HTMLInputElement).type;
  return !["checkbox", "radio", "range", "button", "submit", "reset", "color", "file"].includes(type);
};

/** Text boxes only (no select): where Delete, Backspace and the letters belong to the box. */
/** A box with no typed text in it: a commit box whose text is its value, or a NumberField (role spinbutton) showing its committed value. Ctrl+Z there has no text edit to undo, so it steps the value back (card app-keys-after-click C25). */
const typedBoxes = new WeakSet<Element>();
const idleBox = (el: HTMLElement): boolean => !!el.matches?.("[data-commit-box]:not([data-commit-dirty])") || (el.getAttribute?.("role") === "spinbutton" && !typedBoxes.has(el));

export const isTypingTarget = (t: EventTarget | null): boolean => isTextField(t) && (t as HTMLElement).tagName !== "SELECT";

import { stepHere } from "./history/record";

export type KeyOwner = "text" | "gesture" | "control" | "surface";

let viaPointer = false;
let gesture = false;
// No history lives here (card T5): a value change is recordChange() into the scope of its tab
// (history/record.ts), and an unclaimed Ctrl+Z / Ctrl+Y goes to stepHere() for the tab that shows.

/** A drag is running (the value control sets it): Esc belongs to it. */
export function setGesture(on: boolean): void {
  gesture = on;
}

const MEDIA = /^Media(Play|Pause|PlayPause|Stop|Track)/;
export const isMediaKey = (e: KeyboardEvent): boolean => MEDIA.test(e.key);

/** Controls and panes that keep a pointer focus, because their own keys need it. */
const KEEPS = '[data-key-keep],[role="listbox"],[role="option"],[role="menu"],[role="menuitem"]';
/** A dialog keeps focus inside itself, but a control in it that was only clicked gives the keys back like any other. */
const DIALOG = '[role="dialog"],[aria-modal="true"]';

/** Esc in a text box belongs to the box first (it restores and lets go); window-level Esc handlers (popups, pickers) must check this and wait for the next Esc. */
/** An empty box has nothing to restore or clear, so its Esc goes on to the popup at once (one Esc closes a dialog whose search box has the focus). */
export const fieldOwnsEsc = (e: KeyboardEvent): boolean => {
  if (e.key !== "Escape" || !isTypingTarget(e.target)) return false;
  const el = e.target as HTMLInputElement | HTMLTextAreaElement;
  return !((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.value === "");
};

export function keyOwner(e: KeyboardEvent): KeyOwner {
  return ownerOf(e.key, e.target as HTMLElement | null);
}
function ownerOf(key: string, t: HTMLElement | null): KeyOwner {
  if (gesture && key === "Escape") return "gesture";
  if (MEDIA.test(key)) return "surface";
  if (isTypingTarget(t)) return "text";
  if (!t || t === document.body || t === document.documentElement) return "surface";
  if (viaPointer && keepsAfterClick(t, key)) return "control";
  if (viaPointer && !t.matches(DIALOG) && !t.closest(KEEPS) && t.tagName !== "SELECT") return "surface";
  return t.matches?.("button,[role=button],[role=slider],[role=tab],[role=switch],[role=checkbox],[role=radio],input,select,a[href],summary,[tabindex]") ? "control" : "surface";
}

/** A value control that was only clicked keeps a key only when its surface has none for it (card T4): decided by `probe` on every press, the same each time. */
const VALUE = '[role="slider"],[role="spinbutton"]';
const kept = new WeakMap<HTMLElement, Set<string>>();
const keepsAfterClick = (t: HTMLElement, key: string): boolean => !!kept.get(t)?.has(key);
const isValueControl = (t: HTMLElement | null): t is HTMLElement => !!t && !isTypingTarget(t) && !!t.matches?.(VALUE);

/** Hands the keys back to the surface: focus to the nearest key root, else the body. */
function release(from: HTMLElement): void {
  const root = from.closest<HTMLElement>("[data-key-root]," + DIALOG);
  if (root) {
    if (!root.hasAttribute("tabindex")) root.tabIndex = -1;
    root.focus({ preventScroll: true });
    root.setAttribute("data-key-held", ""); // index.css: the pane that holds the keys shows no ring
  }
  if (document.activeElement === from || !root) from.blur();
  from.removeAttribute("data-by-pointer");
}

/** A box on a control was left: after a click the keys go back to the surface (no ring on the control); after Tab the focus returns to the control and its ring. */
export function focusAfterEdit(control: HTMLElement | null): void {
  if (!control) return;
  if (viaPointer) release(control);
  else control.focus({ preventScroll: true });
}

/** The keys a Tab-focused control keeps for itself (its role), nothing more. */
export function ownKey(el: HTMLElement, key: string): boolean {
  const role = el.getAttribute("role");
  const arrows = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"];
  if (role === "slider") return [...arrows, "PageUp", "PageDown", "Delete", "Backspace", "Enter", "F2"].includes(key);
  if (role === "tab" || role === "menuitem" || role === "option") return [...arrows, "Enter", " "].includes(key);
  if (el.tagName === "BUTTON" || role === "button" || role === "switch" || role === "checkbox" || role === "radio" || el.tagName === "INPUT" || el.tagName === "SUMMARY" || el.tagName === "A") return key === "Enter" || key === " ";
  return false;
}

/** A key press (or release) that belongs to the control it landed on: a button, switch or link reached with Tab keeps Space and Enter, so a surface handler must not preventDefault on it (a prevented Space keyup cancels the button's click). */
export function controlKeepsKey(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !viaPointer && !!t && t !== document.body && !isTypingTarget(t) && ownerOf(e.key, t) === "control" && ownKey(t, e.key);
}

interface LsKeys {
  dry: boolean;
  log: { key: string; owner: KeyOwner; ring: boolean; tag: string; role: string; text: string; root: boolean }[];
}

const redispatched = new WeakSet<Event>();
/** The copies the probe sends to the surface only ask "does the surface take this key?": onKey never acts on one
 * (run 6: the copy itself released the clicked slider, so every later arrow went to the surface). */
const probes = new WeakSet<Event>();
let installed = false;
/** Once per window (main.tsx). */
export function installKeyFocus(): () => void {
  if (installed) return () => undefined;
  installed = true;
  const down = (e: Event) => {
    viaPointer = true;
    // The clicked control shows no ring, even when it keeps a key (card T3; index.css).
    const c = (e.target as HTMLElement | null)?.closest?.<HTMLElement>(VALUE + ",button,[role=button],[role=tab],[role=switch],[role=checkbox],[role=radio],input,select,summary,a[href],[tabindex]");
    if (c && !isTypingTarget(c)) c.setAttribute("data-by-pointer", "");
  };
  const onKey = (e: KeyboardEvent) => {
    if (probes.has(e)) return;
    if (e.key === "Tab") {
      viaPointer = false;
      document.querySelectorAll("[data-by-pointer]").forEach((x) => x.removeAttribute("data-by-pointer"));
      return;
    }
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
    if (e.key === "MediaPlayPause") {
      // The play/pause key works while typing too: it is Space for the surface.
      e.preventDefault();
      for (const type of ["keydown", "keyup"]) document.body.dispatchEvent(new KeyboardEvent(type, { key: " ", code: "Space", bubbles: true, cancelable: true }));
      return;
    }
    if (e.key === "Escape" && isTypingTarget(e.target) && !redispatched.has(e)) {
      // Esc in a box: the box restores itself (its own handler), then lets go; the next Esc is the popup's.
      const box = e.target as HTMLElement;
      setTimeout(() => {
        if (document.activeElement === box) release(box);
      }, 0);
    }
    const active = document.activeElement as HTMLElement | null;
    // A clicked value control and one of its own keys: the surface first. A copy goes to the key root;
    // when a surface handler takes it (defaultPrevented) the keys go back to the surface, else the control gets the key.
    if (viaPointer && isValueControl(active) && e.target === active && !redispatched.has(e) && !e.ctrlKey && !e.altKey && !e.metaKey && ownKey(active, e.key)) {
      e.stopImmediatePropagation();
      e.preventDefault();
      const root = active.closest<HTMLElement>("[data-key-root]," + DIALOG) ?? document.body;
      const copy = new KeyboardEvent("keydown", { key: e.key, code: e.code, shiftKey: e.shiftKey, repeat: e.repeat, bubbles: true, cancelable: true });
      redispatched.add(copy);
      probes.add(copy);
      const own = kept.get(active) ?? new Set<string>();
      kept.set(active, own);
      own.delete(e.key);
      root.dispatchEvent(copy);
      if (copy.defaultPrevented) {
        release(active);
        return;
      }
      own.add(e.key);
      const mine = new KeyboardEvent("keydown", { key: e.key, code: e.code, shiftKey: e.shiftKey, repeat: e.repeat, bubbles: true, cancelable: true });
      redispatched.add(mine);
      active.dispatchEvent(mine);
      return;
    }
    if (viaPointer && active && active !== document.body && ownerOf(e.key, active) === "surface" && !isTypingTarget(active)) {
      release(active);
      // The event already points at the clicked control: stop it there and send a copy to
      // whoever holds the focus now, so the control's own key handler never sees it.
      if (e.target === active && document.activeElement !== active) {
        e.stopImmediatePropagation();
        e.preventDefault();
        const copy = new KeyboardEvent("keydown", { key: e.key, code: e.code, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, repeat: e.repeat, bubbles: true, cancelable: true });
        redispatched.add(copy);
        (document.activeElement || document.body).dispatchEvent(copy);
        return;
      }
    }
    const low = e.key.toLowerCase();
    const redo = (low === "y" && !e.shiftKey) || (low === "z" && e.shiftKey);
    if ((low === "z" || low === "y") && (e.ctrlKey || e.metaKey) && !e.altKey && (!isTypingTarget(e.target) || idleBox(e.target as HTMLElement))) { // a commit box with nothing typed in it has no text edit to undo: its value change (arrows, wheel) is the scope's step
      // Unclaimed means no surface handler took it: look after the handlers ran. It steps the scope of
      // the tab that shows (never a hidden one); with nothing there it says so and names the last change elsewhere.
      const at = e.target as Element | null;
      setTimeout(() => {
        if (e.defaultPrevented) return;
        void stepHere(redo ? "redo" : "undo", at, { repeat: e.repeat });
      }, 0);
    }
  };
  // A choice in a select hands the keys back at once (arrows would otherwise change it again).
  const onChange = (e: Event) => {
    const t = e.target as HTMLElement | null;
    if (viaPointer && t?.tagName === "SELECT") release(t);
  };
  // A Tab-focused control keeps its own keys: later listeners (the surface) do not see them.
  const keep = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (!viaPointer && t && t !== document.body && !isTypingTarget(t) && ownerOf(e.key, t) === "control" && ownKey(t, e.key)) e.stopImmediatePropagation();
  };
  window.addEventListener("keydown", keep, false);
  window.addEventListener("pointerdown", down, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("change", onChange, true);
  // A NumberField box has text of its own only after the user typed in it (an input event); the box that ends (Enter, Esc, focus out) has none (C25).
  const onTyped = (e: Event) => { if (e.isTrusted && e.target instanceof Element) typedBoxes.add(e.target); };
  const onUntyped = (e: Event) => { if (e.target instanceof Element) typedBoxes.delete(e.target); };
  window.addEventListener("input", onTyped, true);
  window.addEventListener("focusout", onUntyped, true);
  window.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === "Escape") onUntyped(e); }, false);
  // Dry mode (progress/tools/guards.mjs G-keys): press things and watch where the keys land, while nothing runs.
  const lk = ((window as unknown as { __lsKeys?: LsKeys }).__lsKeys ??= { dry: false, log: [] });
  const dry = (e: Event) => {
    if (!lk.dry) return;
    if (e.type === "keydown") {
      const a = document.activeElement as HTMLElement | null;
      lk.log.push({ key: (e as KeyboardEvent).key, owner: a ? ownerOf((e as KeyboardEvent).key, a) : "surface", ring: !!a?.matches?.(":focus-visible") && getComputedStyle(a).outlineStyle !== "none", tag: a?.tagName ?? "", role: a?.getAttribute("role") ?? "", text: (a?.getAttribute("aria-label") || a?.textContent || "").slice(0, 30), root: !!a?.hasAttribute("data-key-root") });
    }
    e.stopImmediatePropagation();
  };
  const dryTypes = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "contextmenu", "keydown", "keyup"];
  for (const t of dryTypes) window.addEventListener(t, dry, true);
  return () => {
    window.removeEventListener("pointerdown", down, true);
    for (const t of dryTypes) window.removeEventListener(t, dry, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keydown", keep, false);
    window.removeEventListener("change", onChange, true);
    installed = false;
  };
}
