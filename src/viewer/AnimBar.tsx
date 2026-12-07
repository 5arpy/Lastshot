/**
 * The bar of an animated picture (GIF, WebP, APNG): play, frame steps, a seek bar, the time and
 * frame number, speed and loop. It listens to the animation itself, so the viewer does not
 * re-render on every frame.
 */
import { useEffect, useReducer, useRef } from "react";
import SpeedButton from "./SpeedButton";
import { cn } from "../utils/cn";
import { clock } from "../lib/timefmt";
import type { AnimVideo } from "./anim";

const iconBtn = "grid h-8 w-8 shrink-0 place-items-center rounded-md transition-colors hover:bg-white/10";

/** Re-renders when the animation's state changes (a frame, play, pause, a new speed). */
export function useAnimState(a: AnimVideo | null): void {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!a) return;
    const evs = ["timeupdate", "play", "pause", "ratechange", "seeked", "durationchange", "ended"];
    // A frame of an animation at 25 fps would redraw this bar 25 times a second: 10 is plenty for a label and a thumb.
    let last = 0;
    let timer = 0;
    const on = (e: Event) => {
      const now = performance.now();
      if (e.type === "timeupdate" && now - last < 100) {
        if (!timer) timer = window.setTimeout(() => ((timer = 0), (last = performance.now()), bump()), 100);
        return;
      }
      last = now;
      bump();
    };
    evs.forEach((e) => a.addEventListener(e, on));
    bump();
    return () => {
      evs.forEach((e) => a.removeEventListener(e, on));
      window.clearTimeout(timer);
    };
  }, [a]);
}

export default function AnimBar({
  anim,
  wheelSign = -1,
  floating,
  speed,
  onSpeed,
  onSpeedReset,
  speedTyping,
  onSpeedTyping,
  onSpeedMenu,
  keyTip,
}: {
  onSpeed: (s: number) => void;
  onSpeedReset: () => void;
  speedTyping: boolean;
  onSpeedTyping: (on: boolean) => void;
  anim: AnimVideo;
  /** -1: wheel up goes forward (the viewer setting); 1: down goes forward. */
  wheelSign?: number;
  floating: boolean;
  speed: number;
  onSpeedMenu: (e: { currentTarget: HTMLElement }) => void;
  /** The key of a viewer control, for its tooltip. */
  keyTip: (label: string, scope: string, id: string) => string;
}) {
  useAnimState(anim);
  const bar = useRef<HTMLDivElement | null>(null);
  const dur = anim.duration;
  const t = anim.currentTime;
  const frac = dur > 0 ? Math.min(1, t / dur) : 0;
  const tone = floating ? "text-white/80" : "text-ink-3 hover:text-ink";
  const at = (x: number) => {
    const r = bar.current?.getBoundingClientRect();
    return r && dur > 0 ? Math.max(0, Math.min(dur, ((x - r.left) / Math.max(1, r.width)) * dur)) : 0;
  };
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    anim.pause();
    const start = anim.currentTime;
    anim.currentTime = at(e.clientX);
    // Shift = fine (a tenth of the speed, from where you pressed it); Esc puts the frame back.
    let ax = e.clientX;
    let at0 = anim.currentTime;
    let wasFine = false;
    const mv = (ev: PointerEvent) => {
      if (ev.shiftKey && !wasFine) { ax = ev.clientX; at0 = anim.currentTime; }
      wasFine = ev.shiftKey;
      const w = Math.max(1, bar.current?.getBoundingClientRect().width ?? 1);
      anim.currentTime = ev.shiftKey ? Math.max(0, Math.min(dur, at0 + ((ev.clientX - ax) / w) * dur * 0.1)) : at(ev.clientX);
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      anim.currentTime = start;
      up();
    };
    const up = () => {
      window.removeEventListener("keydown", key, true);
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
    };
    window.addEventListener("keydown", key, true);
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  return (
    <div className="flex items-center gap-1" data-testid="viewer-anim-bar" role="group" aria-label="Animation">
      <button type="button" className={cn(iconBtn, tone)} onClick={() => (anim.paused ? void anim.play() : anim.pause())} title={keyTip(anim.paused ? "Play" : "Pause", "viewer", "play") + " (or Space)"} aria-label={anim.paused ? "Play" : "Pause"} data-testid="viewer-anim-play">
        {anim.paused ? (
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4.5 2.8v10.4L13 8z" /></svg>
        ) : (
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current"><path d="M4 3h3v10H4zM9 3h3v10H9z" /></svg>
        )}
      </button>
      <button type="button" className={cn(iconBtn, tone)} onClick={() => anim.step(-1)} title={keyTip("One frame back", "viewer", "frame-back")} aria-label="One frame back" data-testid="viewer-anim-back">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><path d="M3 3h1.5v10H3zM13 3v10L6 8z" /></svg>
      </button>
      <button type="button" className={cn(iconBtn, tone)} onClick={() => anim.step(1)} title={keyTip("One frame on", "viewer", "frame-on")} aria-label="One frame on" data-testid="viewer-anim-on">
        <svg viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-current"><path d="M11.5 3H13v10h-1.5zM3 3v10l7-5z" /></svg>
      </button>
      <div
        ref={bar}
        className="group relative mx-1 h-8 min-w-16 flex-1 cursor-pointer touch-none"
        onPointerDown={down}
        onWheel={(e) => {
          e.preventDefault();
          anim.step((e.deltaY > 0 ? 1 : -1) * wheelSign);
        }}
        role="slider"
        tabIndex={0}
        aria-label="Frame"
        aria-valuemin={1}
        aria-valuemax={anim.frames}
        aria-valuenow={anim.frame + 1}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            anim.step(e.key === "ArrowRight" ? 1 : -1);
          }
        }}
        data-testid="viewer-anim-seek"
      >
        <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-white/15 transition-[height] group-hover:h-2" />
        <div className="pointer-events-none absolute left-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-accent group-hover:h-2" style={{ width: `${frac * 100}%` }} />
        <div className="pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow" style={{ left: `${frac * 100}%` }} />
      </div>
      <span className="shrink-0 whitespace-nowrap font-mono text-[11.5px] tabular-nums" data-testid="viewer-anim-time">
        {clock(t)} / {clock(dur)}{anim.complete ? "" : "…"}
      </span>
      <span className={cn("ml-1 shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums", floating ? "text-white/60" : "text-ink-4")} title="Frame number / frames" data-testid="viewer-anim-frame">
        {anim.frame + 1}/{anim.frames}
      </span>
      <SpeedButton
        speed={speed}
        onSpeed={onSpeed}
        onReset={onSpeedReset}
        typing={speedTyping}
        onTyping={onSpeedTyping}
        onMenu={onSpeedMenu}
        className={cn("flex h-7 w-12 shrink-0 items-center justify-center rounded-md font-mono text-[11.5px] hover:bg-white/10", speed !== 1 ? "text-accent-fg" : tone)}
        title={keyTip("Speed. Click: the list. Drag sideways to change it (Shift: fine). Double-click: normal. J slower, L faster", "viewer", "faster")}
        testid="viewer-anim-speed"
      />
      <button
        type="button"
        className={cn(iconBtn, "h-7 w-7", anim.loop ? "text-accent-fg" : tone)}
        onClick={() => {
          anim.loop = !anim.loop;
          anim.dispatchEvent(new Event("ratechange"));
        }}
        title={anim.loop ? "Loops: click to play once" : "Plays once: click to loop"}
        aria-pressed={anim.loop}
        aria-label="Loop"
        data-testid="viewer-anim-loop"
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4 fill-none stroke-current" strokeWidth="1.4"><path d="M3 7V6a2 2 0 012-2h7M10 2l2 2-2 2M13 9v1a2 2 0 01-2 2H4M6 14l-2-2 2-2" /></svg>
      </button>
    </div>
  );
}

