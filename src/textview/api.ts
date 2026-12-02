/**
 * The text tab's side of the bridge (src-tauri/src/textfile.rs). In a browser
 * (the vite dev server, tests) a small simulation answers instead.
 */
import { isTauri } from "../lib/bridge";

export interface TextFile {
  text: string;
  bytes: number;
  modifiedMs: number;
  /** Not editable here (too big, not UTF-8, a read-only file); `note` says why. */
  readonly: boolean;
  /** Only the start of a very big file is shown. */
  truncated: boolean;
  crlf: boolean;
  bom: boolean;
  note: string;
}

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const t = window.__TAURI__;
  if (!t) return Promise.reject(new Error("Tauri API unavailable"));
  return t.core.invoke<T>(cmd, args);
}

const sim = new Map<string, { text: string; ms: number }>();
const simFile = (path: string): { text: string; ms: number } => {
  let f = sim.get(path);
  if (!f) {
    f = { text: `Preview of ${path}\n\nA text file shows here in the app.\n`.repeat(3), ms: Date.now() };
    sim.set(path, f);
  }
  return f;
};

export const textApi = {
  read: (path: string): Promise<TextFile> =>
    isTauri()
      ? invoke("text_read", { path })
      : Promise.resolve().then(() => {
          const f = simFile(path);
          return { text: f.text, bytes: f.text.length, modifiedMs: f.ms, readonly: false, truncated: false, crlf: false, bom: false, note: "" };
        }),
  /** Rejects with "CHANGED" when the file changed on disk since `baseMs`. */
  write: (path: string, text: string, baseMs: number | undefined, crlf: boolean, bom: boolean, force = false): Promise<number> =>
    isTauri()
      ? invoke("text_write", { path, text, baseMs: baseMs ?? null, crlf, bom, force })
      : Promise.resolve().then(() => {
          const f = simFile(path);
          if (!force && baseMs !== undefined && f.ms !== baseMs) throw new Error("CHANGED");
          f.text = text;
          f.ms = Date.now();
          return f.ms;
        }),
  statTime: (path: string): Promise<number> => (isTauri() ? invoke("text_stat_time", { path }) : Promise.resolve(simFile(path).ms)),
  /** Lets the webview show this PDF (this one file). */
  pdfAllow: (path: string): Promise<void> => (isTauri() ? invoke("pdf_allow", { path }) : Promise.resolve()),
};
