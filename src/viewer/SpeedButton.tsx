/**
 * The speed readout on the bar (A27, A28): it is a value control that looks like
 * a button. Click opens the speed list (presets, "Type a speed…"); drag it
 * sideways to change the speed (Shift fine, Ctrl coarse, Esc puts it back);
 * double-click goes back to 1×. "Type a speed…" turns it into the shared number
 * field. A speed that is not on the list (1.15×) shows as the current one.
 */
import { useEffect, useRef } from "react";
import type { PointerEvent as RPointerEvent } from "react";
import NumberField from "../components/NumberField";
import { cn } from "../utils/cn";
import { scrubValue, SCRUB_PX } from "../lib/valueControl";

export const SPEED_MIN = 0.1;
export const SPEED_MAX = 16;
const SPEED_STEP = 0.05;

export default function SpeedButton({
  speed,
  onSpeed,
  onMenu,
  onReset,
  typing,
  onTyping,
  className,
  title,
  testid,
}: {
  speed: number;
  onSpeed: (s: number) => void;
  /** A plain click: open the list. */
  onMenu: (e: { currentTarget: HTMLElement }) => void;
  /** Double-click: back to 1× (the caller also closes the list). */
  onReset: () => void;
  typing: boolean;
  onTyping: (on: boolean) => void;
  className?: string;
  title: string;
  testid?: string;
}) {
  const drag = useRef<{ x: number; y: number; v: number; shift: boolean; id: number; moved: boolean } | null>(null);
  const live = useRef(speed);
  live.current = speed;
  const swallow = useRef(false);
  const field = useRef<HTMLSpanElement | null>(null);
  // "Type a speed…": the box takes the focus with its text selected, so a number typed at once replaces it (T9).
  useEffect(() => {
    if (typing) field.current?.querySelector("input")?.select();
  }, [typing]);

  if (typing)
    return (
      <span ref={field} className="inline-flex shrink-0 items-center" onKeyDown={(e) => e.stopPropagation()}>
        <NumberField autoFocus value={speed} min={SPEED_MIN} max={SPEED_MAX} step={SPEED_STEP} digits={2} unit="×" defaultValue={1} onChange={onSpeed} onDone={() => onTyping(false)} aria-label="Speed" testid={testid ? `${testid}-field` : undefined} className="h-7 w-14 rounded-md border border-white/25 bg-black/50 px-1 text-right font-mono text-[11.5px] text-white outline-none focus:border-[#7d8ff0]" />
      </span>
    );

  const move = (e: RPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < SCRUB_PX) return;
    d.moved = true;
    if (d.shift !== e.shiftKey) {
      // The mode changed mid-drag: carry on from here, no jump.
      drag.current = { ...d, shift: e.shiftKey, x: e.clientX, y: e.clientY, v: live.current };
      return;
    }
    const v = scrubValue(d.v, e.clientX - d.x + (d.y - e.clientY), { min: SPEED_MIN, max: SPEED_MAX, step: SPEED_STEP }, { shift: e.shiftKey, ctrl: e.ctrlKey });
    if (v !== live.current) onSpeed(v);
  };
  const end = (cancel: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.moved) swallow.current = true;
    if (cancel && d.moved) onSpeed(d.v);
  };
  return (
    <button
      type="button"
      className={cn(className, "cursor-ew-resize touch-none")}
      title={title}
      data-testid={testid}
      aria-label={`Speed ${speed}×`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        drag.current = { x: e.clientX, y: e.clientY, v: live.current, shift: e.shiftKey, id: e.pointerId, moved: false };
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          /* a synthetic pointer */
        }
      }}
      onPointerMove={move}
      onPointerUp={() => end(false)}
      onPointerCancel={() => end(true)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && drag.current) {
          e.stopPropagation();
          end(true);
        } else if (e.key === " " && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
          // Space on the Tab-focused button opens the list, like a click (the surface's own Space plays only when the click, not Tab, gave the button its focus).
          e.preventDefault();
          e.stopPropagation();
          onMenu(e);
        } else if (e.key === "Enter" || e.key === "F2") {
          e.preventDefault();
          onTyping(true);
        } else if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          onReset();
        }
      }}
      onClick={(e) => {
        if (swallow.current) {
          swallow.current = false;
          return;
        }
        onMenu(e);
      }}
      onDoubleClick={onReset}
    >
      {speed}×
    </button>
  );
}
