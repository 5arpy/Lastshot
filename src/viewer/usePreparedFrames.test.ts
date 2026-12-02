import { afterEach, describe, expect, it, vi } from "vitest";
import { autoWindow, frameBudgetInfo, prepareStale } from "./usePreparedFrames";

const MB = 1024 * 1024;
const tauri = (free: number, total = free * 8) => vi.stubGlobal("window", { __TAURI__: { core: { invoke: async () => [free, total] } } });
afterEach(() => vi.unstubAllGlobals());

describe("the pre-render memory", () => {
  it("is never more than 70 % of what is free, whatever the set size", async () => {
    for (const free of [150, 300, 1000, 8000, 30000]) {
      tauri(free * MB);
      for (const mb of [256, 512, 2048, 4096]) {
        const b = await frameBudgetInfo(mb);
        expect(b.bytes).toBeLessThanOrEqual(free * MB * 0.7 + 1);
      }
    }
  });
  it("is the fixed size set, never a share of the free memory", async () => {
    tauri(30000 * MB);
    expect(await frameBudgetInfo(256)).toMatchObject({ low: false, bytes: 256 * MB });
    expect(await frameBudgetInfo(2048)).toMatchObject({ low: false, bytes: 2048 * MB });
    // 0 (an old "auto") is the default size; sizes are kept between 64 MB and 4 GB.
    expect((await frameBudgetInfo(0)).bytes).toBe(256 * MB);
    expect((await frameBudgetInfo(8192)).bytes).toBe(4096 * MB);
    expect((await frameBudgetInfo(10)).bytes).toBe(64 * MB);
  });
  it("says when the free memory is what limits it", async () => {
    tauri(300 * MB);
    expect(await frameBudgetInfo(256)).toMatchObject({ low: true });
    expect((await frameBudgetInfo(256)).bytes).toBeCloseTo(210 * MB, -3);
  });
  it("never takes more than a quarter of the PC's memory", async () => {
    tauri(3500 * MB, 4096 * MB);
    expect(await frameBudgetInfo(2048)).toMatchObject({ low: true, bytes: 1024 * MB });
  });
  it("uses the set size when the free memory is not known", async () => {
    vi.stubGlobal("window", { __TAURI__: { core: { invoke: async () => [0, 0] } } });
    expect(await frameBudgetInfo(512)).toMatchObject({ low: false, bytes: 512 * MB });
  });
});

describe("the window pre-rendered by itself", () => {
  it("covers the span each side when not moving, more ahead in the direction of travel", () => {
    expect(autoWindow(60, 0, 5, 600)).toEqual({ from: 55, to: 65 });
    expect(autoWindow(60, 1, 5, 600)).toEqual({ from: 58, to: 68 });
    expect(autoWindow(60, -1, 5, 600)).toEqual({ from: 52, to: 62 });
  });
  it("stays inside the clip", () => {
    expect(autoWindow(1, -1, 5, 600)).toEqual({ from: 0, to: 3 });
    expect(autoWindow(599, 1, 5, 600)).toEqual({ from: 597, to: 600 });
  });
});

describe("a prepare that waited for its budget", () => {
  const A = { path: "a.mp4", video: {} };
  it("goes on when nothing changed", () => expect(prepareStale(3, 3, A, { ...A, active: true })).toBe(false));
  it("is dropped when the clip, the video or the tab changed, or another prepare began", () => {
    expect(prepareStale(3, 3, A, { path: "b.mp4", video: A.video, active: true })).toBe(true);
    expect(prepareStale(3, 3, A, { path: "a.mp4", video: {}, active: true })).toBe(true);
    expect(prepareStale(3, 3, A, { ...A, active: false })).toBe(true);
    expect(prepareStale(3, 4, A, { ...A, active: true })).toBe(true);
  });
});
