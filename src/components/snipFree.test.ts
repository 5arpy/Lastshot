import { describe, expect, it } from "vitest";
import { addPoint, area2, clampPts, inside, outlineBox, sameBox, usableOutline, type Pt } from "./snipFree";

const tri: Pt[] = [[10, 10], [110, 20], [50, 90]];

describe("freeform snip outline", () => {
  it("keeps the points apart (no 1 px noise)", () => {
    let p: Pt[] = [];
    for (const q of [[0, 0], [1, 0], [3, 0], [3.5, 0.5], [8, 0]] as Pt[]) p = addPoint(p, q);
    expect(p).toEqual([[0, 0], [3, 0], [8, 0]]);
  });
  it("boxes the outline on whole pixels", () => {
    expect(outlineBox(tri)).toEqual({ x: 10, y: 10, w: 100, h: 80 });
    expect(outlineBox([[2.4, 3.6]])).toEqual({ x: 2, y: 3, w: 1, h: 1 });
    expect(outlineBox([])).toBeNull();
  });
  it("tells a shape from a scribble or a click", () => {
    expect(usableOutline(tri)).toBe(true);
    expect(usableOutline([[0, 0], [50, 0]])).toBe(false);
    expect(usableOutline([[0, 0], [50, 0], [100, 0]])).toBe(false); // a flat line
    expect(usableOutline([[0, 0], [3, 0], [3, 3]])).toBe(false); // too small
    expect(area2([[0, 0], [10, 0], [10, 10], [0, 10]])).toBe(200);
  });
  it("a figure-eight is a shape, and points stay in the picture", () => {
    const eight: Pt[] = [[0, 0], [40, 40], [40, 0], [0, 40]];
    expect(usableOutline(eight)).toBe(true);
    expect(clampPts([[-5, 3], [900, 700]], 800, 600)).toEqual([[0, 3], [800, 600]]);
  });
  it("is inside the outline only inside it, even when it is concave", () => {
    expect(inside(tri, 50, 40)).toBe(true);
    expect(inside(tri, 10, 80)).toBe(false);
    const u: Pt[] = [[0, 0], [30, 0], [30, 30], [20, 30], [20, 10], [10, 10], [10, 30], [0, 30]];
    expect(inside(u, 5, 20)).toBe(true);
    expect(inside(u, 15, 20)).toBe(false); // the notch
  });
  it("the cut-out only applies to the box it was drawn for", () => {
    const b = outlineBox(tri)!;
    expect(sameBox(b, { ...b })).toBe(true);
    expect(sameBox(b, { ...b, x: b.x + 1 })).toBe(false);
  });
});
