/** Subtitles: SRT and WebVTT parsing, the cue on screen at a time, and finding the files next to a video. */
import { stemOf } from "./playlist";

export interface Cue {
  start: number;
  end: number;
  text: string;
  italic: boolean;
  /** A styled (.ass) line: "Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text" with the override tags, for the styled renderer. */
  ass?: string;
  /** Numpad alignment asked for by {\anN} in the line (7-9 top, 4-6 middle); plain renderers use it. */
  an?: number;
}

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/;
const toSec = (m: RegExpExecArray) => Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(m[4].padEnd(3, "0")) / 1000 : 0);

/** SSA \a alignment (1-3 bottom, 5-7 top, 9-11 middle) as numpad. */
export function legacyAn(a: number): number {
  const col = ((a - 1) & 3) + 1;
  const row = a >= 9 ? 2 : a >= 5 ? 1 : 0;
  return [col, col + 6, col + 3][row];
}

function clean(text: string): { text: string; italic: boolean; an?: number } {
  const italic = /^\s*(<i>|\{\\i1\})/i.test(text);
  const anM = /\{[^}]*\\an([1-9])/.exec(text);
  const aM = anM ? null : /\{[^}]*\\a(\d{1,2})(?![\d])/.exec(text);
  const an = anM ? Number(anM[1]) : aM ? legacyAn(Number(aM[1])) : undefined;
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
  return { text: out, italic, ...(an ? { an } : {}) };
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
      const { text: t, an } = clean(body.replace(/\\[Nn]/g, "\n").replace(/\\h/g, " "));
      const f = (n: string) => (fields[cols.indexOf(n)] ?? "").trim();
      const ass = [f("layer") || "0", f("style"), f("name"), f("marginl") || "0", f("marginr") || "0", f("marginv") || "0", f("effect"), body].join(",");
      if (t) cues.push({ start: toSec(ma), end: toSec(mb), text: t, italic, ass, ...(an ? { an } : {}) });
    }
  }
  return cues.sort((x, y) => x.start - y.start);
}

/** An ASS file's header: everything before [Events] (Script Info, styles). */
export function assHeader(source: string): string {
  const text = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const at = text.search(/^\[Events\]/im);
  return at < 0 ? text : text.slice(0, at);
}

const isAss = (text: string) => /^\s*\[Script Info\]/i.test(text) || /^\[Events\]/im.test(text);

/** Like parseSubs, plus the ASS header when the file is a styled one. */
export function parseSubsFull(source: string): { cues: Cue[]; header?: string } {
  const text = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  return isAss(text) ? { cues: parseAss(text), header: assHeader(text) } : { cues: parseSubs(source) };
}

/** Cues sorted by start. Reads SRT and VTT (cue ids, settings after the times, NOTE / STYLE blocks). */
export function parseSubs(source: string): Cue[] {
  const text = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const cues: Cue[] = [];
  if (isAss(text)) return parseAss(text);
  // A "blank" line may hold spaces; it still ends the cue.
  for (const block of text.split(/\n(?:[ \t]*\n)+/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0 || /^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const [a, b] = lines[at].split("-->");
    const ma = TIME.exec(a);
    const mb = TIME.exec(b ?? "");
    if (!ma || !mb) continue;
    const { text: t, italic, an } = clean(lines.slice(at + 1).join("\n"));
    if (!t) continue;
    cues.push({ start: toSec(ma), end: toSec(mb), text: t, italic, ...(an ? { an } : {}) });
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
  // Long signs start long before they end: look back as far as the longest line of the file.
  const floor = tt - longest(cues);
  for (let i = lo - 1; i >= 0 && i >= lo - 400 && cues[i].start >= floor - 1e-9; i--) if (cues[i].end > tt) out.unshift(cues[i]);
  return out;
}

const longestOf = new WeakMap<Cue[], number>();
function longest(cues: Cue[]): number {
  let n = longestOf.get(cues);
  if (n === undefined) {
    n = 0;
    for (const c of cues) n = Math.max(n, c.end - c.start);
    longestOf.set(cues, n);
  }
  return n;
}

export interface SubFile {
  path: string;
  label: string;
  /** True for movie.srt itself: the exact name beats the other sources. */
  exact?: boolean;
}

const SUB_EXT = /\.(srt|vtt|ass|ssa)$/i;

/** Where a track comes from, as the menu says it. */
export type SubSource = "file" | "next" | "added";
export const SOURCE_TEXT: Record<SubSource, string> = { file: "In the file", next: "Next to it", added: "Added" };

/**
 * Subtitle files in the video's folder that belong to it: "movie.srt",
 * "movie.en.srt", "movie.English.vtt", "movie_en.srt", "movie - French.srt".
 * The exact name comes first.
 */
export function subtitlesNextTo(videoPath: string, names: { name: string; path: string }[]): SubFile[] {
  const stem = stemOf(videoPath).toLowerCase();
  const found: (SubFile & { rank: number })[] = [];
  for (const n of names) {
    if (!SUB_EXT.test(n.name)) continue;
    const s = n.name.replace(SUB_EXT, "");
    const sl = s.toLowerCase();
    if (sl === stem) found.push({ path: n.path, label: "Subtitles", exact: true, rank: 0 });
    else if (sl.startsWith(stem) && /^[.\s_-]/.test(sl.slice(stem.length))) {
      const label = s.slice(stem.length).replace(/^[.\s_-]+/, "");
      if (label) found.push({ path: n.path, label, rank: 1 });
    }
  }
  return found.sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label)).map(({ path, label, exact }) => ({ path, label, ...(exact ? { exact } : {}) }));
}

/** Folder names players and release groups use for subtitles. */
export const SUB_FOLDER = /^(subs?|subtitles?)$/i;

/**
 * Files of a Subs / Subtitles folder that belong to the video: named after it,
 * or any subtitle file when the folder sits beside a single video (`singleVideo`).
 */
export function subtitlesInFolder(videoPath: string, names: { name: string; path: string }[], singleVideo: boolean): SubFile[] {
  const named = subtitlesNextTo(videoPath, names).map((f) => ({ ...f, exact: false }));
  if (named.length || !singleVideo) return named;
  return names
    .filter((n) => SUB_EXT.test(n.name))
    .map((n) => ({ path: n.path, label: n.name.replace(SUB_EXT, "") }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

const LANGS: Record<string, string> = {
  eng: "English", en: "English", spa: "Spanish", es: "Spanish", fre: "French", fra: "French", fr: "French", ger: "German", deu: "German", de: "German",
  ita: "Italian", it: "Italian", por: "Portuguese", pt: "Portuguese", rus: "Russian", ru: "Russian", jpn: "Japanese", ja: "Japanese", kor: "Korean", ko: "Korean",
  chi: "Chinese", zho: "Chinese", zh: "Chinese", ara: "Arabic", ar: "Arabic", hin: "Hindi", hi: "Hindi", dut: "Dutch", nld: "Dutch", nl: "Dutch", pol: "Polish",
  pl: "Polish", tur: "Turkish", tr: "Turkish", swe: "Swedish", sv: "Swedish", nor: "Norwegian", nob: "Norwegian", nb: "Norwegian", dan: "Danish", da: "Danish",
  fin: "Finnish", fi: "Finnish", ron: "Romanian", rum: "Romanian", ro: "Romanian", ukr: "Ukrainian", uk: "Ukrainian", cze: "Czech", ces: "Czech", cs: "Czech",
  hun: "Hungarian", hu: "Hungarian", gre: "Greek", ell: "Greek", el: "Greek", heb: "Hebrew", he: "Hebrew", tha: "Thai", th: "Thai", vie: "Vietnamese", vi: "Vietnamese",
  ind: "Indonesian", id: "Indonesian", bul: "Bulgarian", bg: "Bulgarian", hrv: "Croatian", hr: "Croatian", srp: "Serbian", sr: "Serbian",
};

/** The language as people say it ("eng" -> "English"); the code itself when it is not known; "" for none. */
export function languageName(code: string): string {
  const c = code.trim().toLowerCase();
  if (!c) return "";
  return LANGS[c] ?? LANGS[c.split("-")[0]] ?? c.toUpperCase();
}

export interface EmbeddedTrack {
  index: number;
  language: string;
  name: string;
  default: boolean;
  forced: boolean;
  image: boolean;
  codec: string;
  cues: Cue[];
}

/** "English", "English (forced)", "English - Commentary", "Track 3". */
export function embeddedLabel(t: Pick<EmbeddedTrack, "index" | "language" | "name" | "forced">): string {
  const lang = languageName(t.language);
  const base = lang || t.name.trim() || `Track ${t.index + 1}`;
  const extra = lang && t.name.trim() && t.name.trim().toLowerCase() !== lang.toLowerCase() ? ` - ${t.name.trim()}` : "";
  return `${base}${extra}${t.forced ? " (forced)" : ""}`;
}

export interface Pickable {
  id: string;
  source: SubSource;
  exact?: boolean;
  default?: boolean;
  forced?: boolean;
  image?: boolean;
}

/**
 * The track shown at once: a sidecar with the video's own name, else the
 * track the file marks default, else a forced one, else the first text track,
 * else the first file next to the video. Picture tracks are never chosen.
 */
export function chooseTrack(tracks: Pickable[]): string | null {
  const ok = tracks.filter((t) => !t.image);
  const pick =
    ok.find((t) => t.source === "next" && t.exact) ??
    ok.find((t) => t.source === "file" && t.default) ??
    ok.find((t) => t.source === "file" && t.forced) ??
    ok.find((t) => t.source === "file") ??
    ok.find((t) => t.source === "next");
  return pick?.id ?? null;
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
