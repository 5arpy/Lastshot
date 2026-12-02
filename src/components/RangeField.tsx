/**
 * A slider that saves once (the app's `Slider`, see ValueControl.tsx for what
 * it does: fine/coarse drag, double-click reset, typing, right-click menu).
 * While it moves it may call `onLive` (at most 10 times a second, nothing
 * saved); the end of the gesture calls `onCommit` with the final value.
 * A saved value outside min..max stays until the user moves the slider.
 */
import { useEffect, useRef } from "react";
import { Slider } from "./ValueControl";
import type { Loudness } from "../lib/valueControl";

export interface RangeFieldProps {
  value: number;
  min: number;
  max: number;
  step: number;
  onCommit: (v: number) => void;
  onLive?: (v: number) => void;
  defaultValue?: number;
  /** The grid Shift works on; defaults to a tenth of `step` (whole numbers stay whole). */
  fineStep?: number;
  /** Shows the value beside the slider (e.g. "%"); typing it works too. */
  unit?: string;
  /** The value that means Off (double-click at the default goes there and back). */
  offValue?: number;
  /** Save the user's own default under this key (right-click menu). */
  id?: string;
  /** A loudness setting: shows its dB while dragging and takes "-6 dB" typed. */
  loudness?: Loudness;
  className?: string;
  "aria-label"?: string;
  testid?: string;
}

export default function RangeField({ value, min, max, step, onCommit, onLive, defaultValue, fineStep, className = "cf-range w-44", testid, unit, offValue, id, loudness, ...rest }: RangeFieldProps) {
  const lastLive = useRef(0);
  /** A live preview was sent since the last commit (the engine may hold a value that was never saved). */
  const previewed = useRef(false);
  const latest = useRef({ value, onCommit, onLive });
  latest.current = { value, onCommit, onLive };

  // Always send the final value to a live preview, even when it equals the
  // saved one: the throttle may have left the engine at a value in between.
  const settle = (v: number) => {
    if (previewed.current || v !== latest.current.value) latest.current.onLive?.(v);
    previewed.current = false;
  };
  // Leaving mid-drag (Settings closed, window closed) puts the engine back to
  // the saved value, so a preview never sticks.
  useEffect(
    () => () => {
      if (previewed.current) latest.current.onLive?.(latest.current.value);
    },
    [],
  );
  return (
    <Slider
      value={value}
      min={min}
      max={max}
      step={step}
      fineStep={fineStep}
      defaultValue={defaultValue}
      offValue={offValue}
      id={id}
      loudness={loudness}
      unit={unit}
      readout={unit === undefined ? "none" : "side"}
      className={className}
      testid={testid}
      aria-label={rest["aria-label"] ?? "Value"}
      onChange={(v) => {
        const f = latest.current.onLive;
        if (!f) return;
        const now = Date.now();
        if (now - lastLive.current >= 100) {
          lastLive.current = now;
          previewed.current = true;
          f(v);
        }
      }}
      onCommit={(v) => {
        settle(v);
        latest.current.onCommit(v);
      }}
      onEnd={settle}
    />
  );
}
