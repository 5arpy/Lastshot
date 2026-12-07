/**
 * Audio tab (per-app output) and pop-out windows.
 * In a plain browser the calls return empty lists.
 */

import { isTauri } from "./bridge";
import { simGuard } from "./simLazy";

export interface RenderDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AudioApp {
  exe: string;
  pids: number[];
  output: string | null;
  active: boolean;
}

export interface AppOutputRule {
  exe: string;
  deviceId: string;
  deviceName: string;
}

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const t = window.__TAURI__;
  if (!t) return Promise.reject(new Error("Tauri API unavailable"));
  return t.core.invoke<T>(cmd, args);
}

export const audio = {
  listRenderDevices: (): Promise<RenderDevice[]> => (isTauri() ? invoke("list_render_devices") : simGuard.renderDevices()),
  listAudioApps: (): Promise<AudioApp[]> => (isTauri() ? invoke("list_audio_apps") : Promise.resolve([])),
  /** `deviceId` null = back to Windows' default. Returns how many processes changed. */
  /** Remembered per-app output rules (the desktop app reads them from the settings; the preview has its own). */
  setAppOutput: (exe: string, deviceId: string | null): Promise<number> =>
    isTauri() ? invoke("set_app_output", { exe, deviceId, remember: true }) : simGuard.setAppOutput(exe, deviceId),
};

/** Linear peak (1.0 = 0 dB) → dB, floored at -60. */
export function toDb(linear: number): number {
  if (!(linear > 0)) return -60;
  return Math.max(-60, 20 * Math.log10(linear));
}

/** -60..+12 dB → 0..1 along a fader or meter. */
export function dbToPos(db: number): number {
  return Math.min(1, Math.max(0, (db + 60) / 72));
}

/** The name a person knows an app by: "valorant-win64-shipping.exe" -> "Valorant", "brave.exe" -> "Brave" (as the engine, the library and game detection say it). */
const KNOWN_APPS: Record<string, string> = {
  "valorant-win64-shipping": "Valorant",
  valorant: "Valorant",
  msedge: "Microsoft Edge",
  chrome: "Google Chrome",
  discord: "Discord",
  spotify: "Spotify",
  teams: "Microsoft Teams",
  "ms-teams": "Microsoft Teams",
  obs64: "OBS Studio",
  vlc: "VLC",
  firefox: "Firefox",
  steam: "Steam",
  robloxplayerbeta: "Roblox",
  voicemeeter: "Voicemeeter",
  voicemeeterpro: "Voicemeeter",
  voicemeeter8: "Voicemeeter",
  voicemeeter8x64: "Voicemeeter",
  voicemeeterpro_x64: "Voicemeeter",
  voicemeeter_x64: "Voicemeeter",
};
export function prettyAppName(exe: string): string {
  const base = exe.replace(/\.exe$/i, "");
  const key = base.toLowerCase();
  if (KNOWN_APPS[key]) return KNOWN_APPS[key];
  const t = base.replace(/-win(64|32)(-shipping)?$/i, "").replace(/[-_]+/g, " ").trim();
  if (!t) return base;
  return t === t.toLowerCase() ? t.replace(/(^|\s)\S/g, (c) => c.toUpperCase()) : t;
}

/** Voicemeeter's own virtual outputs/inputs, listed first in "Send to". */
export function isVoicemeeterDevice(name: string): boolean {
  return /voicemeeter|vb-audio/i.test(name);
}
