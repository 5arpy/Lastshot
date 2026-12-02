/** Chapters, sound tracks, aspect overrides and the info rows of a video: pure logic for the viewer's media panel. */
import type { FileChapter, FileMediaInfo, FileTrack } from "../lib/types";
import { languageName } from "./subs";

/** Index of the chapter playing at `t` (-1 before the first). */
export function chapterAt(ch: FileChapter[], t: number): number {
  let at = -1;
  for (let i = 0; i < ch.length; i++) {
    if (ch[i].start <= t + 0.001) at = i;
    else break;
  }
  return at;
}

/**
 * Where a chapter key goes. Next: the start of the next chapter (null on the last). Previous: the
 * start of this chapter, or of the one before when less than 2 s into it (like a CD player).
 */
export function chapterJump(ch: FileChapter[], t: number, dir: 1 | -1): number | null {
  if (!ch.length) return null;
  const i = chapterAt(ch, t);
  if (dir > 0) return i + 1 < ch.length ? ch[i + 1].start : null;
  if (i < 0) return null;
  if (t - ch[i].start > 2 || i === 0) return ch[i].start;
  return ch[i - 1].start;
}

export const channelLabel = (n: number): string => (n === 1 ? "mono" : n === 2 ? "stereo" : n === 6 ? "5.1" : n === 8 ? "7.1" : n > 0 ? `${n} ch` : "");

/** "English - Commentary · AAC 5.1" */
export function audioLabel(t: FileTrack): string {
  const lang = languageName(t.language);
  const head = lang || t.name.trim() || `Track ${t.index + 1}`;
  const extra = lang && t.name.trim() && t.name.trim().toLowerCase() !== lang.toLowerCase() ? ` - ${t.name.trim()}` : "";
  const tech = [t.codec, channelLabel(t.channels)].filter(Boolean).join(" ");
  return `${head}${extra}${tech ? ` · ${tech}` : ""}`;
}

/** The sound tracks of a file. */
export const audioTracks = (info: FileMediaInfo | null): FileTrack[] => (info ? info.tracks.filter((t) => t.kind === "audio") : []);

/** Aspect overrides (width / height); `null` is the file's own. */
export const ASPECTS: { id: string; label: string; ratio: number | null }[] = [
  { id: "source", label: "As in the file", ratio: null },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "21:9", label: "21:9", ratio: 21 / 9 },
  { id: "16:10", label: "16:10", ratio: 16 / 10 },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "9:16", label: "9:16", ratio: 9 / 16 },
  { id: "3:2", label: "3:2", ratio: 3 / 2 },
];

/** The next aspect after `ratio` in the list (wraps to the file's own). */
export function nextAspect(ratio: number | null): number | null {
  const i = ASPECTS.findIndex((a) => (a.ratio === null ? ratio === null : ratio !== null && Math.abs(a.ratio - ratio) < 1e-6));
  return ASPECTS[(i + 1) % ASPECTS.length].ratio;
}

export const aspectLabel = (ratio: number | null): string => ASPECTS.find((a) => (a.ratio === null ? ratio === null : ratio !== null && Math.abs(a.ratio - ratio) < 1e-6))?.label ?? (ratio ? ratio.toFixed(2) : "As in the file");

export function formatBitrate(bitsPerSecond: number): string {
  if (!(bitsPerSecond > 0)) return "";
  return bitsPerSecond >= 1e6 ? `${(bitsPerSecond / 1e6).toFixed(1)} Mbit/s` : `${Math.round(bitsPerSecond / 1e3)} kbit/s`;
}

export const fpsLabel = (fps: number): string => (fps > 0 ? `${Math.abs(fps - Math.round(fps)) < 0.01 ? Math.round(fps) : fps.toFixed(2)} fps` : "");

/** Label / value rows of the Info tab. */
export function infoRows(o: { name: string; info: FileMediaInfo | null; size: number; duration: number; width: number; height: number; fps: number }): [string, string][] {
  const rows: [string, string][] = [["File", o.name]];
  const i = o.info;
  if (i?.container) rows.push(["Container", i.container === "mkv" ? "Matroska (MKV / WebM)" : "MP4 / MOV"]);
  const dur = o.duration || i?.duration || 0;
  if (o.size > 0) rows.push(["Size", `${(o.size / 1048576).toFixed(o.size > 1e9 ? 0 : 1)} MB`]);
  if (o.size > 0 && dur > 0) rows.push(["Average bit rate", formatBitrate((o.size * 8) / dur)]);
  const v = i?.tracks.filter((t) => t.kind === "video") ?? [];
  if (v.length) {
    for (const t of v) rows.push([v.length > 1 ? `Video ${t.index + 1}` : "Video", [t.codec, t.width && t.height ? `${t.width}×${t.height}` : "", fpsLabel(t.fps)].filter(Boolean).join(" · ")]);
  } else if (o.width && o.height) rows.push(["Picture", [`${o.width}×${o.height}`, fpsLabel(o.fps)].filter(Boolean).join(" · ")]);
  const a = audioTracks(i);
  for (const t of a) rows.push([a.length > 1 ? `Sound ${t.index + 1}` : "Sound", [audioLabel(t), t.sampleRate ? `${(t.sampleRate / 1000).toFixed(t.sampleRate % 1000 ? 1 : 0)} kHz` : ""].filter(Boolean).join(" · ")]);
  const s = i?.tracks.filter((t) => t.kind === "subtitle") ?? [];
  if (s.length) rows.push(["Subtitles", s.map((t) => [languageName(t.language) || t.name || `Track ${t.index + 1}`, t.codec].filter(Boolean).join(" ")).join(", ")]);
  if (i?.chapters.length) rows.push(["Chapters", String(i.chapters.length)]);
  return rows;
}
