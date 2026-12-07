/**
 * Stub of the live parts of the backend the viewer playlist needs (card playlist, round-3 gaps):
 * a clip added or deleted from outside (the real watcher's `lastshot://library-delta`), the clipboard's files, and viewer_write_text.
 * Helpers on `window.__stub`: addClip({folder, name, kind}), removeClip(path), setClipboardFiles(paths, cut?), writtenText(path).
 * Ops are kept in the session (survive `reload`, never the user's disk). LS_STUB_MARKER
 */
import type { ClipMetadata } from "../lib/types";
import { CLIPS, CLIPS_ROOT, libSeq } from "./library";
import { emit, keep, on } from "./core";

export type FileKind = "video" | "image" | "audio" | "other";
type Op = { add: { path: string; kind: FileKind; size: number; ms: number } } | { rm: string };
export interface LiveFile { path: string; size: number; ms: number }

const norm = (p: string) => p.replace(/[\\/]+$/, "");
const lc = (p: string) => norm(p).toLowerCase();
const dirOf = (p: string) => p.replace(/\\[^\\]*$/, "");
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

const ops = keep<Op[]>("live-ops", () => []);
/** Files that are not library clips (pictures, other folders) added from outside. */
const extra: LiveFile[] = [];
/** Paths deleted from outside (any seeded or added file). */
const gone = new Set<string>();

const clipFor = (path: string, size: number, ms: number): ClipMetadata => {
  const name = path.split("\\").pop() || path;
  const rel = lc(path).startsWith(lc(CLIPS_ROOT) + "\\") ? path.slice(CLIPS_ROOT.length + 1).split("\\") : [];
  return {
    id: "stub-live-" + (CLIPS.length + 1), path, file_name: name, title: name.replace(/\.[^.]+$/, ""), duration_seconds: 15,
    size_bytes: size, created_unix_ms: ms, width: 1920, height: 1080, fps: 60, has_audio: true,
    game: rel.length > 1 ? rel[0] : null, thumbnail: null, favorite: false, tags: [],
  };
};
const inLibrary = (path: string, kind: FileKind) => kind === "video" && lc(path).startsWith(lc(CLIPS_ROOT) + "\\");

function apply(op: Op): { added: ClipMetadata[]; removed: string[]; dir: string; shots: boolean } {
  if ("add" in op) {
    const { path, kind, size, ms } = op.add;
    if (inLibrary(path, kind)) {
      const c = clipFor(path, size, ms);
      CLIPS.push(c);
      return { added: [c], removed: [], dir: dirOf(path), shots: false };
    }
    extra.push({ path, size, ms });
    return { added: [], removed: [], dir: dirOf(path), shots: kind === "image" };
  }
  const path = op.rm;
  const ci = CLIPS.findIndex((c) => c.path === path);
  if (ci >= 0) CLIPS.splice(ci, 1);
  const ei = extra.findIndex((f) => f.path === path);
  if (ei >= 0) extra.splice(ei, 1);
  gone.add(path);
  return { added: [], removed: ci >= 0 ? [path] : [], dir: dirOf(path), shots: /\.(png|jpe?g|gif|webp|bmp)$/i.test(path) };
}

const run = (op: Op, tell: boolean): void => {
  const r = apply(op);
  if (!tell) return;
  ops.set([...ops.get(), op]);
  emit("lastshot://library-delta", { seq: 1 + ops.get().length, added: r.added, changed: [], removed: r.removed, renamed: [], dirs: [r.dir], folders: false, shots: r.shots, reset: false });
};
ops.get().forEach((o) => run(o, false)); // a reload replays what was done

/** Files added from outside in `dir`, and whether a path was deleted: disk.ts applies them to its listing. */
export const liveExtra = (dir: string): LiveFile[] => extra.filter((f) => lc(dirOf(f.path)) === lc(dir));
export const isGone = (path: string): boolean => gone.has(path);

const kindOf = (name: string): FileKind => (/\.(png|jpe?g|gif|webp|bmp)$/i.test(name) ? "image" : /\.(mp3|wav|flac|ogg|m4a)$/i.test(name) ? "audio" : /\.(mp4|mkv|webm|mov|avi|ts)$/i.test(name) ? "video" : "other");

const clipboard = keep<{ paths: string[]; cut: boolean }>("clipboard-files", () => ({ paths: [], cut: false }));
const texts = keep<Record<string, string>>("viewer-texts", () => ({}));

const api = {
  /** folder: a full path, or a game folder name under the clips folder. kind defaults from the name's extension. */
  addClip: ({ folder, name, kind, size, ms }: { folder: string; name: string; kind?: FileKind; size?: number; ms?: number }): string => {
    const dir = /^[a-z]:/i.test(folder) ? norm(folder) : CLIPS_ROOT + "\\" + folder;
    const k = kind ?? kindOf(name);
    const path = dir + "\\" + name;
    gone.delete(path);
    run({ add: { path, kind: k, size: size ?? (k === "image" ? 900_000 : 20_000_000), ms: ms ?? NOW } }, true);
    return path;
  },
  removeClip: (path: string): void => run({ rm: path.replace(/\//g, "\\") }, true),
  setClipboardFiles: (paths: string[], cut = false): void => clipboard.set({ paths: [...paths], cut }),
  /** What viewer_write_text stored for a path (undefined: nothing written). */
  writtenText: (path: string): string | undefined => texts.get()[path],
};
libSeq.get = () => 1 + ops.get().length;
// The paths that are gone (the editor flags them "Missing"): removed live, or named to be gone. Every other file is there.
on({ allow_media: ({ paths }) => ((paths as string[] | undefined) ?? []).filter((p) => isGone(p) || /gone before|gone-file/i.test(p)) });
const w = window as unknown as { __stub?: object };
w.__stub ??= {};
/** slowSearch(ms): every Rust-search step waits ms (0 = normal), so "Searching... N files checked" can be seen. */
(w.__stub as Record<string, unknown>).slowSearch = (ms: number) => void ((window as unknown as { __stubSlowSearch?: number }).__stubSlowSearch = ms);
Object.assign(w.__stub, api);

on({
  fs_clipboard_files: () => ({ ...clipboard.get() }),
  fs_set_clipboard: ({ paths, cut }) => clipboard.set({ paths: [...paths], cut: !!cut }),
  copy_clips_to_clipboard: ({ paths }) => clipboard.set({ paths: [...paths], cut: false }),
  // The hub's Copy on a card, and Show in folder (nothing to show in a browser).
  copy_clip_to_clipboard: ({ path }) => clipboard.set({ paths: [String(path)], cut: false }),
  reveal_clip_in_folder: () => null,
  viewer_write_text: ({ path, text }) => {
    if (!/\.m3u8?$/i.test(String(path))) throw new Error("Only playlists (.m3u, .m3u8) can be saved here.");
    texts.set({ ...texts.get(), [path]: String(text) });
    extra.push({ path, size: String(text).length, ms: Date.now() });
  },
  viewer_read_text: ({ path }) => {
    const t = texts.get()[path];
    if (t === undefined) throw new Error("The system cannot find the file specified. (os error 2)");
    return t;
  },
});
