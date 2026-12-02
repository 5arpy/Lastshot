/**
 * The Windows-wide hotkeys: Windows hands them to Lastshot first, even inside
 * full-screen games. One list for Settings and Settings › Shortcuts, and the
 * check that two of them never share keys.
 */
import type { AppSettings } from "./types";
import { ACTIONS } from "./actions";
import { normalizeCombo } from "./shortcuts";

export const OS_HOTKEYS = [
  { field: "hotkeySave", action: "save", label: ACTIONS.save.label },
  { field: "hotkeyRecord", action: "record", label: ACTIONS.record.label },
  { field: "hotkeyPause", action: "pause", label: ACTIONS.pause.label },
  // The setting keeps its old name; the key opens the capture hub.
  { field: "hotkeySnip", action: "snip", label: ACTIONS.hub.label },
  { field: "hotkeyToggle", action: "toggle", label: ACTIONS.toggle.label },
  { field: "hotkeyMark", action: "mark", label: ACTIONS.mark.label },
  { field: "hotkeyUnmark", action: "unmark", label: ACTIONS.unmark.label },
  { field: "hotkeyRecMic", action: "recmic", label: ACTIONS.recmic.label },
  { field: "hotkeyLastOpen", action: "lastopen", label: ACTIONS.lastopen.label },
  { field: "hotkeyLastDelete", action: "lastdelete", label: ACTIONS.lastdelete.label },
  { field: "hotkeyCardHide", action: "cardhide", label: ACTIONS.cardhide.label },
] as const;

/** Hotkeys that may have no key: Backspace clears them in Settings (Mark and the mic mute start without one). */
export const OPTIONAL_OS_HOTKEYS: readonly OsHotkeyAction[] = ["pause", "mark", "unmark", "recmic", "lastopen", "lastdelete", "cardhide"];

export type OsHotkey = (typeof OS_HOTKEYS)[number];
export type OsHotkeyField = OsHotkey["field"];
export type OsHotkeyAction = OsHotkey["action"];

/** An accelerator ("Alt+Shift+R", "Win+F9") in the shortcut registry's spelling. */
export const osCombo = (accel: string) => normalizeCombo(accel.replace(/\bWin\b/g, "Meta"));

/** The other Windows-wide hotkey that already uses `accel`, or null. */
export function osHotkeyClash(
  values: Partial<Pick<AppSettings, OsHotkeyField>>,
  field: OsHotkeyField,
  accel: string,
): OsHotkey | null {
  const c = osCombo(accel);
  if (!c) return null;
  return OS_HOTKEYS.find((o) => o.field !== field && !!values[o.field] && osCombo(values[o.field]!) === c) ?? null;
}

/**
 * "Reset all keys": which Windows-wide keys can go back to their default.
 * A default that a key we keep (an extra save key, or a screenshot key that
 * could not be cleared) still holds would fail to register, so that key is
 * left as it is and named in `clashed`.
 */
export function osResetPlan(
  current: Record<string, string>,
  defaults: Record<string, string>,
  keptKeys: string[],
): { patch: Record<string, string>; old: Record<string, string>; clashed: { field: string; accel: string }[] } {
  const held = new Set(keptKeys.filter(Boolean).map(osCombo));
  const patch: Record<string, string> = {};
  const old: Record<string, string> = {};
  const clashed: { field: string; accel: string }[] = [];
  for (const o of OS_HOTKEYS) {
    const def = defaults[o.field];
    if (current[o.field] === def) continue;
    if (def && held.has(osCombo(def))) {
      clashed.push({ field: o.field, accel: def });
      continue;
    }
    old[o.field] = current[o.field];
    patch[o.field] = def;
  }
  return { patch, old, clashed };
}
