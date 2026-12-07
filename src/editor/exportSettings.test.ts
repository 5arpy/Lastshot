import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  applyPreset,
  clean,
  clock,
  estimateBytes,
  exportSize,
  keepsSource,
  loadSettings,
  matchPreset,
  presets,
  saveSettings,
  videoBps,
  warnings,
} from "./exportSettings";

// The node test environment has no storage: a minimal stand-in.
const mem = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  },
});

describe("export settings", () => {
  beforeEach(() => localStorage.clear());

  it("sizes keep the edit's shape at the chosen height, and a fixed frame wins", () => {
    expect(exportSize({ w: 2560, h: 1440 }, { res: 1080 })).toEqual({ w: 1920, h: 1080 });
    expect(exportSize({ w: 1080, h: 1920 }, { res: 720 })).toEqual({ w: 720, h: 1280 });
    expect(exportSize({ w: 1921, h: 1081 }, { res: "project" })).toEqual({ w: 1922, h: 1082 });
    expect(exportSize({ w: 1920, h: 1080 }, { res: 1080, frame: { w: 1080, h: 1920 } })).toEqual({ w: 1080, h: 1920 });
  });

  it("presets apply and are recognised; changing a value makes it custom", () => {
    const list = presets(10);
    const v = applyPreset(DEFAULT_SETTINGS, list.find((p) => p.id === "vertical")!);
    expect(v.frame).toEqual({ w: 1080, h: 1920 });
    expect(matchPreset(v, list)).toBe("vertical");
    const d = applyPreset(v, list.find((p) => p.id === "discord")!);
    expect(d.frame).toBeUndefined();
    expect(d.targetMb).toBe(10);
    expect(d.dest).toBe("copy");
    // Leaving Discord goes back to saving (the copy belonged to it).
    expect(applyPreset(d, list[0]).dest).toBe("clips");
    expect(matchPreset({ ...d, quality: "small" }, list)).toBe("custom");
    expect(keepsSource(DEFAULT_SETTINGS)).toBe(true);
    expect(keepsSource(v)).toBe(false);
  });

  it("stored settings survive and broken ones fall back", () => {
    saveSettings({ ...DEFAULT_SETTINGS, res: 720, quality: "small", dest: "file" });
    expect(loadSettings()).toMatchObject({ res: 720, quality: "small", dest: "file" });
    localStorage.setItem("lastshot.editor.export", "{bad json");
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(clean({ ...DEFAULT_SETTINGS, res: 999 as never, targetMb: -3, quality: "ultra" as never })).toMatchObject({ res: "project", targetMb: null, quality: "high" });
  });

  it("the bitrate follows the render's plan and the estimate its size", () => {
    expect(videoBps(1920, 1080, 60, "high")).toBeCloseTo(11_197_440, -2);
    expect(videoBps(1920, 1080, 60, "small")).toBeCloseTo(11_197_440 * 0.35, -2);
    expect(videoBps(320, 180, 30, "small")).toBe(875_000);
    // 10 s at 1080p60 high: about 14 MB.
    expect(estimateBytes(10, 1920, 1080, 60, { quality: "high", targetMb: null }, true) / 1e6).toBeCloseTo(14.2, 0);
    expect(estimateBytes(600, 1920, 1080, 60, { quality: "high", targetMb: 10 }, true)).toBe(10 * 1048576);
  });

  it("warns about lengths, upscaling and tiny size aims", () => {
    const vertical = presets(10).find((p) => p.id === "vertical")!;
    expect(warnings({ seconds: 200, size: { w: 1080, h: 1920 }, edit: { w: 1920, h: 1080 }, preset: vertical, targetMb: null })[0]).toContain("3:20");
    expect(warnings({ seconds: 20, size: { w: 3840, h: 2160 }, edit: { w: 1920, h: 1080 }, targetMb: null })[0]).toContain("Bigger than the edit");
    expect(warnings({ seconds: 20, size: { w: 1080, h: 1920 }, edit: { w: 1920, h: 1080 }, targetMb: null })).toEqual([]);
    expect(warnings({ seconds: 3600, size: { w: 1920, h: 1080 }, edit: { w: 1920, h: 1080 }, targetMb: 10 })[0]).toContain("too small");
    expect(clock(3723)).toBe("1:02:03");
    expect(clock(140)).toBe("2:20");
  });
});
