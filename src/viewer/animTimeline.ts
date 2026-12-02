/**
 * The timing of an animated picture (GIF, WebP, APNG), kept apart from the decoder so it can be tested.
 * A frame's time is its own, not 1 / fps: frames of 40 ms and 200 ms sit side by side.
 */

/** Browsers show a frame of 0 or 10 ms or less as 100 ms (old GIF tools wrote 0 for "as fast as you can"). */
export const MIN_FRAME_S = 0.011;
export const DEFAULT_FRAME_S = 0.1;

/** A frame time in seconds from the decoder's microseconds, the way browsers read it. */
export function frameSeconds(us: number | null | undefined): number {
  const s = typeof us === "number" && Number.isFinite(us) ? us / 1e6 : 0;
  return s < MIN_FRAME_S ? DEFAULT_FRAME_S : s;
}

/** Where each frame starts (seconds), and the total. */
export function startsOf(durs: readonly number[]): { starts: number[]; total: number } {
  const starts: number[] = [];
  let t = 0;
  for (const d of durs) {
    starts.push(t);
    t += d;
  }
  return { starts, total: t };
}

/** The frame on show at time `t` (the last frame at or after the end). */
export function frameAt(starts: readonly number[], total: number, t: number): number {
  const n = starts.length;
  if (n === 0) return 0;
  if (!(t > 0)) return 0;
  if (t >= total) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** A step of `n` frames from `i`, held inside the first and last frame (a video's step does not wrap). */
export function stepFrame(i: number, n: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, i + Math.trunc(n)));
}

/** Frames per second to show and to step by: the average of the whole animation. */
export function averageFps(frames: number, total: number): number {
  return total > 0 && frames > 0 ? frames / total : 10;
}

/**
 * Is this file possibly animated? Read from its first bytes, so a still PNG or WebP (almost every
 * screenshot) never goes to the decoder. A GIF always goes (frame count is known only by decoding it).
 */
export function mayAnimate(head: Uint8Array, ext: string): boolean {
  const e = ext.toLowerCase();
  const at = (i: number) => head[i] ?? 0;
  const ascii = (from: number, len: number) => String.fromCharCode(...Array.from(head.subarray(from, from + len)));
  if (e === "gif") return ascii(0, 3) === "GIF";
  if (e === "webp") {
    if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WEBP") return false;
    // The extended header (VP8X) carries a flag for animation (bit 1); old animated files without it are not made.
    return ascii(12, 4) === "VP8X" && (at(20) & 0x02) !== 0;
  }
  if (e === "png") {
    // An animation control chunk (acTL) comes before the first image data chunk (IDAT).
    if (head.length < 8 || at(0) !== 0x89 || ascii(1, 3) !== "PNG") return false;
    let p = 8;
    while (p + 8 <= head.length) {
      const len = ((at(p) << 24) | (at(p + 1) << 16) | (at(p + 2) << 8) | at(p + 3)) >>> 0;
      const kind = ascii(p + 4, 4);
      if (kind === "acTL") return true;
      if (kind === "IDAT" || kind === "IEND") return false;
      p += 12 + len;
    }
    return false;
  }
  if (e === "avif") return ascii(4, 4) === "ftyp" && ascii(8, 12).includes("avis");
  return false;
}
