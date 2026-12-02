import { describe, expect, it } from "vitest";
import { readResume, resumePoint, writeResume } from "./resume";

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe("resume keyed by size, with track and speed", () => {
  it("the same name and length but another size is another file", () => {
    expect(resumePoint(120, 600, 600, 5_000_000, 5_000_000)).toBe(120);
    expect(resumePoint(120, 600, 600, 5_000_000, 4_000_000)).toBeNull();
  });
  it("a size that is not known on one side never blocks the resume", () => {
    expect(resumePoint(120, 600, 600, undefined, 5_000_000)).toBe(120);
    expect(resumePoint(120, 600, 600, 5_000_000, undefined)).toBe(120);
    expect(resumePoint(120, 600, 600, 0, 5_000_000)).toBe(120);
  });
  it("old entries without a size still resume", () => {
    expect(resumePoint(120, 600, 600, 5_000_000)).toBe(120);
  });
  it("stores the size, the speed (not 1), the sound track and the subtitle track", () => {
    const s = mem();
    writeResume("C:/a.mp4", 100, 600, s, 1000, { z: 123456, s: 1.5, a: 1, u: "file:2" });
    expect(readResume(s)["C:/a.mp4"]).toEqual({ t: 100, d: 600, at: 1000, z: 123456, s: 1.5, a: 1, u: "file:2" });
    writeResume("C:/b.mp4", 100, 600, s, 1000, { z: 5, s: 1 });
    expect(readResume(s)["C:/b.mp4"]).toEqual({ t: 100, d: 600, at: 1000, z: 5 });
    // Subtitles turned off are remembered as turned off.
    writeResume("C:/c.mp4", 100, 600, s, 1000, { u: "" });
    expect(readResume(s)["C:/c.mp4"].u).toBe("");
  });
  it("finishing forgets the lot", () => {
    const s = mem();
    writeResume("C:/a.mp4", 100, 600, s, 1000, { s: 2 });
    writeResume("C:/a.mp4", 598, 600, s, 2000, { s: 2 });
    expect(readResume(s)["C:/a.mp4"]).toBeUndefined();
  });
});
