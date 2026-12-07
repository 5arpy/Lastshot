/**
 * "Open in editor" requests, app-wide. Any window posts one (the library,
 * a snip, a frame); the editor that is showing, in whichever window, takes
 * each request once. Requests live in localStorage, which every Lastshot
 * window shares, so one made before the main window exists (app started in
 * the tray) waits for it, and a remounted editor never sees an old one again.
 */

export type EditorMode = "open" | "add" | "bin";

/**
 * What the sender wants done once the clip is open: "vertical" lays a 9:16
 * window over it (Make vertical short), "export" opens the Export panel.
 */
export type EditorIntent = "vertical" | "export";

export interface EditorRequest {
  id: string;
  paths: string[];
  /**
   * "open": a clip becomes its own project; "add": goes onto the open one;
   * "bin": waits in the open project's media bin (the editor stays as it is).
   */
  mode?: EditorMode;
  flushMs?: number;
  /** A part to keep (the viewer's in-out), seconds into the clip. */
  range?: { start: number; end: number };
  /** The kept parts of a quick edit with holes (seconds into the clip, in order): they go onto the timeline back to back. */
  parts?: [number, number][];
  intent?: EditorIntent;
  /** A transparent picture of the marks made in the snip, laid over the picture as its own object ("Marks"). */
  marks?: string;
  at: number;
}

const KEY = "lastshot.editor.inbox";
const WAKE = "lastshot://editor-inbox";
/** Older requests are dropped (an app closed before the editor showed). */
const MAX_AGE = 10 * 60_000;

/** Requests this window could not store (storage full or blocked). */
const local: EditorRequest[] = [];
let seq = 0;

function read(): EditorRequest[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v as EditorRequest[]).filter((r) => r && Array.isArray(r.paths)) : [];
  } catch {
    return [];
  }
}

/** Clips sent to the media bin wait a day for the editor to show. */
const BIN_MAX_AGE = 24 * 3600_000;
const fresh = (r: EditorRequest) => Date.now() - r.at < (r.mode === "bin" ? BIN_MAX_AGE : MAX_AGE);

/** Queues a request and wakes every window's editor. */
export function postToEditor(paths: string[], opts: { mode?: EditorMode; flushMs?: number; range?: { start: number; end: number }; parts?: [number, number][]; intent?: EditorIntent; marks?: string } = {}): void {
  if (!paths.length) return;
  const req: EditorRequest = { id: `${Date.now().toString(36)}-${(seq += 1)}-${Math.random().toString(36).slice(2, 6)}`, paths, ...opts, at: Date.now() };
  try {
    localStorage.setItem(KEY, JSON.stringify([...read().filter(fresh), req]));
  } catch {
    local.push(req);
  }
  window.dispatchEvent(new Event(WAKE));
  void window.__TAURI__?.event.emit?.(WAKE, null).catch(() => undefined);
}

export function hasEditorRequests(pick: (r: EditorRequest) => boolean = () => true): boolean {
  return local.some(pick) || read().some((r) => fresh(r) && pick(r));
}

/** Takes (and clears) the waiting requests `pick` wants (all by default), oldest first. */
export function takeEditorRequests(pick: (r: EditorRequest) => boolean = () => true): EditorRequest[] {
  const mine = local.filter(pick);
  const keepLocal = local.filter((r) => !pick(r));
  local.splice(0, local.length, ...keepLocal);
  const stored = read();
  const list = [...mine, ...stored.filter(pick)];
  const rest = stored.filter((r) => !pick(r) && fresh(r));
  if (!list.length) return [];
  try {
    if (rest.length) localStorage.setItem(KEY, JSON.stringify(rest));
    else localStorage.removeItem(KEY);
  } catch {
    /* nothing stored */
  }
  return list.filter(fresh);
}

/** Calls `cb` when a request may be waiting (this window, another one, or the backend). */
export function onEditorRequest(cb: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY && e.newValue && e.newValue !== "[]") cb();
  };
  window.addEventListener(WAKE, cb);
  window.addEventListener("storage", onStorage);
  let off: (() => void) | undefined;
  let dead = false;
  void window.__TAURI__?.event
    .listen(WAKE, () => cb())
    .then((u) => (dead ? u() : (off = u)))
    .catch(() => undefined);
  return () => {
    dead = true;
    window.removeEventListener(WAKE, cb);
    window.removeEventListener("storage", onStorage);
    off?.();
  };
}
