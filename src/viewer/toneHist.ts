/** A picture's tone histogram (the numbers; Histogram.tsx draws them). */

export interface Hist {
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  /** Luminance (Rec. 709 weights on the 8-bit values). */
  l: Uint32Array;
  pixels: number;
  /** Share of pixels at the very bottom (0 to 2 of 255) and the very top (253 to 255), 0 to 1, by luminance. */
  blacks: number;
  whites: number;
  /** Mean luminance, 0 to 255. */
  mean: number;
}

/** The histogram of RGBA bytes (a canvas's pixels). Transparent pixels are left out. */
export function histogramOf(data: ArrayLike<number>): Hist {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const l = new Uint32Array(256);
  let n = 0;
  let sum = 0;
  let lo = 0;
  let hi = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3] < 8) continue;
    const R = data[i];
    const G = data[i + 1];
    const B = data[i + 2];
    const Y = Math.round(0.2126 * R + 0.7152 * G + 0.0722 * B);
    r[R]++;
    g[G]++;
    b[B]++;
    l[Y]++;
    sum += Y;
    if (Y <= 2) lo++;
    if (Y >= 253) hi++;
    n++;
  }
  return { r, g, b, l, pixels: n, blacks: n ? lo / n : 0, whites: n ? hi / n : 0, mean: n ? sum / n : 0 };
}

/**
 * A bin's bar height 0 to 1. Linear is scaled to the second-tallest bin (a spike at pure black or white
 * would flatten everything else); log keeps small amounts visible.
 */
export function barHeights(counts: Uint32Array, log: boolean): number[] {
  let top = 0;
  let second = 0;
  for (const c of counts) {
    if (c > top) {
      second = top;
      top = c;
    } else if (c > second) second = c;
  }
  const ref = log ? top : Math.max(second, top * 0.15, 1);
  if (ref <= 0) return Array.from(counts, () => 0);
  return Array.from(counts, (c) => (log ? Math.log1p(c) / Math.log1p(ref) : Math.min(1, c / ref)));
}

/** "Blacks 3 %  Whites 0.4 %": where tones are crushed or blown (nothing when under a tenth of a percent). */
export function clipText(h: Hist): string {
  const pct = (v: number) => (v >= 0.1 ? `${Math.round(v * 100)} %` : `${(Math.round(v * 1000) / 10).toString()} %`);
  const out: string[] = [];
  if (h.blacks >= 0.001) out.push(`Crushed blacks ${pct(h.blacks)}`);
  if (h.whites >= 0.001) out.push(`Blown whites ${pct(h.whites)}`);
  return out.join(" · ") || "No clipping";
}

/** The size to read a source at: the long side at most `max` (a histogram of 1080p needs no more than a thumbnail). */
export function sampleSize(w: number, h: number, max = 192): { w: number; h: number } {
  if (!(w > 0 && h > 0)) return { w: 0, h: 0 };
  const k = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}
