/**
 * A number the user can type freely. While the field has focus it keeps its
 * own draft (no clamping, no re-sync from the outside on every key); Enter or
 * leaving the field commits it, clamped. Escape puts the value back. The
 * arrow keys and the mouse wheel (while focused, or with Alt) step at once; Shift is
 * fine and Ctrl coarse (ten steps, like Page Up / Page Down): the same rule as every
 * slider and knob. Esc during a drag puts the value back. It takes units ("2 min" into a
 * seconds field) and arithmetic ("60*2"). Right-click: reset, copy, paste, set as
 * my default. Double-click resets when the field has a default.
 */
import { useEffect, useRef, useState } from "react";
import { bindValue, canUndoChangeOf, recordChange, undoChangeLabel, undoChangeOf } from "../lib/history/record";
import { cn } from "../utils/cn";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import { nudgeBlocked, parseNum, parseNumOr, showNum } from "../lib/numdraft";
import { clamp, controlId, dbText, fieldHint, fieldNudge, parseValue, type Loudness, SCRUB_PX, savedDefault, setSavedDefault, wheelMoves, wheelPolicy, autoDetent, heat, keyThroughDetent, scrubDetent, wheelThroughDetent } from "../lib/valueControl";

export interface NumberFieldProps {
  value: number;
  min: number;
  max: number;
  step: number;
  /** The grid Shift (fine) works on. Default: a tenth of the step, whole numbers stay whole. */
  fineStep?: number;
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
  /** The text a value shows as (a timecode "1:05.10"); typed text goes through `parseText` too. */
  format?: (v: number) => string;
  /** The field's own typed forms ("+2" from now, "1:30"): the value, null for "not understood", undefined to go on with the normal parsing. */
  parseText?: (text: string, now: number) => number | null | undefined;
  /** The field was left (Enter, Esc or blur): a field that appeared on request goes away. */
  onDone?: () => void;
}

let instances = 0;

export default function NumberField({ value, min, max, step, fineStep, onChange, emptyValue, offAtMin, placeholder, autoFocus, disabled, digits = 2, className, title, testid, unit, defaultValue, id, loudness, mixed, onDone, format, parseText, ...rest }: NumberFieldProps) {
  const [draft, setDraftState] = useState(mixed ? "" : format ? format(value) : showNum(value, digits));
  const draftRef = useRef(draft);
  const setDraft = (s: string) => {
    draftRef.current = s;
    setDraftState(s);
  };
  const editing = useRef(false);
  const [focused, setFocused] = useState(false);
  const latest = useRef({ format, parseText, value, onChange, min, max, step, fineStep, digits, disabled, emptyValue, offAtMin });
  latest.current = { format, parseText, value, onChange, min, max, step, fineStep, digits, disabled, emptyValue, offAtMin };
  const fmt = (v: number, d: number = latest.current.digits) => (latest.current.format ? latest.current.format(v) : showNum(v, d));
  const mixedRef = useRef(!!mixed);
  mixedRef.current = !!mixed;
  const [menu, setMenu] = useState<{ x: number; y: number; above?: number } | null>(null);
  const [, bump] = useState(0);
  const cid = controlId(id, rest["aria-label"], min, max);
  const userDef = savedDefault(cid);
  const def = userDef ?? defaultValue;
  const root = useRef<HTMLSpanElement | null>(null);
  /** The key of this field's steps in its tab's history: its id, else this instance (record.ts). */
  const ownKey = useRef("");
  if (!ownKey.current) ownKey.current = `number#${++instances}`;
  const stepKey = cid ?? ownKey.current;
  const mounted = useRef(true);
  /** A Settings row's number is one named step in its tab's history (card T13, T17); a field a host keeps its own undo for (the editor) records nothing here. */
  const inRow = () => !!root.current?.closest("[data-setting-row]");
  const setQuiet = (v: number) => {
    setDraft(fmt(v));
    latest.current.onChange(v);
  };
  const setQuietRef = useRef(setQuiet);
  setQuietRef.current = setQuiet;
  useEffect(() => {
    mounted.current = true;
    const unbind = bindValue<number>(stepKey, (v) => setQuietRef.current(v), () => mounted.current);
    return () => {
      mounted.current = false;
      unbind();
    };
  }, [stepKey]);
  /** Sends a changed number on: recorded first as a step (the save it causes pairs with it), then given to the host. */
  const emit = (nv: number, v0: number) => {
    if (inRow() && nv !== v0) recordChange({ label: rest["aria-label"], from: v0, to: nv, show: (v) => `${fmt(v)}${unit ? ` ${unit}` : ""}`, apply: (v) => setQuietRef.current(v), alive: () => mounted.current, mergeKey: stepKey, el: root.current });
    latest.current.onChange(nv);
  };
  /** Puts a value in as a typed one: shown, and sent when it changed. */
  const put = (v: number) => {
    const { value: v0, min: lo, max: hi, digits: d } = latest.current;
    const nv = clamp(v, lo, hi);
    setDraft(fmt(nv, d));
    if (nv !== v0) emit(nv, v0);
  };
  const menuItems = (): PopMenuItem[] => {
    const items: PopMenuItem[] = [
      { label: "Select the value", run: () => input.current?.focus() },
      { label: def !== undefined ? `Reset to ${fmt(def, latest.current.digits)}${unit ?? ""}` : "Reset", off: def === undefined || def === latest.current.value, title: def === undefined ? "This field has no default" : undefined, run: () => def !== undefined && put(def) },
      {
        label: "Undo change",
        off: !canUndoChangeOf(stepKey, root.current),
        title: !canUndoChangeOf(stepKey, root.current) ? "Nothing changed yet" : (undoChangeLabel(stepKey, root.current) ?? undefined),
        run: () => void undoChangeOf(stepKey, root.current),
      },
      "-",
      { label: "Copy value", run: () => void navigator.clipboard?.writeText(fmt(latest.current.value, latest.current.digits)).catch(() => undefined) },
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
    if (cid) {
      items.push("-", {
        label: `Set ${fmt(latest.current.value, latest.current.digits)} as my default`,
        off: userDef === latest.current.value,
        run: () => {
          setSavedDefault(cid!, latest.current.value);
          bump((n) => n + 1);
        },
      });
      if (userDef !== undefined)
        items.push({
          label: "Back to the original default",
          run: () => {
            setSavedDefault(cid!, undefined);
            bump((n) => n + 1);
          },
        });
    }
    return items;
  };

  // The outside value shows, except while the user is typing.
  useEffect(() => {
    if (!editing.current) setDraft(mixed ? "" : fmt(value, digits));
  }, [value, digits, mixed]);

  const commit = () => {
    const { value: v0, min: lo, max: hi, digits: d, emptyValue: empty } = latest.current;
    // Mixed and nothing typed: nothing changes, and the field stays "mixed".
    if (mixedRef.current && !draftRef.current.trim()) return setDraft("");
    const typedV = parseValue(draftRef.current, unit ?? "", loudness);
    // A typed dB is turned into the field's number: kept to the digits it shows (-6 dB is 50.1 %, not 50.11872336).
    const typedR = typedV !== null && loudness ? Math.round(typedV * 10 ** d) / 10 ** d : typedV;
    const own = latest.current.parseText ? latest.current.parseText(draftRef.current, v0) : undefined;
    const v = own !== undefined ? (own === null ? null : clamp(own, lo, hi)) : typedR !== null ? clamp(typedR, lo, hi) : parseNumOr(draftRef.current, lo, hi, empty);
    setDraft(fmt(v ?? v0, d));
    if (v !== null && (v !== v0 || mixedRef.current)) emit(v, v0);
  };
  /** One step: Shift fine, Ctrl or a Page key ten steps (the rule of every value control). */
  const detent = autoDetent(loudness, min, max);
  const armed = useRef({ armedUntil: 0 });
  const detentRef = useRef(detent);
  detentRef.current = detent;
  const nudge = (dir: 1 | -1, mods: { shift?: boolean; ctrl?: boolean; page?: boolean }, wheel = false) => {
    const { value: v0, min: lo, max: hi, step: st, fineStep: fs, digits: d } = latest.current;
    const base = parseNum(draftRef.current, lo, hi) ?? v0;
    // Off stays Off until a positive number is typed: no nudge turns a rule on.
    if (nudgeBlocked(latest.current.offAtMin, base, lo, dir)) return;
    let v = fieldNudge(base, dir, { min: lo, max: hi, step: st, fineStep: fs }, mods);
    // The stop at 100 %: a jump from below ends on it; a wheel notch at it needs a second one to go louder.
    if (detentRef.current !== undefined && !mods.shift) {
      if (wheel) v = wheelThroughDetent(base, v, detentRef.current, armed.current, performance.now()).value;
      else v = keyThroughDetent(base, v, detentRef.current, dir > 0 ? "ArrowUp" : "ArrowDown");
    }
    setDraft(fmt(v, d));
    if (v !== v0) emit(v, v0);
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
      if (!wheelMoves(wheelPolicy(), { focused: document.activeElement === el, alt: e.altKey }) || latest.current.disabled || !e.deltaY) return;
      e.preventDefault();
      nudgeRef.current(e.deltaY < 0 ? 1 : -1, { shift: e.shiftKey, ctrl: e.ctrlKey }, true);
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
      title={loudness ? `${title ? `${title}. ` : ""}${dbText(value, loudness)}. You can type dB too (-6 dB).` : (title ?? fieldHint(def !== undefined))}
      data-testid={testid}
      value={draft}
      placeholder={mixed ? "mixed" : placeholder}
      autoFocus={autoFocus}
      disabled={disabled}
      onContextMenu={(e) => {
        if (disabled) return;
        e.preventDefault();
        // Beside the field, never over it.
        const r = e.currentTarget.getBoundingClientRect();
        if (r.top > window.innerHeight / 2) setMenu({ x: r.left, y: 0, above: r.top - 6 });
        else setMenu({ x: r.left, y: r.bottom + 6, above: undefined });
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
        let cancelled = false;
        let anchor = { x: sx, y: sy, v: v0, shift: e.shiftKey };
        const move = (m: MouseEvent) => {
          if (cancelled || (!scrubbing && Math.hypot(m.clientX - sx, m.clientY - sy) < SCRUB_PX)) return;
          scrubbing = true;
          document.body.style.cursor = "ns-resize";
          if (anchor.shift !== m.shiftKey) anchor = { x: m.clientX, y: m.clientY, v: latest.current.value, shift: m.shiftKey };
          const { min: lo, max: hi, step: st, digits: d } = latest.current;
          // Off stays Off: only a typed number turns it on.
          if (latest.current.offAtMin && anchor.v <= lo) return;
          const v = scrubDetent(anchor.v, anchor.y - m.clientY + (m.clientX - anchor.x), { min: lo, max: hi, step: st, fineStep: latest.current.fineStep }, { shift: m.shiftKey, ctrl: m.ctrlKey }, detentRef.current);
          setDraft(fmt(v, d));
          if (v !== latest.current.value) emit(v, latest.current.value);
        };
        // Esc during the scrub puts the value back.
        const esc = (k: KeyboardEvent) => {
          if (k.key !== "Escape" || !scrubbing) return;
          k.stopPropagation();
          k.preventDefault();
          cancelled = true;
          setDraft(fmt(v0, latest.current.digits));
          if (latest.current.value !== v0) emit(v0, latest.current.value);
        };
        window.addEventListener("keydown", esc, true);
        const up = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
          window.removeEventListener("keydown", esc, true);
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
        onDone?.();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
          if (onDone) e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setDraft(fmt(latest.current.value, latest.current.digits));
          if (onDone) {
            editing.current = false;
            onDone();
          }
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          nudge(e.key === "ArrowUp" ? 1 : -1, { shift: e.shiftKey, ctrl: e.ctrlKey });
        } else if (e.key === "PageUp" || e.key === "PageDown") {
          e.preventDefault();
          nudge(e.key === "PageUp" ? 1 : -1, { page: true });
        } else if ((e.key === "Home" || e.key === "End") && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === e.currentTarget.value.length) {
          // Home / End jump to the ends only when the whole value is selected; otherwise they move the caret.
          e.preventDefault();
          const { min: lo, max: hi, value: v0, digits: d, offAtMin: off } = latest.current;
          if (off && e.key === "End" && v0 <= lo) return;
          const v = e.key === "Home" ? lo : keyThroughDetent(v0, hi, detentRef.current, "End");
          setDraft(fmt(v, d));
          if (v !== v0) emit(v, v0);
        }
      }}
      aria-invalid={outside || undefined}
      data-hot={heat(value, detent) || undefined}
      className={cn(className, outside && "!border-warn", heat(value, detent) === 1 && "!text-amber-400", heat(value, detent) === 2 && "!text-red-400")}
    />
  );
  return (
    <span ref={root} className="relative inline-block align-middle">
      {field}
      {menu && <PopMenu at={menu} above={menu.above} items={menuItems()} onClose={() => setMenu(null)} label={`${rest["aria-label"]} options`} />}
      {outside && (
        <span aria-live="polite" className="absolute left-0 top-full z-10 mt-0.5 whitespace-nowrap rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-warn shadow">
          {showNum(min, digits)} to {showNum(max, digits)}
          {unit ? ` ${unit}` : ""}
        </span>
      )}
    </span>
  );
}
