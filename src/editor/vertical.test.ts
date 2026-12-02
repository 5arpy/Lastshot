import { describe, expect, it } from "vitest";
import { type EdItem, mainTrack, newProject } from "./project";
import { placement } from "./compose";
import { baseBox } from "./compose";
import { isVerticalShort, isVerticalWindow, makeVerticalShort, mainPicture, verticalWindow } from "./vertical";

const clip = (w: number, h: number): EdItem => ({ id: "v", track: "", kind: "video", name: "c", path: "C:/c.mp4", start: 0, duration: 10, srcIn: 0, width: w, height: h, hasAudio: true });
const project = (w: number, h: number) => {
  const p = newProject("t");
  const it = { ...clip(w, h), track: mainTrack(p.tl)! };
  return { ...p, tl: { ...p.tl, items: [it] } };
};

describe("verticalWindow", () => {
  it("a 16:9 clip gives the full-height 9:16 strip, 31.6 % wide, centred", () => {
    const c = verticalWindow(1920, 1080);
    expect(c.h).toBe(1);
    expect(c.w).toBeCloseTo(0.3164, 3);
    expect(c.x).toBeCloseTo(0.3418, 3);
    // In pixels: 607.5 x 1080, which scales to 1080x1920 exactly.
    expect((c.w * 1920) / (c.h * 1080)).toBeCloseTo(9 / 16, 4);
  });
  it("follows the centre but never leaves the picture", () => {
    expect(verticalWindow(1920, 1080, 0).x).toBe(0);
    const r = verticalWindow(1920, 1080, 1);
    expect(r.x + r.w).toBeCloseTo(1, 6);
    expect(verticalWindow(1920, 1080, 0.7).x).toBeCloseTo(0.7 - 0.3164 / 2, 3);
  });
  it("a portrait clip taller than 9:16 is cropped in height instead", () => {
    const c = verticalWindow(1080, 2400);
    expect(c.w).toBe(1);
    expect(c.h).toBeCloseTo((1080 * 16) / 9 / 2400, 4);
    expect((c.w * 1080) / (c.h * 2400)).toBeCloseTo(9 / 16, 4);
  });
  it("a square, a 4:3 and an odd size all end 9:16", () => {
    for (const [w, h] of [[1000, 1000], [1440, 1080], [1919, 1079], [4097, 1080], [3, 5]] as const) {
      const c = verticalWindow(w, h);
      expect((c.w * w) / (c.h * h)).toBeCloseTo(9 / 16, 3);
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.y).toBeGreaterThanOrEqual(0);
      expect(c.x + c.w).toBeLessThanOrEqual(1 + 1e-9);
      expect(c.y + c.h).toBeLessThanOrEqual(1 + 1e-9);
    }
  });
  it("garbage sizes fall back to 16:9 instead of NaN", () => {
    const c = verticalWindow(0, 0);
    expect(Number.isFinite(c.w) && Number.isFinite(c.h)).toBe(true);
  });
  it("a smaller window (size 0.5) stays 9:16", () => {
    const c = verticalWindow(1920, 1080, 0.5, 0.5);
    expect((c.w * 1920) / (c.h * 1080)).toBeCloseTo(9 / 16, 4);
    expect(c.h).toBeCloseTo(0.5, 6);
  });
});

describe("makeVerticalShort", () => {
  it("sets the frame to 1080x1920 and gives the clip a 9:16 window that fills it", () => {
    const p = makeVerticalShort(project(1920, 1080));
    expect(p.size).toEqual({ w: 1080, h: 1920 });
    const it = p.tl.items[0];
    expect(isVerticalWindow(it.pic?.crop, 1920, 1080)).toBe(true);
    // The window, fitted to the frame, is exactly the frame: no bars, no blur needed.
    const b = baseBox(it, 1920, 1080, 1080, 1920);
    expect(b.w).toBeCloseTo(1080, 3);
    expect(b.h).toBeCloseTo(1920, 3);
    const pl = placement(it, 1920, 1080, 1080, 1920);
    expect(pl.dw).toBeCloseTo(1080, 3);
    expect(pl.dh).toBeCloseTo(1920, 3);
  });
  it("is stable: doing it again keeps the window the user placed", () => {
    const once = makeVerticalShort(project(1920, 1080), 0.8);
    const moved = { ...once, tl: { ...once.tl, items: [{ ...once.tl.items[0], pic: { ...once.tl.items[0].pic, crop: verticalWindow(1920, 1080, 0.2) } }] } };
    const again = makeVerticalShort(moved);
    expect(again.tl.items[0].pic?.crop).toEqual(moved.tl.items[0].pic?.crop);
  });
  it("leaves sounds and objects alone and keeps the project's name and tracks", () => {
    const p = project(1920, 1080);
    const aud: EdItem = { id: "a", track: "x", kind: "audio", name: "s", path: "C:/s.wav", start: 0, duration: 5, srcIn: 0 };
    const q = makeVerticalShort({ ...p, tl: { ...p.tl, items: [...p.tl.items, aud] } });
    expect(q.tl.items[1]).toEqual(aud);
    expect(q.tl.tracks).toEqual(p.tl.tracks);
  });
  it("isVerticalShort knows the state", () => {
    expect(isVerticalShort(project(1920, 1080))).toBe(false);
    expect(isVerticalShort(makeVerticalShort(project(1920, 1080)))).toBe(true);
    expect(mainPicture(makeVerticalShort(project(1920, 1080)))?.id).toBe("v");
  });
});
