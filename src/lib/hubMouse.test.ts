import { describe, expect, it, vi } from "vitest";

vi.mock("./bridge", () => ({ lastshot: {}, isTauri: () => false }));

import { areasOf, capDrop, capUse, sliderValue, stepValue, type CapUser } from "./hubMouse";

describe("the live hub's slider (driven by the hub's own mouse)", () => {
  it("follows the mouse across its width, on its steps", () => {
    // The opacity slider: 40-100 %, 100 px wide at x 10.
    expect(sliderValue(10, 100, 40, 100, 1, 10)).toBe(40);
    expect(sliderValue(10, 100, 40, 100, 1, 110)).toBe(100);
    expect(sliderValue(10, 100, 40, 100, 1, 60)).toBe(70);
    expect(sliderValue(10, 100, 0, 100, 10, 63)).toBe(50);
  });
  it("stays in range when the drag leaves it, and copes with no width or step", () => {
    expect(sliderValue(10, 100, 40, 100, 1, -500)).toBe(40);
    expect(sliderValue(10, 100, 40, 100, 1, 5000)).toBe(100);
    expect(sliderValue(10, 0, 40, 100, 1, 50)).toBe(40);
    expect(sliderValue(10, 100, 0, 100, 0, 35)).toBe(25);
  });
});

describe("the wheel on a field", () => {
  it("steps up and down, kept in range", () => {
    expect(stepValue(50, 40, 100, 1, true)).toBe(51);
    expect(stepValue(50, 40, 100, 5, false)).toBe(45);
    expect(stepValue(100, 40, 100, 1, true)).toBe(100);
    expect(stepValue(40, 40, 100, 1, false)).toBe(40);
    expect(stepValue(3, -Infinity, Infinity, 0, true)).toBe(4);
  });
});

describe("where the live hub is (presses there never reach the game)", () => {
  const r = (left: number, top: number, w: number, h: number) => ({ left, top, right: left + w, bottom: top + h });
  it("takes each box in physical pixels, with its resize edges, and skips empty ones", () => {
    expect(areasOf([r(16, 64, 300, 200), r(500, 12, 400, 44), r(0, 0, 0, 0), r(100, 300, 190, 40)], 1.5, 6)).toEqual([
      [15, 87, 483, 405],
      [741, 9, 1359, 93],
      [141, 441, 444, 519],
    ]);
  });
  it("is empty with nothing of the hub on screen (every press is the game's)", () => {
    expect(areasOf([], 1)).toEqual([]);
  });
});

describe("pointer capture shared by two hub mice (the live hub and the snip layer)", () => {
  const user = () => {
    let c: Element | null = null;
    const u: CapUser = { set: (el) => void (c = el), release: (el) => void (c === el && (c = null)), has: (el) => c === el };
    return u;
  };
  it("restores the browser's own functions only when the last one stops, in any order", () => {
    // The node test environment has no DOM: a minimal Element stands in.
    const g = globalThis as { Element?: unknown };
    const had = g.Element;
    class FakeElement {
      setPointerCapture(_id: number) {}
      releasePointerCapture(_id: number) {}
      hasPointerCapture(_id: number) {
        return false;
      }
    }
    g.Element = had ?? FakeElement;
    try {
      const E = g.Element as typeof FakeElement;
      const orig = E.prototype.setPointerCapture;
      const a = user();
      const b = user();
      capUse(a);
      capUse(b);
      const el = new E() as unknown as Element;
      el.setPointerCapture(1);
      expect(b.has(el)).toBe(true);
      expect(a.has(el)).toBe(false);
      // The first one stops first (not the reverse order).
      capDrop(a);
      expect(E.prototype.setPointerCapture).not.toBe(orig);
      capDrop(b);
      expect(E.prototype.setPointerCapture).toBe(orig);
    } finally {
      g.Element = had;
    }
  });
});
