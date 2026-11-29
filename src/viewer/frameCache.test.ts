import { describe, expect, it } from "vitest";
import { FrameCache, codecString, forgetIndex, frameIndexAt, planHot, planSize, trimAround } from "./frameCache";

const bmp = (w = 640, h = 360) => ({ width: w, height: h, close: () => undefined }) as unknown as ImageBitmap;

describe("prepared frames: sizes and budget", () => {
  it("makes pictures at the size they are seen, never bigger than the clip", () => {
    expect(planSize({ w: 1920, h: 1080 }, { w: 960, h: 540 }, 10, 1e9)).toEqual({ w: 960, h: 540, fits: true });
    expect(planSize({ w: 1280, h: 720 }, { w: 3840, h: 2160 }, 10, 1e9)).toEqual({ w: 1280, h: 720, fits: true });
  });
  it("shrinks to fit the budget, down to 360 px high, then says it does not fit", () => {
    const s = planSize({ w: 1920, h: 1080 }, { w: 1920, h: 1080 }, 600, 600 * 960 * 540 * 4);
    expect(s.fits).toBe(true);
    expect(s.w).toBeLessThanOrEqual(961);
    const t = planSize({ w: 1920, h: 1080 }, { w: 1920, h: 1080 }, 100000, 256 * 1024 * 1024);
    expect(t.fits).toBe(false);
    expect(t.h).toBe(360);
  });
  it("shortens a part around the playhead, inside the part", () => {
    expect(trimAround({ from: 0, to: 60 }, 30, 600, 60)).toEqual({ from: 25, to: 35 });
    expect(trimAround({ from: 0, to: 60 }, 1, 600, 60)).toEqual({ from: 0, to: 10 });
    expect(trimAround({ from: 0, to: 60 }, 59, 600, 60)).toEqual({ from: 50, to: 60 });
    expect(trimAround({ from: 2, to: 4 }, 3, 600, 60)).toEqual({ from: 2, to: 4 });
  });
});

describe("prepared frames: finding a frame", () => {
  it("finds the frame that starts at or before a time", () => {
    const p = [0, 0.1, 0.2, 0.3];
    expect(frameIndexAt(p, 0.15)).toBe(1);
    expect(frameIndexAt(p, 0.2)).toBe(2);
    expect(frameIndexAt(p, -1)).toBe(-1);
    expect(frameIndexAt(p, 9)).toBe(3);
  });
  it("steps exactly frame by frame and never shows a frame across a gap", () => {
    const c = new FrameCache();
    const raw = c as unknown as { put: (t: number, b: ImageBitmap) => void; fpsNow: number; job: AbortController | null };
    raw.fpsNow = 10;
    raw.job = new AbortController();
    c.status = { ...c.status, range: { from: 0, to: 1 } };
    // Frames arrive out of order (B-frames, the fill pass); 0.4 never came.
    for (const t of [0.2, 0, 0.1, 0.3, 0.5, 0.6]) raw.put(t, bmp());
    expect(c.neighbour(0.05, 1)).toBe(0.1);
    expect(c.neighbour(0.25, -2)).toBe(0);
    expect(c.neighbour(0.6, 1)).toBeNull();
    expect(c.get(0.35)).not.toBeNull();
    expect(c.get(0.45)).toBeNull();
    expect(c.get(0.55)).not.toBeNull();
    // Outside the part: nothing.
    expect(c.get(1.5)).toBeNull();
    // Too small for a zoomed-in view: the video draws instead.
    expect(c.get(0.1, 1280)).toBeNull();
    expect(c.status.done).toBe(6);
    c.clear();
    expect(c.get(0.1)).toBeNull();
    expect(c.status.state).toBe("idle");
  });
});

describe("prepared frames: codec strings for the GPU decoder", () => {
  it("H.264 from avcC", () => expect(codecString("h264", new Uint8Array([1, 0x64, 0x00, 0x2a, 0xff]))).toBe("avc1.64002a"));
  it("HEVC from hvcC", () => {
    const h = new Uint8Array([1, 0x01, 0x60, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 120, 0xf0]);
    expect(codecString("hevc", h)).toBe("hvc1.1.6.L120.90");
  });
  it("AV1 from av1C", () => {
    expect(codecString("av1", new Uint8Array([0x81, 0x08, 0x0c, 0]))).toBe("av01.0.08M.08");
    expect(codecString("av1", new Uint8Array([0x81, 0x0d, 0x4c, 0]))).toBe("av01.0.13M.10");
  });
  it("nothing for a short or unknown record", () => {
    expect(codecString("h264", new Uint8Array([1]))).toBeNull();
    expect(codecString("vp9", new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });
});

describe("prepared frames: the budget counts everything it holds", () => {
  const MB = 1024 * 1024;
  it("reserves the pictures near the playhead and the canvases, never more than 30 % of the budget", () => {
    const raw = 1300 * 730 * 4; // a 1080p clip seen at 1300x730
    for (const b of [64, 128, 256, 512, 2048]) {
      const h = planHot(raw, b * MB);
      expect(h.hot).toBeGreaterThanOrEqual(1);
      expect(h.hot).toBeLessThanOrEqual(30);
      // A tiny budget cannot hold even the smallest window (that is what the note says); otherwise at most 30 %.
      if (h.hot > 1) expect(h.reserve).toBeLessThanOrEqual(b * MB * 0.31);
    }
    expect(planHot(raw, 2048 * MB).hot).toBe(30);
    expect(planHot(raw, 128 * MB).hot).toBeLessThan(30);
  });
  it("plans the part from what is left after the reserve", () => {
    const c = new FrameCache();
    const raw = c as unknown as { put: (t: number, b: ImageBitmap) => Promise<void>; job: AbortController | null; budget: number; compact: boolean; fpsNow: number };
    raw.fpsNow = 10;
    raw.job = new AbortController();
    raw.compact = false;
    raw.budget = 2 * 640 * 360 * 4; // two pictures
    c.status = { ...c.status, range: { from: 0, to: 10 } };
    return (async () => {
      await raw.put(0, bmp());
      await raw.put(0.1, bmp());
      expect(raw.job!.signal.aborted).toBe(false);
      await raw.put(0.2, bmp());
      // The third picture went over the budget: the job stops (the part is what was made).
      expect(raw.job!.signal.aborted).toBe(true);
    })();
  });
  it("uses a prepared picture scaled within 15 %, and tells the host when it is smaller than that", () => {
    const c = new FrameCache();
    const raw = c as unknown as { put: (t: number, b: ImageBitmap) => void; fpsNow: number; job: AbortController | null };
    raw.fpsNow = 10;
    raw.job = new AbortController();
    c.status = { ...c.status, range: { from: 0, to: 1 } };
    raw.put(0, bmp(1000, 500));
    let told = 0;
    c.onSmall(() => told++);
    expect(c.get(0, 1100)).not.toBeNull(); // 91 %: scaled
    expect(c.get(0, 1200)).toBeNull(); // 83 %: the video draws
    expect(c.get(0, 1300)).toBeNull();
    expect(told).toBe(1);
  });
  it("forgets nothing it did not hold", () => {
    expect(() => forgetIndex("C:\no\such.mp4")).not.toThrow();
  });
});
