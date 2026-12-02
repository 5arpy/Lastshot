/**
 * Hand mode of the viewer: the plain wheel zooms at the pointer and a plain drag pans the
 * picture (no Ctrl or Alt). One value for the session, shared by every open viewer (main
 * window, own window, hub); the setting "Always start in Hand mode" is the value a session
 * starts with.
 */
let session: boolean | null = null;
const EVENT = "lastshot-viewer-hand";

/** The mode now: what was chosen this session, else the setting. */
export const readHand = (always: boolean): boolean => session ?? always;

export function setHand(on: boolean): void {
  session = on;
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(EVENT, { detail: on }));
}

/** Every viewer follows a change made in another one. */
export function onHandChange(f: (on: boolean) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const h = (e: Event) => f(!!(e as CustomEvent<boolean>).detail);
  window.addEventListener(EVENT, h);
  return () => window.removeEventListener(EVENT, h);
}

/** Tests only. */
export const resetHand = (): void => {
  session = null;
};
