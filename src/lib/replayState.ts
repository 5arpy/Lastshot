/**
 * One truth for "is the instant replay on?" (beta 1, 2026-11-30: the top pill
 * said off while Home said recovering, and Save was refused although the
 * engine still held the replay). Every surface reads `replayStatus(stats)`:
 * the engine's own `stats.replay` (media/replay_status.rs) when it sends one,
 * else the same rules from the raw state (the simulated engine, an old build).
 */
import type { EngineStats, ReplayPhase, ReplayStatus } from "./types";

type Stats = Pick<EngineStats, "state" | "ring_frames" | "buffered_seconds" | "privacy_active" | "last_error" | "notice"> &
  Partial<Pick<EngineStats, "replay" | "replay_paused" | "memory_paused">>;

const KEEPS_TRYING = "Lastshot keeps trying by itself; what the replay held can still be saved.";

export function replayStatus(stats: Stats | null | undefined): ReplayStatus {
  if (!stats) return { phase: "off", switch_on: false, can_save: false, held_seconds: 0, reason: null, next: null, since_seconds: 0 };
  if (stats.replay) return stats.replay;
  const holds = (stats.ring_frames ?? 0) > 0;
  let phase: ReplayPhase;
  let reason: string | null = null;
  let next: string | null = null;
  switch (stats.state) {
    case "buffering":
    case "flushing":
      if (stats.privacy_active) {
        phase = "paused";
        reason = "No game is in front (Pause outside games).";
      } else if (stats.memory_paused) {
        phase = "paused";
        reason = "Memory is almost full.";
        next = "It goes on by itself when memory frees up.";
      } else if (stats.replay_paused) {
        phase = "paused";
        reason = "Paused to leave the game room.";
      } else phase = "on";
      break;
    case "starting":
      phase = "starting";
      break;
    case "recovering":
      phase = "recovering";
      reason = stats.notice ?? stats.last_error ?? "Capture stopped working.";
      next = KEEPS_TRYING;
      break;
    case "error":
      phase = "failed";
      reason = stats.last_error ?? "The replay could not start.";
      next = "Turn it on again to try once more.";
      break;
    default:
      phase = "off";
  }
  const switch_on = phase === "starting" || phase === "on" || phase === "paused" || phase === "recovering";
  return {
    phase,
    switch_on,
    can_save: holds && phase !== "off",
    held_seconds: holds ? stats.buffered_seconds : 0,
    reason,
    next,
    since_seconds: 0,
  };
}

/** The top pill's words and tone, from the one status. */
export function replayPill(r: ReplayStatus): { text: string; short: string; tone: "on" | "warn" | "off" } {
  switch (r.phase) {
    case "on":
      return { text: "Instant replay on", short: "On", tone: "on" };
    case "starting":
      return { text: "Instant replay starting", short: "Starting", tone: "on" };
    case "paused":
      return { text: "Instant replay paused", short: "Paused", tone: "warn" };
    case "recovering":
      return { text: "Instant replay recovering", short: "Fixing", tone: "warn" };
    case "failed":
      return { text: "Instant replay stopped", short: "Stopped", tone: "warn" };
    default:
      return { text: "Instant replay off", short: "Off", tone: "off" };
  }
}

/** "Why and what next" in one line for a tooltip or a status line. */
export function replayWhy(r: ReplayStatus): string | null {
  const parts = [r.reason, r.next].filter((x): x is string => !!x);
  return parts.length ? parts.join(" ") : null;
}
