/**
 * The optional end card: a second or two of text after the last picture
 * ("Made with Lastshot"), off unless the user turns it on in Export. It is an
 * ordinary caption-style text object placed after the end of what is exported,
 * so the preview-less export renders it like any text and nothing else changes.
 */
import { type EdProject, clipToRange, exportRange, outputSize } from "./project";
import { type Measure, captionItem, placeCaptions } from "./captions";

export interface EndCard {
  on: boolean;
  text: string;
  seconds: number;
}

export const DEFAULT_END_CARD: EndCard = { on: false, text: "Made with Lastshot", seconds: 2 };
const KEY = "lastshot.export.endcard";

export function loadEndCard(): EndCard {
  try {
    const o = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<EndCard> | null;
    return cleanEndCard({ ...DEFAULT_END_CARD, ...(o ?? {}) });
  } catch {
    return DEFAULT_END_CARD;
  }
}
export function saveEndCard(c: EndCard): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(cleanEndCard(c)));
  } catch {
    /* no storage */
  }
}

export function cleanEndCard(c: EndCard): EndCard {
  const text = String(c.text ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const seconds = Number.isFinite(c.seconds) ? Math.min(6, Math.max(0.5, c.seconds)) : 2;
  return { on: c.on === true, text: text || DEFAULT_END_CARD.text, seconds: Math.round(seconds * 10) / 10 };
}

/**
 * The project with the end card added after the exported range (the out point moves to include
 * it, so the export covers it). The card is the Captions' "box" look, big and centred.
 */
export function withEndCard(p: EdProject, card: EndCard, measure?: Measure): EdProject {
  const c = cleanEndCard(card);
  if (!c.on) return p;
  const r = exportRange(p);
  const ranged = p.tl.inPoint != null || p.tl.outPoint != null;
  // A marked part: only that part is kept (moved to start at 0), so the card follows what is exported, never the clip beyond the out point.
  const base: EdProject = ranged ? { ...p, tl: { ...p.tl, items: clipToRange(p.tl.items, r), inPoint: null, outPoint: null } } : p;
  const at = ranged ? r.end - r.start : r.end;
  const frame = outputSize(base);
  const item = captionItem({ start: at, end: at + c.seconds, text: c.text }, { style: "box", pos: "middle", scale: 1.5 }, frame, "", measure);
  return placeCaptions(base, [{ ...item, name: "End card", caption: undefined }]).p;
}
