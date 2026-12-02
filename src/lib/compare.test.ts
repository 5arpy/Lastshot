import { describe, expect, it } from "vitest";
import { alignAt, clampMaster, frameLen, needsResync, nudge, offsetText, overlap, stepMaster, swapOffset, wipeClip } from "./compare";

const A = { duration: 30, fps: 60 };
const B = { duration: 20, fps: 30 };

describe("compare", () => {
  it("steps by the faster clip's frame", () => {
    expect(frameLen(A, B)).toBeCloseTo(1 / 60);
  });
  it("overlap follows the offset and clamps the master", () => {
    expect(overlap(A, B, 0)).toEqual({ lo: 0, hi: 20 });
    expect(overlap(A, B, 5)).toEqual({ lo: 0, hi: 15 });
    expect(overlap(A, B, -5)).toEqual({ lo: 5, hi: 25 });
    expect(clampMaster(40, A, B, 0, )).toBe(20);
    expect(clampMaster(1, A, B, -5)).toBe(5);
    // Far apart: they never overlap, A keeps its own range.
    expect(clampMaster(40, A, B, 100)).toBe(30);
  });
  it("nudges by frames, aligns and swaps", () => {
    expect(nudge(0, 3, A, B)).toBeCloseTo(0.05);
    expect(nudge(0.05, -3, A, B)).toBeCloseTo(0);
    expect(alignAt(10, 12.5)).toBe(2.5);
    expect(swapOffset(2.5)).toBe(-2.5);
    expect(swapOffset(0)).toBe(0);
  });
  it("says it in words", () => {
    expect(offsetText(0)).toBe("In sync");
    expect(offsetText(0.12)).toBe("Right plays 0.120 s later");
    expect(offsetText(-0.5, true, 60)).toBe("Right plays 30 frames earlier");
  });
  it("only resyncs when drifted", () => {
    expect(needsResync(10, 10.05, true)).toBe(false);
    expect(needsResync(10, 10.2, true)).toBe(true);
    expect(needsResync(10, 10.05, false)).toBe(true);
  });
  it("steps one frame and stays in the shared span", () => {
    expect(stepMaster(1, 1, A, B, 0)).toBeCloseTo(1 + 1 / 60);
    expect(stepMaster(0, -1, A, B, 0)).toBe(0);
  });
  it("wipe clip", () => {
    expect(wipeClip(0.5)).toBe("inset(0 0 0 50%)");
    expect(wipeClip(2)).toBe("inset(0 0 0 100%)");
  });
});
