/**
 * Pictures for files, shared by every Files+View list (Files' grid and
 * Details, the viewer's Folder and Playlist lists, the hover card): a clip's
 * frame (the scan's, the cache's or made on demand through the shared queue),
 * Windows' own thumbnail or icon for any other file (four at a time), and a
 * type badge when there is none. Decoded only while the window is on screen.
 */
import { useEffect, useState } from "react";
import { isTauri, lastshot } from "../lib/bridge";
import { cacheThumbnail, getCachedThumbnail } from "../lib/thumbCache";
import { cn } from "../utils/cn";
import { fileKind, isShowablePicture, splitExt } from "../lib/files";
import { whenVisible } from "../lib/whenVisible";
import { thumbFor } from "../lib/thumbQueue";

const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;

/**
 * The picture for any path in a list row or a hover card: a video's frame
 * (`have`: one the library already holds), a picture's own thumbnail, else
 * the file's icon. Folders get the folder sign.
 */
export function MediaThumb({ path, dir, have, className }: { path: string; dir?: boolean; have?: string | null; className?: string }) {
  if (dir) return <FolderIcon className={cn("h-full w-full p-[12%] text-amber-400/90", className)} />;
  const k = fileKind(baseName(path));
  if (k === "video") return <Thumb path={path} have={have} className={className} />;
  if (isShowablePicture(path)) return <FileThumb path={path} small className={className} />;
  return <FileThumb path={path} icon small className={className} />;
}

export { thumbFor };

/** A video's picture (from the scan, the cache or made on demand). */
export function Thumb({ path, have, className }: { path: string | null; have?: string | null; className?: string }) {
  const [src, setSrc] = useState<string | null>(path ? (have ?? getCachedThumbnail(path) ?? null) : null);
  useEffect(() => {
    if (!path) return setSrc(null);
    let alive = true;
    const ctl = new AbortController();
    const h = have ?? getCachedThumbnail(path);
    let stop = () => undefined as void;
    if (h) setSrc(h);
    else {
      setSrc(null);
      // Decoded when the window is on screen (a clip saved mid-match waits).
      stop = whenVisible(() => void thumbFor(path, { signal: ctl.signal }).then((t) => alive && setSrc(t)));
    }
    return () => {
      alive = false;
      ctl.abort();
      stop();
    };
  }, [path, have]);
  return src ? (
    <img src={src} alt="" draggable={false} className={cn("h-full w-full object-cover", className)} />
  ) : (
    <div className={cn("h-full w-full bg-surface-4", className)} />
  );
}

/** A picture file shown as itself (loaded lazily, only when on screen). */
// Windows' own pictures for files (thumbnail or icon), at most four at once.
let shellRunning = 0;
const shellWaiting: Array<() => void> = [];
export function shellThumb(path: string, icon: boolean): Promise<string | null> {
  const key = `shell:${icon ? "i" : "t"}:${path}`;
  const hit = getCachedThumbnail(key);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    const run = () => {
      shellRunning++;
      lastshot
        .fsThumbnail(path, 256, !icon)
        .then((t) => {
          if (t) cacheThumbnail(key, t);
          resolve(t);
        })
        .catch(() => resolve(null))
        .finally(() => {
          shellRunning--;
          shellWaiting.shift()?.();
        });
    };
    if (shellRunning < 4) run();
    else shellWaiting.push(run);
  });
}

/**
 * Any file's picture, like File Explorer: Windows' thumbnail of a picture
 * anywhere on the PC (no "PNG" badge), else (`icon`) the file's own icon,
 * else the type badge.
 */
export function FileThumb({ path, icon, small, className }: { path: string; icon?: boolean; small?: boolean; className?: string }) {
  const key = `shell:${icon ? "i" : "t"}:${path}`;
  const [src, setSrc] = useState<string | null>(() => getCachedThumbnail(key) ?? null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    let alive = true;
    const hit = getCachedThumbnail(key);
    setSrc(hit ?? null);
    setDone(!!hit);
    if (!hit && isTauri())
      void shellThumb(path, !!icon).then((t) => {
        if (!alive) return;
        setSrc(t);
        setDone(true);
      });
    else if (!isTauri()) setDone(true);
    return () => {
      alive = false;
    };
  }, [key, path, icon]);
  if (!src) return done ? <KindIcon name={path} small={small} /> : <div className={cn("h-full w-full bg-surface-3", className)} />;
  return (
    <img
      src={src}
      alt=""
      decoding="async"
      draggable={false}
      onError={() => setSrc(null)}
      className={cn("h-full w-full", icon ? "bg-surface-3 object-contain p-[14%]" : "object-cover", className)}
    />
  );
}

export const FolderIcon = ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
  <svg viewBox="0 0 24 24" className={className} style={style} fill="currentColor" aria-hidden>
    <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2H19.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" />
  </svg>
);

const KIND_TONE: Record<string, string> = {
  video: "text-sky-300",
  picture: "text-emerald-300",
  audio: "text-fuchsia-300",
  doc: "text-ink-2",
  archive: "text-amber-300",
  other: "text-ink-3",
};
/** A file-type badge: the extension on a page. */
export function KindIcon({ name, small }: { name: string; small?: boolean }) {
  const ext = splitExt(baseName(name))[1].slice(1).toUpperCase().slice(0, 4) || "FILE";
  return (
    <div className={cn("grid h-full w-full place-items-center bg-surface-3", KIND_TONE[fileKind(name)])}>
      <span className={cn("rounded border border-current px-1 font-mono font-semibold", small ? "text-[8px]" : "text-[11px]")}>{ext}</span>
    </div>
  );
}

