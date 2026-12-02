/**
 * The playlist's date and size per file, read from each folder once (one
 * directory listing gives every file in it) and kept for the session. Only
 * what the columns and the sort need; library clips carry their own.
 */
import { fs as files } from "../lib/files";
import { dirOf } from "./playlist";
import type { Stat } from "./playlistSort";

const key = (p: string) => p.toLowerCase().replace(/\//g, "\\");
const stats = new Map<string, Stat>();
const dirsDone = new Set<string>();
const subs = new Set<() => void>();
const MAX_DIRS = 400;

export const statOf = (p: string): Stat | undefined => stats.get(key(p));
export const onStats = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

/** Reads the folders these files sit in (never the same folder twice; a folder that cannot be read is skipped). Resolves when all are read. */
export async function loadStats(paths: string[], cancelled: () => boolean = () => false): Promise<void> {
  const dirs = [...new Set(paths.map(dirOf))].filter((d) => !dirsDone.has(key(d))).slice(0, MAX_DIRS);
  let next = 0;
  const worker = async () => {
    while (next < dirs.length && !cancelled()) {
      const d = dirs[next++];
      dirsDone.add(key(d));
      const l = await files.listDir(d).catch(() => []);
      for (const e of l) if (!e.dir) stats.set(key(e.path), { size: e.size, modifiedMs: e.modifiedMs });
      subs.forEach((f) => f());
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

/** For tests. */
export const _forget = () => {
  stats.clear();
  dirsDone.clear();
};
