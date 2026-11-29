/**
 * "Save as...": the Windows save dialog for a picture (the snip, a pinned
 * picture). The format follows the name the user types (.png or .jpg), the
 * folder is remembered for next time.
 */
import { isTauri, lastshot } from "./bridge";
import { errSentence } from "./errors";

const DIR_KEY = "lastshot.saveAs.dir";

export const SAVE_FILTERS = [
  { name: "PNG picture", extensions: ["png"] },
  { name: "JPG picture", extensions: ["jpg", "jpeg"] },
];

/** "png" or "jpg" for a file name or path; null for anything else. */
export function imageFormat(path: string): "png" | "jpg" | null {
  // Like Rust's Path::extension: something before the dot in the file name, nothing trimmed.
  const m = /[^\\/.]\.([a-z0-9]+)$/i.exec(path);
  const e = m?.[1].toLowerCase();
  return e === "png" ? "png" : e === "jpg" || e === "jpeg" ? "jpg" : null;
}

/** Windows file names may not hold these (or end in a dot or space). */
export function safeStem(name: string): string {
  const s = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").trim();
  return s || "Screenshot";
}

/** The dialog's starting name: the last folder used (when there is one) + the stem + the extension. */
export function defaultSavePath(dir: string | null, stem: string, ext: "png" | "jpg"): string {
  const file = `${safeStem(stem)}.${ext}`;
  if (!dir) return file;
  return `${dir.replace(/[\\/]+$/, "")}\\${file}`;
}

/** The folder part of a path (both slashes), "" when there is none. */
export function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i > 0 ? path.slice(0, i) : "";
}

export function lastSaveDir(): string | null {
  try {
    return localStorage.getItem(DIR_KEY) || null;
  } catch {
    return null;
  }
}
export function rememberSaveDir(path: string): void {
  const d = dirOf(path);
  if (!d) return;
  try {
    localStorage.setItem(DIR_KEY, d);
  } catch {
    /* no storage */
  }
}

/** A copy on a white background: JPG has no see-through (a freeform cut-out goes on white). */
export function onWhite(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const flat = document.createElement("canvas");
  flat.width = canvas.width;
  flat.height = canvas.height;
  const g = flat.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, flat.width, flat.height);
  g.drawImage(canvas, 0, 0);
  return flat;
}

export interface SaveAsOptions {
  /** The file name to start with, without extension (ignored with `autoName`). */
  stem: string;
  /** Start with the name a Save would give (the app's name and the time). */
  autoName?: boolean;
  /** Also put it on the clipboard. */
  copy?: boolean;
  /** Tell the app (its "saved" card). */
  announce?: boolean;
  quality?: number;
  title?: string;
}

/**
 * Asks where to save `canvas`, writes it (PNG, or JPG by the name's extension) and
 * returns the path; null when the dialog was cancelled. Throws a plain sentence on failure.
 */
export async function saveCanvasAs(canvas: HTMLCanvasElement, o: SaveAsOptions): Promise<string | null> {
  if (!isTauri()) {
    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = `${safeStem(o.stem)}.png`;
    a.click();
    return a.download;
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const def = await lastshot.saveAsDefault().catch(() => null);
  const stem = o.autoName && def?.stem ? def.stem : o.stem;
  // Where: the last Save as folder, else the Screenshots folder.
  const start = defaultSavePath(lastSaveDir() ?? def?.dir ?? null, stem, "png");
  await lastshot.saveDialogOpen(true);
  // The page repeats it while the dialog is up (Rust forgets a page that died with one open).
  const beat = window.setInterval(() => void lastshot.saveDialogOpen(true), 30_000);
  const path = await save({ title: o.title ?? "Save picture as", defaultPath: start, filters: SAVE_FILTERS })
    .finally(() => window.clearInterval(beat))
    .catch((e) => {
      throw new Error(errSentence(e));
    })
    .finally(() => void lastshot.saveDialogOpen(false));
  if (!path) return null;
  const fmt = imageFormat(path);
  if (!fmt) throw new Error("Lastshot saves pictures as PNG or JPG. Pick a name ending in .png or .jpg.");
  rememberSaveDir(path);
  let data: string;
  if (fmt === "jpg") {
    data = onWhite(canvas).toDataURL("image/jpeg", (o.quality ?? 92) / 100);
  } else data = canvas.toDataURL("image/png");
  try {
    return await lastshot.saveImageAs(data, path, { png: o.copy && fmt === "jpg" ? canvas.toDataURL("image/png") : null, copy: o.copy, announce: o.announce });
  } catch (e) {
    throw new Error(errSentence(e));
  }
}
