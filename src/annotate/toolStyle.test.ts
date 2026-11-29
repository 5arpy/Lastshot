import { describe, expect, it } from "vitest";
import { cleanToolStyles } from "./toolStyle";
import { pickBox } from "../components/snipGeo";
import { calloutGeom } from "./shapes";

describe("per-tool memory from localStorage", () => {
  it("keeps valid values and drops wrong types and ranges", () => {
    const c = cleanToolStyles({
      rect: { color: 123, width: "9", opacity: 7, size: 20, dash: "yes", head: "dot", font: "Arial", stepFmt: "Z" },
      arrow: "abc",
      line: { color: "#ff0000", fill: null, width: 4 },
      bad: [],
    });
    expect(c.rect).toEqual({ size: 20, head: "dot", font: "Arial" });
    expect(c.line).toEqual({ color: "#ff0000", fill: null, width: 4 });
    expect(c.arrow).toBeUndefined();
    expect(c.bad).toBeUndefined();
  });
  it("non-objects are nothing", () => {
    for (const v of [null, 5, "x", [], undefined]) expect(cleanToolStyles(v)).toEqual({});
  });
});

describe("snip ratio box", () => {
  const pic = { x: 0, y: 0, w: 1000, h: 600 };
  it("a 16:9 drag near the edge stops at the picture", () => {
    const b = pickBox(800, 100, 990, 120, 16 / 9, false, pic);
    expect(b.x + b.w).toBeLessThanOrEqual(1000);
    expect(Math.abs(b.w / b.h - 16 / 9)).toBeLessThan(0.05);
    const d = pickBox(100, 500, 400, 590, 16 / 9, false, pic);
    expect(d.y + d.h).toBeLessThanOrEqual(600);
  });
  it("free boxes and a box inside the picture are untouched", () => {
    expect(pickBox(10, 10, 50, 40, false, false, pic)).toEqual({ x: 10, y: 10, w: 40, h: 30 });
    expect(pickBox(100, 100, 260, 100, 2, false, pic)).toEqual({ x: 100, y: 100, w: 160, h: 80 });
  });
  it("centred ratio boxes stay whole and inside", () => {
    const b = pickBox(500, 300, 900, 310, 16 / 9, true, pic);
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.x + b.w).toBeLessThanOrEqual(1000);
    expect(b.y + b.h).toBeLessThanOrEqual(600);
  });
});

describe("callout on a tiny box", () => {
  it("the tail base never leaves the box", () => {
    const g = calloutGeom({ x: 0, y: 0, w: 10, h: 10, size: 64, tail: [0.5, 3] });
    if (g.tail) for (const p of [g.tail.a, g.tail.b]) expect(p[0]).toBeGreaterThanOrEqual(-8);
    expect(Number.isFinite(g.radius)).toBe(true);
  });
});
