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

describe("scrub shows distinct frames (the user's 'only the last frame' bug)", () => {
  /** A video modelled on Chromium: a seek set while another is in flight aborts it (nothing painted); a seek takes `cost` ms and paints its target. */
  function chromium(cost: number) {
    const l: Record<string, Array<() => void>> = {};
    let now = 0;
    let t = 0;
    let pending: { at: number; target: number } | null = null;
    const painted: number[] = [];
    const v = {
      get currentTime() { return pending ? pending.target : t; },
      set currentTime(x: number) { pending = { at: now + cost, target: x }; },
      addEventListener: (n: string, f: () => void) => (l[n] ??= []).push(f),
      removeEventListener: (n: string, f: () => void) => (l[n] = (l[n] ?? []).filter((x) => x !== f)),
    };
    const advance = (to: number) => {
      now = to;
      if (pending && pending.at <= now) {
        t = pending.target;
        pending = null;
        painted.push(t);
        [...(l.seeked ?? [])].forEach((f) => f());
      }
    };
    return { v: v as unknown as HTMLMediaElement, advance, painted, now: () => now };
  }

  it("a fast drag paints many frames with scrubSeek, and the last one at the end", () => {
    (globalThis as { window?: unknown }).window ??= globalThis;
    const naive = chromium(8);
    const smart = chromium(8);
    // The pointer moves every 2 ms for 400 ms across a 60 s clip.
    for (let ms = 0; ms <= 400; ms += 2) {
      const time = (ms / 400) * 60;
      (naive.v as unknown as { currentTime: number }).currentTime = time; // set on every move
      scrubSeek(smart.v, time);
      naive.advance(ms);
      smart.advance(ms);
    }
    // Let the last seek finish.
    for (let ms = 402; ms <= 440; ms += 2) { naive.advance(ms); smart.advance(ms); }
    expect(new Set(naive.painted).size).toBeLessThanOrEqual(2); // the bug: only where the drag stops
    expect(new Set(smart.painted).size).toBeGreaterThanOrEqual(20); // frames keep appearing while the pointer moves
    expect(smart.painted[smart.painted.length - 1]).toBeCloseTo(60, 5); // and it ends on the frame under the pointer
    expect(smart.painted).toEqual([...smart.painted].sort((a, b) => a - b)); // forwards drag shows frames in order
  });
});
