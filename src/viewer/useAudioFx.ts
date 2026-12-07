/**
 * The viewer's live sound on its video element: effects (boost to 300 %, normalise, night mode,
 * balance, mono, a 10-band equalizer, an audio delay: the graph is in audioFx.ts), fades in and out,
 * ReplayGain, and the analyser the visualizer reads.
 *
 * Nothing is built while everything is off: the file plays straight to the device. The first
 * switch-on routes the element through Web Audio (an element can only be wired once, so the
 * route stays until the next file; neutral settings then pass straight through the chain).
 * Needs the element to be loaded with crossOrigin="anonymous", or the browser mutes it.
 *
 * Route: element -> gate -> sum -> level (ReplayGain and fades) -> effects -> device; the analyser
 * listens to the sum. A clip's separate sound tracks (useSoundTracks) join at the sum, each through
 * its own volume, so the effects, fades and visualizer apply to them too; the gate closes the
 * element's own sound while they play.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { buildFxGraph, dbToGain, isNeutral, readFx, sanitizeFx, writeFx, type AudioFx, type FxGraph } from "./audioFx";

interface Extra {
  src: MediaElementAudioSourceNode;
  gain: GainNode;
  meter: AnalyserNode;
}

interface Wired {
  el: HTMLMediaElement;
  ctx: AudioContext;
  graph: FxGraph;
  src: MediaElementAudioSourceNode;
  gate: GainNode;
  sum: GainNode;
  lvl: GainNode;
  an: AnalyserNode | null;
  extras: Map<HTMLMediaElement, Extra>;
}

/** A sound joined to the route: its volume, and a meter that reads it before the volume. */
export interface FxInput {
  gain: GainNode;
  meter: AnalyserNode;
}

export interface FxOpts {
  /** The visualizer wants the sound's spectrum. */
  analyser?: boolean;
  /** Fade in at the start (and after a pause) and out at the end, in ms. */
  fadeMs?: number;
  /** A level from ReplayGain, in dB (0 = none). */
  gainDb?: number;
  /** Build the route even with nothing else on (a crossfade fades the next file in). */
  route?: boolean;
}

export function useAudioFx(video: HTMLVideoElement | null, opts: FxOpts = {}) {
  const [fx, setFxState] = useState<AudioFx>(() => readFx());
  const [ver, setVer] = useState(0);
  const wired = useRef<Wired | null>(null);
  const fxRef = useRef(fx);
  fxRef.current = fx;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  /** A fade-in the next play should use (a crossfade asks for it before the next file loads). */
  const nextFade = useRef(0);
  const fadingOut = useRef(false);

  const setFx = useCallback((p: Partial<AudioFx>) => {
    const next = sanitizeFx({ ...fxRef.current, ...p });
    fxRef.current = next;
    setFxState(next);
    writeFx(next);
  }, []);
  const reset = useCallback(() => setFx(sanitizeFx(null)), [setFx]);

  const drop = () => {
    const w = wired.current;
    wired.current = null;
    if (!w) return;
    try {
      w.graph.dispose();
      w.an?.disconnect();
      for (const x of w.extras.values()) {
        x.src.disconnect();
        x.meter.disconnect();
        x.gain.disconnect();
      }
      w.lvl.disconnect();
      w.sum.disconnect();
      w.gate.disconnect();
      w.src.disconnect();
      void w.ctx.close();
    } catch {
      /* already gone */
    }
  };

  const wanted = !isNeutral(fx) || !!opts.analyser || !!opts.route || (opts.fadeMs ?? 0) > 0 || (opts.gainDb ?? 0) !== 0;
  const base = () => dbToGain(optsRef.current.gainDb ?? 0);

  useEffect(() => {
    if (wired.current && wired.current.el !== video) drop();
    if (!video) return;
    if (!wired.current) {
      if (!wanted) return;
      try {
        const ctx = new AudioContext({ latencyHint: "interactive" });
        const src = ctx.createMediaElementSource(video);
        const gate = ctx.createGain();
        const sum = ctx.createGain();
        const lvl = ctx.createGain();
        lvl.gain.value = base();
        src.connect(gate);
        gate.connect(sum);
        sum.connect(lvl);
        const graph = buildFxGraph(ctx, lvl, ctx.destination, fx);
        wired.current = { el: video, ctx, graph, src, gate, sum, lvl, an: null, extras: new Map() };
        setVer((v) => v + 1);
      } catch {
        return; // no Web Audio: the file keeps playing plainly
      }
    }
    const w = wired.current;
    w.graph.apply(fx);
    if (opts.analyser && !w.an) {
      try {
        const an = w.ctx.createAnalyser();
        an.fftSize = 2048;
        an.smoothingTimeConstant = 0.72;
        w.sum.connect(an);
        w.an = an;
        setVer((v) => v + 1);
      } catch {
        /* no analyser: the visualizer shows a quiet floor */
      }
    }
    if (w.ctx.state === "suspended") void w.ctx.resume().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, fx, wanted, opts.analyser]);

  // ReplayGain: the level moves with the file (smoothly, so a change never clicks).
  useEffect(() => {
    const w = wired.current;
    if (!w || fadingOut.current) return;
    const t = w.ctx.currentTime;
    w.lvl.gain.cancelScheduledValues(t);
    w.lvl.gain.setTargetAtTime(base(), t, 0.02);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts.gainDb, ver]);

  // Fades: in on every play (a start, or a resume after a pause), out over the last seconds of the file.
  useEffect(() => {
    if (!video) return;
    const ramp = (to: number, ms: number, from?: number) => {
      const w = wired.current;
      if (!w) return;
      const t = w.ctx.currentTime;
      w.lvl.gain.cancelScheduledValues(t);
      if (from !== undefined) w.lvl.gain.setValueAtTime(from, t);
      else w.lvl.gain.setValueAtTime(w.lvl.gain.value, t);
      if (ms <= 0) w.lvl.gain.setValueAtTime(to, t);
      else w.lvl.gain.linearRampToValueAtTime(to, t + ms / 1000);
    };
    const onPlay = () => {
      const ms = Math.max(optsRef.current.fadeMs ?? 0, nextFade.current);
      nextFade.current = 0;
      fadingOut.current = false;
      if (ms > 0 && wired.current) ramp(base(), ms, 0);
    };
    const onTime = () => {
      const ms = optsRef.current.fadeMs ?? 0;
      const w = wired.current;
      if (!w || ms <= 0 || !Number.isFinite(video.duration) || video.duration < (ms / 1000) * 3) return;
      const left = (video.duration - video.currentTime) / Math.max(0.1, video.playbackRate);
      if (!fadingOut.current && !video.paused && left <= ms / 1000 && left > 0.05) {
        fadingOut.current = true;
        ramp(0, left * 1000);
      } else if (fadingOut.current && left > ms / 1000 + 0.3) {
        // Seeked back from the end: the level returns.
        fadingOut.current = false;
        ramp(base(), 80);
      }
    };
    const onPause = () => {
      // Paused (or the track ended) mid-fade: the next play starts from its own fade-in.
      if (!video.ended) fadingOut.current = false;
    };
    video.addEventListener("play", onPlay);
    video.addEventListener("timeupdate", onTime);
    video.addEventListener("seeked", onTime);
    video.addEventListener("pause", onPause);
    return () => {
      video.removeEventListener("play", onPlay);
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("seeked", onTime);
      video.removeEventListener("pause", onPause);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video]);

  useEffect(() => drop, []);

  return {
    fx,
    setFx,
    reset,
    /** Whether the effects are on (for a lit button). */
    active: !isNeutral(fx),
    /** How much Tame boom holds the bass down right now, in dB (0 when off, idle or not routed). */
    tamed: useCallback(() => wired.current?.graph.tamed() ?? 0, []),
    /** The analyser for the visualizer (null until the route is built). */
    getAnalyser: useCallback(() => wired.current?.an ?? null, []),
    /** The route exists (a re-render hint for whoever shows the analyser). */
    routed: ver,
    /** The next file's first play fades in over this long (a crossfade). */
    fadeInNext: (ms: number) => {
      nextFade.current = ms;
    },
    /** Opens or closes the element's own sound (smoothly) while other sounds play in its place. */
    gateOwn: useCallback((on: boolean) => {
      const w = wired.current;
      if (!w) return;
      const t = w.ctx.currentTime;
      w.gate.gain.cancelScheduledValues(t);
      w.gate.gain.setTargetAtTime(on ? 1 : 0, t, 0.012);
    }, []),
    /** Joins another element's sound to the route (before the effects); null until the route exists. */
    addInput: useCallback((el: HTMLMediaElement): FxInput | null => {
      const w = wired.current;
      if (!w) return null;
      const had = w.extras.get(el);
      if (had) return had;
      try {
        const src = w.ctx.createMediaElementSource(el);
        const meter = w.ctx.createAnalyser();
        meter.fftSize = 512;
        const gain = w.ctx.createGain();
        gain.gain.value = 0;
        src.connect(meter);
        src.connect(gain);
        gain.connect(w.sum);
        const x = { src, gain, meter };
        w.extras.set(el, x);
        return x;
      } catch {
        return null;
      }
    }, []),
    /** Takes a joined element off the route. */
    removeInput: useCallback((el: HTMLMediaElement) => {
      const w = wired.current;
      const x = w?.extras.get(el);
      if (!w || !x) return;
      w.extras.delete(el);
      try {
        x.src.disconnect();
        x.meter.disconnect();
        x.gain.disconnect();
      } catch {
        /* already gone */
      }
    }, []),
  };
}
