/**
 * Where each viewer tab was, so a tab the shell restores at start comes back paused at its spot (not at 0:00).
 * Separate from "resume where you left off" (per file, for long files, with its own ask/always/never): this is the
 * tab's own place, any length, any position, kept for the tabs of the last session.
 */
const KEY = "lastshot.viewer.tabPlace";
const MAX = 64;
type Place = { p: string; t: number; at: number };

function read(): Record<string, Place> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "{}");
    return v && typeof v === "object" ? (v as Record<string, Place>) : {};
  } catch {
    return {};
  }
}

/** Remembers that tab `tabId` shows `path` at `t` seconds. */
export function writeTabPlace(tabId: string, path: string, t: number): void {
  if (!tabId || !Number.isFinite(t)) return;
  const all = read();
  all[tabId] = { p: path, t: Math.max(0, t), at: Date.now() };
  const ids = Object.keys(all);
  if (ids.length > MAX) ids.sort((a, b) => all[a].at - all[b].at).slice(0, ids.length - MAX).forEach((id) => delete all[id]);
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage full: the tab starts at 0 */
  }
}

/** The place tab `tabId` had for `path` (null when it showed another file, or nothing was kept). */
export function readTabPlace(tabId: string, path: string): number | null {
  const v = read()[tabId];
  return v && v.p === path && Number.isFinite(v.t) ? v.t : null;
}
