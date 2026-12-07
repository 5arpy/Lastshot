/**
 * The key being pressed, and which controls were reached by the keyboard
 * (Tab, the arrows): only those take Enter for themselves. Chromium
 * turns :focus-visible on for a clicked button the moment a key is pressed, so
 * the ring cannot tell a click from a Tab: the way focus came is kept instead.
 * A control clicked, or given focus back after a menu that was clicked open,
 * is not one of them; one reached with Tab keeps it through its menu.
 */
let lastKey = "";
export const lastKeyNow = () => lastKey;
let navKey = "";
const kbReached = new WeakSet<Element>();
let watching = false;
function watchKeys() {
  if (watching || typeof window === "undefined" || typeof document === "undefined") return;
  watching = true;
  window.addEventListener(
    "keydown",
    (e) => {
      lastKey = e.key;
      navKey = /^(Tab|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End)$/.test(e.key) ? e.key : "";
    },
    true,
  );
  window.addEventListener("keyup", () => (lastKey = ""), true);
  window.addEventListener("blur", () => (lastKey = ""));
  window.addEventListener(
    "pointerdown",
    () => {
      navKey = "";
      const a = document.activeElement;
      if (a) kbReached.delete(a);
    },
    true,
  );
  document.addEventListener(
    "focusin",
    (e) => {
      const t = e.target as Element | null;
      if (!t) return;
      if (navKey) kbReached.add(t);
      else if (!lastKey) kbReached.delete(t);
    },
    true,
  );
}
watchKeys();
/** Tests only: the key being pressed and whether the focused control was reached with the keyboard. */
let testReached: boolean | null = null;
export function setLastKeyForTest(k: string, reached = false) {
  lastKey = k;
  testReached = reached;
}
export const reachedByKeys = (el: Element) => (testReached !== null ? testReached : kbReached.has(el));

