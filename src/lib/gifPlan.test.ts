import { describe, expect, it } from "vitest";
import { fitGif, gifLine, planGif, stepDown } from "./gifPlan";

describe("planGif", () => {
  it("keeps the shape with even sides and counts frames", () => {
    const p = planGif({ seconds: 4, srcW: 1920, srcH: 1080, width: 480, fps: 15 });
    expect(p).toMatchObject({ width: 480, height: 270, fps: 15, frames: 60, problem: null });
    expect(gifLine(p)).toContain("480×270 · 15 fps · 60 frames");
  });
  it("never goes wider than the source", () => {
    expect(planGif({ seconds: 2, srcW: 320, srcH: 180, width: 800, fps: 15 }).width).toBe(320);
  });
  it("says why a long or huge one is refused", () => {
    expect(planGif({ seconds: 45, srcW: 1920, srcH: 1080, width: 480, fps: 15 }).problem).toMatch(/30 s/);
    expect(planGif({ seconds: 28, srcW: 1920, srcH: 1080, width: 480, fps: 20 }).problem).toMatch(/frames/);
  });
});

describe("fitGif", () => {
  it("a short clip at 10 MB gets a wide, smooth GIF", () => {
    const r = fitGif({ seconds: 3, srcW: 1920, srcH: 1080 }, 10e6);
    expect(r.fits).toBe(true);
    expect(r.spec.width).toBeGreaterThanOrEqual(480);
    expect(r.plan.bytes).toBeLessThanOrEqual(10e6);
  });
  it("a long clip steps the width down before it gives up", () => {
    const r = fitGif({ seconds: 12, srcW: 1920, srcH: 1080 }, 10e6);
    expect(r.spec.width).toBeLessThanOrEqual(640);
    expect(r.plan.bytes).toBeLessThanOrEqual(10e6);
  });
  it("when nothing fits it says how many seconds would", () => {
    const r = fitGif({ seconds: 25, srcW: 1920, srcH: 1080 }, 2e6);
    expect(r.fits).toBe(false);
    expect(r.fitSeconds).toBeGreaterThan(0);
    expect(r.fitSeconds).toBeLessThan(25);
  });
});

describe("stepDown", () => {
  it("goes narrower, then slower, then stops", () => {
    expect(stepDown({ seconds: 3, srcW: 1920, srcH: 1080, width: 640, fps: 15 })?.width).toBe(480);
    expect(stepDown({ seconds: 3, srcW: 1920, srcH: 1080, width: 320, fps: 15 })?.fps).toBe(10);
    expect(stepDown({ seconds: 3, srcW: 1920, srcH: 1080, width: 320, fps: 10 })).toBeNull();
  });
});
