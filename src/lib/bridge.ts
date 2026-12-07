/**
 * Single typed entry point for everything the UI needs from the backend.
 *
 * Under Tauri v2 (`withGlobalTauri: true`) it calls the Rust commands through
 * `window.__TAURI__`. In a plain browser it transparently drives `simEngine`,
 * so the exact same components run in both environments with no branching in
 * the view layer.
 */

import { simEngine } from "./simEngine";
import { simRecordSettings, simSourcesView, simStreamLevels, simTracksNow } from "./simRecord";
import { fileRoute } from "./fileKinds";
import type { DeleteReport } from "./permDelete";
import { endDragOut, noteDragOut } from "./dragOut";
import type { DrawBarCmd, DrawBarState } from "../present/DrawToolbar";
import { recordShared } from "./shareLog";
import { isDiscordWebhook } from "./discordWebhook";
import type {
  RecentShot,
  LibraryDelta,
  LibrarySnapshot,
  AppSettings,
  SourcesView,
  StreamLevel,
  TrackPreview,
  AudioDevice,
  CaptureProfile,
  ClipMetadata,
  ClipSavedPayload,
  EngineStats,
  BackgroundStatus,
  DiscordStatus,
  ForegroundGame,
  MonitorInfo,
  CaptureSource,
  WindowInfo,
  PowerState,
  ProfileMapEntry,
  ShrinkProgress,
  ShrinkResult,
  QuickEditArgs,
  QuickEditDone,
  CutKeys,
  ExportSegment,
  CropRect,
  PresentInfo,
  SnipCapture,
  SnipOpen,
  SnipDone,
  DrawBarInfo,
  SnipKeyAction,
  SaveKey,
  OcrResult,
  BarState,
  MediaInfo,
  EmbeddedSubtitleTrack,
  FileMediaInfo,
  RenderProject,
  DiskInfo,
  RecordingStatus,
  SplitResult,
  TrimResult,
  EncoderCaps,
  Diagnosis,
  FixResult,
  RepairProgress,
  Notice,
  ProjectFile,
} from "./types";
import { DEFAULT_RECORD_NAME, recordNameError, renderRecordName } from "./recordOptions";

type TauriGlobal = {
  core: {
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    convertFileSrc?: (filePath: string, protocol?: string) => string;
  };
  event: {
    listen: <T>(
      event: string,
      handler: (e: { payload: T }) => void,
    ) => Promise<() => void>;
    emitTo: (target: string, event: string, payload?: unknown) => Promise<void>;
    emit?: (event: string, payload?: unknown) => Promise<void>;
  };
  window?: {
    getCurrentWindow: () => {
      minimize: () => Promise<void>;
      toggleMaximize: () => Promise<void>;
      isMaximized?: () => Promise<boolean>;
      onResized?: (h: () => void) => Promise<() => void>;
      hide: () => Promise<void>;
      show: () => Promise<void>;
      setFocus: () => Promise<void>;
      startDragging: () => Promise<void>;
      label: string;
    };
  };
};

declare global {
  interface Window {
    __TAURI__?: TauriGlobal;
    __TAURI_INTERNALS__?: unknown;
  }
}

export const isTauri = (): boolean =>
  typeof window !== "undefined" &&
  (typeof window.__TAURI__ !== "undefined" ||
    typeof window.__TAURI_INTERNALS__ !== "undefined");

/** Label of the window this page runs in ("main", "snip"), or null in a browser. */
export function currentWindowLabel(): string | null {
  try {
    return window.__TAURI__?.window?.getCurrentWindow().label ?? null;
  } catch {
    return null;
  }
}

/** Shows and focuses the window this page runs in (no-op in a browser). */
export async function showCurrentWindow(): Promise<void> {
  const w = window.__TAURI__?.window?.getCurrentWindow();
  if (!w) return;
  // Shown and brought to the front by the app, never with an injected key
  // press (tao's setFocus fallback sends a fake Alt).
  await window.__TAURI__!.core.invoke("shell_focus_self").catch(async () => {
    await w.show();
  });
}

function tauri(): TauriGlobal {
  const t = window.__TAURI__;
  if (!t) throw new Error("Tauri API unavailable");
  return t;
}

export interface StartupStatus {
  runKey: boolean;
  task: boolean;
  taskCurrent: boolean;
  watchdog: boolean;
  starts: { unix: number; kind: string; previousEndedUnexpectedly: boolean }[];
  uptimeSecs: number;
  now: number;
}
export interface GuardStatus {
  on: boolean;
  level: number;
  lines: string[];
  ramPct: number;
  cpuPct: number;
  gpuPct: number | null;
  vramPct: number | null;
  diskFreeGb: number | null;
  lastAction: string | null;
}
/** A Start fresh backup (Settings › App). */
export interface FreshBackup {
  name: string;
  path: string;
  /** Seconds since 1970, when it was made. */
  unix: number;
  /** Why it was made ("Start fresh", "before restoring ..."). */
  note: string;
}

export interface RecorderHealth {
  lastStop: { at: number; totalMs: number; recordingMs: number; soundMs: number; captureMs: number; stuck: string[] } | null;
  stuckNow: string | null;
  now: number;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return tauri().core.invoke<T>(cmd, args);
}

/**
 * The app's local media server (`media_server.rs`): files stream from worker
 * threads over 127.0.0.1 instead of the `asset:` protocol, whose handler runs
 * on the app's main thread and read up to 1 MB per request before answering
 * (a 700 MB fragmented MP4 never showed a frame in 60 s that way). Asked once
 * per page; until it answers (or when it could not start) files go through
 * `asset:` as before.
 */
let mediaBase: string | null = null;
let mediaBaseAsk: Promise<string | null> | null = null;
export function mediaReady(): Promise<string | null> {
  if (mediaBase) return Promise.resolve(mediaBase);
  if (!isTauri()) return Promise.resolve(null);
  mediaBaseAsk ??= tauri()
    .core.invoke<string | null>("media_base")
    .then((b) => (mediaBase = typeof b === "string" && b.startsWith("http://127.0.0.1:") ? b : null))
    .catch(() => null);
  return mediaBaseAsk;
}
/** Whether files already go through the media server (else `asset:`). */
export function mediaServed(): boolean {
  return !!mediaBase;
}
if (typeof window !== "undefined" && isTauri()) void mediaReady();

/**
 * Converts an absolute Windows path into something the webview may load:
 * the media server's URL, or the `asset:` custom protocol (scoped to the
 * Lastshot output folder and the files the user opened) before it answers.
 * In the browser there is no such thing, so callers fall back to the
 * simulated blob URL.
 */
export function assetUrl(path: string): string {
  if (!path) return "";
  if (isTauri()) {
    if (mediaBase) return mediaBase + encodeURIComponent(path);
    const convert = window.__TAURI__?.core.convertFileSrc;
    if (convert) return convert(path);
    return `http://asset.localhost/${encodeURIComponent(path)}`;
  }
  // A test page (progress/proof-viewer-m4) serves its own media: it sets this to map a name to a URL.
  return (window as unknown as { __lsAssetUrl?: (p: string) => string }).__lsAssetUrl?.(path) ?? "";
}

// ---------------------------------------------------------------------------
// Browser-side event fan-out (mirrors the Rust `app.emit` channels)
// ---------------------------------------------------------------------------

type Handler<T> = (payload: T) => void;
const localBus = new Map<string, Set<Handler<unknown>>>();

/** When this page got each capture open (Unix ms): the open's timeline in perf.log. */
const openGotAt = new Map<number, number>();
function noteOpenGot(seq: number) {
  openGotAt.set(seq, Date.now());
  if (openGotAt.size > 20) {
    const first = openGotAt.keys().next().value;
    if (first !== undefined) openGotAt.delete(first);
  }
}

function emitLocal<T>(channel: string, payload: T) {
  localBus.get(channel)?.forEach((h) => h(payload as unknown));
}

/** Browser sim: the library's deltas (the native feed's shape). */
let simSeq = 0;
function simDelta(d: Partial<LibraryDelta>) {
  emitLocal<LibraryDelta>(CHANNELS.libraryDelta, { seq: ++simSeq, added: [], changed: [], removed: [], renamed: [], dirs: [], folders: false, shots: false, reset: false, ...d });
}

function onLocal<T>(channel: string, handler: Handler<T>): () => void {
  const set = localBus.get(channel) ?? new Set();
  set.add(handler as Handler<unknown>);
  localBus.set(channel, set);
  return () => set.delete(handler as Handler<unknown>);
}

async function listen<T>(channel: string, handler: Handler<T>): Promise<() => void> {
  if (isTauri()) {
    const unlisten = await tauri().event.listen<T>(channel, (e) => handler(e.payload));
    return unlisten;
  }
  return onLocal(channel, handler);
}

/** How much of the recording bar shows (0 full, 1 timer only, 2 one tiny button) and whether it is locked. */
export interface BarMode {
  mode: number;
  locked: boolean;
}

export const CHANNELS = {
  renderProgress: "lastshot://render-progress",
  clipSaved: "lastshot://clip-saved",
  stats: "lastshot://stats",
  error: "lastshot://error",
  hotkey: "lastshot://hotkey",
  bufferState: "lastshot://buffer-state",
  shrinkProgress: "lastshot://shrink-progress",
  discordSendProgress: "lastshot://discord-send-progress",
  snipDone: "lastshot://snip-done",
  recording: "lastshot://recording",
  barMode: "lastshot://bar-mode",
  openFile: "lastshot://open-file",
  libraryChanged: "lastshot://library-changed",
  libraryDelta: "lastshot://library-delta",
  dragDrop: "tauri://drag-drop",
  notice: "lastshot://notice",
  repairProgress: "lastshot://repair-progress",
} as const;

export const RELEASES_URL = "https://github.com/5arpy/Lastshot/releases";
/** Both tracks (stable and pre-releases); `/releases/latest` skips betas. */
export const RELEASES_API = "https://api.github.com/repos/5arpy/Lastshot/releases?per_page=20";

/** A download's progress; the last event has `done` or `error`. */
interface UpdateProgressEvent {
  version: string;
  received: number;
  total: number;
  done?: { path: string; manual: boolean };
  error?: string;
}

/** The updater's one Rust command. */
function updateCmd<T = unknown>(what: string, a?: Record<string, unknown>): Promise<T> {
  return invoke<T>("update", { what, a: a ?? null });
}

/** How this copy of Lastshot updates (Rust `update`, action "info"). */
export interface UpdateInstallInfo {
  version: string;
  kind: "portable" | "installed" | "scoop" | "managed" | "dev";
  exe: string;
  writable: boolean;
  asset: "portable" | "installer" | "";
  kept: { version: string; path: string } | null;
  ready: { version: string; file: string; kind: string; when: string; older: boolean } | null;
  last: { phase: string; from: string; to: string; kind: string; message: string; unix: number } | null;
  downloading: boolean;
  test: boolean;
  testFeed: string | null;
}

/** Compares dotted versions ("1.10.0" > "1.9.2"). */
export function isNewerVersion(candidate: string, current: string): boolean {
  // Semver order: 1.2.3 core first; a pre-release ("2.0.0-beta.1") is older
  // than the same version without one, so a beta user is told when 2.0.0 is out.
  const split = (v: string) => {
    const s = v.trim().replace(/^v/i, "").split("+")[0];
    const dash = s.indexOf("-");
    const core = (dash < 0 ? s : s.slice(0, dash)).split(".").map((p) => parseInt(p, 10) || 0);
    const pre = dash < 0 ? [] : s.slice(dash + 1).split(".");
    return { core, pre };
  };
  const a = split(candidate);
  const b = split(current);
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i++) {
    const x = a.core[i] ?? 0;
    const y = b.core[i] ?? 0;
    if (x !== y) return x > y;
  }
  if (!a.pre.length || !b.pre.length) return !a.pre.length && b.pre.length > 0;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return false;
    if (y === undefined) return true;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y);
    if (nx !== ny) return ny; // numbers rank below words
    return x > y;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Default settings used before the backend answers (and in the browser)
// ---------------------------------------------------------------------------

export const DEFAULT_SETTINGS: AppSettings = {
  bufferSeconds: 60,
  targetFps: 60,
  bitrateKbps: 12_000,
  codec: "h264",
  recordingFormat: "mp4",
  remuxMkv: true,
  rateControl: "vbr",
  cqpLevel: 23,
  keyframeSeconds: 1,
  encoderPreset: "auto",
  audioKbps: 192,
  audioMono: false,
  encoderBackend: "auto",
  monitorIndex: 0,
  captureSystemAudio: true,
  captureMicrophone: false,
  outputDir: "C:\\Users\\You\\Videos\\Lastshot",
  hotkeySave: "Alt+C",
  hotkeyToggle: "Alt+Shift+C",
  openTrimmerAfterSave: true,
  minimizeToTray: true,
  keepWindowWarm: false,
  warmLoading: true,
  warmSkip: [],
  mediaDoubleClick: "none",
  autostartBuffer: true,
  playSaveSound: true,
  notifySound: false,
  notifyInfo: true,
  idleHubMinutes: 2,
  showUiInCaptures: false,
  clipWarn: "both",
  resourceGuard: true,
  resourceGuardMode: "protect",
  replayRamLimitMb: 0,
  alwaysOnTop: false,
  profiles: [
    {
      id: "default",
      name: "Default",
      bufferSeconds: 60,
      targetFps: 60,
      bitrateKbps: 12_000,
      codec: "h264",
    },
    {
      id: "competitivo",
      name: "Competitive",
      bufferSeconds: 30,
      targetFps: 60,
      bitrateKbps: 12_000,
      codec: "h264",
    },
    {
      id: "cine",
      name: "Cinematic",
      bufferSeconds: 120,
      targetFps: 60,
      bitrateKbps: 25_000,
      codec: "hevc",
    },
  ],
  profileMap: [],
  autoSwitchProfiles: false,
  launchAtStartup: false,
  autoCleanupDays: 0,
  cleanupMaxGb: 0,
  organizeByGame: true,
  autosaveOnGameExit: false,
  saveCard: "auto",
  saveCardSize: "normal",
  saveCardSeconds: 2,
  marksPreroll: 5,
  marksSaveClip: false,
  marksChime: false,
  saveCardCorner: "bottom-right",
  saveCardOpacity: 80,
  saveCardOff: [],
  saveCardNeverGames: [],
  replayStore: "auto",
  performanceMode: true,
  privacyPauseWhenUnfocused: false,
  discordPresence: true,
  discordShowGame: true,
  discordShowButton: true,
  discordShowIdle: false,
  discordSecondCard: false,
  discordAwayMinutes: 10,
  discordAwayMode: "hide",
  discordGames: [],
  discordNotGames: [],
  discordLearned: [],
  gameVolume: 100,
  micVolume: 100,
  micDeviceId: null,
  micDeviceIds: [],
  recordOwnSound: false,
  separateTracks: true,
  shareTracks: false,
  cleanVoice: false,
  adaptiveEco: false,
  ecoBatteryThresholdPct: 30,
  ecoRamFreeGbs: 4,
  checkUpdatesOnStartup: false,
  updateTrack: "auto",
  shareSizeMb: 20,
  discordChannels: [],
  hotkeySnip: "Ctrl+Alt+S",
  snipSaveToFolder: true,
  snipScope: "auto",
  snipInFullscreen: "shot",
  hubOpens: "hub",
  snipKeepReady: true,
  libraryFolders: [],
  hotkeyRecord: "Alt+R",
  hotkeyPause: "Alt+Shift+R",
  hotkeyMark: "",
  hotkeyUnmark: "",
  hotkeyRecMic: "",
  hotkeyLastOpen: "",
  hotkeyLastDelete: "",
  hotkeyCardHide: "",
  recordCountdown: 0,
  recordMaxMinutes: 0,
  recordMaxGb: 0,
  recordSplit: false,
  recordQuality: "balanced",
  recordOpenFolder: false,
  recordFileName: DEFAULT_RECORD_NAME,
  recordIfExists: "number",
  diskReserveMb: 1024,
  controlBar: "recording",
  studioLayers: "recording",
  captureSource: { kind: "display" },
  appAudio: { kind: "all" },
  captureCursor: true,
  explorerOpenWith: false,
  registerFileTypes: true,
  openOutsideIn: "window",
  reuseViewerWindow: false,
  pcIndex: { on: false, drives: [], capMb: 256 },
  screenshotDir: "",
  screenshotFormat: "png",
  screenshotQuality: 90,
  screenshotCopy: true,
  screenshotCopyPath: false,
  screenshotName: "",
  screenshotAfter: "",
  snipAfterArea: "",
  snipAfterLast: "",
  snipAfterWindow: "",
  snipWindowShadow: false,
  snipResize: "",
  snipPointer: false,
  snipDelaySecs: 5,
  recordingDir: "",
  streamerMode: false,
  wheelPolicy: "volume",
  shortcuts: {},
  uiScale: 1,
  tabUnloadMinutes: 0,
};

// Browser preview stand-in for screen recording.
const simMarks = { rec: 0, replay: 0 };
const simRec = { startedAt: 0, pausedAt: 0, pausedMs: 0, on: false, muted: false, countdownUntil: 0, cancelled: false };
/** Browser preview: about 12 Mbit/s, like the default bitrate. */
const SIM_BYTES_PER_S = 1_500_000;
function simBarState(): BarState {
  const now = Date.now();
  const ms = simRec.on
    ? (simRec.pausedAt || now) - simRec.startedAt - simRec.pausedMs
    : 0;
  const bytes = Math.round((ms / 1000) * SIM_BYTES_PER_S);
  const s = browserSettings;
  const left = [
    s.recordMaxMinutes > 0 ? s.recordMaxMinutes * 60 - ms / 1000 : Infinity,
    s.recordMaxGb > 0 ? (s.recordMaxGb * 1e9 - bytes) / SIM_BYTES_PER_S : Infinity,
  ];
  const secondsLeft = Math.min(...left);
  const name = renderRecordName(s.recordFileName || DEFAULT_RECORD_NAME, {
    app: "Desktop",
    at: new Date(simRec.startedAt || now),
    width: 1920,
    height: 1080,
    fps: s.targetFps,
    codec: s.codec,
    ext: s.recordingFormat,
  });
  return {
    recording: simRec.on
      ? {
          path: `C:\\Users\\You\\Videos\\Lastshot\\${name}`,
          file_name: name,
          seconds: ms / 1000,
          paused: simRec.pausedAt > 0,
          active: true,
          bytes,
          notice: null,
          ended: null,
          seconds_left: Number.isFinite(secondsLeft) ? Math.max(0, secondsLeft) : null,
        }
      : null,
    countdown: simRec.countdownUntil ? Math.max(0, (simRec.countdownUntil - now) / 1000) : null,
    micMuted: simRec.muted,
    micOn: s.captureMicrophone,
    replayOn: simEngine.isRunning(),
    markers: simRec.on ? simMarks.rec : 0,
    replayMarks: simMarks.replay,
    hotkeyRecord: s.hotkeyRecord,
    hotkeyPause: s.hotkeyPause,
    hotkeyMark: s.hotkeyMark,
    hotkeyRecMic: s.hotkeyRecMic,
    hotkeySave: s.hotkeySave,
    hotkeySnip: s.hotkeySnip,
    bytes,
  };
}

/** Browser preview of what this PC can encode. */
const SIM_CAPS: EncoderCaps = {
  codecs: [
    { codec: "h264", hardware: ["NVIDIA NVENC"], software: true },
    { codec: "hevc", hardware: ["NVIDIA NVENC"], software: false },
    { codec: "av1", hardware: [], software: false },
  ],
  sessions: 3,
};

let browserSettings: AppSettings = { ...DEFAULT_SETTINGS };

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

export const lastshot = {
  isTauri,

  async startBuffer(bufferSeconds: number, targetFps: number): Promise<EngineStats> {
    if (isTauri()) {
      return invoke<EngineStats>("start_replay_buffer", { bufferSeconds, targetFps });
    }
    const stats = await simEngine.start(bufferSeconds, targetFps);
    emitLocal(CHANNELS.bufferState, stats);
    return stats;
  },

  /** Restarts the engine with the saved settings; the replay keeps its history. */
  async restartBuffer(bufferSeconds: number, targetFps: number): Promise<EngineStats> {
    if (isTauri()) return invoke<EngineStats>("restart_replay_buffer", { bufferSeconds, targetFps });
    simEngine.stop();
    const stats = await simEngine.start(bufferSeconds, targetFps);
    emitLocal(CHANNELS.bufferState, stats);
    return stats;
  },

  async stopBuffer(): Promise<EngineStats> {
    if (isTauri()) return invoke<EngineStats>("stop_replay_buffer");
    const stats = simEngine.stop();
    emitLocal(CHANNELS.bufferState, stats);
    return stats;
  },

  async getStats(): Promise<EngineStats> {
    if (isTauri()) return invoke<EngineStats>("get_engine_stats");
    return simEngine.stats();
  },

  /** Debug: the recorder's counters (rebuilds per cause, encoder opens, failed encoders, replay memory). */
  async recorderCounters(): Promise<Record<string, unknown> | null> {
    if (isTauri()) return invoke<Record<string, unknown>>("recorder_counters");
    return null;
  },

  /** Shows the save card as a save would (Settings' "Show me"). */
  async previewSaveCard(over: { corner?: string; size?: string; opacity?: number } = {}): Promise<boolean> {
    if (isTauri()) return invoke<boolean>("preview_save_card", { corner: over.corner ?? null, size: over.size ?? null, opacity: over.opacity ?? null });
    return false;
  },

  /** Takes the save card (a preview) off the screen at once. */
  async hideSaveCard(): Promise<void> {
    if (isTauri()) await invoke("hide_save_card");
  },

  /** The game folders of the clips, for "Never show over these games". */
  async noticeGames(): Promise<string[]> {
    if (isTauri()) return invoke<string[]>("notice_games");
    return ["Valorant", "Counter-Strike 2", "Minecraft"];
  },

  async setBufferSeconds(seconds: number): Promise<void> {
    if (isTauri()) {
      await invoke("set_buffer_seconds", { seconds });
      return;
    }
    simEngine.setBufferSeconds(seconds);
    browserSettings = { ...browserSettings, bufferSeconds: seconds };
  },

  /**
   * The Alt+C flush. Returns the freshly written clip. `gameOverride` tags the
   * clip to a specific game (used by auto-save-on-game-exit, when the game is
   * no longer focused at flush time).
   */
  async saveInstantReplay(
    maxSeconds?: number,
    triggeredBy: string = "ui",
    gameOverride?: string,
  ): Promise<ClipMetadata> {
    if (isTauri()) {
      return invoke<ClipMetadata>("save_instant_replay", {
        maxSeconds,
        triggeredBy,
        gameOverride,
      });
    }
    const { clip, flushMs } = await simEngine.save(maxSeconds, gameOverride);
    simDelta({ added: [clip] });
    emitLocal<ClipSavedPayload>(CHANNELS.clipSaved, { clip, flushMs, triggeredBy });
    return clip;
  },

  async getClips(withThumbnails = false): Promise<ClipMetadata[]> {
    if (isTauri()) return invoke<ClipMetadata[]>("get_recorded_clips", { withThumbnails });
    return simEngine.list();
  },

  /** The live library: the whole list (from memory after the first scan) and its `seq`. `rescan` reads the folders again. */
  async getLibrary(rescan = false): Promise<LibrarySnapshot> {
    if (isTauri()) return invoke<LibrarySnapshot>("get_library", { rescan });
    return { seq: simSeq, clips: await simEngine.list() };
  },
  /** The live library's changes, batched and numbered. */
  onLibraryDelta(handler: (d: LibraryDelta) => void): Promise<() => void> {
    return listen<LibraryDelta>(CHANNELS.libraryDelta, handler);
  },
  /** The folders this window shows (folder views, a playlist): changes there arrive as deltas too. */
  async libraryWatchDirs(dirs: string[]): Promise<void> {
    if (isTauri()) await invoke("library_watch_dirs", { dirs });
  },

  /**
   * Decodes one clip's thumbnail on demand (hardware decode in Rust). The
   * gallery calls this lazily per visible card instead of baking every
   * thumbnail into the initial scan — thousands of clips stay instant.
   */
  async getClipThumbnail(path: string, atSeconds = 1): Promise<string | null> {
    if (isTauri()) {
      return invoke<string>("get_clip_thumbnail", { path, atSeconds }).catch(() => null);
    }
    // Browser sim: thumbnails are already inlined by simEngine.save().
    return simEngine.find(path)?.thumbnail ?? null;
  },

  /** Splits a clip in two at `atSeconds` (two stream-copy trims, one task). */
  async splitClip(sourcePath: string, atSeconds: number): Promise<SplitResult> {
    if (isTauri()) {
      return invoke<SplitResult>("split_clip", { sourcePath, atSeconds });
    }
    // Browser sim: two in-memory trims, mirroring the native result shape.
    const a = simEngine.trim(sourcePath, 0, atSeconds);
    const b = simEngine.trim(sourcePath, atSeconds, simEngine.find(sourcePath)?.duration_seconds ?? atSeconds + 1);
    return {
      partA: {
        path: a.path,
        file_name: a.file_name,
        duration_seconds: a.duration_seconds,
        size_bytes: a.size_bytes,
        elapsed_ms: 0,
        snapped_start_seconds: 0,
      },
      partB: {
        path: b.path,
        file_name: b.file_name,
        duration_seconds: b.duration_seconds,
        size_bytes: b.size_bytes,
        elapsed_ms: 0,
        snapped_start_seconds: atSeconds,
      },
    };
  },

  async trimClip(
    sourcePath: string,
    startTime: number,
    endTime: number,
    overwrite = false,
  ): Promise<TrimResult> {
    if (isTauri()) {
      return invoke<TrimResult>("trim_clip", {
        sourcePath,
        startTime,
        endTime,
        overwrite,
      });
    }
    const t0 = performance.now();
    const clip = simEngine.trim(sourcePath, startTime, endTime);
    return {
      path: clip.path,
      file_name: clip.file_name,
      duration_seconds: clip.duration_seconds,
      size_bytes: clip.size_bytes,
      elapsed_ms: performance.now() - t0,
      snapped_start_seconds: startTime,
    };
  },

  async deleteClip(path: string): Promise<void> {
    if (isTauri()) {
      await invoke("delete_clip", { path });
      return;
    }
    simEngine.delete(path);
    simDelta({ removed: [path] });
  },

  /** Deletes many clips at once; resolves to how many were removed. */
  async deleteClips(paths: string[]): Promise<number> {
    if (isTauri()) return invoke<number>("delete_clips", { paths });
    let n = 0;
    for (const p of paths) {
      simEngine.delete(p);
      n += 1;
    }
    simDelta({ removed: paths });
    return n;
  },

  /** Puts several clips on the clipboard as one multi-file drop (batch). */
  async copyClips(paths: string[]): Promise<void> {
    if (isTauri()) {
      await invoke("copy_clips_to_clipboard", { paths });
      recordShared(paths);
      return;
    }
    await navigator.clipboard?.writeText(paths.join("\n"));
  },

  /** Stars / unstars many clips; resolves to how many changed. */
  async setClipsFavorite(paths: string[], favorite: boolean): Promise<number> {
    if (isTauri()) return invoke<number>("set_clips_favorite", { paths, favorite });
    let n = 0;
    for (const p of paths) {
      simEngine.setFavorite(p, favorite);
      n += 1;
    }
    return n;
  },

  /** Adds one tag to many clips; resolves to how many gained it. */
  async addClipsTag(paths: string[], tag: string): Promise<number> {
    if (isTauri()) return invoke<number>("add_clips_tag", { paths, tag });
    let n = 0;
    for (const p of paths) {
      const clip = simEngine.find(p);
      if (!clip || clip.tags.includes(tag)) continue;
      simEngine.setTags(p, [...clip.tags, tag]);
      n += 1;
    }
    return n;
  },

  /** Removes one tag from many clips; resolves to how many lost it. */
  async removeClipsTag(paths: string[], tag: string): Promise<number> {
    if (isTauri()) return invoke<number>("remove_clips_tag", { paths, tag });
    let n = 0;
    for (const p of paths) {
      const clip = simEngine.find(p);
      if (!clip || !clip.tags.includes(tag)) continue;
      simEngine.setTags(p, clip.tags.filter((t) => t !== tag));
      n += 1;
    }
    return n;
  },

  /** Moves every clip to the Recycle Bin (never for good: clips on a drive without a bin stay and are counted). */
  async deleteAllClips(): Promise<{ moved: number; noBin: number; failed: number }> {
    if (isTauri()) return invoke<{ moved: number; noBin: number; failed: number }>("delete_all_clips");
    return { moved: simEngine.clearAll(), noBin: 0, failed: 0 };
  },

  // ------------------------------------------------- library (file manager)
  /** All folders under the save folder and the extra folders (also empty ones). */
  async libraryDirs(): Promise<string[]> {
    if (isTauri()) return invoke<string[]>("library_dirs");
    return [];
  },
  async createClipFolder(parent: string, name: string): Promise<string> {
    if (isTauri()) return invoke<string>("create_clip_folder", { parent, name });
    return `${parent}\\${name}`;
  },
  /** Moves clips or folders into a folder; resolves to the new paths. */
  async moveClips(paths: string[], dest: string): Promise<string[]> {
    if (isTauri()) return invoke<string[]>("move_clips", { paths, dest });
    return paths;
  },
  async copyClipsTo(paths: string[], dest: string): Promise<string[]> {
    if (isTauri()) return invoke<string[]>("copy_clips_to", { paths, dest });
    return paths;
  },
  /** Renames a clip or folder (never replaces another file). */
  async renameLibraryItem(path: string, newName: string): Promise<string> {
    if (isTauri()) return invoke<string>("rename_library_item", { path, newName });
    const to = await simEngine.rename(path, newName);
    simDelta({ reset: true });
    return to;
  },
  /** Length and size from each file's header (Files+View columns); at most 400 per call. */
  async mediaFacts(paths: string[]): Promise<{ path: string; length: number | null; width: number | null; height: number | null; createdMs: number | null }[]> {
    if (isTauri()) return invoke("media_facts", { paths });
    return paths.map((path) => ({ path, length: null, width: null, height: null, createdMs: null }));
  },
  /** Of these paths, the ones a delete would remove for good (no Recycle Bin on their drive). */
  async withoutRecycleBin(paths: string[]): Promise<string[]> {
    if (isTauri()) return invoke<string[]>("fs_without_recycle_bin", { paths });
    return [];
  },
  /** Clips or folders to the Recycle Bin. */
  async recycleItems(paths: string[]): Promise<number> {
    if (isTauri()) return invoke<number>("recycle_items", { paths });
    for (const p of paths) simEngine.delete(p);
    simDelta({ removed: paths });
    return paths.length;
  },
  /** Clips or folders deleted for good (Shift+Delete, after a confirm): what happened to each. */
  async deleteItemsPermanently(paths: string[]): Promise<DeleteReport> {
    if (isTauri()) return invoke<DeleteReport>("delete_items_permanently", { paths });
    for (const p of paths) simEngine.delete(p);
    simDelta({ removed: paths });
    return { deleted: paths.length, failed: [] };
  },
  /** Files or folders changed under the save folder (debounced). */
  /** Whether each global shortcut is ours (test copies register none). */
  async getHotkeyStatus(): Promise<HotkeyStatus> {
    if (isTauri()) return invoke<HotkeyStatus>("get_hotkey_status");
    return { skipped: false, keys: [] };
  },
  async retryHotkeys(): Promise<HotkeyStatus> {
    if (isTauri()) return invoke<HotkeyStatus>("retry_hotkeys");
    return { skipped: false, keys: [] };
  },
  onHotkeyStatus(handler: (s: HotkeyStatus) => void): Promise<() => void> {
    return listen<HotkeyStatus>("lastshot://hotkeys-status", handler);
  },
  onLibraryChanged(handler: () => void): Promise<() => void> {
    return listen<null>(CHANNELS.libraryChanged, () => handler());
  },

  /** Renames a clip file on disk; resolves to the new path. */
  async renameClip(path: string, newName: string): Promise<string> {
    if (isTauri()) return invoke<string>("rename_clip", { path, newName });
    const to = await simEngine.rename(path, newName);
    simDelta({ reset: true });
    return to;
  },

  /**
   * Grabs a frame of a clip as a PNG data URL. Native: hardware decode in
   * Rust (maxWidth 0 = native resolution). Browser: canvas from the preview.
   */
  async extractFramePng(
    path: string,
    atSeconds: number,
    maxWidth = 0,
  ): Promise<string> {
    if (isTauri()) {
      return invoke<string>("extract_png_frame", {
        path,
        atSeconds,
        maxWidth,
      });
    }
    const clip = simEngine.find(path);
    const src = clip?.preview_url;
    if (!src) throw new Error("no preview stream available for this clip");
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = src;
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("could not load clip preview"));
      video.load();
    });
    video.currentTime = Math.min(Math.max(atSeconds, 0), video.duration || 0);
    await new Promise<void>((resolve) => {
      video.onseeked = () => resolve();
      window.setTimeout(resolve, 800);
    });
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 720;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(video, 0, 0);
    return canvas.toDataURL("image/png");
  },

  /** Persists a PNG data URL into the output folder (native) or downloads it. */
  async snapshotToOutput(pngBase64: string, baseName: string): Promise<string> {
    if (isTauri()) {
      return invoke<string>("save_png_snapshot", { pngBase64, baseName });
    }
    const a = document.createElement("a");
    a.href = pngBase64;
    a.download = `${baseName.replace(/\.png$/i, "") || "snapshot"}.png`;
    a.click();
    return `downloaded ${a.download}`;
  },

  /** Manual check for updates — opens the GitHub Releases page, nothing else. */
  /** What About shows that only the engine knows (exe size, folders, Windows version). */
  async aboutInfo(): Promise<{ exeBytes: number; exePath: string; dataDir: string; clipsDir: string; os: string; edition: string; arch: string } | null> {
    return isTauri() ? invoke("about_info") : null;
  },
  /** The playlist the engine made for a viewer tab (several files opened at once from Explorer). */
  async takeViewerQueue(tab: string): Promise<string[]> {
    return isTauri() ? invoke("take_viewer_queue", { tab }) : [];
  },
  async openDataFolder(): Promise<void> {
    if (isTauri()) await invoke("open_data_folder");
  },
  /** One of About's fixed links (repo, issues, notices, licence). */
  async openAboutLink(which: "repo" | "issues" | "notices" | "licence"): Promise<void> {
    if (isTauri()) await invoke("open_about_link", { which });
    else window.open(which === "issues" ? "https://github.com/5arpy/Lastshot/issues" : "https://github.com/5arpy/Lastshot", "_blank");
  },
  /** Settings > Default apps (only on the user's click; Windows never lets an app set itself). */
  async openDefaultApps(): Promise<void> {
    if (isTauri()) await invoke("open_default_apps");
  },
  async openReleasesPage(): Promise<void> {
    if (isTauri()) {
      await invoke("open_releases_page");
      return;
    }
    window.open(RELEASES_URL, "_blank");
  },

  // ------------------------------------------------------------- updates
  // One Rust command (`update`, an action name and its fields) keeps the free exe small.
  /** How this copy updates, a download waiting, the last update's outcome. */
  async updateInstallInfo(): Promise<UpdateInstallInfo | null> {
    return isTauri() ? updateCmd<UpdateInstallInfo>("info").catch(() => null) : null;
  },
  /** The page showed the last update's outcome. */
  async updateAck(): Promise<void> {
    if (isTauri()) await updateCmd("ack").catch(() => undefined);
  },
  /** Why an automatic check waits now ("game", "recording"), or null. */
  async updateQuietReason(): Promise<string | null> {
    return isTauri() ? updateCmd<string | null>("quiet").catch(() => null) : null;
  },
  /** GitHub's release list (both tracks). Revalidated with its ETag, so an unchanged list costs no body. */
  async fetchReleases(url: string = RELEASES_API): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(url, { headers: { Accept: "application/vnd.github+json" }, cache: "no-cache", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new Error("Couldn't reach GitHub. Check your connection and try again.");
    }
    if (res.status === 403 || res.status === 429) {
      const reset = Number(res.headers.get("x-ratelimit-reset") ?? 0);
      const at = reset > 0 ? new Date(reset * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      throw new Error(at ? `GitHub asks to wait until ${at} before the next check.` : "GitHub asks to wait a while before the next check.");
    }
    if (!res.ok) throw new Error(`GitHub answered ${res.status}. Try again later.`);
    return res.json();
  },
  /** Downloads and checks a release file. Progress comes on lastshot://update-progress; its last event carries the result. */
  async updateDownload(a: { url: string; name: string; version: string; size: number; sha256?: string; sumsUrl?: string; older?: boolean }): Promise<{ path: string; manual: boolean }> {
    if (!isTauri()) throw new Error("Updates work in the app, not in the browser preview.");
    let stop: (() => void) | undefined;
    try {
      return await new Promise<{ path: string; manual: boolean }>((resolve, reject) => {
        listen<UpdateProgressEvent>("lastshot://update-progress", (p) => {
          if (p.version !== a.version) return;
          if (p.done) resolve(p.done);
          else if (p.error) reject(new Error(p.error));
        }).then((un) => {
          stop = un;
          updateCmd("download", { ...a, sha256: a.sha256 ?? null, sumsUrl: a.sumsUrl ?? null, older: a.older ?? false }).catch(reject);
        }, reject);
      });
    } finally {
      stop?.();
    }
  },
  async updateCancel(): Promise<void> {
    if (isTauri()) await updateCmd("cancel");
  },
  /** "now": Lastshot restarts into the download. "quit": when Lastshot quits. "": waiting again. */
  async updateApply(when: "now" | "quit" | ""): Promise<void> {
    if (isTauri()) await updateCmd("apply", { when });
  },
  /** Back to the kept copy of the other version (portable). */
  async updateRollback(): Promise<void> {
    if (isTauri()) await updateCmd("rollback");
  },
  /** Shows the download that went to Downloads. */
  async updateReveal(): Promise<void> {
    if (isTauri()) await updateCmd("reveal");
  },
  /** A release's page on GitHub. */
  async openRelease(tag: string): Promise<void> {
    if (isTauri()) await updateCmd("release", { tag });
    else window.open(`${RELEASES_URL}/tag/${encodeURIComponent(tag)}`, "_blank");
  },
  /** Download progress (the last event, with `done` or `error`, ends it). */
  onUpdateProgress(handler: (p: { version: string; received: number; total: number }) => void): Promise<() => void> {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<UpdateProgressEvent>("lastshot://update-progress", (p) => {
      if (!p.done && !p.error) handler(p);
    });
  },

  // ------------------------------------------------------------- sharing
  /**
   * Re-encodes a clip (or part of it) under the size limit from Settings.
   * `copy` puts it on the clipboard; `keep` saves it next to the original.
   */
  async shrinkClip(
    path: string,
    opts: { start?: number; end?: number; copy: boolean; keep: boolean; limitMb?: number },
  ): Promise<ShrinkResult> {
    if (isTauri()) {
      const r = await invoke<ShrinkResult>("shrink_clip", {
        path,
        start: opts.start ?? null,
        end: opts.end ?? null,
        copy: opts.copy,
        keep: opts.keep,
        limitMb: opts.limitMb ?? null,
      });
      if (opts.copy) recordShared([path]);
      return r;
    }
    // Browser preview: pretend, with progress, so the UI flow is testable.
    for (let i = 1; i <= 10; i++) {
      await new Promise((r) => setTimeout(r, 120));
      emitLocal(CHANNELS.shrinkProgress, { path, progress: i / 10 });
    }
    const mb = browserSettings.shareSizeMb;
    return {
      path: path.replace(/\.mp4$/i, `_${Math.round(mb)}MB.mp4`),
      file_name: `clip_${Math.round(mb)}MB.mp4`,
      size_bytes: Math.round(mb * 0.9 * 1024 * 1024),
      duration_seconds: 30,
      width: 1280,
      height: 720,
      fps: 30,
      video_kbps: 2400,
      elapsed_ms: 1200,
      attempts: 1,
    };
  },

  /**
   * Saves a GIF the page encoded (base64): next to its clip when `keep`, else in the share temp
   * folder; `copy` puts it on the clipboard. The browser preview has no disk: it only reports.
   */
  async saveGif(opts: { data: string; source?: string; stem: string; keep: boolean; copy: boolean }): Promise<{ path: string; file_name: string; size_bytes: number; copy_warning?: string }> {
    if (isTauri()) {
      const r = await invoke<{ path: string; file_name: string; size_bytes: number; copy_warning?: string }>("save_gif", { data: opts.data, source: opts.source ?? null, stem: opts.stem, keep: opts.keep, copy: opts.copy });
      if (opts.copy && opts.source) recordShared([opts.source]);
      return r;
    }
    return { path: `${opts.stem}.gif`, file_name: `${opts.stem}.gif`, size_bytes: Math.round((opts.data.length * 3) / 4) };
  },

  /**
   * The clip editor's export: joins `segments` in order, optionally crops,
   * and re-encodes. `save` keeps full quality as a new clip; `share` fits the
   * size limit from Settings (and `copy` puts it on the clipboard).
   * Progress arrives on onShrinkProgress under `progressKey`.
   */
  async exportClip(opts: {
    segments: ExportSegment[];
    crop: CropRect | null;
    mode: "save" | "share";
    copy: boolean;
    progressKey: string;
  }): Promise<ShrinkResult> {
    if (isTauri()) {
      const r = await invoke<ShrinkResult>("export_clip", {
        segments: opts.segments,
        crop: opts.crop,
        mode: opts.mode,
        copy: opts.copy,
        progressKey: opts.progressKey,
      });
      if (opts.copy) recordShared(opts.segments.map((s) => s.path));
      return r;
    }
    for (let i = 1; i <= 10; i++) {
      await new Promise((r) => setTimeout(r, 150));
      emitLocal(CHANNELS.shrinkProgress, { path: opts.progressKey, progress: i / 10 });
    }
    const first = opts.segments[0]?.path ?? "clip.mp4";
    const secs = opts.segments.reduce((t, s) => t + ((s.end ?? s.start + 30) - s.start), 0);
    const name = opts.mode === "save" ? first.replace(/\.mp4$/i, "_edit.mp4") : first.replace(/\.mp4$/i, "_share.mp4");
    return {
      path: name,
      file_name: name.split(/[\\/]/).pop() ?? name,
      size_bytes: Math.round(secs * 1_000_000),
      duration_seconds: secs,
      width: opts.crop ? 608 : 1920,
      height: 1080,
      fps: 60,
      video_kbps: 11000,
      elapsed_ms: 1500,
      attempts: 1,
    };
  },

  // ---------------------------------------------------- the viewer's quick edit
  /**
   * Saves the kept parts of a clip (src-tauri/src/quick_edit.rs): lossless
   * from each part's key frame unless `exact` (or a crop, speed or volume
   * change) asks for an encode. `dest`: "clips" (a new clip), "replace" (over
   * the clip, with `undo`), "share" (fits the share size, copied), "send"
   * (fits, not copied). Progress: onQuickEditProgress under `key`; stop with
   * cancelShrink(key).
   */
  async quickEditSave(args: QuickEditArgs): Promise<QuickEditDone> {
    const r = await invoke<QuickEditDone>("quick_edit_save", { args });
    if (args.dest === "share") recordShared([args.path]);
    return r;
  },
  /** Puts the original of an overwrite back; returns the clip's path. */
  async quickEditUndo(token: string): Promise<string> {
    return invoke<string>("quick_edit_undo", { token });
  },
  /** Where a lossless cut can start (the key frames), the length, and whether the clip can be cut losslessly. */
  async cutKeyframes(path: string): Promise<CutKeys> {
    return invoke<CutKeys>("cut_keyframes", { path });
  },
  onQuickEditProgress(handler: Handler<{ key: string; progress: number; pass: number }>) {
    return listen<{ key: string; progress: number; pass: number }>("lastshot://editor-export", handler);
  },

  // ---------------------------------------------------- screen recording
  /** Windows that can be recorded on their own, front-most first. */
  async listWindows(): Promise<WindowInfo[]> {
    if (isTauri()) return invoke<WindowInfo[]>("list_windows");
    return [
      { hwnd: 1, title: "Roblox", exe: "RobloxPlayerBeta.exe", pid: 1, width: 1920, height: 1080 },
      { hwnd: 2, title: "Discord", exe: "Discord.exe", pid: 2, width: 1280, height: 800 },
    ];
  },
  /** Records the full screen or one window / app (it also becomes what instant replay captures). */
  async startRecordingSource(source: CaptureSource): Promise<RecordingStatus> {
    if (isTauri()) return invoke<RecordingStatus>("start_recording_source", { source });
    browserSettings.captureSource = source;
    return this.startRecording();
  },
  /** Changes what Lastshot captures (instant replay and recordings). */
  async setCaptureSource(source: CaptureSource): Promise<void> {
    if (isTauri()) await invoke("set_capture_source", { source });
    else browserSettings.captureSource = source;
  },
  async startRecording(): Promise<RecordingStatus> {
    if (isTauri()) return invoke<RecordingStatus>("start_recording");
    const countdown = browserSettings.recordCountdown;
    if (countdown > 0 && !simRec.on && !simRec.countdownUntil) {
      simRec.cancelled = false;
      simRec.countdownUntil = Date.now() + countdown * 1000;
      emitLocal(CHANNELS.recording, simBarState());
      while (!simRec.cancelled && Date.now() < simRec.countdownUntil) {
        await new Promise((r) => setTimeout(r, 250));
        if (!simRec.cancelled) emitLocal(CHANNELS.recording, simBarState());
      }
      simRec.countdownUntil = 0;
      if (simRec.cancelled) {
        emitLocal(CHANNELS.recording, simBarState());
        throw new Error("Countdown cancelled");
      }
    }
    if (!simEngine.isRunning()) await simEngine.start(browserSettings.bufferSeconds, browserSettings.targetFps);
    Object.assign(simRec, { on: true, startedAt: Date.now(), pausedAt: 0, pausedMs: 0 });
    emitLocal(CHANNELS.recording, simBarState());
    return simBarState().recording!;
  },
  async stopRecording(): Promise<ClipMetadata> {
    if (isTauri()) return invoke<ClipMetadata>("stop_recording");
    const secs = simBarState().recording?.seconds ?? 5;
    simRec.on = false;
    const { clip } = await simEngine.save(Math.max(2, secs));
    emitLocal(CHANNELS.recording, simBarState());
    return clip;
  },
  async pauseRecording(paused: boolean): Promise<void> {
    if (isTauri()) return invoke("pause_recording", { paused });
    if (paused && !simRec.pausedAt) simRec.pausedAt = Date.now();
    if (!paused && simRec.pausedAt) {
      simRec.pausedMs += Date.now() - simRec.pausedAt;
      simRec.pausedAt = 0;
    }
    emitLocal(CHANNELS.recording, simBarState());
  },
  /** Pauses or resumes the running recording (what the pause hotkey does). */
  async togglePauseRecording(): Promise<void> {
    if (isTauri()) return invoke("toggle_pause_recording");
    await this.pauseRecording(!simRec.pausedAt);
  },
  /** Stops cutting a stopped recording to its area; the whole screen is kept. */
  async cancelAreaCrop(): Promise<boolean> {
    if (isTauri()) return invoke<boolean>("cancel_area_crop");
    return false;
  },
  /** Stops the countdown before a recording; the recording does not start. */
  async cancelRecordCountdown(): Promise<void> {
    if (isTauri()) return invoke("cancel_record_countdown");
    simRec.cancelled = true;
    simRec.countdownUntil = 0;
    emitLocal(CHANNELS.recording, simBarState());
  },
  /**
   * The file name a template gives right now (with its extension). Rejects
   * with a plain-words reason when it cannot be a file name.
   */
  async previewRecordFileName(template: string): Promise<string> {
    if (isTauri()) return invoke<string>("preview_record_file_name", { template });
    const err = recordNameError(template);
    if (err) throw new Error(err);
    const name = renderRecordName(template, {
      app: "Roblox",
      at: new Date(),
      width: 1920,
      height: 1080,
      fps: browserSettings.targetFps,
      codec: browserSettings.codec,
      ext: browserSettings.recordingFormat,
    });
    // The whole path, like the app gives it (a template with folders has no game folder added).
    const own = /[/\\]/.test(template);
    return `C:\\Users\\You\\Videos\\Lastshot\\${own ? "" : "Roblox\\"}${name.replace(/\//g, "\\")}`;
  },
  /** What this PC can encode (hardware encoders per codec, and software). */
  async encoderCaps(): Promise<EncoderCaps> {
    if (isTauri()) return invoke<EncoderCaps>("encoder_caps");
    return SIM_CAPS;
  },
  /** Stops the running recording and deletes it. */
  /** Throws the area recording away and opens the snip on Record with the same area, to pick it again. */
  async resnipRecording(): Promise<void> {
    if (isTauri()) await invoke("resnip_recording");
  },
  async setAreaLocked(locked: boolean): Promise<void> {
    if (isTauri()) await invoke("set_area_locked", { locked });
  },
  async discardRecording(): Promise<void> {
    if (isTauri()) return invoke("discard_recording");
    simRec.on = false;
    emitLocal(CHANNELS.recording, simBarState());
  },
  /** Marks this moment of the recording; returns how many marks there are. */
  async addMarker(): Promise<number> {
    if (isTauri()) return invoke<number>("add_marker");
    if (simRec.on) simMarks.rec++;
    simMarks.replay++; // (the sim has no replay switch: the Mark buttons only show while it is on)
    return simRec.on ? simMarks.rec : simMarks.replay;
  },
  /** Takes back the last mark; what happened in words, or null when there was none. */
  async undoMark(): Promise<string | null> {
    if (isTauri()) return invoke<string | null>("undo_mark");
    if (simMarks.replay > 0) simMarks.replay--;
    if (simMarks.rec > 0) simMarks.rec--;
    return "Last mark taken back from the replay";
  },
  /** Hides the control bar until the next recording. */
  async hideBar(): Promise<void> {
    if (isTauri()) await invoke("hide_bar");
  },
  /** Opens the control bar again (also when the setting is off). */
  async showBar(): Promise<void> {
    if (isTauri()) await invoke("show_bar");
  },
  /** Small pill (timer + expand) or the full bar. */
  async setBarCompact(compact: boolean): Promise<void> {
    if (isTauri()) await invoke("set_bar_compact", { compact });
  },
  /** What the recording bar shows: 0 full, 1 timer only, 2 one tiny button; and whether it is locked in place. */
  async getBarMode(): Promise<BarMode> {
    if (isTauri()) return invoke<BarMode>("get_bar_mode");
    return { mode: 0, locked: false };
  },
  async setBarMode(mode: 0 | 1 | 2): Promise<void> {
    if (isTauri()) await invoke("set_bar_mode", { mode });
  },
  async setBarLocked(locked: boolean): Promise<void> {
    if (isTauri()) await invoke("set_bar_locked", { locked });
  },
  /** The collapse key's action: tiny button <-> what the bar was. */
  async toggleBarCollapsed(): Promise<void> {
    if (isTauri()) await invoke("toggle_bar_collapsed_cmd");
  },
  onBarMode(handler: Handler<BarMode>) {
    return listen<BarMode>(CHANNELS.barMode, handler);
  },
  /** Drawing on the recorded screen (the drawings are in the recording). */
  async setDrawing(on: boolean): Promise<void> {
    if (isTauri()) await invoke("set_drawing", { on });
  },
  /**
   * Screenshot from the bar: while an area is recorded, that area as it is
   * now (saved and copied at once); otherwise the snip overlay opens (null).
   */
  async snapRecording(): Promise<SnipDone | null> {
    if (isTauri()) return invoke<SnipDone | null>("snap_recording");
    return null;
  },
  /** The mouse is on the bar's "Saved" card (it stays), or left it. */
  async keepSavedCard(hold: boolean): Promise<void> {
    if (isTauri()) await invoke("keep_saved_card", { hold });
  },
  async dismissSavedCard(): Promise<void> {
    if (isTauri()) await invoke("dismiss_saved_card");
  },
  /**
   * Opens a file in a Lastshot tab where the open router (lib/openRouter.ts)
   * says: a viewer, Notes, text or PDF tab. A file Lastshot cannot show goes to
   * Windows' default app, so "Open" never ends in a tab that cannot show it.
   */
  async openInLastshot(path: string): Promise<void> {
    if (!isTauri()) return;
    if (fileRoute(path) === "windows") await invoke("open_clip_external", { path });
    else await invoke("shell_open", { address: path, at: "tab", from: null, after: null });
  },
  /**
   * Loudest PC sound / mic level since the last call, in dBFS (-100 = silence),
   * the mix the clip gets (`clipDb`, after the limiter) and how far the
   * limiter turned it down (`limitDb`, 0 = not at all).
   */
  async getAudioLevels(): Promise<{ gameDb: number; micDb: number; clipDb?: number; limitDb?: number }> {
    if (isTauri()) return invoke<{ gameDb: number; micDb: number; clipDb?: number; limitDb?: number }>("get_audio_levels");
    return { gameDb: -100, micDb: -100, clipDb: -100, limitDb: 0 };
  },
  /** What clips can record now: the outputs (with levels), the apps with sound, the mics, whether per-app sound works, a running sound router. Read-only. */
  async recordSourcesView(): Promise<SourcesView> {
    if (isTauri()) return invoke<SourcesView>("record_sources_view");
    return simSourcesView();
  },
  /** Each stream the clip records now, with its level (empty while nothing runs). */
  async recordStreamLevels(): Promise<StreamLevel[]> {
    if (isTauri()) return invoke<StreamLevel[]>("record_stream_levels");
    return simStreamLevels(simEngine.isRunning());
  },
  /** The tracks a clip saved now would have ("Mix" first, then each kind of sound heard lately). */
  async recordTracksNow(): Promise<TrackPreview> {
    if (isTauri()) return invoke<TrackPreview>("record_tracks_now");
    return simTracksNow(simEngine.isRunning());
  },

  // --------------------------------------------------------------- editor
  /** What a file is (video/audio, length, size); also lets the window play it. */
  async mediaInfo(path: string): Promise<MediaInfo> {
    if (isTauri()) return invoke<MediaInfo>("media_info", { path });
    throw new Error("Adding files works in the installed app.");
  },
  /** Lets the window show pictures picked from anywhere. */
  async allowMedia(paths: string[]): Promise<void> {
    if (isTauri()) await Promise.all([invoke("allow_media", { paths }), mediaReady()]);
  },
  /** Text subtitle tracks stored inside a video file (MKV, WebM, MP4); picture tracks come with `image: true`. */
  async embeddedSubtitles(path: string): Promise<EmbeddedSubtitleTrack[]> {
    if (isTauri()) return invoke<EmbeddedSubtitleTrack[]>("embedded_subtitles", { path });
    return [];
  },
  /** Fonts attached to an MKV: where their bytes are in the file (read by range). */
  async embeddedFonts(path: string): Promise<{ name: string; offset: number; len: number }[]> {
    if (isTauri()) return invoke<{ name: string; offset: number; len: number }[]>("embedded_fonts", { path });
    return [];
  },
  /** Tracks and chapters inside a video file (MKV, WebM, MP4); empty for other files. */
  async fileMediaInfo(path: string): Promise<FileMediaInfo> {
    if (isTauri()) return invoke<FileMediaInfo>("viewer_media_info", { path });
    return { container: "", duration: 0, tracks: [], chapters: [] };
  },
  /** The n-th sound track alone (no picture, no re-encode) in the temp folder: the viewer plays it beside the video to mute, solo or mix a clip's tracks. */
  async soundTrackFile(path: string, pick: number): Promise<string> {
    if (isTauri()) return invoke<string>("sound_track_file", { path, pick });
    throw new Error("Playing the tracks one by one works in the installed app.");
  },
  /** A temp copy of the video with only the n-th sound track (no re-encode): the audio-track switch. */
  async audioVariant(path: string, pick: number): Promise<string> {
    if (isTauri()) return invoke<string>("audio_variant", { path, pick });
    throw new Error("Switching the sound track works in the installed app.");
  },
  /** Renders the timeline into a new clip (lands in Clips). */
  async renderProject(project: RenderProject): Promise<ClipMetadata> {
    if (isTauri()) return invoke<ClipMetadata>("render_project", { project });
    throw new Error("Rendering works in the installed app.");
  },
  onRenderProgress(handler: Handler<number>) {
    return listen<number>(CHANNELS.renderProgress, handler);
  },

  /** Control bar → drawing layer. */
  async getBarState(): Promise<BarState> {
    if (isTauri()) return invoke<BarState>("get_bar_state");
    return simBarState();
  },
  async setMicMuted(muted: boolean): Promise<void> {
    if (isTauri()) return invoke("set_mic_muted", { muted });
    simRec.muted = muted;
    emitLocal(CHANNELS.recording, simBarState());
  },
  async showMainWindow(): Promise<void> {
    if (isTauri()) await invoke("show_main_window");
  },
  onRecording(handler: Handler<BarState>) {
    return listen<BarState>(CHANNELS.recording, handler);
  },

  // ---------------------------------------------------------- files/disk
  async getDiskInfo(paths: string[]): Promise<DiskInfo[]> {
    if (isTauri()) return invoke<DiskInfo[]>("get_disk_info", { paths });
    return [{ root: "C:\\", totalBytes: 512e9, freeBytes: 143e9 }];
  },
  /** What a video file needs: nothing, a repair in place, a convert to MP4, or it can't be saved. */
  async diagnoseClip(path: string): Promise<Diagnosis> {
    if (isTauri()) return invoke<Diagnosis>("diagnose_clip", { path });
    const mkv = /\.mkv$/i.test(path);
    return {
      need: mkv ? "remux" : "nothing",
      container: mkv ? "MKV" : "MP4",
      seconds: 30,
      video: "H.264",
      audio: "AAC",
      ours: true,
      message: mkv ? "MKV: converts to MP4 without re-encoding." : "Plays everywhere.",
    };
  },
  /**
   * Repairs a cut-off recording or converts it to MP4. Progress arrives on
   * onRepairProgress; the library-changed event follows.
   */
  async repairClip(path: string): Promise<FixResult> {
    if (isTauri()) return invoke<FixResult>("repair_clip", { path });
    for (let i = 1; i <= 10; i++) {
      await new Promise((r) => setTimeout(r, 120));
      emitLocal<RepairProgress>(CHANNELS.repairProgress, { path, progress: i / 10 });
    }
    const out = path.replace(/\.[^.\\/]+$/, ".mp4");
    return { path: out, newFile: out !== path, seconds: 30, message: `Saved as ${out.split(/[\\/]/).pop()}.` };
  },
  onRepairProgress(handler: Handler<RepairProgress>) {
    return listen<RepairProgress>(CHANNELS.repairProgress, handler);
  },
  /**
   * The Audio guard or a remembered rule changed something by itself (payload:
   * the AutoChange from lib/devices, with its Undo).
   */
  onAudioAuto<T>(handler: Handler<T>) {
    return listen<T>("lastshot://audio-auto", handler);
  },
  /** Something to tell the user (a recording stopped by itself, an encoder fell back…). */
  onNotice(handler: Handler<Notice>) {
    return listen<Notice>(CHANNELS.notice, handler);
  },
  /** Moves a clip from an extra folder into the save folder; returns the new path. */
  async moveClipToLibrary(path: string): Promise<string> {
    if (isTauri()) return invoke<string>("move_clip_to_library", { path });
    return path;
  },
  /** Clip info for any video file (drag & drop, Open with Lastshot). */
  async openVideoFile(path: string): Promise<ClipMetadata> {
    if (isTauri()) return invoke<ClipMetadata>("open_video_file", { path });
    throw new Error("Opening files works in the installed app.");
  },
  async takePendingOpen(): Promise<string | null> {
    if (isTauri()) return invoke<string | null>("take_pending_open");
    return null;
  },
  /** From a window that has no keyboard (the hub over a game): bring the main window forward and open `address` there (lastshot://settings/...). */
  async gotoMain(address: string): Promise<void> {
    if (!isTauri()) return;
    await invoke("show_main_window");
    const t = (window as unknown as { __TAURI__?: { event?: { emit?: (e: string, p: unknown) => Promise<void> } } }).__TAURI__;
    await t?.event?.emit?.("lastshot://goto", address);
  },
  onGoto(handler: Handler<string>) {
    return listen<string>("lastshot://goto", handler);
  },
  onOpenFile(handler: Handler<string>) {
    return listen<string>(CHANNELS.openFile, handler);
  },
  /** Files dropped onto the window from Explorer. */
  onFilesDropped(handler: Handler<string[]>) {
    return listen<{ paths: string[] }>(CHANNELS.dragDrop, (p) => handler(p?.paths ?? []));
  },

  /** Native file drag (call from `dragstart`, after `preventDefault`). */
  async startClipDrag(path: string | string[]): Promise<void> {
    if (!isTauri()) return;
    const paths = Array.isArray(path) ? path : [path];
    noteDragOut(paths);
    recordShared(paths);
    try {
      await invoke("start_clip_drag", { paths });
    } finally {
      endDragOut();
    }
  },

  // ------------------------------------------------------------ projects
  /** The folder projects are saved in (Videos\Lastshot\Projects). */
  async projectDir(): Promise<string> {
    return isTauri() ? invoke<string>("project_dir") : "";
  },
  /** Project files in the projects folder, newest first. */
  async projectList(): Promise<ProjectFile[]> {
    return isTauri() ? invoke<ProjectFile[]>("project_list") : [];
  },
  /** Saves a project file; `path` = its file so far (renamed when the name changed). Returns the path. */
  async projectWrite(path: string | null, name: string, json: string): Promise<string> {
    return invoke<string>("project_write", { path, name, json });
  },
  async projectRead(path: string): Promise<string> {
    return invoke<string>("project_read", { path });
  },
  /** Moves a project file to the Recycle Bin (its clips stay). */
  async projectRecycle(path: string): Promise<void> {
    if (isTauri()) await invoke("project_recycle", { path });
  },

  /** Stops a running shrink/export (key = clip path or the editor's progress key). */
  async cancelShrink(key: string): Promise<boolean> {
    return isTauri() ? invoke<boolean>("cancel_shrink", { key }) : false;
  },

  onShrinkProgress(handler: Handler<ShrinkProgress>) {
    return listen<ShrinkProgress>(CHANNELS.shrinkProgress, handler);
  },

  // ------------------------------------------------------------ Discord channels (webhooks)
  /** Asks Discord about a webhook URL: its name and where it posts. Rejects with plain words. */
  async checkDiscordWebhook(url: string): Promise<{ name: string; channelId: string; guildId: string }> {
    if (isTauri()) return invoke<{ name: string; channelId: string; guildId: string }>("discord_webhook_check", { url });
    // Browser preview: pretend, after a short wait, so the Settings flow is testable.
    await new Promise((r) => setTimeout(r, 300));
    const bad = isDiscordWebhook(url);
    if (bad) throw new Error(bad);
    return { name: "clips", channelId: "1", guildId: "1" };
  },
  /** Posts the file at `path` to the webhook's channel. Progress arrives on onDiscordSendProgress under `key`. */
  /** Stops an upload to Discord (between two chunks; the send then fails with "Cancelled"). */
  async cancelDiscordSend(key: string): Promise<void> {
    if (isTauri()) await invoke("discord_webhook_cancel", { key }).catch(() => undefined);
  },
  async sendToDiscord(url: string, path: string, key: string): Promise<{ messageUrl?: string }> {
    if (isTauri()) {
      const r = await invoke<{ messageUrl?: string | null }>("discord_webhook_send", { url, path, key });
      return r?.messageUrl ? { messageUrl: r.messageUrl } : {};
    }
    const bad = isDiscordWebhook(url);
    if (bad) throw new Error(bad);
    const total = 8_000_000;
    for (let i = 1; i <= 10; i++) {
      await new Promise((r) => setTimeout(r, 100));
      emitLocal(CHANNELS.discordSendProgress, { key, sent: Math.round((total * i) / 10), total });
    }
    return {};
  },
  onDiscordSendProgress(handler: Handler<{ key: string; sent: number; total: number }>) {
    return listen<{ key: string; sent: number; total: number }>(CHANNELS.discordSendProgress, handler);
  },

  // ------------------------------------------------------------ snipping
  /** `mode` "rec" opens the snip bar on Record (pick an area to record). */
  async startSnip(mode: "shot" | "rec" | "hub" = "shot"): Promise<void> {
    if (isTauri()) {
      await invoke("start_snip", { mode });
      return;
    }
    emitLocal(
      CHANNELS.error,
      "The snipping tool works in the installed app, not in the browser preview.",
    );
  },
  async snipGetCapture(): Promise<SnipCapture> {
    return invoke<SnipCapture>("snip_get_capture");
  },
  /** About the hub key `key` on this PC's keyboards (AltGr+S types a letter), or null. */
  async hubKeyNote(key?: string): Promise<string | null> {
    if (!isTauri()) return null;
    return invoke<string | null>("hub_key_note", { key }).catch(() => null);
  },
  /** The frozen picture: a BMP file as raw bytes (no encode on the way). */
  async snipPicture(): Promise<ArrayBuffer> {
    return invoke<ArrayBuffer>("snip_picture");
  },
  /** The layer's page is listening: the open in flight, if any. */
  async snipReady(): Promise<SnipOpen | null> {
    const o = await invoke<SnipOpen | null>("snip_ready");
    if (o) noteOpenGot(o.seq);
    return o;
  },
  /** The quick bar's Snip, Record, Hub, Copy text or Pick a colour: the layer grows over the screen. */
  async snipExpand(mode: "shot" | "rec" | "hub" | "text" | "colour" | "free" | "live"): Promise<SnipCapture> {
    return invoke<SnipCapture>("snip_expand", { mode });
  },
  /** The quick bar's "Clip last N s" (undefined: all of the buffer); the bar closes first. */
  async snipClip(seconds?: number): Promise<void> {
    if (isTauri()) await invoke("snip_clip", { seconds });
  },
  /** The live hub (over a full-screen game, without the focus): "clip" the last `seconds` (undefined: all of it), a "shot" of the game's screen, "close". */
  async snipLive(action: "clip" | "shot" | "close" | "kept", seconds?: number): Promise<void> {
    if (isTauri()) await invoke("snip_live", { action, seconds: seconds == null ? null : Math.round(seconds) });
  },
  /** Where the live hub's widgets and bars are (physical client px: left, top, right, bottom): presses there never reach the game. */
  async snipLiveAreas(areas: [number, number, number, number][]): Promise<void> {
    if (isTauri()) await invoke("snip_live_areas", { areas });
  },
  /** The live hub's mouse cursor ("pointer", "text", "default"...). */
  async snipLiveCursor(kind: string): Promise<void> {
    if (isTauri()) await invoke("snip_live_cursor", { kind });
  },
  /** The live hub's mouse, from its input window (client px, physical). */
  onHubMouse(handler: Handler<{ t: "move" | "down" | "up" | "wheel" | "hwheel" | "leave"; x: number; y: number; b: number; d: number; n?: number }>) {
    return listen<{ t: "move" | "down" | "up" | "wheel" | "hwheel" | "leave"; x: number; y: number; b: number; d: number; n?: number }>("lastshot://hub-mouse", handler);
  },
  /** The hidden hub renders itself once, unseen, so the first open over a game finds it in memory (answer with snipRehearsed). */
  onSnipRehearse(handler: Handler<null>) {
    return listen<null>("lastshot://snip-rehearse", handler);
  },
  /** The unseen render took `ms` (logged: a slow one means the hub had been paged out). */
  async snipRehearsed(ms: number): Promise<void> {
    if (isTauri()) await invoke("snip_rehearsed", { ms });
  },
  /** Esc over the live hub (its key, not the page's: the hub has no focus). Answer with snipLive("kept") or snipLive("close") within 700 ms. */
  onHubEsc(handler: Handler<null>) {
    return listen<null>("lastshot://hub-esc", handler);
  },
  /** Open `seq` is painted: show the layer (and log the time from the press). */
  async snipShown(seq: number): Promise<void> {
    // The open's timeline (perf.log): when this page got it, and its first frame.
    await invoke("snip_shown", { seq, got: openGotAt.get(seq) ?? null, painted: Date.now() });
  },
  /** Over a game: the layer takes the focus to type (the user's click; the game may minimise behind its picture). */
  async snipTakeFocus(): Promise<void> {
    await invoke("snip_take_focus");
  },
  /** Every floating bar (recording bar, Draw tools, the capture bars) back to its default place, expanded and unlocked. */
  async floatResetAll(): Promise<void> {
    if (!isTauri()) return;
    await invoke("float_reset_all");
  },
  /** One of the layer's keys over a game (Enter, Ctrl+C...): its name. */
  onLayerKey(handler: Handler<string>) {
    return listen<string>("lastshot://layer-key", handler);
  },
  /** Open `seq` was dropped and the empty page painted: the layer may hide. */
  async snipCleared(seq: number): Promise<void> {
    await invoke("snip_cleared", { seq });
  },
  /** `jpg` (optional) is what gets saved when the format is JPG; `png` goes on the clipboard. */
  /** `stay`: the capture layer goes back to its hub instead of closing. */
  async snipFinish(png: string, copy: boolean, save: boolean, jpg?: string, stay = false): Promise<SnipDone> {
    return invoke<SnipDone>("snip_finish", { png, copy, save, jpg: jpg ?? null, stay });
  },
  /** Writes a picture to a path chosen in the save dialog (PNG or JPG by its extension); `png` is what goes on the clipboard when `copy`. */
  async saveImageAs(data: string, path: string, opts: { png?: string | null; copy?: boolean; announce?: boolean } = {}): Promise<string> {
    return invoke<string>("save_image_as", { data, path, png: opts.png ?? null, copy: !!opts.copy, announce: !!opts.announce });
  },
  /** What the Save as dialog starts with: the auto name and the Screenshots folder. */
  async saveAsDefault(): Promise<{ stem: string; dir: string }> {
    return invoke<{ stem: string; dir: string }>("save_as_default");
  },
  /** A save dialog is open: the quick bar stays although the dialog has the focus. */
  async saveDialogOpen(on: boolean): Promise<void> {
    if (isTauri()) await invoke("save_dialog_open", { on }).catch(() => undefined);
  },
  /** Records the picked area (snip picture pixels). */
  async snipRecord(region: { x: number; y: number; w: number; h: number }): Promise<RecordingStatus> {
    return invoke<RecordingStatus>("snip_record", { region });
  },
  async snipCancel(): Promise<void> {
    if (isTauri()) await invoke("snip_cancel");
  },
  /** Draw on screen: closes the snip and opens the drawing window over the same screens. */
  async snipDraw(): Promise<void> {
    await invoke("snip_draw");
  },
  /** The text in an area of the frozen screens (Windows' own OCR). */
  async snipOcr(region: { x: number; y: number; w: number; h: number }, lang?: string): Promise<OcrResult> {
    return invoke<OcrResult>("snip_ocr", { region, lang: lang ?? null });
  },
  /** A saved picture's kept objects (scene JSON + the original pixels' file), when it has not changed since. */
  /** Whether this Windows draws windows with rounded corners (Windows 11). */
  async roundedWindows(): Promise<boolean> {
    return isTauri() ? invoke<boolean>("rounded_windows").catch(() => false) : false;
  },
  async markupGet(path: string): Promise<{ scene: string; base: string } | null> {
    if (!isTauri()) return null;
    return invoke<{ scene: string; base: string } | null>("markup_get", { path }).catch(() => null);
  },
  /** Saves a marked-up picture (over `over`, else a new numbered file in `dir`); keeps its objects when `scene` and `base` are given. */
  async markupSave(o: { png: string; stem: string; dir?: string | null; over?: string | null; scene?: string | null; base?: string | null }): Promise<string> {
    return invoke<string>("markup_save", { png: o.png, stem: o.stem, dir: o.dir ?? null, over: o.over ?? null, scene: o.scene ?? null, base: o.base ?? null });
  },
  /** Puts a picture (PNG data URL) on the clipboard. */
  async copyPng(png: string): Promise<void> {
    if (isTauri()) await invoke("viewer_copy_png", { png });
  },
  /** Keeps a saved picture's objects (scene JSON) and its original pixels (PNG data URL) so it can be edited again. */
  async markupPut(path: string, scene: string, base: string): Promise<void> {
    if (isTauri()) await invoke("markup_put", { path, scene, base });
  },
  /** Forgets a picture's kept objects. */
  async markupForget(path: string): Promise<void> {
    if (isTauri()) await invoke("markup_forget", { path }).catch(() => undefined);
  },
  /** The text in a picture (PNG data URL) or a part of it, with each word's box. */
  async markupOcr(png: string, region?: { x: number; y: number; w: number; h: number } | null, lang?: string): Promise<OcrResult> {
    return invoke<OcrResult>("markup_ocr", { png, region: region ?? null, lang: lang ?? null });
  },
  /** The QR codes in an area of the frozen screens. */
  async snipQr(region: { x: number; y: number; w: number; h: number }): Promise<string[]> {
    return invoke<string[]>("snip_qr", { region });
  },
  async ocrLanguages(): Promise<{ tag: string; name: string }[]> {
    return invoke("ocr_languages");
  },
  /** Adds a Windows OCR language (Windows asks for admin rights); the languages after it. */
  async ocrInstallLanguage(tag: string): Promise<{ tag: string; name: string }[]> {
    return invoke("ocr_install_language", { tag });
  },
  /** Copies text, closes the snip and shows `title` / `body` as the toast. */
  async snipCopyText(text: string, title: string, body?: string, stay = false): Promise<void> {
    await invoke("snip_copy_text", { text, title, body: body ?? null, stay });
  },
  /** Scrolling capture of an area (snip picture pixels): it scrolls by itself, or `manual`: the user scrolls. */
  async snipScroll(region: { x: number; y: number; w: number; h: number }, manual = false): Promise<void> {
    await invoke("snip_scroll", { region, manual });
  },
  /** Ends the running scrolling capture: `keep` the picture (Stop) or drop it (Cancel). */
  async snipScrollStop(keep: boolean): Promise<void> {
    await invoke("snip_scroll_stop", { keep });
  },
  /** The running scrolling capture: the user scrolls (`on`) or it scrolls by itself. */
  async snipScrollManual(on: boolean): Promise<void> {
    await invoke("snip_scroll_manual", { on });
  },
  /** How the running scrolling capture is going. */
  onSnipScroll(handler: Handler<{ height: number; pictures: number; manual: boolean; note: string }>) {
    return listen<{ height: number; pictures: number; manual: boolean; note: string }>("lastshot://snip-scroll", handler);
  },
  /** Closes the snip and snips again after `secs` seconds. */
  async snipDelay(secs: number, mode: "shot" | "rec"): Promise<void> {
    await invoke("snip_delay", { secs, mode });
  },
  /** Extra replay save key `index` (0 or 1): its keys ("" = none), seconds saved (0 = all) and seconds kept after the press. */
  async setSaveKey(index: number, key: string, seconds: number, after: number): Promise<SaveKey[]> {
    return invoke<SaveKey[]>("set_save_key", { index, key, seconds, after });
  },
  /** Whether Windows itself opens its Snipping Tool on Print Screen (null: unknown). */
  async printScreenState(): Promise<{ windowsTakesIt: boolean | null }> {
    return invoke("print_screen_state");
  },
  /** Opens Windows' own keyboard page (Lastshot never changes that option itself). */
  async openWindowsPrintScreenSettings(): Promise<void> {
    await invoke("open_windows_print_screen_settings");
  },
  /** One of the extra screenshot hotkeys ("" removes it); returns the keys set. */
  async setSnipHotkey(action: SnipKeyAction, hotkey: string): Promise<string> {
    return invoke<string>("set_snip_hotkey", { action, hotkey });
  },
  async presentInfo(): Promise<PresentInfo> {
    return invoke<PresentInfo>("present_info");
  },
  /** A still of a part of the drawing window's screen (its physical pixels) as a data URL: the zoom. */
  async presentGrab(x: number, y: number, w: number, h: number): Promise<string> {
    return invoke<string>("present_grab", { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
  },
  // The Draw toolbar's own window: the drawing page says what it shows, the
  // toolbar page says what was clicked.
  async drawBarInfo(): Promise<DrawBarInfo> {
    return invoke<DrawBarInfo>("draw_bar_info");
  },
  async drawBarState(state: DrawBarState): Promise<void> {
    if (isTauri()) await invoke("draw_bar_state", { state });
  },
  async drawBarGetState(): Promise<DrawBarState | null> {
    return invoke<DrawBarState | null>("draw_bar_get_state");
  },
  async drawBarCmd(cmd: DrawBarCmd): Promise<void> {
    if (isTauri()) await invoke("draw_bar_cmd", { cmd });
  },
  /** Places (and first shows) the toolbar's window; desktop pixels. */
  async drawBarPlace(x: number, y: number, w: number, h: number): Promise<void> {
    if (isTauri()) await invoke("draw_bar_place", { x, y, w, h });
  },
  /** Resizes the toolbar's window; `up` keeps its bottom edge (menus open upwards). */
  async drawBarFit(w: number, h: number, up: boolean): Promise<void> {
    if (isTauri()) await invoke("draw_bar_fit", { w, h, up });
  },
  onDrawBarState(handler: Handler<DrawBarState>) {
    return listen<DrawBarState>("lastshot://draw-state", handler);
  },
  onDrawBarCmd(handler: Handler<DrawBarCmd>) {
    return listen<DrawBarCmd>("lastshot://draw-cmd", handler);
  },
  /** Mouse mode (click-through); `bar` = the toolbar in window physical px, which still takes clicks. */
  async presentThrough(on: boolean, bar: [number, number, number, number] | null): Promise<void> {
    if (isTauri()) await invoke("present_through", { on, bar });
  },
  async presentClose(): Promise<void> {
    if (isTauri()) await invoke("present_close");
    else window.close();
  },
  /** Snips the screen with the drawing on it; resolves once the screen is frozen. */
  async presentSnip(): Promise<void> {
    if (isTauri()) await invoke("present_snip");
  },
  async openScreenshotsFolder(): Promise<void> {
    if (isTauri()) await invoke("open_screenshots_folder");
  },
  /** The snip shortcut was pressed again while the overlay is open (the hub). */
  onSnipHub(handler: Handler<null>) {
    return listen<null>("lastshot://snip-hub", handler);
  },
  /** The capture layer opens (its number). */
  onSnipOpen(handler: Handler<SnipOpen>) {
    return listen<SnipOpen>("lastshot://snip-open", (o) => {
      noteOpenGot(o.seq);
      handler(o);
    });
  },
  /** The capture layer was hidden (the open it closed; 0 = whichever). */
  onSnipClosed(handler: Handler<number>) {
    return listen<number>("lastshot://snip-closed", handler);
  },
  /** A line for the quick bar (a clip being saved, saved, an error). */
  onBarNote(handler: Handler<string>) {
    return listen<string>("lastshot://bar-note", handler);
  },
  onSnipDone(handler: Handler<SnipDone>) {
    return listen<SnipDone>(CHANNELS.snipDone, handler);
  },

  async copyClip(path: string): Promise<void> {
    if (isTauri()) {
      await invoke("copy_clip_to_clipboard", { path });
      recordShared([path]);
      return;
    }
    // Browsers cannot put a file on the OS clipboard; copy the path instead so
    // the interaction still completes end to end.
    await navigator.clipboard?.writeText(path);
  },

  /** The newest screenshots (Screenshots folder), newest first. */
  async recentShots(limit = 12): Promise<RecentShot[]> {
    if (isTauri()) return invoke<RecentShot[]>("recent_shots", { limit });
    return [];
  },

  /** Puts a picture file on the clipboard as a picture (PNG directly; other formats drawn here first). */
  async copyPictureFile(path: string): Promise<void> {
    if (!isTauri()) return;
    if (/\.png$/i.test(path)) {
      try {
        await invoke("copy_picture_file", { path });
        return;
      } catch (e) {
        if (!/not a PNG/.test(String(e))) throw e;
      }
    }
    const img = new Image();
    img.src = assetUrl(path);
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext("2d")?.drawImage(img, 0, 0);
    await invoke("viewer_copy_png", { png: c.toDataURL("image/png") });
  },

  /** Moves a freshly exported file to the place the user chose; returns where it is. */
  async exportFileTo(src: string, dest: string): Promise<string> {
    if (isTauri()) return invoke<string>("export_file_to", { src, dest });
    return dest;
  },

  async revealClip(path: string): Promise<void> {
    if (isTauri()) {
      await invoke("reveal_clip_in_folder", { path });
      return;
    }
    await navigator.clipboard?.writeText(path);
  },

  async openOutputFolder(): Promise<void> {
    if (isTauri()) {
      await invoke("open_output_folder");
      return;
    }
    await navigator.clipboard?.writeText(browserSettings.outputDir);
  },

  /** Opens a folder in Explorer. */
  async openFolder(path: string): Promise<void> {
    if (isTauri()) {
      await invoke("open_clip_external", { path });
      return;
    }
    await navigator.clipboard?.writeText(path);
  },

  async openClip(path: string): Promise<void> {
    if (isTauri()) {
      await invoke("open_clip_external", { path });
    }
  },

  /** The exe and its command-line flags (Settings › App). */
  async cliInfo(): Promise<{ exe: string; flags: { flag: string; what: string }[] }> {
    if (isTauri()) return invoke("cli_info");
    return { exe: "Lastshot.exe", flags: [{ flag: "--save-replay", what: "Save the instant replay" }] };
  },
  /** Which starters are present and the last starts (Settings > App). */
  async startupStatus(): Promise<StartupStatus | null> {
    return isTauri() ? invoke("startup_status") : null;
  },
  /** The resource guard's latest reading (Settings > App). */
  async guardStatus(): Promise<GuardStatus | null> {
    return isTauri() ? invoke("resource_guard_status") : null;
  },
  /** How the recorder's last stop went (Settings > App). */
  async recorderHealth(): Promise<RecorderHealth | null> {
    return isTauri() ? invoke("recorder_health") : null;
  },
  /** This start's log: its path and last part. */
  async logView(maxKb?: number): Promise<{ path: string; text: string; cut: boolean }> {
    if (isTauri()) return invoke("log_view", { maxKb: maxKb ?? null });
    return { path: "", text: "", cut: false };
  },
  async openLogFolder(): Promise<void> {
    if (isTauri()) await invoke("open_log_folder");
  },
  /** Saves the settings as a JSON file. */
  async settingsExport(path: string): Promise<void> {
    await invoke("settings_export", { path });
  },
  /** Saves the settings with the page's own extras (viewer and Files preferences) in the same file. */
  async settingsExportWith(path: string, extra: unknown): Promise<void> {
    await invoke("settings_export_with", { path, extra });
  },
  /** The page-side extras of a settings file (null for a file without them). */
  async settingsReadExtra(path: string): Promise<unknown> {
    return invoke<unknown>("settings_read_extra", { path });
  },
  /** Reads and checks a settings file (nothing is applied). */
  async settingsReadFile(path: string): Promise<AppSettings> {
    return invoke<AppSettings>("settings_read_file", { path });
  },
  /** Windows' own picture of any file (its thumbnail, else its icon) as a data URL; null when there is none. */
  async fsThumbnail(path: string, size = 256, thumbOnly = false): Promise<string | null> {
    return isTauri() ? invoke<string | null>("fs_thumbnail", { path, size, thumbOnly }) : null;
  },
  /** Lets the preview show the files of a folder opened in the explorer. */
  async fsAllowPreview(dir: string): Promise<void> {
    if (isTauri()) await invoke("fs_allow_preview", { dir });
  },
  /** Start fresh's backups that can be restored, newest first. */
  async freshBackups(): Promise<FreshBackup[]> {
    return isTauri() ? invoke<FreshBackup[]>("fresh_backups") : [];
  },
  /** Start fresh: Lastshot quits and opens as on a new install (everything kept moves to a backup). */
  async freshStart(): Promise<void> {
    await invoke("fresh_start");
  },
  /** Puts a Start fresh backup back: Lastshot quits and opens with it. */
  async freshRestore(name: string): Promise<void> {
    await invoke("fresh_restore", { name });
  },
  /** What this start did ("ok:..." or "err:..."), once. */
  async freshResult(): Promise<string | null> {
    return isTauri() ? invoke<string | null>("fresh_result") : null;
  },
  /** The built-in settings. */
  async settingsDefaults(): Promise<AppSettings> {
    if (isTauri()) return invoke<AppSettings>("settings_defaults");
    return { ...browserSettings };
  },

  async getSettings(): Promise<AppSettings> {
    if (isTauri()) return invoke<AppSettings>("get_settings");
    return browserSettings;
  },

  /** Live engine volume while a slider moves; nothing is saved. */
  async previewAudioVolumes(v: { game?: number; mic?: number }): Promise<void> {
    if (isTauri()) await invoke<void>("preview_audio_volumes", v);
  },

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    if (isTauri()) return invoke<AppSettings>("update_settings", { patch });
    browserSettings = { ...browserSettings, ...patch };
    simRecordSettings(patch);
    if (patch.bufferSeconds) simEngine.setBufferSeconds(patch.bufferSeconds);
    return browserSettings;
  },

  // ------------------------------------------------------ capture profiles
  /**
   * The game currently in the foreground. Native: Windows focus query. Browser:
   * a deterministic cycle (cs2 → desktop → dota2 → desktop) so the auto-switch
   * flow can be demoed without a real game.
   */
  async getForegroundGame(): Promise<ForegroundGame | null> {
    if (isTauri()) return invoke<ForegroundGame | null>("get_foreground_game");
    return simEngine.foregroundGame();
  },

  /** What the Discord status shows right now. */
  async getDiscordStatus(): Promise<DiscordStatus> {
    if (isTauri()) return invoke<DiscordStatus>("get_discord_status");
    return { enabled: true, connected: false, details: "Clipping Roblox", state: "Instant replay on" };
  },

  /** Sends the card to Discord again now (after Discord turned it down, or was started late). Resolves to the status it leaves. */
  async retryDiscord(): Promise<DiscordStatus | null> {
    if (isTauri()) return invoke<DiscordStatus | null>("retry_discord");
    return null;
  },

  async getProfiles(): Promise<CaptureProfile[]> {
    if (isTauri()) return invoke<CaptureProfile[]>("get_profiles");
    return browserSettings.profiles;
  },

  /** Creates or updates a profile; resolves to the fresh full settings. */
  async saveProfile(profile: CaptureProfile): Promise<AppSettings> {
    if (isTauri()) return invoke<AppSettings>("save_profile", { profile });
    simEngine.saveProfile(profile);
    browserSettings = { ...browserSettings, profiles: simEngine.getProfiles() };
    return browserSettings;
  },

  async deleteProfile(profileId: string): Promise<AppSettings> {
    if (isTauri()) return invoke<AppSettings>("delete_profile", { profileId });
    simEngine.deleteProfile(profileId);
    browserSettings = { ...browserSettings, profiles: simEngine.getProfiles() };
    return browserSettings;
  },

  async setProfileMap(map: ProfileMapEntry[]): Promise<AppSettings> {
    if (isTauri()) return invoke<AppSettings>("set_profile_map", { map });
    simEngine.setProfileMap(map);
    browserSettings = { ...browserSettings, profileMap: simEngine.getProfileMap() };
    return browserSettings;
  },

  /**
   * Applies a profile now: the buffer window changes live; fps/bitrate/codec
   * persist and apply on the next engine start (same contract as APPLY &
   * RESTART ENGINE).
   */
  async applyProfile(profileId: string): Promise<AppSettings> {
    if (isTauri()) return invoke<AppSettings>("apply_profile", { profileId });
    simEngine.applyProfile(profileId);
    const profile = simEngine.getProfiles().find((p) => p.id === profileId);
    browserSettings = {
      ...browserSettings,
      bufferSeconds: simEngine.bufferSeconds,
      targetFps: simEngine.targetFps,
      bitrateKbps: simEngine.bitrateKbps,
      codec: profile?.codec ?? browserSettings.codec,
    };
    return browserSettings;
  },

  /** Oldest unstarred clips to the Recycle Bin until the save location fits in `maxGb`; how many went. */
  async cleanupOverQuota(maxGb: number): Promise<number> {
    if (isTauri()) return invoke<number>("cleanup_over_quota", { maxGb });
    return 0;
  },
  /** How many clips (and bytes) the age cleanup would move to the Recycle Bin now. */
  async previewOldClips(days: number): Promise<{ count: number; bytes: number }> {
    if (isTauri()) {
      const [count, bytes] = await invoke<[number, number]>("preview_old_clips", { days });
      return { count, bytes };
    }
    return simEngine.previewOldClips(days);
  },
  async openRecycleBin(): Promise<void> {
    if (isTauri()) await invoke("open_recycle_bin");
  },
  /** Moves clips older than `days` to the Recycle Bin: how many went, how many were kept (their drive has no bin) and how many failed. */
  async cleanupOldClips(days: number): Promise<{ moved: number; noBin: number; failed: number }> {
    if (isTauri()) return invoke<{ moved: number; noBin: number; failed: number }>("cleanup_old_clips", { days });
    return { moved: simEngine.cleanupOldClips(days), noBin: 0, failed: 0 };
  },
  /** Tray Quit asks while a recording or replay would be lost. */
  onQuitAsk(handler: Handler<void>) {
    return listen<void>("lastshot://quit-ask", () => handler());
  },
  /** True once when Tray Quit asked before this page was listening. */
  async takeQuitAsk(): Promise<boolean> {
    return isTauri() ? invoke<boolean>("take_quit_ask") : false;
  },
  /** What else a quit would end, as sentences (a module's check: a live stream). Empty when nothing. */
  async quitReasons(): Promise<string[]> {
    return isTauri() ? invoke<string[]>("quit_reasons").catch(() => [] as string[]) : [];
  },

  /**
   * Privacy mode: tells the engine whether a game currently owns the focus.
   * While gated, the ring is cleared and capture stops — the deck surface for
   * "only record gameplay".
   */
  async setPrivacyGate(gate: boolean): Promise<void> {
    if (isTauri()) {
      await invoke("set_privacy_gate", { gate });
      return;
    }
    simEngine.setPrivacyGate(gate);
  },

  /** Stars / unstars a clip; persists in the local sidecar store. */
  async setClipFavorite(path: string, favorite: boolean): Promise<void> {
    if (isTauri()) {
      await invoke("set_clip_favorite", { path, favorite });
      return;
    }
    simEngine.setFavorite(path, favorite);
  },

  /**
   * Battery + RAM snapshot for the adaptive ECO mode. Native: two cheap local
   * reads. Browser: a steady AC / healthy-RAM snapshot (ECO stays inert).
   */
  async getPowerState(): Promise<PowerState> {
    if (isTauri()) return invoke<PowerState>("get_power_state");
    return {
      onBattery: false,
      batteryPercent: 100,
      availableRamBytes: 8 * 1024 * 1024 * 1024,
      totalRamBytes: 16 * 1024 * 1024 * 1024,
    };
  },

  /** Replaces the custom tags of a clip; persists in the local sidecar store. */
  async setClipTags(path: string, tags: string[]): Promise<void> {
    if (isTauri()) {
      await invoke("set_clip_tags", { path, tags });
      return;
    }
    simEngine.setTags(path, tags);
  },

  /**
   * Posts a native Windows toast (best-effort). Browser preview no-ops.
   */
  async notify(title: string, body?: string): Promise<void> {
    if (!isTauri()) return;
    try {
      const mod = await import("@tauri-apps/plugin-notification");
      let granted = await mod.isPermissionGranted();
      if (!granted) {
        granted = (await mod.requestPermission()) === "granted";
      }
      if (granted) {
        mod.sendNotification({ title, body });
      }
    } catch {
      /* notification unavailable — the in-app toast already covers it */
    }
  },

  async getMonitors(): Promise<MonitorInfo[]> {
    if (isTauri()) return invoke<MonitorInfo[]>("get_monitors");
    return [
      {
        index: 0,
        name: "\\\\.\\DISPLAY1",
        width: 2560,
        height: 1440,
        refresh_hz: 165,
        primary: true,
        adapter: "Simulated RTX Adapter",
      },
      {
        index: 1,
        name: "\\\\.\\DISPLAY2",
        width: 1920,
        height: 1080,
        refresh_hz: 60,
        primary: false,
        adapter: "Simulated RTX Adapter",
      },
    ];
  },

  async getAudioInputDevices(): Promise<AudioDevice[]> {
    if (isTauri()) return invoke<AudioDevice[]>("get_audio_input_devices");
    return [
      { id: "default", name: "Default (System Default)", isDefault: true },
      { id: "mock_wo_mic", name: "Microphone (WO Mic Device)", isDefault: false },
      { id: "mock_realtek", name: "Microphone (Realtek(R) Audio)", isDefault: false },
      { id: "mock_array", name: "Microphone Array (Intel® Smart Sound)", isDefault: true },
    ];
  },

  async minimize(): Promise<void> {
    if (isTauri()) await tauri().window?.getCurrentWindow().minimize();
  },

  async toggleMaximize(): Promise<void> {
    if (isTauri()) await tauri().window?.getCurrentWindow().toggleMaximize();
  },

  /** Follows the window's maximised state (button, Win+Up and double-click all change it). Returns the unsubscribe. */
  async watchMaximized(h: (maximized: boolean) => void): Promise<() => void> {
    const w = isTauri() ? tauri().window?.getCurrentWindow() : undefined;
    if (!w?.isMaximized) return () => undefined;
    const read = () => void w.isMaximized!().then(h, () => undefined);
    read();
    const off = await w.onResized?.(read);
    return off ?? (() => undefined);
  },

  async hideToTray(): Promise<void> {
    if (isTauri()) {
      await invoke("hide_main_window");
      return;
    }
  },

  async startDragging(): Promise<void> {
    if (isTauri()) await tauri().window?.getCurrentWindow().startDragging();
  },

  async quit(): Promise<void> {
    if (isTauri()) await invoke("quit_app");
  },

  simulateDeviceLoss(): void {
    if (isTauri()) {
      void invoke("simulate_device_loss");
      return;
    }
    simEngine.simulateDeviceLoss();
  },

  // ----------------------------------------------------------- listeners
  onStats(handler: Handler<EngineStats>) {
    if (isTauri()) return listen<EngineStats>(CHANNELS.stats, handler);
    const off = simEngine.onStats(handler);
    return Promise.resolve(off);
  },
  /** What the engine's game-aware work decided (auto profile, ECO). */
  async backgroundStatus(): Promise<BackgroundStatus> {
    if (isTauri()) return invoke<BackgroundStatus>("background_status");
    return { activeProfileId: null, eco: null };
  },
  onBackground(handler: Handler<BackgroundStatus>) {
    return listen<BackgroundStatus>("lastshot://background", handler);
  },
  /** The settings changed (in any window). */
  onSettings(handler: Handler<AppSettings>) {
    return listen<AppSettings>("lastshot://settings", handler);
  },
  onClipSaved(handler: Handler<ClipSavedPayload>) {
    return listen<ClipSavedPayload>(CHANNELS.clipSaved, handler);
  },
  onError(handler: Handler<string>) {
    return listen<string>(CHANNELS.error, handler);
  },
  onHotkey(handler: Handler<string>) {
    return listen<string>(CHANNELS.hotkey, handler);
  },
  onBufferState(handler: Handler<EngineStats>) {
    return listen<EngineStats>(CHANNELS.bufferState, handler);
  },

  /** Local emit used by the browser hotkey shim. */
  emitLocalHotkey(accelerator: string) {
    emitLocal(CHANNELS.hotkey, accelerator);
  },
  emitLocalError(message: string) {
    emitLocal(CHANNELS.error, message);
  },
};

export type LastshotApi = typeof lastshot;

export interface HotkeyStatus {
  skipped: boolean;
  keys: { action: "save" | "toggle" | "snip" | "record" | "pause"; accel: string; ok: boolean; error: string | null }[];
}
