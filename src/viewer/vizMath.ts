/** The numbers behind the visualizer (kept apart from the canvas so they can be tested). */

export const VIZ_STYLES = ["off", "bars", "wave", "circle"] as const;
export type VizStyle = (typeof VIZ_STYLES)[number];

/** The next style in the round: off, bars, wave, circle. */
export function nextViz(v: VizStyle): VizStyle {
  return VIZ_STYLES[(VIZ_STYLES.indexOf(v) + 1) % VIZ_STYLES.length];
}

export const VIZ_NAMES: Record<VizStyle, string> = { off: "No animation", bars: "Bars", wave: "Waveform line", circle: "Circle" };

/**
 * `n` bar levels (0 to 1) from an analyser's byte spectrum, spaced like hearing (log from 40 Hz to 16 kHz),
 * each the loudest bin of its band, so a bass line and a hi-hat are as easy to see as a vocal.
 */
export function barLevels(freq: ArrayLike<number>, n: number, sampleRate: number, fftSize: number): number[] {
  const out: number[] = [];
  const bins = freq.length;
  const binHz = sampleRate / fftSize;
  const lo = 40;
  const hi = Math.min(16000, sampleRate / 2);
  for (let i = 0; i < n; i++) {
    const f0 = lo * Math.pow(hi / lo, i / n);
    const f1 = lo * Math.pow(hi / lo, (i + 1) / n);
    const a = Math.max(0, Math.min(bins - 1, Math.floor(f0 / binHz)));
    const b = Math.max(a, Math.min(bins - 1, Math.ceil(f1 / binHz) - 1));
    let m = 0;
    for (let k = a; k <= b; k++) m = Math.max(m, freq[k] ?? 0);
    // A gentle lift for the highs, which carry less energy in music.
    const tilt = 1 + (i / Math.max(1, n - 1)) * 0.25;
    out.push(Math.min(1, (m / 255) * tilt));
  }
  return out;
}

/** Levels that fall slowly (a peak lingers a moment) instead of flickering. */
export function smooth(prev: number[], next: number[], fall = 0.86): number[] {
  return next.map((v, i) => Math.max(v, (prev[i] ?? 0) * fall));
}

/** Is there anything to draw (a silent file draws a flat line, not nothing)? */
export const loudest = (levels: number[]): number => levels.reduce((m, v) => Math.max(m, v), 0);
