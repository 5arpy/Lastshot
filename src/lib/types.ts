/**
 * TypeScript mirrors of the Rust structs in `src-tauri/src/media/*` and
 * `src-tauri/src/settings.rs`. Keep the two in sync — serde uses these exact
 * field names.
 */

export type EncoderVendor =
  | "nvenc"
  | "amd-amf"
  | "intel-qsv"
  | "media-foundation-software"
  | "unavailable";

export type EngineStateName =
  | "idle"
  | "starting"
  | "buffering"
  | "flushing"
  | "recovering"
  | "error";

export interface EncoderInfo {
  vendor: EncoderVendor;
  friendly_name: string;
  codec: string;
  hardware: boolean;
  adapter_name: string;
  dedicated_vram_mb: number;
}

export interface EngineStats {
  state: EngineStateName;
  encoder: EncoderInfo;
  width: number;
  height: number;
  target_fps: number;
  /** Configured encode bitrate (kbps). */
  bitrate_kbps: number;
  /** Whether the running engine was started in Game Mode. */
  performance_mode: boolean;
  /** Adapter is an integrated GPU that shares memory with the CPU. */
  integrated_gpu: boolean;
  capture_fps: number;
  buffer_seconds: number;
  buffered_seconds: number;
  ring_bytes: number;
  ring_frames: number;
  process_rss_bytes: number;
  encode_ms_avg: number;
  gpu_submit_ms_avg: number;
  dropped_frames: number;
  device_resets: number;
  audio_system: boolean;
  audio_mic: boolean;
  audio_drift_ms: number;
  /** Why audio is missing (device in exclusive mode, AAC failure...), if any. */
  audio_error: string | null;
  /** What each sound source gives the next clip, right now (absent in old engines). */
  audio_sources?: AudioHealth;
  /** Privacy mode: no game is focused, so capture is paused (ring empty). */
  privacy_active: boolean;
  uptime_seconds: number;
  last_error: string | null;
  /** How the picture is captured right now, in plain words. */
  capture_method?: string;
  /** Something to know that is not an error (e.g. a black screen). */
  notice?: string | null;
  /** Engine clock, for latency tests: QPC at engine time 0 and QPC ticks per second. */
  clock_origin_qpc?: number;
  qpc_freq?: number;
  /** Engine time (100 ns) of the first frame of the last instant replay saved. */
  last_save_start_hns?: number;
  /** The replay's memory cap right now (bytes): lower than the ceiling while the PC is short of memory. */
  ring_cap_bytes?: number;
  /** The replay's disk part (long replays): bytes and seconds there, the drive short of space. */
  replay_disk_bytes?: number;
  replay_disk_seconds?: number;
  replay_disk_full?: boolean;
  /** Where the replay keeps its history and why. */
  replay_store_note?: string | null;
  /** Most memory the replay may hold (a share of the RAM, or the typed limit). */
  ring_ceiling_bytes?: number;
  /** The replay gave memory back because free memory fell below the floor. */
  ring_squeezed?: boolean;
  /** Memory kept free while the replay runs (bytes). */
  free_floor_bytes?: number;
  /** What the resource guard turned down to protect the game, in plain words. */
  protect?: string | null;
  /** Resource guard step: 0 none, 1 frame rate, 2 + bitrate, 3 paused. */
  protect_level?: number;
  /** The replay is paused (resource guard or memory almost full). */
  replay_paused?: boolean;
  /** Paused because memory is almost full (past 90 % used). */
  memory_paused?: boolean;
  /** Full capture restarts and in-place repairs since the app started. */
  rebuilds?: number;
  repairs?: number;
  /** One truth for the replay's state (pill, Home, Save, tray, hub); `replayStatus()` reads it. */
  replay?: ReplayStatus;
}

/** What the replay is doing, in the words every surface uses (media/replay_status.rs). */
export type ReplayPhase = "off" | "starting" | "on" | "paused" | "recovering" | "failed";

export interface ReplayStatus {
  phase: ReplayPhase;
  /** The switch shows on: the user wants it and Lastshot is on it. */
  switch_on: boolean;
  /** A Save writes a clip now (also while it recovers). */
  can_save: boolean;
  held_seconds: number;
  reason: string | null;
  next: string | null;
  since_seconds: number;
}

/** One sound source of the clip (PC sound or mic), as the engine sees it now. */
export interface SourceHealth {
  /** The user asked for this source. */
  wanted: boolean;
  /** "off" | "starting" | "ok" | "waiting" | "failed" | "muted" | "silent" | "note" (recorded, with something worth knowing). */
  state: "off" | "starting" | "ok" | "waiting" | "failed" | "muted" | "silent" | "note";
  /** The device name ("Arctis Nova 7 Chat"), when known. */
  device: string;
  /** What of it is taken ("Everything you hear", "Only Discord", "Everything except Spotify"). */
  scope: string;
  /** Why it is not "ok", in plain words (null when it is). */
  note: string | null;
  /** PC sound: an app that plays on an output nothing records (the fix buttons use it). */
  elsewhere?: Elsewhere | null;
}

/** An app playing on an output the clip doesn't record. */
export interface Elsewhere {
  /** As people say it ("Valorant"). */
  app: string;
  exe: string;
  deviceId: string;
  /** Short device name ("VB3"). */
  device: string;
}

/** One stream the clip records right now. */
export interface RecordedStream {
  key: string;
  label: string;
  mic: boolean;
}

export interface AudioHealth {
  pc: SourceHealth;
  mic: SourceHealth;
  /** Every stream recorded right now (apps, outputs, mics). */
  sources?: RecordedStream[];
}

/** One output in the sources picker. */
export interface OutputSource {
  id: string;
  name: string;
  /** Windows' default output. */
  isDefault: boolean;
  /** Level now, dBFS (-100 = silence). */
  db: number;
  /** A sound router (Voicemeeter, a virtual cable) reads it. */
  routerInput: boolean;
}

/** One app with sound now. */
export interface AppSource {
  exe: string;
  name: string;
  db: number;
  /** The outputs (ids) its sound is on. */
  outputs: string[];
}

/** What can be recorded now (record_sources_view). */
export interface SourcesView {
  outputs: OutputSource[];
  apps: AppSource[];
  mics: AudioDevice[];
  /** Per-app sound works on this Windows. */
  perApp: boolean;
  /** A running sound router ("Voicemeeter"). */
  router: string | null;
  /** The outputs (ids) the router plays on now. */
  routerOutputs?: string[];
}

/** The tracks a clip saved now would have (record_tracks_now): "Mix" first. */
export interface TrackPreview {
  on: boolean;
  names: string[];
}

/** One recorded stream's level now (record_stream_levels). */
export interface StreamLevel {
  key: string;
  label: string;
  mic: boolean;
  db: number;
}

export interface ClipMetadata {
  id: string;
  path: string;
  file_name: string;
  title: string;
  duration_seconds: number;
  size_bytes: number;
  created_unix_ms: number;
  width: number;
  height: number;
  fps: number;
  has_audio: boolean;
  /** Per-game folder tag (e.g. "cs2"), null for clips at the output root. */
  game: string | null;
  thumbnail: string | null;
  /** Starred by the user (persisted in the local sidecar store). */
  favorite: boolean;
  /** User-added tags (persisted in the local sidecar store). */
  tags: string[];
  /** The extra library folder this clip is in; null/absent = the save folder. */
  folder?: string | null;
  /** Moments marked while recording, seconds. */
  markers?: number[];
  /** Browser-simulation only: object URL for the preview player. */
  preview_url?: string;
  /** Still being written (a recording, or another app has it open): no length or picture yet. */
  writing?: boolean;
  /** The clip's own sound check: a short badge ("No mic", "PC sound gap") and the full text. */
  sound_badge?: string | null;
  sound_note?: string | null;
}

/** One batch of library changes (`lastshot://library-delta`), numbered. */
export interface LibraryDelta {
  seq: number;
  added: ClipMetadata[];
  changed: ClipMetadata[];
  removed: string[];
  renamed: { from: string; clip: ClipMetadata }[];
  /** Folders whose contents changed (any kind of file). */
  dirs: string[];
  /** A folder was made, removed or renamed. */
  folders: boolean;
  /** A screenshot was added, removed or renamed. */
  shots: boolean;
  /** Too much changed to describe: read the whole list again. */
  reset: boolean;
}

/** The whole library and the last delta it includes. */
export interface LibrarySnapshot {
  seq: number;
  clips: ClipMetadata[];
}

export interface TrimResult {
  path: string;
  file_name: string;
  duration_seconds: number;
  size_bytes: number;
  elapsed_ms: number;
  snapped_start_seconds: number;
}

/** A clip re-encoded to fit a size limit. */
export interface ShrinkResult {
  path: string;
  file_name: string;
  size_bytes: number;
  duration_seconds: number;
  width: number;
  height: number;
  fps: number;
  video_kbps: number;
  elapsed_ms: number;
  attempts: number;
  /** "gpu", "cpu-hw" or "cpu"; "" when nothing was re-encoded (it already fit). */
  engine?: string;
  /** Set when the file was made but could not be put on the clipboard. */
  copy_warning?: string;
  /** Why this took longer than a plain cut. */
  note?: string;
}

/** The viewer's quick-edit save (src-tauri/src/quick_edit.rs QuickArgs). */
export interface QuickEditArgs {
  key: string;
  path: string;
  /** Kept parts, seconds, in play order. */
  parts: [number, number][];
  exact?: boolean;
  /** Fractions of the source frame (before the turn). */
  crop?: { x: number; y: number; w: number; h: number } | null;
  /** Clockwise quarter turns on top of the clip's own. */
  turn?: number;
  speed?: number;
  /** Sound volume baked in, 1 = as is (up to 8, limited). */
  gain?: number;
  soundOnly?: boolean;
  dest: "clips" | "replace" | "share" | "send";
  name?: string;
}

/** A finished quick-edit save. */
export interface QuickEditDone extends ShrinkResult {
  /** "copy" (lossless), "render" (encoded), "shrink" (the lossless cut did not fit the share size). */
  route: string;
  over?: boolean;
  clip?: ClipMetadata;
  /** Where each part really starts in the source (lossless: its key frame). */
  starts: number[];
  /** Overwrite: hand to quickEditUndo to put the original back. */
  undo?: string;
  /** Overwrite of an MKV: the clip's old path (it is an .mp4 now). */
  replaced?: string;
}

/** Where a lossless cut of a clip can start. */
export interface CutKeys {
  keys: number[];
  duration: number;
  lossless: boolean;
  why?: string;
}

/** One piece of an export: `path` from `start` to `end` seconds (null = to the end). */
export interface ExportSegment {
  path: string;
  start: number;
  end: number | null;
}

/** Part of the picture to keep, as fractions (0-1) of the frame. */
export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A saved editor project file (`.lsproj`). */
export interface ProjectFile {
  path: string;
  name: string;
  /** Last change, ms since 1970. */
  modified: number;
  bytes: number;
  /** Length of the edit in seconds. */
  duration?: number;
  /** Clips, pictures and sounds on its timeline. */
  clips?: number;
  /** The file of its first video or picture (the thumbnail). */
  firstMedia?: string | null;
}

export interface ShrinkProgress {
  path: string;
  progress: number;
  /** Which encode pass (1 = the first; a size target that overshot is encoded again, and the bar starts over). */
  pass?: number;
}

/** A window outline on the snipped monitor (physical px, front-most first). */
export interface SnipWindowRect {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
}

export interface SnipCapture {
  /** Which open of the layer this is (the app's own; 0 in a browser). */
  seq?: number;
  /** The snip shortcut (pressed again while the overlay is open, it opens the hub). */
  hub_key?: string;
  /** Over a game: the layer never has the focus; the hub's input window and hook drive its mouse. */
  nofocus?: boolean;
  image: string;
  width: number;
  height: number;
  windows: SnipWindowRect[];
  /**
   * How the snip opens: "shot" (screenshot) or "rec" (record an area) tab;
   * "text" / "colour" (copy text or a colour); "last" / "window" (snip the
   * last area or the window in front at once, without showing the overlay).
   */
  start_mode?: "shot" | "rec" | "text" | "colour" | "free" | "live" | "last" | "window" | "hub" | "resnip" | "bar";
  /** The monitors in the picture (physical px, relative to it); black between them. */
  monitors?: SnipWindowRectNoTitle[];
  /** The monitor the cursor was on: the bar opens there. */
  home?: number;
  /** The picture's corner on the desktop (physical px). */
  origin?: [number, number];
  /** The window that was in front, relative to the picture. */
  active?: SnipWindowRect | null;
  /** The mouse pointer at the press (relative to the picture), drawn in when "Include the pointer" is on. */
  pointer?: { x: number; y: number; w: number; h: number; image: string } | null;
}

export type SnipWindowRectNoTitle = Omit<SnipWindowRect, "title">;

/** Draw on screen's window: its size and monitors (physical px, relative to it). */
/** Where the Draw toolbar's own window may go (desktop pixels). */
export interface DrawBarInfo {
  work: { x: number; y: number; w: number; h: number };
  avoid: { x: number; y: number; w: number; h: number } | null;
}

export interface PresentInfo {
  /** The toolbar is in its own window (kept out of captures); the page draws none. */
  bar_window?: boolean;
  /** Where the toolbar should not start: the recorded area and its bar (window pixels). */
  avoid?: { x: number; y: number; w: number; h: number } | null;
  width: number;
  height: number;
  monitors: SnipWindowRectNoTitle[];
  home: number;
}

export interface SnipDone {
  path: string | null;
  copied: boolean;
  /** A message instead of "Screenshot copied" (copied text, a colour). */
  title?: string | null;
  body?: string | null;
}

/** A screenshot in the hub's Recent strip. */
export interface RecentShot {
  path: string;
  file_name: string;
  size_bytes: number;
  /** Last written, ms since 1970. */
  modified_ms: number;
}

export interface OcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface OcrLine {
  text: string;
  words: OcrWord[];
}
/** Text read from a snip, in picture pixels. */
export interface OcrResult {
  lines: OcrLine[];
  language: string;
}

export type SnipKeyAction = "area" | "draw" | "text" | "colour" | "last" | "window" | "rec" | "hub" | "live" | "bars" | "delay";
/** The extra screenshot hotkeys ("" = none). */
export type SnipKeys = Record<SnipKeyAction, string>;
/** An extra replay save key with its own length (seconds, 0 = the whole replay) and an optional wait after the press. */
export interface SaveKey {
  key: string;
  seconds: number;
  after: number;
}

/** Result of splitting a clip in two at the playhead. */
export interface SplitResult {
  partA: TrimResult;
  partB: TrimResult;
}

export interface ClipSavedPayload {
  clip: ClipMetadata;
  flushMs: number;
  triggeredBy: "hotkey" | "ui" | "tray" | string;
  /**
   * Whether the deck should open the trimmer. The Rust side sets this to
   * false when a hotkey save happens while a game has focus (raising the
   * deck would steal focus and minimise the game). Undefined = fall back to
   * the user's `openTrimmerAfterSave` setting (browser sim).
   */
  openTrimmer?: boolean;
  /** The clip's own check found a problem (black picture, no sound). */
  warning?: string;
  /** What a save key with its own length saved: "the last 30 s". */
  length?: string;
  /** The engine played the save chime already (the window plays none). */
  chimed?: boolean;
}

/** What Lastshot records (instant replay and recordings alike). */
export type CaptureSource =
  | { kind: "display" }
  | { kind: "window"; hwnd: number; exe: string; title: string; method?: WindowMethod };

/** How a window is captured: crop it out of the screen while it is visible
 * (never touches the app), Windows Graphics Capture, or automatic. */
export type WindowMethod = "auto" | "crop" | "capture";

/** Full-screen capture method (hidden setting). */
export type DisplayMethod = "auto" | "duplication" | "graphics-capture";

/** A camera for the Studio webcam layer (`id` = Media Foundation link). */
export interface CameraInfo {
  id: string;
  name: string;
}

/** Whose sound the PC-sound track records. "only"/"except" are old profiles (one app). */
export type AppAudio =
  | { kind: "all" }
  | { kind: "defaultOutput" }
  | { kind: "outputs"; ids: string[] }
  | { kind: "apps"; exes: string[] }
  | { kind: "allExcept"; exes: string[] }
  | { kind: "only"; exe: string }
  | { kind: "except"; exe: string };

/** A window that can be recorded on its own. */
export interface WindowInfo {
  hwnd: number;
  title: string;
  exe: string;
  pid: number;
  width: number;
  height: number;
}

export interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  refresh_hz: number;
  primary: boolean;
  adapter: string;
}

export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

/** Video codecs the encoder can write. AV1 needs an RTX 40, RX 7000 or Intel Arc GPU. */
export type VideoCodec = "h264" | "hevc" | "av1";
/** VBR = around the bitrate; CBR = constant bitrate; CQP = constant quality. */
export type RateControl = "vbr" | "cbr" | "cqp";
/** "auto" follows Game Mode (speed when it is on). */
export type EncoderPreset = "auto" | "speed" | "balanced" | "quality";
/** "auto" = the GPU that draws the screen, then any other GPU, then software. */
export type EncoderBackend = "auto" | "nvidia" | "amd" | "intel" | "software";

export interface AppSettings {
  bufferSeconds: number;
  targetFps: number;
  /** Target bitrate for VBR and CBR (kbps). */
  bitrateKbps: number;
  /** Falls back to HEVC, then H.264, when the PC cannot encode it (and says so). */
  codec: VideoCodec;
  /** Screen recording container. MP4 is crash-safe; MKV is there for OBS habits. */
  recordingFormat: "mp4" | "mkv";
  /** MKV only: convert to MP4 after the recording stops (the MKV goes once the MP4 is checked). */
  remuxMkv: boolean;
  rateControl: RateControl;
  /** CQP only: 1-51, lower = better quality and bigger files. */
  cqpLevel: number;
  /** Seconds between keyframes, 0.25-10. */
  keyframeSeconds: number;
  encoderPreset: EncoderPreset;
  /** Sound bit rate in kbit/s of recordings and the replay: 96, 128, 160 or 192. */
  audioKbps: number;
  /** One sound channel instead of two. */
  audioMono: boolean;
  encoderBackend: EncoderBackend;
  monitorIndex: number;
  captureSystemAudio: boolean;
  captureMicrophone: boolean;
  outputDir: string;
  hotkeySave: string;
  hotkeyToggle: string;
  openTrimmerAfterSave: boolean;
  minimizeToTray: boolean;
  /** Closing to the tray only hides the window (opens instantly, keeps its memory). */
  keepWindowWarm?: boolean;
  /** Load the hub, pages and lists ahead while the PC is idle (warm.rs). */
  warmLoading?: boolean;
  /** Warm items switched off ("hub", "chunks"). */
  warmSkip?: string[];
  /** Double-click on a video or picture: nothing (default), full screen or play/pause. */
  mediaDoubleClick?: "none" | "fullscreen" | "playpause" | "zoom";
  /** The modules the user added (first run, Home); null/absent until the first run picked. */
  modules?: string[] | null;
  /** The heavy modules (editor, studio) that load with Lastshot; the rest load when first asked for. */
  startModules?: string[] | null;
  autostartBuffer: boolean;
  playSaveSound: boolean;
  /** Windows notifications make Windows' ding (default off). */
  notifySound?: boolean;
  /** Windows notifications for what went fine ("Clip saved"); off: only problems show (default on). */
  notifyInfo?: boolean;
  /** The live hub over the desktop closes itself after this many idle minutes (0 = never; default 2). */
  idleHubMinutes?: number;
  /** Our bars, frames and overlays appear in screenshots and recordings (default off). */
  showUiInCaptures?: boolean;
  /** Warn about black or silent clips: in Lastshot and as a notification, in Lastshot only, or off. */
  clipWarn?: "both" | "app" | "off";
  resourceGuard: boolean;
  /** What the guard does when the PC is overloaded: warn only, or protect the game (lower the replay's frame rate, then bitrate, then pause; undone when the load drops). */
  resourceGuardMode?: "warn" | "protect";
  /** Most memory the replay may use, in MB (0 = automatic: a quarter of the RAM). */
  replayRamLimitMb?: number;
  /** Pin the control deck above full-screen games. */
  alwaysOnTop: boolean;
  /** Per-game capture presets (ShadowPlay style). */
  profiles: CaptureProfile[];
  /** Foreground exe → profile mapping (auto-switch). */
  profileMap: ProfileMapEntry[];
  /** When on, the mapped profile follows the game that has focus. */
  autoSwitchProfiles: boolean;
  /** Launch Lastshot hidden to tray at Windows sign-in. */
  launchAtStartup: boolean;
  /** Delete clips older than N days at launch (0 = keep everything). */
  autoCleanupDays: number;
  /** Keep the save location under this many GB: the oldest unstarred clips go to the Recycle Bin at launch (0 = no limit). */
  cleanupMaxGb: number;
  /** Save clips into per-game subfolders and tag them with the game. */
  organizeByGame: boolean;
  /** When the foreground game leaves focus, save its last 30 s automatically. */
  autosaveOnGameExit: boolean;
  /** The save card: "auto" (windowed games and the desktop; never over a full-screen game: another screen, else sound, tray dot and summary), "always" (over borderless games too) or "off". */
  saveCard?: "auto" | "always" | "elsewhere" | "off";
  /** The save card's size. */
  saveCardSize?: "small" | "normal" | "large";
  /** Seconds the save card stays (1-10). */
  saveCardSeconds?: number;
  /** Seconds before the press a mark lands (default 5). */
  marksPreroll?: number;
  /** A mark also saves the replay (default off). */
  marksSaveClip?: boolean;
  /** A short sound on a mark (default off). */
  marksChime?: boolean;
  /** Corner of the save card (default bottom right). */
  saveCardCorner?: "top-right" | "top-left" | "top-middle" | "bottom-left" | "bottom-right" | "bottom-middle";
  /** How strong the save card is, percent (30-100; default 80: a bit see-through). */
  saveCardOpacity?: number;
  /** The kinds whose card is off: "clip", "recording", "screenshot", "mark". */
  saveCardOff?: string[];
  /** Games the card never shows over (name or exe). */
  saveCardNeverGames?: string[];
  /** Where the replay keeps its history: "auto", "memory" or "disk". */
  replayStore?: "auto" | "memory" | "disk";
  /**
   * Game Mode: cap capture at 1080p/60, tune the encoder for speed and keep
   * background UI work quiet while a game is running. Applies on engine start.
   */
  performanceMode: boolean;
  /**
   * Privacy mode: when no game has the foreground focus the buffer stops
   * accumulating (and is cleared), so clips can never contain desktop content.
   */
  privacyPauseWhenUnfocused: boolean;
  /** Discord status ("Clipping Roblox") while Lastshot is in use. Local only: it talks to the Discord app on this PC. */
  discordPresence: boolean;
  /** Name the game in the Discord status. */
  discordShowGame: boolean;
  /** A "Get Lastshot" button on the Discord status. */
  discordShowButton: boolean;
  /** Also show a status while nothing is being captured. */
  discordShowIdle: boolean;
  /** Also show Lastshot's own card next to the game's own (friends see it in the full profile). Default off. */
  discordSecondCard?: boolean;
  /** Exes the user marked as games (lower case, "mygame.exe"). */
  discordGames?: string[];
  /** Exes the user marked as not a game. */
  discordNotGames?: string[];
  /** Exes Lastshot learned as games by how they played. */
  discordLearned?: string[];
  /** Per game (T67, U6): hide it from the card, its own line under the name, its own name. One row per exe; empty = the default. */
  discordGameCards?: DiscordGameCard[];
  /** The card stops showing the game after this many minutes with no keyboard, mouse or controller input (T69, U8); 0 = off. Default 10. */
  discordAwayMinutes?: number;
  /** While away: "hide" (nothing, the default) or "away" (the second line says Away). */
  discordAwayMode?: "hide" | "away";
  /** Hold Lastshot's toasts while you stream or screen-share (T71); default on. */
  discordHideToastsStreaming?: boolean;
  /** System (game) audio volume in the mix, 0-100. Applies live. */
  gameVolume: number;
  /** Microphone volume in the mix, 0-100. Applies live. */
  micVolume: number;
  /** Specific microphone device ID, or null for Windows default console device. */
  micDeviceId?: string | null;
  /** Several microphones at once (ids; "default" = Windows' default). Empty = micDeviceId. */
  micDeviceIds?: string[];
  /** Lastshot's own sound (viewer, previews) goes into clips too. */
  recordOwnSound?: boolean;
  /** "Separate tracks in clips": after the mix (track 1), each kind of sound heard on its own track. On by default. */
  separateTracks?: boolean;
  /** Shares (Discord, the clipboard) keep every track; off: the mix only. */
  shareTracks?: boolean;
  /** "Clean up my voice": low cut, noise gate, compressor, limiter on the mic. Applies live. */
  cleanVoice?: boolean;
  /**
   * Adaptive capture (ECO): on battery or under memory pressure the deck
   * shrinks the rolling buffer live and caps the fps. Invisible when off.
   */
  adaptiveEco: boolean;
  /** Battery % at or below which ECO kicks in while on battery. */
  ecoBatteryThresholdPct: number;
  /** Free physical RAM (GiB) below which ECO kicks in. */
  ecoRamFreeGbs: number;
  /**
   * Check GitHub for a newer signed release at startup.
   *
   * Default `false`: Lastshot promises "no telemetry, no background network",
   * so the silent startup probe is opt-in. The manual button in Settings
   * always works.
   */
  checkUpdatesOnStartup: boolean;
  /** Which versions the update check tells about: "auto" = betas while you run a beta. */
  updateTrack: "auto" | "stable" | "beta";
  /** "Shrink & copy" size limit in MB (Discord's free cap is 10). */
  shareSizeMb: number;
  /** Discord channels to send clips to from the Share menu (webhook URLs; at most 20). */
  discordChannels?: { name: string; url: string }[];
  /** Hotkey that opens the snipping overlay. */
  hotkeySnip: string;
  /** Also save every snip as a PNG in <clips folder>\Screenshots. */
  snipSaveToFolder: boolean;
  /** Which screens a snip freezes: "auto" (default: a full-screen game's screen, else the mouse's), "all", "cursor", or "monitor:<index>". */
  snipScope: string;
  /** The snip shortcut in an exclusive full-screen game: "shot" (a screenshot, the game keeps the screen) or "open" (the layer anyway). */
  snipInFullscreen?: string;
  /** What the hub shortcut opens: the full hub (default) or straight the snip. */
  hubOpens?: "hub" | "shot";
  /** Where the quick bar sits (its centre's x, its top's y, as fractions of its screen). */
  quickBarAt?: [number, number] | null;
  /** Keep the capture layer loaded while hidden (opens at once; uses some memory). */
  snipKeepReady?: boolean;
  /**
   * Extra folders whose videos show up in Clips too. Lastshot only saves to
   * outputDir; auto-cleanup and "Delete all" never touch these.
   */
  libraryFolders: string[];
  /** Starts / stops a screen recording. */
  hotkeyRecord: string;
  /** Pauses / resumes the running screen recording. */
  hotkeyPause: string;
  /** Optional ("" = none): marks a moment while recording. */
  hotkeyMark: string;
  /** Optional ("" = none): takes back the last mark. */
  hotkeyUnmark: string;
  /** Optional ("" = none): mutes the microphone in the recording. */
  hotkeyRecMic: string;
  /** Optional ("" = none): opens the last save. */
  hotkeyLastOpen: string;
  /** Optional ("" = none): the last save to the Recycle Bin; again within 10 s puts it back. */
  hotkeyLastDelete: string;
  /** Optional ("" = none): hides the save card now. */
  hotkeyCardHide: string;
  /** Seconds counted down before a recording starts (0 = off). */
  recordCountdown: number;
  /** The recording stops and saves after this many minutes, pauses not counted (0 = no limit). */
  recordMaxMinutes: number;
  /** The recording stops and saves at this file size in GB (0 = no limit). */
  recordMaxGb: number;
  /** At the time or size limit, go on in a new file instead of stopping. */
  recordSplit: boolean;
  /** The Quality choice made: small, balanced, max, or custom once a value below was typed. */
  recordQuality: "small" | "balanced" | "max" | "custom";
  /** Open the recordings folder after a recording is saved (never over a full-screen game). */
  recordOpenFolder: boolean;
  /** File name template, e.g. "{app} Recording {date} {time}" (no extension). */
  recordFileName: string;
  /** A file with that name exists: add " 2", " 3"… or replace it (old one to the Recycle Bin). */
  recordIfExists: "number" | "overwrite";
  /** The recording stops (and keeps what it has) when the drive has less free space than this. */
  diskReserveMb: number;
  /** On-screen control bar: while recording, always, or never. */
  controlBar: "recording" | "always" | "off";
  /** Studio layers on the recorded screen. */
  studioLayers: "recording" | "always" | "off";
  /** What the engine captures: the monitor above, or one window / app. */
  captureSource: CaptureSource;
  /** PC sound: everything, only one app, or everything except one app. */
  appAudio: AppAudio;
  /** Draw the mouse pointer into recordings and replays. */
  captureCursor: boolean;
  /** Full-screen capture method; "auto" for nearly everyone. */
  displayMethod?: DisplayMethod;
  /** "Open with Lastshot" on MP4 files in Explorer. */
  explorerOpenWith: boolean;
  /** Lastshot is offered in Windows' Open with list and Default apps. */
  registerFileTypes: boolean;
  /** Files opened from outside: their own viewer window, or a tab in the main window. */
  openOutsideIn: "window" | "tab";
  /** Files opened from outside reuse the one open viewer window. */
  reuseViewerWindow: boolean;
  /** Files' This PC search index (Settings › Viewer and files; changed by the Plus module). */
  pcIndex?: { on: boolean; drives: string[]; capMb: number };
  /** Screenshot folder; empty = `<save location>\Screenshots`. */
  screenshotDir: string;
  screenshotFormat: "png" | "jpg";
  /** JPG quality, 50-100. */
  screenshotQuality: number;
  /** Put screenshots on the clipboard. */
  screenshotCopy: boolean;
  /** Also put the saved file's path on the clipboard, as text next to the picture. Off by default. */
  screenshotCopyPath?: boolean;
  /** File name template ({app} {date} {clock} {stamp} {w} {h} {n}); empty = "{app} {date} {clock}". */
  screenshotName?: string;
  /** Also done to a finished screenshot: "" nothing, "pin" pins it on screen. */
  screenshotAfter?: "" | "pin";
  /** What a capture key does when the capture is made ("copy" | "save" | "pin" | "markup" | "ask"); empty = the key's usual behaviour. */
  snipAfterArea?: string;
  snipAfterLast?: string;
  snipAfterWindow?: string;
  /** A window capture keeps a margin of screen round the window, where its shadow falls. Off by default. */
  snipWindowShadow?: boolean;
  /** Resize on save: "" (as taken), "50%" or "1280w". */
  snipResize?: string;
  /** Draw the mouse pointer (where it was at the press) into screenshots. Off by default. */
  snipPointer?: boolean;
  /** Seconds before a delayed screenshot from its key (1-60). */
  snipDelaySecs?: number;
  /** More screenshot hotkeys (none by default). */
  snipKeys?: SnipKeys;
  /** Extra replay save keys, each with its own length (none by default). */
  saveKeys?: SaveKey[];
  /** Screen recording folder; empty = the save location. */
  recordingDir: string;
  /** Hides folder paths on screen. */
  streamerMode: boolean;
  /** The mouse wheel over a knob, slider or number: "volume" (default), "all" or "never". */
  wheelPolicy: "volume" | "all" | "never";
  /** In-app shortcut rebindings: "scope:id" -> keys ("" = no key). */
  shortcuts: Record<string, string>;
  /** UI scale of the app windows (1 = 100 %). */
  uiScale: number;
  /** Tabs not looked at for this many minutes unload to free memory (0 = never). */
  tabUnloadMinutes?: number;
  /** The app's windows and their tabs (written by the shell commands). */
  shell?: { windows: { label: string; tabs: string[]; active: string }[] };
}

/** A running screen recording. */
export interface RecordingStatus {
  path: string;
  file_name: string;
  seconds: number;
  paused: boolean;
  /** False once it ended on its own; collect it with stopRecording. */
  active: boolean;
  /** File size so far. */
  bytes: number;
  /** Something to know while recording, e.g. "Disk almost full: about 6 minutes left". */
  notice: string | null;
  /** Why it stopped by itself, if it did. */
  ended: string | null;
  /** Seconds until the time or size limit or a full disk, whichever comes first. */
  seconds_left: number | null;
  /** Engine time (100 ns) at file time 0, for latency tests. */
  start_hns?: number | null;
}

/** What the control bar and Home show. */
export interface BarState {
  recording: RecordingStatus | null;
  /** Seconds left before a recording starts (it has not started yet). */
  countdown: number | null;
  micMuted: boolean;
  micOn: boolean;
  replayOn: boolean;
  hotkeyRecord: string;
  hotkeyPause: string;
  hotkeySave: string;
  hotkeySnip: string;
  hotkeyMark: string;
  hotkeyRecMic: string;
  /** The key that collapses the bar to a tiny button and back. */
  hotkeyBars?: string;
  /** Size of the recorded area ("1280×720"); null = whole screen. */
  area?: string | null;
  /** The bar sits at the recorded area and uses its short layout. */
  atArea?: boolean;
  /** The recording that was just saved: the bar offers Copy / Open / Folder for a while. */
  saved?: { path: string; fileName: string; seconds: number; bytes: number; width: number; height: number } | null;
  /** Moments marked so far in this recording. */
  markers?: number;
  /** Marks of the live replay inside its buffer. */
  replayMarks?: number;
  /** Recording file size so far. */
  bytes?: number;
  /** 0-1 while a stopped recording is being finished. */
  finishing?: number | null;
  /** "Saving the recording" / "Cutting the recording to the area". */
  finishingLabel?: string | null;
  /** The control bar window is open. */
  barOpen?: boolean;
  /** Drawing on the screen is on. */
  drawing?: boolean;
  /** The recorded area can be dragged by its frame (unless locked). */
  areaMovable?: boolean;
  areaLocked?: boolean;
}

/** What this PC can encode: hardware encoder names per codec, and software. */
export interface EncoderCaps {
  codecs: { codec: VideoCodec; hardware: string[]; software: boolean }[];
  sessions: number;
}

/** What a video file needs to play everywhere. */
export interface Diagnosis {
  need: "nothing" | "repair-in-place" | "remux" | "unfixable";
  container: string;
  seconds: number;
  video: string | null;
  audio: string | null;
  /** Written by Lastshot. */
  ours: boolean;
  message: string;
}

/** Result of a repair or a convert to MP4. */
export interface FixResult {
  path: string;
  newFile: boolean;
  seconds: number;
  message: string;
}

export interface RepairProgress {
  path: string;
  /** 0-1 */
  progress: number;
}

/** Something the backend wants the user to know (toast). */
export interface Notice {
  message: string;
  level: "info" | "warning";
  /** One button that puts settings back ("Keep top right"), through the Settings page's own path. */
  action?: { label: string; patch: Partial<AppSettings> };
}

/** Small picture of the recorded screen (Studio preview). */
export interface ScreenShot {
  image: string;
  width: number;
  height: number;
  name: string;
}

/** A subtitle track stored inside a video file (the Rust `embedded_subtitles` command). */
export interface EmbeddedSubtitleTrack {
  index: number;
  language: string;
  name: string;
  default: boolean;
  forced: boolean;
  image: boolean;
  codec: string;
  cues: { start: number; end: number; text: string; italic: boolean; /** ASS tracks: Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text with the tags. */ raw?: string }[];
  /** ASS / SSA tracks: the script header (styles, resolution). */
  header?: string;
}

/** One chapter of a video (MKV or MP4), from the Rust `viewer_media_info` command. */
export interface FileChapter {
  start: number;
  end: number;
  title: string;
}

/** One track of a video file: picture, sound or subtitles. */
export interface FileTrack {
  kind: "video" | "audio" | "subtitle";
  /** 0-based among the tracks of its kind. */
  index: number;
  codec: string;
  language: string;
  name: string;
  default: boolean;
  width: number;
  height: number;
  fps: number;
  channels: number;
  sampleRate: number;
  /** Which AAC sound track this is for the audio-track switch; null when Lastshot cannot switch to it. */
  remuxIndex: number | null;
}

/** What is inside a video file (tracks and chapters). */
export interface FileMediaInfo {
  container: string;
  duration: number;
  tracks: FileTrack[];
  chapters: FileChapter[];
}

/** A file added to the Editor: what it is. */
export interface MediaInfo {
  kind: "video" | "audio";
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

/** What the Editor sends to be rendered (see `media/compose.rs`). */
export interface RenderProject {
  width: number;
  height: number;
  fps: number;
  video: { path?: string; png?: string; start: number; duration: number; srcIn: number }[];
  overlays: { png: string; start: number; duration: number; x: number; y: number; opacity: number }[];
  audio: {
    path: string;
    start: number;
    duration: number;
    srcIn: number;
    volume: number;
    fadeIn: number;
    fadeOut: number;
  }[];
  targetMb?: number | null;
}

/** Space on one drive. */
export interface DiskInfo {
  root: string;
  totalBytes: number;
  freeBytes: number;
}

/** A point-in-time snapshot of the machine's power / memory state. */
export interface PowerState {
  /** True when running on battery (DC power). */
  onBattery: boolean;
  /** 0-100 remaining battery (100 when on AC or unknown). */
  batteryPercent: number;
  /** Available physical memory in bytes. */
  availableRamBytes: number;
  /** Total physical memory in bytes. */
  totalRamBytes: number;
}

/** One per-game capture preset. `id` is a stable slug like "competitivo". */
export interface CaptureProfile {
  id: string;
  name: string;
  bufferSeconds: number;
  targetFps: number;
  bitrateKbps: number;
  codec: "h264" | "hevc";
}

/** Maps a foreground executable (lowercase, e.g. "cs2.exe") to a profile. */
export interface ProfileMapEntry {
  profileId: string;
  exeName: string;
}

/** The window currently owning focus, as reported by the native backend. */
/** What the Discord status shows right now (Settings › App › Discord status). */
/** One game's own card settings (settings.rs GameCard). */
export interface DiscordGameCard {
  exe: string;
  /** Lastshot on this game's card (T76, T78): Automatic = only when the game shows no card of its own. Old profiles had "hide" (= never): read by the backend, never written. */
  card: "automatic" | "always" | "never";
  line: string;
  name: string;
  /** While you are away (U8): the global choice, keep showing the game, show Away, or hide it. Missing = automatic. */
  away?: "automatic" | "keep" | "away" | "hide";
}

/** The record the card is built from (discord_card.rs Card as JSON): what Discord is sent, and what the preview draws. */
export interface DiscordCard {
  name: string | null;
  details: string | null;
  state: string | null;
  start: number;
  largeImage: string | null;
  largeText: string | null;
  smallImage: string | null;
  smallText: string | null;
  button: { label: string; url: string } | null;
}

export interface DiscordStatus {
  enabled: boolean;
  /** Connected to a running Discord. */
  connected: boolean;
  /** "" = nothing is shown. */
  details: string;
  state: string;
  /** Discord turned the status down, in its own words ("" = accepted). Older builds leave it out. */
  refused?: string;
  /** A game is running, so the status is shown. */
  game?: boolean;
  /** The game found ("Valorant") and its exe. */
  gameName?: string;
  gameExe?: string;
  /** The card's big picture now (the game's icon, else Lastshot's; "" = nothing shown). */
  icon?: string;
  /** The game's own icon is used, with Lastshot's in its corner. */
  gameIcon?: boolean;
  /** Games Lastshot learned by itself from how they played. */
  learned?: string[];
  /** The game sends its own Discord card (true, or the words of how it was found: "its Discord app is in its exe"). Lastshot then stays out of it. Older builds leave it out. */
  ownCard?: boolean | string;
  /** The game's start, unix seconds (the card's timer). */
  startedUnix?: number;
  /** Why the game counts, in words ("it is installed in Riot Games"); "" with no game. */
  why?: string;
  /** Which card goes out: ours | second | waiting | none | off | idle | away (you are away and chose to show nothing) | "". */
  card?: string;
  /** The record the frame is made from (null = nothing is sent). Sent under `record` because `card` is the label above. */
  record?: DiscordCard | null;
  /** Why Discord refused, as a key: "pid" (the game's id was refused; the card shows under Lastshot's), "payload" (code 4000), "other", "" = accepted. */
  refusedKey?: "pid" | "payload" | "other" | "";
  /** One sentence: why Lastshot's card is on or off for the game shown (T77); "" with the replay off. */
  cardWhy?: string;
  /** The game shown is not in front: it was the last one in front (T81, T83), kept while another app is. */
  lastFront?: boolean;
  /** You are away: no input for the Away minutes (the card is hidden or says Away, by the choice). */
  away?: boolean;
}

export interface ForegroundGame {
  exe: string;
  title: string;
}

/** Live download state surfaced by the auto-updater (About & Updates). */
export interface UpdateProgress {
  phase: "PENDING" | "DOWNLOADING" | "INSTALLING";
  downloaded: number;
  total: number;
}

export const VENDOR_LABEL: Record<EncoderVendor, string> = {
  nvenc: "NVIDIA NVENC",
  "amd-amf": "AMD AMF",
  "intel-qsv": "Intel Quick Sync",
  "media-foundation-software": "MF Software",
  unavailable: "Unavailable",
};

export const VENDOR_ACCENT: Record<EncoderVendor, string> = {
  nvenc: "#76ff9c",
  "amd-amf": "#ff5f6d",
  "intel-qsv": "#4fc3ff",
  "media-foundation-software": "#ffc94f",
  unavailable: "#64748b",
};

/** The engine's game-aware work (background.rs). */
export interface BackgroundStatus {
  activeProfileId: string | null;
  eco: { active: boolean; reason: "battery" | "ram" | "off" } | null;
}

/** The capture layer opened: which open, and whether it is the quick bar. */
export interface SnipOpen {
  seq: number;
  bar: boolean;
  /** For the quick bar: instant replay's state with the open (it paints at once). */
  replay?: { on: boolean; buffer_seconds: number; buffered_seconds: number } | null;
  /** Over a full-screen app the bar has no focus: its keys are short-lived global shortcuts. */
  keys?: BarKeys | null;
  /** A scrolling capture's bar (the layer's window, small, beside the area). */
  scroll?: { manual: boolean; width: number; height: number } | null;
}

/** The quick bar's keys while it has no focus (each is `mods` + its own part). */
export interface BarKeys {
  mods: string;
  lengths: { seconds: number | null; key: string }[];
  shot: string | null;
  close: string;
  record: string | null;
  recording: boolean;
  /** How the app in front fills its screen ("borderless", "exclusive", ...; empty: nothing full screen). */
  kind: string;
  /** Keys that could not be set (taken by another app or a Lastshot key). */
  missing?: string[];
  /** The wheel reaches the hub (Windows' "Scroll inactive windows when I hover over them"); false: it goes to the game. */
  wheel?: boolean;
  /** No full-screen app in front: the hub has the focus (typing works, the page has its own mouse and keys). */
  focus?: boolean;
}
