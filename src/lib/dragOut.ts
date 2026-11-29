/**
 * Files our own windows are dragging out right now (a native shell drag of
 * real paths). When one lands on another part of the app and the window
 * cannot read the paths from the drop, these are the ones that were dragged.
 */
let current: { paths: string[]; until: number } = { paths: [], until: 0 };

/** Call when a native file drag starts; the paths stay valid a few seconds after it ends. */
export function noteDragOut(paths: string[], now = Date.now()): void {
  current = { paths: [...paths], until: now + 60_000 };
}
/** The drag finished (dropped or cancelled): they stay readable for a moment for the drop event. */
export function endDragOut(now = Date.now()): void {
  current.until = Math.min(current.until, now + 3500);
}
/** The paths of the drag in progress or just ended, else none. */
export function draggedOut(now = Date.now()): string[] {
  return now <= current.until ? current.paths : [];
}
