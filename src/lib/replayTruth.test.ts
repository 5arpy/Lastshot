import { describe, expect, it } from "vitest";
import {
  engineChanged,
  fpsChoices,
  fpsNow,
  fpsPatch,
  keepQuality,
  limitsWord,
  memoryFits,
  pillFps,
  qualityContext,
  qualityNow,
  qualityWords,
  refreshNote,
  replayLimits,
  replayMemoryBytes,
  replayMemoryText,
  replayUseText,
} from "./replayTruth";
import { DEFAULT_SETTINGS } from "./bridge";
import type { AppSettings, EngineStats } from "./types";

const S = (p: Partial<AppSettings> = {}): AppSettings => ({ ...DEFAULT_SETTINGS, ...p });
const ctx = (s: AppSettings) => qualityContext(s, { monitors: [{ index: 0, name: "", width: 1920, height: 1080, refresh_hz: 120, primary: true, adapter: "" }] });
const stats = (p: Partial<EngineStats> = {}) =>
  ({ state: "buffering", target_fps: 60, buffer_seconds: 60, buffered_seconds: 60, ring_bytes: 1, integrated_gpu: false, ...p }) as EngineStats;

describe("replayTruth: what the replay really does", () => {
  it("the frame rate after Light recording's cap (60, or 30 on a graphics chip in the CPU)", () => {
    expect(fpsNow({ targetFps: 144, performanceMode: true })).toEqual({ fps: 60, cap: 60, capped: true });
    expect(fpsNow({ targetFps: 144, performanceMode: false })).toEqual({ fps: 144, cap: 0, capped: false });
    expect(fpsNow({ targetFps: 60, performanceMode: true }, true)).toEqual({ fps: 30, cap: 30, capped: true });
    expect(fpsNow({ targetFps: 60, performanceMode: true }).capped).toBe(false);
  });

  it("picking above the cap turns the cap off, so the pick is what is recorded", () => {
    expect(fpsPatch({ targetFps: 60, performanceMode: true }, 144)).toEqual({ targetFps: 144, performanceMode: false });
    expect(fpsPatch({ targetFps: 60, performanceMode: true }, 30)).toEqual({ targetFps: 30 });
    expect(fpsPatch({ targetFps: 60, performanceMode: false }, 144)).toEqual({ targetFps: 144 });
  });

  it("offers the screen's own refresh rate and says when a pick only repeats frames", () => {
    expect(fpsChoices(165)).toEqual([30, 60, 120, 144, 165]);
    expect(fpsChoices(144)).toEqual([30, 60, 120, 144]);
    expect(fpsChoices(null)).toEqual([30, 60, 120, 144]);
    expect(refreshNote(144, 120)).toMatch(/120 Hz/);
    expect(refreshNote(120, 120)).toBeNull();
  });

  it("knows which changes restart the engine (the mirror of Settings::engine_changed)", () => {
    const cur = S({ targetFps: 60, performanceMode: true });
    expect(engineChanged({ targetFps: 144 }, cur)).toBe(false); // still 60 under the cap
    expect(engineChanged({ performanceMode: false }, S({ targetFps: 144, performanceMode: true }))).toBe(true);
    expect(engineChanged({ bitrateKbps: cur.bitrateKbps + 1000 }, cur)).toBe(true);
    expect(engineChanged({ monitorIndex: 1 }, cur)).toBe(true);
    expect(engineChanged({ bufferSeconds: 300 }, cur)).toBe(false);
    expect(engineChanged({ hotkeySave: "Alt+X" }, cur)).toBe(false);
  });

  it("a picked quality stays that quality at any frame rate (2026-12-07: Max became 25 Mbit/s 'custom' at 144 fps)", () => {
    const max = S({ recordQuality: "max", bitrateKbps: 24000, targetFps: 60, performanceMode: false });
    expect(qualityNow(max, ctx(max))).toBe("max");
    const p = keepQuality({ targetFps: 144 }, max, ctx);
    expect(p.bitrateKbps).toBeGreaterThan(40000);
    const after = S({ ...max, ...p });
    expect(qualityNow(after, ctx(after))).toBe("max");
    expect(qualityWords(after, ctx(after))).toBe("Max");
    // A typed bitrate is the user's own: it stays as typed.
    const own = S({ recordQuality: "custom", bitrateKbps: 18000 });
    expect(keepQuality({ targetFps: 144 }, own, ctx)).toEqual({ targetFps: 144 });
    expect(qualityWords(own, ctx(own))).toBe("18 Mbit/s");
    // A stored level whose bitrate was changed elsewhere reads as custom, never as a level it is not.
    const stale = S({ recordQuality: "balanced", bitrateKbps: 25000, targetFps: 60, performanceMode: false });
    expect(qualityNow(stale, ctx(stale))).toBe("custom");
  });

  it("one memory figure for the chooser, Home and Settings", () => {
    expect(replayMemoryBytes(60, 12000)).toBeCloseTo(60 * 12000 * 125 * 1.6 + 125 * 1024 * 1024);
    expect(replayMemoryText(60, 12000)).toBe("about 262 MB of memory");
  });

  it("a long replay's cost names its disk part, by the engine's own rule", () => {
    expect(replayUseText({ bufferSeconds: 60, bitrateKbps: 12000 })).toBe("about 262 MB of memory");
    expect(replayUseText({ bufferSeconds: 600, bitrateKbps: 12000 })).toMatch(/^about \d+ MB of memory and \d+ MB on disk$/);
    expect(replayUseText({ bufferSeconds: 1800, bitrateKbps: 24000 })).toMatch(/^about \d+ MB of memory and \d+\.\d GB on disk$/);
    expect(replayUseText({ bufferSeconds: 600, bitrateKbps: 12000, replayStore: "memory" })).toMatch(/GB of memory$/);
    expect(replayUseText({ bufferSeconds: 60, bitrateKbps: 12000, replayStore: "disk" })).toMatch(/on disk$/);
  });

  it("a replay kept only in memory says when its memory limit holds less than its length", () => {
    const run = { buffer_seconds: 600, bitrate_kbps: 24000, ring_cap_bytes: 1024 * 2 ** 20 };
    const fits = memoryFits(run);
    expect(fits).toBeGreaterThan(600 * 0.5);
    expect(fits).toBeLessThan(600);
    expect(memoryFits({ ...run, replay_disk_bytes: 5 })).toBeNull();
    // A disk replay in its first seconds: no disk bytes yet, the engine's note already says where it goes.
    expect(memoryFits({ ...run, ring_cap_bytes: 80 * 2 ** 20, replay_store_note: "3.4 GB on disk, the newest 20 s in memory (C:\\x)" })).toBeNull();
    expect(memoryFits({ ...run, ring_cap_bytes: 4 * 2 ** 30 })).toBeNull();
    const l = replayLimits(stats({ ...run, buffered_seconds: 100 }), S({ bufferSeconds: 600, replayStore: "memory" }));
    expect(l.map((x) => x.id)).toEqual(["fits"]);
    expect(l[0].fix?.patch).toEqual({ replayStore: "auto" });
    expect(limitsWord(l)).toBe("shorter");
  });

  it("the pill's frame rate is the one the guard leaves", () => {
    const g = replayLimits(stats({ protect: "busy", protect_level: 1 }), S());
    expect(pillFps(60, g)).toBe("30 fps for now (60 set)");
    expect(pillFps(60, [])).toBe("60 fps");
  });

  it("names everything that makes the replay lower or shorter now, each with the way back", () => {
    expect(replayLimits(stats(), S())).toEqual([]);
    const cap = replayLimits(stats(), S({ targetFps: 144, performanceMode: true }));
    expect(cap.map((l) => l.id)).toEqual(["cap"]);
    expect(cap[0].fix?.patch).toEqual({ performanceMode: false });
    // The cap is a setting the fps chip shows; the pill only names what happens on its own.
    expect(limitsWord(cap)).toBeNull();
    const guard = replayLimits(stats({ protect: "The PC is busy, so the replay runs at 30 FPS.", protect_level: 1 }), S());
    expect(guard[0].chip).toBe("30 fps for the game");
    expect(limitsWord(guard)).toBe("lowered");
    // Step 1 at 30 fps turns nothing down.
    expect(replayLimits(stats({ target_fps: 30, protect: "already light", protect_level: 1 }), S({ targetFps: 30 }))).toEqual([]);
    const squeezed = replayLimits(stats({ ring_squeezed: true, buffered_seconds: 30, buffer_seconds: 120 }), S({ bufferSeconds: 120 }));
    expect(squeezed[0].chip).toBe("Shorter: 30 s of 2 min");
    expect(limitsWord(squeezed)).toBe("shorter");
    // Nothing is said about a replay that is off.
    expect(replayLimits(stats({ state: "idle", protect: "x", protect_level: 2, ring_squeezed: true }), S())).toEqual([]);
  });
});
