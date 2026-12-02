/**
 * The viewer's queue as React state. It follows the folder (or the Clips
 * order) until the user changes it; from then on it is their own list.
 * Every edit can be undone (Clear, Remove, Sort...), the last list is kept
 * for the next start, and in shuffle "previous" goes back through what played.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { getScope, releaseScope } from "../lib/history/scope";
import { useScopeVersion } from "../lib/history/panel";
import { fs as files } from "../lib/files";
import { lastshot } from "../lib/bridge";
import { movedPath } from "./identity";
import { withoutSourceTs, pickFolder, pickMedia, pickPlaylistSave, readText, writeText } from "./io";
import { errSentence, errText } from "../lib/errors";
import {
  PLAYLIST_FILE, SUBTITLE_FILE, addPaths, baseName, dirOf, isViewable, moveItem, neighbour, parseM3u, playNext, reconcileOrder, removeAt, shuffled, sortItems, uniq, writeM3u, type Repeat, type SortBy,
} from "./playlist";

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
const LAST_KEY = "lastshot.viewer.lastList";
/** Folders are read this deep, and this many files at most, so dropping a drive cannot hang the viewer. */
const MAX_DEPTH = 8;
const MAX_FILES = 200000;

/** An array that keeps its identity while its contents stay the same. */
function useStable(v: string[]): string[] {
  const r = useRef(v);
  if (r.current !== v && (r.current.length !== v.length || r.current.some((x, i) => x !== v[i]))) r.current = v;
  return r.current;
}

export interface Expanded {
  media: string[];
  subs: string[];
  /** Files met that the viewer does not play (not counted: folders). */
  skipped: number;
  /** `#EXTINF` titles read from playlists, by path, so saving a list again keeps them. */
  titles: Record<string, string>;
}

/** Folders, M3U files, subtitle files and media from dropped / picked things. Folders are read through their sub-folders. */
export async function expandThings(things: { path: string; dir?: boolean }[], onError?: (msg: string) => void): Promise<Expanded> {
  const media: string[] = [];
  const subs: string[] = [];
  const titles: Record<string, string> = {};
  let skipped = 0;
  const walkDir = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || media.length >= MAX_FILES) return;
    const l = await files.listDir(dir).then(withoutSourceTs).catch(() => []);
    const here = l.filter((e) => !e.dir).sort((a, b) => byName(a.name, b.name));
    for (const e of here) {
      if (isViewable(e.name)) media.push(e.path);
      else if (SUBTITLE_FILE.test(e.name)) subs.push(e.path);
      else skipped++;
    }
    for (const d of l.filter((e) => e.dir).sort((a, b) => byName(a.name, b.name))) await walkDir(d.path, depth + 1);
  };
  for (const t of things) {
    // A path with a known file ending is a file, whatever the caller guessed (a playlist or subtitle added from the side list).
    const knownFile = PLAYLIST_FILE.test(t.path) || SUBTITLE_FILE.test(t.path) || isViewable(t.path);
    if (t.dir && !knownFile) {
      const before = media.length + subs.length + skipped;
      await walkDir(t.path, 0);
      if (media.length + subs.length + skipped === before) skipped++; // not a readable folder (a pasted odd file name)
    } else if (PLAYLIST_FILE.test(t.path)) {
      try {
        for (const e of parseM3u(await readText(t.path), dirOf(t.path))) {
          if (!isViewable(e.path)) continue;
          media.push(e.path);
          if (e.title) titles[e.path] = e.title;
        }
      } catch (e) {
        onError?.(errSentence(e));
      }
    } else if (SUBTITLE_FILE.test(t.path)) subs.push(t.path);
    else if (isViewable(t.path)) media.push(t.path);
    else skipped++;
  }
  return { media: uniq(media), subs, skipped, titles };
}

export interface QueueArgs {
  path: string;
  /** The folder / Clips order the queue follows until the user edits it. */
  base: string[];
  onPath: (p: string) => void;
  say: (m: string) => void;
  onToast: (tone: "ok" | "info" | "warn" | "err", title: string, body?: string, action?: undefined, more?: undefined, file?: string) => void;
}

export function readLastList(): string[] {
  try {
    const o = JSON.parse(localStorage.getItem(LAST_KEY) ?? "[]");
    return Array.isArray(o) ? o.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function useQueue({ path, base, onPath, say, onToast }: QueueArgs) {
  const [queue, setQueueRaw] = useState<string[] | null>(null);
  const [shuffleOn, setShuffleOn] = useState(false);
  const [repeatAll, setRepeatAll] = useState(false);
  const [stopAfter, setStopAfter] = useState(false);
  const [missing, setMissingSet] = useState<ReadonlySet<string>>(new Set());
  // The list's history is a tree like every other (it was a 20-step stack whose Undo ran inside a state updater).
  const sid = useId();
  const scopeId = `playlist:${sid}`;
  const hist = getScope<string[] | null>(scopeId, { title: "Playlist", kind: "state", group: "Viewer", rootState: null });
  useScopeVersion(hist);
  useEffect(() => () => releaseScope(scopeId), [scopeId]);
  const raw = queue ?? base;
  const items = useStable(raw.length ? raw : path ? [path] : []);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const pathRef = useRef(path);
  pathRef.current = path;
  const queueRef = useRef(queue);
  queueRef.current = queue;

  /** Every change of the list goes through here: no repeats, undoable, remembered. */
  const setQueue = useCallback((next: string[] | null, label = "Change the list") => {
    const clean = next === null ? null : uniq(next);
    hist.record(queueRef.current, clean, label, { noGroup: true });
    queueRef.current = clean;
    setQueueRaw(clean);
    if (clean && clean.length > 1) {
      try {
        localStorage.setItem(LAST_KEY, JSON.stringify(clean.slice(0, 5000)));
      } catch {
        /* a convenience */
      }
    }
  }, [hist]);
  useEffect(
    () =>
      hist.attach((st) => {
        queueRef.current = st;
        setQueueRaw(st);
      }),
    [hist],
  );

  // Where the playing item sat, so removing it still leaves a "next".
  const lastIdx = useRef(0);
  const at = items.indexOf(path);
  if (at >= 0) lastIdx.current = at;

  // What played, newest last: "previous" in shuffle goes back through it.
  const played = useRef<string[]>([]);
  const popping = useRef(false);
  useEffect(() => {
    if (!path) return;
    if (popping.current) {
      popping.current = false;
      return;
    }
    const p = played.current;
    if (p[p.length - 1] !== path) played.current = [...p.slice(-199), path];
  }, [path]);

  const orderRef = useRef<string[]>([]);
  const order = useMemo(() => {
    if (!shuffleOn) {
      orderRef.current = [];
      return items;
    }
    const o = orderRef.current.length ? reconcileOrder(orderRef.current, items, pathRef.current) : shuffled(items, pathRef.current);
    orderRef.current = o;
    return o;
  }, [shuffleOn, items]);

  /** What plays after (1) or before (-1) the current item; null at the ends. */
  const neighbourOf = useCallback(
    (dir: 1 | -1, auto: boolean, repeat: Repeat): string | null => {
      if (dir < 0 && shuffleOn && !auto) {
        // Shuffled "previous" is the one that played before, not a neighbour in a random order.
        const p = played.current;
        for (let i = p.length - 2; i >= 0; i--) if (itemsRef.current.includes(p[i]) && p[i] !== pathRef.current) return p[i];
      }
      const list = orderRef.current.length && shuffleOn ? orderRef.current : itemsRef.current;
      if (!list.includes(pathRef.current) && list.length && lastIdx.current >= 0) {
        // The playing item was taken off the list: carry on from where it was.
        const j = dir > 0 ? lastIdx.current : lastIdx.current - 1;
        if (j >= 0 && j < list.length) return list[j];
        return repeat === "all" ? list[(j + list.length) % list.length] : null;
      }
      return neighbour(list, pathRef.current, dir, repeat, auto);
    },
    [shuffleOn],
  );

  /** Called when "previous" took a played item: it is not played again as new history. */
  const markBack = useCallback(() => {
    if (shuffleOn) {
      const p = played.current;
      if (p.length > 1) played.current = p.slice(0, -1);
      popping.current = true;
    }
  }, [shuffleOn]);

  const edit = useCallback((f: (l: string[]) => string[]) => setQueue(f(itemsRef.current)), [setQueue]);

  const allow = (paths: string[]) => void lastshot.allowMedia(paths).catch(() => undefined);

  /** Titles of playlist entries read so far (path to title); written back by Save playlist. */
  const titlesRef = useRef<Record<string, string>>({});
  const expand = useCallback(
    async (things: { path: string; dir?: boolean }[]) => {
      const r = await expandThings(things, (m) => onToast("err", "Could not read the playlist", m));
      Object.assign(titlesRef.current, r.titles);
      return r;
    },
    [onToast],
  );

  /** Adds media to the end of the list (or at `at`); `play` starts the first of them. */
  const addMedia = useCallback(
    (paths: string[], play: boolean, at?: number) => {
      if (!paths.length) return;
      allow(paths);
      const before = itemsRef.current.length;
      edit((l) => addPaths(l, paths, at));
      if (play) onPath(paths[0]);
      else say(paths.length === 1 ? `Added ${baseName(paths[0])}` : `Added ${paths.length} files`);
      return before;
    },
    [edit, onPath, say],
  );

  const replaceWith = (paths: string[]) => {
    const list = uniq(paths);
    if (!list.length) return;
    allow(list);
    setQueue(list.length === 1 ? null : list);
    onPath(list[0]);
  };

  /**
   * A file (or a folder of them) got a new path: your list keeps the slot.
   * Not an undo step (the file moved, the list did not change). The folder's
   * own list follows by itself (it is read again).
   */
  const repathMany = useCallback((pairs: [string, string][]) => {
    if (!pairs.length) return;
    const map = (p: string) => {
      for (const [from, to] of pairs) {
        const np = movedPath(p, from, to);
        if (np) return np;
      }
      return null;
    };
    played.current = played.current.map((p) => map(p) ?? p);
    const cur = queueRef.current;
    if (!cur) return;
    let hit = false;
    // One pass and one write for a whole batch (a folder of 300 clips moved is not 300 writes).
    const next = cur.map((p) => {
      const np = map(p);
      if (np) hit = true;
      return np ?? p;
    });
    if (!hit) return;
    queueRef.current = next;
    setQueueRaw(next);
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify(next.slice(0, 5000)));
    } catch {
      /* a convenience */
    }
  }, []);

  const repath = useCallback((from: string, to: string) => repathMany([[from, to]]), [repathMany]);

  return {
    repath,
    repathMany,
    items,
    order,
    queue,
    folderMode: queue === null,
    shuffle: shuffleOn,
    repeatAll,
    setRepeatAll,
    stopAfter,
    toggleStopAfter: () => setStopAfter((s) => !s),
    clearStopAfter: () => setStopAfter(false),
    missing,
    markMissing: (p: string) => setMissingSet((s) => (s.has(p) ? s : new Set(s).add(p))),
    neighbourOf,
    markBack,
    expand,
    addMedia,
    /** Opening files: one file plays on its own folder's list; several become the list. */
    replaceWith,
    /** The dropped files play right after the current one, in the order given. */
    playNextMany: (paths: string[]) => {
      if (!paths.length) return;
      allow(paths);
      let l = itemsRef.current;
      let after = pathRef.current;
      for (const p of paths) {
        l = playNext(l, after, p);
        after = p;
      }
      setQueue(l);
      say(paths.length === 1 ? `Plays next: ${baseName(paths[0])}` : `${paths.length} files play next`);
    },
    toggleShuffle: () => {
      setShuffleOn((s) => !s);
      orderRef.current = [];
    },
    /** Mixes the list once (the playing item stays first). */
    shuffleNow: () => {
      setQueue(shuffled(itemsRef.current, pathRef.current));
      say("The list is mixed");
    },
    /** Puts the same items in a new order (the playing one keeps playing). */
    reorder: (list: string[], label?: string) => setQueue(list, label),
    sort: (by: SortBy) => {
      setQueue(sortItems(itemsRef.current, by));
      say(by === "reverse" ? "The list is reversed" : `Sorted by ${by === "name" ? "name" : by === "folder" ? "folder" : "type"}`);
    },
    move: (from: number, to: number) => edit((l) => moveItem(l, from, to)),
    remove: (i: number) => edit((l) => removeAt(l, i)),
    removePath: (p: string) => {
      if (queueRef.current === null) return;
      setQueue(queueRef.current.filter((x) => x !== p));
    },
    playNext: (p: string) => edit((l) => playNext(l, pathRef.current, p)),
    /** Everything that stays: the playing item only. Undo brings the list back. */
    clear: () => setQueue(pathRef.current ? [pathRef.current] : []),
    /** The folder as it is now becomes the user's own list (reorder, add, save as M3U). */
    freeze: () => setQueue([...itemsRef.current]),
    reset: () => setQueue(null),
    canUndo: hist.canUndo,
    canRedo: hist.canRedo,
    scopeId,
    undo: () => void hist.undo(),
    redo: () => void hist.redo(),
    /** The list from the last session, when there is one. */
    restoreLast: () => {
      const l = readLastList();
      if (l.length < 2) return say("No earlier list");
      allow(l);
      setQueue(l);
      say(`Earlier list: ${l.length} items`);
    },
    hasLast: () => readLastList().length > 1,
    /** The Add files dialog. */
    addFiles: async () => {
      const picked = await pickMedia("media", dirOf(pathRef.current)).catch(() => []);
      if (!picked.length) return { subs: [] as string[] };
      const { media, subs } = await expand(picked.map((p) => ({ path: p })));
      addMedia(media, false);
      return { subs };
    },
    /** The Add a folder dialog (sub-folders too). */
    addFolder: async () => {
      const dir = await pickFolder(dirOf(pathRef.current)).catch(() => null);
      if (!dir) return;
      const { media, skipped } = await expand([{ path: dir, dir: true }]);
      if (!media.length) return onToast("warn", "Nothing to play in that folder", "It has no video, audio or pictures Lastshot can open.");
      addMedia(media, false);
      if (skipped) say(`Added ${media.length} · ${skipped} other ${skipped === 1 ? "file" : "files"} skipped`);
    },
    /** The Open file dialog: plays the first, the rest becomes the list. */
    openFiles: async () => {
      const picked = await pickMedia("media", dirOf(pathRef.current)).catch(() => []);
      if (!picked.length) return { subs: [] as string[] };
      const { media, subs } = await expand(picked.map((p) => ({ path: p })));
      if (media.length) replaceWith(media);
      return { subs };
    },
    /** The Open folder dialog: its files (and sub-folders') become the list and the first plays. */
    openFolder: async () => {
      const dir = await pickFolder(dirOf(pathRef.current)).catch(() => null);
      if (!dir) return;
      const { media, skipped } = await expand([{ path: dir, dir: true }]);
      if (!media.length) return onToast("warn", "Nothing to play in that folder", "It has no video, audio or pictures Lastshot can open.");
      replaceWith(media);
      say(`${media.length} ${media.length === 1 ? "item" : "items"}${skipped ? ` · ${skipped} other ${skipped === 1 ? "file" : "files"} skipped` : ""}`);
    },
    openList: async () => {
      const picked = await pickMedia("playlist", dirOf(pathRef.current)).catch(() => []);
      if (!picked.length) return;
      const { media } = await expand(picked.map((p) => ({ path: p })));
      if (!media.length) return onToast("warn", "Nothing to play in that playlist", "It is empty, or lists only web links or files Lastshot cannot play.");
      allow(media);
      setQueue(media);
      onPath(media[0]);
      say(`Playlist: ${media.length} ${media.length === 1 ? "item" : "items"}`);
    },
    saveList: async () => {
      const list = itemsRef.current;
      const dest = await pickPlaylistSave(`${dirOf(pathRef.current)}\\Playlist.m3u8`).catch(() => null);
      if (!dest) return;
      try {
        await writeText(dest, writeM3u(list, { baseDir: dirOf(dest), titles: titlesRef.current }));
        onToast("ok", "Playlist saved", `${baseName(dest)} · ${list.length} ${list.length === 1 ? "item" : "items"}`, undefined, undefined, dest);
      } catch (e) {
        onToast("err", "Could not save the playlist", errText(e));
      }
    },
  };
}
