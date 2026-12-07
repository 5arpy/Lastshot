import { keyOf } from "../lib/libraryStore";

/**
 * Who asked for this clip: a tab restored from the saved layout at start never plays or pre-renders by itself (nobody
 * asked to watch yet; Space or a click starts it), while a file the user just opened plays as it always did, even as
 * the very first thing after a fresh start (Open with Lastshot, a double-click in Explorer, the command line, a second
 * start that hands its file to this one, a drop). Told apart by where the open came from, never by user activation:
 * Windows' "Open with" gives the page no click or key, and WebView2 reports the page as activated from the start.
 */
let restored: Map<string, string> | null = null;
const asked = new Set<string>();
// The user's own first click or key in this window. Not navigator.userActivation: WebView2 reports it as already active
// at start (measured on the real exe, 2026-12-06: hasBeenActive true before any input, so restored tabs played).
let touched = false;
if (typeof window !== "undefined") {
  const mark = (e: Event) => {
    if (!e.isTrusted) return;
    touched = true;
    window.removeEventListener("pointerdown", mark, true);
    window.removeEventListener("keydown", mark, true);
  };
  window.addEventListener("pointerdown", mark, true);
  window.addEventListener("keydown", mark, true);
}

/** The tabs the shell restored at start (tab id, path it shows). Only the first call counts. */
export function noteRestored(tabs: Iterable<readonly [string, string]>): void {
  if (restored) return;
  restored = new Map();
  for (const [id, p] of tabs) if (p) restored.set(id, keyOf(p));
}

const heard = new Set<() => void>();
/** The user opened `path` (the open-file path: command line, single instance, Explorer, drop). */
export function noteAsked(path: string): void {
  if (!path) return;
  asked.add(keyOf(path));
  heard.forEach((f) => f());
}
/** Calls `fn` when a file is opened by the user (the command line's answer can come after the viewer mounted). */
export function onAsked(fn: () => void): () => void {
  heard.add(fn);
  return () => heard.delete(fn);
}
// Files opened from the command line or a second start go to the shell in Rust (files.rs request_open): ask for them.
type TauriG = { __TAURI__?: { core?: { invoke?: (c: string) => Promise<unknown> }; event?: { listen?: (e: string, f: (ev: { payload: unknown }) => void) => Promise<unknown> } } };
if (typeof window !== "undefined") {
  const t = (window as unknown as TauriG).__TAURI__;
  void t?.core?.invoke?.("opened_files").then((l) => (Array.isArray(l) ? l : []).forEach((p) => typeof p === "string" && noteAsked(p))).catch(() => undefined);
  void t?.event?.listen?.("lastshot://opened", (ev) => typeof ev.payload === "string" && noteAsked(ev.payload))?.catch?.(() => undefined);
}

/** True while the clip in `tabId` is one restored at start that nobody has asked for yet: it shows its first frame and waits. */
export function waitsForUser(tabId: string, path: string): boolean {
  if (!path || asked.has(keyOf(path))) return false;
  if (touched) return false;
  // Before the shell has said which tabs it restored, a viewer that mounts is one of them (the first real layout).
  if (!restored) return true;
  return restored.get(tabId) === keyOf(path);
}

/**
 * True when the clip in `tabId` is one the shell restored at start and nobody opened this run, also after the user's
 * first click (clicking the tab, or "Load" on a tab kept asleep): such a tab comes back paused at its spot, never playing.
 */
export function restoredHere(tabId: string, path: string): boolean {
  if (!path || asked.has(keyOf(path))) return false;
  if (!restored) return !touched;
  return restored.get(tabId) === keyOf(path);
}

/** Tests only. */
export function resetStartGate(): void {
  restored = null;
  asked.clear();
  touched = false;
}
