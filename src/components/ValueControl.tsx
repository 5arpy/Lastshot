/**
 * The app's value controls: `Knob` (small, for tight spaces) and `Slider`
 * (reads better in a row), one behaviour for both.
 *
 *  - Drag: a slider follows the pointer; a knob moves with a vertical (or
 *    horizontal) drag. Shift = fine (10x), Ctrl = coarse (ten steps). Esc during a
 *    drag puts the value back. The value shows while dragging.
 *  - Double-click: back to the default; at the default, to Off (when the control
 *    has an off value) and back.
 *  - Click the value to type it: units ("2 min"), maths ("60*2"), clamped.
 *  - Right-click: type, reset, copy, paste, set as (or clear) my default.
 *  - Keys: arrows (Shift fine, Ctrl coarse), Page Up/Down, Home/End, Enter or F2
 *    types, Delete resets.
 *  - The wheel follows the setting "Mouse wheel over a value" (lib/valueControl.ts
 *    wheelPolicy): by default only the volume (a control alone on its bar), the
 *    rest with focus or Alt held, so a page scroll never changes a value.
 *  - A control with no number of its own (a fader, a bare slider) types in a box
 *    that floats at the control: right-click, Enter or F2.
 *  - role="slider" with the value text for screen readers.
 *
 * Callbacks: `onChange` on every change (live, may be throttled by the caller);
 * `onCommit` when a gesture ended on a value other than where it began (the
 * place to save); `onEnd` at the end of every gesture (to settle a live preview).
 */
import { setGesture } from "../lib/keyFocus";
import { placeBeside, useCommitBox, type Parsed, type Side } from "../lib/commitBox";
import { bindValue, canUndoChangeOf, recordChange, undoChangeLabel, undoChangeOf } from "../lib/history/record";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { KeyboardEvent as RKeyboardEvent, MouseEvent as RMouseEvent, PointerEvent as RPointerEvent } from "react";
import { cn } from "../utils/cn";
import { Portal, Z } from "../lib/layers";
import { lastshot } from "../lib/bridge";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import { declareValueShortcuts } from "../lib/valueShortcuts";
import type { Loudness } from "../lib/valueControl";
import { arcPath, autoDetent, clamp, clickTarget, controlId, dbText, doubleClickValue, dragDetent, dragValue, formatValue, fromNorm, gestureHint, heat, keyThroughDetent, keyValue, knobAngle, KNOB_SWEEP, limitNote, needsFloatingType, parseTyped, polar, savedDefault, setSavedDefault, snap, toNorm, toShown, TYPE_HINT, wheelMoves, wheelPixels, wheelPolicy, wheelThroughDetent, WHEEL_PX } from "../lib/valueControl";

export interface ValueControlProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  /** The grid Shift (fine) works on. Default: a tenth of the step, whole numbers stay whole. */
  fineStep?: number;
  /** Live: every change while moving (and every discrete change). */
  onChange?: (v: number) => void;
  /** Save: a gesture ended on a new value. */
  onCommit?: (v: number) => void;
  /** A gesture ended (also when nothing changed or Esc put it back): settle a live preview. */
  onEnd?: (v: number) => void;
  /** Double-click and "Reset" go here. */
  defaultValue?: number;
  /** The value that means Off (e.g. 0): double-click at the default toggles to it and back. */
  offValue?: number;
  /** Shown after the value ("%", " s", " GB"). The leading space is yours. */
  unit?: string;
  /** Shown units per stored unit: a brightness stored as 1.2 shows 120 % (scale 100); a fade stored as 2000 ms shows 2 s (scale 0.001). Readout, type box, copy and typed text all use the shown unit. */
  scale?: number;
  /** The control's own typed forms, tried first ("L 30" on a balance). Return the STORED value, null for "not understood", undefined to go on with the normal parsing. */
  parse?: (text: string) => number | null | undefined;
  /** The text the type box starts with (and Copy gives). Default: the shown number. A control whose readout is a sentence ("12 s across") gives its own. */
  typeText?: (v: number) => string;
  /** Typing is not possible here (a frame that never takes the keyboard, so a game keeps it): says why and where to type instead. */
  typeBlocked?: string;
  /** The host (the editor, the markup) keeps its own undo history for this value: no "Undo change" of the control's own, Ctrl+Z is the host's. */
  hostUndo?: boolean;
  /** What an arrow key moves (a position bar: one second, while dragging is by the pixel). Default: the step. */
  arrowStep?: number;
  /** Decimals shown. Default: from the step. */
  digits?: number;
  /** Own text for a value ("Off", "-6 dB"). */
  format?: (v: number) => string;
  /** Exponent of the travel: above 1 gives the low end more room (volume, frequency). */
  curve?: number;
  /** The value the fill starts from (e.g. 0 on a -12..12 control). Default: min. */
  origin?: number;
  /** Where the readout goes: beside/below it, or not at all. */
  readout?: "side" | "below" | "none";
  /** A key to save "set as my default" under. Without it the menu has no such item. */
  id?: string;
  disabled?: boolean;
  /** A fader: drag up to raise (Slider only). */
  vertical?: boolean;
  className?: string;
  title?: string;
  testid?: string;
  /** A loudness control: "percent" (100 = unity) or "linear" (1 = unity). It shows the dB beside the value while dragging and for screen readers, and takes "-6 dB" typed. */
  loudness?: Loudness;
  /** Off: no value bubble while dragging (the caller shows the value somewhere else). */
  bubble?: boolean;
  /** From here up the fill is amber (a boost range: 100 on a 0..200 volume). */
  hotAbove?: number;
  /** The stop: drag, wheel and keys stop here and passing takes a deliberate push. A loudness control that can go above 100 % has one at 100 % by itself; `false` takes it away. */
  detent?: number | false;
  /** The wheel moves it while the pointer is over it, without focus (a control that is alone on its bar: the volume). Elsewhere it needs focus or Alt, so a scroll never changes a value. */
  wheelOver?: boolean;
  /** How far one wheel notch moves it (Shift: one step). Default: one step. */
  wheelStep?: number;
  /** On a surface that is dark in every theme (the viewer's panels, the hub): fixed light-on-dark colours instead of the theme's. */
  onDark?: boolean;
  /** Required: a bare control names nothing to a screen reader. */
  "aria-label": string;
}
export interface KnobProps extends ValueControlProps {
  /** Pixels; default 28. */
  size?: number;
}

declareValueShortcuts();

const defDigits = (step: number) => (step >= 1 ? 0 : Math.min(4, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9))));
const KNOB_TRAVEL = 160;
/** A knob that can go loud takes a longer pull for the same range: a short slip moves it less. */
const KNOB_TRAVEL_LOUD = 300;

/** The behaviour both controls share. */
let instances = 0;
function useValueCore(p: ValueControlProps, kind: "slider" | "knob") {
  const step = p.step ?? 1;
  const sc = p.scale ?? 1;
  const digits = p.digits ?? defDigits(step * sc);
  const [draft, setDraft] = useState(p.value);
  const draftRef = useRef(p.value);
  const dragging = useRef<{ start: number; anchorVal: number; anchorX: number; anchorY: number; shift: boolean; id: number } | null>(null);
  const [live, setLive] = useState(false);
  const [typing, setTyping] = useState<string | null>(null);
  /** Where a floating type box sits: above the control, or below when there is no room above. */
  const [typeSide, setTypeSide] = useState<"above" | "below">("above");
  const [note, setNote] = useState<string | null>(null);
  const noteTimer = useRef<number | undefined>(undefined);
  /** Says the text beside the control for 2.6 s; stay keeps it until the box ends or is typed in (an invalid Enter); null takes it away. */
  const flash = (t: string | null, stay = false) => {
    setNote(t);
    window.clearTimeout(noteTimer.current);
    if (t && !stay) noteTimer.current = window.setTimeout(() => setNote(null), 2600);
  };
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);
  /** The value before the first click of a double-click (a slider's first click already moved it). */
  const preClick = useRef<{ v: number; t: number } | null>(null);
  /** The value before the last change (Ctrl+Z on the focused control and "Undo change" in its menu, where the host has no undo of its own). */
  const prev = useRef<number | undefined>(undefined);
  const [menu, setMenu] = useState<{ x: number; y: number; above?: number } | null>(null);
  const [, bump] = useState(0);
  const [focused, setFocused] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const track = useRef<HTMLDivElement | null>(null);
  const latest = useRef(p);
  latest.current = p;

  // The outside value shows, except mid-gesture.
  useEffect(() => {
    if (!dragging.current) {
      draftRef.current = p.value;
      setDraft(p.value);
    }
  }, [p.value]);

  const min = p.min;
  const max = p.max;
  const lim = { min, max, step: p.arrowStep ?? step, fineStep: p.fineStep };
  const cid = controlId(p.id, p["aria-label"], p.min, p.max);
  const userDef = savedDefault(cid);
  const def = userDef ?? p.defaultValue;
  const detent = p.detent === false ? undefined : (p.detent ?? autoDetent(p.loudness, min, max));
  const armed = useRef({ armedUntil: 0 });
  const detentRef = useRef(detent);
  detentRef.current = detent;
  const showPlain = (v: number) => (p.format ? p.format(v) : formatValue(toShown(v, sc), digits, p.unit ?? ""));
  /** With the dB beside it on a loudness control: "75 % (-2.5 dB)". */
  const showFull = (v: number) => (p.loudness ? `${showPlain(v)} (${dbText(v, p.loudness)})` : showPlain(v));
  const show = showPlain;

  const set = (v: number) => {
    const nv = clamp(v, min, max);
    if (nv === draftRef.current) return;
    draftRef.current = nv;
    setDraft(nv);
    latest.current.onChange?.(nv);
  };
  /** A one-shot change (key, type, paste, reset, wheel): a gesture of its own. */
  const discrete = (v: number) => {
    const before = draftRef.current;
    set(v);
    const after = draftRef.current;
    if (after !== before) record(before, after);
    if (after !== before || after !== latest.current.value) latest.current.onCommit?.(after);
    latest.current.onEnd?.(after);
  };
  /** Writes a change into the window's one history (Ctrl+Z / Ctrl+Y anywhere); a host with its own history keeps it. */
  const record = (before: number, after: number) => {
    if (p.hostUndo) return;
    prev.current = before;
    recordChange({ label: p["aria-label"] || "Value", from: before, to: after, show: showPlain, apply: (v) => applyQuiet.current(v), alive: () => mounted.current, mergeKey: stepKey, el: root.current });
  };
  /** The key of this control's steps in its tab's history: its id (so a step finds it again after a remount), else this instance. */
  const ownKey = useRef("");
  if (!ownKey.current) ownKey.current = `value#${++instances}`;
  const stepKey = cid ?? ownKey.current;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const unbind = p.hostUndo ? undefined : bindValue<number>(stepKey, (v) => applyQuiet.current(v), () => mounted.current);
    return () => {
      mounted.current = false;
      unbind?.();
    };
  }, [stepKey, p.hostUndo]);
  /** A value put back by undo or redo: shown and reported, not recorded again. */
  const applyQuiet = useRef((v: number) => {
    void v;
  });
  applyQuiet.current = (v: number) => {
    set(v);
    latest.current.onCommit?.(draftRef.current);
    latest.current.onEnd?.(draftRef.current);
  };
  const discreteRef = useRef(discrete);
  discreteRef.current = discrete;

  // ---- drag
  const pointOf = (e: { clientX: number; clientY: number }) => {
    const d = dragging.current!;
    const mods = { shift: (e as PointerEvent).shiftKey, ctrl: (e as PointerEvent).ctrlKey };
    if ((mods.shift ?? false) !== d.shift) {
      // The mode changed mid-drag: continue from here, no jump.
      d.shift = !!mods.shift;
      d.anchorVal = draftRef.current;
      d.anchorX = e.clientX;
      d.anchorY = e.clientY;
    }
    const o = { ...lim, curve: p.curve };
    const dragTo = (start: number, px: number, travel: number) => (detent !== undefined ? dragDetent(start, px, travel, { ...o, detent }, mods) : dragValue(start, px, travel, o, mods));
    if (kind === "slider" && relativeSlider) {
      // A loudness slider is dragged from where it was grabbed: taking hold of the thumb moves nothing.
      const r = track.current!.getBoundingClientRect();
      return dragTo(d.anchorVal, e.clientX - d.anchorX, r.width);
    }
    if (kind === "slider") {
      const r = track.current!.getBoundingClientRect();
      if (p.vertical) {
        if (mods.shift) return dragValue(d.anchorVal, d.anchorY - e.clientY, r.height, o, mods);
        const n = 1 - (e.clientY - r.top) / Math.max(1, r.height);
        return snap(fromNorm(n, min, max, p.curve), min, max, mods.ctrl ? step * 10 : step);
      }
      if (mods.shift) return dragValue(d.anchorVal, e.clientX - d.anchorX, r.width, o, mods);
      const n = (e.clientX - r.left) / Math.max(1, r.width);
      return snap(fromNorm(n, min, max, p.curve), min, max, mods.ctrl ? step * 10 : step);
    }
    // A knob: up and right raise it.
    const px = d.anchorY - e.clientY + (e.clientX - d.anchorX);
    return dragTo(d.anchorVal, px, detent !== undefined ? KNOB_TRAVEL_LOUD : KNOB_TRAVEL);
  };
  /** A horizontal loudness slider: dragged from where it was grabbed, a click on its track never jumps louder than the stop. */
  const relativeSlider = kind === "slider" && !p.vertical && !!p.loudness;
  const onPointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (p.disabled || e.button !== 0 || typing !== null) return;
    // The pointer does not keep the keys (keyFocus): Space , . J K L still reach the surface.
    setGesture(true);
    const nowT = performance.now();
    if (!preClick.current || nowT - preClick.current.t > 450) preClick.current = { v: draftRef.current, t: nowT };
    else preClick.current.t = nowT;
    dragging.current = { start: draftRef.current, anchorVal: draftRef.current, anchorX: e.clientX, anchorY: e.clientY, shift: e.shiftKey, id: e.pointerId };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* a synthetic pointer: the drag still works while it stays over the control */
    }
    setLive(true);
    if (relativeSlider && track.current) {
      const r = track.current.getBoundingClientRect();
      const cur = draftRef.current;
      const thumbX = r.left + toNorm(cur, min, max, p.curve) * r.width;
      // On the thumb: nothing moves. On the track: the value at the pointer (never louder than the stop), and the drag goes on from there.
      if (Math.abs(e.clientX - thumbX) > 10) {
        const at = snap(fromNorm((e.clientX - r.left) / Math.max(1, r.width), min, max, p.curve), min, max, step);
        const to = clickTarget(cur, at, detent);
        dragging.current.anchorVal = to;
        set(to);
      }
    } else if (kind === "slider" && !e.shiftKey) set(pointOf(e.nativeEvent));
    // preventDefault keeps text from being selected by the drag, and it also stops the browser from
    // focusing the control. Focus it here, so keyFocus decides each key the same way on every press
    // (card T4): a key the surface declares goes to the surface, any other one stays on this control.
    e.preventDefault();
    if (document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true });
  };
  const onPointerMove = (e: RPointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    set(pointOf(e.nativeEvent));
  };
  const endDrag = (cancel: boolean) => {
    const d = dragging.current;
    if (!d) return;
    dragging.current = null;
    setLive(false);
    setGesture(false);
    if (cancel) set(d.start);
    const v = draftRef.current;
    if (!cancel && v !== d.start) {
      record(d.start, v);
      latest.current.onCommit?.(v);
    }
    latest.current.onEnd?.(v);
  };
  const onPointerUp = () => endDrag(false);

  // ---- keys
  /** The hub over a full-screen game has no keyboard (the game keeps it): a stepper instead of a type box. */
  const noKeys = () => !!root.current?.closest("[data-no-keys]");
  const [stepper, setStepper] = useState(false);
  const startTyping = () => {
    if (p.disabled) return;
    if (p.typeBlocked) return flash(p.typeBlocked);
    if (noKeys()) {
      const r = root.current?.getBoundingClientRect();
      setTypeSide(r && r.top < 90 ? "below" : "above");
      setStepper(true);
      return;
    }
    const r = root.current?.getBoundingClientRect();
    setTypeSide(r && r.top < 40 ? "below" : "above");
    setTyping(p.typeText ? p.typeText(draftRef.current) : formatValue(toShown(draftRef.current, sc), Math.max(digits, 2), ""));
  };
  const onKeyDown = (e: RKeyboardEvent<HTMLDivElement>) => {
    if (p.disabled || typing !== null) return;
    if (e.key === "Escape" && dragging.current) {
      e.stopPropagation();
      endDrag(true);
      return;
    }
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startTyping();
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace" || (e.key === "0" && e.ctrlKey)) {
      if (def !== undefined) {
        e.preventDefault();
        discrete(def);
      }
      return;
    }
    const v0 = keyValue(e.key, draftRef.current, lim, { shift: e.shiftKey, ctrl: e.ctrlKey });
    if (v0 === null) return;
    e.preventDefault();
    discrete(keyThroughDetent(draftRef.current, v0, detent, e.key));
  };

  // ---- double-click
  const onDoubleClick = () => {
    if (p.disabled) return;
    // The first click of the double already moved a slider: act on where it began.
    const pc = preClick.current && performance.now() - preClick.current.t < 700 ? preClick.current.v : draftRef.current;
    preClick.current = null;
    const v = doubleClickValue(pc, def, p.offValue);
    if (v !== null) discrete(v);
  };

  // ---- wheel: only with focus (or Alt); a non-passive listener so the page does not scroll
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let lastWheel = 0;
    let acc = 0;
    let accAt = 0;
    const wheel = (e: WheelEvent) => {
      if (latest.current.disabled || !e.deltaY) return;
      if (!wheelMoves(wheelPolicy(), { focused: document.activeElement === el, alt: e.altKey, alone: latest.current.wheelOver })) return;
      e.preventDefault();
      // A mouse notch is one step; a touchpad sends a burst of tiny deltas that add up to one step per WHEEL_PX, and never more than one step per 40 ms.
      const now = performance.now();
      if (now - accAt > 300 || Math.sign(acc) !== Math.sign(e.deltaY)) acc = 0;
      accAt = now;
      acc += wheelPixels(e.deltaY, e.deltaMode);
      if (Math.abs(acc) < WHEEL_PX || now - lastWheel < 40) return;
      acc = 0;
      lastWheel = now;
      const dir = e.deltaY < 0 ? "ArrowUp" : "ArrowDown";
      const ws = latest.current.wheelStep;
      const from = draftRef.current;
      let to: number | null;
      if (ws) {
        const sgn = e.deltaY < 0 ? 1 : -1;
        const unit = latest.current.step ?? 1;
        to = snap(from + sgn * (e.shiftKey ? unit : e.ctrlKey ? ws * 5 : ws), latest.current.min, latest.current.max, unit);
      } else to = keyValue(dir, from, { min: latest.current.min, max: latest.current.max, step: latest.current.step ?? 1, fineStep: latest.current.fineStep }, { shift: e.shiftKey, ctrl: e.ctrlKey });
      if (to === null) return;
      const th = wheelThroughDetent(from, to, detentRef.current, armed.current, now);
      if (th.blocked) flash(`${detentRef.current}%: scroll again to go louder`);
      else {
        if (detentRef.current !== undefined) flash(null);
        discreteRef.current(th.value);
      }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  // ---- typed text (the box itself is lib/commitBox.ts: Enter, Esc, Tab, click and Alt+Tab end it the same everywhere)
  const parseText = (text: string): Parsed<number> => {
    const v = parseTyped(text, { unit: p.unit, scale: sc, loud: p.loudness, parse: p.parse });
    // The reason names this control's own range ("-6 dB" only means something on a loudness control).
    const hint = p.loudness ? TYPE_HINT : `Type a number from ${toShown(min, sc)} to ${toShown(max, sc)}${p.unit ? " " + p.unit.trim() : ""}`;
    return v === null ? { ok: false, why: hint } : { ok: true, value: v };
  };
  const commitValue = (v: number) => {
    // A typed dB becomes the control's number, kept to the digits it shows.
    const c = clamp(p.loudness ? +v.toFixed(digits) : v, min, max);
    if (c !== v) flash(limitNote(toShown(v, sc), toShown(min, sc), toShown(max, sc), p.unit ?? "", digits) ?? TYPE_HINT);
    discrete(snap(c, min, max, 0));
  };
  const endTyping = () => setTyping(null);

  // ---- menu
  const copy = () => void navigator.clipboard?.writeText(p.typeText ? p.typeText(draftRef.current) : formatValue(toShown(draftRef.current, sc), Math.max(digits, 2), (p.unit ?? "").trim())).catch(() => undefined);
  const paste = () =>
    void navigator.clipboard
      ?.readText()
      .then((t) => {
        const v = parseTyped(t, { unit: p.unit, scale: sc, loud: p.loudness, parse: p.parse });
        if (v !== null) discrete(clamp(v, min, max));
        else flash(TYPE_HINT);
      })
      .catch(() => undefined);
  const menuItems = (): PopMenuItem[] => {
    const items: PopMenuItem[] = [
      { label: "Type a value…", off: !!p.typeBlocked, title: p.typeBlocked, run: () => startTyping() },
      {
        label: def !== undefined ? `Reset to ${show(def)}` : "Reset",
        off: def === undefined || def === draftRef.current,
        title: def === undefined ? "This control has no default" : undefined,
        run: () => def !== undefined && discrete(def),
      },
      "-",
      { label: "Copy value", run: copy },
      { label: "Paste value", run: paste },
    ];
    if (!p.hostUndo)
      items.push("-", {
        label: "Undo change",
        off: !canUndoChangeOf(stepKey, root.current),
        title: !canUndoChangeOf(stepKey, root.current) ? "Nothing changed yet" : (undoChangeLabel(stepKey, root.current) ?? undefined),
        run: () => void undoChangeOf(stepKey, root.current),
      });
    if (cid) {
      items.push("-");
      items.push({
        label: `Set ${show(draftRef.current)} as my default`,
        off: userDef === draftRef.current,
        run: () => {
          setSavedDefault(cid!, draftRef.current);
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
  const onContextMenu = (e: RMouseEvent) => {
    if (p.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    // Beside the control, never over it: above a control in the lower half of the window, below one in the upper half, at the side of a fader.
    const r = root.current?.getBoundingClientRect();
    if (!r) return setMenu({ x: e.clientX, y: e.clientY });
    if (kind === "slider" && p.vertical) setMenu({ x: r.right + 6, y: r.top });
    else if (r.top > window.innerHeight / 2) setMenu({ x: r.left, y: 0, above: r.top - 6 });
    else setMenu({ x: r.left, y: r.bottom + 6 });
  };

  const norm = toNorm(draft, min, max, p.curve);
  const originNorm = toNorm(p.origin ?? min, min, max, p.curve);
  const aria = {
    role: "slider" as const,
    tabIndex: p.disabled ? -1 : 0,
    "aria-label": p["aria-label"],
    "aria-valuemin": min,
    "aria-valuemax": max,
    "aria-valuenow": draft,
    "aria-valuetext": showFull(draft),
    "aria-disabled": p.disabled || undefined,
    title: p.title ?? gestureHint({ hasDefault: def !== undefined || p.offValue !== undefined, hasOff: p.offValue !== undefined && def !== undefined, wheel: wheelPolicy() === "all" || !!p.wheelOver, detent: detent !== undefined && detent === 100 }),
    "data-testid": p.testid,
    "data-wheel-alone": p.wheelOver ? "" : undefined,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: () => endDrag(true),
    onLostPointerCapture: onPointerUp,
    onKeyDown,
    onDoubleClick,
    onContextMenu,
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
  };
  const defNorm = def === undefined || def <= min || def >= max ? null : toNorm(def, min, max, p.curve);
  const floating = needsFloatingType(kind, p.vertical, p.readout);
  const hotAt = detent ?? p.hotAbove;
  const hot = heat(draft, hotAt);
  return { hot, hotAt, stepper, setStepper, bumpBy: (dir: 1 | -1, mods: { shift?: boolean; ctrl?: boolean }) => { const v = keyValue(dir > 0 ? "ArrowUp" : "ArrowDown", draftRef.current, lim, mods); if (v !== null) discrete(v); }, defNorm, floating, typeSide, note, draft, live, typing, setTyping, parseText, commitValue, endTyping, flash, startTyping, menu, setMenu, menuItems, norm, originNorm, show, showFull, aria, root, track, focused, digits };
}

/** The type box: one `useCommitBox` (lib/commitBox.ts), so it ends like every box in the app (card T7). */
function TypeInput({ core, onDark, className }: { core: ReturnType<typeof useValueCore>; onDark?: boolean; className?: string }) {
  const box = useCommitBox<number>({
    value: core.typing ?? "",
    parse: core.parseText,
    commit: (v) => core.commitValue(v),
    note: (why, stay) => core.flash(why, stay),
    onEnd: core.endTyping,
    returnTo: () => core.root.current,
  });
  return (
    <input
      autoFocus
      spellCheck={false}
      autoComplete="off"
      aria-label="Type a value"
      data-value-type
      {...box.props}
      onFocus={(e) => {
        box.props.onFocus();
        e.currentTarget.select();
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className={cn("rounded border px-1 text-right text-[12px] tabular-nums outline-none", onDark ? "border-[#7d8ff0] bg-black/60 text-white" : "border-accent/60 bg-surface-2 text-ink", className)}
    />
  );
}

/** The value as text; a click types it. */
function Readout({ core, className, width, onDark }: { core: ReturnType<typeof useValueCore>; className?: string; width?: string; onDark?: boolean }) {
  const { typing, show, draft, startTyping } = core;
  // The box takes the readout's own slot (card T21): the bar never shifts while typing.
  return (
    <span className="relative inline-flex shrink-0" data-value-slot>
      <button type="button" tabIndex={-1} onClick={startTyping} title="Click to type a value" aria-hidden={typing !== null || undefined} className={cn("rounded px-1 text-right text-[12px] tabular-nums", onDark ? "text-white/70 hover:bg-white/10 hover:text-white" : "text-ink-3 hover:bg-surface-3 hover:text-ink", width ?? "min-w-[3rem]", className, core.hot > 0 && cn(HOT_TEXT[core.hot], "font-semibold hover:text-current"), typing !== null && "invisible")} data-hot={core.hot || undefined}>
        {show(draft)}
      </button>
      {typing !== null && <TypeInput core={core} onDark={onDark} className={cn("absolute inset-0 h-full w-full min-w-0", className)} />}
    </span>
  );
}

/** The hub over a game: no keyboard, so a small - / + stepper and where to type instead. Never a box that does nothing. */
function Stepper({ core, onDark }: { core: ReturnType<typeof useValueCore>; onDark?: boolean }) {
  const below = core.typeSide === "below";
  const me = useRef<HTMLSpanElement | null>(null);
  usePlaced(me, () => core.root.current, ["above", "below", "right", "left"], [core.draft]);
  const b = cn("h-6 w-6 rounded text-[14px] leading-none", onDark ? "bg-white/10 text-white hover:bg-white/20" : "bg-surface-3 text-ink hover:bg-surface-4");
  return (
    <span
      ref={me}
      role="group"
      aria-label="Change the value"
      onPointerDown={(e) => e.stopPropagation()}
      className={cn("absolute left-1/2 z-30 w-[176px] -translate-x-1/2 rounded-lg border p-1.5 text-[11px] shadow-2xl", below ? "top-full mt-1" : "bottom-full mb-1", onDark ? "border-white/10 bg-[#1c1e25] text-white" : "border-line-3 bg-surface-2 text-ink")}
    >
      <span className="flex items-center justify-between gap-1">
        <button type="button" className={b} aria-label="Less" title="Less (Shift: fine, Ctrl: coarse)" onClick={(e) => core.bumpBy(-1, { shift: e.shiftKey, ctrl: e.ctrlKey })}>
          −
        </button>
        <span className="min-w-0 flex-1 truncate text-center font-mono tabular-nums">{core.show(core.draft)}</span>
        <button type="button" className={b} aria-label="More" title="More (Shift: fine, Ctrl: coarse)" onClick={(e) => core.bumpBy(1, { shift: e.shiftKey, ctrl: e.ctrlKey })}>
          +
        </button>
        <button type="button" className={cn(b, "w-5 text-[12px]")} aria-label="Close" title="Close" onClick={() => core.setStepper(false)}>
          ×
        </button>
      </span>
      <span className={cn("mt-1 block", onDark ? "text-white/60" : "text-ink-3")}>Type it in the main window.</span>
      <button
        type="button"
        className={cn("mt-1 w-full rounded px-1.5 py-0.5", onDark ? "bg-white/10 hover:bg-white/20" : "bg-surface-3 hover:bg-surface-4")}
        onClick={() => void lastshot.gotoMain("lastshot://settings").catch(() => undefined)}
      >
        Open Lastshot
      </button>
    </span>
  );
}

/** Where a note goes: beside the open box, else beside the readout, else beside the control (card T21). */
function noteAnchor(root: HTMLElement | null): Element | null {
  const vc = root?.closest("[data-value-control]");
  return vc?.querySelector("[data-value-type]") ?? vc?.querySelector("[data-value-slot]") ?? root;
}

/** Keeps `el` beside its anchor (placeBeside) after each render that shows it and when the window changes size. */
function usePlaced(el: RefObject<HTMLElement | null>, anchor: () => Element | null, sides: Side[], deps: unknown[], hosted = false): void {
  useLayoutEffect(() => {
    const place = () => {
      const e = el.current;
      const a = anchor();
      // A popup that keeps a line free for the reason says where it goes (data-note-side="below"): the reason never covers the panel under it.
      const own = hosted ? a?.closest("[data-note-side]")?.getAttribute("data-note-side") : null;
      if (e && a) placeBeside(e, a, own ? (own.split(" ") as Side[]) : sides);
    };
    place();
    if (!el.current) return;
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** A control with no number of its own types in a box at the control (A3). Also says what was not understood or cut to the range. */
function Floating({ core, onDark, vertical }: { core: ReturnType<typeof useValueCore>; onDark?: boolean; vertical?: boolean }) {
  const below = core.typeSide === "below";
  const place = cn("absolute left-1/2 z-30 -translate-x-1/2", below ? "top-full mt-1" : vertical ? "bottom-full mb-1" : "-top-8");
  const noteEl = useRef<HTMLSpanElement | null>(null);
  const boxEl = useRef<HTMLSpanElement | null>(null);
  const boxOpen = core.typing !== null && core.floating && !core.stepper;
  usePlaced(boxEl, () => core.root.current, ["above", "below", "right", "left"], [boxOpen]);
  usePlaced(noteEl, () => noteAnchor(core.root.current), ["right", "left", "below", "above"], [core.note, core.typing !== null], true);
  if (core.stepper) return <Stepper core={core} onDark={onDark} />;
  const why = core.note ? <Portal><span ref={noteEl} role="status" data-commit-note className={cn("fixed left-0 top-0 ", Z.tip, " ", "pointer-events-none whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] shadow", onDark ? "bg-[#1c1e25] text-amber-300" : "bg-surface-3 text-warn")}>{core.note}</span></Portal> : null;
  if (boxOpen) return <span ref={boxEl} className={place}><TypeInput core={core} onDark={onDark} className="w-16" />{why}</span>;
  return why;
}

/** The warm colours above the stop: amber while louder than 100 %, red from three times that. */
const HOT_TEXT = ["", "text-amber-400", "text-red-400"] as const;
const HOT_STROKE = ["", "stroke-amber-400", "stroke-red-400"] as const;
const HOT_FILL = ["", "bg-amber-400", "bg-red-400"] as const;
const HOT_BORDER = ["", "border-amber-400", "border-red-400"] as const;

export function Slider(props: ValueControlProps) {
  const onDark = props.onDark;
  const core = useValueCore(props, "slider");
  const { aria, root, track, norm, originNorm, live, menu, setMenu, menuItems, focused } = core;
  const a = Math.min(norm, originNorm);
  const b = Math.max(norm, originNorm);
  if (props.vertical)
    return (
      <span className={cn("inline-flex h-full", props.disabled && "opacity-50", props.className)} data-value-control="fader">
        <div ref={root} {...aria} aria-orientation="vertical" className={cn("relative h-full w-7 touch-none select-none rounded-md outline-none focus-visible:ring-2 focus-visible:ring-accent", props.disabled ? "cursor-default" : "cursor-ns-resize")}>
          <div ref={track} className={cn("absolute inset-y-[7px] left-1/2 w-1.5 -translate-x-1/2 rounded-full", onDark ? "bg-white/20" : "bg-surface-4")}>
            <div className={cn("absolute inset-x-0 rounded-full", onDark ? "bg-[#7d8ff0]" : "bg-accent/70")} style={{ bottom: `${a * 100}%`, height: `${(b - a) * 100}%` }} />
            {core.defNorm !== null && <div className={cn("absolute left-1/2 h-px w-4 -translate-x-1/2", onDark ? "bg-white/50" : "bg-ink-5/70")} style={{ bottom: `${core.defNorm * 100}%` }} aria-hidden />}
            <div className={cn("absolute left-1/2 h-3.5 w-6 -translate-x-1/2 translate-y-1/2 rounded-md border shadow", onDark ? "border-white/40 bg-[#2a2e3b]" : "border-line-3 bg-surface", live && (onDark ? "border-[#7d8ff0]" : "border-accent"))} style={{ bottom: `${norm * 100}%` }} />
          </div>
          {live && props.bubble !== false && <Bubble core={core} onDark={onDark} />}
          <Floating core={core} onDark={onDark} vertical />
        </div>
        {menu && <PopMenu at={menu} above={menu.above} items={menuItems()} onClose={() => setMenu(null)} label={`${props["aria-label"]} options`} />}
      </span>
    );
  return (
    <span className={cn("inline-flex items-center gap-2", props.disabled && "opacity-50", props.className ?? "w-44")} data-value-control="slider">
      <div
        ref={root}
        {...aria}
        aria-orientation="horizontal"
        className={cn("group relative h-5 min-w-[48px] flex-1 touch-none select-none outline-none", props.disabled ? "cursor-default" : "cursor-pointer")}
      >
        <div ref={track} className={cn("absolute inset-x-[7px] top-1/2 h-[5px] -translate-y-1/2 rounded-full", onDark ? "bg-white/20 group-hover:bg-white/30" : "bg-line-2 group-hover:bg-line-3")}>
          {core.defNorm !== null && <div className={cn("absolute top-1/2 h-[11px] w-[2px] -translate-y-1/2", onDark ? "bg-white/70" : "bg-ink-4/70")} style={{ left: `${core.defNorm * 100}%` }} aria-hidden />}
          <div className={cn("absolute inset-y-0 rounded-full", onDark ? "bg-[#7d8ff0]" : "bg-accent/70")} style={{ left: `${a * 100}%`, width: `${(Math.min(b, core.hotAt !== undefined ? toNorm(core.hotAt, props.min, props.max, props.curve) : b) - a) * 100}%` }} />
          {core.hotAt !== undefined && norm > toNorm(core.hotAt, props.min, props.max, props.curve) && <div data-hot={core.hot} className={cn("absolute inset-y-0 rounded-full", HOT_FILL[core.hot] || "bg-amber-400")} style={{ left: `${toNorm(core.hotAt, props.min, props.max, props.curve) * 100}%`, width: `${(norm - toNorm(core.hotAt, props.min, props.max, props.curve)) * 100}%` }} />}
          <div
            className={cn(
              "absolute top-1/2 h-[14px] w-[14px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-[var(--shadow-thumb)] transition-transform group-hover:scale-110",
              core.hot ? cn(HOT_BORDER[core.hot], "bg-[#1c1e25]") : onDark ? "border-[#7d8ff0] bg-[#1c1e25]" : "border-accent bg-surface",
              live && (onDark ? "scale-110 bg-[#2a2e3b]" : "scale-110 bg-[var(--range-thumb-hover)]"),
              focused && "ring-2 ring-accent/50",
            )}
            style={{ left: `${norm * 100}%` }}
          />
        </div>
        {live && props.readout === "none" && props.bubble !== false && <Bubble core={core} onDark={onDark} />}
        <Floating core={core} onDark={onDark} />
      </div>
      {props.readout !== "none" && <Readout core={core} onDark={props.onDark} className={props.onDark ? "font-mono text-[10px]" : undefined} />}
      {menu && <PopMenu at={menu} above={menu.above} items={menuItems()} onClose={() => setMenu(null)} label={`${props["aria-label"]} options`} />}
    </span>
  );
}

function Bubble({ core, onDark }: { core: ReturnType<typeof useValueCore>; onDark?: boolean }) {
  return (
    <span className={cn("pointer-events-none absolute -top-6 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] tabular-nums shadow", core.hot ? cn("bg-[#1c1e25]", HOT_TEXT[core.hot]) : onDark ? "bg-[#1c1e25] text-white" : "bg-surface-3 text-ink")} aria-hidden>
      {core.showFull(core.draft)}
    </span>
  );
}

export function Knob(props: KnobProps) {
  const size = props.size ?? 28;
  const core = useValueCore(props, "knob");
  const { aria, root, norm, originNorm, live, menu, setMenu, menuItems, focused } = core;
  const c = size / 2;
  const r = c - 3;
  const a0 = knobAngle(originNorm);
  const a1 = knobAngle(norm);
  const [tx, ty] = polar(c, c, r - 3, a1);
  const [ix, iy] = polar(c, c, r * 0.35, a1);
  const readout = props.readout ?? "below";
  return (
    <span className={cn("inline-flex items-center gap-1", readout === "below" ? "flex-col" : "flex-row", props.disabled && "opacity-50", props.className)} data-value-control="knob">
      <div ref={root} {...aria} aria-orientation="vertical" className={cn("relative touch-none select-none rounded-full outline-none", props.disabled ? "cursor-default" : "cursor-ns-resize", focused && "ring-2 ring-accent/50")} style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
          <circle cx={c} cy={c} r={r - 4} className={cn(props.onDark ? "fill-[#1c1e25] stroke-white/25" : "fill-surface-2 stroke-line-2", live ? "stroke-[1.5]" : "")} />
          <path d={arcPath(c, c, r, -KNOB_SWEEP, KNOB_SWEEP)} fill="none" strokeWidth={2.5} strokeLinecap="round" className={props.onDark ? "stroke-white/20" : "stroke-line-2"} />
          <path d={arcPath(c, c, r, Math.min(a0, a1), Math.max(a0, a1))} fill="none" strokeWidth={2.5} strokeLinecap="round" data-hot={core.hot} className={core.hot ? HOT_STROKE[core.hot] : props.onDark ? "stroke-[#7d8ff0]" : "stroke-accent"} />
          {core.defNorm !== null && (() => {
            const [x1, y1] = polar(c, c, r + 1.5, knobAngle(core.defNorm));
            const [x2, y2] = polar(c, c, r - 5, knobAngle(core.defNorm));
            return <line x1={x1} y1={y1} x2={x2} y2={y2} strokeWidth={1.5} className={props.onDark ? "stroke-white/60" : "stroke-ink-3"} aria-hidden />;
          })()}
          <line x1={ix} y1={iy} x2={tx} y2={ty} strokeWidth={2} strokeLinecap="round" className={props.onDark ? "stroke-white" : "stroke-ink"} />
        </svg>
        {live && <Bubble core={core} onDark={props.onDark} />}
        <Floating core={core} onDark={props.onDark} />
      </div>
      {readout !== "none" && <Readout core={core} onDark={props.onDark} width={readout === "below" ? "min-w-[2.5rem] text-center" : undefined} className={readout === "below" ? "text-center text-[11px]" : undefined} />}
      {menu && <PopMenu at={menu} above={menu.above} items={menuItems()} onClose={() => setMenu(null)} label={`${props["aria-label"]} options`} />}
    </span>
  );
}
