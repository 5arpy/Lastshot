import type { DiskInfo } from "./types";

/** Below this much free space a drive gets a warning at launch. */
export const LOW_FREE_BYTES = 5e9;
/** …or when it holds less than this many minutes at the chosen quality. */
export const LOW_MINUTES = 20;

export interface LowSpace {
  root: string;
  freeBytes: number;
  /** Minutes of video that still fit at `bitrateKbps` (rounded down). */
  minutes: number;
}

/** Drives that are nearly full for recording, at a bitrate in kbit/s, keeping `reserveMb` free. */
export function lowSpace(disks: DiskInfo[], bitrateKbps: number, reserveMb = 0): LowSpace[] {
  const perMin = (Math.max(1000, bitrateKbps || 0) * 1000 * 60) / 8;
  return disks
    .map((d) => ({ root: d.root, freeBytes: d.freeBytes, minutes: Math.max(0, Math.floor((d.freeBytes - reserveMb * 1e6) / perMin)) }))
    .filter((d) => d.freeBytes < LOW_FREE_BYTES || d.minutes < LOW_MINUTES);
}

/** "3.2 GB free on drive D, about 21 minutes of video at your quality." */
export function lowSpaceText(d: LowSpace): string {
  const gb = d.freeBytes / 1e9;
  const free = gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
  const left = d.minutes >= 120 ? `${Math.floor(d.minutes / 60)} hours` : `${d.minutes} minute${d.minutes === 1 ? "" : "s"}`;
  return `${free} free on drive ${d.root.replace(/[:\\/]+$/, "")}, about ${left} of video at your quality.`;
}
