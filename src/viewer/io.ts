/**
 * Getting pictures out of the viewer: the clipboard (as an image, through
 * Rust so every app can paste it) and lossless PNG files.
 */

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const t = window.__TAURI__;
  if (!t) return Promise.reject(new Error("Tauri API unavailable"));
  return t.core.invoke<T>(cmd, args);
}

const inTauri = () => typeof window !== "undefined" && !!window.__TAURI__;

/** Puts a PNG (data URL) on the clipboard as an image. */
export async function copyPng(dataUrl: string): Promise<void> {
  if (inTauri()) return invoke("viewer_copy_png", { png: dataUrl });
  const blob = await (await fetch(dataUrl)).blob();
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

/** Saves a PNG (data URL) into the Screenshots folder; returns its path. */
export async function savePng(dataUrl: string, name: string): Promise<string> {
  if (inTauri()) return invoke<string>("viewer_save_png", { png: dataUrl, name });
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = `${name}.png`;
  a.click();
  return `${name}.png`;
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

/** A filesystem-safe base name with the time. */
export function stampName(base: string, suffix = ""): string {
  const clean = base.replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[\\/:*?"<>|]+/g, "_").trim() || "Lastshot";
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const t = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  return `${clean}${suffix ? "_" + suffix : ""}_${t}`;
}

// ------------------------------------------------------------------ files for the player

type DialogApi = {
  open: (o: { multiple?: boolean; directory?: boolean; filters?: { name: string; extensions: string[] }[]; defaultPath?: string }) => Promise<string | string[] | null>;
  save: (o: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] }) => Promise<string | null>;
};
const dialog = (): DialogApi | null => (window.__TAURI__ as unknown as { dialog?: DialogApi } | undefined)?.dialog ?? null;

/** A subtitle or playlist file's text (decoded from UTF-8 / UTF-16 / old Windows text). */
export const readText = (path: string): Promise<string> => invoke<string>("viewer_read_text", { path });
/** Writes a playlist file (.m3u / .m3u8). */
export const writeText = (path: string, text: string): Promise<void> => invoke<void>("viewer_write_text", { path, text });

/**
 * A folder listing without the `.ts` files that are TypeScript source: a `.ts` stays only when
 * it is over 1 MB and starts like an MPEG transport stream (checked by the engine). If the
 * check cannot run, the files stay (named, not silently dropped).
 */
export async function withoutSourceTs<T extends { name: string; path: string; size: number }>(entries: T[]): Promise<T[]> {
  const maybe = entries.filter((e) => /\.ts$/i.test(e.name) && e.size > 1024 * 1024);
  const gone = new Set(entries.filter((e) => /\.ts$/i.test(e.name) && e.size <= 1024 * 1024).map((e) => e.path));
  if (maybe.length) {
    try {
      const ok = await invoke<boolean[]>("viewer_real_ts", { paths: maybe.map((e) => e.path) });
      maybe.forEach((e, i) => {
        if (!ok[i]) gone.add(e.path);
      });
    } catch {
      /* keep them */
    }
  }
  return gone.size ? entries.filter((e) => !gone.has(e.path)) : entries;
}

/** The "add files" dialog: media (and optionally playlists), several at once. Empty when cancelled or outside the app. */
export async function pickMedia(kind: "media" | "subtitles" | "playlist", defaultPath?: string): Promise<string[]> {
  const d = dialog();
  if (!d) return [];
  const filters =
    kind === "subtitles"
      ? [{ name: "Subtitles", extensions: ["srt", "vtt", "ass", "ssa"] }]
      : kind === "playlist"
        ? [{ name: "Playlists", extensions: ["m3u", "m3u8"] }]
        : [
            { name: "Video, audio and pictures", extensions: ["mp4", "m4v", "mov", "mkv", "webm", "ogv", "avi", "wmv", "flv", "mpg", "mpeg", "ts", "3gp", "mp3", "m4a", "aac", "wav", "flac", "ogg", "oga", "opus", "wma", "aiff", "mka", "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"] },
            { name: "Playlists", extensions: ["m3u", "m3u8"] },
          ];
  const r = await d.open({ multiple: kind === "media", filters, defaultPath });
  return r === null ? [] : Array.isArray(r) ? r : [r];
}

/** The "save playlist" dialog; null when cancelled. */
export async function pickPlaylistSave(defaultPath: string): Promise<string | null> {
  const d = dialog();
  if (!d) return null;
  return d.save({ defaultPath, filters: [{ name: "Playlist", extensions: ["m3u8", "m3u"] }] });
}

/** The "open a folder" dialog: one folder, or null when cancelled or outside the app. */
export async function pickFolder(defaultPath?: string): Promise<string | null> {
  const d = dialog();
  if (!d) return null;
  const r = await d.open({ directory: true, multiple: false, defaultPath });
  return r === null ? null : Array.isArray(r) ? (r[0] ?? null) : r;
}
