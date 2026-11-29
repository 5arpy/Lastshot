/**
 * Following a file that got a new path (V3): the viewer and its list keep
 * the slot, the place and the play state when the file on show is renamed
 * or moved, in Lastshot or in File Explorer.
 *
 * Library clips: the library feed reports renames with the old path.
 * Other files: their folder is watched; when the file on show leaves the
 * listing, a file that appeared there with the same file id (NTFS, ReFS)
 * is it. Without ids (FAT, exFAT, network) one file of the same kind, size
 * and modified time is taken; two or more are never guessed between.
 */

export interface Known {
  path: string;
  /** The volume + file id (null: this drive has none). */
  id: string | null;
  size: number;
  modifiedMs: number;
}

export interface Appeared {
  path: string;
  size: number;
  modifiedMs: number;
  id?: string | null;
}

const key = (p: string) => p.replace(/\//g, "\\").toLowerCase();
const extOf = (p: string) => (/\.([^.\\/]+)$/.exec(p)?.[1] ?? "").toLowerCase();

/** Where `was` went among the files that appeared, and how it was told; null when unsure. */
export function findMoved(was: Known, appeared: Appeared[]): { path: string; by: "id" | "facts" } | null {
  if (was.id) {
    const m = appeared.find((a) => a.id && a.id === was.id);
    // Ids were readable: a size match with another id is another file (a copy), never it.
    return m ? { path: m.path, by: "id" } : null;
  }
  // Our own id is unknown (not read yet, or the read failed) but the drive has ids: a copy
  // keeps size and date, so the facts could pick the wrong file. Not followed rather than guessed.
  if (appeared.some((a) => a.id)) return null;
  if (!(was.size > 0)) return null;
  const same = appeared.filter((a) => a.size === was.size && Math.abs(a.modifiedMs - was.modifiedMs) < 2000 && extOf(a.path) === extOf(was.path));
  return same.length === 1 ? { path: same[0].path, by: "facts" } : null;
}

/** `path` after `from` became `to` (the file itself, or a folder it is in); null when it is not affected. */
export function movedPath(path: string, from: string, to: string): string | null {
  const p = key(path);
  const f = key(from).replace(/\\+$/, "");
  if (p === f) return to;
  if (p.startsWith(f + "\\")) return to.replace(/[\\/]+$/, "") + path.slice(f.length);
  return null;
}
