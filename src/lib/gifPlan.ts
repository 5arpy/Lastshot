/**
 * What a GIF will be, said before it is made: frames, size on the page, about
 * how big. Pure (the dialog, the tests and the encoder loop agree).
 *
 * GIF is wasteful (256 colours, one frame after another), so the size is
 * mostly a matter of width and frame rate. The estimate is deliberately on the
 * heavy side (busy game footage); the encoder measures the real file and the
 * dialog steps down once if it is still over the limit.
 */
import { MB } from "./format";

export const GIF_WIDTHS = [320, 480, 640, 800] as const;
export const GIF_FPS = [10, 15, 20, 24] as const;
/** Longest GIF the dialog makes (a GIF over this is a video; use Export). */
export const GIF_MAX_SECONDS = 30;
/** Most frames held at once (15-bit each). */
export const GIF_MAX_FRAMES = 450;
/** The page's memory for the stored frames, bytes. */
export const GIF_MAX_MEMORY = 120e6;

/** Bytes per pixel per frame after the changed-box trick: busy footage (game) vs calm. */
export const GIF_BPP_BUSY = 0.28;

export interface GifSpec {
  seconds: number;
  srcW: number;
  srcH: number;
  /** Output width (never above the source's). */
  width: number;
  fps: number;
}

export interface GifPlan {
  width: number;
  height: number;
  fps: number;
  frames: number;
  /** About how big, bytes (heavy side). */
  bytes: number;
  /** Held in memory while it is made, bytes. */
  memory: number;
  /** Over a hard cap (length, frames, memory): the dialog says why. */
  problem: string | null;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function planGif(s: GifSpec): GifPlan {
  const width = even(Math.min(s.width, Math.max(2, s.srcW)));
  const height = even((width * Math.max(2, s.srcH)) / Math.max(2, s.srcW));
  const fps = Math.max(1, Math.min(60, s.fps));
  const frames = Math.max(1, Math.round(s.seconds * fps));
  const bytes = frames * width * height * GIF_BPP_BUSY;
  const memory = frames * width * height * 2;
  let problem: string | null = null;
  if (s.seconds > GIF_MAX_SECONDS) problem = `A GIF this long gets huge: ${GIF_MAX_SECONDS} s at most. Use Export for a video.`;
  else if (frames > GIF_MAX_FRAMES) problem = `That is ${frames} frames; ${GIF_MAX_FRAMES} at most. Shorten it or lower the frame rate.`;
  else if (memory > GIF_MAX_MEMORY) problem = "That needs too much memory at this size: pick a smaller width.";
  return { width, height, fps, frames, bytes, memory, problem };
}

/**
 * The best settings that fit `maxBytes`: the widest, then the highest rate, of
 * the offered choices. Nothing fits: the smallest choice, with `fits` false and
 * how many seconds of it would fit.
 */
export function fitGif(base: Omit<GifSpec, "width" | "fps">, maxBytes: number, widthCap = 800): { spec: GifSpec; plan: GifPlan; fits: boolean; fitSeconds: number } {
  const widths = GIF_WIDTHS.filter((w) => w <= widthCap && w <= Math.max(GIF_WIDTHS[0], base.srcW)).reverse();
  if (!widths.length) widths.push(GIF_WIDTHS[0]);
  // The widest picture that fits, at the smoothest rate that fits it (width shows more than rate).
  for (const w of widths) {
    for (const f of [20, 15, 10]) {
      const spec = { ...base, width: w, fps: f };
      const plan = planGif(spec);
      if (!plan.problem && plan.bytes <= maxBytes) return { spec, plan, fits: true, fitSeconds: base.seconds };
    }
  }
  const spec = { ...base, width: GIF_WIDTHS[0], fps: GIF_FPS[0] };
  const perSecond = planGif({ ...spec, seconds: 1 }).bytes;
  return { spec, plan: planGif(spec), fits: false, fitSeconds: Math.max(0, Math.floor(maxBytes / perSecond)) };
}

/** The next smaller settings after a result that came out over the limit (width first, then rate); null at the floor. */
export function stepDown(spec: GifSpec): GifSpec | null {
  const w = [...GIF_WIDTHS].reverse().find((x) => x < spec.width);
  if (w) return { ...spec, width: w };
  const f = [...GIF_FPS].reverse().find((x) => x < spec.fps);
  return f ? { ...spec, fps: f } : null;
}

/** "480×270 · 15 fps · 60 frames · about 8 MB". */
export function gifLine(p: GifPlan): string {
  const mb = p.bytes / MB;
  return `${p.width}×${p.height} · ${p.fps} fps · ${p.frames} frames · about ${mb >= 10 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, "")} MB`;
}
