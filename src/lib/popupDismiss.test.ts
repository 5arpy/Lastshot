import { describe, expect, it } from "vitest";
import { fitOffsets, sameOpener } from "./popupDismiss";

describe("popup placement", () => {
  const box = (left: number, top: number, w: number, h: number) => ({ left, top, right: left + w, bottom: top + h });
  it("moves a menu that hangs over the right and bottom edges back inside", () => {
    expect(fitOffsets(box(900, 700, 200, 150), 1000, 800)).toEqual({ dx: -106, dy: -56, maxH: null });
  });
  it("moves one that starts outside the left or top edge", () => {
    expect(fitOffsets(box(-20, -5, 100, 100), 1000, 800)).toMatchObject({ dx: 26, dy: 11 });
  });
  it("leaves one that fits alone", () => {
    expect(fitOffsets(box(100, 100, 200, 200), 1000, 800)).toEqual({ dx: 0, dy: 0, maxH: null });
  });
  it("caps one taller than the window so it scrolls", () => {
    const f = fitOffsets(box(10, 300, 200, 900), 1000, 800);
    expect(f.maxH).toBe(788);
    expect(f.dy).toBe(6 - 300);
  });
});

describe("second click closes", () => {
  const el = (name: string, parent?: any, interactive = false): any => {
    const o: any = { name, parent, contains: (n: any) => { for (let x = n; x; x = x.parent) if (x === o) return true; return false; } };
    o.closest = () => { for (let x: any = o; x; x = x.parent) if (x.interactive) return x; return null; };
    o.interactive = interactive;
    return o;
  };
  it("the button that opened the menu, or something inside it, is the same opener", () => {
    const btn = el("btn", undefined, true);
    const icon = el("svg", btn);
    expect(sameOpener(btn, icon)).toBe(true);
    expect(sameOpener(icon, btn)).toBe(true);
  });
  it("another button or empty space is not", () => {
    const a = el("a", undefined, true);
    const b = el("b", undefined, true);
    expect(sameOpener(a, b)).toBe(false);
    expect(sameOpener(a, el("empty"))).toBe(false);
    expect(sameOpener(null, a)).toBe(false);
  });
});
