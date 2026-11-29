/** The one place video times are written. `clock` is m:ss (h:mm:ss from an
 *  hour); `clockMs` adds three digits of milliseconds (m:ss.mmm). */

function parts(t: number): { h: number; m: number; s: number; ms: number } {
  const total = Number.isFinite(t) && t > 0 ? Math.round(t * 1000) : 0;
  return { h: Math.floor(total / 3_600_000), m: Math.floor(total / 60_000) % 60, s: Math.floor(total / 1000) % 60, ms: total % 1000 };
}

const two = (n: number) => String(n).padStart(2, "0");

export function clock(t: number): string {
  // Whole seconds are floored: 59.9996 reads 0:59, never 1:00 next to a 0:59.
  const f = Number.isFinite(t) && t > 0 ? Math.floor(t + 1e-9) : 0;
  const h = Math.floor(f / 3600);
  const m = Math.floor(f / 60) % 60;
  const s = f % 60;
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${Math.floor(f / 60)}:${two(s)}`;
}

export function clockMs(t: number): string {
  const { h, m, s, ms } = parts(t);
  const tail = `${two(s)}.${String(ms).padStart(3, "0")}`;
  return h > 0 ? `${h}:${two(m)}:${tail}` : `${m}:${tail}`;
}

/**
 * A typed time to seconds: "83", "1:23", "1:02:03", "1:23.5", "+10" / "-5"
 * (relative to `now`). Null when it is not a time.
 */
export function parseClock(text: string, now = 0): number | null {
  const s = text.trim().replace(",", ".");
  const rel = /^([+-])\s*(.+)$/.exec(s);
  const body = rel ? rel[2] : s;
  if (!/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(body)) return null;
  const parts = body.split(":").map(Number);
  const t = parts.reduce((acc, p) => acc * 60 + p, 0);
  if (!Number.isFinite(t)) return null;
  return rel ? Math.max(0, now + (rel[1] === "-" ? -t : t)) : t;
}
