import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, readPrefs } from "./prefs";

const store = (o: unknown) => ({ getItem: () => JSON.stringify(o), setItem: () => undefined, removeItem: () => undefined }) as unknown as Storage;

describe("pre-render settings", () => {
  it("default to: when I step or scrub, 256 MB, 5 s, next file ready, long-video wave only while paused", () => {
    expect(DEFAULT_PREFS).toMatchObject({ prerender: "step", prerenderMB: 256, prerenderSpan: 5, preloadNext: true, waveBig: "paused" });
    expect(readPrefs(store({}))).toMatchObject({ prerender: "step", prerenderMB: 256 });
  });
  it("carry over the settings saved before the rename", () => {
    // The old "frames around every pause" (on) becomes the new default; off stays off.
    expect(readPrefs(store({ framesAuto: true })).prerender).toBe("step");
    expect(readPrefs(store({ framesAuto: false })).prerender).toBe("off");
    // The old Auto (40 % of the free memory) becomes the fixed default; a size the user picked is kept.
    expect(readPrefs(store({ framesMB: 0 })).prerenderMB).toBe(256);
    expect(readPrefs(store({ framesMB: 2048 })).prerenderMB).toBe(2048);
    expect(readPrefs(store({ framesMB: 8192 })).prerenderMB).toBe(4096);
  });
  it("keep new values and refuse odd ones", () => {
    expect(readPrefs(store({ prerender: "paused", prerenderMB: 1024, prerenderSpan: 10, preloadNext: false, waveBig: "always" }))).toMatchObject({ prerender: "paused", prerenderMB: 1024, prerenderSpan: 10, preloadNext: false, waveBig: "always" });
    expect(readPrefs(store({ prerender: "sometimes", prerenderSpan: 999, waveBig: 3 }))).toMatchObject({ prerender: "step", prerenderSpan: 60, waveBig: "paused" });
  });
});
