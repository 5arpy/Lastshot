/**
 * Synced side-by-side clips (the free 2-up): the pure model.
 *
 * Two clips share ONE transport. The master clock is clip A's time `t`; clip B
 * shows `t + offset` (offset in seconds, nudged in frames so the same moment
 * lines up: the same shot, the same ping). Everything here is arithmetic, so
 * the view is only wiring and every rule is testable.
 */
export interface Side {
  duration: number;
  fps: number;
}

export type CompareMode = "side" | "wipe" | "blend";
export const COMPARE_MODES: readonly CompareMode[] = ["side", "wipe", "blend"];

/** The frame length used for stepping and nudging: the faster clip's, so a step never skips a frame of either. */
export const frameLen = (a: Side, b: Side): number => 1 / Math.max(1, Math.max(a.fps || 30, b.fps || 30));

/** Where B is when A is at `t`. */
export const bTime = (t: number, offset: number): number => t + offset;

/**
 * The span of A-times where BOTH clips have a picture: A is at [lo, hi]. Empty
 * (hi < lo) when the offset pushes them apart so far they never overlap.
 */
export function overlap(a: Side, b: Side, offset: number): { lo: number; hi: number } {
  return { lo: Math.max(0, -offset), hi: Math.min(a.duration, b.duration - offset) };
}

/** A master time pulled into the shared span (the whole of A when they do not overlap). */
export function clampMaster(t: number, a: Side, b: Side, offset: number): number {
  const o = overlap(a, b, offset);
  if (o.hi < o.lo) return Math.min(Math.max(0, t), a.duration);
  return Math.min(Math.max(o.lo, t), o.hi);
}

/** Shift the offset by whole frames (positive: B plays later in its own clip, i.e. B is "ahead"). */
export function nudge(offset: number, frames: number, a: Side, b: Side): number {
  const o = offset + frames * frameLen(a, b);
  const lim = Math.max(a.duration, b.duration);
  return Math.round(Math.min(lim, Math.max(-lim, o)) * 1e4) / 1e4;
}

/** The offset that makes `tb` in B the same moment as `ta` in A ("this shot here = that shot there"). */
export const alignAt = (ta: number, tb: number): number => Math.round((tb - ta) * 1e4) / 1e4;

/** The offset as words ("B is 0.120 s ahead", "in sync"). Swapped sides read as the user sees them. */
export function offsetText(offset: number, frames = false, fps = 60): string {
  const v = Math.abs(offset);
  if (v < 0.0005) return "In sync";
  const amount = frames ? `${Math.round(v * fps)} frames` : `${v.toFixed(3)} s`;
  return offset > 0 ? `Right plays ${amount} later` : `Right plays ${amount} earlier`;
}

/** Swap the sides: the offset flips sign so the same moments still line up. */
export const swapOffset = (offset: number): number => (offset === 0 ? 0 : -offset);

/**
 * Whether B has drifted from where the master says it should be: only then is
 * it seeked (a seek while it is merely a few ms off stutters).
 */
export function needsResync(bNow: number, bWanted: number, playing: boolean): boolean {
  return Math.abs(bNow - bWanted) > (playing ? 0.12 : 0.02);
}

/** One step of the frame-step key: `dir` is +1/-1; the master moves one frame and is kept in the shared span. */
export function stepMaster(t: number, dir: 1 | -1, a: Side, b: Side, offset: number): number {
  return clampMaster(Math.round((t + dir * frameLen(a, b)) * 1e4) / 1e4, a, b, offset);
}

/** The picture B is shown through: how much of it a wipe at `pos` (0..1 across) or a blend at `pos` shows. */
export function wipeClip(pos: number): string {
  const p = Math.min(1, Math.max(0, pos)) * 100;
  return `inset(0 0 0 ${p}%)`;
}

/** The speeds the shared transport offers. */
export const COMPARE_SPEEDS = [0.1, 0.25, 0.5, 1, 2] as const;
