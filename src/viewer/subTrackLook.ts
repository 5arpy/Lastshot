import { parseAssHeader, type AssStyle, type Col } from "./assRender";
import type { SubStyle } from "./subStyle";

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
const hex = (c: Col) => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;

/** What a styled track's Default style really shows, in the panel's own terms (so the controls can show the truth while the file's look is on). */
export function trackLookOf(base: AssStyle): Partial<SubStyle> {
  const box = base.bs === 3;
  return {
    font: base.fn,
    color: hex(base.c1),
    bold: base.b,
    italic: base.i,
    edge: box ? "none" : base.bord > 0 ? "outline" : base.shad > 0 ? "shadow" : "none",
    edgeW: base.bord,
    edgeColor: hex(base.c3),
    bg: box,
    bgColor: hex(base.c4),
  };
}

let last: { header: string; look: Partial<SubStyle> | null } | null = null;

/** From the track's header text; null when it cannot be read. The last answer is kept (the panel asks on every redraw). */
export function trackLookFromHeader(header: string | undefined | null): Partial<SubStyle> | null {
  if (!header) return null;
  if (last && last.header === header) return last.look;
  let look: Partial<SubStyle> | null = null;
  try {
    look = trackLookOf(parseAssHeader(header).base);
  } catch {
    look = null;
  }
  last = { header, look };
  return look;
}
