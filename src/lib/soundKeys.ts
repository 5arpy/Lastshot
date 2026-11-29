/**
 * Everyday sound keys: the same decisions as `audio_guard/keys.rs`, so the
 * Audio page can say what a key will do ("Next: Speakers") and the browser
 * preview's simulated engine behaves like the real one. Keep the two in step;
 * both have the same tests.
 */

import type { Endpoint, GuardSettings } from "./devices";
import { acceleratorFromEvent } from "./accelerator";

export interface SoundKey {
  field: "volUpHotkey" | "volDownHotkey" | "volMuteHotkey" | "outNextHotkey" | "inNextHotkey" | "micMuteHotkey";
  label: string;
  hint: string;
  example: string;
}

export const SOUND_KEYS: SoundKey[] = [
  { field: "volUpHotkey", label: "App volume up", hint: "Raises the volume of the app in front (or the app chosen below).", example: "Ctrl+Alt+PageUp" },
  { field: "volDownHotkey", label: "App volume down", hint: "Lowers it.", example: "Ctrl+Alt+PageDown" },
  { field: "volMuteHotkey", label: "Mute the app", hint: "Mutes or un-mutes the app. Press volume up to un-mute too.", example: "Ctrl+Alt+End" },
  { field: "outNextHotkey", label: "Next sound output", hint: "Switches Windows' default output to the next device in your order (speakers, headset, TV…).", example: "Ctrl+Alt+O" },
  { field: "inNextHotkey", label: "Next microphone", hint: "Switches Windows' default microphone to the next one.", example: "Ctrl+Alt+I" },
  { field: "micMuteHotkey", label: "Mute microphone", hint: "Mutes your Windows microphone in every app (Discord too). The clip-only mute is in Settings › Shortcuts.", example: "Ctrl+Alt+M" },
];

/** The volume after one step: the next multiple of `stepPct`, within 0..1. */
export function stepVolume(cur: number, up: boolean, stepPct: number): number {
  const step = Math.min(25, Math.max(1, Math.round(stepPct)));
  const pct = Math.round(Math.min(1, Math.max(0, cur)) * 100);
  const next = up ? (Math.floor(pct / step) + 1) * step : (Math.ceil(pct / step) - 1) * step;
  return Math.min(100, Math.max(0, next)) / 100;
}

export type Target = { app: string } | { none: string };

/** Whose volume the keys change: the chosen app, else the one in front (never Lastshot itself). */
export function resolveTarget(chosen: string, front: string | null, own = "lastshot.exe"): Target {
  const c = chosen.trim();
  if (c) return { app: c };
  const f = (front ?? "").trim();
  if (!f) return { none: "No app is in front." };
  if (f.toLowerCase() === own.toLowerCase()) return { none: "Lastshot is in front: pick an app in Audio to use these keys from here." };
  return { app: f };
}

/** The devices "next" goes through, in the order Windows lists them (stable): the devices the user listed when two or more are plugged in, else every plain device (not Lastshot cables, not Voicemeeter's virtual ones). */
export function cycleList(order: string[], connected: Endpoint[], cables: Set<string>): Endpoint[] {
  const byOrder = connected.filter((e) => order.includes(e.id));
  if (byOrder.length >= 2) return byOrder;
  return connected.filter((e) => !cables.has(e.id) && !/voicemeeter|vb-audio/i.test(e.name));
}

/** The device after `current` (wraps); the first when the default is not in the list; null = nowhere to go. */
export function nextInList(list: Endpoint[], current: string | null): Endpoint | null {
  if (list.length < 2 && (list.length === 0 || list[0].id === current)) return null;
  const at = current === null ? -1 : list.findIndex((e) => e.id === current);
  return list[at < 0 ? 0 : (at + 1) % list.length];
}

/** A level as text: "45%" or "Muted". */
export function levelText(volume: number, muted: boolean): string {
  return muted ? "Muted" : `${Math.round(Math.min(1, Math.max(0, volume)) * 100)}%`;
}

/** The keys that are set, as [label, keys] (the Audio page's summary line). */
export function setKeys(s: GuardSettings): [string, string][] {
  return SOUND_KEYS.filter((k) => s[k.field]).map((k) => [k.label, s[k.field]]);
}

/** Two of the five keys on the same combination (a message), or null. */
export function keyClash(s: GuardSettings, field: SoundKey["field"], accel: string): string | null {
  const norm = (x: string) => x.replace(/\s+/g, "").toLowerCase();
  const a = norm(accel);
  if (!a) return null;
  if (field !== "micMuteHotkey" && norm(s.micMuteHotkey) === a) return "Mute microphone";
  return SOUND_KEYS.find((k) => k.field !== field && norm(s[k.field]) === a)?.label ?? null;
}

const EXTRA_KEYS: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Insert: "Insert",
  Delete: "Delete",
};

/** Like the Settings recorder, plus the arrow, Home/End/Page and Insert/Delete keys (a natural pair for volume up and down). Null = not a usable combination. */
export function soundAccelFromEvent(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">): string | null {
  const name = EXTRA_KEYS[e.key];
  if (name) {
    const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win"].filter(Boolean) as string[];
    return mods.length ? [...mods, name].join("+") : null;
  }
  return acceleratorFromEvent(e as KeyboardEvent);
}
