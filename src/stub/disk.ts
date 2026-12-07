/** Stub of the disk (fs_*): a generated tree, streamed search, and one folder of 10 000 generated entries. */
import type { DriveInfo, FsEntry, KnownFolders } from "../lib/files";
import { CLIPS, CLIPS_ROOT } from "./library";
import { emit, on } from "./core";
import { droppedNames } from "./drop";
import { isGone, liveExtra } from "./live";
import { matchDiskEntry, parseQuery, type SearchQuery } from "../lib/searchQuery";

/** The same test the app runs (what Rust will run): the whole search grammar over a file's facts. */
const hit = (q: SearchQuery, e: FsEntry) => matchDiskEntry(q, { name: e.name, path: e.path, dir: e.dir, size: e.size, modified: e.modifiedMs > 0 ? e.modifiedMs : undefined, created: e.createdMs && e.createdMs > 0 ? e.createdMs : undefined });

const HOME = "C:\\Users\\You";
const NOW = Date.UTC(2026, 11, 3, 9, 0, 0);
export const BIG = HOME + "\\Documents\\Big folder";
const norm = (p: string) => p.replace(/[\\/]+$/, "");
const lc = (p: string) => norm(p).toLowerCase();

const entry = (path: string, dir: boolean, size = 0, i = 0): FsEntry => ({
  name: path.split("\\").pop() || path,
  path,
  dir,
  size,
  modifiedMs: NOW - i * 3_600_000,
  createdMs: NOW - i * 3_600_000 - 86_400_000,
  hidden: false,
  readonly: false,
});

const FIXED: Record<string, [string, boolean, number][]> = {
  "c:": [["Users", true, 0], ["Windows", true, 0], ["Program Files", true, 0]],
  "c:\\users": [["You", true, 0]],
  [lc(HOME)]: ["Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music"].map((n) => [n, true, 0] as [string, boolean, number]),
  [lc(HOME + "\\Documents")]: [["Big folder", true, 0], ["Notes", true, 0], ["Budget 2026.xlsx", false, 48_200], ["Resume.pdf", false, 120_400], ["readme.txt", false, 1_200]],
  [lc(HOME + "\\Documents\\Notes")]: [["Ideas.md", false, 2_400], ["Todo.md", false, 800]],
  [lc(HOME + "\\Pictures")]: [["Screenshots", true, 0], ["Holiday.png", false, 2_400_000], ["Wallpaper.jpg", false, 1_900_000], ["日本の写真.png", false, 800_000]],
  [lc(HOME + "\\Pictures\\Screenshots")]: [["Shot 2026-12-02 10-11-12.png", false, 640_000], ["Shot 2026-12-02 10-15-40.png", false, 590_000]],
  [lc(HOME + "\\Music")]: [["Theme song.mp3", false, 4_200_000], ["Ambient loop.wav", false, 9_600_000]],
  [lc(HOME + "\\Downloads")]: [["installer.exe", false, 82_000_000], ["archive.zip", false, 12_000_000], ["Clip from a friend.mp4", false, 33_000_000], ["Clean but gone before opening.mp4", false, 3_000_000], ["Broken upload.mp4", false, 4_000_000]],
  [lc(HOME + "\\Desktop")]: [["Shortcut.lnk", false, 1_100]],
  [lc(HOME + "\\Videos")]: [["Lastshot", true, 0]],
  // A folder of videos and pictures in turn (the viewer steps across kinds).
  [lc(HOME + "\\Videos\\Lastshot\\Mixed")]: [["01 intro.mp4", false, 48_000_000], ["02 map.png", false, 1_350_000], ["03 clutch.mp4", false, 72_500_000], ["04 scoreboard.jpg", false, 410_000], ["05 ace.mp4", false, 96_000_000], ["06 loadout.png", false, 880_000], ["07 outro.mp4", false, 21_000_000], ["08 thumbnail.jpg", false, 230_000]],
};

let big: FsEntry[] | null = null;
const bigList = (): FsEntry[] => (big ??= Array.from({ length: 10_000 }, (_, i) => entry(`${BIG}\\file-${String(i + 1).padStart(5, "0")}${i % 7 === 0 ? ".mp4" : i % 5 === 0 ? ".png" : ".txt"}`, false, 1000 + i * 37, i)));

function list(path: string): FsEntry[] {
  const base = listSeed(path);
  const added = liveExtra(path).map((f, i) => ({ ...entry(f.path, false, f.size, i), modifiedMs: f.ms }));
  return [...base.filter((e) => !isGone(e.path)), ...added];
}

function listSeed(path: string): FsEntry[] {
  const k = lc(path);
  // A folder that is gone (card playlist T32): the read fails the way Windows says it.
  if (k === "c:\\gone" || k.startsWith("c:\\gone\\")) throw new Error("The system cannot find the path specified. (os error 3)");
  if (k === lc(BIG)) return bigList();
  if (k === lc(CLIPS_ROOT)) {
    const games = [...new Set(CLIPS.map((c) => c.game).filter(Boolean))] as string[];
    return [entry(CLIPS_ROOT + "\\Mixed", true), ...games.map((g) => entry(CLIPS_ROOT + "\\" + g, true)), ...CLIPS.filter((c) => !c.game).map((c, i) => entry(c.path, false, c.size_bytes, i))];
  }
  if (k === lc(CLIPS_ROOT + "\\Dropped")) return droppedNames.map((n, i) => entry(CLIPS_ROOT + "\\Dropped\\" + n, false, 3_000_000 + i * 1000, i));
  const game = CLIPS.find((c) => c.game && lc(CLIPS_ROOT + "\\" + c.game) === k)?.game;
  if (game) return CLIPS.filter((c) => c.game === game).map((c, i) => entry(c.path, false, c.size_bytes, i));
  return (FIXED[k] ?? []).map(([n, d, s], i) => entry(norm(path) + "\\" + n, d, s, i));
}

/** A folder the stub's tree has: walk up to the nearest folder it lists, and its next piece must be one of its entries. */
function exists(path: string): boolean {
  const parts = norm(path).split("\\");
  for (let n = parts.length - 1; n >= 1; n--) {
    const here = FIXED[parts.slice(0, n).join("\\").toLowerCase()];
    if (here) return here.some(([name]) => name.toLowerCase() === parts[n].toLowerCase());
  }
  return true;
}

/** Every entry below `root`, shallow folders first. */
function* walk(root: string): Generator<FsEntry> {
  const queue = [norm(root)];
  while (queue.length) {
    const dir = queue.shift()!;
    for (const e of list(dir)) {
      yield e;
      if (e.dir) queue.push(e.path);
    }
  }
}

const cancelled = new Set<number>();

on({
  // The Recycle Bin (card app-keys-after-click T29): a delete is kept in a list, a restore brings the same paths back; nothing touches a disk.
  fs_without_recycle_bin: (): string[] => [],
  recycle_items: ({ paths }: { paths: string[] }): number => {
    ((window as unknown as { __stubBin?: string[] }).__stubBin ??= []).push(...paths);
    return paths.length;
  },
  fs_restore: ({ paths }: { paths: string[] }): string[] => {
    const w = window as unknown as { __stubBin?: string[] };
    w.__stubBin = (w.__stubBin ?? []).filter((p) => !paths.includes(p));
    return paths;
  },
  fs_drives: (): DriveInfo[] => [{ root: "C:\\", label: "Windows", kind: "fixed", totalBytes: 476e9, freeBytes: 210e9 }, { root: "D:\\", label: "Games", kind: "fixed", totalBytes: 1e12, freeBytes: 640e9 }],
  fs_known_folders: (): KnownFolders => ({
    folders: { home: HOME, desktop: HOME + "\\Desktop", documents: HOME + "\\Documents", downloads: HOME + "\\Downloads", pictures: HOME + "\\Pictures", videos: HOME + "\\Videos", music: HOME + "\\Music", temp: HOME + "\\AppData\\Local\\Temp" },
    env: { USERPROFILE: HOME },
  }),
  fs_list_dir: ({ path }) => {
    if (!exists(path)) throw new Error("The system cannot find the path specified. (os error 3)");
    return list(path);
  },
  fs_search: ({ roots, query, limit }) => {
    const q = parseQuery(String(query));
    const out: FsEntry[] = [];
    for (const r of roots) for (const e of walk(r)) if (hit(q, e) && out.length < (limit ?? 500)) out.push(e);
    return out;
  },
  fs_search_start: ({ id, roots, query, limit }) => {
    const q = parseQuery(String(query));
    const it = (function* () {
      for (const r of roots) yield* walk(r);
    })();
    let found = 0;
    let scanned = 0;
    // Slow mode (window.__stub.slowSearch(ms)): a slow drive. Every step takes ms and checks 300 entries; ticks arrive with no items.
    const slow = (window as unknown as { __stubSlowSearch?: number }).__stubSlowSearch ?? 0;
    const step = () => {
      if (cancelled.delete(id)) return;
      const items: FsEntry[] = [];
      let n = 0;
      for (let r = it.next(); !r.done; r = it.next()) {
        scanned++;
        if (hit(q, r.value) && found < limit) {
          items.push(r.value);
          found++;
        }
        if (items.length >= 200 || ++n >= (slow ? 300 : 4000)) {
          emit("lastshot://fs-search", { id, items, scanned, folders: Math.ceil(scanned / 20), denied: 0, at: "", done: false });
          setTimeout(step, slow);
          return;
        }
      }
      if (slow) scanned += 0;
      emit("lastshot://fs-search", { id, items, scanned, folders: Math.ceil(scanned / 20), denied: 0, at: "", done: true });
    };
    setTimeout(step, 0);
  },
  fs_search_cancel: ({ id }) => void cancelled.add(id),
  file_ids: ({ paths }) => paths.map(() => null),
});
