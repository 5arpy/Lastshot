/**
 * "12 s left" for a job that reports progress 0..1.
 *
 * The old estimate was elapsed x (1 - p) / p: wrong at the start (the first
 * frames are not typical), jumping with every progress step, and it counted
 * from when the job was asked, not from when it really began. This one:
 *  - waits a short warm-up (3 s and 2 % of the work) before it says anything;
 *  - uses a smoothed rate (progress per second), so one slow stretch does not
 *    make the number leap;
 *  - restarts when the progress goes back (the next encode pass, or the
 *    software encoder taking over), so a second pass gets its own estimate;
 *  - counts down between progress updates, and rounds to calm steps.
 * All pure: the state is plain data (it rides along on a job to every window).
 */

export interface Eta {
  /** When this run of progress began (ms), and where it was. */
  since: number;
  p0: number;
  /** The last progress update. */
  at: number;
  p: number;
  /** Smoothed progress per second; null until two updates are far enough apart. */
  rate: number | null;
}

export const WARMUP_MS = 3000;
export const WARMUP_GAIN = 0.02;
const MIN_DT_MS = 400;
const ALPHA = 0.3;
/** Progress that goes back by more than this starts a new run (a new pass). */
const RESTART_DROP = 0.05;

/** The state after progress `p` at time `now`; `s` is the state so far (null at the start). */
export function etaUpdate(s: Eta | null, p: number, now: number): Eta {
  if (!s || p < s.p - RESTART_DROP) return { since: now, p0: p, at: now, p, rate: null };
  // No gain (or a hair of jitter), or too soon after the last sample to tell a rate: keep what we have.
  if (p <= s.p || now - s.at < MIN_DT_MS) return s;
  const inst = (p - s.p) / ((now - s.at) / 1000);
  return { ...s, at: now, p, rate: s.rate === null ? inst : ALPHA * inst + (1 - ALPHA) * s.rate };
}

/** Seconds left at `now`, or null while it is too early (or too late) to say. */
export function etaSeconds(s: Eta | null, now: number): number | null {
  if (!s || s.rate === null || s.rate <= 0 || s.p >= 1) return null;
  if (now - s.since < WARMUP_MS || s.p - s.p0 < WARMUP_GAIN) return null;
  const sinceUpdate = Math.max(0, now - s.at) / 1000;
  return Math.max(0, (1 - s.p) / s.rate - sinceUpdate);
}

/** Calm steps: single seconds under 30, then 5 s steps, then minutes. */
export function etaLabel(sec: number | null): string {
  if (sec === null) return "";
  if (sec < 1.5) return "almost done";
  if (sec < 30) return `${Math.ceil(sec)} s left`;
  if (sec < 90) return `${Math.ceil(sec / 5) * 5} s left`;
  return `${Math.ceil(sec / 60)} min left`;
}
