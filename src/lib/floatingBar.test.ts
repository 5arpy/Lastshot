import { beforeEach, describe, expect, it } from "vitest";
import { FLOAT_DEFAULT, floatDrag, floatPlace, loadFloat, overlaps, saveFloat } from "./floatingBar";

const work = { w: 1920, h: 1080 };
const bar = { w: 800, h: 48 };

describe("floating bar rules", () => {
  beforeEach(() => {
    // This runner has no browser storage: a small stand-in.
    const m = new Map<string, string>();
    (globalThis as unknown as { localStorage: Storage }).localStorage = {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    } as Storage;
  });

  it("sits centred at the top by default and always whole on the screen", () => {
    expect(floatPlace(FLOAT_DEFAULT, bar, work)).toEqual({ x: 560, y: 16 });
    // A remembered place from a bigger screen is pulled back in.
    expect(floatPlace({ ...FLOAT_DEFAULT, at: { x: 5000, y: 5000 } }, bar, work)).toEqual({ x: 1120, y: 1032 });
    expect(floatPlace({ ...FLOAT_DEFAULT, at: { x: -50, y: -9 } }, bar, work)).toEqual({ x: 0, y: 0 });
    // A bar wider than the screen never gets a negative place.
    expect(floatPlace(FLOAT_DEFAULT, { w: 2200, h: 48 }, work).x).toBe(0);
  });

  it("a drag snaps to the edges and the middle, and stays on the screen", () => {
    const start = { x: 560, y: 16 };
    expect(floatDrag(start, -555, -12, bar, work)).toEqual({ x: 5 - 5, y: 4 - 4 });
    expect(floatDrag(start, 4, 300, bar, work).x).toBe(560);
    expect(floatDrag(start, 2000, 2000, bar, work)).toEqual({ x: 1120, y: 1032 });
  });

  it("remembers per monitor, and forgets nothing it was asked to keep", () => {
    const a = "0,0,1920x1080";
    const b = "1920,0,2560x1440";
    saveFloat("snip-bar", a, { at: { x: 40, y: 300 }, collapsed: true, locked: true });
    expect(loadFloat("snip-bar", a)).toEqual({ at: { x: 40, y: 300 }, collapsed: true, locked: true });
    expect(loadFloat("snip-bar", b)).toEqual(FLOAT_DEFAULT);
    // Back to the defaults removes the entry.
    saveFloat("snip-bar", a, FLOAT_DEFAULT);
    expect(loadFloat("snip-bar", a)).toEqual(FLOAT_DEFAULT);
  });

  it("knows when the bar sits over the area being captured", () => {
    const area = { x: 500, y: 0, w: 600, h: 400 };
    expect(overlaps({ x: 560, y: 16, w: 800, h: 48 }, area)).toBe(true);
    expect(overlaps({ x: 560, y: 450, w: 800, h: 48 }, area)).toBe(false);
  });
});
