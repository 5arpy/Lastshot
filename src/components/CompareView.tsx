import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "./Popup";
import { Seg } from "../editor/ui";
import { Slider } from "./ValueControl";
import NumberField from "./NumberField";
import { controlKeepsKey } from "../lib/keyFocus";
import { assetUrl } from "../lib/bridge";
import {
  COMPARE_SPEEDS,
  type CompareMode,
  alignAt,
  bTime,
  clampMaster,
  frameLen,
  needsResync,
  nudge,
  offsetText,
  overlap,
  stepMaster,
  swapOffset,
  wipeClip,
} from "../lib/compare";
import type { CompareAsk } from "../lib/compareUi";
import { cn } from "../utils/cn";

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const btn = "rounded-md border border-line bg-surface-2 px-2 py-1 text-[11px] text-ink-2 hover:text-ink disabled:opacity-40";
const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;

/**
 * Two clips, one transport (the free 2-up). Play, pause, seek, frame-step and
 * speed move both; the offset (nudged in frames) lines the same moment up in
 * both; Swap flips the sides; Side by side / Wipe / Blend look at them.
 * A is the master clock, B follows (see lib/compare.ts); B is only seeked when it drifts.
 */
export default function CompareView({ ask, onClose }: { ask: CompareAsk; onClose: () => void }) {
  const [left, setLeft] = useState(ask.a);
  const [right, setRight] = useState(ask.b);
  const [fps, setFps] = useState({ a: ask.fpsA || 60, b: ask.fpsB || 60 });
  const [dur, setDur] = useState({ a: 0, b: 0 });
  const [offset, setOffset] = useState(0);
  const [mode, setMode] = useState<CompareMode>("side");
  const [pos, setPos] = useState(0.5);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [t, setT] = useState(0);
  const [sound, setSound] = useState<"a" | "b" | "none">("a");
  const [frames, setFrames] = useState(true);
  const va = useRef<HTMLVideoElement | null>(null);
  const vb = useRef<HTMLVideoElement | null>(null);
  const tRef = useRef(0);
  /** Every video element this window made (refs are already empty when the cleanup runs). */
  const seen = useRef(new Set<HTMLVideoElement>());
  const A = { duration: dur.a, fps: fps.a };
  const B = { duration: dur.b, fps: fps.b };
  const ready = dur.a > 0 && dur.b > 0;
  const span = overlap(A, B, offset);
  const apart = ready && span.hi < span.lo;

  /** Puts both pictures at master time `m` (B at m + offset, held at its ends). */
  const seekBoth = useCallback(
    (m: number, off = offset) => {
      const a = va.current;
      const b = vb.current;
      if (!a || !b) return;
      tRef.current = m;
      a.currentTime = m;
      b.currentTime = Math.min(Math.max(0, bTime(m, off)), Math.max(0, dur.b - 0.001));
      setT(m);
    },
    [offset, dur.b],
  );

  // The shared clock: B follows A while playing (seeks only on real drift); both stop at the end of the shared span.
  useEffect(() => {
    if (!playing || !ready) return;
    let raf = 0;
    const tick = () => {
      const a = va.current;
      const b = vb.current;
      if (a && b) {
        const m = a.currentTime;
        tRef.current = m;
        setT(m);
        const s = overlap(A, B, offset);
        if (m >= s.hi - 0.02) {
          a.pause();
          b.pause();
          setPlaying(false);
          return;
        }
        const want = bTime(m, offset);
        if (want < 0) {
          if (!b.paused) b.pause();
          b.currentTime = 0;
        } else {
          if (b.paused) void b.play().catch(() => undefined);
          if (needsResync(b.currentTime, want, true)) b.currentTime = want;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, ready, offset, dur.a, dur.b, fps.a, fps.b]);

  useEffect(() => {
    for (const v of [va.current, vb.current]) if (v) v.playbackRate = rate;
  }, [rate, left, right, mode]);

  // A view change remounts the two videos (new elements, paused at the clock): stop the shared play so the clock and the pictures agree.
  useEffect(() => {
    setPlaying(false);
  }, [mode]);

  // Closing releases both decoders now (two 4K streams must not wait for the garbage collector).
  useEffect(() => {
    return () => {
      for (const v of seen.current) {
        v.pause();
        v.removeAttribute("src");
        v.load();
      }
    };
  }, []);

  const play = () => {
    const a = va.current;
    const b = vb.current;
    if (!a || !b || !ready || apart) return;
    let m = a.currentTime;
    if (m >= span.hi - 0.05 || m < span.lo) m = span.lo;
    seekBoth(m);
    void a.play().catch(() => undefined);
    if (bTime(m, offset) >= 0) void b.play().catch(() => undefined);
    setPlaying(true);
  };
  const pause = () => {
    va.current?.pause();
    vb.current?.pause();
    setPlaying(false);
  };
  const toggle = () => (playing ? pause() : play());
  const step = (dir: 1 | -1, n = 1) => {
    pause();
    let m = tRef.current;
    for (let i = 0; i < n; i++) m = stepMaster(m, dir, A, B, offset);
    seekBoth(m);
  };
  const setOff = (o: number) => {
    setOffset(o);
    if (!playing) seekBoth(clampMaster(tRef.current, A, B, o), o);
  };
  const swap = () => {
    pause();
    // The master clock is A's: after the swap it is the other clip's time.
    const m = Math.max(0, bTime(tRef.current, offset));
    setLeft(right);
    setRight(left);
    setFps({ a: fps.b, b: fps.a });
    setDur({ a: dur.b, b: dur.a });
    setOffset(swapOffset(offset));
    setSound((s) => (s === "a" ? "b" : s === "b" ? "a" : s));
    tRef.current = m;
    setT(m);
  };
  // A video that has just loaded (first open, or after a swap) goes where the clock says.
  const onMeta = (side: "a" | "b") => (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    setDur((d) => ({ ...d, [side]: v.duration }));
    v.currentTime = side === "a" ? tRef.current : Math.max(0, bTime(tRef.current, offset));
  };

  // Keys while the window is up (the dialog owns Esc).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      // A focused value control (the wipe or seek slider) owns its own arrows.
      if ((e.target as HTMLElement | null)?.closest?.('[role="slider"]') && e.key !== " ") return;
      // A button or switch reached with Tab keeps Space and Enter (its own click), as in the viewer.
      if (controlKeepsKey(e)) return;
      const big = e.shiftKey ? 10 : 1;
      // A held step or nudge waits for the seek in flight (a lower rate, never skipped or mixed frames); a tap always goes.
      const stepKey = (e.key === "ArrowLeft" && !e.altKey) || (e.key === "ArrowRight" && !e.altKey) || e.key === "," || e.key === "<" || e.key === "." || e.key === ">";
      if (stepKey && e.repeat && (va.current?.seeking || vb.current?.seeking)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.code === "Space") toggle();
      else if (e.key === "ArrowLeft" && !e.altKey) step(-1, big);
      else if (e.key === "ArrowRight" && !e.altKey) step(1, big);
      else if (e.key === "," || e.key === "<") setOff(nudge(offset, -big, A, B));
      else if (e.key === "." || e.key === ">") setOff(nudge(offset, big, A, B));
      else if (e.key === "s" || e.key === "S") swap();
      else if (e.key === "m" || e.key === "M") setMode((m) => (m === "side" ? "wipe" : m === "wipe" ? "blend" : "side"));
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const vid = (side: "a" | "b", src: string, extra?: string, style?: React.CSSProperties) => (
    <video
      key={side + src + mode}
      ref={(el) => {
        (side === "a" ? va : vb).current = el;
        if (el) seen.current.add(el);
      }}
      src={assetUrl(src)}
      muted={side === "a" ? sound !== "a" : sound !== "b"}
      playsInline
      preload="auto"
      onLoadedMetadata={onMeta(side)}
      className={cn("block max-h-full max-w-full object-contain", extra)}
      style={style}
      data-testid={`compare-${side}`}
    />
  );

  return (
    <Dialog title="Compare" onClose={onClose} testid="compare" className="w-[96vw] max-w-[1280px]">
      <div className="mt-2 flex flex-col gap-2 text-[12px]" data-testid="compare-body">
        <div className="flex flex-wrap items-center gap-2">
          <Seg
            value={mode}
            onChange={setMode}
            options={[
              { v: "side", label: "Side by side", title: "Both clips next to each other" },
              { v: "wipe", label: "Wipe", title: "One picture, split by a line you drag" },
              { v: "blend", label: "Blend", title: "The right clip over the left, see through" },
            ]}
          />
          <button type="button" className={btn} onClick={swap} title="Swap the two clips">⇄ Swap</button>
          <div className="flex items-center gap-1 text-[11px] text-ink-3">
            Sound
            <Seg value={sound} onChange={setSound} options={[{ v: "a", label: "Left" }, { v: "b", label: "Right" }, { v: "none", label: "Off" }]} />
          </div>
          <span className="ml-auto truncate text-[11px] text-ink-3" data-testid="compare-names">{base(left)} | {base(right)}</span>
        </div>

        <div className={cn("relative grid h-[min(56vh,640px)] gap-1 overflow-hidden rounded-lg border border-line bg-black", mode === "side" ? "grid-cols-2" : "grid-cols-1")} data-testid="compare-stage">
          {mode === "side" ? (
            <>
              <div className="grid place-items-center overflow-hidden">{vid("a", left)}</div>
              <div className="grid place-items-center overflow-hidden">{vid("b", right)}</div>
            </>
          ) : (
            <div className="relative grid place-items-center overflow-hidden">
              {vid("a", left)}
              <div className="pointer-events-none absolute inset-0 grid place-items-center">
                {vid("b", right, "absolute", mode === "wipe" ? { clipPath: wipeClip(pos) } : { opacity: pos })}
              </div>
              {mode === "wipe" && <div className="pointer-events-none absolute inset-y-0 w-0.5 bg-white/80" style={{ left: `${pos * 100}%` }} />}
            </div>
          )}
          {!ready && <div className="absolute inset-0 grid place-items-center text-ink-3">Loading both clips…</div>}
          {apart && <div className="absolute inset-x-0 top-2 mx-auto w-fit rounded bg-black/70 px-2 py-1 text-[11px] text-warn">The offset puts the clips apart: they never show at the same time. Nudge it back.</div>}
        </div>

        {mode !== "side" && (
          <label className="flex items-center gap-2 text-[11px] text-ink-3">
            {mode === "wipe" ? "Wipe line" : "Right clip strength"}
            <Slider min={0} max={1} step={0.005} fineStep={0.001} scale={100} unit="%" defaultValue={0.5} value={pos} onChange={setPos} className="flex-1" aria-label={mode === "wipe" ? "Wipe position" : "Blend strength"} testid="compare-pos" />
          </label>
        )}

        <div className="flex items-center gap-2">
          <button type="button" className={btn} onClick={toggle} disabled={!ready || apart} title="Play / pause both" data-testid="compare-play">{playing ? "Pause" : "Play"}</button>
          <button type="button" className={btn} onClick={() => step(-1)} disabled={!ready} title="Back one frame (Shift: 10 frames)" data-testid="compare-back">◀|</button>
          <button type="button" className={btn} onClick={() => step(1)} disabled={!ready} title="Forward one frame (Right; Shift 10)" data-testid="compare-fwd">|▶</button>
          <Slider
            readout="none"
            min={apart ? 0 : span.lo}
            max={apart ? dur.a : Math.max(span.lo, span.hi)}
            step={frameLen(A, B)}
            unit=" s"
            format={fmt}
            value={t}
            disabled={!ready}
            onChange={(v) => seekBoth(clampMaster(v, A, B, offset))}
            className="flex-1"
            aria-label="Seek both clips"
            title="Seek both clips. Drag; arrows step a frame (Shift finer, Ctrl 10 frames); click the time to type it."
            testid="compare-seek"
          />
          <span className="w-28 text-right font-mono text-[11px] text-ink-3" data-testid="compare-time">{fmt(t)} / {fmt(Math.max(0, span.hi))}</span>
          <Seg value={rate} onChange={setRate} options={COMPARE_SPEEDS.map((s) => ({ v: s, label: `${s}x` }))} />
          <NumberField value={rate} min={0.05} max={4} step={0.05} digits={2} unit="x" defaultValue={1} onChange={setRate} aria-label="Speed of both clips" testid="compare-rate" className="w-14 rounded border border-line bg-surface-2 px-1 py-0.5 text-right font-mono text-[11px] text-ink focus:border-accent focus:outline-none" />
        </div>

        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-2/50 px-2 py-1.5">
          <span className="text-[11px] text-ink-3">Line them up</span>
          <button type="button" className={btn} onClick={() => setOff(nudge(offset, -10, A, B))} title="Right plays 10 frames earlier">-10f</button>
          <button type="button" className={btn} onClick={() => setOff(nudge(offset, -1, A, B))} title="Right plays 1 frame earlier" data-testid="compare-nudge-minus">-1f</button>
          <button type="button" className="min-w-[150px] text-center font-mono text-[11px] text-ink" data-testid="compare-offset" onClick={() => setFrames((f) => !f)} title="Click: frames or seconds">
            {offsetText(offset, frames, Math.max(fps.a, fps.b))}
          </button>
          <button type="button" className={btn} onClick={() => setOff(nudge(offset, 1, A, B))} title="Right plays 1 frame later" data-testid="compare-nudge-plus">+1f</button>
          <button type="button" className={btn} onClick={() => setOff(nudge(offset, 10, A, B))} title="Right plays 10 frames later">+10f</button>
          <span className="mx-1 h-4 w-px bg-line" />
          <button type="button" className={btn} onClick={() => setOff(0)} title="Both start together">Align starts</button>
          <button type="button" className={btn} onClick={() => setOff(alignAt(dur.a, dur.b))} disabled={!ready} title="Both end together">Align ends</button>
          <button type="button" className={btn} onClick={() => setOff(0)} disabled={offset === 0}>Reset</button>
        </div>
        <p className="text-[10px] text-ink-4">Space plays both, Left and Right step a frame (Shift: 10), comma and period nudge the right clip, S swaps, M changes the view.</p>
      </div>
    </Dialog>
  );
}
