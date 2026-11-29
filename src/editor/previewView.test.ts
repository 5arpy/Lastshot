import { describe, expect, it } from "vitest";
import { FIT, dragFactor, isFit, layout, percentOf, zoomAround, zoomToPercent } from "./previewView";

const area = { w: 1000, h: 600 };
const W = 1920;
const H = 1080;

describe("editor picture zoom", () => {
  it("fits the picture with a margin and centres it", () => {
    const L = layout(area, W, H, FIT);
    expect(L.dw).toBeCloseTo(976 * 1, 0);
    expect(L.ox).toBeCloseTo(12, 0);
    expect(L.oy + L.dh / 2).toBeCloseTo(300, 5);
  });
  it("zooms around the press point (that picture point stays put)", () => {
    const at = { x: 700, y: 200 };
    const before = layout(area, W, H, FIT);
    const px = (at.x - before.ox) / before.scale;
    const py = (at.y - before.oy) / before.scale;
    const v = zoomAround(area, W, H, FIT, at, 3);
    const after = layout(area, W, H, v);
    expect(after.ox + px * after.scale).toBeCloseTo(at.x, 6);
    expect(after.oy + py * after.scale).toBeCloseTo(at.y, 6);
    expect(v.zoom).toBeCloseTo(3);
  });
  it("snaps back to fit and clamps", () => {
    const v = zoomAround(area, W, H, FIT, { x: 500, y: 300 }, 2);
    expect(isFit(zoomAround(area, W, H, v, { x: 500, y: 300 }, 0.5))).toBe(true);
    expect(zoomAround(area, W, H, FIT, { x: 0, y: 0 }, 1e6).zoom).toBe(64);
    expect(zoomAround(area, W, H, FIT, { x: 0, y: 0 }, 1e-6).zoom).toBe(0.25);
  });
  it("sets an exact percent and reads it back", () => {
    const v = zoomToPercent(area, W, H, FIT, 100);
    expect(percentOf(area, W, H, v)).toBe(100);
    expect(dragFactor(50, 50)).toBeGreaterThan(1);
    expect(dragFactor(-50, 0)).toBeLessThan(1);
  });
});
