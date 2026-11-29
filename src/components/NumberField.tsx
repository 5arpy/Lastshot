/**
 * A number the user can type freely. While the field has focus it keeps its
 * own draft (no clamping, no re-sync from the outside on every key); Enter or
 * leaving the field commits it, clamped. Escape puts the value back. The
 * arrow keys and the mouse wheel (while focused) step at once; Shift and
 * Page Up / Page Down step ten times as far.
 */
import { useEffect, useRef, useState } from "react";
import { cn } from "../utils/cn";
import { nudgeBlocked, parseNum, parseNumOr, showNum, stepNum } from "../lib/numdraft";

export interface NumberFieldProps {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  /** What an emptied field commits (e.g. 0 = off). Without it, empty puts the value back. */
  emptyValue?: number;
  /** Shown while the field is empty. */
  placeholder?: string;
  /** The minimum means "off": the arrows, wheel, Home/End never step away from it; only a typed number does. */
  offAtMin?: boolean;
  /** Takes the focus when it appears (e.g. right after "Custom…" was picked). */
  autoFocus?: boolean;
  disabled?: boolean;
  /** Decimals shown. */
  digits?: number;
  className?: string;
  /** Required: a bare number field names nothing to a screen reader. */
  "aria-label": string;
  /** "s", "%", "px": read out with the value ("5 s"). */
  unit?: string;
  title?: string;
  testid?: string;
}

export default function NumberField({ value, min, max, step, onChange, emptyValue, offAtMin, placeholder, autoFocus, disabled, digits = 2, className, title, testid, unit, ...rest }: NumberFieldProps) {
  const [draft, setDraftState] = useState(showNum(value, digits));
  const draftRef = useRef(draft);
  const setDraft = (s: string) => {
    draftRef.current = s;
    setDraftState(s);
  };
  const editing = useRef(false);
  const [focused, setFocused] = useState(false);
  const latest = useRef({ value, onChange, min, max, step, digits, disabled, emptyValue, offAtMin });
  latest.current = { value, onChange, min, max, step, digits, disabled, emptyValue, offAtMin };

  // The outside value shows, except while the user is typing.
  useEffect(() => {
    if (!editing.current) setDraft(showNum(value, digits));
  }, [value, digits]);

  const commit = () => {
    const { value: v0, onChange: f, min: lo, max: hi, digits: d, emptyValue: empty } = latest.current;
    const v = parseNumOr(draftRef.current, lo, hi, empty);
    setDraft(showNum(v ?? v0, d));
    if (v !== null && v !== v0) f(v);
  };
  const nudge = (dir: 1 | -1, big: boolean) => {
    const { value: v0, onChange: f, min: lo, max: hi, step: st, digits: d } = latest.current;
    const base = parseNum(draftRef.current, lo, hi) ?? v0;
    // Off stays Off until a positive number is typed: no nudge turns a rule on.
    if (nudgeBlocked(latest.current.offAtMin, base, lo, dir)) return;
    const v = stepNum(base, big ? st * 10 : st, dir, lo, hi);
    setDraft(showNum(v, d));
    if (v !== v0) f(v);
  };
  const nudgeRef = useRef(nudge);
  nudgeRef.current = nudge;

  // The wheel steps while the field has focus (a non-passive listener, so the
  // page does not scroll instead).
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (document.activeElement !== el || latest.current.disabled || !e.deltaY) return;
      e.preventDefault();
      nudgeRef.current(e.deltaY < 0 ? 1 : -1, e.shiftKey);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  // A typed value outside the range is flagged while typing; the commit clamps it.
  const typed = focused ? Number(draft.trim().replace(",", ".").replace(/s*%$/, "")) : NaN;
  const outside = Number.isFinite(typed) && draft.trim() !== "" && (typed < min || typed > max);
  const field = (
    <input
      ref={input}
      type="text"
      inputMode="decimal"
      role="spinbutton"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={unit ? `${showNum(value, digits)} ${unit}` : undefined}
      aria-label={rest["aria-label"]}
      title={title}
      data-testid={testid}
      value={draft}
      placeholder={placeholder}
      autoFocus={autoFocus}
      disabled={disabled}
      spellCheck={false}
      autoComplete="off"
      onFocus={() => {
        editing.current = true;
        setFocused(true);
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        editing.current = false;
        setFocused(false);
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setDraft(showNum(latest.current.value, latest.current.digits));
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          nudge(e.key === "ArrowUp" ? 1 : -1, e.shiftKey);
        } else if (e.key === "PageUp" || e.key === "PageDown") {
          e.preventDefault();
          nudge(e.key === "PageUp" ? 1 : -1, true);
        } else if ((e.key === "Home" || e.key === "End") && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === e.currentTarget.value.length) {
          // Home / End jump to the ends only when the whole value is selected; otherwise they move the caret.
          e.preventDefault();
          const { min: lo, max: hi, value: v0, onChange: f, digits: d, offAtMin: off } = latest.current;
          if (off && e.key === "End" && v0 <= lo) return;
          const v = e.key === "Home" ? lo : hi;
          setDraft(showNum(v, d));
          if (v !== v0) f(v);
        }
      }}
      aria-invalid={outside || undefined}
      className={cn(className, outside && "!border-warn")}
    />
  );
  return (
    <span className="relative inline-block align-middle">
      {field}
      {outside && (
        <span aria-live="polite" className="absolute left-0 top-full z-10 mt-0.5 whitespace-nowrap rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-warn shadow">
          {showNum(min, digits)} to {showNum(max, digits)}
          {unit ? ` ${unit}` : ""}
        </span>
      )}
    </span>
  );
}
