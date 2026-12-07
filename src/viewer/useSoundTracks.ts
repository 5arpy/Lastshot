/**
 * Plays a clip's sound tracks as a mixer (soundTracks.ts has the rules): every track on is the
 * file's own sound; a track muted, soloed or turned up plays each heard track from its own copy
 * (the track alone, no picture, made once in the temp folder) beside the video, in step with it,
 * through the viewer's sound route (useAudioFx: effects, fades and the visualizer still apply),
 * while the video's own sound is gated off.
 *
 * In step: the copies follow play, pause, seeks, speed and pitch; every 250 ms a copy more than
 * 15 ms off is nudged by its speed (inaudible), more than 120 ms off it jumps.
 * While the panel shows, the copies play silently too, so each row's meter moves.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { assetUrl, lastshot } from "../lib/bridge";
import type { FileMediaInfo } from "../lib/types";
import type { FxInput } from "./useAudioFx";
import { cycle as cycleState, fitState, freshState, heard, plan as planOf, readSaved, sayState, soloOf, sumWaves, toggle as toggleState, trackSet, writeSaved, clampVol, type TrackState } from "./soundTracks";
import { loadWave, type Wave } from "./wave";

export interface FxRoute {
  routed: number;
  gateOwn: (on: boolean) => void;
  addInput: (el: HTMLMediaElement) => FxInput | null;
  removeInput: (el: HTMLMediaElement) => void;
}

interface Copy {
  el: HTMLAudioElement;
  input: FxInput | null;
}

export function useSoundTracks(o: { path: string; info: FileMediaInfo | null; video: HTMLVideoElement | null; fx: FxRoute; show: boolean }) {
  const { path, info, video, show } = o;
  const { routed, gateOwn, addInput, removeInput } = o.fx;
  const set = useMemo(() => trackSet(info), [info]);
  const [state, setStateRaw] = useState<TrackState>(() => freshState(set));
  const stateFor = useRef("");
  // A new file (or its tracks just read): its remembered state, or every track as the file plays.
  const key = `${path}|${set.rows.length}|${set.mixFirst}`;
  if (stateFor.current !== key) {
    stateFor.current = key;
    const next = fitState(set, readSaved(path));
    if (JSON.stringify(next) !== JSON.stringify(state)) setStateRaw(next);
  }
  const plan = useMemo(() => planOf(set, state), [set, state]);
  const need = set.rows.length > 0 && (show || !plan.own);

  const setState = useCallback(
    (next: TrackState) => {
      setStateRaw(next);
      const fresh = planOf(set, next).own && next.solo === null;
      writeSaved(path, fresh ? null : next);
    },
    [path, set],
  );

  // The copies' files: made on first need, once per file and track.
  const [files, setFiles] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    setFiles({});
    setError(null);
    asked.current = new Set();
  }, [path]);
  useEffect(() => {
    if (!need) return;
    const picks = set.rows.map((r) => r.pick).filter((p): p is number => p !== null);
    const todo = picks.filter((p) => !asked.current.has(`${path}#${p}`));
    if (!todo.length) return;
    let live = true;
    setBusy(true);
    for (const p of todo) asked.current.add(`${path}#${p}`);
    void Promise.all(
      todo.map((p) =>
        lastshot
          .soundTrackFile(path, p)
          .then((f) => live && setFiles((m) => ({ ...m, [p]: f })))
          .catch((e) => live && setError(String(e))),
      ),
    ).finally(() => live && setBusy(false));
    return () => {
      live = false;
      // Asked again if this file comes back before they were made.
      for (const p of todo) asked.current.delete(`${path}#${p}`);
    };
  }, [need, path, set]);

  // The copies as audio elements on the route (made again when the route is: a new video element).
  const copies = useRef(new Map<number, Copy>());
  // For the proof harness and the console: which copy is where, and how loud (read only).
  (window as unknown as { __lastshotSoundCopies?: () => unknown }).__lastshotSoundCopies = () =>
    [...copies.current].map(([pick, c]) => ({ pick, t: c.el.currentTime, paused: c.el.paused, ready: c.el.readyState, gain: c.input?.gain.gain.value ?? null, rate: c.el.playbackRate, video: video?.currentTime ?? null }));
  const [ready, setReady] = useState(0);
  useEffect(() => {
    const made = copies.current;
    if (!need || !routed) return;
    for (const r of set.rows) {
      if (r.pick === null || made.has(r.pick) || !files[r.pick]) continue;
      const el = new Audio();
      el.crossOrigin = "anonymous";
      el.preload = "auto";
      el.src = assetUrl(files[r.pick]);
      const input = addInput(el);
      const copy = { el, input };
      made.set(r.pick, copy);
      el.addEventListener("canplay", () => setReady((n) => n + 1), { once: true });
    }
  }, [need, routed, addInput, files, set]);
  useEffect(() => {
    const made = copies.current;
    return () => {
      for (const c of made.values()) {
        c.el.pause();
        removeInput(c.el);
        c.el.removeAttribute("src");
        c.el.load();
      }
      made.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, routed]);

  // Who is heard: the own sound until every heard copy can play, then the copies.
  const copiesReady = plan.play.every((p) => {
    const c = copies.current.get(p.pick);
    return !!c?.input && c.el.readyState >= 2;
  });
  const own = plan.own || !copiesReady;
  useEffect(() => {
    if (!set.rows.length) return;
    gateOwn(own);
    const t = (c: Copy) => c.input?.gain.context.currentTime ?? 0;
    for (const [pick, c] of copies.current) {
      const p = plan.play.find((x) => x.pick === pick);
      const g = own || !p ? 0 : p.gain;
      c.input?.gain.gain.setTargetAtTime(g, t(c), 0.012);
    }
  }, [own, plan, set, gateOwn, ready, routed]);
  // Leaving a clip with tracks: the next file's own sound is open again.
  useEffect(() => () => gateOwn(true), [path, gateOwn]);

  // In step with the video.
  useEffect(() => {
    if (!video || !need) return;
    const all = () => [...copies.current.values()].map((c) => c.el);
    const align = (el: HTMLAudioElement) => {
      if (Math.abs(el.currentTime - video.currentTime) > 0.005) el.currentTime = video.currentTime;
    };
    const mirror = () => {
      for (const el of all()) {
        el.volume = video.volume;
        el.muted = video.muted;
        el.playbackRate = video.playbackRate;
        el.preservesPitch = video.preservesPitch;
      }
    };
    const play = () => {
      mirror();
      for (const el of all()) {
        align(el);
        if (!video.paused) void el.play().catch(() => undefined);
      }
    };
    const pause = () => {
      for (const el of all()) el.pause();
    };
    const seek = () => {
      for (const el of all()) align(el);
    };
    const tick = () => {
      if (video.paused || video.seeking || video.readyState < 3) return;
      for (const el of all()) {
        if (el.readyState < 2) continue;
        if (el.paused) {
          align(el);
          void el.play().catch(() => undefined);
          continue;
        }
        const d = el.currentTime - video.currentTime;
        if (Math.abs(d) > 0.12) {
          el.currentTime = video.currentTime;
          el.playbackRate = video.playbackRate;
        } else if (Math.abs(d) > 0.015) {
          el.playbackRate = video.playbackRate * (1 - Math.max(-0.04, Math.min(0.04, d * 0.5)));
        } else if (el.playbackRate !== video.playbackRate) {
          el.playbackRate = video.playbackRate;
        }
      }
    };
    const ev: [string, () => void][] = [
      ["play", play],
      ["playing", play],
      ["pause", pause],
      ["waiting", pause],
      ["seeking", seek],
      ["seeked", seek],
      ["ratechange", mirror],
      ["volumechange", mirror],
    ];
    for (const [n, f] of ev) video.addEventListener(n, f);
    const id = window.setInterval(tick, 250);
    play();
    if (video.paused) pause();
    return () => {
      for (const [n, f] of ev) video.removeEventListener(n, f);
      window.clearInterval(id);
      pause();
    };
  }, [video, need, ready, files]);

  // The waves of the heard copies (read in the background like the file's own): the bar then shows
  // what plays, and the next loud moment is one in the heard tracks (a shot, not a teammate's shout).
  const [waves, setWaves] = useState<Record<string, Wave | "none">>({});
  useEffect(() => {
    if (plan.own) return;
    let live = true;
    for (const p of plan.play) {
      const f = files[p.pick];
      if (!f || waves[f]) continue;
      void loadWave(f).then((w) => live && setWaves((m) => ({ ...m, [f]: w })));
    }
    return () => {
      live = false;
    };
  }, [plan, files, waves]);
  const summed = useRef<{ key: string; own: Wave | null; out: Wave | null }>({ key: "", own: null, out: null });
  /** The wave of what is heard: the file's own (`own`) while every track plays or until the copies' waves are read. */
  const heardWave = (own: Wave | null): Wave | null => {
    if (plan.own || !own || own.have) return own;
    const parts: { p: Wave; vol: number }[] = [];
    for (const p of plan.play) {
      const w = files[p.pick] ? waves[files[p.pick]] : undefined;
      if (!w) return own;
      if (w !== "none") parts.push({ p: w, vol: p.gain });
    }
    const key = `${path}|${plan.play.map((p) => `${p.pick}:${p.gain}`).join(",")}|${parts.length}`;
    if (summed.current.key !== key || summed.current.own !== own) {
      summed.current = { key, own, out: sumWaves(parts, own) };
      // For the proof harness (read only): which tracks the bar's wave is of, and how full it is.
      const sum = (d: ArrayLike<number>) => Array.from(d).reduce((a, x) => a + x, 0);
      const out = summed.current.out!;
      (window as unknown as { __lastshotHeardWave?: unknown }).__lastshotHeardWave = { picks: plan.play.map((p) => p.pick).join(","), buckets: out.data.length, total: sum(out.data), own: sum(own.data) };
    }
    return summed.current.out;
  };

  // The meters (only while shown): each row's peak, 0..1, about 15 times a second.
  const [levels, setLevels] = useState<number[]>([]);
  useEffect(() => {
    if (!show || !set.rows.length) {
      setLevels([]);
      return;
    }
    const buf = new Float32Array(512);
    let raf = 0;
    let last = 0;
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      if (t - last < 66) return;
      last = t;
      setLevels(
        set.rows.map((r) => {
          const c = r.pick === null ? undefined : copies.current.get(r.pick);
          if (!c?.input || c.el.paused) return 0;
          c.input.meter.getFloatTimeDomainData(buf);
          let m = 0;
          for (const v of buf) m = Math.max(m, Math.abs(v));
          return m;
        }),
      );
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [show, set]);

  return {
    set,
    state,
    plan,
    /** The sound route must exist (the copies join it). */
    needsRoute: need,
    /** The copies are being made. */
    busy,
    /** What is heard right now: the file's own sound, or the copies of these tracks (picks). */
    hearing: own ? "own" : plan.play.map((p) => p.pick).join(","),
    heardWave,
    /** Copies on the route that can play. */
    copies: [...copies.current.values()].filter((c) => c.input && c.el.readyState >= 2).length,
    error,
    levels,
    /** Whether a row is heard now. */
    heard: (i: number) => heard(state, i),
    toggle: (i: number) => setState(toggleState(set, state, i)),
    solo: (i: number) => setState(soloOf(state, i)),
    setVol: (i: number, v: number) => setState({ ...state, vol: state.vol.map((x, k) => (k === i ? clampVol(v) : x)) }),
    /** Every track as the file plays. */
    reset: () => setState(freshState(set)),
    /** The "next sound track" key: each track alone in turn, then all; returns what to say. */
    cycle: (): string => {
      const next = cycleState(set, state);
      setState(next);
      return sayState(set, next);
    },
    say: (st: TrackState = state) => sayState(set, st),
  };
}

export type SoundTracks = ReturnType<typeof useSoundTracks>;

/** The All controls menu's rows for the tracks: the panel and the each-alone key (one file track: the plain next-track row). */
export function trackMenuRows(t: SoundTracks, o: { open: boolean; key: string | undefined; off: boolean; panel: () => void; cycle: () => void }) {
  if (!t.set.rows.length) return [{ label: "Next sound track", key: o.key, off: o.off, run: o.cycle }];
  return [
    { label: `Sound tracks: mute, solo or turn down each (${t.set.rows.length})`, on: o.open, run: o.panel },
    { label: "Each sound track alone in turn", key: o.key, run: o.cycle },
  ];
}
