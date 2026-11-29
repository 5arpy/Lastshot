import { formatSeconds } from "./format";
/**
 * One quality choice (Small / Balanced / Max) for instant replay and
 * recordings. It only sets the bitrate, sized for the picture: the same
 * word means the same look at 720p30 and at 1440p144. Everything else
 * (codec, rate control, encoder) stays as set in Settings.
 */

export type QualityId = "small" | "balanced" | "max";

export const QUALITIES: { id: QualityId; label: string; what: string }[] = [
  { id: "small", label: "Small", what: "Small files, fine for sharing in chats" },
  { id: "balanced", label: "Balanced", what: "Clean picture at a sensible size" },
  { id: "max", label: "Max", what: "Best picture, big files (for editing)" },
];

/** Bits per pixel per frame at 60 fps (H.264-class). 1080p60: 6 / 12 / 25 Mbit/s. */
const BPP: Record<QualityId, number> = { small: 0.048, balanced: 0.096, max: 0.2 };

/** The picture size used when the engine has not said its own yet. */
const FALLBACK = { width: 1920, height: 1080 };

/**
 * The bitrate (kbps) of a quality for a picture. More frames a second need
 * fewer bits each (they differ less), so the rate grows slower than the fps.
 */
export function qualityBitrate(id: QualityId, width: number, height: number, fps: number): number {
  const w = width > 0 ? width : FALLBACK.width;
  const h = height > 0 ? height : FALLBACK.height;
  const f = Math.max(1, fps || 60);
  const perSecond = w * h * 60 * Math.pow(f / 60, 0.7);
  const kbps = (BPP[id] * perSecond) / 1000;
  // Round to steps people recognise; stay inside what the settings take.
  const step = kbps >= 10000 ? 1000 : 500;
  return Math.min(150000, Math.max(1000, Math.round(kbps / step) * step));
}

/** Which quality a bitrate is for this picture, or "custom" when it is none of them. */
export function matchQuality(bitrateKbps: number, width: number, height: number, fps: number): QualityId | "custom" {
  for (const q of QUALITIES) {
    const want = qualityBitrate(q.id, width, height, fps);
    if (Math.abs(bitrateKbps - want) <= want * 0.08) return q.id;
  }
  return "custom";
}

/** "12 Mbit/s", "800 kbit/s". */
export function bitrateText(kbps: number): string {
  if (kbps >= 1000) {
    const m = kbps / 1000;
    return `${m >= 10 || Number.isInteger(m) ? Math.round(m) : m.toFixed(1)} Mbit/s`;
  }
  return `${Math.round(kbps)} kbit/s`;
}

/** What a bitrate means on disk: "about 90 MB a minute" (sound included). */
export function sizePerMinuteText(kbps: number, audioKbps = 160): string {
  const mb = ((kbps + audioKbps) * 60) / 8 / 1000;
  return mb >= 1000 ? `about ${(mb / 1000).toFixed(1)} GB a minute` : `about ${Math.round(mb / 5) * 5 || Math.round(mb)} MB a minute`;
}

/** "Balanced", or "Custom (18 Mbit/s)". */
export function qualityLabel(bitrateKbps: number, width: number, height: number, fps: number): string {
  const q = matchQuality(bitrateKbps, width, height, fps);
  return q === "custom" ? `Custom (${bitrateText(bitrateKbps)})` : QUALITIES.find((x) => x.id === q)!.label;
}

/** "60 s", "5 min", "1 h". */
export function lengthText(seconds: number): string {
  return formatSeconds(seconds);
}
