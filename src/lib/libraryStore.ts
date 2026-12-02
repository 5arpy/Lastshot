/**
 * The live library, one per window: every clip (newest first), kept current
 * by the backend's numbered deltas (`lastshot://library-delta`). Home, the
 * hub, Clips and the viewer read it with `useLibrary()`; nothing re-scans the
 * folders for a file action any more.
 *
 * - The whole list is read once (`getLibrary`, from the backend's memory
 *   after its first scan), then deltas newer than its `seq` are applied. A
 *   missing number (a delta lost) or a `reset` reads the list again.
 * - New clips are "fresh" for a few seconds (a short highlight); a clip that
 *   was still being written is fresh again when it is done.
 * - `watchDir` tells the backend which folders this window shows, so changes
 *   in a folder outside the library arrive too (Explorer-style folder views).
 * - A first read that fails (the save folder's drive not there yet at
 *   startup) is tried again: 2 s, 4 s, ... up to a minute, when the window
 *   is shown again, and when the backend says the list is there (`reset`).
 * - When the window is shown again, the folders it shows are read again
 *   (cheap; a safety net for a change a watch could not see).
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { lastshot } from "./bridge";
import type { ClipMetadata, LibraryDelta, LibrarySnapshot } from "./types";
import { errText } from "./errors";
import { withCover } from "./covers";

export type LibraryStatus = "idle" | "loading" | "ready" | "error";

export interface LibraryState {
  /** Newest first. A new array on every change, the same one otherwise. */
  clips: ClipMetadata[];
  status: LibraryStatus;
  /** The last read that failed (the list stays as it was). */
  error: string | null;
  /** `keyOf` paths of clips that just arrived (for a short highlight). */
  fresh: ReadonlySet<string>;
}

/** What the store needs from the bridge (tests pass a fake). */
export interface LibraryApi {
  getLibrary(rescan?: boolean): Promise<LibrarySnapshot>;
  onLibraryDelta(handler: (d: LibraryDelta) => void): Promise<() => void>;
  libraryWatchDirs(dirs: string[]): Promise<void>;
}

/** How long a new clip stays highlighted. */
export const FRESH_MS = 3200;
/** More new clips than this at once (a folder linked, a big copy): no highlight. */
const FRESH_MAX = 20;
/** A failed first read is tried again after this, doubling up to `RETRY_MAX`. */
const RETRY_FIRST = 2000;
const RETRY_MAX = 60_000;
/** The folders shown are read again at most this often when the window comes back. */
const SHOWN_EVERY = 2000;

/** The same key for every spelling of a path (case, slashes). */
export const keyOf = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

const newestFirst = (a: ClipMetadata, b: ClipMetadata) => b.created_unix_ms - a.created_unix_ms || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** A delta as this window applied it, and the clips that are new to it. */
export type DeltaListener = (d: LibraryDelta, fresh: ClipMetadata[]) => void;

export class LibraryStore {
  private byKey = new Map<string, ClipMetadata>();
  private seq = 0;
  private state: LibraryState = { clips: [], status: "idle", error: null, fresh: new Set() };
  private subs = new Set<() => void>();
  private deltaSubs = new Set<DeltaListener>();
  private listening: Promise<unknown> | null = null;
  private loading: Promise<void> | null = null;
  /** Deltas that came while the list was being read. */
  private queued: LibraryDelta[] | null = null;
  private freshAt = new Map<string, number>();
  private freshTimer: ReturnType<typeof setTimeout> | null = null;
  private watched = new Map<string, { dir: string; n: number }>();
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryWait = RETRY_FIRST;
  private shownAt = 0;

  constructor(private api: LibraryApi = lastshot) {}

  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };
  getSnapshot = () => this.state;

  /** Listens for deltas and reads the list (once per window). */
  start(): void {
    if (this.listening) return;
    void this.reload();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && this.shown());
      window.addEventListener("focus", () => this.shown());
    }
  }

  /** The window is shown again: a list that failed is read now, and the
   *  folders it shows are read again. */
  shown(): void {
    if (this.state.status === "error") {
      void this.reload();
      return;
    }
    const now = Date.now();
    if (now - this.shownAt < SHOWN_EVERY || !this.watched.size) return;
    this.shownAt = now;
    const dirs = [...this.watched.values()].map((w) => w.dir);
    this.tell({ seq: this.seq, added: [], changed: [], removed: [], renamed: [], dirs, folders: false, shots: false, reset: false }, []);
  }

  private scheduleRetry() {
    if (this.retryTimer) return;
    const wait = this.retryWait;
    this.retryWait = Math.min(RETRY_MAX, wait * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.state.status === "error") void this.reload();
    }, wait);
  }

  private listen() {
    this.listening ??= this.api.onLibraryDelta((d) => this.onDelta(d)).catch(() => undefined);
    return this.listening;
  }

  /** Reads the whole list again (cheap: the backend keeps it in memory). `rescan` makes the backend read the folders. */
  reload(rescan = false): Promise<void> {
    if (this.loading && !rescan) return this.loading;
    this.queued = this.queued ?? [];
    if (this.state.status === "idle" || this.state.status === "error") this.set({ ...this.state, status: "loading" });
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        // Listening first, so nothing that happens during the read is lost.
        await this.listen();
        const snap = await this.api.getLibrary(rescan);
        // An older list than the one already shown (two reads crossed): keep ours.
        if (this.state.status !== "ready" || snap.seq >= this.seq) {
          this.byKey = new Map(snap.clips.map((c) => [keyOf(c.path), withCover(c)]));
          this.seq = snap.seq;
        }
        const later = this.queued ?? [];
        this.queued = null;
        this.retryWait = RETRY_FIRST;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.rebuild(true, { status: "ready", error: null });
        for (const d of later) this.onDelta(d);
      } catch (e) {
        const later = this.queued ?? [];
        this.queued = null;
        // A list already shown stays; the error is said once by the window.
        this.set({ ...this.state, status: this.state.status === "ready" ? "ready" : "error", error: errText(e) });
        if (this.state.status === "error") this.scheduleRetry();
        for (const d of later) this.onDelta(d);
      } finally {
        if (this.loading === run) this.loading = null;
      }
    })();
    this.loading = run;
    return run;
  }

  /** Every applied delta (folder views read their folder again, chips count new clips). */
  onDelta(d: LibraryDelta): void;
  onDelta(fn: DeltaListener): () => void;
  onDelta(x: LibraryDelta | DeltaListener): void | (() => void) {
    if (typeof x === "function") {
      this.deltaSubs.add(x);
      return () => void this.deltaSubs.delete(x);
    }
    this.apply(x);
  }

  private apply(d: LibraryDelta) {
    if (this.queued) {
      this.queued.push(d);
      return;
    }
    if (this.state.status === "error") {
      // No list yet: the backend's "it is there now" reads it; folder views
      // still hear about their folders.
      if (d.reset) void this.reload();
      this.tell(d, []);
      return;
    }
    if (d.seq <= this.seq) return; // already in the list we read
    const missed = d.seq > this.seq + 1;
    this.seq = d.seq;
    if (missed || d.reset) {
      void this.reload();
      this.tell(d, []);
      return;
    }
    let order = false;
    const fresh: ClipMetadata[] = [];
    const settled: ClipMetadata[] = [];
    for (const r of d.renamed) {
      const from = keyOf(r.from);
      const to = keyOf(r.clip.path);
      this.byKey.delete(from);
      this.byKey.set(to, withCover(r.clip));
      const f = this.freshAt.get(from);
      if (f !== undefined) {
        this.freshAt.delete(from);
        this.freshAt.set(to, f);
      }
      order = true;
    }
    for (const p of d.removed) {
      const k = keyOf(p);
      if (this.byKey.delete(k)) order = true;
      this.freshAt.delete(k);
    }
    for (const c of d.added) {
      const k = keyOf(c.path);
      if (!this.byKey.has(k)) fresh.push(c);
      this.byKey.set(k, withCover(c));
      order = true;
    }
    for (const c of d.changed) {
      const k = keyOf(c.path);
      const old = this.byKey.get(k);
      this.byKey.set(k, withCover(c));
      if (!old || old.created_unix_ms !== c.created_unix_ms) order = true;
      if (old?.writing && !c.writing) settled.push(c);
    }
    if (fresh.length <= FRESH_MAX) this.markFresh([...fresh, ...settled]);
    if (d.added.length || d.changed.length || d.removed.length || d.renamed.length) this.rebuild(order);
    this.tell(d, fresh.length <= FRESH_MAX ? fresh : []);
  }

  private tell(d: LibraryDelta, fresh: ClipMetadata[]) {
    for (const fn of this.deltaSubs) {
      try {
        fn(d, fresh);
      } catch {
        /* one listener's fault stays its own */
      }
    }
  }

  /** Changes clips here at once (a star, a tag) before the backend confirms. */
  patch(paths: string[], fn: (c: ClipMetadata) => ClipMetadata) {
    let any = false;
    for (const p of paths) {
      const k = keyOf(p);
      const c = this.byKey.get(k);
      if (c) {
        this.byKey.set(k, fn(c));
        any = true;
      }
    }
    if (any) this.rebuild(false);
  }

  /** Whether a clip just arrived (highlight it). */
  isFresh(path: string) {
    return this.state.fresh.has(keyOf(path));
  }

  /** This window shows `dir`: changes there arrive as deltas. Call the result when it no longer does. */
  watchDir(dir: string): () => void {
    const k = keyOf(dir);
    const w = this.watched.get(k);
    if (w) w.n += 1;
    else this.watched.set(k, { dir, n: 1 });
    this.sendWatched();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const x = this.watched.get(k);
      if (x && --x.n <= 0) this.watched.delete(k);
      this.sendWatched();
    };
  }

  private sendWatched() {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      void this.api.libraryWatchDirs([...this.watched.values()].map((w) => w.dir)).catch(() => undefined);
    }, 150);
  }

  private markFresh(list: ClipMetadata[]) {
    if (!list.length) return;
    const now = Date.now();
    for (const c of list) this.freshAt.set(keyOf(c.path), now);
    this.scheduleFresh();
  }

  private scheduleFresh() {
    if (this.freshTimer) clearTimeout(this.freshTimer);
    if (!this.freshAt.size) return;
    const oldest = Math.min(...this.freshAt.values());
    const wait = Math.max(50, oldest + FRESH_MS - Date.now());
    this.freshTimer = setTimeout(() => {
      this.freshTimer = null;
      const now = Date.now();
      for (const [k, t] of this.freshAt) if (now - t >= FRESH_MS - 50) this.freshAt.delete(k);
      this.set({ ...this.state, fresh: new Set(this.freshAt.keys()) });
      this.scheduleFresh();
    }, wait);
  }

  private rebuild(order: boolean, extra?: Partial<LibraryState>) {
    const clips = order
      ? [...this.byKey.values()].sort(newestFirst)
      : this.state.clips.map((c) => this.byKey.get(keyOf(c.path)) ?? c);
    this.set({ ...this.state, ...extra, clips, fresh: new Set(this.freshAt.keys()) });
  }

  private set(s: LibraryState) {
    this.state = s;
    for (const fn of this.subs) fn();
  }
}

/** This window's library. */
export const library = new LibraryStore();

/** The live clip list; the first use in a window starts it. */
export function useLibrary(): LibraryState {
  const s = useSyncExternalStore(library.subscribe, library.getSnapshot);
  useEffect(() => library.start(), []);
  return s;
}

/** Calls `fn` for every delta this window applies (latest `fn`, no re-subscribe). */
export function useLibraryDelta(fn: DeltaListener) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => library.onDelta((d, fresh) => ref.current(d, fresh)), []);
}

/** Keeps `dir` watched while the caller shows it. */
export function useWatchDir(dir: string | null | undefined) {
  useEffect(() => (dir ? library.watchDir(dir) : undefined), [dir]);
}
