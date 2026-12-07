/**
 * The gestures every knob, slider and number field shares, made known to the
 * cheat sheet (? or F1) as one "Values" block (A66). Gestures, not keys: they
 * are listed, never matched or rebound.
 */
import { declareShortcuts } from "./shortcuts";

export const VALUE_GESTURES: { keys: string; label: string; id: string }[] = [
  { keys: "Drag", label: "Move the value (a knob: up or right raises it)", id: "values-drag" },
  { keys: "Shift+drag", label: "Fine: ten times finer", id: "values-fine" },
  { keys: "Ctrl+drag", label: "Coarse: ten steps at a time", id: "values-coarse" },
  { keys: "Esc while dragging", label: "Put the value back", id: "values-esc" },
  { keys: "Double-click", label: "Back to the default (at the default: off, where it has one)", id: "values-reset" },
  { keys: "Click the number | Enter | F2", label: "Type it: 50, -6 dB, 2 min, 60*2", id: "values-type" },
  { keys: "Right-click", label: "Type, reset, copy, paste, make this my default", id: "values-menu" },
  { keys: "Arrows | Page Up/Down | Home/End", label: "Step (Shift fine, Ctrl or Page: ten steps), first and last", id: "values-keys" },
  { keys: "Delete", label: "Reset the focused value", id: "values-delete" },
  { keys: "Wheel", label: "The volume, or every value, or none: Settings › Appearance › Mouse wheel over a value", id: "values-wheel" },
];

let done = false;
/** Called once when the first value control loads. */
export function declareValueShortcuts(): void {
  if (done) return;
  done = true;
  declareShortcuts("global", VALUE_GESTURES.map((g) => ({ keys: g.keys, label: g.label, id: g.id, group: "Values", mouse: true })));
}
