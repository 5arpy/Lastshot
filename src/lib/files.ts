/**
 * The file-explorer side of the bridge: list folders, search names, copy and
 * move like File Explorer, put deleted items back, Windows' "Open with" and
 * Properties, native file drags out, and the real paths of dropped files.
 */
import { isTauri } from "./bridge";
import { endDragOut, noteDragOut } from "./dragOut";

export interface FsEntry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  modifiedMs: number;
  hidden: boolean;
  readonly: boolean;
}

export interface DriveInfo {
  /** "C:\\" */
  root: string;
  label: string;
  kind: "fixed" | "removable" | "network" | "disc" | "other";
  totalBytes: number;
  freeBytes: number;
}

export interface DroppedItem {
  path: string;
  dir: boolean;
}

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const t = window.__TAURI__;
  if (!t) return Promise.reject(new Error("Tauri API unavailable"));
  return t.core.invoke<T>(cmd, args);
}

export const EVT_DROP_PATHS = "lastshot://drop-paths";
const DROP_MESSAGE = "lastshot-drop:";

export const fs = {
  /** Every drive (This PC). */
  drives: (): Promise<DriveInfo[]> => (isTauri() ? invoke("fs_drives") : Promise.resolve([])),
  /** Volume + file ids (NTFS, ReFS) that survive a rename; null where a drive has none. */
  fileIds: (paths: string[]): Promise<(string | null)[]> => (isTauri() ? invoke("file_ids", { paths }) : Promise.resolve(paths.map(() => null))),
  listDir: (path: string, showHidden = false): Promise<FsEntry[]> =>
    isTauri() ? invoke("fs_list_dir", { path, showHidden }) : Promise.resolve([]),
  search: (roots: string[], query: string, limit = 500): Promise<FsEntry[]> =>
    isTauri() ? invoke("fs_search", { roots, query, limit }) : Promise.resolve([]),
  /** Copies or moves into `dest` (a clips folder). Returns [from, to] pairs. */
  transfer: (paths: string[], dest: string, mode: "copy" | "move"): Promise<[string, string][]> =>
    invoke("fs_transfer", { paths, dest, mode }),
  /** Puts deleted items back from the Recycle Bin; returns where they landed. */
  restore: (paths: string[]): Promise<string[]> => invoke("fs_restore", { paths }),
  openWith: (path: string): Promise<void> => invoke("fs_open_with", { path }),
  properties: (path: string): Promise<void> => invoke("fs_properties", { path }),
  /** Undo of a move: puts `[from, to]` items back at `from`. */
  moveBack: (pairs: [string, string][]): Promise<number> => invoke("fs_move_back", { pairs }),
  /** Files on the clipboard as File Explorer sees them (cut = move on paste). */
  setClipboard: (paths: string[], cut: boolean): Promise<void> => invoke("fs_set_clipboard", { paths, cut }),
  clipboardFiles: (): Promise<{ paths: string[]; cut: boolean }> =>
    isTauri() ? invoke("fs_clipboard_files") : Promise.resolve({ paths: [], cut: false }),
  /** Native drag of real files (call in `dragstart` after `preventDefault`). */
  startDrag: (paths: string[]): Promise<void> => {
    if (!isTauri()) return Promise.resolve();
    noteDragOut(paths);
    return invoke<void>("start_file_drag", { paths }).finally(endDragOut);
  },
};

type WebviewBridge = { postMessageWithAdditionalObjects?: (msg: string, objs: unknown) => void };

/**
 * Tauri's own IPC also reads every web message and logs "JSON error: …" for
 * ours (it is not an IPC call). Hide exactly that line for a moment after
 * each drop message, so real errors stay visible. Exported for tests.
 */
let muteUntil = 0;
let filtering = false;
export function muteIpcNoise(now = Date.now(), con: Pick<Console, "error"> = console): void {
  muteUntil = now + 2000;
  if (filtering) return;
  filtering = true;
  const real = con.error.bind(con);
  con.error = (...args: unknown[]) => {
    if (Date.now() < muteUntil && args.length === 1 && typeof args[0] === "string" && args[0].startsWith("JSON error:")) return;
    real(...args);
  };
}

/**
 * The real paths of files and folders dropped on the page (an HTML `File`
 * has none). Empty when the window cannot tell (a browser, an old WebView2).
 */
export function droppedPaths(dt: DataTransfer | null): Promise<DroppedItem[]> {
  return readDrop(dt).then((r) => r.items);
}

/** Why the paths of a drop could not be read (for the message the user sees). */
export type DropFail = "no-files" | "no-bridge" | "post-failed" | "no-answer" | "empty-answer";
export interface DropRead {
  items: DroppedItem[];
  why?: DropFail;
}

/** What the user is told when a drop could not be read, saying what really failed. */
export function dropFailText(why: DropFail | undefined): string {
  switch (why) {
    case "no-bridge":
      return "This window cannot read where dropped files are (it is not running inside Lastshot's shell). Use the + button, Open a clip or picture.";
    case "post-failed":
      return "The window refused to hand the files over. Drag them again, or use the + button, Open a clip or picture.";
    case "no-answer":
      return "Lastshot's window did not answer in 3 seconds when asked where the files are. Drag them again; if it keeps happening, restart Lastshot.";
    case "empty-answer":
      return "Windows says these are not files on disk (a zip entry, an email attachment or a web image). Save them first, then drop them.";
    default:
      return "Windows did not say where they are. Drag them again, or use the + button, Open a clip or picture.";
  }
}

/** Both bridge answers as items: the shell's own ({items}) or the editor's ({paths}, `isDir` decides the folders). */
export function itemsFromAnswer(p: { items?: DroppedItem[]; paths?: string[] } | undefined, isDir: (path: string) => boolean): DroppedItem[] {
  if (!p) return [];
  if (Array.isArray(p.items)) return p.items;
  return (p.paths ?? []).filter(Boolean).map((path) => ({ path, dir: isDir(path) }));
}

/**
 * Like {@link droppedPaths}, but says why it found nothing. Two bridges can
 * answer (explorer_fs for every window, editor_media for the shell's windows);
 * if the first is silent after 1.2 s the second one is asked as well.
 */
export function readDrop(dt: DataTransfer | null): Promise<DropRead> {
  const files = Array.from(dt?.files ?? []);
  const wv = (window as unknown as { chrome?: { webview?: WebviewBridge } }).chrome?.webview;
  const t = window.__TAURI__;
  if (!files.length) return Promise.resolve({ items: [], why: "no-files" });
  if (!wv?.postMessageWithAdditionalObjects || !t) return Promise.resolve({ items: [], why: "no-bridge" });
  const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return new Promise((resolve) => {
    let off: (() => void) | undefined;
    let done = false;
    const timers: number[] = [];
    const finish = (r: DropRead) => {
      if (done) return;
      done = true;
      timers.forEach((x) => window.clearTimeout(x));
      off?.();
      resolve(r);
    };
    const post = (msg: string) => {
      try {
        muteIpcNoise();
        wv.postMessageWithAdditionalObjects?.(msg, files);
        return true;
      } catch {
        return false;
      }
    };
    timers.push(window.setTimeout(() => finish({ items: [], why: "no-answer" }), 3000));
    void t.event
      .listen<{ id: string; items?: DroppedItem[]; paths?: string[] }>(EVT_DROP_PATHS, (e) => {
        if (e.payload?.id !== id) return;
        const items = itemsFromAnswer(e.payload, (p) => !/\.[a-z0-9]{1,6}$/i.test(p));
        finish(items.length ? { items } : { items: [], why: "empty-answer" });
      })
      .then((u) => {
        off = u;
        if (done) return u();
        if (!post(DROP_MESSAGE + id)) return finish({ items: [], why: "post-failed" });
        timers.push(window.setTimeout(() => post(JSON.stringify({ lastshotDrop: id })), 1200));
      });
  });
}

/** Does this drag carry files or folders from outside the page? */
export const dragHasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types).includes("Files");

// ------------------------------------------------------------------ kinds

export type FileKind = "video" | "picture" | "audio" | "doc" | "archive" | "other";
const KINDS: [FileKind, RegExp][] = [
  ["video", /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ts|mts)$/i],
  ["picture", /\.(png|jpe?g|gif|webp|bmp|tiff?|ico|avif|heic)$/i],
  ["audio", /\.(wav|mp3|m4a|aac|flac|ogg|opus|wma)$/i],
  ["doc", /\.(txt|md|pdf|docx?|xlsx?|pptx?|json|csv|log|rtf)$/i],
  ["archive", /\.(zip|7z|rar|tar|gz|xz)$/i],
];
export function fileKind(name: string): FileKind {
  for (const [k, re] of KINDS) if (re.test(name)) return k;
  return "other";
}
/** Pictures the WebView can show as thumbnails. */
export const isShowablePicture = (name: string) => /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(name);
/** Videos the library treats as clips (scanned, with thumbnails and the editor). */
export const isClipVideo = (name: string) => /\.(mp4|mov|m4v)$/i.test(name);

/** "name.ext" → [stem, ".ext"] (folders and dot-files keep their whole name). */
export function splitExt(name: string, dir = false): [string, string] {
  if (dir) return [name, ""];
  const i = name.lastIndexOf(".");
  return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ""];
}

/**
 * What a drop does, like File Explorer: Ctrl copies, Shift moves, otherwise
 * move on the same drive and copy to another drive.
 */
export function dropMode(src: string, dest: string, keys: { ctrlKey: boolean; shiftKey: boolean }): "copy" | "move" {
  if (keys.ctrlKey && !keys.shiftKey) return "copy";
  if (keys.shiftKey && !keys.ctrlKey) return "move";
  const drive = (p: string) => (/^[a-z]:/i.test(p) ? p.slice(0, 2).toLowerCase() : p.replace(/\//g, "\\").split("\\").slice(0, 4).join("\\").toLowerCase());
  return drive(src) === drive(dest) ? "move" : "copy";
}
