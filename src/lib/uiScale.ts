/** The interface sizes: the keys step through them and Settings lists the same ones. */
export const UI_SCALE_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/** The stored scale as a Settings choice value (the nearest step, so a size set by key is shown, never blank). */
export function uiScaleShown(v: number | undefined): number {
  const cur = v ?? 1;
  return UI_SCALE_STEPS.reduce((best, s) => (Math.abs(s - cur) < Math.abs(best - cur) ? s : best), 1);
}
