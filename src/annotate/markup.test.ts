import { describe, expect, it } from "vitest";
import { DEFAULT_STYLE, DEFAULT_TAIL, type Shape, calloutGeom, calloutInk, drawnBounds, fontOf, handlePoints, hit, resize, stepLabel } from "./shapes";
import { dragBox, pickBox, dragRatio } from "../components/snipGeo";

const callout = (over: Partial<Shape> = {}): Shape => ({
  id: "c",
  kind: "callout",
  x: 100,
  y: 100,
  w: 200,
  h: 60,
  rot: 0,
  color: "#ff4d4f",
  fill: "#ffffff",
  width: 3,
  opacity: 1,
  text: "Look here",
  size: 32,
  ...over,
});

describe("step badge counting styles", () => {
  it("counts 1 2 3, A B C ... AA, i ii iii", () => {
    expect([1, 2, 3].map((n) => stepLabel(n))).toEqual(["1", "2", "3"]);
    expect([1, 2, 26, 27, 28].map((n) => stepLabel(n, "A"))).toEqual(["A", "B", "Z", "AA", "AB"]);
    expect([1, 4, 9, 14, 40].map((n) => stepLabel(n, "i"))).toEqual(["i", "iv", "ix", "xiv", "xl"]);
  });
});

describe("callout", () => {
  it("has a tail below the box by default, rooted on the bottom edge", () => {
    const g = calloutGeom(callout());
    expect(g.tail).not.toBeNull();
    expect(g.tail!.a[1]).toBe(160);
    expect(g.tail!.b[1]).toBe(160);
    expect(g.tail!.tip).toEqual([100 + DEFAULT_TAIL[0] * 200, 100 + DEFAULT_TAIL[1] * 60]);
  });
  it("roots the tail on the side nearest the tip", () => {
    expect(calloutGeom(callout({ tail: [1.5, 0.5] })).tail!.a[0]).toBe(300);
    expect(calloutGeom(callout({ tail: [-0.4, 0.5] })).tail!.a[0]).toBe(100);
    expect(calloutGeom(callout({ tail: [0.5, -0.8] })).tail!.a[1]).toBe(100);
  });
  it("has no tail when the tip is inside the box", () => {
    expect(calloutGeom(callout({ tail: [0.5, 0.5] })).tail).toBeNull();
  });
  it("is hit on the tail, has a tail handle that drags it, and counts the tail in its bounds", () => {
    const c = callout();
    expect(hit(c, [100 + 0.18 * 200, 100 + 1.4 * 60], 2)).toBe(true);
    expect(hit(c, [290, 230], 2)).toBe(false);
    const hs = handlePoints(c, 20);
    expect(hs.find((h) => h.h === "tail")!.p).toEqual([136, 187]);
    const moved = resize(c, "tail", [250, 220]);
    expect(moved.tail![0]).toBeCloseTo(0.75);
    expect(moved.tail![1]).toBeCloseTo(2);
    expect(drawnBounds(c).y + drawnBounds(c).h).toBeGreaterThan(187);
  });
  it("picks a readable text colour on any fill", () => {
    expect(calloutInk({ fill: "#ffffff" })).toBe("#111111");
    expect(calloutInk({ fill: "#222222" })).toBe("#ffffff");
    expect(calloutInk({ fill: null })).toBe("#111111");
  });
});

describe("fonts", () => {
  it("uses the picked family first, the default stack as a fallback, and the emoji font for stickers", () => {
    expect(fontOf({ size: 20, bold: true, font: "Georgia" })).toContain('"Georgia", "Segoe UI"');
    expect(fontOf({ size: 20, bold: true })).toContain('"Segoe UI"');
    expect(fontOf({ size: 20, bold: false, font: "emoji" })).toContain("Segoe UI Emoji");
    expect(fontOf({ size: 20, font: 'a"b' })).not.toContain('a"b');
  });
  it("starts with a default that survives older saved styles", () => {
    const old = { color: "#fff" } as Partial<typeof DEFAULT_STYLE>;
    const merged = { ...DEFAULT_STYLE, ...old };
    expect(merged.stepFmt).toBe("1");
    expect(merged.head).toBe("filled");
  });
});

describe("fixed-ratio snip box (Ctrl 16:9, Ctrl+Shift 4:3)", () => {
  it("maps the modifiers", () => {
    expect(dragRatio({})).toBe(false);
    expect(dragRatio({ shiftKey: true })).toBe(true);
    expect(dragRatio({ ctrlKey: true })).toBeCloseTo(16 / 9);
    expect(dragRatio({ ctrlKey: true, shiftKey: true })).toBeCloseTo(4 / 3);
  });
  it("grows the box to cover the drag at the ratio, in any direction", () => {
    expect(dragBox(0, 0, 320, 100, 16 / 9)).toEqual({ x: 0, y: 0, w: 320, h: 180 });
    expect(dragBox(0, 0, 100, 300, 16 / 9)).toEqual({ x: 0, y: 0, w: 533, h: 300 });
    expect(dragBox(500, 500, 400, 450, 4 / 3)).toEqual({ x: 400, y: 425, w: 100, h: 75 });
  });
  it("works from the centre too", () => {
    const b = pickBox(500, 400, 580, 410, 16 / 9, true);
    expect(b.w / b.h).toBeCloseTo(16 / 9, 1);
    expect(b.x + b.w / 2).toBeCloseTo(500, 0);
  });
});
