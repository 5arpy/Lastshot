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

/** Voicemeeter's own virtual outputs/inputs, listed first in "Send to". */
export function isVoicemeeterDevice(name: string): boolean {
  return /voicemeeter|vb-audio/i.test(name);
}
