/**
 * What each drawing tool remembers (localStorage): read back with every value
 * checked for its type and range, so a hand-edited or old entry can never put
 * a number where a colour goes (or the other way round) and break picking a
 * tool. Anything that does not pass is dropped, and the tool uses its default.
 */
import { FONTS, type Style } from "./shapes";

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const num = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

/** One tool's remembered style, only the parts that are valid. */
export function cleanToolStyle(v: unknown): Partial<Style> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const r = v as Record<string, unknown>;
  const out: Partial<Style> = {};
  if (typeof r.color === "string" && HEX.test(r.color)) out.color = r.color;
  if (r.fill === null || (typeof r.fill === "string" && HEX.test(r.fill))) out.fill = r.fill as string | null;
  if (num(r.width, 1, 200)) out.width = r.width;
  if (num(r.opacity, 0.05, 1)) out.opacity = r.opacity;
  if (num(r.size, 6, 800)) out.size = r.size;
  if (typeof r.dash === "boolean") out.dash = r.dash;
  if (typeof r.font === "string" && FONTS.includes(r.font)) out.font = r.font;
  if (r.stepFmt === "1" || r.stepFmt === "A" || r.stepFmt === "i") out.stepFmt = r.stepFmt;
  if (r.head === "filled" || r.head === "open" || r.head === "dot") out.head = r.head;
  if (typeof r.double === "boolean") out.double = r.double;
  if (typeof r.dot === "boolean") out.dot = r.dot;
  if (typeof r.sketch === "boolean") out.sketch = r.sketch;
  if (typeof r.hatch === "boolean") out.hatch = r.hatch;
  if (num(r.radius, 0, 400)) out.radius = r.radius;
  if (r.line === "straight" || r.line === "curved" || r.line === "elbow") out.line = r.line;
  return out;
}

/** The whole remembered map: every tool's entry cleaned; anything else is nothing. */
export function cleanToolStyles(raw: unknown): Record<string, Partial<Style>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Partial<Style>> = {};
  for (const [tool, v] of Object.entries(raw as Record<string, unknown>)) {
    const c = cleanToolStyle(v);
    if (Object.keys(c).length) out[tool] = c;
  }
  return out;
}
