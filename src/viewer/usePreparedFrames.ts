/**
 * The clip viewer's pre-render (see frameCache.ts): what part is held, the
 * frame on show while stepping ("held" time, ahead of the video's own seek),
 * the window pre-rendered by itself (when the user steps or scrubs a frame, or
 * around every pause, per the setting), and freeing it all when the file
 * changes, the tab closes or (for the automatic window) the tab is left.
 *
 * Rules (2026-12-01, after a 700 MB episode broke the viewer): nothing runs
 * before the first frame or while the video plays (Play pauses any job at once,
 * keeping what is made; a part the user asked for carries on at the next
 * pause), and the automatic window is small and capped by the fixed memory size.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FrameCache, IDLE, forgetIndex, planSize, type CacheStatus, type FrameRange } from "./frameCache";
import type { PrerenderMode } from "./prefs";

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
  /** When pre-render starts by itself. */
  mode: PrerenderMode;
  /** The memory it may use (MB, fixed). */
  budgetMB: number;
  /** Seconds each side of the playhead the automatic window covers. */
  span: number;
  /** True while this is a tab restored at start that nobody asked for yet: nothing renders by itself. */
  waits?: () => boolean;
  /** Changes when the file's bytes change (size, date): the sample table and the frames are dropped. */
  fileVer?: string;
}

const MB = 1024 * 1024;

/**
 * The memory pre-render may use: the fixed size set (256 MB by default, 64 MB to 4 GB), never a
 * share of the free memory. It only gives way when the PC is short of memory (never more than 70 % of
 * what is free right now, nor a quarter of all of it): then `low` says the memory is what limits it.
 */
export async function frameBudgetInfo(mb: number): Promise<{ bytes: number; low: boolean }> {
  const want = Math.max(64, Math.min(4096, mb > 0 ? mb : 256)) * MB;
  let free = 0;
  let total = 0;
  try {
    const inv = typeof window !== "undefined" ? window.__TAURI__?.core.invoke : undefined;
    if (inv) [free, total] = (await inv<[number, number]>("viewer_free_memory")) ?? [0, 0];
  } catch {
    /* not known */
  }
  if (!(free > 0)) return { bytes: want, low: false };
  // Also never more than a quarter of the PC's memory (a 2 GB choice on a 4 GB laptop is 1 GB).
  const bytes = Math.min(want, free * 0.7, total > 0 ? total * 0.25 : Infinity);
  return { bytes, low: bytes < want * 0.999 };
}
export async function frameBudget(mb: number): Promise<number> {
  return (await frameBudgetInfo(mb)).bytes;
}

/** The window pre-rendered by itself around `at`: `span` seconds each side, more of it ahead in the direction of travel. */
export function autoWindow(at: number, dir: number, span: number, dur: number): FrameRange {
  const sp = Math.max(0.5, span);
  const back = dir > 0 ? sp * 0.4 : dir < 0 ? sp * 1.6 : sp;
  const ahead = dir > 0 ? sp * 1.6 : dir < 0 ? sp * 0.4 : sp;
  const end = dur > 0 ? dur : at + ahead;
  return { from: Math.max(0, at - back), to: Math.min(end, at + ahead) };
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
  // Play also pauses a part being made (what is made stays): playback never shares the decoder or the
  // disk with it. A part the user asked for carries on at the next pause; the automatic one waits for
  // the next step.
  const resumeAtPause = useRef(false);
  const asking = useRef<FrameRange | null>(null);
  useEffect(() => {
    const v = a.video;
    if (!v) return;
    const play = () => {
      hold(null);
      if (asking.current) {
        // A part asked for a moment ago (its memory check still running): it waits for the next pause.
        const r = asking.current;
        asking.current = null;
        token.current++;
        resumeAtPause.current = true;
        cache.waiting(r);
        return;
      }
      if (cache.running) {
        const making = cache.status.state === "preparing";
        resumeAtPause.current = cache.status.explicit;
        token.current++;
        cache.pause(cache.status.explicit && making ? "Paused while playing: it carries on when you pause" : null);
      }
    };
    const paused = () => {
      if (!resumeAtPause.current) return;
      resumeAtPause.current = false;
      const r = cache.status.range;
      if ((cache.status.state === "paused" || cache.status.state === "ready") && cache.status.explicit && r && args.current.active) void prepareRef.current(r, true, cache.status.done > 0);
    };
    v.addEventListener("pause", paused);
    const seeking = () => {
      if (held.current !== null && !ours.current.some((x) => Math.abs(x - v.currentTime) < 2e-3)) hold(null);
      // A running job follows the playhead (the bar, the wheel, a jump): the frames there are made next, the far side goes.
      if (v.paused) cache.aim(held.current ?? v.currentTime, 0);
    };
    v.addEventListener("play", play);
    v.addEventListener("seeking", seeking);
    return () => {
      v.removeEventListener("play", play);
      v.removeEventListener("pause", paused);
      v.removeEventListener("seeking", seeking);
    };
  }, [a.video, hold, cache]);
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
    if (cache.running) cache.pause("Paused when the tab was left");
    const t = window.setTimeout(() => cache.clear(), 30_000);
    return () => window.clearTimeout(t);
  }, [a.active, cache]);

  const prepare = useCallback(
    async (range: FrameRange, explicit = true, keep = false, dir = 0) => {
      const g = args.current;
      const v = g.video;
      // Never before the first frame; never while playing (a part asked for then starts at the next pause).
      if (!v || !(v.videoWidth > 0)) return;
      if (!v.paused) {
        if (explicit) {
          resumeAtPause.current = true;
          cache.waiting(range);
        }
        return;
      }
      const tok = ++token.current;
      const path = g.path;
      const at = held.current ?? v.currentTime;
      // Asked for while the memory is being checked: a Play then keeps it waiting for the next pause.
      asking.current = explicit ? range : null;
      const { bytes: budget, low } = await frameBudgetInfo(g.budgetMB);
      if (tok === token.current) asking.current = null;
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
        budget,
        explicit,
        lowMemory: low,
        keep,
        dir,
      });
    },
    [cache],
  );
  const prepareRef = useRef(prepare);
  prepareRef.current = prepare;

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

  // By itself, "Whenever paused": paused for a moment, the tab in front and the window active, the
  // playhead outside the held frames (and no part the user asked for): the window around it is made.
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  // Coming back to the window tries again (the automatic window waits for the window to be active).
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
  /** The automatic window around the playhead (moving `dir`), unless it is there already or a part the user asked for is held. */
  const around = useCallback(
    (dir: number) => {
      const g = args.current;
      const v = g.video;
      if (!v || !v.paused || !g.active || g.mode === "off" || !(v.videoWidth > 0)) return;
      const st = cache.status;
      const at = held.current ?? v.currentTime;
      // A running job turns to the playhead at once (the frames ahead of the way of travel first).
      cache.aim(at, dir);
      if (st.explicit && st.state !== "idle" && st.state !== "error") {
        // A part asked for, waiting with the memory full or paused: it carries on around here.
        if (!cache.running && st.range && at >= st.range.from && at <= st.range.to && (st.state === "ready" || st.state === "paused") && !cache.has(at)) void prepare(st.range, true, st.done > 0, dir);
        return;
      }
      const r = st.range;
      // Already there (or on its way) with room ahead in the direction of travel.
      const room = Math.min(1, g.span / 3);
      const inside = !!r && at >= r.from && at <= r.to && (dir < 0 || r.to - at > room || r.to >= (g.dur || v.duration || 0) - 0.05) && (dir > 0 || at - r.from > room || r.from <= 0.05);
      if (inside && (st.state === "preparing" || (st.state === "ready" && (cache.running || cache.has(at))))) return;
      if (inside && (st.state === "paused" || st.state === "ready")) {
        void prepare(r!, false, st.done > 0, dir);
        return;
      }
      // Somewhere else: the old spot is let go and the window here is made, the playhead's group first.
      void prepare(autoWindow(at, dir, g.span, g.dur || v.duration || 0), false, false, dir);
    },
    [cache, prepare],
  );
  useEffect(() => {
    if (a.mode !== "paused" || !a.active || pausedAt === null || !a.video) return;
    const t = window.setTimeout(() => {
      const v = args.current.video;
      if (!v || !v.paused || (typeof document !== "undefined" && !document.hasFocus())) return;
      // A tab restored at start renders nothing by itself until the user asks (startGate.ts).
      if (args.current.waits?.()) return;
      around(0);
    }, 600);
    return () => window.clearTimeout(t);
  }, [a.mode, a.active, a.video, pausedAt, focusN, around]);
  // The PC's free memory is looked at again every 2 s while a job runs: when it falls, the far frames go (never
  // a freeze, never the PC paging); the memory set stays the most it may use.
  useEffect(() => {
    if (!a.active) return;
    const iv = window.setInterval(() => {
      if (!cache.running && cache.status.state === "idle") return;
      void frameBudgetInfo(args.current.budgetMB).then(({ bytes }) => cache.setBudget(bytes));
    }, 2000);
    return () => window.clearInterval(iv);
  }, [a.active, cache]);
  // The window hidden (minimised, another app full screen over it): like leaving the tab, the job stops; the
  // automatic window is let go.
  useEffect(() => {
    const vis = () => {
      if (typeof document === "undefined" || !document.hidden) return;
      token.current++;
      if (!cache.status.explicit) cache.clear();
      else if (cache.running) cache.pause("Paused while the window was hidden");
    };
    document.addEventListener("visibilitychange", vis);
    return () => document.removeEventListener("visibilitychange", vis);
  }, [cache]);
  // Turned off: the automatic window goes at once (a part asked for stays).
  useEffect(() => {
    if (a.mode === "off" && cache.status.state !== "idle" && !cache.status.explicit) cache.clear();
  }, [a.mode, cache]);

  return {
    cache,
    status,
    version,
    held,
    /** Shows `t` from the pre-render (the video's own seek to it follows); null lets go. */
    hold,
    prepare,
    /** A frame step or scrub (`dir` +1 later, -1 earlier, 0 a jump): unless pre-render is off, the window around the playhead is made. */
    nudge: (dir: number) => {
      if (args.current.mode === "off") return;
      // After the step's own seek, so the step is never slowed by it.
      window.setTimeout(() => around(dir), 0);
    },
    resized,
    /** Pauses the part being made: what is made stays and works; `resume` carries on. */
    pause: () => cache.pause(),
    /** Carries on a paused part from where it got to. */
    resume: () => {
      const r = cache.status.range;
      if (cache.status.state === "paused" && r) void prepare(r, cache.status.explicit, true);
    },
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
