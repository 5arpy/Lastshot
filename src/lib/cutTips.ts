import { isTextField } from "./keyFocus";

// Text that is cut off always has its full text as a tooltip (card app-keys-after-click, second check finding 6).
// One rule for every element in the app: when the pointer (or keyboard focus) reaches a piece of text that does not fit
// (an ellipsis, a clipped box) and neither it nor a parent has a title, the full text becomes its title.
// The guard (progress/tools/guards.mjs G4) hovers every cut element and fails when it still has no tooltip.

/** True when the element's text is cut by its box: wider than a box that clips it, or a clamped block cut below (line-clamp, F30). */
export function isCut(el: Element): boolean {
  const e = el as HTMLElement;
  if (!e.scrollWidth && !e.clientWidth) return false;
  const s = getComputedStyle(e);
  const clamp = s.webkitLineClamp;
  if (clamp && clamp !== "none" && e.scrollHeight > e.clientHeight + 1 && s.overflow !== "visible") return true;
  if (e.scrollWidth <= e.clientWidth + 1) return false;
  return s.overflowX !== "visible";
}

/** The text a tip shows: the element's words on one line, at most 600 characters. */
const tipText = (e: Element) => (e.textContent || "").replace(/\s+/g, " ").trim().slice(0, 600);

/** Gives `el` (or the nearest cut element above it, up to a few levels) its full text as a title. Returns the element titled. */
export function tipCutText(el: Element | null): HTMLElement | null {
  let e = el as HTMLElement | null;
  for (let i = 0; e && e !== document.body && i < 4; i++, e = e.parentElement) {
    if (e.hasAttribute("data-cut-tip")) {
      e.setAttribute("title", tipText(e));
      return e;
    }
    if (e.hasAttribute("title") || e.closest("[title]")) return null;
    // A tab's name has the tab hover card (TabStrip), which shows the whole name: no second tooltip.
    if (e.closest("[data-tab]")) return null;
    if (isTextField(e)) return null;
    if (isCut(e)) {
      const t = tipText(e);
      if (!t) return null;
      e.setAttribute("title", t);
      e.setAttribute("data-cut-tip", "");
      return e;
    }
  }
  return null;
}

let installed = false;
/** Once per window (main.tsx). */
export function installCutTips(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const over = (ev: Event) => void tipCutText(ev.target as Element | null);
  window.addEventListener("pointerover", over, true);
  window.addEventListener("focusin", over, true);
  // A title this rule set goes stale when the text changes or fits again: drop it on leave.
  window.addEventListener(
    "pointerout",
    (ev) => {
      const t = (ev.target as HTMLElement | null)?.closest?.("[data-cut-tip]") as HTMLElement | null;
      if (t && !isCut(t)) {
        t.removeAttribute("title");
        t.removeAttribute("data-cut-tip");
      }
    },
    true,
  );
}

/** A box whose cut text is in a child the pointer can never reach (a clip's name is pointer-events-none): the box wears the full text as its title.
 *  Call it from the box's onPointerEnter; it is recomputed every time, so a title never goes stale after a zoom. */
export function tipCutInside(box: HTMLElement | null): void {
  if (!box) return;
  let text = "";
  for (const c of box.querySelectorAll<HTMLElement>("*")) {
    if (!isCut(c) || isTextField(c) || c.closest("[title]") !== box && c.closest("[title]")) continue;
    text = (c.textContent || "").replace(/\s+/g, " ").trim();
    if (text) break;
  }
  if (text) {
    box.setAttribute("title", text);
    box.setAttribute("data-cut-tip-in", "");
  } else if (box.hasAttribute("data-cut-tip-in")) {
    box.removeAttribute("title");
    box.removeAttribute("data-cut-tip-in");
  }
}
