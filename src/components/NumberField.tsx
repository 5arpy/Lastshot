/**
 * A number the user can type freely. While the field has focus it keeps its
 * own draft (no clamping, no re-sync from the outside on every key); Enter or
 * leaving the field commits it, clamped. Escape puts the value back. The
 * arrow keys and the mouse wheel (while focused, or with Alt) step at once; Shift and
 * Page Up / Page Down step ten times as far. It takes units ("2 min" into a
 * seconds field) and arithmetic ("60*2"). Right-click: reset, copy, paste, set as
 * my default. Double-click resets when the field has a default.
 */
import { useEffect, useRef, useState } from "react";
import { cn } from "../utils/cn";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import { nudgeBlocked, parseNum, parseNumOr, showNum, stepNum } from "../lib/numdraft";
import { clamp, dbText, parseValue, type Loudness, scrubValue, SCRUB_PX, savedDefault, setSavedDefault, wheelAllowed } from "../lib/valueControl";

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
  /** Double-click and the menu's Reset go here. */
  defaultValue?: number;
  /** A key to save "set as my default" under (the right-click menu). */
  id?: string;
  /** Required: a bare number field names nothing to a screen reader. */
  "aria-label": string;
  /** The things this field edits have different values: it shows "mixed" and changes nothing until a number is typed. */
  mixed?: boolean;
  /** "s", "%", "px": read out with the value ("5 s"). */
  unit?: string;
  /** A loudness field: "percent" (100 = unity) or "linear" (1 = unity). "-6 dB" can be typed; the dB shows in the tooltip and for screen readers. */
  loudness?: Loudness;
  title?: string;
  testid?: string;
}

export default function NumberField({ value, min, max, step, onChange, emptyValue, offAtMin, placeholder, autoFocus, disabled, digits = 2, className, title, testid, unit, defaultValue, id, loudness, mixed, ...rest }: NumberFieldProps) {
  const [draft, setDraftState] = useState(mixed ? "" : showNum(value, digits));
  const draftRef = useRef(draft);
  const setDraft = (s: string) => {
    draftRef.current = s;
    setDraftState(s);
  };
  const editing = useRef(false);
  const [focused, setFocused] = useState(false);
  const latest = useRef({ value, onChange, min, max, step, digits, disabled, emptyValue, offAtMin });
  latest.current = { value, onChange, min, max, step, digits, disabled, emptyValue, offAtMin };
  const mixedRef = useRef(!!mixed);
  mixedRef.current = !!mixed;
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [, bump] = useState(0);
  const userDef = savedDefault(id);
  const def = userDef ?? defaultValue;
  /** Puts a value in as a typed one: shown, and sent when it changed. */
  const put = (v: number) => {
    const { value: v0, onChange: f, min: lo, max: hi, digits: d } = latest.current;
    const nv = clamp(v, lo, hi);
    setDraft(showNum(nv, d));
    if (nv !== v0) f(nv);
  };
  const menuItems = (): PopMenuItem[] => {
    const items: PopMenuItem[] = [
      { label: "Select the value", run: () => input.current?.focus() },
      { label: def !== undefined ? `Reset to ${showNum(def, latest.current.digits)}${unit ?? ""}` : "Reset", off: def === undefined || def === latest.current.value, title: def === undefined ? "This field has no default" : undefined, run: () => def !== undefined && put(def) },
      "-",
      { label: "Copy value", run: () => void navigator.clipboard?.writeText(showNum(latest.current.value, latest.current.digits)).catch(() => undefined) },
      {
        label: "Paste value",
        run: () =>
          void navigator.clipboard
            ?.readText()
            .then((t) => {
              const v = parseValue(t, unit ?? "", loudness);
              if (v !== null) put(v);
            })
            .catch(() => undefined),
      },
    ];
    if (id) {
      items.push("-", {
        label: `Set ${showNum(latest.current.value, latest.current.digits)} as my default`,
        off: userDef === latest.current.value,
        run: () => {
          setSavedDefault(id, latest.current.value);
          bump((n) => n + 1);
        },
      });
      if (userDef !== undefined)
        items.push({
          label: "Back to the original default",
          run: () => {
            setSavedDefault(id, undefined);
            bump((n) => n + 1);
          },
        });
    }
    return items;
  };

  // The outside value shows, except while the user is typing.
  useEffect(() => {
    if (!editing.current) setDraft(mixed ? "" : showNum(value, digits));
  }, [value, digits, mixed]);

  const commit = () => {
    const { value: v0, onChange: f, min: lo, max: hi, digits: d, emptyValue: empty } = latest.current;
    // Mixed and nothing typed: nothing changes, and the field stays "mixed".
    if (mixedRef.current && !draftRef.current.trim()) return setDraft("");
    const typedV = parseValue(draftRef.current, unit ?? "", loudness);
    // A typed dB is turned into the field's number: kept to the digits it shows (-6 dB is 50.1 %, not 50.11872336).
    const typedR = typedV !== null && loudness ? Math.round(typedV * 10 ** d) / 10 ** d : typedV;
    const v = typedR !== null ? clamp(typedR, lo, hi) : parseNumOr(draftRef.current, lo, hi, empty);
    setDraft(showNum(v ?? v0, d));
    if (v !== null && (v !== v0 || mixedRef.current)) f(v);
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
      if (!wheelAllowed(document.activeElement === el, e.altKey) || latest.current.disabled || !e.deltaY) return;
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
      aria-valuetext={loudness ? `${showNum(value, digits)}${unit ? ` ${unit}` : ""} (${dbText(value, loudness)})` : unit ? `${showNum(value, digits)} ${unit}` : undefined}
      aria-label={rest["aria-label"]}
      title={loudness ? `${title ? `${title}. ` : ""}${dbText(value, loudness)}. You can type dB too (-6 dB).` : title}
      data-testid={testid}
      value={draft}
      placeholder={mixed ? "mixed" : placeholder}
      autoFocus={autoFocus}
      disabled={disabled}
      onContextMenu={(e) => {
        if (disabled) return;
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
      onDoubleClick={() => {
        // A field with a default: double-click puts it back (a plain field keeps the word selection).
        if (def !== undefined && !disabled && def !== latest.current.value) put(def);
      }}
      spellCheck={false}
      autoComplete="off"
      // Drag over the field (not yet focused) to scrub it: up or right raises, Shift is fine, Ctrl coarse.
      // A plain click still focuses it and selects the number.
      onMouseDown={(e) => {
        const el = e.currentTarget;
        if (e.button !== 0 || disabled || document.activeElement === el) return;
        e.preventDefault();
        const sx = e.clientX;
        const sy = e.clientY;
        const v0 = latest.current.value;
        let scrubbing = false;
        let anchor = { x: sx, y: sy, v: v0, shift: e.shiftKey };
        const move = (m: MouseEvent) => {
          if (!scrubbing && Math.hypot(m.clientX - sx, m.clientY - sy) < SCRUB_PX) return;
          scrubbing = true;
          document.body.style.cursor = "ns-resize";
          if (anchor.shift !== m.shiftKey) anchor = { x: m.clientX, y: m.clientY, v: latest.current.value, shift: m.shiftKey };
          const { min: lo, max: hi, step: st, digits: d, onChange: f } = latest.current;
          // Off stays Off: only a typed number turns it on.
          if (latest.current.offAtMin && anchor.v <= lo) return;
          const v = scrubValue(anchor.v, anchor.y - m.clientY + (m.clientX - anchor.x), { min: lo, max: hi, step: st }, { shift: m.shiftKey, ctrl: m.ctrlKey });
          setDraft(showNum(v, d));
          if (v !== latest.current.value) f(v);
        };
        const up = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
          document.body.style.cursor = "";
          if (!scrubbing) {
            el.focus();
            el.select();
          }
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      }}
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
      {menu && <PopMenu at={menu} items={menuItems()} onClose={() => setMenu(null)} label={`${rest["aria-label"]} options`} />}
      {outside && (
        <span aria-live="polite" className="absolute left-0 top-full z-10 mt-0.5 whitespace-nowrap rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-warn shadow">
          {showNum(min, digits)} to {showNum(max, digits)}
          {unit ? ` ${unit}` : ""}
        </span>
      )}
    </span>
  );
}
