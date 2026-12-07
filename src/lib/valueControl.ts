/**
 * The rules of every value control (knob, slider, number field), without the
 * DOM, so they are tested on their own: the drag maths (absolute, fine and
 * coarse), the value curve, typed text with units and arithmetic, and the
 * per-control saved defaults.
 *
 * What we took from the DAWs: FL Studio / Bitwig / Reaper / Ableton drag a knob
 * up or down with fine control on Shift (Ctrl = coarse in FL and Reaper's
 * sliders), double-click resets, a right-click menu offers typing, copy, paste
 * and reset, and the value shows while dragging.
 */

export const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

/** Rounds to a step grid anchored at `min`, trimming float noise. */
export function snap(v: number, min: number, max: number, step: number): number {
  if (!(step > 0)) return clamp(v, min, max);
  const n = min + Math.round((v - min) / step) * step;
  return clamp(+n.toFixed(6), min, max);
}

/** A value on the 0..1 control travel. `curve` > 1 gives the low end more room (volume, frequency). */
export function toNorm(v: number, min: number, max: number, curve = 1): number {
  if (max <= min) return 0;
  const n = clamp((v - min) / (max - min), 0, 1);
  return curve === 1 ? n : Math.pow(n, 1 / curve);
}
export function fromNorm(n: number, min: number, max: number, curve = 1): number {
  const k = clamp(n, 0, 1);
  return min + (curve === 1 ? k : Math.pow(k, curve)) * (max - min);
}

/**
 * The grid Shift works on: a tenth of the step, but never finer than whole
 * numbers for a control whose step is a whole number (a battery percentage has
 * no half percent). A control can name its own with `fineStep`.
 */
export function fineGrid(step: number): number {
  if (step < 1) return +(step / 10).toFixed(8);
  if (step >= 10) return step / 10;
  return Number.isInteger(step) ? 1 : step / 10;
}

export interface DragMods {
  shift?: boolean;
  ctrl?: boolean;
}
/** How much of the whole travel one drag pixel moves. Shift is ten times finer. */
export const FINE = 0.1;

/**
 * The value while dragging along one axis. `px` is how far the pointer moved
 * from where the current mode started, `travel` is the length of a full
 * range in pixels (a slider: its track; a knob: ~160 px).
 * Normal: the value follows the pointer. Shift: ten times finer. Ctrl: coarse,
 * the value snaps to ten steps at a time.
 */
export function dragValue(start: number, px: number, travel: number, o: { min: number; max: number; step: number; curve?: number; fineStep?: number }, mods: DragMods = {}): number {
  const { min, max, step, curve = 1 } = o;
  if (!(travel > 0) || max <= min) return start;
  const k = mods.shift ? FINE : 1;
  const n = toNorm(start, min, max, curve) + (px / travel) * k;
  let v = fromNorm(n, min, max, curve);
  v = snap(v, min, max, mods.ctrl ? step * 10 : mods.shift ? (o.fineStep ?? fineGrid(step)) : step);
  return v;
}

// ------------------------------------------------------------ the stop at 100 %

/**
 * A loudness control that can go above unity (a volume with a boost, a track
 * gain up to 200 %) has a detent at unity: a drag, the wheel and the keys stop
 * there, and passing takes a deliberate push. Louder than where you set it is
 * never one slip away.
 */
export function autoDetent(loud: Loudness | undefined, min: number, max: number): number | undefined {
  if (!loud) return undefined;
  const u = loud === "percent" ? 100 : 1;
  return min < u && max > u ? u : undefined;
}
/** How far (pixels) a drag has to go on past the stop before the value moves again. */
export const DETENT_PX = 24;
/** A drag mapped through the stop at norm `nd`: inside `w` of it the value sits on it; beyond, the travel continues from its edge, so the value never jumps. */
export function detentMap(nRaw: number, nd: number, w: number): number {
  if (Math.abs(nRaw - nd) <= w) return nd;
  return nRaw > nd ? nRaw - w : nRaw + w;
}
/** The raw position a value sits at, so that mapping it gives the value back (the grab does not move it). */
export function detentStart(n: number, nd: number, w: number): number {
  if (Math.abs(n - nd) < 1e-9) return nd;
  return n > nd ? n + w : n - w;
}
/** `dragValue` with the stop: Shift (fine) goes through it, the other modes stop on it. */
export function dragDetent(start: number, px: number, travel: number, o: { min: number; max: number; step: number; curve?: number; fineStep?: number; detent: number }, mods: DragMods = {}): number {
  if (mods.shift || !(travel > 0)) return dragValue(start, px, travel, o, mods);
  const { min, max, step, curve = 1, detent } = o;
  const nd = toNorm(detent, min, max, curve);
  const w = DETENT_PX / travel;
  const nRaw = detentStart(toNorm(start, min, max, curve), nd, w) + px / travel;
  const n = detentMap(nRaw, nd, w);
  if (n === nd) return detent;
  return snap(fromNorm(n, min, max, curve), min, max, mods.ctrl ? step * 10 : step);
}
/** A click on a slider's track never jumps louder than the stop (or than it already is). */
export function clickTarget(cur: number, target: number, detent: number | undefined): number {
  if (detent === undefined || target <= cur || target <= detent) return target;
  return Math.max(cur, detent);
}
/** A wheel notch through the stop: lands on it, and from it going louder needs a second notch within `ARM_MS`. */
export const ARM_MS = 1400;
export function wheelThroughDetent(v0: number, v1: number, detent: number | undefined, st: { armedUntil: number }, now: number): { value: number; blocked: boolean } {
  if (detent === undefined || v1 === v0) return { value: v1, blocked: false };
  if (v1 > v0) {
    if (v0 < detent && v1 > detent) return { value: detent, blocked: false };
    if (v0 === detent) {
      if (now < st.armedUntil) {
        st.armedUntil = 0;
        return { value: v1, blocked: false };
      }
      st.armedUntil = now + ARM_MS;
      return { value: v0, blocked: true };
    }
    return { value: v1, blocked: false };
  }
  if (v0 > detent && v1 < detent) return { value: detent, blocked: false };
  return { value: v1, blocked: false };
}
/** A key through the stop: a jump (Page, Ctrl, End) from below stops on it. */
export function keyThroughDetent(v0: number, v1: number, detent: number | undefined, key: string): number {
  if (detent === undefined) return v1;
  if (v0 < detent && (v1 > detent || (key === "End" && v1 > detent))) return detent;
  if (v0 > detent && v1 < detent && key !== "Home") return detent;
  return v1;
}
/** 0 = normal, 1 = above the stop (amber), 2 = far above (3 times the stop, about +9.5 dB: red). */
export function heat(v: number, detent: number | undefined): 0 | 1 | 2 {
  if (detent === undefined || v <= detent) return 0;
  return v >= detent * 3 ? 2 : 1;
}
/** Wheel pixels one step takes: a mouse notch (100) is one step, a touchpad's small deltas add up. */
export const WHEEL_PX = 80;
export function wheelPixels(deltaY: number, deltaMode: number): number {
  return deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 400 : deltaY;
}

/** The key step: Shift fine (a tenth, never below `fine`), Ctrl and Page keys coarse (ten steps). */
export function keyStep(step: number, mods: DragMods, page = false, fine?: number): number {
  if (page || mods.ctrl) return step * 10;
  if (mods.shift) return fine ?? fineGrid(step);
  return step;
}

/** One key press: the next value, or null when the key is not for the control. */
export function keyValue(key: string, v: number, o: { min: number; max: number; step: number; fineStep?: number }, mods: DragMods = {}): number | null {
  const { min, max, step } = o;
  let to: number;
  switch (key) {
    case "ArrowUp":
    case "ArrowRight":
      to = v + keyStep(step, mods, false, o.fineStep);
      break;
    case "ArrowDown":
    case "ArrowLeft":
      to = v - keyStep(step, mods, false, o.fineStep);
      break;
    case "PageUp":
      to = v + keyStep(step, mods, true, o.fineStep);
      break;
    case "PageDown":
      to = v - keyStep(step, mods, true, o.fineStep);
      break;
    case "Home":
      to = min;
      break;
    case "End":
      to = max;
      break;
    default:
      return null;
  }
  const fine = mods.shift && !mods.ctrl;
  // Fine steps keep their own grid; the rest snap to the control's grid.
  return fine ? clamp(+to.toFixed(6), min, max) : snap(to, min, max, key === "Home" || key === "End" ? 0 : step);
}

/** Pixels of drag per step when scrubbing a number field. */
export const SCRUB_PX = 4;
/**
 * Scrubbing a number by dragging over it (up or right raises): one step per
 * few pixels, Shift on the fine grid, Ctrl ten steps at a time. `dpx` is the
 * distance from where the scrub (or its current mode) began.
 */
export function scrubValue(start: number, dpx: number, o: { min: number; max: number; step: number; fineStep?: number }, mods: DragMods = {}): number {
  const unit = mods.ctrl ? o.step * 10 : mods.shift ? (o.fineStep ?? fineGrid(o.step)) : o.step;
  const n = start + Math.trunc(dpx / SCRUB_PX) * unit;
  return snap(n, o.min, o.max, unit);
}

// ---------------------------------------------------------------- typed text

/** Unit families: every unit relative to the family's base. */
const FAMILIES: Record<string, Record<string, number>> = {
  time: { ms: 0.001, s: 1, sec: 1, second: 1, seconds: 1, secs: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hour: 3600, hours: 3600, day: 86400, days: 86400 },
  data: { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 },
  rate: { bps: 0.001, kbps: 1, mbps: 1000, k: 1, m: 1000, "kbit/s": 1, kbit: 1, "mbit/s": 1000, mbit: 1000, "mb/s": 1000 },
  freq: { hz: 1, khz: 1000 },
};
const famOf = (u: string): string | null => {
  const l = u.trim().toLowerCase();
  for (const [f, t] of Object.entries(FAMILIES)) if (l in t) return f;
  return null;
};
/** `unit` on the control, `typed` in the text: the factor that turns the typed number into the control's unit. */
function unitFactor(typed: string, unit: string): number | null {
  const t = typed.trim().toLowerCase().replace(/\s+/g, "");
  const u = unit.trim().toLowerCase();
  if (!t || t === u) return 1;
  if (["%", "db", "px", "x", "°", "fps", "×"].includes(t)) return 1;
  const ft = famOf(t);
  const fu = famOf(u);
  if (ft && fu && ft === fu) return FAMILIES[ft][t] / FAMILIES[fu][u];
  // A control that shows no known unit takes a number with any KNOWN unit word ("5 s"), never a stray word ("20jj").
  if (!fu) return ft ? 1 : null;
  return null;
}

/** Arithmetic: + - * / ^ ( ), unary minus. Returns NaN when it is not an expression. No eval. */
export function evalMath(src: string): number {
  let i = 0;
  const s = src.replace(/×/g, "*").replace(/÷/g, "/").replace(/,/g, ".");
  const ws = () => {
    while (s[i] === " ") i++;
  };
  const num = (): number => {
    ws();
    const m = /^(\d+\.?\d*|\.\d+)(e[-+]?\d+)?/i.exec(s.slice(i));
    if (!m) return NaN;
    i += m[0].length;
    return Number(m[0]);
  };
  const atom = (): number => {
    ws();
    if (s[i] === "(") {
      i++;
      const v = sum();
      ws();
      if (s[i] !== ")") return NaN;
      i++;
      return v;
    }
    if (s[i] === "-") {
      i++;
      return -atom();
    }
    if (s[i] === "+") {
      i++;
      return atom();
    }
    return num();
  };
  const pow = (): number => {
    let v = atom();
    ws();
    while (s[i] === "^") {
      i++;
      v = Math.pow(v, atom());
      ws();
    }
    return v;
  };
  const prod = (): number => {
    let v = pow();
    for (;;) {
      ws();
      if (s[i] === "*") {
        i++;
        v *= pow();
      } else if (s[i] === "/") {
        i++;
        v /= pow();
      } else return v;
    }
  };
  function sum(): number {
    let v = prod();
    for (;;) {
      ws();
      if (s[i] === "+") {
        i++;
        v += prod();
      } else if (s[i] === "-") {
        i++;
        v -= prod();
      } else return v;
    }
  }
  const v = sum();
  ws();
  return i === s.length && Number.isFinite(v) ? v : NaN;
}

/**
 * Typed text to a value in the control's unit: "50", "50%", "1.5 s", "2000ms",
 * "(10+5)*2", "8 mbps" into a kbps control. null when it is not a number.
 * The result is NOT clamped (the caller clamps and may say "limited to").
 */
export function parseValue(text: string, unit = "", loud?: Loudness): number | null {
  let t = text.trim();
  if (!t) return null;
  if (loud) {
    const l = parseLoud(t, loud);
    if (l !== undefined) return l;
  }
  // "1:30" and "1:02:03" are times; they mean seconds (a time field keeps seconds).
  const clock = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/.exec(t);
  if (clock && (famOf(unit) === "time" || !unit.trim())) {
    return clock[3] !== undefined ? +clock[1] * 3600 + +clock[2] * 60 + +clock[3] : +clock[1] * 60 + +clock[2];
  }
  // "10 + 5 s" is not supported; the unit is one suffix after the whole expression.
  const m = /^(.*?[\d)%.])\s*([a-zA-Z°×%/]*)$/.exec(t);
  let suffix = "";
  if (m) {
    t = m[1];
    suffix = m[2];
  }
  if (t.endsWith("%")) {
    t = t.slice(0, -1);
    suffix = "%";
  }
  const f = unitFactor(suffix, unit.trim());
  if (f === null) return null;
  const v = evalMath(t);
  if (!Number.isFinite(v)) return null;
  return v * f;
}

// ------------------------------------------------------------ loudness

/** What a loudness control stores: a percentage (100 = unity) or a linear gain (1 = unity). Typed dB works on both. */
export type Loudness = "percent" | "linear";

const unity = (loud: Loudness) => (loud === "percent" ? 100 : 1);

/** The value as dB: 100 % (or 1) is 0 dB, 50 % is about -6 dB, nothing is -Infinity. */
export function toDb(v: number, loud: Loudness): number {
  return v <= 0 ? -Infinity : 20 * Math.log10(v / unity(loud));
}

/** dB as the control's value. */
export function fromDb(db: number, loud: Loudness): number {
  return Number.isFinite(db) ? Math.pow(10, db / 20) * unity(loud) : 0;
}

/** "-6.0 dB", "0 dB", "+3.5 dB", "-inf dB" (the same minus sign the app already shows). */
export function dbText(v: number, loud: Loudness): string {
  const db = toDb(v, loud);
  if (!Number.isFinite(db)) return "-inf dB";
  if (Math.abs(db) < 0.05) return "0 dB";
  return `${db > 0 ? "+" : "-"}${Math.abs(db).toFixed(1)} dB`;
}

/**
 * Typed loudness: "-6 dB", "+3db", "-inf" / "mute" / "off" (silence), and on a linear control "50%".
 * undefined when the text is not one of those (the normal number parsing goes on).
 */
export function parseLoud(text: string, loud: Loudness): number | undefined {
  const t = text.trim().toLowerCase().replace(/−/g, "-");
  if (/^(-?\s*inf(inity)?\s*(db)?|mute|muted|silence|off)$/.test(t)) return 0;
  const m = /^(.*?)\s*db$/.exec(t);
  if (m) {
    const db = evalMath(m[1]);
    return Number.isFinite(db) ? fromDb(db, loud) : undefined;
  }
  // A linear control (1 = unity) takes a percentage as a percentage.
  if (loud === "linear" && t.endsWith("%")) {
    const v = evalMath(t.slice(0, -1));
    return Number.isFinite(v) ? v / 100 : undefined;
  }
  return undefined;
}

/** How a value shows: at most `digits` decimals, no trailing zeros, `unit` appended (a leading space is kept as typed in `unit`). */
export function formatValue(v: number, digits = 2, unit = ""): string {
  return `${+v.toFixed(digits)}${unit}`;
}

// ------------------------------------------------------- saved defaults

const KEY = "lastshot.controlDefaults";
type Store = Pick<Storage, "getItem" | "setItem">;
const store = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};
const readAll = (s: Store | null): Record<string, number> => {
  try {
    const o = JSON.parse(s?.getItem(KEY) ?? "{}");
    return o && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
};
/** The default the user set for control `id` ("Set as default" in its menu), or undefined. */
export function savedDefault(id: string | undefined, s: Store | null = store()): number | undefined {
  if (!id) return undefined;
  const all = readAll(s);
  let v = all[id];
  // One-time migration: a default saved before ids carried their range sits under the bare id. It moves to
  // the new id (never over one that exists) and keeps its value.
  const at = id.lastIndexOf("@");
  if (v === undefined && at > 0) {
    const old = all[id.slice(0, at)];
    if (typeof old === "number" && Number.isFinite(old)) {
      v = old;
      delete all[id.slice(0, at)];
      all[id] = old;
      try {
        s?.setItem(KEY, JSON.stringify(all));
      } catch {
        /* blocked */
      }
    }
  }
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
/** Sets (or, with undefined, clears) the user's default for control `id`. */
export function setSavedDefault(id: string, v: number | undefined, s: Store | null = store()): void {
  if (!s) return;
  const all = readAll(s);
  if (v === undefined) delete all[id];
  else all[id] = v;
  try {
    s.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage blocked: the default lasts until the page closes */
  }
}

/**
 * Double-click: back to the default; at the default, to off (when the control
 * has an off value, e.g. 0) and from off back to the default. Without a default
 * or an off value it does nothing.
 */
export function doubleClickValue(v: number, def: number | undefined, off: number | undefined): number | null {
  if (def === undefined && off === undefined) return null;
  if (off !== undefined && def !== undefined) return v === def ? off : def;
  if (off !== undefined) return v === off ? null : off;
  return v === def ? null : (def as number);
}

/** The wheel only moves a value the user has taken hold of (focus) or asked for (Alt): a page scroll never changes one. */
export const wheelAllowed = (focused: boolean, altKey: boolean): boolean => focused || altKey;

// ------------------------------------------------------------ knob drawing

/** A point on a circle; angle 0 is straight up, positive is clockwise (degrees). */
export function polar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const a = ((deg - 90) * Math.PI) / 180;
  return [+(cx + r * Math.cos(a)).toFixed(3), +(cy + r * Math.sin(a)).toFixed(3)];
}
/** An SVG arc path from angle a0 to a1 (clockwise, degrees from straight up). */
export function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  if (Math.abs(a1 - a0) < 0.01) return "";
  const [x0, y0] = polar(cx, cy, r, a0);
  const [x1, y1] = polar(cx, cy, r, a1);
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  return `M ${x0} ${y0} A ${r} ${r} 0 ${large} ${a1 > a0 ? 1 : 0} ${x1} ${y1}`;
}
/** The knob sweeps 270 degrees, from -135 (min) to +135 (max). */
export const KNOB_SWEEP = 135;
export const knobAngle = (n: number): number => -KNOB_SWEEP + n * 2 * KNOB_SWEEP;

// ------------------------------------------------- display scale, typing, wheel policy

/** Where a control's typed text can go: inline in its own number (a readout) or in a box that floats at the control. */
export function needsFloatingType(kind: "slider" | "knob", vertical: boolean | undefined, readout: "side" | "below" | "none" | undefined): boolean {
  if (kind === "slider") return !!vertical || readout === "none";
  return readout === "none";
}

/**
 * A control stores one number and shows another: `scale` is shown per stored
 * (a brightness stored as 1.2 shows 120 %: scale 100; a fade stored as 2000 ms
 * shows 2 s: scale 0.001). Typed text is in the SHOWN unit.
 */
export const toShown = (v: number, scale = 1): number => +(v * scale).toPrecision(12);
export const fromShown = (s: number, scale = 1): number => +(s / scale).toPrecision(12);

/**
 * Typed text to the STORED value: loudness first ("-6 dB"), then the control's
 * own parser (for example "L 30" on a balance), then numbers with units in the
 * shown unit, then divided by the scale. null when it is nothing we understand.
 */
export function parseTyped(text: string, o: { unit?: string; scale?: number; loud?: Loudness; parse?: (t: string) => number | null | undefined }): number | null {
  const own = o.parse?.(text);
  if (own !== undefined && own !== null) return own;
  if (own === null) return null;
  const v = parseValue(text.replace(/−/g, "-"), o.unit ?? "", o.loud);
  if (v === null) return null;
  // A loudness result is already in stored units (parseLoud); plain numbers are in shown units.
  if (o.loud && parseLoud(text, o.loud) !== undefined) return v;
  return fromShown(v, o.scale ?? 1);
}

/** What to say when the typed text was not understood or was cut to the range. */
export const TYPE_HINT = "Type a number like 50 or -6 dB";
export function limitNote(typedShown: number, minShown: number, maxShown: number, unit: string, digits = 2): string | null {
  if (typedShown >= minShown && typedShown <= maxShown) return null;
  const u = unit.trim();
  const j = (n: number) => `${+n.toFixed(digits)}`;
  return `Limited to ${j(minShown)}-${j(maxShown)}${u ? ` ${u}` : ""}`;
}

/** "Mouse wheel over a value": the volume alone (default), every value under the pointer, or never without focus. */
export type WheelPolicy = "volume" | "all" | "never";
export const WHEEL_KEY = "lastshot.wheelPolicy";
export function wheelPolicy(s: Store | null = store()): WheelPolicy {
  try {
    const v = s?.getItem(WHEEL_KEY);
    return v === "all" || v === "never" ? v : "volume";
  } catch {
    return "volume";
  }
}
export function setWheelPolicy(p: WheelPolicy, s: Store | null = store()): void {
  try {
    s?.setItem(WHEEL_KEY, p);
  } catch {
    /* blocked */
  }
}
/** Whether the wheel may move a control now. `alone` is a control that is alone on its bar (the volume). Focus or Alt always work. */
export function wheelMoves(policy: WheelPolicy, o: { focused: boolean; alt: boolean; alone?: boolean }): boolean {
  if (o.focused || o.alt) return true;
  if (policy === "all") return true;
  if (policy === "never") return false;
  return !!o.alone;
}

/** The one tooltip every control carries (A8): the same gestures in the same order, only those that work. */
export function gestureHint(o: { hasDefault: boolean; hasOff?: boolean; wheel?: boolean; detent?: boolean }): string {
  const parts = ["Drag", "Shift: fine", "Ctrl: coarse"];
  if (o.hasDefault) parts.push(o.hasOff ? "Double-click: reset or off" : "Double-click: reset");
  parts.push("Click the number or Enter: type");
  if (o.wheel) parts.push("Wheel");
  if (o.detent) parts.push("Stops at 100%: push on to go louder");
  parts.push("Right-click: more");
  return parts.join(". ") + ".";
}

/** The tooltip of a number field: the same gestures, the same order. */
export function fieldHint(hasDefault: boolean): string {
  return `Type a value, or drag the number. Shift: fine. Ctrl: coarse. Arrows step.${hasDefault ? " Double-click: reset." : ""} Right-click: more.`;
}

// ------------------------------------------------ carried with the settings (A24, C6)

/** What the value controls remember: the user's own defaults ("Set as my default") and the wheel setting. Goes into Export, comes back with Import, is cleared by Restore defaults. */
export interface ControlPrefs {
  defaults: Record<string, number>;
  /** The viewer volume's look (knob or slider). */
  volumeStyle?: VolumeStyle;
}
export function controlPrefs(s: Store | null = store()): ControlPrefs {
  return { defaults: readAll(s), volumeStyle: volumeStyle(s) };
}
const WHEEL_MIGRATED = "lastshot.wheelInFile";
/**
 * The wheel choice is a real setting now (settings file). On the first load it
 * adopts what an older version kept in the page's storage: returns the policy to
 * save into the file when the file still has the default and the page had another.
 */
export function reconcileWheel(fromFile: WheelPolicy | undefined, s: Store | null = store()): WheelPolicy | null {
  if (!s) return null;
  let done: string | null = null;
  try {
    done = s.getItem(WHEEL_MIGRATED);
  } catch {
    /* blocked */
  }
  const file: WheelPolicy = fromFile === "all" || fromFile === "never" ? fromFile : "volume";
  if (done) {
    setWheelPolicy(file, s);
    return null;
  }
  const local = wheelPolicy(s);
  try {
    s.setItem(WHEEL_MIGRATED, "1");
  } catch {
    /* blocked */
  }
  if (file === "volume" && local !== "volume") return local;
  setWheelPolicy(file, s);
  return null;
}
/** Keeps the page copy of the setting in step with the file (never before the first load has been reconciled). */
export function mirrorWheel(fromFile: WheelPolicy | undefined, s: Store | null = store()): void {
  try {
    if (!s?.getItem(WHEEL_MIGRATED)) return;
  } catch {
    return;
  }
  const file: WheelPolicy = fromFile === "all" || fromFile === "never" ? fromFile : "volume";
  if (wheelPolicy(s) !== file) setWheelPolicy(file, s);
}
/** Takes prefs from an export file (anything else is ignored); wheel "volume" and no defaults are the built-in state. */
export function applyControlPrefs(raw: unknown, s: Store | null = store()): void {
  if (!s || !raw || typeof raw !== "object") return;
  const o = raw as Partial<ControlPrefs>;
  const defaults: Record<string, number> = {};
  if (o.defaults && typeof o.defaults === "object") for (const [k, v] of Object.entries(o.defaults)) if (typeof v === "number" && Number.isFinite(v)) defaults[k] = v;
  try {
    s.setItem(KEY, JSON.stringify(defaults));
  } catch {
    /* blocked */
  }
  if (o.volumeStyle === "knob" || o.volumeStyle === "slider") setVolumeStyle(o.volumeStyle, s);
}
export const controlPrefsChanged = (s: Store | null = store()): boolean => {
  const c = controlPrefs(s);
  return Object.keys(c.defaults).length > 0 || c.volumeStyle !== "knob";
};
export const resetControlPrefs = (s: Store | null = store()): void => applyControlPrefs({ defaults: {}, volumeStyle: "knob" }, s);

/** One arrow, wheel notch or Page key on a number field: Shift is fine, Ctrl and the Page keys are ten steps. The same rule as `keyValue` on a slider (A7). */
export function fieldNudge(v: number, dir: 1 | -1, o: { min: number; max: number; step: number; fineStep?: number }, mods: DragMods & { page?: boolean } = {}): number {
  const size = keyStep(o.step, mods, !!mods.page, o.fineStep);
  // Fine steps keep their own grid; a coarse jump lands on the field's normal grid (5 + 10 steps is 15, not 20).
  const grid = mods.ctrl || mods.page ? o.step : size;
  const n = Math.round((v + dir * size) / grid) * grid;
  return clamp(+n.toFixed(6), o.min, o.max);
}

/** A stable id for "Set as my default" from the control's name, so every control offers it (an explicit `id` wins). */
export function controlId(id: string | undefined, label: string | undefined, min?: number, max?: number): string | undefined {
  // The scale is part of the id: a default saved on a 0..1 control is never read by a 0..100 one.
  const scale = min !== undefined && max !== undefined ? `@${min}..${max}` : "";
  if (id) return id + scale;
  // A label that carries a number (a live "(+0.0 dB)") changes with the value: no auto id, an explicit one is needed.
  if (/[0-9]/.test(label ?? "")) return undefined;
  const slug = (label ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug ? `c:${slug}${scale}` : undefined;
}

/** The viewer bar's volume: a knob (the default, one look with the audio module) or the long slider. A per-viewer preference. */
export type VolumeStyle = "knob" | "slider";
const VOLSTYLE = "lastshot.viewerVolumeStyle";
export function volumeStyle(s: Store | null = store()): VolumeStyle {
  try {
    return s?.getItem(VOLSTYLE) === "slider" ? "slider" : "knob";
  } catch {
    return "knob";
  }
}
export function setVolumeStyle(v: VolumeStyle, s: Store | null = store()): void {
  try {
    s?.setItem(VOLSTYLE, v);
    if (typeof window !== "undefined") window.dispatchEvent(new Event("lastshot-volstyle"));
  } catch {
    /* blocked */
  }
}

/** `scrubValue` with the stop at `detent` (a loudness field's 100 %): the scrub rests on it for DETENT_PX, Shift (fine) goes through. */
export function scrubDetent(start: number, dpx: number, o: { min: number; max: number; step: number; fineStep?: number }, mods: DragMods, detent: number | undefined): number {
  if (detent === undefined || mods.shift) return scrubValue(start, dpx, o, mods);
  const unit = mods.ctrl ? o.step * 10 : o.step;
  const ndPx = ((detent - start) / unit) * SCRUB_PX;
  const raw = detentStart(0, ndPx, DETENT_PX) + dpx;
  const out = detentMap(raw, ndPx, DETENT_PX);
  if (out === ndPx) return clamp(detent, o.min, o.max);
  return snap(start + Math.trunc(out / SCRUB_PX) * unit, o.min, o.max, unit);
}
