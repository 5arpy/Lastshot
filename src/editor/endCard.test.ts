import { describe, expect, it } from "vitest";
import { DEFAULT_END_CARD, cleanEndCard, withEndCard } from "./endCard";
import { type EdItem, exportRange, mainTrack, newProject } from "./project";

const measure = (t: string, size: number) => t.length * size * 0.5;
function project(outPoint?: number) {
  const p = newProject();
  const v = mainTrack(p.tl)!;
  p.tl = { ...p.tl, outPoint: outPoint ?? null, items: [{ id: "a", track: v, kind: "video", name: "c", path: "C:/a.mp4", start: 0, duration: 10, srcIn: 0, srcDuration: 30, width: 1920, height: 1080, fps: 60, hasAudio: true } as EdItem] } as typeof p.tl;
  return p;
}

describe("end card", () => {
  it("does nothing when off", () => {
    const p = project();
    expect(withEndCard(p, DEFAULT_END_CARD, measure)).toBe(p);
  });
  it("adds text after the last picture and extends the export by its length", () => {
    const out = withEndCard(project(), { on: true, text: "Made with Lastshot", seconds: 2 }, measure);
    const card = out.tl.items.find((i) => i.name === "End card")!;
    expect(card.start).toBeCloseTo(10);
    expect(card.duration).toBeCloseTo(2);
    expect(exportRange(out).end).toBeCloseTo(12);
  });
  it("a marked range gets the card after the out point", () => {
    const out = withEndCard(project(6), { on: true, text: "gg", seconds: 1.5 }, measure);
    expect(out.tl.items.find((i) => i.name === "End card")!.start).toBeCloseTo(6);
    expect(out.tl.items.find((i) => i.kind === "video")!.duration).toBeCloseTo(6);
    expect(exportRange(out).end).toBeCloseTo(7.5);
  });
  it("cleans the words and the length", () => {
    expect(cleanEndCard({ on: true, text: "   ", seconds: 99 })).toEqual({ on: true, text: "Made with Lastshot", seconds: 6 });
  });
});
