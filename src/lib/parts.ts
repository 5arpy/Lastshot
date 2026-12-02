/**
 * Export a part from markers: the moments marked while recording (seconds) cut a clip into parts.
 * Cuts too close to each other or to the ends are dropped, so no part is shorter than `min`.
 */
export function partCuts(markers: readonly number[], duration: number, min = 1): number[] {
  const out: number[] = [];
  let last = 0;
  for (const m of [...markers].filter(Number.isFinite).sort((a, b) => a - b)) {
    if (m - last >= min && duration - m >= min) {
      out.push(Math.round(m * 1000) / 1000);
      last = m;
    }
  }
  return out;
}

/** The parts the cuts make: each from one cut to the next (the first from 0, the last to the end). */
export function partRanges(cuts: readonly number[], duration: number): { start: number; end: number }[] {
  const edges = [0, ...cuts, duration];
  return edges.slice(0, -1).map((start, i) => ({ start, end: edges[i + 1] }));
}
