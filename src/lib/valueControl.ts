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
  time: { ms: 0.001, s: 1, sec: 1, m: 60, min: 60, h: 3600 },
  data: { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 },
  rate: { bps: 0.001, kbps: 1, mbps: 1000, k: 1, m: 1000 },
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
  // "5 s" typed into a control that shows nothing, "12 mbit": read the number only.
  if (!fu) return 1;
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
  const v = readAll(s)[id];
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
