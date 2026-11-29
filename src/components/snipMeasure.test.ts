import { describe, expect, it } from "vitest";
import { lineText, runIn, snapLine, spacingAt, spacingText } from "./snipMeasure";

/** A 20 x 10 white picture with a grey box at x 5..14, y 2..6 (inclusive). */
function picture(): Uint8ClampedArray {
  const w = 20;
  const h = 10;
  const d = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 2; y <= 6; y++)
    for (let x = 5; x <= 14; x++) {
      const i = (y * w + x) * 4;
      d[i] = d[i + 1] = d[i + 2] = 128;
    }
  return d;
}

describe("the snip's pixel ruler", () => {
  it("measures a box from inside it, edge to edge", () => {
    const s = spacingAt(picture(), 20, 10, 8, 4, 0)!;
    expect(s).toEqual({ left: 5, right: 14, top: 2, bottom: 6 });
    expect(spacingText(s)).toBe("10 × 5 px");
  });
  it("runs to the picture's border on a plain background", () => {
    expect(spacingAt(picture(), 20, 10, 1, 1, 0)).toEqual({ left: 0, right: 19, top: 0, bottom: 9 });
  });
  it("lets a near colour through with a tolerance (anti-aliased edges, gradients)", () => {
    const d = picture();
    // One pixel of the box a little lighter.
    const i = (4 * 20 + 6) * 4;
    d[i] = d[i + 1] = d[i + 2] = 140;
    expect(spacingAt(d, 20, 10, 8, 4, 0)!.left).toBe(7);
    expect(spacingAt(d, 20, 10, 8, 4, 15)!.left).toBe(5);
  });
  it("says nothing outside the picture", () => {
    expect(spacingAt(picture(), 20, 10, -1, 3, 0)).toBeNull();
    expect(spacingAt(picture(), 20, 10, 20, 3, 0)).toBeNull();
  });
  it("gives a dragged line its length and angle", () => {
    expect(lineText(0, 0, 30, 40)).toBe("50 px · 30 × 40 · 307°");
    expect(lineText(0, 0, 10, 0)).toBe("10 px · 10 × 0 · 0°");
  });
  it("snaps a line to straight or 45 degrees with Shift", () => {
    expect(snapLine(10, 10, 50, 13)).toEqual([50, 10]);
    expect(snapLine(10, 10, 12, 60)).toEqual([10, 60]);
    expect(snapLine(0, 0, 30, -28)).toEqual([30, -30]);
    expect(snapLine(5, 5, 5, 5)).toEqual([5, 5]);
  });
  it("reads one row or column the same way as the whole picture", () => {
    const d = picture();
    const row = d.slice(4 * 20 * 4, 5 * 20 * 4);
    expect(runIn(row, 20, 8, 0)).toEqual([5, 14]);
    const col = new Uint8ClampedArray(10 * 4);
    for (let y = 0; y < 10; y++) col.set(d.slice((y * 20 + 8) * 4, (y * 20 + 9) * 4), y * 4);
    expect(runIn(col, 10, 4, 0)).toEqual([2, 6]);
    expect(runIn(row, 20, 20, 0)).toBeNull();
  });
});
