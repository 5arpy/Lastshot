import { afterEach, describe, expect, it, vi } from "vitest";
import { frameBudgetInfo, prepareStale } from "./usePreparedFrames";

const MB = 1024 * 1024;
const tauri = (free: number) => vi.stubGlobal("window", { __TAURI__: { core: { invoke: async () => [free, free * 2] } } });
afterEach(() => vi.unstubAllGlobals());

describe("the memory for prepared frames", () => {
  it("is never more than 70 % of what is free, whatever the floors or the set size", async () => {
    for (const free of [150, 300, 1000, 8000, 30000]) {
      tauri(free * MB);
      for (const mb of [0, 512, 2048, 8192]) {
        const b = await frameBudgetInfo(mb);
        expect(b.bytes).toBeLessThanOrEqual(free * MB * 0.7 + 1);
      }
    }
  });
  it("says when the free memory is what limits it", async () => {
    tauri(300 * MB);
    expect(await frameBudgetInfo(0)).toMatchObject({ low: true });
    expect((await frameBudgetInfo(0)).bytes).toBeCloseTo(210 * MB, -3);
    tauri(8000 * MB);
    expect(await frameBudgetInfo(0)).toMatchObject({ low: false, bytes: 3200 * MB });
    expect((await frameBudgetInfo(512)).bytes).toBe(512 * MB);
    expect(await frameBudgetInfo(8192)).toMatchObject({ low: true });
  });
  it("is careful when the free memory is not known", async () => {
    vi.stubGlobal("window", { __TAURI__: { core: { invoke: async () => [0, 0] } } });
    expect((await frameBudgetInfo(0)).bytes).toBe(512 * MB);
    expect((await frameBudgetInfo(4096)).bytes).toBe(1024 * MB);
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
