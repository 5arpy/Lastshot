/**
 * The video editor's project: a timeline (from the shared engine) whose
 * items are clips, pictures, sounds and annotation objects, plus the output
 * size and frame rate. Also: how a project becomes a render job, and when a
 * plain lossless copy or the old trimmer's export path can do the job.
 */
import type { CropRect } from "../lib/types";
import { type Item, type Timeline, type Track, end, newId, rateOf, srcSpan, timelineEnd } from "../timeline/model";
import { addTrack, audible } from "../timeline/ops";
import type { Shape } from "../annotate/shapes";

/**
 * "spare": one extra lane that takes anything (a second clip, a picture, a
 * sound or an object), so a busy track never blocks a drop.
 */
export type TrackKind = "video" | "overlay" | "audio" | "spare";

export interface AudioFx {
  /** 1 = 100 %, up to 4. */
  volume: number;
  muted?: boolean;
  fadeIn: number;
  fadeOut: number;
  /** -1 left .. 1 right. */
  pan: number;
  normalize?: boolean;
  /** Low / mid / high gain in dB (-12..12). */
  eq?: [number, number, number];
  /** Noise gate threshold in dBFS (e.g. -45); null = off. */
  gate?: number | null;
  /** At another speed the pitch changes with it (a chipmunk voice); off = the pitch is kept. */
  pitch?: boolean;
  /**
   * Which of the file's sound tracks play, each at its level (unset: the file's own sound, a
   * Lastshot clip's mix). A clip without its voice chat keeps its game and mic here.
   */
  tracks?: TrackPick[];
}

/** One sound track of an item's file: `n` counts the file's sound tracks from 0 (a Lastshot clip: 0 the mix, then its parts); `pick` is the copy the preview plays. */
export interface TrackPick {
  n: number;
  pick: number;
  /** 0..2, 1 = as recorded. */
  vol: number;
}

export const DEFAULT_FX: AudioFx = { volume: 1, fadeIn: 0, fadeOut: 0, pan: 0 };

export interface Picture {
  /** Part of the source to keep (fractions); null = all. */
  crop?: CropRect | null;
  flipH?: boolean;
  flipV?: boolean;
  /** Quarter turns, clockwise. */
  rot90?: 0 | 90 | 180 | 270;
  /** 1 = fits the frame; < 1 picture in picture. Width factor; the height follows it unless `scaleY` is set. */
  scale?: number;
  /** Height factor when the picture is stretched on its own (unset = the same as `scale`). */
  scaleY?: number;
  /** Free angle in degrees, clockwise, on top of the quarter turns. */
  angle?: number;
  /** Keep the proportions when sizing by a handle (default on; Shift flips it while dragging). */
  lock?: boolean;
  /** Centre, as fractions of the frame (0.5 = middle). */
  cx?: number;
  cy?: number;
  /** Fill the frame (cut the edges) instead of fitting with bars. */
  fill?: boolean;
  /** The picture fades in from (out to) what is under it, seconds. */
  fadeIn?: number;
  fadeOut?: number;
  /** Dissolve from the clip before it on its track: it starts showing this many seconds early, fading in over it. */
  xfade?: number;
}

/** What fills the frame around a picture that does not cover it (9:16 with a 16:9 clip). */
export interface Background {
  kind: "black" | "blur" | "color";
  /** #rrggbb for "color". */
  color?: string;
}

export interface EdItem extends Item {
  kind: "video" | "image" | "audio" | "shape";
  name: string;
  path?: string;
  width?: number;
  height?: number;
  fps?: number;
  /** The item plays its file's sound (false after Detach audio). */
  hasAudio?: boolean;
  /** The file itself has sound (unset in projects made before this was kept). */
  srcAudio?: boolean;
  audio?: AudioFx;
  pic?: Picture;
  shape?: Shape;
  /** Moments marked while recording, seconds into the source. */
  srcMarkers?: number[];
  /**
   * A caption: this text object belongs to the Captions panel (listed, retimed and restyled with the
   * others). `text` is the words as typed; the shape holds them wrapped and styled.
   */
  caption?: { style: "classic" | "box" | "hype" | "tiktok" | "marker" | "soft"; pos: "bottom" | "middle" | "top"; scale: number; text: string };
  missing?: boolean;
}

export type EdTimeline = Timeline<EdItem>;

export interface EdProject {
  id: string;
  name: string;
  updated: number;
  /** Output size; "auto" = the first clip's (after its crop and turn). */
  size: { w: number; h: number } | "auto";
  /** Output frame rate; "auto" = the highest clip rate (60 if unknown). */
  fps: number | "auto";
  tl: EdTimeline;
  /** Clip the project was opened from (Open in editor). */
  source?: string | null;
  magnet: boolean;
  snapping: boolean;
  /** Ripple trims on every track. */
  ripple: boolean;
  /** What dragging a clip onto another does: fit (default), insert or overwrite. */
  placeMode?: "fit" | "insert" | "overwrite";
  /** Files sent to this project's media bin (not on the timeline yet). */
  bin?: string[];
  view?: { pxPerSec: number; scroll: number };
  /** Around pictures that leave part of the frame empty; unset = black. */
  bg?: Background;
}

/** Tracks per kind (video, overlay, audio) in the free app; plus one spare. */
export const FREE_TRACKS_PER_KIND = 1;

/**
 * How many tracks of `kind` a project may have. `perKind` comes from the
 * Pro module (`editorTracksPerKind`); the free app has one of each.
 */
export function trackLimit(kind: TrackKind, perKind = FREE_TRACKS_PER_KIND): number {
  return kind === "spare" ? 1 : Math.max(1, Math.floor(perKind));
}

export const SPARE_NAME = "Second lane";
/** Tooltip of the second lane (the free build has one lane per kind plus this one). */
export const SPARE_HINT = "Takes any clip, picture, sound or object when its own lane is busy";

export function track(kind: TrackKind, n: number): Track {
  const num = (base: string) => (n <= 1 ? base : `${base} ${n}`);
  const name = kind === "spare" ? SPARE_NAME : kind === "video" ? `Video ${n}` : kind === "overlay" ? num("Pictures and text") : `Audio ${n}`;
  return { id: newId(kind[0]), kind, name, volume: 1, pan: 0 };
}

export function newProject(name = "Untitled"): EdProject {
  return {
    id: newId("p"),
    name,
    updated: Date.now(),
    size: "auto",
    fps: "auto",
    tl: { tracks: [track("overlay", 1), track("spare", 1), track("video", 1), track("audio", 1)], items: [], markers: [], inPoint: null, outPoint: null },
    magnet: false,
    snapping: true,
    ripple: false,
  };
}

/** Projects saved before the spare track existed get one, above the video tracks. */
export function withSpare(tl: EdTimeline): EdTimeline {
  if (tl.tracks.some((t) => t.kind === "spare")) return tl;
  const v = tl.tracks.findIndex((t) => t.kind === "video");
  return { ...tl, tracks: [...tl.tracks.slice(0, Math.max(0, v)), track("spare", 1), ...tl.tracks.slice(Math.max(0, v))] };
}

/** The number for a new track of `kind`: the first one no track of that kind already carries (never count + 1 after a removal). */
export function nextTrackNumber(tl: EdTimeline, kind: TrackKind): number {
  const names = new Set(tracksOf(tl, kind).map((t) => t.name));
  let n = 1;
  while (names.has(track(kind, n).name)) n++;
  return n;
}

export const kindOf = (tl: EdTimeline, trackId: string): TrackKind | undefined => tl.tracks.find((t) => t.id === trackId)?.kind as TrackKind | undefined;

/** Tracks of one kind in display order (top first). */
export const tracksOf = (tl: EdTimeline, kind: TrackKind) => tl.tracks.filter((t) => t.kind === kind);

/** Tracks that can show pictures (video and spare), top first: z follows this order. */
export const pictureTracks = (tl: EdTimeline) => tl.tracks.filter((t) => t.kind === "video" || t.kind === "spare");

/** Tracks that can hold annotation objects (overlay and spare), top first. */
export const shapeTracks = (tl: EdTimeline) => tl.tracks.filter((t) => t.kind === "overlay" || t.kind === "spare");

/** The main video track: the bottom one (V1). */
export function mainTrack(tl: EdTimeline): string | null {
  const v = tracksOf(tl, "video");
  return v.length ? v[v.length - 1].id : null;
}

/** The track kind an item belongs on (the spare track takes any). */
export const homeKind = (it: Pick<EdItem, "kind">): TrackKind => (it.kind === "audio" ? "audio" : it.kind === "shape" ? "overlay" : "video");

/** Which tracks an item may sit on. */
export function accepts(trackKind: TrackKind, item: Pick<EdItem, "kind">): boolean {
  return trackKind === "spare" || trackKind === homeKind(item);
}

export const busyOn = (tl: EdTimeline, id: string, a: number, b: number) => tl.items.some((i) => i.track === id && i.start < b - 1e-6 && end(i) > a + 1e-6);

/**
 * A track of `kind` free over [a, b]: an unlocked one of that kind (`prefer`
 * first), else a new one when the limit allows, else the spare track when it
 * is free there, else the first one of the kind (the caller overwrites).
 */
export function freeTrack(tl: EdTimeline, kind: TrackKind, a: number, b: number, perKind = FREE_TRACKS_PER_KIND, prefer?: string): { tl: EdTimeline; track: string | null; full?: boolean } {
  const list = tracksOf(tl, kind).filter((t) => !t.locked);
  const order = prefer ? [...list.filter((t) => t.id === prefer), ...list.filter((t) => t.id !== prefer)] : list;
  for (const t of order) if (!busyOn(tl, t.id, a, b)) return { tl, track: t.id };
  const count = tracksOf(tl, kind).length;
  if (count < trackLimit(kind, perKind)) {
    const nt = track(kind, nextTrackNumber(tl, kind));
    // Overlays and pictures stack on top of their kind; sound goes at the bottom.
    const first = tl.tracks.findIndex((t) => t.kind === kind);
    const idx = kind === "audio" || first < 0 ? (kind === "audio" ? tl.tracks.length : 0) : first;
    return { tl: addTrack(tl, nt, idx), track: nt.id };
  }
  const spare = kind === "spare" ? undefined : tracksOf(tl, "spare").find((t) => !t.locked && !busyOn(tl, t.id, a, b));
  if (spare) return { tl, track: spare.id };
  return { tl, track: order[0]?.id ?? null, full: order.length > 0 };
}

/**
 * Where a dropped item over [a, b] goes. On the track under the pointer when
 * it takes the item and is free there (or the drop inserts); when that track
 * is busy, on another free track of its kind, a new one, or the spare track;
 * when all are busy it returns the track under the pointer with `full` set:
 * the caller must not cut what is there (see `freeStart`).
 */
export function dropTrack(
  tl: EdTimeline,
  it: Pick<EdItem, "kind">,
  hit: string | null,
  a: number,
  b: number,
  opts: { insert?: boolean; perKind?: number } = {},
): { tl: EdTimeline; track: string | null; full?: boolean } {
  const h = hit ? tl.tracks.find((t) => t.id === hit) : undefined;
  const kind = homeKind(it);
  if (h && !h.locked && accepts(h.kind as TrackKind, it)) {
    if (opts.insert || !busyOn(tl, h.id, a, b)) return { tl, track: h.id };
    const f = freeTrack(tl, kind, a, b, opts.perKind, h.kind === kind ? h.id : undefined);
    return f.track && !busyOn(f.tl, f.track, a, b) ? f : { tl, track: h.id, full: true };
  }
  return freeTrack(tl, kind, a, b, opts.perKind);
}

/**
 * The first start at or after `t` where every span (a track, an offset from the
 * start and a length) is clear of other clips: how a drop, an Add or a paste
 * moves on when every lane is busy, instead of cutting what is there. It ends
 * at the latest after the last clip on those tracks.
 */
export function freeStart(tl: EdTimeline, spans: { track: string; off: number; dur: number }[], t: number): number {
  const ids = new Set(spans.map((s) => s.track));
  const cands = [t, ...tl.items.filter((i) => ids.has(i.track) && end(i) > t).map((i) => end(i))].sort((x, y) => x - y);
  for (const c of cands) if (!spans.some((s) => busyOn(tl, s.track, c + s.off, c + s.off + s.dur))) return c;
  return cands[cands.length - 1];
}

/** Picture size after crop and quarter turns. */
export function shownSize(it: EdItem): { w: number; h: number } {
  const w0 = it.width || 1920;
  const h0 = it.height || 1080;
  const c = it.pic?.crop;
  let w = c ? w0 * c.w : w0;
  let h = c ? h0 * c.h : h0;
  if (it.pic?.rot90 === 90 || it.pic?.rot90 === 270) [w, h] = [h, w];
  return { w, h };
}

const even = (v: number) => Math.max(16, Math.round(v / 2) * 2);

/** The output size: chosen, or from the first picture on the timeline. */
export function outputSize(p: EdProject): { w: number; h: number } {
  if (p.size !== "auto") return { w: even(p.size.w), h: even(p.size.h) };
  const first = p.tl.items
    .filter((i) => (i.kind === "video" || i.kind === "image") && !i.disabled)
    .sort((a, b) => a.start - b.start || trackIndex(p.tl, b.track) - trackIndex(p.tl, a.track))[0];
  if (!first) return { w: 1920, h: 1080 };
  const s = shownSize(first);
  // Keep huge pictures to 4K.
  const k = Math.min(1, 3840 / Math.max(s.w, s.h));
  return { w: even(s.w * k), h: even(s.h * k) };
}

export function outputFps(p: EdProject): number {
  if (p.fps !== "auto") return p.fps;
  const rates = p.tl.items.filter((i) => i.kind === "video" && i.fps).map((i) => Math.round(i.fps!));
  // Unknown (a phone clip with a varying rate, pictures only): 30, not a doubled 60.
  return rates.length ? Math.min(120, Math.max(...rates)) : 30;
}

export const trackIndex = (tl: EdTimeline, id: string) => tl.tracks.findIndex((t) => t.id === id);

export const projectLength = (p: EdProject) => timelineEnd(p.tl);

/** Effective sound settings of an item on its track (null = silent). */
export function effectiveAudio(tl: EdTimeline, it: EdItem, normGain = 1): AudioFx | null {
  if (it.disabled) return null;
  if (it.kind !== "audio" && !(it.kind === "video" && it.hasAudio)) return null;
  if (!audible(tl, it.track)) return null;
  const fx = { ...DEFAULT_FX, ...it.audio };
  if (fx.muted || fx.volume <= 0) return null;
  // Every sound track of the file turned off: nothing plays.
  if (fx.tracks && !fx.tracks.some((t) => t.vol > 0)) return null;
  const tr = tl.tracks.find((t) => t.id === it.track);
  return {
    ...fx,
    volume: Math.min(4, fx.volume * (tr?.volume ?? 1) * (fx.normalize ? normGain : 1)),
    pan: Math.max(-1, Math.min(1, fx.pan + (tr?.pan ?? 0))),
  };
}

// ------------------------------------------------------------------ export routes

export interface Range {
  start: number;
  end: number;
}

/** The range to export: in/out when set, else everything. */
export function exportRange(p: EdProject): Range {
  const len = projectLength(p);
  const a = p.tl.inPoint ?? 0;
  const b = p.tl.outPoint ?? len;
  return { start: Math.max(0, Math.min(a, b)), end: Math.min(len, Math.max(a, b)) };
}

/** Video items inside a range, cut to it and moved so the range starts at 0. */
export function clipToRange<T extends Item>(items: T[], r: Range): T[] {
  const out: T[] = [];
  for (const i of items) {
    const a = Math.max(i.start, r.start);
    const b = Math.min(end(i), r.end);
    if (b - a < 0.01) continue;
    out.push({ ...i, start: a - r.start, srcIn: i.srcIn + srcSpan(i, a - i.start), duration: b - a });
  }
  return out;
}

const plainAudio = (it: EdItem) => {
  const a = { ...DEFAULT_FX, ...it.audio };
  return !a.muted && !a.tracks && a.volume === 1 && !a.fadeIn && !a.fadeOut && !a.pan && !a.normalize && !a.gate && !(a.eq && a.eq.some((x) => x !== 0));
};

const plainPicture = (it: EdItem) => {
  const q = it.pic ?? {};
  return !q.flipH && !q.flipV && !q.rot90 && (q.scale ?? 1) === 1 && (q.scaleY ?? q.scale ?? 1) === 1 && !q.angle && (q.cx ?? 0.5) === 0.5 && (q.cy ?? 0.5) === 0.5 && !q.fill && !q.fadeIn && !q.fadeOut && !q.xfade;
};

export type Route =
  /** One plain piece of one file: stream copy (lossless, instant). */
  | { kind: "copy"; path: string; start: number; end: number }
  /** Pieces of clips back to back with one crop: the proven trimmer export. */
  | { kind: "segments"; segments: { path: string; start: number; end: number }[]; crop: CropRect | null }
  /** Anything else: the full timeline render. */
  | { kind: "render" };

/** The route and, when it has to re-encode, the first reason in plain words ("the volume changed"). */
export interface Plan {
  route: Route;
  why: string | null;
}

const render = (why: string): Plan => ({ route: { kind: "render" }, why });

/**
 * Picks the fastest way to export that gives the same result, and says why
 * when it cannot be a plain copy. Only the main picture track may hold
 * anything, with no gaps, overlays, extra sound or picture changes; the size
 * and frame rate must be Auto.
 */
export function exportPlan(p: EdProject): Plan {
  const r = exportRange(p);
  const tl = p.tl;
  const all = tl.items.filter((i) => !i.disabled);
  const live = clipToRange(all, r).sort((a, b) => a.start - b.start);
  if (!live.length) return render("there is nothing in the range");
  if (p.size !== "auto") return render("the frame size is set");
  if (live.some((i) => i.kind === "shape")) return render("there is text or a drawing on it");
  if (live.some((i) => i.kind === "image")) return render("there is a picture on it");
  if (live.some((i) => i.kind === "audio")) return render("there is extra sound");
  const vid = live;
  if (new Set(vid.map((v) => v.track)).size !== 1) return render("clips sit on more than one track");
  const tr = tl.tracks.find((t) => t.id === vid[0].track);
  if (!tr || tr.hidden || !audible(tl, tr.id)) return render("the track is hidden or muted");
  if ((tr.volume ?? 1) !== 1 || (tr.pan ?? 0) !== 0) return render("the track volume changed");
  if (p.fps !== "auto") return render("the frame rate is set");
  let t = 0;
  for (const v of vid) {
    if (Math.abs(v.start - t) > 0.02) return render("there is a gap (black)");
    if (!v.path) return render("a clip has no file");
    if (rateOf(v) !== 1) return render(rateOf(v) === 0 ? "there is a freeze frame" : "the speed changed");
    if (!plainPicture(v)) {
      const q = v.pic ?? {};
      return render(q.fadeIn || q.fadeOut || q.xfade ? "a picture fade or dissolve" : "the picture was moved, sized or turned");
    }
    if (v.hasAudio && !plainAudio(v)) {
      const a = { ...DEFAULT_FX, ...v.audio };
      return render(a.muted ? "the sound is muted" : a.tracks ? "a sound track is off or turned down" : a.fadeIn || a.fadeOut ? "the sound fades" : a.volume !== 1 || a.normalize ? "the volume changed" : "the sound has effects");
    }
    // A copy keeps the file's sound: render when it was detached (or may have been).
    if (!v.hasAudio && v.srcAudio !== false) return render("the sound was detached");
    t = end(v);
  }
  const crops = vid.map((v) => JSON.stringify(v.pic?.crop ?? null));
  if (new Set(crops).size !== 1) return render("the clips are cropped differently");
  const crop = vid[0].pic?.crop ?? null;
  // Different sizes would be joined at the first one's size: render instead.
  if (new Set(vid.map((v) => `${v.width}x${v.height}`)).size !== 1) return render("the clips have different sizes");
  if (vid.length === 1 && !crop) return { route: { kind: "copy", path: vid[0].path!, start: vid[0].srcIn, end: vid[0].srcIn + vid[0].duration }, why: null };
  return {
    route: { kind: "segments", segments: vid.map((v) => ({ path: v.path!, start: v.srcIn, end: v.srcIn + v.duration })), crop },
    why: crop ? "it is cropped" : "it joins several pieces",
  };
}

export function exportRoute(p: EdProject): Route {
  return exportPlan(p).route;
}

// ------------------------------------------------------------------ render job

export interface RenderVideo {
  path?: string;
  png?: string;
  start: number;
  duration: number;
  srcIn: number;
  z: number;
  crop?: CropRect | null;
  flipH?: boolean;
  flipV?: boolean;
  rot90?: number;
  scale?: number;
  scaleY?: number;
  angle?: number;
  cx?: number;
  cy?: number;
  fill?: boolean;
  /** Source seconds per timeline second (0 = a held frame). */
  rate?: number;
  fadeIn?: number;
  fadeOut?: number;
  /** Seconds it shows before `start`, fading in over the clip before it (a dissolve). */
  xfade?: number;
}

export interface RenderOverlay {
  png: string;
  start: number;
  duration: number;
  x: number;
  y: number;
  opacity: number;
  /** The PNG is drawn for the edit's frame; an export at another size resizes it by this much. */
  scale?: number;
}

export interface RenderRegion {
  kind: "pixelate" | "blur";
  start: number;
  duration: number;
  x: number;
  y: number;
  w: number;
  h: number;
  strength: number;
}

export interface RenderAudio {
  path: string;
  start: number;
  duration: number;
  srcIn: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
  pan: number;
  eq: [number, number, number];
  gate: number | null;
  /** Clip speed; the pitch is kept unless `pitch`. */
  rate?: number;
  pitch?: boolean;
  /** The file's sound tracks that play (unset: the first, a Lastshot clip's mix). */
  tracks?: { n: number; vol: number }[];
}

export interface RenderBackground {
  kind: "black" | "blur" | "color";
  /** 0-255 each, for "color". */
  rgb?: [number, number, number];
}

/** Picture quality of a re-encode: high is the clean source-like rate, small about a third of it. */
export type Quality = "high" | "balanced" | "small";

export interface RenderJob {
  width: number;
  height: number;
  fps: number;
  video: RenderVideo[];
  overlays: RenderOverlay[];
  regions: RenderRegion[];
  audio: RenderAudio[];
  targetMb: number | null;
  bg?: RenderBackground;
  quality?: Quality;
}

/** #rrggbb to 0-255 channels (black when it is not a colour). */
export function hexRgb(hex: string | undefined): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The part of an item a range keeps, in timeline seconds cut off its head and tail. */
function cuts(orig: EdItem, r: Range | null): { head: number; tail: number } {
  if (!r) return { head: 0, tail: 0 };
  return { head: Math.max(0, r.start - orig.start), tail: Math.max(0, end(orig) - r.end) };
}

/** Sound pieces of a timeline (all, or some items), ready for the mixer. */
export function audioJob(p: EdProject, items: EdItem[], norm: (it: EdItem) => number, r: Range | null): RenderAudio[] {
  const out: RenderAudio[] = [];
  const list = r ? clipToRange(items, r) : items;
  for (const it of list) {
    const fx = effectiveAudio(p.tl, it, norm(it));
    if (!fx || !it.path || rateOf(it) === 0) continue;
    // Fades belong to the whole item: shorten them when the range cut it.
    const orig = items.find((x) => x.id === it.id)!;
    const c = cuts(orig, r);
    const rate = rateOf(it);
    out.push({
      path: it.path,
      start: it.start,
      duration: it.duration,
      srcIn: it.srcIn,
      volume: fx.volume,
      fadeIn: Math.max(0, fx.fadeIn - c.head),
      fadeOut: Math.max(0, fx.fadeOut - c.tail),
      pan: fx.pan,
      eq: fx.eq ?? [0, 0, 0],
      gate: fx.gate ?? null,
      ...(rate !== 1 ? { rate, pitch: !!fx.pitch } : {}),
      ...(fx.tracks ? { tracks: fx.tracks.map((t) => ({ n: t.n, vol: t.vol })) } : {}),
    });
  }
  return out;
}

/** How much of the picture shows at timeline time `t` (fades and the dissolve in), 0..1. */
export function pictureAlpha(it: Pick<EdItem, "start" | "duration" | "pic">, t: number): number {
  const q = it.pic ?? {};
  const off = t - it.start;
  let a = 1;
  const x = q.xfade ?? 0;
  if (off < 0) a = x > 0 ? Math.max(0, Math.min(1, (off + x) / x)) : 0;
  if ((q.fadeIn ?? 0) > 0 && off >= 0 && off < q.fadeIn!) a *= off / q.fadeIn!;
  const left = it.duration - off;
  if ((q.fadeOut ?? 0) > 0 && left < q.fadeOut!) a *= Math.max(0, left / q.fadeOut!);
  return Math.max(0, Math.min(1, a));
}

/** Seconds a picture shows before its start (its dissolve), 0 when none or when nothing ends there. */
export const preroll = (it: Pick<EdItem, "pic">): number => Math.max(0, it.pic?.xfade ?? 0);

/**
 * Builds the render job. `still` makes a PNG of a picture item fitted to the
 * output, `raster` a PNG of an annotation (with its top-left corner). `size`
 * and `fps` override the project's (the export panel's resolution and rate).
 */
export async function renderJob(
  p: EdProject,
  opts: {
    range: Range;
    targetMb: number | null;
    norm: (it: EdItem) => number;
    still: (it: EdItem, w: number, h: number) => Promise<string>;
    raster: (s: Shape) => { png: string; x: number; y: number } | null;
    size?: { w: number; h: number };
    fps?: number;
    quality?: Quality;
  },
): Promise<RenderJob> {
  // Objects are placed in canvas pixels; the job is in fractions, so a bigger export size scales them.
  const canvas = outputSize(p);
  const { w, h } = opts.size ?? canvas;
  const tl = p.tl;
  const r = opts.range;
  const all = tl.items.filter((i) => !i.disabled);
  const items = clipToRange(all, r);
  const video: RenderVideo[] = [];
  // Video and spare tracks, top first: a clip on the spare lane sits above the main video.
  const vTracks = pictureTracks(tl);
  for (const it of items) {
    if (it.kind !== "video" && it.kind !== "image") continue;
    const tr = vTracks.find((t) => t.id === it.track);
    if (!tr || tr.hidden) continue;
    // Bottom track first: z grows upwards.
    const z = vTracks.length - 1 - vTracks.indexOf(tr);
    const q = it.pic ?? {};
    const orig = all.find((x) => x.id === it.id)!;
    const c = cuts(orig, r);
    // A dissolve needs the time before the range start: kept only when the clip starts inside the range.
    const xfade = c.head > 0 ? 0 : Math.min(preroll(it), it.start);
    const fx = {
      ...(q.fadeIn && q.fadeIn > c.head ? { fadeIn: q.fadeIn - c.head } : {}),
      ...(q.fadeOut && q.fadeOut > c.tail ? { fadeOut: q.fadeOut - c.tail } : {}),
      ...(xfade > 0 ? { xfade } : {}),
    };
    const base = { start: it.start, duration: it.duration, srcIn: it.srcIn, z, scale: q.scale ?? 1, scaleY: q.scaleY ?? q.scale ?? 1, angle: q.angle ?? 0, cx: q.cx ?? 0.5, cy: q.cy ?? 0.5, ...fx };
    if (it.kind === "video") {
      const rate = rateOf(it);
      video.push({ ...base, path: it.path, crop: q.crop ?? null, flipH: !!q.flipH, flipV: !!q.flipV, rot90: q.rot90 ?? 0, fill: !!q.fill, ...(rate !== 1 ? { rate } : {}) });
    } else {
      video.push({ ...base, srcIn: 0, png: await opts.still(it, w, h) });
    }
  }
  const overlays: RenderOverlay[] = [];
  const regions: RenderRegion[] = [];
  const oTracks = shapeTracks(tl);
  // Back to front: the bottom overlay track first, earlier items first.
  const shapes = items
    .filter((i) => i.kind === "shape" && i.shape && !oTracks.find((t) => t.id === i.track)?.hidden)
    .sort((a, b) => oTracks.findIndex((t) => t.id === b.track) - oTracks.findIndex((t) => t.id === a.track));
  const W = canvas.w;
  const H = canvas.h;
  // Objects keep their place on the edit's frame, fitted into the export frame
  // (the same as the pictures when its shape differs; a plain scale when not).
  const k = Math.min(w / W, h / H);
  const ox = (w - W * k) / 2;
  const oy = (h - H * k) / 2;
  const fx = (x: number) => (ox + x * k) / w;
  const fy = (y: number) => (oy + y * k) / h;
  for (const it of shapes) {
    const s = it.shape!;
    if (s.hidden) continue;
    if (s.kind === "blur" || s.kind === "pixelate") {
      regions.push({
        kind: s.kind,
        start: it.start,
        duration: it.duration,
        x: fx(s.x),
        y: fy(s.y),
        w: (s.w * k) / w,
        h: (s.h * k) / h,
        strength: (s.strength ?? (s.kind === "blur" ? 12 : 16)) * k,
      });
      continue;
    }
    const png = opts.raster(s);
    if (!png) continue;
    overlays.push({ png: png.png, start: it.start, duration: it.duration, x: fx(png.x), y: fy(png.y), opacity: 1, ...(Math.abs(k - 1) > 0.001 ? { scale: k } : {}) });
  }
  const audio = audioJob(p, all, opts.norm, r);
  const bg = p.bg && p.bg.kind !== "black" ? { kind: p.bg.kind, ...(p.bg.kind === "color" ? { rgb: hexRgb(p.bg.color) } : {}) } : undefined;
  return {
    width: w,
    height: h,
    fps: opts.fps ?? outputFps(p),
    video,
    overlays,
    regions,
    audio,
    targetMb: opts.targetMb,
    ...(bg ? { bg } : {}),
    ...(opts.quality && opts.quality !== "high" ? { quality: opts.quality } : {}),
  };
}

/** A short file-name stem for exports: the source clip's name, the project's, or the first clip's. */
export function exportStem(p: EdProject): string {
  const stem = (path?: string | null) => path?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "");
  const first = p.tl.items.filter((i) => i.kind === "video" && i.path).sort((a, b) => a.start - b.start)[0];
  const base = stem(p.source) || (p.name !== "Untitled" && p.name.trim() ? p.name : stem(first?.path)) || "Lastshot_Edit";
  return base.replace(/[<>:"/\\|?*]+/g, "_").slice(0, 80);
}

/** The first overlay lane (where new captions and objects go first). */
export const overlayTrackId = (p: EdProject): string | null => tracksOf(p.tl, "overlay")[0]?.id ?? null;
