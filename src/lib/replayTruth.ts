/**
 * What instant replay and recordings really do, worked out once for every surface (Home, the hub's quick settings,
 * Settings, the top pill, toasts). The user, 2026-12-07: "I set 144 fps and 2 min on Home, it says 144 fps and 2m,
 * and I get 60 fps and 1 min. Again." Rules of the area: a chip says what the next clip gets; anything that lowers
 * or shortens the replay says so in plain words with the way back; a change applies at once (the engine restarts
 * and keeps what it holds, `Settings::engine_changed` in settings.rs) or says when it will.
 */
import type { AppSettings, EngineStats, MonitorInfo } from "./types";
import { QUALITY_LEVELS, qualityPatch, type QualityContext, type QualityLevel } from "./recordOptions";
import { lengthText } from "./quality";
import { formatBytes } from "./format";
import { replayStatus, replayWhy } from "./replayState";

/** Light recording for games holds a replay to 1080p / 60 fps (720p / 30 fps on a graphics chip inside the CPU): settings.rs apply_performance_caps, recorder.rs. */
export const LIGHT_FPS = 60;
export const LIGHT_FPS_IGPU = 30;

/** The frame-rate choices, the same on Home, the hub and Settings (the screen's own rate is added when it is another). */
export const FPS_CHOICES = [30, 60, 120, 144];
/** The length choices, the same on Home, the hub and Settings (any other length can be typed, 5 s to 60 min). */
export const LENGTH_CHOICES = [15, 30, 60, 120, 300, 600];

type FpsSettings = Pick<AppSettings, "targetFps" | "performanceMode">;

/** The frame rate the engine records for these settings, and whether Light recording holds it below the pick. */
export function fpsNow(s: FpsSettings, integrated = false): { fps: number; cap: number; capped: boolean } {
  const cap = s.performanceMode ? (integrated ? LIGHT_FPS_IGPU : LIGHT_FPS) : 0;
  const fps = cap ? Math.min(s.targetFps, cap) : s.targetFps;
  return { fps, cap, capped: cap > 0 && s.targetFps > cap };
}

/**
 * The patch for "record at f fps". Above Light recording's cap it also turns Light recording off, so the pick is
 * what the replay records (the menu says so before the click, a toast after, Ctrl+Z puts both back).
 */
export function fpsPatch(s: FpsSettings, f: number, integrated = false): Partial<AppSettings> {
  const { cap } = fpsNow(s, integrated);
  return cap && f > cap ? { targetFps: f, performanceMode: false } : { targetFps: f };
}

/** The frame-rate choices for a screen: the usual ones plus the screen's own refresh rate (165, 240) when it is not one of them. */
export function fpsChoices(refreshHz?: number | null): number[] {
  const hz = Math.round(refreshHz ?? 0);
  const all = hz >= 30 && hz <= 240 && !FPS_CHOICES.includes(hz) ? [...FPS_CHOICES, hz] : [...FPS_CHOICES];
  return all.sort((a, b) => a - b);
}

/** "Your screen shows 120 Hz: above that a clip only repeats frames." when the pick is above the screen (OBS gives the same hint). */
export function refreshNote(fps: number, refreshHz?: number | null): string | null {
  const hz = Math.round(refreshHz ?? 0);
  return hz > 0 && fps > hz ? `Your screen shows ${hz} Hz: above ${hz} fps a clip only repeats frames.` : null;
}

// ------------------------------------------------------------ changes that restart the engine

type EngineSettings = Pick<
  AppSettings,
  "targetFps" | "performanceMode" | "bitrateKbps" | "codec" | "monitorIndex" | "rateControl" | "cqpLevel" | "keyframeSeconds" | "encoderPreset" | "encoderBackend" | "audioKbps" | "audioMono"
>;

/** What the engine is started with, compared after Light recording's cap (the mirror of `Settings::engine_changed`). */
function engineKey(s: Partial<EngineSettings>): string {
  const perf = !!s.performanceMode;
  const fps = s.targetFps ?? 60;
  return JSON.stringify([
    perf ? Math.min(fps, LIGHT_FPS) : fps,
    s.bitrateKbps,
    s.codec,
    s.monitorIndex,
    perf,
    s.rateControl,
    s.cqpLevel,
    s.keyframeSeconds,
    s.encoderPreset,
    s.encoderBackend,
    s.audioKbps,
    s.audioMono,
  ]);
}

/** True when this patch changes what the running engine records (it restarts at once and keeps what it holds). */
export function engineChanged(patch: Partial<AppSettings>, cur: Partial<AppSettings>): boolean {
  return engineKey(cur as Partial<EngineSettings>) !== engineKey({ ...cur, ...patch } as Partial<EngineSettings>);
}

// ------------------------------------------------------------ quality

/** The picture a quality level is sized for: the chosen screen's own size (stable, also with the replay off), else what the engine encodes, else 1080p. */
export function qualityContext(
  s: Pick<AppSettings, "targetFps" | "performanceMode" | "codec" | "monitorIndex">,
  opts: { monitors?: MonitorInfo[] | null; stats?: Pick<EngineStats, "width" | "height" | "integrated_gpu" | "state"> | null; gentle?: boolean } = {},
): QualityContext {
  const mon = opts.monitors?.find((m) => m.index === s.monitorIndex);
  const live = opts.stats && opts.stats.state !== "idle" && opts.stats.width > 0;
  const width = mon?.width ?? (live ? opts.stats!.width : 0);
  const height = mon?.height ?? (live ? opts.stats!.height : 0);
  return {
    width,
    height,
    fps: fpsNow(s, !!opts.stats?.integrated_gpu).fps,
    codec: s.codec,
    lightRecording: s.performanceMode,
    gentle: !!opts.gentle,
  };
}

type QualitySettings = Pick<AppSettings, "recordQuality" | "bitrateKbps" | "rateControl" | "cqpLevel">;

/**
 * The quality level the settings are at now: the level the user picked while the bitrate still is that level's
 * (within 15 %: the picture size can be read a little differently), else "custom". Every surface shows this one.
 */
export function qualityNow(s: QualitySettings, c: QualityContext): QualityLevel | "custom" {
  if (s.rateControl === "cqp" || s.recordQuality === "custom" || !s.recordQuality) return "custom";
  const want = qualityPatch(s.recordQuality, c).bitrateKbps;
  return Math.abs(s.bitrateKbps - want) <= want * 0.15 ? s.recordQuality : "custom";
}

/** "Max", or "Custom (18 Mbit/s)" / "CQ 23" when the values are the user's own. */
export function qualityWords(s: QualitySettings, c: QualityContext): string {
  const q = qualityNow(s, c);
  if (q !== "custom") return QUALITY_LEVELS.find((l) => l.value === q)!.label;
  if (s.rateControl === "cqp") return `CQ ${s.cqpLevel}`;
  const m = s.bitrateKbps / 1000;
  return `${m >= 10 || Number.isInteger(m) ? Math.round(m) : m.toFixed(1)} Mbit/s`;
}

/**
 * A patch that changes the frame rate, the codec, Light recording or the screen keeps a picked quality level:
 * "Max" stays Max at 144 fps (the bitrate follows), instead of becoming a custom bitrate nobody picked.
 */
export function keepQuality(
  patch: Partial<AppSettings>,
  s: AppSettings,
  ctx: (next: AppSettings) => QualityContext,
): Partial<AppSettings> {
  if (patch.bitrateKbps !== undefined || patch.recordQuality !== undefined || patch.rateControl !== undefined) return patch;
  if (!("targetFps" in patch || "performanceMode" in patch || "codec" in patch || "monitorIndex" in patch)) return patch;
  const level = qualityNow(s, ctx(s));
  if (level === "custom") return patch;
  const next = { ...s, ...patch };
  const q = qualityPatch(level, ctx(next), s.rateControl);
  return q.bitrateKbps === s.bitrateKbps ? patch : { ...patch, bitrateKbps: q.bitrateKbps };
}

// ------------------------------------------------------------ memory

/** Capture and the encoder, over the kept video (measured in the sandbox: 30 s at 12 Mbit/s and 60 fps took 194 MB over the app at rest). */
const REPLAY_BASE_BYTES = 125 * 1024 * 1024;

/**
 * The memory instant replay takes at this length and bitrate: the engine's ceiling for the kept video
 * (recorder.rs ring_cap_mb: 1.6 times the bitrate, for the moments a busy picture needs more) plus capture and the
 * encoder. One figure on Home, the chooser and Settings (2026-12-07: three surfaces said 262, 572 and 697 MB).
 */
export function replayMemoryBytes(seconds: number, bitrateKbps: number): number {
  return ((Math.max(0, seconds) * Math.max(0, bitrateKbps) * 1000) / 8) * 1.6 + REPLAY_BASE_BYTES;
}

/** "about 262 MB of memory" */
export function replayMemoryText(seconds: number, bitrateKbps: number): string {
  return `about ${formatBytes(replayMemoryBytes(seconds, bitrateKbps), 0)} of memory`;
}

/** The part a long replay keeps in memory when the rest is on disk (disk_ring.rs HEAD_SECONDS). */
const HEAD_SECONDS = 20;

/**
 * Where a replay of this length keeps its history and what that takes, by the engine's own rule (disk_ring.rs plan):
 * "Automatic" moves the older part to disk once the replay would take more than 768 MB (or the memory limit).
 * 2026-12-07: Home said "about 3.9 GB of memory" for a 10 min replay that keeps 20 s in memory and the rest on disk.
 */
export function replayUseText(
  s: Pick<AppSettings, "bufferSeconds" | "bitrateKbps"> & Partial<Pick<AppSettings, "audioKbps" | "replayStore">>,
  ceilingBytes = 0,
): string {
  const kbps = (s.bitrateKbps || 0) + (s.audioKbps || 192);
  const need = ((s.bufferSeconds * kbps * 1000) / 8) * 1.3;
  const store = s.replayStore ?? "auto";
  const autoLimit = Math.min(ceilingBytes || 768 * 2 ** 20, 768 * 2 ** 20);
  const disk = store === "disk" ? s.bufferSeconds > HEAD_SECONDS : store === "memory" ? false : need > autoLimit;
  if (!disk) return replayMemoryText(s.bufferSeconds, s.bitrateKbps);
  const onDisk = ((s.bufferSeconds - HEAD_SECONDS) * kbps * 1000) / 8;
  return `${replayMemoryText(HEAD_SECONDS, s.bitrateKbps)} and ${formatBytes(onDisk, onDisk >= 2 ** 30 ? 1 : 0)} on disk`;
}

// ------------------------------------------------------------ what lowers or shortens the replay now

export interface ReplayLimit {
  id: "cap" | "guard" | "guard-pause" | "memory" | "memory-pause" | "eco" | "fits" | "disk" | "running";
  /** A few words for a chip ("60 fps: Light recording"). */
  chip: string;
  /** The whole sentence: what happens, why, and how it comes back. */
  why: string;
  /** Where it is changed: a Settings page and row, or a patch that undoes it at once. */
  fix?: { label: string; page?: string; patch?: Partial<AppSettings> };
}

type LimitStats = Pick<EngineStats, "state" | "target_fps" | "buffer_seconds" | "buffered_seconds" | "ring_bytes" | "integrated_gpu"> &
  Partial<
    Pick<
      EngineStats,
      "protect" | "protect_level" | "ring_squeezed" | "memory_paused" | "replay_disk_full" | "bitrate_kbps" | "ring_cap_bytes" | "replay_disk_bytes" | "replay_disk_seconds" | "replay_store_note"
    >
  >;

/**
 * How long a replay kept only in memory can be under its memory limit (disk_ring.rs plan: memory only holds
 * need.min(ceiling), so a 10 min replay under a 1 GB limit silently held about 3 min). Null when it holds the whole length.
 */
export function memoryFits(
  stats: Pick<LimitStats, "buffer_seconds" | "bitrate_kbps" | "ring_cap_bytes" | "replay_disk_bytes" | "replay_disk_seconds" | "ring_squeezed" | "replay_store_note">,
  audioKbps = 192,
): number | null {
  const cap = stats.ring_cap_bytes ?? 0;
  const kbps = (stats.bitrate_kbps ?? 0) + (audioKbps || 192);
  if (!cap || !stats.bitrate_kbps || !stats.buffer_seconds || stats.ring_squeezed) return null;
  // The older part is on disk (its memory part is only the newest 20 s, so its cap says nothing about the length);
  // the engine's note says so from the start, before the disk part has any bytes (disk_ring.rs plan).
  if (stats.replay_disk_bytes || stats.replay_disk_seconds || / on disk, /.test(stats.replay_store_note ?? "")) return null;
  const fits = Math.floor(cap / ((kbps * 1000) / 8));
  return fits < stats.buffer_seconds * 0.95 ? fits : null;
}

/**
 * Everything that makes the replay lower or shorter than the settings say, right now, each with its way back.
 * Empty when the replay records exactly what was picked. Home's status line and the top pill read this.
 */
export function replayLimits(
  stats: LimitStats,
  s: Pick<AppSettings, "targetFps" | "performanceMode" | "bufferSeconds"> & Partial<Pick<AppSettings, "audioKbps" | "replayStore">>,
  eco?: { active: boolean; reason: string } | null,
): ReplayLimit[] {
  const out: ReplayLimit[] = [];
  const running = stats.state !== "idle" && stats.state !== "error";
  const f = fpsNow(s, !!stats.integrated_gpu);
  if (f.capped) {
    out.push({
      id: "cap",
      chip: `${f.fps} fps: Light recording`,
      why: `You picked ${s.targetFps} fps. Light recording for games holds replays and recordings at ${f.fps} fps${stats.integrated_gpu ? " and 720p on this graphics chip" : " and 1080p"}, so your game keeps its frames.`,
      fix: { label: `Record at ${s.targetFps} fps`, patch: { performanceMode: false } },
    });
  }
  // The resource guard's step (recorder.rs protect_factors): 1 halves a frame rate above 30, 2 also lowers the bitrate,
  // 3 pauses. Step 1 at 30 fps turns nothing down ("runs as set"): not a limit.
  const level = stats.protect_level ?? (stats.protect ? 1 : 0);
  if (running && stats.protect && (level >= 2 || stats.target_fps > 30)) {
    const pause = level >= 3;
    out.push({
      id: pause ? "guard-pause" : "guard",
      chip: pause
        ? "Paused for the game"
        : level >= 2
          ? stats.target_fps > 30
            ? `${Math.floor(stats.target_fps / 2)} fps, lower quality for the game`
            : "Lower quality for the game"
          : `${Math.floor(stats.target_fps / 2)} fps for the game`,
      why: `${stats.protect} You can turn this off in Settings, App, Performance and memory ("When the PC runs short").`,
      fix: { label: "Change", page: "app#when-the-pc-runs-short" },
    });
  }
  if (running && stats.memory_paused) {
    out.push({
      id: "memory-pause",
      chip: "Paused: memory full",
      why: "Memory is almost full, so the replay is paused to keep the PC under 90 % used. What it holds can still be saved; it goes on by itself when memory frees up. A recording is never paused.",
      fix: { label: "Change", page: "recording#shorter-replay-on-low-battery-or-low-memory" },
    });
  } else if (running && stats.ring_squeezed) {
    out.push({
      id: "memory",
      chip: `Shorter: ${lengthText(Math.round(stats.buffered_seconds))} of ${lengthText(stats.buffer_seconds)}`,
      why: `Free memory ran short, so the replay gave back its oldest part: it holds ${lengthText(Math.round(stats.buffered_seconds))} of the ${lengthText(stats.buffer_seconds)} you set. It grows back when memory is free again. Off in Settings, Instant replay ("Shorter replay on low battery or low memory").`,
      fix: { label: "Change", page: "recording#shorter-replay-on-low-battery-or-low-memory" },
    });
  }
  if (running && eco?.active) {
    out.push({
      id: "eco",
      chip: `Shorter: ${eco.reason === "battery" ? "battery" : "low memory"}`,
      why: `A shorter replay while ${eco.reason === "battery" ? "the battery is low" : "memory is low"}; it goes back to ${lengthText(s.bufferSeconds)} by itself. Off in Settings, Instant replay ("Shorter replay on low battery or low memory").`,
      fix: { label: "Change", page: "recording#shorter-replay-on-low-battery-or-low-memory" },
    });
  }
  const fits = running && !stats.memory_paused ? memoryFits(stats, s.audioKbps) : null;
  if (fits !== null) {
    const memOnly = s.replayStore === "memory";
    out.push({
      id: "fits",
      chip: `Shorter: memory holds ${lengthText(fits)}`,
      why: `The replay's memory limit holds about ${lengthText(fits)} at this quality, not the ${lengthText(stats.buffer_seconds)} you set${
        memOnly ? ", and it is set to keep everything in memory" : ""
      }. ${memOnly ? "Keeping the older part on disk gives the whole length." : "Raise the memory limit, lower the quality, or free some space on the drive so the older part can go to disk."}`,
      fix: memOnly
        ? { label: "Keep the older part on disk", patch: { replayStore: "auto" } }
        : { label: "Change", page: "recording#memory-for-the-replay" },
    });
  }
  if (running && stats.replay_disk_full) {
    out.push({
      id: "disk",
      chip: "Shorter: drive full",
      why: "The drive is short of space, so the replay holds less than its length. Free some space or pick a shorter length.",
      fix: { label: "Change", page: "recording#where-the-replay-is-kept" },
    });
  }
  return out;
}

/**
 * The hub's few words for the replay, the same states as the window's pill (2026-12-07: the hub said "Replay on" in green
 * while the replay was paused for the game or held 30 s of 2 min).
 */
export function replayBrief(
  stats: EngineStats | null,
  s: (Pick<AppSettings, "targetFps" | "performanceMode" | "bufferSeconds"> & Partial<Pick<AppSettings, "audioKbps" | "replayStore">>) | null,
): { word: string; tone: "on" | "warn" | "off"; title: string } {
  const r = replayStatus(stats);
  if (!stats || !s) return { word: r.can_save ? "Replay on" : "Replay off", tone: r.can_save ? "on" : "off", title: "" };
  const limits = replayLimits(stats, s);
  const low = r.phase === "on" ? limitsWord(limits) : null;
  const why = limits.filter((l) => l.id !== "cap").map((l) => ` ${l.why}`).join("");
  if (r.phase === "paused") return { word: "Replay paused", tone: "warn", title: `Instant replay is paused.${why || ` ${replayWhy(r) ?? ""}`}`.trim() };
  if (r.phase === "on")
    return {
      word: low ? `Replay ${low}` : "Replay on",
      tone: low ? "warn" : "on",
      title: `Instant replay is on, keeping the last ${lengthText(stats.buffer_seconds || s.bufferSeconds)} at ${pillFps(stats.target_fps || fpsNow(s, !!stats.integrated_gpu).fps, limits)}.${why}`,
    };
  if (r.phase === "starting" || r.phase === "recovering") return { word: "Replay starting", tone: "warn", title: replayWhy(r) ?? "Instant replay is starting." };
  if (r.phase === "failed") return { word: "Replay stopped", tone: "warn", title: replayWhy(r) ?? "Instant replay stopped." };
  return { word: "Replay off", tone: "off", title: "Instant replay is off: nothing is kept." };
}

/** The frame rate a running replay records now: the resource guard halves a rate above 30 (recorder.rs protect_factors). */
export function pillFps(fps: number, limits: ReplayLimit[]): string {
  return limits.some((l) => l.id === "guard") && fps > 30 ? `${Math.floor(fps / 2)} fps for now (${fps} set)` : `${fps} fps`;
}

/** The top pill's extra words when the replay runs lower or shorter than set ("Instant replay on · lowered"). */
export function limitsWord(limits: ReplayLimit[]): string | null {
  // Light recording's cap is a setting the fps chip shows where it is picked; the pill names what happens on its own.
  const now = limits.filter((l) => l.id !== "cap");
  if (!now.length) return null;
  if (now.some((l) => l.id === "guard-pause" || l.id === "memory-pause")) return null; // the phase says "paused" already
  return now.every((l) => l.id === "memory" || l.id === "eco" || l.id === "fits" || l.id === "disk") ? "shorter" : "lowered";
}
