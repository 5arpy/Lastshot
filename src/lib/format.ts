/** One MB, the way Explorer counts it: 1 KB = 1024 B (Discord's own limit is 20 MiB). Every size we show and every limit we compare uses this. */
export const MB = 1024 * 1024;

export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  const cs = Math.floor((seconds % 1) * 100);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

export function formatRelativeTime(unixMs: number): string {
  const delta = Date.now() - unixMs;
  if (delta < 45_000) return "just now";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} d ago`;
  return new Date(unixMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Last part of a folder path: `D:\\Videos\\ClipFlow` -> `ClipFlow`. */
export function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** "30 s", "1.5 min", "2 min", "1 h": the one way the app writes a length of time (GLOSSARY.md, Style). */
export function formatSeconds(seconds: number): string {
  const s = Math.max(0, Math.round(seconds * 10) / 10);
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} h`;
  if (s >= 60) return `${Math.round((s / 60) * 10) / 10} min`;
  return `${s} s`;
}

/** A typed length in seconds: "90", "90s", "1.5m", "2 min", "1:30" (null when it is not one). */
export function parseLength(text: string): number | null {
  const t = text.trim().toLowerCase().replace(",", ".");
  let m = /^(\d+):(\d{1,2})$/.exec(t);
  if (m) return Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null;
  m = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?$/.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  return Math.round(m[2] && m[2].startsWith("m") ? n * 60 : n);
}

/** A length kept to what the replay allows (5 s to 60 min), with a sentence when it had to move. */
export function clampLength(seconds: number): { seconds: number; note?: string } {
  if (seconds < 5) return { seconds: 5, note: "Raised to 5 s, the shortest length" };
  if (seconds > 3600) return { seconds: 3600, note: "Capped at 60 min, the longest length" };
  return { seconds };
}
