/**
 * A slider that saves once. While it moves it keeps its own value and may call
 * `onLive` (at most 10 times a second, nothing saved); the release, a key up or
 * leaving it calls `onCommit` with the final value. Double-click resets to
 * `defaultValue`; the mouse wheel over a focused slider moves one step
 * (Shift: a fine step). A saved value outside min..max stays until the user
 * moves the slider.
 */
import { useEffect, useRef, useState } from "react";

export interface RangeFieldProps {
  value: number;
  min: number;
  max: number;
  step: number;
  onCommit: (v: number) => void;
  onLive?: (v: number) => void;
  defaultValue?: number;
  /** Wheel/Shift step; defaults to a fifth of `step`, at least 1. */
  fineStep?: number;
  /** Shows the moving value beside the slider (e.g. "%"). */
  unit?: string;
  className?: string;
  "aria-label"?: string;
  testid?: string;
}

export default function RangeField({ value, min, max, step, onCommit, onLive, defaultValue, fineStep, className = "cf-range w-44", testid, unit, ...rest }: RangeFieldProps) {
  const [draft, setDraft] = useState(value);
  const dragging = useRef(false);
  const draftRef = useRef(value);
  const lastLive = useRef(0);
  /** A live preview was sent since the last commit (the engine may hold a value that was never saved). */
  const previewed = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const latest = useRef({ value, onCommit, onLive });
  latest.current = { value, onCommit, onLive };

  useEffect(() => {
    if (!dragging.current) {
      draftRef.current = value;
      setDraft(value);
    }
  }, [value]);

  const set = (v: number, live: boolean) => {
    draftRef.current = v;
    setDraft(v);
    if (live && latest.current.onLive) {
      const now = Date.now();
      if (now - lastLive.current >= 100) {
        lastLive.current = now;
        previewed.current = true;
        latest.current.onLive(v);
      }
    }
  };
  const commit = () => {
    dragging.current = false;
    const v = draftRef.current;
    // Always send the final value to a live preview, even when it equals the
    // saved one: the throttle may have left the engine at a value in between.
    if (previewed.current || v !== latest.current.value) latest.current.onLive?.(v);
    previewed.current = false;
    if (v !== latest.current.value) latest.current.onCommit(v);
  };
  const clampRef = useRef((v: number) => v);
  clampRef.current = (v: number) => Math.min(max, Math.max(min, v));
  const stepRef = useRef({ step, fineStep });
  stepRef.current = { step, fineStep };

  // Leaving mid-drag (Settings closed, window closed) puts the engine back to
  // the saved value, so a preview never sticks.
  useEffect(
    () => () => {
      if (previewed.current) latest.current.onLive?.(latest.current.value);
    },
    [],
  );

  // The wheel moves a focused slider one step and does not scroll the page
  // (React's onWheel is passive, so preventDefault needs a native listener).
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (document.activeElement !== el) return;
      e.preventDefault();
      const { step: st0, fineStep: fs } = stepRef.current;
      const st = e.shiftKey ? (fs ?? Math.max(1, st0 / 5)) : st0;
      dragging.current = true;
      set(clampRef.current(draftRef.current + (e.deltaY < 0 ? st : -st)), true);
      commitRef.current();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const clamp = (v: number) => Math.min(max, Math.max(min, v));

  const input = (
    <input
      ref={inputRef}
      type="range"
      className={className}
      min={min}
      max={max}
      step={step}
      value={Math.min(max, Math.max(min, draft))}
      data-testid={testid}
      title={defaultValue !== undefined ? "Double-click to reset" : undefined}
      aria-label={rest["aria-label"]}
      onPointerDown={() => (dragging.current = true)}
      onChange={(e) => {
        dragging.current = true;
        set(Number(e.target.value), true);
      }}
      onPointerUp={commit}
      onPointerCancel={commit}
      onKeyUp={commit}
      onBlur={commit}
      onDoubleClick={() => {
        if (defaultValue === undefined) return;
        dragging.current = true;
        set(clamp(defaultValue), false);
        commit();
      }}
    />
  );
  if (unit === undefined) return input;
  return (
    <span className="flex items-center gap-2">
      {input}
      <span className="w-12 text-right text-[12px] tabular-nums text-ink-3">
        {draft}
        {unit}
      </span>
    </span>
  );
}
