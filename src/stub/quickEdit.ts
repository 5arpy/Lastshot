/**
 * Dev-only stub answers for the viewer's quick edit (src-tauri/src/quick_edit.rs), so the driver can walk
 * the cutting bar, the saves and Undo. A save reports progress like the app does and answers after ~0.6 s;
 * `window.__stub.quickEditFail = "<message>"` makes the next save fail with that message (the error states).
 * LS_STUB_MARKER
 */
import { emit, on } from "./core";
import { VIDEO_SECONDS } from "./media";

const w = window as unknown as { __stub?: Record<string, unknown> };
w.__stub = { ...(w.__stub ?? {}) };
let undoN = 0;
/** Each overwrite's Undo token and the clip it overwrote (Undo answers with that path). */
const undone = new Map<string, string>();

const name = (p: string) => p.split(/[\\/]/).pop() ?? p;
const remembered = (path: string) => {
  const t = `stub-undo-${++undoN}`;
  undone.set(t, path);
  return t;
};

on({
  // Key frames every second, as a game recording with a 1 s GOP has them.
  cut_keyframes: ({ path }) => {
    if (!/\.(mp4|m4v|mov|m4a|mkv|webm)$/i.test(String(path))) return { keys: [], duration: 0, lossless: false, why: "only MP4, MOV, M4A and MKV cut losslessly, so this file is encoded" };
    const keys: number[] = [];
    for (let t = 0; t < VIDEO_SECONDS; t += 1) keys.push(t);
    return { keys, duration: VIDEO_SECONDS, lossless: true };
  },
  quick_edit_save: async ({ args }) => {
    const a = args as { key: string; path: string; parts: [number, number][]; exact?: boolean; crop?: unknown; speed?: number; gain?: number; soundOnly?: boolean; dest: string; turn?: number };
    const fail = w.__stub?.quickEditFail as string | undefined;
    for (let i = 1; i <= 6; i++) {
      await new Promise((r) => setTimeout(r, 100));
      emit("lastshot://editor-export", { key: a.key, progress: i / 6, pass: 1 });
    }
    if (fail) {
      delete w.__stub!.quickEditFail;
      throw fail;
    }
    const lossless = !a.exact && !a.crop && (a.speed ?? 1) === 1 && (a.gain ?? 1) === 1 && /\.(mp4|m4v|mov|m4a|mkv|webm)$/i.test(a.path);
    const starts = a.parts.map(([s]) => (lossless ? Math.floor(s) : s));
    const secs = a.parts.reduce((t, [s, e], i) => t + (e - (lossless ? starts[i] : s)), 0) / (a.speed ?? 1);
    const ext = a.soundOnly ? ".m4a" : ".mp4";
    const path = a.dest === "replace" ? a.path : a.path.replace(/\.[^.\\/]+$/, "") + "_edit" + ext;
    return {
      path,
      file_name: name(path),
      size_bytes: Math.round(secs * 1_200_000),
      duration_seconds: secs,
      width: (a.turn ?? 0) % 180 === 90 ? 360 : 640,
      height: (a.turn ?? 0) % 180 === 90 ? 640 : 360,
      fps: 30,
      video_kbps: 0,
      elapsed_ms: 600,
      attempts: 0,
      route: lossless ? "copy" : "render",
      starts,
      ...(a.dest === "replace" ? { undo: remembered(a.path) } : {}),
    };
  },
  quick_edit_undo: ({ token }) => {
    const p = undone.get(String(token));
    if (!p) throw "That overwrite can no longer be undone: Lastshot was restarted, so the original went to the Recycle Bin.";
    undone.delete(String(token));
    return p;
  },
});
