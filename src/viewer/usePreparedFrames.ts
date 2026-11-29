/**
 * The clip viewer's prepared frames (see frameCache.ts): what part is held,
 * the frame on show while stepping ("held" time, ahead of the video's own
 * seek), the auto window around a paused playhead, and freeing it all when the
 * file changes, the tab closes or (for the auto window) the tab is left.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FrameCache, IDLE, forgetIndex, planSize, type CacheStatus, type FrameRange } from "./frameCache";

export interface PreparedFramesArgs {
  video: HTMLVideoElement | null;
  path: string;
  url: string;
  fps: number;
  dur: number;
  /** The tab is on show. */
  active: boolean;
  /** Size the picture is seen at, in device px. */
  seen: () => { w: number; h: number };
  auto: boolean;
  budgetMB: number;
  /** Changes when the file's bytes change (size, date): the sample table and the frames are dropped. */
  fileVer?: string;
}

/** Seconds on each side of the playhead the auto window holds. */
export const AUTO_SPAN = 1;
/** The auto window never takes more than this. */
const AUTO_BUDGET = 320 * 1024 * 1024;
const MB = 1024 * 1024;

/**
 * The memory prepared frames may use. `mb` 0 = Auto: 40 % of the memory free right now, up to 6 GB
 * (at least 256 MB). A size the user set is kept (512 MB or more). Neither ever exceeds 70 % of
 * what is free right now: below that the floors give way and `low` says the memory is what limits it
 * (the part made is shorter, and the note says why). When the free memory is not known: 512 MB Auto,
 * a set size up to 1 GB.
 */
export async function frameBudgetInfo(mb: number): Promise<{ bytes: number; low: boolean }> {
  let free = 0;
  try {
    const inv = typeof window !== "undefined" ? window.__TAURI__?.core.invoke : undefined;
    if (inv) free = ((await inv<[number, number]>("viewer_free_memory")) ?? [0, 0])[0];
  } catch {
    /* not known */
  }
  if (!(free > 0)) {
    // No engine (a browser) or not answering: a careful fixed size.
    if (typeof window !== "undefined" && window.__TAURI__) return { bytes: (mb > 0 ? Math.min(mb, 1024) : 512) * MB, low: true };
    return { bytes: (mb > 0 ? mb : 1024) * MB, low: false };
  }
  const cap = free * 0.7;
  const want = mb > 0 ? Math.max(128 * MB, mb * MB) : Math.max(256 * MB, Math.min(6144 * MB, free * 0.4));
  const bytes = Math.min(want, cap);
  return { bytes, low: bytes < want * 0.999 };
}
export async function frameBudget(mb: number): Promise<number> {
  return (await frameBudgetInfo(mb)).bytes;
}

/** A prepare that waited for its budget is dropped when the clip, the video or the tab changed meanwhile (or another prepare began). */
export function prepareStale(tok: number, cur: number, then: { path: string; video: unknown }, now: { path: string; video: unknown; active: boolean }): boolean {
  return tok !== cur || then.path !== now.path || then.video !== now.video || !now.active;
}

export function usePreparedFrames(a: PreparedFramesArgs) {
  const cache = useMemo(() => new FrameCache(), []);
  const [status, setStatus] = useState<CacheStatus>(IDLE);
  const [version, setVersion] = useState(0);
  // Progress arrives per frame: the UI hears about it at most 8 times a second.
  useEffect(() => {
    let t = 0;
    let last = 0;
    const off = cache.subscribe((s) => {
      const now = performance.now();
      window.clearTimeout(t);
      if (s.state !== "preparing" || now - last > 125) {
        last = now;
        setStatus(s);
        setVersion(cache.version);
      } else
        t = window.setTimeout(() => {
          last = performance.now();
          setStatus(cache.status);
          setVersion(cache.version);
        }, 130);
    });
    return () => {
      off();
      window.clearTimeout(t);
    };
  }, [cache]);
  /** The frame on show while stepping through held frames (the video's seek follows behind). */
  const held = useRef<number | null>(null);
  const args = useRef(a);
  args.current = a;

  /** Bumped when the clip or tab changes: a prepare that was waiting for its budget is dropped. */
  const token = useRef(0);
  useEffect(() => {
    token.current++;
    held.current = null;
    ours.current = [];
    cache.clear();
  }, [a.path, cache]);
  // The file was written again (size or date, or the library says so): the sample table and the frames are of the old bytes.
  const verOf = useRef({ path: a.path, ver: a.fileVer });
  useEffect(() => {
    const was = verOf.current;
    verOf.current = { path: a.path, ver: a.fileVer };
    if (was.path !== a.path || was.ver === a.fileVer || was.ver === undefined) return;
    token.current++;
    forgetIndex(a.path);
    held.current = null;
    ours.current = [];
    cache.clear();
  }, [a.path, a.fileVer, cache]);
  useEffect(() => () => cache.clear(), [cache]);
  /** The seeks made for held frames: any other seek (the seek bar, the wheel, an A-B jump, code) lets the held frame go. */
  const ours = useRef<number[]>([]);
  const hold = useCallback((t: number | null) => {
    held.current = t;
    if (t === null) ours.current = [];
    else ours.current = [...ours.current.slice(-3), t]; // only the seeks still in flight (one runs, one waits)
  }, []);
  // Playing, or a seek from anywhere else: the held time is let go (else a stale frame would show).
  useEffect(() => {
    const v = a.video;
    if (!v) return;
    const play = () => hold(null);
    const seeking = () => {
      if (held.current !== null && !ours.current.some((x) => Math.abs(x - v.currentTime) < 2e-3)) hold(null);
    };
    v.addEventListener("play", play);
    v.addEventListener("seeking", seeking);
    return () => {
      v.removeEventListener("play", play);
      v.removeEventListener("seeking", seeking);
    };
  }, [a.video, hold]);
  // Leaving the tab: the auto window is freed at once; a part the user asked for stops being made
  // and is freed after 30 s away (a quick look at another tab keeps it).
  useEffect(() => {
    if (a.active) return;
    token.current++; // a prepare waiting for its budget starts nothing in a tab that is not shown
    if (cache.status.state === "idle") return;
    if (!cache.status.explicit) {
      cache.clear();
      return;
    }
    if (cache.status.state === "preparing") cache.stopHere();
    const t = window.setTimeout(() => cache.clear(), 30_000);
    return () => window.clearTimeout(t);
  }, [a.active, cache]);

  const prepare = useCallback(
    async (range: FrameRange, explicit = true) => {
      const g = args.current;
      const v = g.video;
      if (!v || !(v.videoWidth > 0)) return;
      const tok = ++token.current;
      const path = g.path;
      const at = held.current ?? v.currentTime;
      const { bytes: budget, low } = await frameBudgetInfo(g.budgetMB);
      // Late: the clip or the tab changed while the memory was being asked (or another prepare began).
      if (prepareStale(tok, token.current, { path, video: v }, args.current)) return;
      void cache.prepare({
        path: g.path,
        url: g.url,
        fps: g.fps,
        duration: g.dur || v.duration || range.to,
        natural: { w: v.videoWidth, h: v.videoHeight },
        seen: g.seen(),
        range,
        at,
        budget: explicit ? budget : Math.min(AUTO_BUDGET, budget),
        explicit,
        lowMemory: low,
      });
    },
    [cache],
  );

  // The picture was resized (the window, Clean view, the side panel): frames that are now more than
  // about 15 % too small (or much too big) are made again for the new size around the playhead, never silently
  // left to fall back to slow seeks. Within 15 % they are used scaled.
  const resizeTimer = useRef(0);
  const resized = useCallback(() => {
    window.clearTimeout(resizeTimer.current);
    resizeTimer.current = window.setTimeout(() => {
      const g = args.current;
      const v = g.video;
      const s = cache.status;
      if (!v || !g.active || !s.size || !s.range || (s.state !== "ready" && s.state !== "preparing")) return;
      const want = planSize({ w: v.videoWidth, h: v.videoHeight }, g.seen(), 1, Infinity).w;
      if (s.size.w >= want * 0.85 && s.size.w <= want * 1.6) return;
      void prepare(s.range, s.explicit);
    }, 500);
  }, [cache, prepare]);
  useEffect(() => () => window.clearTimeout(resizeTimer.current), []);

  // Auto: paused for a moment, the tab in front and the window active, the playhead outside the
  // held frames (and no part the user asked for): the frames around it are made.
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  // Coming back to the window tries again (the auto window waits for the window to be active).
  const [focusN, setFocusN] = useState(0);
  useEffect(() => {
    const f = () => setFocusN((n) => n + 1);
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  }, []);
  useEffect(() => {
    const v = a.video;
    if (!v) return;
    const upd = () => setPausedAt(v.paused && v.readyState >= 2 ? v.currentTime : null);
    const evs = ["pause", "play", "seeked", "loadeddata"];
    evs.forEach((e) => v.addEventListener(e, upd));
    upd();
    return () => evs.forEach((e) => v.removeEventListener(e, upd));
  }, [a.video]);
  useEffect(() => {
    if (!a.auto || !a.active || pausedAt === null || !a.video) return;
    const t = window.setTimeout(() => {
      const v = args.current.video;
      if (!v || !v.paused || (typeof document !== "undefined" && !document.hasFocus())) return;
      const s = cache.status;
      if (s.explicit && (s.state === "preparing" || s.state === "ready")) return;
      const at = held.current ?? v.currentTime;
      const r = s.range;
      const inside = !!r && at - r.from > 0.25 && r.to - at > 0.25;
      // Already there (or on its way); a window still being made elsewhere is dropped for this one.
      if (inside && (s.state === "preparing" || s.state === "ready")) return;
      const d = args.current.dur || v.duration || 0;
      prepare({ from: Math.max(0, at - AUTO_SPAN), to: Math.min(d || at + AUTO_SPAN, at + AUTO_SPAN) }, false);
    }, 600);
    return () => window.clearTimeout(t);
  }, [a.auto, a.active, a.video, pausedAt, focusN, cache, prepare]);

  return {
    cache,
    status,
    version,
    held,
    /** Shows `t` from the prepared frames (the video's own seek to it follows); null lets go. */
    hold,
    prepare,
    resized,
    cancel: () => {
      token.current++;
      cache.clear();
    },
    clear: () => {
      token.current++;
      hold(null);
      cache.clear();
    },
  };
}
