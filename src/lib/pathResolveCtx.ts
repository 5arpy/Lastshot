/**
 * The pieces the path resolver needs that every address bar shares: Windows'
 * folders (read once), a folder listing that gives up on a drive or network
 * name that does not answer, and the pinned folders.
 */
import { fs, type DriveInfo, type KnownFolders } from "./files";
import { loadStore } from "./pins";
import { withTimeout, type DirItem } from "./pathResolve";

let known: Promise<KnownFolders> | null = null;
/** Windows' folders and the usual environment variables (asked once per window). */
export function loadKnown(): Promise<KnownFolders> {
  known ??= fs.knownFolders().catch(() => ({ folders: {}, env: {} }) as KnownFolders);
  return known;
}

/** One folder's items, giving up after a couple of seconds (a network name gets a little longer). */
export const listWithTimeout = (path: string): Promise<DirItem[]> => withTimeout(fs.listDir(path), path.startsWith("\\\\") ? 3500 : 2500, path);

/** Pinned folders (files and lastshot:// pages are not first pieces). */
export function pinnedRoots(): { name: string; path: string; why: string }[] {
  const out: { name: string; path: string; why: string }[] = [];
  for (const sec of loadStore().sections) for (const p of sec.pins) if (/^([a-z]:|\\\\)/i.test(p.path)) out.push({ name: p.name, path: p.path, why: "pinned" });
  return out;
}

export const driveRoots = (drives: readonly DriveInfo[]) => drives.map((d) => ({ root: d.root, label: d.label }));
