// Place, size and snapping of the hub's widgets (pure, so the rules have tests).

export type Rect = { x: number; y: number; w: number; h: number };

/** Which screen a layout belongs to: widgets are remembered per monitor (place and size differ by screen). */
export const monitorKey = (work: Rect) => `${Math.round(work.x)},${Math.round(work.y)},${Math.round(work.w)}x${Math.round(work.h)}`;

/**
 * Snaps a moved widget to the screen's edges and to the other widgets' edges
 * (Game Bar, Windows snap): its left/right to their right/left or the same
 * edge, its top/bottom likewise, within `lim` px. `screen` is the work area
 * (0, 0, w, h); positions are relative to it.
 */
export function snapWidget(r: Rect, others: Rect[], screen: { w: number; h: number }, lim = 10): { x: number; y: number } {
  const xs: number[] = [0, screen.w - r.w];
  const ys: number[] = [0, screen.h - r.h];
  for (const o of others) {
    xs.push(o.x + o.w, o.x - r.w, o.x, o.x + o.w - r.w);
    ys.push(o.y + o.h, o.y - r.h, o.y, o.y + o.h - r.h);
  }
  const near = (v: number, cands: number[]) => {
    let best = v;
    let d = lim + 1;
    for (const c of cands) if (Math.abs(c - v) < d) ((d = Math.abs(c - v)), (best = c));
    return d <= lim ? best : v;
  };
  return { x: Math.round(near(r.x, xs)), y: Math.round(near(r.y, ys)) };
}
