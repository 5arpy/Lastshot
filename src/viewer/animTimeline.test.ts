import { describe, expect, it } from "vitest";
import { averageFps, frameAt, frameSeconds, mayAnimate, startsOf, stepFrame } from "./animTimeline";

const bytes = (s: string) => Uint8Array.from(Array.from(s, (c) => c.charCodeAt(0) & 255));

describe("animation timing", () => {
  it("reads frame times the way browsers do", () => {
    expect(frameSeconds(40000)).toBeCloseTo(0.04);
    expect(frameSeconds(0)).toBe(0.1);
    expect(frameSeconds(10000)).toBe(0.1);
    expect(frameSeconds(null)).toBe(0.1);
    expect(frameSeconds(undefined)).toBe(0.1);
  });
  it("finds the frame at a time, with uneven frames", () => {
    const { starts, total } = startsOf([0.04, 0.2, 0.04]);
    expect(total).toBeCloseTo(0.28);
    expect(frameAt(starts, total, 0)).toBe(0);
    expect(frameAt(starts, total, 0.039)).toBe(0);
    expect(frameAt(starts, total, 0.04)).toBe(1);
    expect(frameAt(starts, total, 0.23)).toBe(1);
    expect(frameAt(starts, total, 0.25)).toBe(2);
    expect(frameAt(starts, total, 5)).toBe(2);
    expect(frameAt(starts, total, -1)).toBe(0);
    expect(frameAt([], 0, 1)).toBe(0);
  });
  it("steps inside the first and last frame", () => {
    expect(stepFrame(0, -1, 5)).toBe(0);
    expect(stepFrame(4, 1, 5)).toBe(4);
    expect(stepFrame(2, 10, 5)).toBe(4);
    expect(stepFrame(2, -1, 5)).toBe(1);
    expect(stepFrame(0, 1, 0)).toBe(0);
  });
  it("averages the frame rate", () => {
    expect(averageFps(10, 1)).toBe(10);
    expect(averageFps(0, 0)).toBe(10);
  });
});

describe("which files may be animated", () => {
  it("always tries a GIF, never a non-GIF named .gif", () => {
    expect(mayAnimate(bytes("GIF89a......"), "gif")).toBe(true);
    expect(mayAnimate(bytes("<html>"), "gif")).toBe(false);
  });
  it("sees an animated WebP by its VP8X flag only", () => {
    const h = new Uint8Array(32);
    h.set(bytes("RIFF"), 0);
    h.set(bytes("WEBP"), 8);
    h.set(bytes("VP8X"), 12);
    expect(mayAnimate(h, "webp")).toBe(false);
    h[20] = 0x02;
    expect(mayAnimate(h, "webp")).toBe(true);
    h.set(bytes("VP8 "), 12);
    expect(mayAnimate(h, "webp")).toBe(false);
  });
  it("sees an APNG by its acTL chunk before the image data", () => {
    const chunk = (kind: string, len: number) => {
      const c = new Uint8Array(12 + len);
      c[2] = (len >> 8) & 255;
      c[3] = len & 255;
      c.set(bytes(kind), 4);
      return c;
    };
    const join = (...p: Uint8Array[]) => {
      const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
      let at = 0;
      for (const x of p) (out.set(x, at), (at += x.length));
      return out;
    };
    const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(mayAnimate(join(sig, chunk("IHDR", 13), chunk("acTL", 8), chunk("IDAT", 4)), "png")).toBe(true);
    expect(mayAnimate(join(sig, chunk("IHDR", 13), chunk("iCCP", 300), chunk("acTL", 8)), "png")).toBe(true);
    expect(mayAnimate(join(sig, chunk("IHDR", 13), chunk("IDAT", 4), chunk("acTL", 8)), "png")).toBe(false);
    expect(mayAnimate(join(sig, chunk("IHDR", 13)), "png")).toBe(false);
    expect(mayAnimate(bytes("not a png"), "png")).toBe(false);
  });
});
