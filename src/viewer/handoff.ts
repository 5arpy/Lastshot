/**
 * Several files dropped on the tab bar open as ONE viewer tab with the files
 * as its playlist (Shift opens separate tabs, like most browsers' modifier).
 * The drop code makes the tab, then hands the list to it here; the viewer
 * takes it as soon as it mounts (or at once if it already has).
 */
const waiting = new Map<string, string[]>();
const listeners = new Map<string, (list: string[]) => void>();

/** Gives a viewer tab its playlist. */
export function offerQueue(tab: string, list: string[]): void {
  const l = listeners.get(tab);
  if (l) l(list);
  else waiting.set(tab, list);
}

/** The viewer of `tab` asks for its list (now and when one arrives); returns the stop function. */
export function takeQueue(tab: string, on: (list: string[]) => void): () => void {
  const w = waiting.get(tab);
  if (w) {
    waiting.delete(tab);
    on(w);
  }
  listeners.set(tab, on);
  // Files opened together from Explorer: the engine holds their list for this tab.
  void import("../lib/bridge").then((m) => m.lastshot.takeViewerQueue(tab)).then((l) => l.length > 0 && listeners.get(tab) === on && on(l)).catch(() => undefined);
  return () => {
    if (listeners.get(tab) === on) listeners.delete(tab);
  };
}
