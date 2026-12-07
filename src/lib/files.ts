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
  /** When it was made (0 or missing = unknown; `dc:` searches read it). */
  createdMs?: number;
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

export interface KnownFolders {
  /** desktop, documents, downloads, pictures, videos, music, home, appdata, localappdata, temp. */
  folders: Record<string, string>;
  env: Record<string, string>;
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
export const EVT_FS_SEARCH = "lastshot://fs-search";
let searchSeq = Math.floor(Math.random() * 1e9);

export interface SearchBatch {
  id: number;
  items: FsEntry[];
  scanned: number;
  /** Folders opened, folders that could not be opened, and the folder being read (progress ticks arrive with no items). */
  folders?: number;
  denied?: number;
  at?: string;
  done: boolean;
}
const DROP_MESSAGE = "lastshot-drop:";

export const EVT_PC_INDEX = "lastshot://pc-index";
/** The whole-PC index (src-tauri/src/pc_index.rs): off until the user turns it on. */
export interface IndexStatus {
  /** "off", "loading", "building", "ready". */
  state: string;
  /** The setting (Settings › Files). */
  on: boolean;
  /** Catching up with the disk after a start or a missed burst of changes. */
  checking: boolean;
  entries: number;
  scanned: number;
  drives: string[];
  builtAt: number;
  buildMs: number;
  /** Waiting while a full-screen app is in front. */
  paused: boolean;
  /** The memory cap was reached: some names are not in it. */
  full: boolean;
  bytes: number;
  capBytes: number;
  fileBytes: number;
  /** About how much memory turning it on takes (MB). */
  estimateMb: number;
}
/** A drive Settings › Files offers for the index. */
export interface IndexDrive {
  root: string;
  label: string;
  /** "SATA", "NVMe", "USB", "SD card", "virtual"… */
  bus: string;
  /** Fixed and internal (the default choice; watched for changes). */
  internal: boolean;
  chosen: boolean;
  usedBytes: number;
}
export const INDEX_OFF: IndexStatus = { state: "off", on: false, checking: false, entries: 0, scanned: 0, drives: [], builtAt: 0, buildMs: 0, paused: false, full: false, bytes: 0, capBytes: 0, fileBytes: 0, estimateMb: 0 };
export interface PcResult {
  items: FsEntry[];
  total: number;
  /** No ready index: search live instead (`searchStream` with `pc`). */
  partial: boolean;
  ms: number;
  status: IndexStatus;
}

/** The Pro build's index module, loaded on first use (never in the free build). */
async function pcIndexApi() {
  if (!__PRO__) return null;
  return (await import("lastshot-pro")).default.pcIndex ?? null;
}

export const fs = {
  /** Every drive (This PC). */
  drives: (): Promise<DriveInfo[]> => (isTauri() ? invoke("fs_drives") : Promise.resolve([])),
  /** Windows' own folders by name and the usual environment variables (no disk reads). */
  knownFolders: (): Promise<KnownFolders> => (isTauri() ? invoke("fs_known_folders") : Promise.resolve({ folders: {}, env: {} })),
  /** Volume + file ids (NTFS, ReFS) that survive a rename; null where a drive has none. */
  fileIds: (paths: string[]): Promise<(string | null)[]> => (isTauri() ? invoke("file_ids", { paths }) : Promise.resolve(paths.map(() => null))),
  listDir: (path: string, showHidden = false): Promise<FsEntry[]> =>
    isTauri() ? invoke("fs_list_dir", { path, showHidden }) : Promise.resolve([]),
  search: (roots: string[], query: string, limit = 500): Promise<FsEntry[]> =>
    isTauri() ? invoke("fs_search", { roots, query, limit }) : Promise.resolve([]),
  /**
   * Streamed search below `roots` (Rust, several threads): `onBatch` gets hits as
   * they are found (shallow folders first) and a last call with `done`. The
   * returned function cancels it; call it when the query changes.
   */
  searchStream: (roots: string[], query: string, onBatch: (b: SearchBatch) => void, opts: { limit?: number; hidden?: boolean; pc?: boolean } = {}): (() => void) => {
    const t = window.__TAURI__;
    if (!isTauri() || !t) {
      onBatch({ id: 0, items: [], scanned: 0, done: true });
      return () => undefined;
    }
    const id = ++searchSeq;
    let off: (() => void) | undefined;
    let ended = false;
    const end = () => {
      ended = true;
      off?.();
      off = undefined;
    };
    void t.event
      .listen<SearchBatch>(EVT_FS_SEARCH, (e) => {
        if (ended || e.payload?.id !== id) return;
        if (e.payload.done) end();
        onBatch(e.payload);
      })
      .then((u) => {
        off = u;
        if (ended) return end();
        invoke("fs_search_start", { id, roots, query, limit: opts.limit ?? 5000, hidden: opts.hidden ?? false, pc: opts.pc ?? false }).catch(() => {
          if (!ended) onBatch({ id, items: [], scanned: 0, done: true });
          end();
        });
      })
      .catch(() => onBatch({ id, items: [], scanned: 0, done: true }));
    return () => {
      if (ended) return;
      end();
      invoke("fs_search_cancel", { id }).catch(() => undefined);
    };
  },
  // The opt-in whole-PC name index is Lastshot Plus: the Pro build's module answers (`ProModule.pcIndex`);
  // the free build has none, so these say "off" and the page searches live.
  /** The whole-PC index (built on first use): the best `limit` names for `query`, best first. */
  pcSearch: async (query: string, limit = 800): Promise<PcResult> =>
    (await pcIndexApi())?.search(query, limit) ?? { items: [], total: 0, partial: true, ms: 0, status: INDEX_OFF },
  /** `start`: load the index now if it is on (never builds one that is off). */
  pcIndexStatus: async (start = false): Promise<IndexStatus> => (await pcIndexApi())?.status(start) ?? INDEX_OFF,
  /** Turn the index on or off (off deletes it), pick drives (empty = internal drives), set the memory cap (MB). */
  pcIndexConfigure: async (c: { on?: boolean; drives?: string[]; capMb?: number }): Promise<IndexStatus> => (await pcIndexApi())?.configure(c) ?? INDEX_OFF,
  pcIndexRebuild: async (): Promise<IndexStatus> => (await pcIndexApi())?.rebuild() ?? INDEX_OFF,
  pcIndexDrives: async (): Promise<IndexDrive[]> => (await pcIndexApi())?.drives() ?? [],
  /** The index's progress and state as it changes; returns the remover. */
  onIndexStatus: (f: (s: IndexStatus) => void): (() => void) => {
    const t = window.__TAURI__;
    if (!isTauri() || !t) return () => undefined;
    let off: (() => void) | undefined;
    let gone = false;
    void t.event.listen<IndexStatus>(EVT_PC_INDEX, (e) => f(e.payload)).then((u) => (gone ? u() : (off = u)));
    return () => {
      gone = true;
      off?.();
    };
  },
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
  /** The clipboard as text; the stub session lets a journey set window.__stubClipText (the real app never does). */
  clipboardText: (): Promise<string> => {
    const stub = (window as unknown as { __stubClipText?: string }).__stubClipText;
    return typeof stub === "string" ? Promise.resolve(stub) : navigator.clipboard.readText().catch(() => "");
  },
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
