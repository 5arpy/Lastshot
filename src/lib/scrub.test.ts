import { describe, expect, it } from "vitest";
import { frameDragTime, scrubFactor, scrubSeek } from "./scrub";

/** A video that answers a seek only when the test says so. */
function fake() {
  const l: Record<string, Array<() => void>> = {};
  const sets: number[] = [];
  let t = 0;
  const v = {
    get currentTime() { return t; },
    set currentTime(x: number) { t = x; sets.push(x); },
    addEventListener: (n: string, f: () => void) => (l[n] ??= []).push(f),
    removeEventListener: (n: string, f: () => void) => (l[n] = (l[n] ?? []).filter((x) => x !== f)),
  };
  const seeked = () => [...(l.seeked ?? [])].forEach((f) => f());
  return { v: v as unknown as HTMLMediaElement, sets, seeked };
}

describe("scrubSeek", () => {
  it("never seeks while one is pending, then jumps to the newest time", async () => {
    (globalThis as { window?: unknown }).window ??= globalThis;
    const { v, sets, seeked } = fake();
    scrubSeek(v, 1);
    scrubSeek(v, 2);
    scrubSeek(v, 3);
    expect(sets).toEqual([1]);
    seeked(); // no requestVideoFrameCallback on the fake: the next one goes at once
    expect(sets).toEqual([1, 3]);
    seeked();
    expect(sets).toEqual([1, 3]);
  });
});

describe("frame drag", () => {
  it("steps whole frames, both ways, and stays inside the clip", () => {
    expect(frameDragTime(1, 0, 30, 10)).toBeCloseTo(1, 6);
    expect(frameDragTime(1, 6, 30, 10)).toBeCloseTo(1 + 1 / 30, 6);
    expect(frameDragTime(1, 30, 30, 10)).toBeCloseTo(1 + 5 / 30, 6);
    expect(frameDragTime(1, -12, 30, 10)).toBeCloseTo(1 - 2 / 30, 6);
    expect(frameDragTime(1, -5, 30, 10)).toBeCloseTo(1, 6); // under one frame of travel: nothing
    expect(frameDragTime(0.01, -600, 30, 10)).toBe(0);
    expect(frameDragTime(9.99, 600, 30, 10)).toBe(10);
  });
  it("a different frame rate changes the step", () => {
    expect(frameDragTime(2, 12, 60, 10)).toBeCloseTo(2 + 2 / 60, 6);
  });
  it("fine scrubbing slows down away from the bar", () => {
    expect(scrubFactor(0)).toBe(1);
    expect(scrubFactor(-30)).toBe(1);
    expect(scrubFactor(60)).toBe(0.25);
    expect(scrubFactor(-150)).toBe(0.08);
    expect(scrubFactor(400)).toBe(0.02);
  });
});
