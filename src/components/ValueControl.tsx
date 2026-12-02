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
 *  - The wheel moves it only while it has focus (or with Alt held), so a page
 *    scroll never changes a value.
 *  - role="slider" with the value text for screen readers.
 *
 * Callbacks: `onChange` on every change (live, may be throttled by the caller);
 * `onCommit` when a gesture ended on a value other than where it began (the
 * place to save); `onEnd` at the end of every gesture (to settle a live preview).
 */
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as RKeyboardEvent, MouseEvent as RMouseEvent, PointerEvent as RPointerEvent } from "react";
import { cn } from "../utils/cn";
import PopMenu, { type PopMenuItem } from "./PopMenu";
import type { Loudness } from "../lib/valueControl";
import { arcPath, clamp, dbText, doubleClickValue, dragValue, formatValue, fromNorm, keyValue, knobAngle, KNOB_SWEEP, parseValue, polar, savedDefault, setSavedDefault, snap, toNorm, wheelAllowed } from "../lib/valueControl";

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
  /** Hand the keyboard back to the page when a drag ends (the editor's zoom slider: arrows belong to the timeline). */
  blurOnRelease?: boolean;
  className?: string;
  title?: string;
  testid?: string;
  /** A loudness control: "percent" (100 = unity) or "linear" (1 = unity). It shows the dB beside the value while dragging and for screen readers, and takes "-6 dB" typed. */
  loudness?: Loudness;
  /** Off: no value bubble while dragging (the caller shows the value somewhere else). */
  bubble?: boolean;
  /** From here up the fill is amber (a boost range: 100 on a 0..200 volume). */
  hotAbove?: number;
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

const defDigits = (step: number) => (step >= 1 ? 0 : Math.min(4, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9))));
const KNOB_TRAVEL = 160;

/** The behaviour both controls share. */
function useValueCore(p: ValueControlProps, kind: "slider" | "knob") {
  const step = p.step ?? 1;
  const digits = p.digits ?? defDigits(step);
  const [draft, setDraft] = useState(p.value);
  const draftRef = useRef(p.value);
  const dragging = useRef<{ start: number; anchorVal: number; anchorX: number; anchorY: number; shift: boolean; id: number } | null>(null);
  const [live, setLive] = useState(false);
  const [typing, setTyping] = useState<string | null>(null);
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
  const lim = { min, max, step, fineStep: p.fineStep };
  const userDef = savedDefault(p.id);
  const def = userDef ?? p.defaultValue;
  const showPlain = (v: number) => (p.format ? p.format(v) : formatValue(v, digits, p.unit ?? ""));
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
    if (after !== before || after !== latest.current.value) latest.current.onCommit?.(after);
    latest.current.onEnd?.(after);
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
    return dragValue(d.anchorVal, px, KNOB_TRAVEL, o, mods);
  };
  const onPointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (p.disabled || e.button !== 0 || typing !== null) return;
    root.current?.focus({ preventScroll: true });
    dragging.current = { start: draftRef.current, anchorVal: draftRef.current, anchorX: e.clientX, anchorY: e.clientY, shift: e.shiftKey, id: e.pointerId };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* a synthetic pointer: the drag still works while it stays over the control */
    }
    setLive(true);
    if (kind === "slider" && !e.shiftKey) set(pointOf(e.nativeEvent));
    e.preventDefault();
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
    if (cancel) set(d.start);
    const v = draftRef.current;
    if (!cancel && v !== d.start) latest.current.onCommit?.(v);
    latest.current.onEnd?.(v);
    if (latest.current.blurOnRelease) root.current?.blur();
  };
  const onPointerUp = () => endDrag(false);

  // ---- keys
  const startTyping = () => {
    if (p.disabled) return;
    setTyping(formatValue(draftRef.current, Math.max(digits, 2), ""));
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
    const v = keyValue(e.key, draftRef.current, lim, { shift: e.shiftKey, ctrl: e.ctrlKey });
    if (v === null) return;
    e.preventDefault();
    discrete(v);
  };

  // ---- double-click
  const onDoubleClick = () => {
    if (p.disabled) return;
    // The first click of the double already moved a slider: act on where it began.
    const v = doubleClickValue(draftRef.current, def, p.offValue);
    if (v !== null) discrete(v);
  };

  // ---- wheel: only with focus (or Alt); a non-passive listener so the page does not scroll
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let lastWheel = 0;
    const wheel = (e: WheelEvent) => {
      if (latest.current.disabled || !e.deltaY) return;
      if (!latest.current.wheelOver && !wheelAllowed(document.activeElement === el, e.altKey)) return;
      e.preventDefault();
      // A touchpad sends a burst of tiny deltas: one step per 40 ms at most.
      const now = performance.now();
      if (now - lastWheel < 40) return;
      lastWheel = now;
      const dir = e.deltaY < 0 ? "ArrowUp" : "ArrowDown";
      const ws = latest.current.wheelStep;
      if (ws) {
        const sgn = e.deltaY < 0 ? 1 : -1;
        discreteRef.current(snap(draftRef.current + sgn * (e.shiftKey ? latest.current.step ?? 1 : ws), latest.current.min, latest.current.max, latest.current.step ?? 1));
        return;
      }
      const v = keyValue(dir, draftRef.current, { min: latest.current.min, max: latest.current.max, step: latest.current.step ?? 1, fineStep: latest.current.fineStep }, { shift: e.shiftKey, ctrl: e.ctrlKey });
      if (v !== null) discreteRef.current(v);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  // ---- typed text
  const commitText = (text: string, apply = true) => {
    setTyping(null);
    if (!apply) return;
    const v = parseValue(text, p.unit ?? "", p.loudness);
    // A typed dB becomes the control's number, kept to the digits it shows.
    if (v !== null) discrete(snap(clamp(p.loudness ? +v.toFixed(digits) : v, min, max), min, max, 0));
    root.current?.focus({ preventScroll: true });
  };

  // ---- menu
  const copy = () => void navigator.clipboard?.writeText(formatValue(draftRef.current, Math.max(digits, 2), "")).catch(() => undefined);
  const paste = () =>
    void navigator.clipboard
      ?.readText()
      .then((t) => {
        const v = parseValue(t, p.unit ?? "", p.loudness);
        if (v !== null) discrete(clamp(v, min, max));
      })
      .catch(() => undefined);
  const menuItems = (): PopMenuItem[] => {
    const items: PopMenuItem[] = [
      { label: "Type a value…", run: () => startTyping() },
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
    if (p.id) {
      items.push("-");
      items.push({
        label: `Set ${show(draftRef.current)} as my default`,
        off: userDef === draftRef.current,
        run: () => {
          setSavedDefault(p.id!, draftRef.current);
          bump((n) => n + 1);
        },
      });
      if (userDef !== undefined)
        items.push({
          label: "Back to the original default",
          run: () => {
            setSavedDefault(p.id!, undefined);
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
    title: p.title ?? (def !== undefined ? "Drag. Shift: fine. Double-click: reset. Right-click: more." : "Drag. Shift: fine. Right-click: more."),
    "data-testid": p.testid,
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
  return { defNorm, draft, live, typing, setTyping, commitText, startTyping, menu, setMenu, menuItems, norm, originNorm, show, showFull, aria, root, track, focused, digits };
}

/** The value as text; a click types it. */
function Readout({ core, className, width, onDark }: { core: ReturnType<typeof useValueCore>; className?: string; width?: string; onDark?: boolean }) {
  const { typing, setTyping, commitText, show, draft, startTyping } = core;
  const skip = useRef(false);
  if (typing !== null)
    return (
      <input
        autoFocus
        value={typing}
        spellCheck={false}
        autoComplete="off"
        aria-label="Type a value"
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setTyping(e.target.value)}
        onBlur={(e) => (skip.current ? (skip.current = false) : commitText(e.currentTarget.value))}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") commitText(e.currentTarget.value);
          else if (e.key === "Escape") {
            skip.current = true;
            commitText("", false);
          }
        }}
        className={cn("rounded border px-1 text-right text-[12px] tabular-nums outline-none", onDark ? "border-[#7d8ff0] bg-black/40 text-white" : "border-accent/60 bg-surface-2 text-ink", width ?? "w-16", className)}
      />
    );
  return (
    <button type="button" tabIndex={-1} onClick={startTyping} title="Click to type a value" className={cn("rounded px-1 text-right text-[12px] tabular-nums", onDark ? "text-white/70 hover:bg-white/10 hover:text-white" : "text-ink-3 hover:bg-surface-3 hover:text-ink", width ?? "min-w-[3rem]", className)}>
      {show(draft)}
    </button>
  );
}

const draft_over = (p: ValueControlProps, v: number) => p.hotAbove !== undefined && v > p.hotAbove;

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
          {live && props.bubble !== false && <Bubble core={core} />}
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
          <div className={cn("absolute inset-y-0 rounded-full", onDark ? "bg-[#7d8ff0]" : "bg-accent/70")} style={{ left: `${a * 100}%`, width: `${(Math.min(b, props.hotAbove !== undefined ? toNorm(props.hotAbove, props.min, props.max, props.curve) : b) - a) * 100}%` }} />
          {props.hotAbove !== undefined && norm > toNorm(props.hotAbove, props.min, props.max, props.curve) && <div className="absolute inset-y-0 rounded-full bg-amber-400" style={{ left: `${toNorm(props.hotAbove, props.min, props.max, props.curve) * 100}%`, width: `${(norm - toNorm(props.hotAbove, props.min, props.max, props.curve)) * 100}%` }} />}
          <div
            className={cn(
              "absolute top-1/2 h-[14px] w-[14px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-[var(--shadow-thumb)] transition-transform group-hover:scale-110",
              props.hotAbove !== undefined && draft_over(props, core.draft) ? "border-amber-400 bg-[#1c1e25]" : onDark ? "border-[#7d8ff0] bg-[#1c1e25]" : "border-accent bg-surface",
              live && (onDark ? "scale-110 bg-[#2a2e3b]" : "scale-110 bg-[var(--range-thumb-hover)]"),
              focused && "ring-2 ring-accent/50",
            )}
            style={{ left: `${norm * 100}%` }}
          />
        </div>
        {live && props.readout === "none" && props.bubble !== false && <Bubble core={core} />}
      </div>
      {props.readout !== "none" && <Readout core={core} onDark={props.onDark} className={props.onDark ? "font-mono text-[10px]" : undefined} />}
      {menu && <PopMenu at={menu} above={menu.above} items={menuItems()} onClose={() => setMenu(null)} label={`${props["aria-label"]} options`} />}
    </span>
  );
}

function Bubble({ core }: { core: ReturnType<typeof useValueCore> }) {
  return (
    <span className="pointer-events-none absolute -top-6 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded bg-surface-3 px-1.5 py-0.5 text-[11px] tabular-nums text-ink shadow" aria-hidden>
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
          <circle cx={c} cy={c} r={r - 4} className={cn("fill-surface-2 stroke-line-2", live ? "stroke-[1.5]" : "")} />
          <path d={arcPath(c, c, r, -KNOB_SWEEP, KNOB_SWEEP)} fill="none" strokeWidth={2.5} strokeLinecap="round" className="stroke-line-2" />
          <path d={arcPath(c, c, r, Math.min(a0, a1), Math.max(a0, a1))} fill="none" strokeWidth={2.5} strokeLinecap="round" className={props.hotAbove !== undefined && core.draft > props.hotAbove ? "stroke-amber-400" : "stroke-accent"} />
          {core.defNorm !== null && (() => {
            const [x1, y1] = polar(c, c, r + 1.5, knobAngle(core.defNorm));
            const [x2, y2] = polar(c, c, r - 5, knobAngle(core.defNorm));
            return <line x1={x1} y1={y1} x2={x2} y2={y2} strokeWidth={1.5} className="stroke-ink-3" aria-hidden />;
          })()}
          <line x1={ix} y1={iy} x2={tx} y2={ty} strokeWidth={2} strokeLinecap="round" className="stroke-ink" />
        </svg>
        {live && <Bubble core={core} />}
      </div>
      {readout !== "none" && <Readout core={core} width={readout === "below" ? "min-w-[2.5rem] text-center" : undefined} className={readout === "below" ? "text-center text-[11px]" : undefined} />}
      {menu && <PopMenu at={menu} above={menu.above} items={menuItems()} onClose={() => setMenu(null)} label={`${props["aria-label"]} options`} />}
    </span>
  );
}
