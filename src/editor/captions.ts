/**
 * Captions in the free editor: timed text blocks with a style preset.
 *
 * A caption is an ordinary text object on the overlay lanes (so the preview,
 * the export and every object tool already work on it), tagged `caption` so the
 * Captions panel can list, retime and restyle them together. Typed or pasted
 * (split by time) or imported from an .srt / .vtt; captions made from speech
 * need a speech model and are not in the free exe.
 */
import { type Shape, measureText, shapeId } from "../annotate/shapes";
import type { Cue } from "../viewer/subs";
import { type EdItem, type EdProject, freeTrack } from "./project";
import { place } from "../timeline/ops";
import { end } from "../timeline/model";

export type CaptionStyleId = "classic" | "box" | "hype" | "tiktok" | "marker" | "soft";
export type CaptionPos = "bottom" | "middle" | "top";

export interface CaptionStyle {
  id: CaptionStyleId;
  label: string;
  hint: string;
  /** Letter size as a share of the frame's reference side (see `refSide`). */
  size: number;
  color: string;
  outline: string | null;
  fill: string | null;
  bold: boolean;
  font: string;
  shadow: boolean;
  upper: boolean;
  /** Where the box's bottom edge sits, as a fraction of the frame height (bottom position). */
  at: number;
}

export const CAPTION_STYLES: CaptionStyle[] = [
  { id: "classic", label: "Classic", hint: "White with a black outline", size: 0.036, color: "#ffffff", outline: "#000000", fill: null, bold: true, font: "", shadow: true, upper: false, at: 0.9 },
  { id: "box", label: "Box", hint: "White on a dark box: reads on any picture", size: 0.034, color: "#ffffff", outline: null, fill: "#000000b8", bold: true, font: "", shadow: false, upper: false, at: 0.9 },
  { id: "hype", label: "Hype", hint: "Yellow capitals, thick outline (Impact)", size: 0.05, color: "#ffe14d", outline: "#000000", fill: null, bold: false, font: "Impact", shadow: true, upper: true, at: 0.78 },
  { id: "tiktok", label: "Short", hint: "Big white, outlined, above the app's buttons", size: 0.05, color: "#ffffff", outline: "#000000", fill: null, bold: true, font: "", shadow: true, upper: false, at: 0.72 },
  { id: "marker", label: "Marker", hint: "Black on a yellow highlight", size: 0.036, color: "#111111", outline: null, fill: "#ffe14d", bold: true, font: "", shadow: false, upper: false, at: 0.9 },
  { id: "soft", label: "Soft", hint: "Small, white, a light shadow", size: 0.03, color: "#ffffff", outline: null, fill: null, bold: false, font: "", shadow: true, upper: false, at: 0.92 },
];

export const styleOf = (id: string | undefined): CaptionStyle => CAPTION_STYLES.find((s) => s.id === id) ?? CAPTION_STYLES[0];

/** What the letters are sized by: the frame's width, but never more than a wide frame's 16:9 share (a vertical frame uses its width). */
export const refSide = (f: { w: number; h: number }) => Math.min(f.w, (f.h * 16) / 9);

/** How a caption is set: the preset, where it sits, and a size multiplier (1 = the preset's). */
export interface CaptionLook {
  style: CaptionStyleId;
  pos: CaptionPos;
  scale: number;
}
export const DEFAULT_LOOK: CaptionLook = { style: "classic", pos: "bottom", scale: 1 };

export type Measure = (text: string, size: number, bold: boolean, font: string) => number;

/** Real measuring on a canvas where there is one, an estimate elsewhere (tests). */
export const canvasMeasure: Measure = (text, size, bold, font) => measureText({ text, size, bold, italic: false, font }).w - size * 0.5;

/** Breaks `text` into lines no wider than `maxW`, at spaces (a word wider than a line stays whole). Existing line breaks stay. */
export function wrapLines(text: string, maxW: number, width: (s: string) => number): string[] {
  const out: string[] = [];
  for (const para of text.replace(/\r/g, "").split("\n")) {
    const words = para.split(/\s+/).filter(Boolean);
    if (!words.length) {
      if (para === "" && out.length) out.push("");
      continue;
    }
    let line = "";
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (line && width(next) > maxW) {
        out.push(line);
        line = w;
      } else line = next;
    }
    if (line) out.push(line);
  }
  return out.length ? out : [""];
}

/** The text shape for a caption: wrapped to the frame, centred, placed by the preset and position. */
export function layoutCaption(text: string, look: CaptionLook, frame: { w: number; h: number }, measure: Measure = canvasMeasure): Shape {
  const st = styleOf(look.style);
  const size = Math.max(10, Math.round(refSide(frame) * st.size * Math.min(3, Math.max(0.4, look.scale))));
  const shown = st.upper ? text.toUpperCase() : text;
  const maxW = frame.w * 0.86;
  const lines = wrapLines(shown, maxW - size * 0.5, (s) => measure(s, size, st.bold, st.font));
  const joined = lines.join("\n");
  const m = measureText({ text: joined, size, bold: st.bold, italic: false, font: st.font });
  // Under the estimate the box may be wider than the frame; never let it leave the picture.
  const w = Math.min(frame.w, m.w);
  const h = m.h;
  const x = (frame.w - w) / 2;
  const bottom = look.pos === "bottom" ? frame.h * st.at : look.pos === "middle" ? frame.h * 0.5 + h / 2 : frame.h * 0.1 + h;
  const y = Math.max(0, Math.min(frame.h - h, bottom - h));
  return {
    id: shapeId(),
    kind: "text",
    x,
    y,
    w,
    h,
    rot: 0,
    color: st.color,
    fill: st.fill,
    width: 4,
    opacity: 1,
    text: joined,
    size,
    bold: st.bold,
    italic: false,
    font: st.font,
    align: "center",
    outline: st.outline,
    shadow: st.shadow,
  };
}

export interface Caption {
  id: string;
  start: number;
  end: number;
  text: string;
}

/** One caption as a timeline object. `text` is the words as typed (the shape holds the wrapped, styled version). */
export function captionItem(c: Omit<Caption, "id"> & { id?: string }, look: CaptionLook, frame: { w: number; h: number }, track: string, measure?: Measure): EdItem {
  const shape = layoutCaption(c.text, look, frame, measure);
  return {
    id: c.id ?? shape.id,
    track,
    kind: "shape",
    name: "Caption",
    start: c.start,
    duration: Math.max(0.2, c.end - c.start),
    srcIn: 0,
    shape: { ...shape, id: c.id ?? shape.id },
    caption: { ...look, text: c.text },
  };
}

/** The captions of an edit, in time order. */
export function captionsOf(p: EdProject): EdItem[] {
  return p.tl.items.filter((i) => i.kind === "shape" && i.caption).sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}

export function lookOf(p: EdProject): CaptionLook {
  const first = captionsOf(p)[0]?.caption;
  return first ? { style: first.style, pos: first.pos, scale: first.scale } : DEFAULT_LOOK;
}

/**
 * Puts captions on the object lanes: each on a lane that is free over its time (a new lane when the
 * limit allows, the spare lane, else the lane itself, after what is there so nothing is cut).
 * Returns the new timeline, and how many had to wait for a free moment.
 */
export function placeCaptions(p: EdProject, items: EdItem[]): { p: EdProject; delayed: number } {
  let tl = p.tl;
  let delayed = 0;
  for (const it of items) {
    const f = freeTrack(tl, "overlay", it.start, end(it));
    tl = f.tl;
    if (!f.track) continue;
    let placed = { ...it, track: f.track };
    if (f.full) {
      // Every lane is busy there: start after what is on the lane (never overwrite another object).
      const after = Math.max(...tl.items.filter((x) => x.track === f.track && x.start < end(it) && end(x) > it.start).map((x) => end(x)), it.start);
      placed = { ...placed, start: after };
      delayed++;
    }
    tl = place(tl, [placed], "overwrite");
  }
  return { p: { ...p, tl }, delayed };
}

/** Text lines pasted by the user, shared over `start..end` by how many letters each has (at least `min` seconds each while they fit). */
export function splitByTime(text: string, start: number, endAt: number, min = 0.9): Caption[] {
  const lines = text
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return [];
  const total = Math.max(0.2, endAt - start);
  const weight = lines.map((l) => Math.max(8, l.length));
  const sum = weight.reduce((a, b) => a + b, 0);
  let t = start;
  const mins = Math.min(min, total / lines.length);
  const raw = weight.map((w) => Math.max(mins, (w / sum) * total));
  // Squeeze back to the range when the minimums pushed it over.
  const k = total / raw.reduce((a, b) => a + b, 0);
  return lines.map((l, i) => {
    const d = raw[i] * k;
    const c = { id: "", start: t, end: t + d, text: l };
    t += d;
    return c;
  });
}

/** .srt / .vtt cues as captions, shifted by `offset` seconds (a clip cut from the middle of the video). */
export function fromCues(cues: Cue[], offset = 0): Caption[] {
  return cues
    .map((c) => ({ id: "", start: c.start + offset, end: c.end + offset, text: c.text }))
    .filter((c) => c.end > 0 && c.end - c.start > 0.05)
    .map((c) => ({ ...c, start: Math.max(0, c.start) }));
}

const two = (n: number) => String(n).padStart(2, "0");
const stamp = (s: number) => {
  const ms = Math.round(Math.max(0, s) * 1000);
  return `${two(Math.floor(ms / 3600000))}:${two(Math.floor((ms % 3600000) / 60000))}:${two(Math.floor((ms % 60000) / 1000))},${String(ms % 1000).padStart(3, "0")}`;
};

/** SubRip text of the captions (to keep as a subtitle file next to the video). */
export function toSrt(list: Pick<Caption, "start" | "end" | "text">[]): string {
  return list.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join("\n");
}
