import { describe, expect, it } from "vitest";
import { replayPill, replayStatus, replayWhy } from "./replayState";
import type { EngineStats, ReplayStatus } from "./types";

const base = { state: "buffering", ring_frames: 600, buffered_seconds: 10, privacy_active: false, last_error: null, notice: null } as Pick<
  EngineStats,
  "state" | "ring_frames" | "buffered_seconds" | "privacy_active" | "last_error" | "notice"
>;

describe("replayStatus: one truth for every surface", () => {
  it("prefers the engine's own status", () => {
    const replay: ReplayStatus = { phase: "recovering", switch_on: true, can_save: true, held_seconds: 8, reason: "No picture", next: "Lastshot keeps trying.", since_seconds: 40 };
    const r = replayStatus({ ...base, state: "error", replay });
    expect(r).toBe(replay);
    // The beta bug: the pill and Home read the same thing now.
    expect(replayPill(r).text).toBe("Instant replay recovering");
    expect(replayPill(r).tone).toBe("warn");
    expect(replayWhy(r)).toBe("No picture Lastshot keeps trying.");
  });

  it("derives the same rules without one (simulated engine)", () => {
    expect(replayStatus({ ...base }).phase).toBe("on");
    expect(replayStatus({ ...base, state: "flushing" }).switch_on).toBe(true);
    const rec = replayStatus({ ...base, state: "recovering", notice: "Your graphics driver reset." });
    expect(rec).toMatchObject({ phase: "recovering", switch_on: true, can_save: true, held_seconds: 10, reason: "Your graphics driver reset." });
    expect(replayStatus({ ...base, privacy_active: true }).phase).toBe("paused");
    expect(replayStatus({ ...base, state: "starting", ring_frames: 0 })).toMatchObject({ phase: "starting", switch_on: true, can_save: false });
    expect(replayStatus({ ...base, state: "error", last_error: "No graphics card" })).toMatchObject({ phase: "failed", switch_on: false, reason: "No graphics card" });
    expect(replayStatus({ ...base, state: "idle", ring_frames: 0 })).toMatchObject({ phase: "off", switch_on: false, can_save: false });
    expect(replayStatus(null).phase).toBe("off");
  });

  it("words the pill for every phase", () => {
    const words = (["off", "starting", "on", "paused", "recovering", "failed"] as const).map(
      (phase) => replayPill({ phase, switch_on: false, can_save: false, held_seconds: 0, reason: null, next: null, since_seconds: 0 }).short,
    );
    expect(words).toEqual(["Off", "Starting", "On", "Paused", "Fixing", "Stopped"]);
  });
});
