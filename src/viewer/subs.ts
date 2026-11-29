/** Subtitles: SRT and WebVTT parsing, the cue on screen at a time, and finding the files next to a video. */
import { stemOf } from "./playlist";

export interface Cue {
  start: number;
  end: number;
  text: string;
  italic: boolean;
}

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/;
const toSec = (m: RegExpExecArray) => Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(m[4].padEnd(3, "0")) / 1000 : 0);

function clean(text: string): { text: string; italic: boolean } {
  const italic = /^\s*(<i>|\{\\i1\})/i.test(text);
  const out = text
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
  return { text: out, italic };
}

/** ASS / SSA: the Dialogue lines of [Events] (times and text; styling and positions are dropped, \N is a line break). */
export function parseAss(text: string): Cue[] {
  const cues: Cue[] = [];
  let fmt: string[] = [];
  let inEvents = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) {
      inEvents = /^\[Events\]$/i.test(line);
      continue;
    }
    if (!inEvents) continue;
    if (/^Format:/i.test(line)) fmt = line.slice(7).split(",").map((x) => x.trim().toLowerCase());
    else if (/^Dialogue:/i.test(line)) {
      const cols = fmt.length ? fmt : ["layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"];
      const parts = line.slice(9).split(",");
      const ti = cols.indexOf("text");
      if (ti < 0) continue;
      const fields = parts.slice(0, ti);
      const body = parts.slice(ti).join(",");
      const ma = TIME.exec(fields[cols.indexOf("start")] ?? "");
      const mb = TIME.exec(fields[cols.indexOf("end")] ?? "");
      if (!ma || !mb) continue;
      const italic = /\{[^}]*\\i1/.test(body);
      const { text: t } = clean(body.replace(/\\[Nn]/g, "\n").replace(/\\h/g, " "));
      if (t) cues.push({ start: toSec(ma), end: toSec(mb), text: t, italic });
    }
  }
  return cues.sort((x, y) => x.start - y.start);
}

/** Cues sorted by start. Reads SRT and VTT (cue ids, settings after the times, NOTE / STYLE blocks). */
export function parseSubs(source: string): Cue[] {
  const text = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const cues: Cue[] = [];
  if (/^\s*\[Script Info\]/i.test(text) || /^\[Events\]/im.test(text)) return parseAss(text);
  // A "blank" line may hold spaces; it still ends the cue.
  for (const block of text.split(/\n(?:[ \t]*\n)+/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0 || /^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const [a, b] = lines[at].split("-->");
    const ma = TIME.exec(a);
    const mb = TIME.exec(b ?? "");
    if (!ma || !mb) continue;
    const { text: t, italic } = clean(lines.slice(at + 1).join("\n"));
    if (!t) continue;
    cues.push({ start: toSec(ma), end: toSec(mb), text: t, italic });
  }
  return cues.sort((x, y) => x.start - y.start);
}

/** The cues showing at `t` seconds, with the subtitle `delay` applied (a positive delay shows them later). */
export function activeCues(cues: Cue[], t: number, delay = 0): Cue[] {
  const tt = t - delay;
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= tt) lo = mid + 1;
    else hi = mid;
  }
  const out: Cue[] = [];
  for (let i = lo - 1; i >= 0 && i >= lo - 40; i--) if (cues[i].end > tt) out.unshift(cues[i]);
  return out;
}

export interface SubFile {
  path: string;
  label: string;
}

const SUB_EXT = /\.(srt|vtt|ass|ssa)$/i;

/**
 * Subtitle files in the video's folder that belong to it: "movie.srt",
 * "movie.en.srt", "movie.English.vtt". The exact name comes first.
 */
export function subtitlesNextTo(videoPath: string, names: { name: string; path: string }[]): SubFile[] {
  const stem = stemOf(videoPath).toLowerCase();
  const found: (SubFile & { rank: number })[] = [];
  for (const n of names) {
    if (!SUB_EXT.test(n.name)) continue;
    const s = n.name.replace(SUB_EXT, "");
    const sl = s.toLowerCase();
    if (sl === stem) found.push({ path: n.path, label: "Subtitles", rank: 0 });
    else if (sl.startsWith(stem + ".")) found.push({ path: n.path, label: s.slice(stem.length + 1), rank: 1 });
  }
  return found.sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label)).map(({ path, label }) => ({ path, label }));
}

export const SUB_SIZES = [50, 75, 100, 125, 150, 200, 300];
/** The next size step up (dir 1) or down (-1), staying in range. */
export function stepSize(cur: number, dir: 1 | -1): number {
  const i = SUB_SIZES.findIndex((s) => s >= cur);
  const at = i < 0 ? SUB_SIZES.length - 1 : i;
  return SUB_SIZES[Math.max(0, Math.min(SUB_SIZES.length - 1, at + dir))];
}

/** The start of the previous (dir -1) or next (1) cue around `t`, with the subtitle `delay` applied; null when there is none. */
export function neighbourCue(cues: Cue[], t: number, delay: number, dir: 1 | -1): number | null {
  const tt = t - delay;
  if (dir > 0) {
    const c = cues.find((x) => x.start > tt + 0.05);
    return c ? c.start + delay : null;
  }
  // "Previous": the line showing now jumps back to its own start only when we are well into it.
  for (let i = cues.length - 1; i >= 0; i--) if (cues[i].start < tt - 0.6) return cues[i].start + delay;
  return null;
}
