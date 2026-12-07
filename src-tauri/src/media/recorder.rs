//! Lastshot capture engine.
//!
//! Pipeline (all GPU resident, zero CPU readback of pixel data):
//!
//! ```text
//!  IDXGIOutputDuplication ──► ID3D11Texture2D (B8G8R8A8)
//!            │
//!            ├─► ID3D11VideoProcessor  (BGRA ➜ NV12, scale, full/limited range)
//!            │
//!            └─► IMFTransform (hardware H.264/HEVC MFT: NVENC / AMF / QSV)
//!                        │
//!                        └─► EncodedPacket ──► RollingRingBuffer (Arc<[u8]>)
//!                                                        │
//!                          Alt+C / recording ──► container::stream ➜ .mp4 / .mkv
//! ```
//!
//! Design notes
//! * The ring buffer stores **already encoded** H.264 access units, which is why
//!   120 s of 1080p60 costs ~90 MB of RAM at 6 Mbit/s instead of ~45 GB of raw
//!   BGRA. Idle footprint (buffer disarmed) stays below 20 MB.
//! * Every frame payload lives behind an `Arc<[u8]>`, so flushing the buffer to
//!   disk is a pointer-copy snapshot: the capture thread is blocked for tens of
//!   microseconds, not milliseconds.
//! * All DXGI/D3D11 error paths funnel through [`is_device_lost`] and trigger a
//!   full, allocation-free-ish rebuild of the graphics stack while keeping the
//!   already-captured history intact.

#![allow(clippy::too_many_arguments)]

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Public data model (mirrored 1:1 by `src/lib/types.ts` on the frontend)
// ---------------------------------------------------------------------------

/// 100-nanosecond units: the native Media Foundation time base.
pub const HNS_PER_SECOND: i64 = 10_000_000;

/// How long a stop waits for the capture and sound threads. A thread still
/// running then is set aside (joined once it ends) so the app never hangs.
pub const STOP_WAIT: Duration = Duration::from_secs(5);

/// How the last engine stop went (Settings > App > Recorder health).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopReport {
    /// Unix seconds.
    pub at: i64,
    pub total_ms: u64,
    pub recording_ms: u64,
    pub sound_ms: u64,
    pub capture_ms: u64,
    /// Threads that did not end in time (empty = clean).
    pub stuck: Vec<String>,
}

/// Home's line while Windows' secure screen hides everything.
pub const SECURE_NOTICE: &str = "Paused while Windows' lock screen or an administrator prompt is showing (no app can record it). The replay goes on by itself when it closes.";
/// Shown while the replay is armed but no frame arrives.
pub const IDLE_NOTICE: &str = "Instant replay is on, but nothing is being captured right now (the screen is off or locked, or a protected window is in front).";

static LAST_STOP: Mutex<Option<StopReport>> = Mutex::new(None);

/// Whether desktop duplication still sees the screen: the best sign of a
/// game in true exclusive full screen (nothing is composed over it and
/// duplication only fails) versus a flip-model game that Windows also calls
/// "full screen" (it is composed: the live hub shows over it). Times are ms
/// since the first use; the monitor is the one the replay duplicates.
static DUP_T0: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
static DUP_OK_MS: AtomicU64 = AtomicU64::new(0);
static DUP_FAIL_MS: AtomicU64 = AtomicU64::new(0);
static DUP_MON: Mutex<Option<(i32, i32, i32, i32)>> = Mutex::new(None);

fn dup_now_ms() -> u64 {
    DUP_T0.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1
}

pub(crate) fn dup_saw(ok: bool) {
    if ok {
        DUP_OK_MS.store(dup_now_ms(), Ordering::Relaxed);
    } else {
        DUP_FAIL_MS.store(dup_now_ms(), Ordering::Relaxed);
    }
}

/// Pure: what one acquire says about the screen. Some(true): a presented
/// frame (it is composed and seen); None: a timeout or a pointer-only update
/// (nothing either way). Failures are told with dup_saw(false).
pub(crate) fn dup_signal(acquired: bool, last_present_time: i64) -> Option<bool> {
    (acquired && last_present_time != 0).then_some(true)
}

pub(crate) fn dup_monitor(m: Option<(i32, i32, i32, i32)>) {
    *DUP_MON.lock() = m;
    DUP_OK_MS.store(0, Ordering::Relaxed);
    DUP_FAIL_MS.store(0, Ordering::Relaxed);
}

/// When the replay's capture loop last went to its duplication (ms on the
/// DUP_T0 clock; 0: never): it holds one right now.
static DUP_ALIVE_MS: AtomicU64 = AtomicU64::new(0);

pub(crate) fn dup_alive() {
    DUP_ALIVE_MS.store(dup_now_ms(), Ordering::Relaxed);
}

/// The replay duplicates the screen `monitor` right now (its loop used the
/// duplication in the last 300 ms). A second duplication of that output in
/// this process would be refused, so the hub's screen check asks the
/// replay's own frames then (`screen_probe::on_replay_frame`).
pub(crate) fn duplicating(monitor: (i32, i32, i32, i32)) -> bool {
    let alive = DUP_ALIVE_MS.load(Ordering::Relaxed);
    *DUP_MON.lock() == Some(monitor) && alive != 0 && dup_now_ms().saturating_sub(alive) <= 300
}

/// What the replay's duplication of the screen `monitor` says right now:
/// Some(true) when it fails, Some(false) when it delivers, None when
/// nothing duplicates it (no replay, another monitor, Graphics Capture).
/// Evidence for the log only: "it delivers" does NOT mean a window of ours
/// shows there (a game in exclusive full screen or independent flip is
/// duplicated while nothing of ours is drawn: the invisible hub of
/// 2026-11-30). Whether the hub can be seen is `screen_probe::check`.
pub(crate) fn screen_blocked(monitor: (i32, i32, i32, i32)) -> Option<bool> {
    if *DUP_MON.lock() != Some(monitor) {
        return None;
    }
    dup_verdict(DUP_OK_MS.load(Ordering::Relaxed), DUP_FAIL_MS.load(Ordering::Relaxed), dup_now_ms())
}

/// Pure: the last good frame and the last failure (0: never), now.
pub(crate) fn dup_verdict(ok: u64, fail: u64, now: u64) -> Option<bool> {
    const RECENT: u64 = 1_500;
    let ok_recent = ok != 0 && now.saturating_sub(ok) <= RECENT;
    let fail_recent = fail != 0 && now.saturating_sub(fail) <= RECENT;
    match (ok_recent, fail_recent) {
        (_, true) if fail >= ok => Some(true),
        (true, _) => Some(false),
        _ => None,
    }
}

/// The last stop report, plus what is still stalled right now.
pub fn last_stop() -> Option<StopReport> {
    LAST_STOP.lock().clone()
}

/// Joins `h` if it ends within `wait`; gives it back otherwise.
pub fn join_within<T>(h: std::thread::JoinHandle<T>, wait: Duration) -> Result<(), std::thread::JoinHandle<T>> {
    join_value_within(h, wait).map(|_| ())
}

/// Joins `h` if it ends within `wait` and returns what it returned (Err
/// inside: it panicked); gives the handle back otherwise.
pub fn join_value_within<T>(
    h: std::thread::JoinHandle<T>,
    wait: Duration,
) -> Result<std::thread::Result<T>, std::thread::JoinHandle<T>> {
    let deadline = Instant::now() + wait;
    while !h.is_finished() {
        if Instant::now() >= deadline {
            return Err(h);
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    Ok(h.join())
}

/// How long Stop waits for the recording thread to write its last part and
/// close the file. Far more than a working drive needs (well under a
/// second); a drive that does not answer in this time is left to finish in
/// the background, so Stop, the app and the next start never hang on it.
pub const REC_STOP_WAIT: Duration = Duration::from_secs(15);

/// Called once with the result of a recording whose stop timed out, when its
/// thread finally ends (the drive answered again).
pub type LateFinish = Box<dyn FnOnce(RResult<ClipWriteResult>) + Send + 'static>;

/// What a recorder thread is doing right now ("closing the window
/// capture") and since when. Read only when a stop takes too long, so the
/// log names the call a stuck thread is in.
pub struct Breadcrumb(parking_lot::Mutex<(&'static str, Option<Instant>)>);

impl Breadcrumb {
    pub const fn new() -> Self {
        Self(parking_lot::Mutex::new(("not started", None)))
    }
    pub fn set(&self, what: &'static str) {
        *self.0.lock() = (what, Some(Instant::now()));
    }
    pub fn describe(&self) -> String {
        let (what, since) = *self.0.lock();
        match since {
            Some(t) => format!("{what}, for {} ms", t.elapsed().as_millis()),
            None => what.to_string(),
        }
    }
}

/// Where the capture thread is.
pub static CAPTURE_AT: Breadcrumb = Breadcrumb::new();

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EncoderVendor {
    Nvenc,
    AmdAmf,
    IntelQsv,
    MediaFoundationSoftware,
    Unavailable,
}

impl EncoderVendor {
    pub fn label(self) -> &'static str {
        match self {
            EncoderVendor::Nvenc => "NVIDIA NVENC",
            EncoderVendor::AmdAmf => "AMD AMF (VCE)",
            EncoderVendor::IntelQsv => "Intel Quick Sync",
            EncoderVendor::MediaFoundationSoftware => "Media Foundation (software)",
            EncoderVendor::Unavailable => "Unavailable",
        }
    }

    /// Hardware MFTs get the low-latency + async unlock treatment.
    pub fn is_hardware(self) -> bool {
        matches!(
            self,
            EncoderVendor::Nvenc | EncoderVendor::AmdAmf | EncoderVendor::IntelQsv
        )
    }

    fn from_friendly_name(name: &str) -> Self {
        let n = name.to_ascii_lowercase();
        if n.contains("nvidia") || n.contains("nvenc") {
            EncoderVendor::Nvenc
        } else if n.contains("amd") || n.contains("amf") || n.contains("radeon") {
            EncoderVendor::AmdAmf
        } else if n.contains("intel") || n.contains("quick sync") || n.contains("qsv") {
            EncoderVendor::IntelQsv
        } else {
            EncoderVendor::MediaFoundationSoftware
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncoderInfo {
    pub vendor: EncoderVendor,
    pub friendly_name: String,
    pub codec: String,
    pub hardware: bool,
    pub adapter_name: String,
    pub dedicated_vram_mb: u64,
    /// Why this is not the encoder or codec asked for (a fallback), if so.
    #[serde(default)]
    pub notice: Option<String>,
    /// The encoder settings in effect ("VBR 12 Mbit/s, key frame every 1 s").
    #[serde(default)]
    pub detail: String,
}

impl Default for EncoderInfo {
    fn default() -> Self {
        Self {
            vendor: EncoderVendor::Unavailable,
            friendly_name: "Not initialised".into(),
            codec: "H.264".into(),
            hardware: false,
            adapter_name: "—".into(),
            dedicated_vram_mb: 0,
            notice: None,
            detail: String::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Codec {
    H264,
    Hevc,
    /// Needs an RTX 40, RX 7000 or Intel Arc encoder; falls back to HEVC.
    Av1,
}

impl Codec {
    pub fn as_str(self) -> &'static str {
        match self {
            Codec::H264 => "H.264",
            Codec::Hevc => "HEVC",
            Codec::Av1 => "AV1",
        }
    }

    /// `VideoFormatHeader::codec`.
    pub fn header_id(self) -> u8 {
        match self {
            Codec::H264 => 0,
            Codec::Hevc => 1,
            Codec::Av1 => 2,
        }
    }

    pub fn container(self) -> crate::media::container::CodecId {
        use crate::media::container::CodecId;
        match self {
            Codec::H264 => CodecId::H264,
            Codec::Hevc => CodecId::Hevc,
            Codec::Av1 => CodecId::Av1,
        }
    }
}

/// How the encoder spends bits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum RateControl {
    /// Variable bitrate around the target, capped at 1.5x (best for files).
    #[default]
    Vbr,
    /// Constant bitrate (predictable size, streaming-like).
    Cbr,
    /// Constant quality (`cqp_level`); the size follows the picture.
    Cqp,
}

impl RateControl {
    pub fn label(self) -> &'static str {
        match self {
            RateControl::Vbr => "VBR",
            RateControl::Cbr => "CBR",
            RateControl::Cqp => "CQP",
        }
    }
}

/// The encoder's speed / quality trade-off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum EncoderPreset {
    /// Speed in Game Mode, the encoder's own default otherwise.
    #[default]
    Auto,
    Speed,
    Balanced,
    Quality,
}

/// Which encoder to use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum EncoderBackend {
    /// The GPU that draws the screen, then any other GPU, then software.
    #[default]
    Auto,
    Nvidia,
    Amd,
    Intel,
    Software,
}

fn default_audio_kbps() -> u32 {
    192
}

fn default_cqp() -> u32 {
    23
}

fn default_keyframe_seconds() -> f32 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecorderConfig {
    pub buffer_seconds: u32,
    pub target_fps: u32,
    /// 0 = native monitor resolution.
    pub width: u32,
    pub height: u32,
    /// Game Mode downscale ceiling (0 = native). Keeps aspect ratio.
    #[serde(default)]
    pub max_height: u32,
    /// Game Mode: cheap encoder tuning + gentler thread priorities.
    #[serde(default)]
    pub performance_mode: bool,
    pub bitrate_kbps: u32,
    pub codec: Codec,
    pub monitor_index: u32,
    pub capture_system_audio: bool,
    pub capture_microphone: bool,
    /// Mix balance for the *system* audio source, 0-100 (100 = unity gain).
    pub game_volume: u32,
    /// Mix balance for the microphone source, 0-100 (100 = unity gain).
    pub mic_volume: u32,
    /// Specific microphone device ID, or None for system default.
    pub mic_device_id: Option<String>,
    pub output_dir: PathBuf,
    /// Per-game subfolder the next flush lands in (None = output root).
    pub output_subfolder: Option<String>,
    /// App the next clip is named after (`Roblox 2026-11-16 20-15-03.mp4`).
    #[serde(default)]
    pub clip_app: Option<String>,
    /// What to capture: the whole monitor (default) or one window / app.
    #[serde(default)]
    pub source: CaptureSource,
    /// Whose sound the PC-sound track records.
    #[serde(default)]
    pub app_audio: crate::media::procaudio::AppAudio,
    /// Several microphones (empty = `mic_device_id`).
    pub mic_device_ids: Vec<String>,
    /// Lastshot's own sound goes into clips too.
    pub own_sound: bool,
    /// Each kind of sound on its own track after the mix.
    #[serde(default = "cursor_default")]
    pub separate_tracks: bool,
    /// Shared clips keep every track (off: the mix only).
    #[serde(default)]
    pub share_tracks: bool,
    /// Draw the mouse pointer into the video.
    #[serde(default = "cursor_default")]
    pub capture_cursor: bool,
    /// How a monitor is captured (desktop duplication, Graphics Capture, or
    /// duplication with an automatic Graphics Capture fallback).
    #[serde(default)]
    pub display_method: DisplayMethod,
    #[serde(default)]
    pub rate_control: RateControl,
    /// Constant-quality level (1-51, lower = better) for `RateControl::Cqp`.
    #[serde(default = "default_cqp")]
    pub cqp_level: u32,
    /// Seconds between key frames (0.25-10).
    #[serde(default = "default_keyframe_seconds")]
    pub keyframe_seconds: f32,
    #[serde(default)]
    pub encoder_preset: EncoderPreset,
    #[serde(default)]
    pub encoder_backend: EncoderBackend,
    /// Most memory the replay may use, in MB (0 = a quarter of the RAM).
    #[serde(default)]
    pub ram_limit_mb: u32,
    /// Sound bit rate in kbit/s (96-192); applied when the engine starts.
    #[serde(default = "default_audio_kbps")]
    pub audio_kbps: u32,
    /// One sound channel instead of two.
    #[serde(default)]
    pub audio_mono: bool,
    /// Where the replay keeps its history: "auto", "memory" or "disk"
    /// (`disk_ring::plan`).
    #[serde(default = "default_replay_store")]
    pub replay_store: String,
}

fn default_replay_store() -> String {
    "auto".into()
}

/// How full-screen capture works.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum DisplayMethod {
    /// Desktop duplication; Graphics Capture when duplication is unavailable
    /// or only gives black frames.
    #[default]
    Auto,
    Duplication,
    GraphicsCapture,
}

fn cursor_default() -> bool {
    true
}

/// The picture the engine records (instant replay and recordings alike).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CaptureSource {
    /// The monitor picked in Settings (desktop duplication).
    #[default]
    Display,
    /// One window. `exe` finds the app again if its window is re-created
    /// (a game restarting, a launcher swapping windows).
    Window {
        hwnd: i64,
        exe: String,
        title: String,
        /// Crop from the screen, Graphics Capture, or automatic.
        #[serde(default)]
        method: crate::media::winvis::WindowMethod,
    },
}

impl Default for RecorderConfig {
    fn default() -> Self {
        Self {
            buffer_seconds: 60,
            target_fps: 60,
            width: 0,
            height: 0,
            max_height: 0,
            performance_mode: false,
            bitrate_kbps: 12_000,
            codec: Codec::H264,
            monitor_index: 0,
            capture_system_audio: true,
            capture_microphone: false,
            game_volume: 100,
            mic_volume: 100,
            mic_device_id: None,
            output_dir: default_output_dir(),
            output_subfolder: None,
            clip_app: None,
            source: CaptureSource::Display,
            app_audio: Default::default(),
            mic_device_ids: Vec::new(),
            own_sound: false,
            separate_tracks: true,
            share_tracks: false,
            capture_cursor: true,
            display_method: DisplayMethod::Auto,
            rate_control: RateControl::Vbr,
            cqp_level: default_cqp(),
            keyframe_seconds: default_keyframe_seconds(),
            encoder_preset: EncoderPreset::Auto,
            encoder_backend: EncoderBackend::Auto,
            ram_limit_mb: 0,
            audio_kbps: 192,
            audio_mono: false,
            replay_store: default_replay_store(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineState {
    Idle,
    Starting,
    Buffering,
    Flushing,
    Recovering,
    Error,
}

fn no_sources() -> crate::media::audio::AudioHealth {
    use crate::media::audio::{AudioHealth, SourceHealth};
    AudioHealth { pc: SourceHealth::OFF, mic: SourceHealth::OFF, sources: Vec::new() }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineStats {
    pub state: EngineState,
    pub encoder: EncoderInfo,
    pub width: u32,
    pub height: u32,
    pub target_fps: u32,
    /// Configured encode bitrate (kbps) — shown on the deck.
    pub bitrate_kbps: u32,
    /// Whether the running engine was started in Game Mode.
    pub performance_mode: bool,
    /// Adapter is an integrated GPU (shared memory with the CPU). On these,
    /// Game Mode caps harder (720p/30) because the game and the encoder share
    /// the same memory bandwidth and power budget.
    pub integrated_gpu: bool,
    pub capture_fps: f32,
    pub buffer_seconds: u32,
    pub buffered_seconds: f32,
    pub ring_bytes: u64,
    pub ring_frames: u32,
    pub process_rss_bytes: u64,
    pub encode_ms_avg: f32,
    pub gpu_submit_ms_avg: f32,
    pub dropped_frames: u64,
    pub device_resets: u32,
    pub audio_system: bool,
    pub audio_mic: bool,
    pub audio_drift_ms: f32,
    /// `Some(reason)` when the WASAPI/AAC audio path could not produce audio
    /// (e.g. the render device is held in exclusive mode by a game). Null when
    /// audio is healthy or disabled. The UI surfaces this on the deck.
    pub audio_error: Option<String>,
    /// What each sound source is doing right now: what the next clip gets
    /// (PC sound and the mic, each with its device, state and a note).
    #[serde(skip_deserializing, default = "no_sources")]
    pub audio_sources: crate::media::audio::AudioHealth,
    /// Privacy mode: a game is *not* in the foreground, so the engine is
    /// dropping frames and no gameplay is accumulating in the ring buffer.
    pub privacy_active: bool,
    pub uptime_seconds: u64,
    pub last_error: Option<String>,
    /// How the picture is captured right now, in plain words.
    #[serde(default)]
    pub capture_method: String,
    /// Something the user should know that is not an error (black screen).
    #[serde(default)]
    pub notice: Option<String>,
    /// The engine clock: QPC value at engine time 0, and QPC ticks per
    /// second. Engine time t (100 ns) = clock_origin_qpc + t * qpc_freq / 1e7
    /// in QPC; latency tests read it with the files' start_hns.
    #[serde(default)]
    pub clock_origin_qpc: i64,
    #[serde(default)]
    pub qpc_freq: i64,
    /// Engine time of the first frame of the last instant replay saved.
    #[serde(default)]
    pub last_save_start_hns: i64,
    /// Most memory the replay may hold now (lower than the ceiling while the
    /// PC is short of memory), and its ceiling (window x bitrate, at most a
    /// share of the RAM). See `ring_budget`.
    #[serde(default)]
    pub ring_cap_bytes: u64,
    #[serde(default)]
    pub ring_ceiling_bytes: u64,
    /// The replay gives memory back right now (free memory is below the
    /// floor), so it holds less than its length.
    #[serde(default)]
    pub ring_squeezed: bool,
    /// The memory Lastshot keeps free while the replay runs.
    #[serde(default)]
    pub free_floor_bytes: u64,
    /// The replay's disk part (long replays): bytes and seconds on disk, and
    /// whether the drive is short of space (it then keeps no more there).
    #[serde(default)]
    pub replay_disk_bytes: u64,
    #[serde(default)]
    pub replay_disk_seconds: f32,
    #[serde(default)]
    pub replay_disk_full: bool,
    /// Where the replay keeps its history and why, in plain words.
    #[serde(default)]
    pub replay_store_note: Option<String>,
    /// What the resource guard turned down to leave the game room (frame
    /// rate, bitrate, a pause), in plain words; None when nothing is.
    #[serde(default)]
    pub protect: Option<String>,
    #[serde(default)]
    pub protect_level: u8,
    /// The replay is paused to protect the game or because memory is
    /// almost full (what it holds is kept until it goes on).
    #[serde(default)]
    pub replay_paused: bool,
    #[serde(default)]
    pub memory_paused: bool,
    /// Since Lastshot started: full capture rebuilds and cheap repairs.
    #[serde(default)]
    pub rebuilds: u32,
    #[serde(default)]
    pub repairs: u32,
    /// One truth for the replay's state (pill, Home, Save, tray, hub):
    /// `replay_status`.
    #[serde(default)]
    pub replay: crate::media::replay_status::ReplayStatus,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClipWriteResult {
    pub path: String,
    pub file_name: String,
    pub duration_seconds: f32,
    pub size_bytes: u64,
    pub flush_ms: f32,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub has_audio: bool,
    /// The clip's own check found a problem (a black or frozen picture, no
    /// sound): what to tell the user. None when it looks right.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// The warning is a real failure (black picture, a missing sound
    /// source): worth a Windows notification.
    #[serde(default)]
    pub warning_failure: bool,
    /// A few words for the clip card about its sound ("No mic", "Mic gap").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_badge: Option<String>,
    /// A replay Save that spans a restart of the video stream (another
    /// encoder, codec, size or a settings restart) is one clip per stream,
    /// never one spliced file: the parts before the newest one, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub earlier: Vec<ClipWriteResult>,
    /// Moments marked in the live replay that fall inside this clip (seconds).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub marks: Vec<f32>,
}

/// Anything that can go wrong in the engine. Converted to a plain `String` at
/// the IPC boundary so the frontend never has to know about HRESULTs: each
/// one is a sentence with the next step, and the raw code (if any) rides on
/// the tag line `crate::errors` defines (the UI shows it under Copy details).
#[derive(Debug, thiserror::Error)]
pub enum RecorderError {
    #[error("The recorder is not running. Turn on Instant replay from Home, then try again.")]
    NotRunning,
    #[error("The recorder is already running.")]
    AlreadyRunning,
    #[error("The replay has nothing in it yet. Wait a few seconds, then save again.")]
    EmptyBuffer,
    #[error("No video encoder works on this PC (NVENC, AMD AMF or Intel Quick Sync). Update the graphics driver, then try again.\n[encoder] no compatible hardware encoder found")]
    NoEncoder,
    #[error("That screen is not connected any more. Pick another one to record.\n[device-lost] monitor index {0} does not exist")]
    NoSuchMonitor(u32),
    #[error("The graphics driver stopped or reset, and capture could not start again. Update the graphics driver, or restart Lastshot.\n[gpu] {0}")]
    DeviceLost(String),
    /// Already a sentence (`crate::errors::explain_io`).
    #[error("{0}")]
    Io(String),
    /// Already a sentence (`crate::errors::explain_hresult`).
    #[error("{0}")]
    Win(String),
    /// Stop did not finish in time because the drive stopped answering:
    /// the recording is left to finish in the background (R-005).
    #[error("The drive stopped answering, so the recording could not be finished yet. Its first {seconds:.0} seconds are on the drive: Lastshot adds it to Clips when the drive answers again, or repairs it at the next start.\n[drive-gone] stop stalled writing {path}")]
    Stalled { path: String, seconds: f32 },
    /// A second Save pressed while one runs: that save already holds the moment (R-026).
    #[error("Saved (same moment): {0}")]
    SameMoment(String),
    #[error("{0}")]
    Other(String),
}

pub type RResult<T> = Result<T, RecorderError>;

impl From<std::io::Error> for RecorderError {
    fn from(e: std::io::Error) -> Self {
        RecorderError::Io(crate::errors::explain_io(&e, None))
    }
}

impl RecorderError {
    /// A folder the engine needs (the save folder) that cannot be made or
    /// written: the drive or share is named ("Drive E: is not connected").
    pub fn folder(e: std::io::Error, dir: &std::path::Path) -> Self {
        RecorderError::Io(crate::errors::explain_io(&e, Some(dir)))
    }
}

// ---------------------------------------------------------------------------
// Rolling ring buffer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackKind {
    Video,
    Audio,
}

/// One encoded access unit. `data` is an `Arc<[u8]>` so a full-buffer snapshot
/// is O(n) pointer copies rather than O(bytes) memcpy.
#[derive(Clone)]
pub struct EncodedPacket {
    pub track: TrackKind,
    pub data: Arc<[u8]>,
    /// Presentation timestamp in 100 ns units on the shared engine clock.
    pub pts_hns: i64,
    pub duration_hns: i64,
    pub keyframe: bool,
    /// Bumped whenever the encoded stream changes (size, encoder, settings);
    /// a capture rebuild that makes the same stream keeps it, so the replay
    /// spans a lock screen or a game's mode switch. The muxer never emits
    /// packets from two different generations in one file.
    pub generation: u32,
    /// Sound only: which track (0 = the mix every player plays; 1.. = one
    /// kind of sound on its own, `audio::Part`). Always 0 for video.
    pub atrack: u8,
}

impl EncodedPacket {
    #[inline]
    fn heap_size(&self) -> usize {
        self.data.len() + std::mem::size_of::<EncodedPacket>()
    }
}

// -------------------------------------------------------------- clock
#[cfg(all(windows, not(feature = "headless-sim")))]
pub struct QpcClock {
    pub freq: i64,
    pub origin: i64,
}

#[cfg(all(windows, not(feature = "headless-sim")))]
impl QpcClock {
    pub fn new() -> Self {
        let mut freq = 0i64;
        let mut now = 0i64;
        unsafe {
            let _ = windows::Win32::System::Performance::QueryPerformanceFrequency(&mut freq);
            let _ = windows::Win32::System::Performance::QueryPerformanceCounter(&mut now);
        }
        Self {
            freq: if freq == 0 { 10_000_000 } else { freq },
            origin: now,
        }
    }

    pub fn to_hns(&self, qpc: i64) -> i64 {
        ((qpc - self.origin) as i128 * HNS_PER_SECOND as i128 / self.freq as i128) as i64
    }

    pub fn origin_qpc(&self) -> i64 {
        self.origin
    }

    pub fn freq(&self) -> i64 {
        self.freq
    }

    pub fn now_hns(&self) -> i64 {
        let mut now = 0i64;
        unsafe {
            let _ = windows::Win32::System::Performance::QueryPerformanceCounter(&mut now);
        }
        self.to_hns(now)
    }
}

#[cfg(any(not(windows), feature = "headless-sim"))]
pub struct QpcClock {
    start: std::time::Instant,
}

#[cfg(any(not(windows), feature = "headless-sim"))]
impl QpcClock {
    pub fn new() -> Self {
        Self {
            start: std::time::Instant::now(),
        }
    }

    pub fn to_hns(&self, qpc: i64) -> i64 {
        qpc
    }

    pub fn origin_qpc(&self) -> i64 {
        0
    }

    pub fn freq(&self) -> i64 {
        HNS_PER_SECOND
    }

    pub fn now_hns(&self) -> i64 {
        (self.start.elapsed().as_nanos() / 100) as i64
    }
}

/// Fixed-duration FIFO of encoded packets.
///
/// Eviction is GOP aligned: we never leave a buffer whose first video packet is
/// a delta frame, otherwise the flushed MP4 would start with macro-block soup.
pub struct RollingRingBuffer {
    video: VecDeque<EncodedPacket>,
    audio: VecDeque<EncodedPacket>,
    window_hns: i64,
    hard_byte_cap: usize,
    /// A lower cap while the PC is short of memory (`ring_budget`); None
    /// when the replay may use its whole ceiling.
    live_cap: Option<usize>,
    /// What the memory allows now; `live_cap` steps down to it.
    live_target: Option<usize>,
    bytes: usize,
    /// The disk part of a long replay (`disk_ring`): what leaves memory for
    /// its size goes there instead of being dropped. None: memory only.
    disk: Option<crate::media::disk_ring::DiskTier>,
}

impl RollingRingBuffer {
    pub fn new(window_seconds: u32, hard_byte_cap_mb: usize) -> Self {
        Self {
            // Grows as needed; long windows need not reserve it all up front.
            video: VecDeque::with_capacity(window_seconds.min(600) as usize * 120),
            audio: VecDeque::with_capacity(window_seconds.min(600) as usize * 60),
            window_hns: window_seconds as i64 * HNS_PER_SECOND,
            hard_byte_cap: hard_byte_cap_mb * 1024 * 1024,
            live_cap: None,
            live_target: None,
            bytes: 0,
            disk: None,
        }
    }

    /// Gives the ring a disk part (or takes it away: the disk history goes).
    pub fn set_disk(&mut self, disk: Option<crate::media::disk_ring::DiskTier>) {
        self.disk = disk;
    }

    /// The ring keeps its older part on disk.
    pub fn has_disk(&self) -> bool {
        self.disk.is_some()
    }

    /// Bytes on disk, bytes waiting for the disk, the disk short of space.
    pub fn disk_usage(&self) -> Option<(u64, usize, bool)> {
        self.disk.as_ref().map(|d| d.usage())
    }

    /// Sets the memory part's byte ceiling directly (a disk-backed replay
    /// keeps only its head in memory).
    pub fn set_ram_ceiling(&mut self, bytes: usize) {
        self.hard_byte_cap = bytes.max(24 * 1024 * 1024);
        self.prune();
    }

    /// The cap in force now: the ceiling, or less while memory is short.
    pub fn cap(&self) -> usize {
        self.live_cap.map_or(self.hard_byte_cap, |c| c.min(self.hard_byte_cap))
    }

    /// The cap from the window, the bitrate and the RAM ceiling.
    pub fn ceiling_cap(&self) -> usize {
        self.hard_byte_cap
    }

    /// Sets the cap the PC's memory allows (None: the ceiling). Lifting it
    /// takes effect at once. Lowering it only sets the target: the capture
    /// thread trims toward it a slice at a time ([`trim_step`](Self::trim_step)),
    /// so one big squeeze never holds the ring lock (and capture, audio and
    /// the encoder) for long (round 2).
    pub fn set_live_cap(&mut self, cap: Option<usize>) {
        self.live_target = cap;
        match cap {
            None => self.live_cap = None,
            Some(t) if t >= self.bytes => self.live_cap = Some(t),
            // Lower than what it holds: never grows past it meanwhile.
            Some(_) => self.live_cap = Some(self.live_cap.unwrap_or(self.hard_byte_cap).min(self.bytes)),
        }
    }

    /// The ring holds more than the memory allows: trimming is due.
    pub fn trimming(&self) -> bool {
        self.live_target.is_some_and(|t| self.bytes > t)
    }

    /// One slice of the trim: lets about `slice` bytes go (whole GOPs,
    /// oldest first) and hands the video packets back, to be freed after
    /// the ring lock is let go.
    pub fn trim_step(&mut self, slice: usize) -> Vec<EncodedPacket> {
        let Some(t) = self.live_target else { return Vec::new() };
        if self.bytes <= t {
            return Vec::new();
        }
        self.live_cap = Some(self.bytes.saturating_sub(slice).max(t));
        let mut sink = Some(Vec::new());
        self.prune_into(&mut sink);
        sink.unwrap_or_default()
    }

    /// The cap is lower than the ceiling (memory is short).
    pub fn squeezed(&self) -> bool {
        self.live_target.is_some_and(|c| c < self.hard_byte_cap)
    }

    /// The rolling window in seconds.
    pub fn window_seconds(&self) -> u32 {
        (self.window_hns / HNS_PER_SECOND).max(0) as u32
    }

    /// Changes the rolling window *and* the byte ceiling that enforces it.
    ///
    /// The byte cap has to move with the window: it is derived from
    /// `window_seconds * bitrate`, so leaving it behind silently truncates the
    /// buffer. Going 60 s → 300 s without a restart used to keep the 60 s cap
    /// (~141 MB at 12 Mbps), which held only ~96 s — the user asked for 300 s
    /// and got 96 s with no error anywhere. See the `set_window_*` tests.
    pub fn set_window(&mut self, window_seconds: u32, bitrate_kbps: u32) {
        self.window_hns = window_seconds as i64 * HNS_PER_SECOND;
        // With a disk part only the head stays in memory; the window (time)
        // still covers both.
        let mem_seconds = if self.disk.is_some() { window_seconds.min(crate::media::disk_ring::HEAD_SECONDS) } else { window_seconds };
        self.hard_byte_cap = ring_cap_mb(mem_seconds, bitrate_kbps) * 1024 * 1024;
        self.prune();
    }

    /// Test-only view of the byte ceiling so the cap/window coupling can be
    /// asserted without exposing it in the public surface.
    #[cfg(test)]
    fn hard_byte_cap(&self) -> usize {
        self.hard_byte_cap
    }

    /// Test-only view of the live audio packet count.
    ///
    /// Asserting through `snapshot()` is not enough: it filters by the newest
    /// video generation, so with an empty video queue it returns nothing and a
    /// leak assertion passes vacuously.
    #[cfg(test)]
    fn audio_packets(&self) -> usize {
        self.audio.len()
    }

    pub fn push(&mut self, pkt: EncodedPacket) {
        self.bytes += pkt.heap_size();
        match pkt.track {
            TrackKind::Video => self.video.push_back(pkt),
            TrackKind::Audio => self.audio.push_back(pkt),
        }
        self.prune();
    }

    fn newest_pts(&self) -> i64 {
        self.video.back().map(|p| p.pts_hns).unwrap_or(0)
    }

    /// Drops the leading audio packet and keeps `bytes` in sync.
    fn pop_audio(&mut self) -> bool {
        match self.audio.pop_front() {
            Some(p) => {
                self.bytes -= p.heap_size().min(self.bytes);
                true
            }
            None => false,
        }
    }

    /// Drop whole GOPs from the front until the window (and the hard byte cap)
    /// is satisfied.
    fn prune(&mut self) {
        self.prune_into(&mut None);
    }

    /// [`prune`](Self::prune), handing the video packets it drops to `sink`
    /// (when given) so they are freed after the ring lock is let go.
    fn prune_into(&mut self, sink: &mut Option<Vec<EncodedPacket>>) {
        let newest = self.newest_pts();
        let cutoff = newest - self.window_hns;
        if let Some(d) = self.disk.as_ref() {
            if self.video.back().is_some() {
                d.age_out(cutoff, self.video.front().map(|p| p.pts_hns), HNS_PER_SECOND / 5);
            }
        }

        loop {
            let over_time = self
                .video
                .front()
                .map(|p| p.pts_hns < cutoff)
                .unwrap_or(false);
            let over_bytes = self.bytes > self.cap();
            if !(over_time || over_bytes) || self.video.len() < 2 {
                break;
            }

            // Pop the leading GOP: the current key frame plus every delta frame
            // that depends on it. Pushed out for its size (not its age) with a
            // disk part: it goes to disk instead of being dropped.
            let to_disk = !over_time && self.disk.is_some();
            let mut first = true;
            while let Some(next) = self.video.front() {
                if !first && next.keyframe {
                    break;
                }
                first = false;
                let p = self.video.pop_front().unwrap();
                self.bytes -= p.heap_size().min(self.bytes);
                if to_disk {
                    if let Some(d) = self.disk.as_ref() {
                        if d.spill(p.clone()) {
                            continue;
                        }
                    }
                }
                if let Some(s) = sink.as_mut() {
                    s.push(p);
                }
            }
        }

        // Audio is independent of GOPs, just clip to the oldest surviving video
        // timestamp minus 200 ms of lead-in so the muxer can align cleanly.
        //
        // When the video queue is empty this cutoff is i64::MIN and *nothing*
        // was ever evicted. That is reachable in production: the privacy gate
        // clears the ring but the audio thread keeps pushing (it does not read
        // the gate), so a long alt-tab accumulated audio forever. Bound the
        // audio track by its own newest timestamp as well, so it can never grow
        // past the window on its own.
        let audio_cutoff = match self.video.front() {
            Some(p) => p.pts_hns - HNS_PER_SECOND / 5,
            None => match self.audio.back() {
                Some(p) => p.pts_hns - self.window_hns,
                None => i64::MIN,
            },
        };
        while let Some(front) = self.audio.front() {
            if front.pts_hns >= audio_cutoff {
                break;
            }
            // Sound that goes with video now on disk follows it there.
            if front.pts_hns >= cutoff {
                if let Some(d) = self.disk.as_ref() {
                    let p = front.clone();
                    if d.spill(p) {
                        let _ = self.pop_audio();
                        continue;
                    }
                }
            }
            if !self.pop_audio() {
                break;
            }
        }

        // Audio is ~24 KB/s at 192 kbit/s, so it is cheap — but a video track
        // that is small (a static screen compresses to almost nothing) would
        // leave the byte cap to the audio side. Enforce the ceiling here too.
        while self.bytes > self.cap() && self.pop_audio() {}
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn video_frames(&self) -> usize {
        self.video.len() + self.disk.as_ref().and_then(|d| d.video_span()).map_or(0, |s| s.2)
    }

    /// Generation and newest video timestamp, or `None` when empty.
    pub fn newest_video(&self) -> Option<(u32, i64)> {
        self.video.back().map(|p| (p.generation, p.pts_hns))
    }

    /// Timestamp of the newest key frame at or before `pts` (same generation).
    pub fn keyframe_at_or_before(&self, generation: u32, pts: i64) -> Option<i64> {
        self.video
            .iter()
            .rev()
            .find(|p| p.generation == generation && p.keyframe && p.pts_hns <= pts)
            .map(|p| p.pts_hns)
    }

    /// True when any audio is buffered.
    pub fn has_audio(&self) -> bool {
        !self.audio.is_empty()
    }

    /// Packets of `generation` newer than the given timestamps, oldest first.
    /// Used by screen recording to stream the ring to disk as it fills.
    /// `audio_after` holds one timestamp per sound track (index = `atrack`):
    /// each track is read on from its own newest packet, since the mix and
    /// the separate tracks reach the ring one after the other.
    pub fn packets_after(
        &self,
        generation: u32,
        video_after: i64,
        audio_after: &[i64],
    ) -> (Vec<EncodedPacket>, Vec<EncodedPacket>) {
        let video = self
            .video
            .iter()
            .filter(|p| p.generation == generation && p.pts_hns > video_after)
            .cloned()
            .collect();
        let audio = self
            .audio
            .iter()
            .filter(|p| p.generation == generation && audio_after.get(p.atrack as usize).is_some_and(|a| p.pts_hns > *a))
            .cloned()
            .collect();
        (video, audio)
    }

    pub fn span_seconds(&self) -> f32 {
        let first = self.disk.as_ref().and_then(|d| d.video_span()).map(|s| s.0).or(self.video.front().map(|a| a.pts_hns));
        match (first, self.video.back()) {
            (Some(a), Some(b)) => ((b.pts_hns + b.duration_hns - a) as f64
                / HNS_PER_SECOND as f64) as f32,
            _ => 0.0,
        }
    }

    /// Seconds held on disk (0 without a disk part).
    pub fn disk_seconds(&self) -> f32 {
        match (self.disk.as_ref().and_then(|d| d.video_span()), self.video.front()) {
            (Some((a, _, _)), Some(m)) => ((m.pts_hns - a).max(0) as f64 / HNS_PER_SECOND as f64) as f32,
            (Some((a, b, _)), None) => ((b - a).max(0) as f64 / HNS_PER_SECOND as f64) as f32,
            _ => 0.0,
        }
    }

    pub fn clear(&mut self) {
        self.video.clear();
        self.audio.clear();
        self.bytes = 0;
        if let Some(d) = self.disk.as_ref() {
            d.clear();
        }
    }

    /// Empties the ring and hands the packets back, so they are freed after
    /// the lock is let go (a big ring takes a while to free). The disk part
    /// is emptied too (privacy: nothing of it stays on disk).
    pub fn take_all(&mut self) -> (VecDeque<EncodedPacket>, VecDeque<EncodedPacket>) {
        self.bytes = 0;
        if let Some(d) = self.disk.as_ref() {
            d.clear();
        }
        (std::mem::take(&mut self.video), std::mem::take(&mut self.audio))
    }

    /// Takes the packets of a ring that ran before (an engine restart with
    /// the history kept): they go in front of anything this ring holds, keep
    /// their generation, and age out with the new window.
    pub fn adopt(&mut self, old: RollingRingBuffer) {
        let RollingRingBuffer { video, audio, bytes, disk, .. } = old;
        // The old disk history comes along when the new ring keeps a disk
        // part too (it is older than anything the new one has); without one
        // it goes (the setting moved the replay to memory).
        if self.disk.is_some() && disk.is_some() {
            self.disk = disk;
        }
        let (mut v, mut a) = (video, audio);
        v.append(&mut self.video);
        a.append(&mut self.audio);
        self.video = v;
        self.audio = a;
        self.bytes += bytes;
        self.prune();
    }

    fn lower_bound(&self, max_seconds: Option<f32>) -> i64 {
        match max_seconds {
            Some(s) => self.newest_pts() - (s as f64 * HNS_PER_SECOND as f64) as i64,
            None => i64::MIN,
        }
    }

    /// Cheap snapshot used by the Alt+C flush. Only the newest `generation`
    /// survives and the video track always starts on a key frame.
    pub fn snapshot(&self, max_seconds: Option<f32>) -> (Vec<EncodedPacket>, Vec<EncodedPacket>) {
        let generation = self.video.back().map(|p| p.generation).unwrap_or(0);
        self.snapshot_of(generation, self.lower_bound(max_seconds))
    }

    /// The asked-for history as one part per stream (generation), oldest
    /// first: a Save across a restart of the stream gives each stream its own
    /// clip and never splices two (B-04). A stream with no key frame in the
    /// ring is left out. With a disk part the older packets come from disk
    /// (read as the clip is written).
    pub fn snapshot_parts(&self, max_seconds: Option<f32>) -> Vec<(u32, Vec<Held>, Vec<Held>)> {
        let lower_bound = self.lower_bound(max_seconds);
        let (mut video, mut audio) = match self.disk.as_ref() {
            Some(d) => d.held(),
            None => (Vec::new(), Vec::new()),
        };
        video.extend(self.video.iter().cloned().map(Held::Mem));
        audio.extend(self.audio.iter().cloned().map(Held::Mem));
        let newest = video.last().map(|b| b.generation());
        let mut gens: Vec<u32> = Vec::new();
        for p in &video {
            // A stream counts when it reaches into the asked-for stretch
            // (the newest one always does).
            if (p.pts_hns() >= lower_bound || Some(p.generation()) == newest) && !gens.contains(&p.generation()) {
                gens.push(p.generation());
            }
        }
        gens.into_iter()
            .map(|g| {
                let (v, a) = held_of(&video, &audio, g, lower_bound);
                (g, v, a)
            })
            .filter(|(_, v, _)| v.first().is_some_and(|p| p.keyframe()))
            .collect()
    }

    /// Packets of `generation` from its newest key frame at or before
    /// `lower_bound` (or its first key frame) to its end.
    fn snapshot_of(&self, generation: u32, lower_bound: i64) -> (Vec<EncodedPacket>, Vec<EncodedPacket>) {

        // Start on the newest key frame at or before the lower bound, so the
        // clip holds at least the history asked for (never up to a GOP less);
        // when the buffer is shorter, on its first key frame.
        let mut start_idx = None;
        let mut first_key = None;
        for (i, p) in self.video.iter().enumerate() {
            if p.generation != generation || !p.keyframe {
                continue;
            }
            first_key.get_or_insert(i);
            if p.pts_hns > lower_bound {
                break;
            }
            start_idx = Some(i);
        }
        let start_idx = start_idx.or(first_key).unwrap_or(0);

        let video: Vec<EncodedPacket> = self
            .video
            .iter()
            .skip(start_idx)
            .filter(|p| p.generation == generation)
            .cloned()
            .collect();

        let audio_start = video.first().map(|p| p.pts_hns).unwrap_or(0);
        let audio: Vec<EncodedPacket> = self
            .audio
            .iter()
            .filter(|p| p.generation == generation && p.pts_hns + p.duration_hns >= audio_start)
            .cloned()
            .collect();

        (video, audio)
    }
}

use crate::media::disk_ring::Held;

/// `snapshot_of` for memory and disk packets: `generation`'s packets from
/// its newest key frame at or before `lower_bound` (or its first key frame)
/// to its end, and the sound from that first picture on.
fn held_of(video: &[Held], audio: &[Held], generation: u32, lower_bound: i64) -> (Vec<Held>, Vec<Held>) {
    let mut start_idx = None;
    let mut first_key = None;
    for (i, p) in video.iter().enumerate() {
        if p.generation() != generation || !p.keyframe() {
            continue;
        }
        first_key.get_or_insert(i);
        if p.pts_hns() > lower_bound {
            break;
        }
        start_idx = Some(i);
    }
    let start_idx = start_idx.or(first_key).unwrap_or(0);
    let v: Vec<Held> = video.iter().skip(start_idx).filter(|p| p.generation() == generation).cloned().collect();
    let audio_start = v.first().map(|p| p.pts_hns()).unwrap_or(0);
    let a: Vec<Held> = audio.iter().filter(|p| p.generation() == generation && p.pts_hns() + p.duration_hns() >= audio_start).cloned().collect();
    (v, a)
}

// ---------------------------------------------------------------------------
// Shared engine state
// ---------------------------------------------------------------------------

struct SharedState {
    running: AtomicBool,
    stop_requested: AtomicBool,
    pub(super) force_device_reset: AtomicBool,
    /// A recording starts or resumes: the next frame is a key frame.
    pub(super) force_key_request: AtomicBool,
    /// Set by the frontend when privacy mode is on and no game has focus: the
    /// capture thread stops feeding the encoder, so the ring can never hold
    /// desktop footage.
    privacy_gate: Arc<AtomicBool>,
    generation: Arc<AtomicU32>,
    dropped_frames: AtomicU64,
    device_resets: AtomicU32,
    frames_encoded: AtomicU64,
    encode_ns_total: AtomicU64,
    submit_ns_total: AtomicU64,
    clock_origin_qpc: AtomicI64,
    qpc_freq: AtomicI64,
    last_save_start_hns: AtomicI64,
    started_at: Mutex<Option<Instant>>,
    state: RwLock<EngineState>,
    /// When `state` last changed (a "Starting" that lasts is said as such).
    state_at: Mutex<Instant>,
    last_error: RwLock<Option<String>>,
    encoder: RwLock<EncoderInfo>,
    dimensions: RwLock<(u32, u32)>,
    capture_fps: RwLock<f32>,
    /// Effective values after Game Mode / integrated-GPU caps are applied by
    /// the capture thread (0 = fall back to the configured value).
    effective_target_fps: RwLock<u32>,
    effective_bitrate_kbps: RwLock<u32>,
    integrated_gpu: RwLock<bool>,
    audio_drift_ms: RwLock<f32>,
    capture_method: RwLock<String>,
    notice: RwLock<Option<String>>,
    /// Studio layers drawn into the video (S1: in the compositor, not in a
    /// window on the screen).
    pub(crate) layers: Arc<crate::media::layers::LayersShared>,
    /// Live preview for Studio (only made while someone is looking).
    pub(crate) preview: Arc<crate::media::preview::PreviewShared>,
    /// Shared with the audio thread, hence the `Arc`.
    ring: Arc<Mutex<RollingRingBuffer>>,
    /// The area recording's own picture (cut out and encoded live).
    pub(super) area: AreaShared,
    /// A still of the whole captured screen was asked for (the snip in an
    /// exclusive full-screen game, where a GDI grab can come back black).
    pub(super) screen_shot: Mutex<Option<std::sync::mpsc::Sender<AreaShot>>>,
    /// The stream description of each recent generation, so a Save of
    /// packets from before a stream change is muxed with its own header.
    gen_formats: Mutex<Vec<(u32, VideoFormatHeader)>>,
    /// Encoders that failed lately, kept across engine restarts (R2 B-05).
    pub(super) encoders: Mutex<crate::media::rebuild::EncoderMemory>,
    /// The wait between full rebuilds (one owner across engine restarts).
    pub(super) full_backoff: Mutex<crate::media::rebuild::Backoff>,
    /// The capture thread's last set-up try (the supervisor leaves an
    /// engine that retries by itself alone).
    last_attempt: Mutex<Option<Instant>>,
    /// Privacy mode wants the gate (the effective gate is this OR the
    /// resource guard's pause).
    privacy_wanted: AtomicBool,
    /// Why the replay is gated (GATE_* bits). The gate atomic the audio
    /// thread reads is written only under this lock (round 2: two setters
    /// read each other's flag and raced).
    gate_why: Mutex<u8>,
    /// A pause ended: the capture thread lets the part before it go.
    gap_pending: AtomicBool,
    /// The resource guard's step (0 = nothing turned down): 1 = half the
    /// frame rate, 2 = and a lower bitrate, 3 = the replay paused.
    pub(super) protect_level: AtomicU32,
    /// A screen recording runs (it shares the encoder with the replay).
    pub(super) recording_on: AtomicBool,
}

/// Part of a screen that an area recording keeps. It is cut out of each
/// captured frame on the GPU and encoded at its own size by a second
/// encoder, so the file is final the moment the recording stops and the
/// instant replay keeps the whole screen meanwhile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AreaSpec {
    /// The screen it is on (an HMONITOR). 0 = the screen the engine captures.
    pub monitor: isize,
    /// In that screen's pixels.
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

impl AreaSpec {
    /// The size it is encoded at: even, and tiny areas doubled (tripled...)
    /// until they reach what every hardware encoder takes.
    pub fn encoded_size(&self) -> (u32, u32) {
        let (w, h) = ((self.w & !1).max(2), (self.h & !1).max(2));
        let k = (1..=8u32).find(|k| w * k >= AREA_MIN_W && h * k >= AREA_MIN_H).unwrap_or(8);
        // A long, flat strip is not blown up past what encoders take.
        let k = k.min((AREA_MAX_W / w).max(1)).min((AREA_MAX_H / h).max(1));
        (w * k, h * k)
    }
}

/// Below this, hardware encoders refuse the size (NVENC: 145x49, others 128x96).
const AREA_MIN_W: u32 = 160;
const AREA_MIN_H: u32 = 96;
/// The enlargement of a tiny area stops here.
const AREA_MAX_W: u32 = 3840;
const AREA_MAX_H: u32 = 2160;

/// A still picture of the recorded area (tightly packed BGRA).
pub struct AreaShot {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

/// Between the engine facade and the capture thread, for the area recording.
pub(super) struct AreaShared {
    /// Bumped whenever `want` changes; 0 = never asked.
    pub seq: AtomicU32,
    pub want: Mutex<Option<AreaSpec>>,
    /// Video only; the sound comes from the main ring (same clock).
    pub ring: Arc<Mutex<RollingRingBuffer>>,
    /// The encoder is up for request `seq`.
    pub format: Mutex<Option<(u32, VideoFormatHeader)>>,
    /// Request `seq` could not be set up.
    pub error: Mutex<Option<(u32, String)>>,
    /// The next area frame is a key frame (resume after a pause).
    pub force_key: AtomicBool,
    /// Someone wants the next frame as a picture.
    pub shot: Mutex<Option<std::sync::mpsc::Sender<AreaShot>>>,
    /// The user dragged the frame: the area's new top left (its screen's
    /// pixels). Same size, same encoder: the cut just moves.
    pub origin: Mutex<Option<(u32, u32)>>,
}

impl AreaShared {
    fn new() -> Self {
        Self {
            seq: AtomicU32::new(0),
            want: Mutex::new(None),
            // A few seconds are plenty: the recording thread empties it
            // twice a second.
            ring: Arc::new(Mutex::new(RollingRingBuffer::new(20, 256))),
            format: Mutex::new(None),
            error: Mutex::new(None),
            force_key: AtomicBool::new(false),
            shot: Mutex::new(None),
            origin: Mutex::new(None),
        }
    }

    /// Asks the capture thread for `spec` (None = stop); returns the request's number.
    fn request(&self, spec: Option<AreaSpec>) -> u32 {
        let mut want = self.want.lock();
        *want = spec;
        self.format.lock().take();
        self.error.lock().take();
        self.seq.fetch_add(1, Ordering::AcqRel) + 1
    }
}

/// Generations whose header is kept (a few restarts back is plenty: older
/// packets have aged out of any window by then).
const GEN_FORMATS_KEPT: usize = 8;

/// Makes `header` the current stream's description, for the generation the
/// capture thread runs now.
fn publish_format(shared: &SharedState, fmt: &Mutex<Option<VideoFormatHeader>>, header: VideoFormatHeader) {
    let generation = shared.generation.load(Ordering::Acquire);
    {
        let mut g = shared.gen_formats.lock();
        g.retain(|(n, _)| *n != generation);
        g.push((generation, header.clone()));
        let over = g.len().saturating_sub(GEN_FORMATS_KEPT);
        g.drain(..over);
    }
    crate::media::tap::emit_format(crate::media::tap::Source::Replay, &header);
    *fmt.lock() = Some(header);
}

/// Why the replay is gated (`SharedState::gate_why`).
pub(crate) const GATE_PRIVACY: u8 = 1;
/// The resource guard's pause (step 3).
pub(crate) const GATE_PROTECT: u8 = 2;
/// Memory is almost full (R3 round 2: the RAM rule beats the 30 s minimum).
pub(crate) const GATE_MEMORY: u8 = 4;

impl SharedState {
    /// The one place the replay's gate changes. Privacy clears the ring
    /// when it starts (the gate is stored first, so nothing is pushed after
    /// the clear). A pause keeps what the ring holds while it lasts; when it
    /// ends, the capture thread lets the part before it go at its first new
    /// frame (`take_gap`), so a save never spans the gap (a frozen frame or
    /// silence across it) and a recording started meanwhile still finds the
    /// newest frame.
    fn set_gate(&self, bit: u8, on: bool) {
        let mut why = self.gate_why.lock();
        let before = *why;
        let after = if on { before | bit } else { before & !bit };
        *why = after;
        if bit == GATE_PRIVACY {
            self.privacy_wanted.store(on, Ordering::Release);
            // Taps (the extra output, its sound) never show what the
            // replay would not record.
            crate::media::tap::set_private(on);
        }
        let dropped = if after != 0 {
            self.privacy_gate.store(true, Ordering::Release);
            (bit == GATE_PRIVACY && on).then(|| self.ring.lock().take_all())
        } else {
            if before & !GATE_PRIVACY != 0 {
                self.gap_pending.store(true, Ordering::Release);
            }
            self.privacy_gate.store(false, Ordering::Release);
            None
        };
        drop(why);
        drop(dropped);
    }

    /// The first frame after a pause: the part before it goes (see
    /// [`set_gate`](Self::set_gate)); freed after the ring lock is let go.
    fn take_gap(&self) {
        if self.gap_pending.swap(false, Ordering::AcqRel) {
            let old = self.ring.lock().take_all();
            drop(old);
        }
    }

    /// The header of `generation`'s stream, if it is still known.
    fn format_of(&self, generation: u32) -> Option<VideoFormatHeader> {
        self.gen_formats.lock().iter().rev().find(|(g, _)| *g == generation).map(|(_, h)| h.clone())
    }

    fn new(cfg: &RecorderConfig) -> Self {
        Self {
            running: AtomicBool::new(false),
            stop_requested: AtomicBool::new(false),
            force_device_reset: AtomicBool::new(false),
            force_key_request: AtomicBool::new(false),
            privacy_gate: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(AtomicU32::new(1)),
            dropped_frames: AtomicU64::new(0),
            device_resets: AtomicU32::new(0),
            frames_encoded: AtomicU64::new(0),
            encode_ns_total: AtomicU64::new(0),
            submit_ns_total: AtomicU64::new(0),
            clock_origin_qpc: AtomicI64::new(0),
            qpc_freq: AtomicI64::new(0),
            last_save_start_hns: AtomicI64::new(0),
            started_at: Mutex::new(None),
            state: RwLock::new(EngineState::Idle),
            state_at: Mutex::new(Instant::now()),
            last_error: RwLock::new(None),
            encoder: RwLock::new(EncoderInfo::default()),
            dimensions: RwLock::new((0, 0)),
            capture_fps: RwLock::new(0.0),
            effective_target_fps: RwLock::new(0),
            effective_bitrate_kbps: RwLock::new(0),
            integrated_gpu: RwLock::new(false),
            audio_drift_ms: RwLock::new(0.0),
            capture_method: RwLock::new(String::new()),
            notice: RwLock::new(None),
            layers: Arc::new(crate::media::layers::LayersShared::default()),
            preview: Arc::new(crate::media::preview::PreviewShared::default()),
            ring: Arc::new(Mutex::new(RollingRingBuffer::new(
                cfg.buffer_seconds,
                ring_cap_mb(cfg.buffer_seconds, cfg.bitrate_kbps),
            ))),
            area: AreaShared::new(),
            screen_shot: Mutex::new(None),
            gen_formats: Mutex::new(Vec::new()),
            encoders: Mutex::new(Default::default()),
            full_backoff: Mutex::new(crate::media::rebuild::Backoff::full()),
            last_attempt: Mutex::new(None),
            privacy_wanted: AtomicBool::new(false),
            gate_why: Mutex::new(0),
            gap_pending: AtomicBool::new(false),
            protect_level: AtomicU32::new(0),
            recording_on: AtomicBool::new(false),
        }
    }

    fn set_state(&self, s: EngineState) {
        let mut st = self.state.write();
        if *st != s {
            *st = s;
            *self.state_at.lock() = Instant::now();
        }
    }

    fn fail(&self, msg: impl Into<String>) {
        let msg = msg.into();
        log::error!("[lastshot::recorder] {msg}");
        *self.last_error.write() = Some(msg);
        self.set_state(EngineState::Error);
    }
}

/// The size the full-screen replay is encoded at, before Game Mode's height
/// cap: the monitor's desktop size, not the mode a game switched it to. A game
/// in exclusive full screen at another resolution (4:3 stretched, 1280x960)
/// changes the screen's mode; keeping the encoder at the desktop size keeps
/// one stream, so the replay holds what came before the switch, and the
/// game's picture is stretched over the frame the way the monitor shows a
/// stretched game. `desktop` is the size Windows keeps for the desktop (None
/// when unknown); a rotated screen may report it turned, which is the same
/// size.
pub fn base_encode_size(desktop: Option<(u32, u32)>, src: (u32, u32)) -> (u32, u32) {
    match desktop {
        Some((w, h)) if w >= 64 && h >= 64 && (w, h) != src && (h, w) != src => (w, h),
        _ => src,
    }
}

/// Two encoders give the same stream (a file may hold frames of both): same
/// codec, size, rate and settings, and the same parameter sets when both are
/// known. Then a rebuild (a lost duplication, a mode switch, the lock screen)
/// keeps the replay's history instead of starting it over.
pub fn same_stream(a: &VideoFormatHeader, b: &VideoFormatHeader) -> bool {
    a.codec == b.codec
        && a.width == b.width
        && a.height == b.height
        && a.fps_num == b.fps_num
        && a.fps_den == b.fps_den
        && a.profile == b.profile
        && a.bitrate == b.bitrate
        && (a.sequence_header.is_empty() || b.sequence_header.is_empty() || a.sequence_header == b.sequence_header)
}

/// The presentation time for a frame captured at `raw_hns`: the nearest slot
/// on the `fps` grid, always at least one slot after `last`. Exact for any
/// fps (no drift from rounding the frame duration).
pub fn cfr_pts(raw_hns: i64, fps: u32, last: i64) -> i64 {
    let fps = fps.max(1) as i128;
    let slot = |n: i128| (n * HNS_PER_SECOND as i128 / fps) as i64;
    let n = (raw_hns as i128 * fps + HNS_PER_SECOND as i128 / 2) / HNS_PER_SECOND as i128;
    let mut pts = slot(n);
    if last != i64::MIN && pts <= last {
        let last_n = (last as i128 * fps + HNS_PER_SECOND as i128 / 2) / HNS_PER_SECOND as i128;
        pts = slot(last_n + 1);
    }
    pts
}

fn ring_cap_mb(buffer_seconds: u32, bitrate_kbps: u32) -> usize {
    // 1.6x head room over the nominal bitrate covers VBV overshoot on scene
    // cuts. Clamped so a long window can never eat the machine's RAM.
    let nominal = (buffer_seconds as u64 * bitrate_kbps as u64) / 8 / 1024;
    ((nominal as f64 * 1.6) as usize).clamp(24, ring_ceiling_mb())
}

/// The replay keeps the PC's floor of free memory (R3, `ring_budget`):
/// run every 2 s by the capture thread. Below the floor the replay gives
/// back what is missing, oldest part first (the capture thread trims a
/// slice per frame, never all at once under the lock); above it, it may
/// grow again into what is free. What others use is measured, so a trim
/// the heap keeps never makes it shrink again (`Squeeze`). Past 90 % used
/// even at 30 s the replay is paused (never during a recording). A change
/// is logged once each way. Returns whether a trim is due.
fn recheck_ring_memory(shared: &SharedState, cfg: &RecorderConfig, squeeze: &mut crate::media::ring_budget::Squeeze) -> bool {
    use crate::media::ring_budget::{free_floor, min_bytes, Reading, MIN_SECONDS};
    if !crate::media::ring_budget::shorten() {
        // The user's switch is off: the replay keeps its full length, never squeezed and never paused for memory.
        let lifted = {
            let mut ring = shared.ring.lock();
            let was = ring.squeezed();
            ring.set_live_cap(None);
            was
        };
        if lifted {
            log::info!("[lastshot] 'Shorter replay on low memory' is off: the replay keeps its full length");
        }
        *squeeze = Default::default();
        if *shared.gate_why.lock() & GATE_MEMORY != 0 {
            shared.set_gate(GATE_MEMORY, false);
        }
        return false;
    }
    let Some((avail, total)) = crate::power::memory() else { return false };
    let own = process_rss_bytes();
    let (was, held, span, ceiling, window, ring_bytes) = {
        let ring = shared.ring.lock();
        (ring.squeezed(), ring.bytes() as u64, ring.span_seconds(), ring.ceiling_cap() as u64, ring.window_seconds(), ring.bytes() as u64)
    };
    // The least it keeps: 30 s (or the buffer, when shorter) at the rate the
    // ring really fills, so a live change of the length or the bitrate counts
    // (round 2: the thread's start-up settings were used).
    let least = if span >= 2.0 {
        ((held as f64 / span as f64) * window.min(MIN_SECONDS) as f64) as u64
    } else {
        min_bytes(window, cfg.bitrate_kbps)
    }
    .max(24 * 1024 * 1024);
    let d = squeeze.step(Reading { total, avail, own, ring: ring_bytes }, ceiling, least);
    let (now, trimming) = {
        let mut ring = shared.ring.lock();
        ring.set_live_cap(d.cap.map(|c| c as usize));
        (ring.squeezed(), ring.trimming())
    };
    let gb = |b: u64| format!("{:.1} GB", b as f64 / 1e9);
    if now != was {
        if now {
            log::warn!(
                "[lastshot] memory is short ({} free, Lastshot keeps {} free): the replay gives back its oldest part and keeps {} for now (it held {:.0} s)",
                gb(avail),
                gb(free_floor(total)),
                gb(d.cap.unwrap_or(ceiling)),
                span
            );
        } else {
            log::info!("[lastshot] memory is free again: the replay may grow to its full length");
        }
    }
    // The RAM rule beats the 30 s minimum, but a recording is never paused.
    let pause = d.pause && !shared.recording_on.load(Ordering::Acquire);
    let paused = *shared.gate_why.lock() & GATE_MEMORY != 0;
    if pause != paused {
        if pause {
            log::warn!("[lastshot] memory is almost full ({} free of {}): the replay is paused so the PC stays under {} % used", gb(avail), gb(total), crate::media::ring_budget::PAUSE_USED_PCT);
        } else {
            log::info!("[lastshot] memory is free enough again: the replay goes on");
        }
        shared.set_gate(GATE_MEMORY, pause);
    }
    trimming
}

/// Puts the recorder's counters into the perf sampler (when it runs) and,
/// every 10 minutes when they changed (and at the end of a run), one line
/// in the log. The measurement plan reads that line (handoff rec-r2r3).
fn report_counters(shared: &SharedState, force: bool) {
    static LAST: Mutex<(Option<Instant>, String)> = Mutex::new((None, String::new()));
    let c = crate::media::rebuild::COUNTERS.snapshot();
    if crate::perf::enabled() {
        let ring = shared.ring.lock();
        crate::perf::set_extra("rebuilds", c.full_total as u64);
        crate::perf::set_extra("repairs", c.in_place_total as u64);
        for cause in crate::media::rebuild::Cause::ALL {
            let n = c.full.iter().chain(c.in_place.iter()).filter(|x| x.cause == cause.key()).map(|x| x.count).sum::<u32>();
            if n > 0 {
                crate::perf::set_extra(perf_name(cause), n as u64);
            }
        }
        crate::perf::set_extra("enc_opens", c.encoder_opens as u64);
        crate::perf::set_extra("enc_fails", c.encoder_open_failures as u64);
        crate::perf::set_extra("enc_skips", c.encoder_skips as u64);
        crate::perf::set_extra("enc_failed_now", shared.encoders.lock().view(Instant::now()).len() as u64);
        crate::perf::set_extra("ring_cap_mb", ring.cap() as u64 >> 20);
        crate::perf::set_extra("ring_ceiling_mb", ring.ceiling_cap() as u64 >> 20);
        crate::perf::set_extra("guard_step", shared.protect_level.load(Ordering::Relaxed) as u64);
    }
    let line = c.line();
    let mut last = LAST.lock();
    let due = force || last.0.map_or(true, |t| t.elapsed() >= Duration::from_secs(600));
    if due && line != last.1 {
        // With the run and the state at that moment, so lines from one
        // session can be told apart and read on their own (round 2).
        let (held, cap, ceiling) = {
            let r = shared.ring.lock();
            (r.bytes() as u64 >> 20, r.cap() as u64 >> 20, r.ceiling_cap() as u64 >> 20)
        };
        let free = crate::power::memory().map_or("?".to_string(), |(a, t)| format!("{} of {} MB", a >> 20, t >> 20));
        let enc = shared.encoder.read();
        log::info!(
            "[lastshot] {line} | run {}, {:?}, encoder {} ({}) on {}, replay {held} MB (cap {cap}, ceiling {ceiling}), free memory {free}, guard step {}, paused {:#x}",
            RUN.load(Ordering::Relaxed),
            *shared.state.read(),
            enc.friendly_name,
            enc.codec,
            if enc.adapter_name.is_empty() { "?" } else { enc.adapter_name.as_str() },
            shared.protect_level.load(Ordering::Relaxed),
            *shared.gate_why.lock()
        );
        *last = (Some(Instant::now()), line);
    }
}

fn perf_name(c: crate::media::rebuild::Cause) -> &'static str {
    use crate::media::rebuild::Cause::*;
    match c {
        DeviceRemoved => "rb_driver_reset",
        AccessLost => "rb_dup_lost",
        DupErrors => "rb_dup_errors",
        SetupFailed => "rb_setup_failed",
        ScreenChanged => "rb_screen",
        EncoderRefused => "rb_enc_refused",
        MethodSwitch => "rb_method",
        EncoderBack => "rb_enc_back",
        Requested => "rb_requested",
        Stalled => "rb_stalled",
    }
}

/// Why the replay's stream changed last, as the start of a sentence ("Your
/// graphics driver reset"): a recording that ends on it says so.
static STREAM_CHANGE: RwLock<Option<String>> = RwLock::new(None);

/// Capture runs since the app started (the counters line names the run).
static RUN: AtomicU32 = AtomicU32::new(0);

/// The frame-rate divisor and the bitrate share for a resource-guard step.
pub fn protect_factors(level: u8, target_fps: u32) -> (u32, u32) {
    let div = if level >= 1 && target_fps > 30 { 2 } else { 1 };
    let pct = if level >= 2 { 60 } else { 100 };
    (div, pct)
}

/// What a resource-guard step turned down, in plain words.
pub fn protect_words(level: u8, target_fps: u32) -> Option<String> {
    let (div, pct) = protect_factors(level, target_fps);
    let fps = target_fps / div;
    match level {
        0 => None,
        3 => Some(
            "The PC is very busy, so the replay is paused to leave the game room. What it holds can still be saved; it goes on by itself when the load drops, starting fresh after the pause."
                .into(),
        ),
        _ => {
            let mut what = Vec::new();
            if div > 1 {
                what.push(format!("at {fps} FPS"));
            }
            if pct < 100 {
                what.push(format!("at {pct}% of its bitrate"));
            }
            if what.is_empty() {
                // 30 FPS already: the first step has nothing to turn down.
                return Some("The PC is busy; the replay is already light (30 FPS) and runs as set.".into());
            }
            Some(format!(
                "The PC is busy, so the replay runs {} to leave the game room. It goes back to {target_fps} FPS{} when the load drops.",
                what.join(" and "),
                if pct < 100 { " and its full bitrate" } else { "" }
            ))
        }
    }
}

/// The clips-drive replay folder is hidden in file managers (it holds only
/// the replay's own files, gone when Lastshot ends).
#[cfg(windows)]
fn hide_folder(dir: &Path) {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN};
    unsafe {
        let _ = SetFileAttributesW(&HSTRING::from(dir.as_os_str()), FILE_ATTRIBUTE_HIDDEN);
    }
}

/// Most RAM the ring may take: a quarter of the PC's memory by default, or
/// the user's limit (`ring_budget`). It used to be half (12 GB on 24 GB).
fn ring_ceiling_mb() -> usize {
    let total = crate::power::memory().map(|(_, t)| t).unwrap_or(0);
    (crate::media::ring_budget::ceiling(total, crate::media::ring_budget::limit_mb()) / (1024 * 1024)) as usize
}

/// Heuristic for "the game and the encoder share one GPU". Dedicated VRAM is
/// the strongest signal — integrated adapters report a tiny reserved amount
/// (128-1024 MB) because the real framebuffer lives in system RAM. Name
/// matching covers cases where the driver reports 0.
pub fn is_integrated_gpu(adapter_name: &str, vram_mb: u64) -> bool {
    if vram_mb > 0 && vram_mb < 2048 {
        return true;
    }
    let n = adapter_name.to_ascii_lowercase();
    // Intel Arc is discrete; do not downclock it.
    if n.contains("arc") && vram_mb >= 2048 {
        return false;
    }
    n.contains("intel")
        || n.contains("iris")
        || n.contains("uhd graphics")
        || n.contains("hd graphics")
        || (n.contains("radeon") && n.contains("graphics"))
}

pub fn default_output_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            return PathBuf::from(profile).join("Videos").join("Lastshot");
        }
    }
    std::env::temp_dir().join("Lastshot")
}

// ---------------------------------------------------------------------------
// CaptureEngine - the public facade used by `commands.rs`
// ---------------------------------------------------------------------------

/// What the UI shows about a running screen recording.
#[derive(Debug, Clone, Serialize)]
pub struct RecordingStatus {
    pub path: String,
    pub file_name: String,
    /// Seconds written so far (pauses not counted).
    pub seconds: f32,
    pub paused: bool,
    /// False once the recording thread has ended on its own (display change,
    /// disk error); the caller should then collect it with `stop_recording`.
    pub active: bool,
    /// File size so far.
    pub bytes: u64,
    /// Something to know while it runs ("Disk almost full: about 6 minutes left").
    pub notice: Option<String>,
    /// Why it stopped by itself (time or size limit, full disk, drive removed).
    pub ended: Option<String>,
    /// Seconds until a limit or a full disk stops it, whichever comes first.
    pub seconds_left: Option<f32>,
    /// Engine time (100 ns, see EngineStats::clock_origin_qpc) at file time 0.
    pub start_hns: Option<i64>,
}

/// What a recording is told at start.
#[derive(Debug, Clone, Default)]
pub struct RecordOptions {
    pub format: crate::media::container::stream::Format,
    /// Stops by itself after this much recorded time (pauses not counted); 0 = no limit.
    pub max_seconds: f64,
    /// Stops by itself when the file reaches this size; 0 = no limit.
    pub max_bytes: u64,
    /// Stops (keeping what was recorded) when the drive has less free space.
    pub reserve_bytes: u64,
    /// At the time or size limit, goes on in a new file (`Name (part 2).mp4`)
    /// instead of stopping; the limits then count per file.
    pub split: bool,
}

/// Shared between the recording thread and the UI.
#[derive(Default)]
pub struct RecShared {
    pub bytes: AtomicU64,
    pub notice: parking_lot::Mutex<Option<String>>,
    pub ended: parking_lot::Mutex<Option<String>>,
    /// Milliseconds left before a limit or a full disk; -1 = none.
    pub left_ms: std::sync::atomic::AtomicI64,
    /// Engine time at file time 0; i64::MIN until the first frame.
    pub start_hns: std::sync::atomic::AtomicI64,
    /// `mono_ms()` when the pause was pressed (0 = not paused).
    pub paused_since_ms: AtomicU64,
    /// Parts finished so far when the display changed mid-recording (0 = one file).
    pub parts_done: AtomicU32,
    /// Every file this recording writes, the first one first (parts included):
    /// none of them may be repaired or touched while it records.
    pub paths: parking_lot::Mutex<Vec<PathBuf>>,
    /// "The recording goes on in a new file": kept apart from the disk-space
    /// notice, which would overwrite it.
    pub part_note: parking_lot::Mutex<Option<String>>,
}

/// A pause shorter than this is a slip of the finger: the recording goes on
/// as if it had not been pressed (no cut, no gap, no extra key frame).
pub const PAUSE_BLIP_MS: u64 = 500;

/// Milliseconds on a clock that only goes forward (never 0).
fn mono_ms() -> u64 {
    static T0: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    T0.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1
}

/// Whether a pause already counts: it has lasted at least `PAUSE_BLIP_MS`.
pub fn pause_counts(paused: bool, since_ms: u64, now_ms: u64) -> bool {
    paused && now_ms.saturating_sub(since_ms) >= PAUSE_BLIP_MS
}

/// How a recording thread ended.
#[derive(Default)]
struct RecEnd {
    duration_hns: i64,
    has_audio: bool,
    /// The display changed mid-recording: the file ends here and the next
    /// part goes on from this generation at this engine time.
    next: Option<(u32, i64)>,
    /// Nothing was written to this part (it has no file).
    empty: bool,
    /// Parts finished before this one, oldest first, when the display
    /// changed during the recording. `last` is where this (the newest) part is.
    earlier: Vec<PartDone>,
    last: Option<(PathBuf, VideoFormatHeader)>,
}

/// One finished file of a recording that went on across a display change.
struct PartDone {
    path: PathBuf,
    header: VideoFormatHeader,
    duration_hns: i64,
    has_audio: bool,
}

/// `Name.mp4` -> `Name (part 2).mp4`, the next free name.
pub fn part_path(first: &Path, n: u32) -> PathBuf {
    let stem = first.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = first.extension().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let mut k = n;
    loop {
        let p = first.with_file_name(format!("{stem} (part {k}).{ext}"));
        if !p.exists() {
            return p;
        }
        k += 1;
    }
}

struct Recording {
    stop: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    /// Newest frame when pause was pressed: frames up to it are still kept.
    pause_pts: Arc<std::sync::atomic::AtomicI64>,
    written_hns: Arc<std::sync::atomic::AtomicI64>,
    info: Arc<RecShared>,
    path: PathBuf,
    started: Instant,
    thread: Option<std::thread::JoinHandle<RResult<RecEnd>>>,
    /// An area recording: its picture comes from the area's own encoder.
    area: Option<VideoFormatHeader>,
}

pub struct CaptureEngine {
    recording: Mutex<Option<Recording>>,
    shared: Arc<SharedState>,
    config: RwLock<RecorderConfig>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    audio: Mutex<Option<crate::media::audio::AudioCapture>>,
    /// Threads that did not end within `STOP_WAIT` of a stop: joined as soon
    /// as they end; until then the engine does not start again (two capture
    /// threads would share one state).
    stalled: Mutex<Vec<std::thread::JoinHandle<()>>>,
    /// Written by the audio thread: the reason audio is unavailable, if any.
    audio_error: Arc<parking_lot::Mutex<Option<String>>>,
    /// Live mix levels (permille, 0-1000) shared with the audio thread.
    game_gain: Arc<AtomicU32>,
    mic_gain: Arc<AtomicU32>,
    /// Specific microphone device ID (None = Windows default console device).
    mic_device: Arc<parking_lot::RwLock<Option<String>>>,
    /// Set by the muxer thread once the first flush produced a valid header.
    video_format: Arc<Mutex<Option<VideoFormatHeader>>>,
    /// Serialises every flush regardless of entry point (deck button, Alt+C,
    /// tray menu, auto-save). The lock used to live in `hotkeys.rs` only, so a
    /// UI save could race the hotkey and mux the same snapshot into the same
    /// second-resolution filename. It belongs here, next to the state it
    /// protects.
    flush_lock: parking_lot::Mutex<()>,
    /// The last Save that worked: when it ended and its file name. A second
    /// press that had to wait for it is "the same moment" (R-026).
    last_flush: Mutex<Option<LastFlush>>,
    /// The next start takes over the ring's packets (a restart that keeps
    /// the replay's history, B-04 / B-24).
    keep_history: AtomicBool,
    /// The clock of the last run: a restart that keeps the history keeps
    /// the clock too, so old and new packets share one time line.
    clock: Mutex<Option<Arc<QpcClock>>>,
    /// Where the replay keeps its history now, and why (`disk_ring::plan`).
    store_note: Mutex<Option<String>>,
}

/// Everything the muxer needs to describe the elementary stream without
/// re-negotiating with the encoder (SPS/PPS live in `sequence_header`).
#[derive(Clone, Default)]
pub struct VideoFormatHeader {
    pub width: u32,
    pub height: u32,
    pub fps_num: u32,
    pub fps_den: u32,
    pub bitrate: u32,
    pub profile: u32,
    pub codec: u8, // 0 = H.264, 1 = HEVC
    pub sequence_header: Vec<u8>,
}

impl CaptureEngine {
    pub fn new() -> Self {
        let cfg = RecorderConfig::default();
        let mic_dev = cfg.mic_device_id.clone();
        Self {
            recording: Mutex::new(None),
            shared: Arc::new(SharedState::new(&cfg)),
            config: RwLock::new(cfg),
            worker: Mutex::new(None),
            audio: Mutex::new(None),
            stalled: Mutex::new(Vec::new()),
            audio_error: Arc::new(parking_lot::Mutex::new(None)),
            game_gain: Arc::new(AtomicU32::new(1000)),
            mic_gain: Arc::new(AtomicU32::new(1000)),
            mic_device: Arc::new(parking_lot::RwLock::new(mic_dev)),
            video_format: Arc::new(Mutex::new(None)),
            flush_lock: parking_lot::Mutex::new(()),
            last_flush: Mutex::new(None),
            keep_history: AtomicBool::new(false),
            clock: Mutex::new(None),
            store_note: Mutex::new(None),
        }
    }

    /// Studio layers drawn into the video.
    pub fn layers(&self) -> Arc<crate::media::layers::LayersShared> {
        Arc::clone(&self.shared.layers)
    }

    /// The live preview Studio shows.
    pub fn preview(&self) -> Arc<crate::media::preview::PreviewShared> {
        Arc::clone(&self.shared.preview)
    }

    pub fn config(&self) -> RecorderConfig {
        self.config.read().clone()
    }

    pub fn is_running(&self) -> bool {
        self.shared.running.load(Ordering::Acquire)
    }

    /// The capture thread runs and tried a set-up lately (it waits on its
    /// own backoff): the supervisor leaves it alone instead of restarting it
    /// (round 2: a restart started the backoff over).
    pub fn retrying(&self) -> bool {
        self.is_running() && self.shared.last_attempt.lock().is_some_and(|t| t.elapsed() < Duration::from_secs(45))
    }

    pub fn stats(&self) -> EngineStats {
        let cfg = self.config.read().clone();
        let counters = crate::media::rebuild::COUNTERS.snapshot();
        // Read before the ring: set_gate takes the gate, then the ring (a
        // guard kept for the whole literal also locked it twice).
        let gate = *self.shared.gate_why.lock();
        let ring = self.shared.ring.lock();
        let frames = self.shared.frames_encoded.load(Ordering::Relaxed).max(1);
        let (w, h) = *self.shared.dimensions.read();

        let mut st = EngineStats {
            state: *self.shared.state.read(),
            encoder: self.shared.encoder.read().clone(),
            width: w,
            height: h,
            target_fps: {
                let effective = *self.shared.effective_target_fps.read();
                if effective > 0 {
                    effective
                } else {
                    cfg.target_fps
                }
            },
            bitrate_kbps: {
                let effective = *self.shared.effective_bitrate_kbps.read();
                if effective > 0 {
                    effective
                } else {
                    cfg.bitrate_kbps
                }
            },
            performance_mode: cfg.performance_mode,
            integrated_gpu: *self.shared.integrated_gpu.read(),
            capture_fps: *self.shared.capture_fps.read(),
            buffer_seconds: cfg.buffer_seconds,
            buffered_seconds: ring.span_seconds(),
            ring_bytes: ring.bytes() as u64,
            ring_frames: ring.video_frames() as u32,
            process_rss_bytes: process_rss_bytes(),
            encode_ms_avg: (self.shared.encode_ns_total.load(Ordering::Relaxed) as f64
                / frames as f64
                / 1.0e6) as f32,
            gpu_submit_ms_avg: (self.shared.submit_ns_total.load(Ordering::Relaxed) as f64
                / frames as f64
                / 1.0e6) as f32,
            dropped_frames: self.shared.dropped_frames.load(Ordering::Relaxed),
            device_resets: self.shared.device_resets.load(Ordering::Relaxed),
            audio_system: cfg.capture_system_audio,
            audio_mic: cfg.capture_microphone,
            audio_drift_ms: *self.shared.audio_drift_ms.read(),
            audio_error: self.audio_error.lock().clone(),
            audio_sources: if self.is_running() { crate::media::audio::health() } else { no_sources() },
            privacy_active: self.shared.privacy_wanted.load(Ordering::Acquire),
            uptime_seconds: self
                .shared
                .started_at
                .lock()
                .map(|t| t.elapsed().as_secs())
                .unwrap_or(0),
            last_error: self.shared.last_error.read().clone(),
            capture_method: self.shared.capture_method.read().clone(),
            notice: self.shared.notice.read().clone(),
            clock_origin_qpc: self.shared.clock_origin_qpc.load(Ordering::Relaxed),
            qpc_freq: self.shared.qpc_freq.load(Ordering::Relaxed),
            last_save_start_hns: self.shared.last_save_start_hns.load(Ordering::Relaxed),
            ring_cap_bytes: ring.cap() as u64,
            ring_ceiling_bytes: ring.ceiling_cap() as u64,
            ring_squeezed: ring.squeezed(),
            replay_disk_bytes: ring.disk_usage().map_or(0, |u| u.0 + u.1 as u64),
            replay_disk_seconds: ring.disk_seconds(),
            replay_disk_full: ring.disk_usage().is_some_and(|u| u.2),
            replay_store_note: self.store_note.lock().clone(),
            free_floor_bytes: crate::media::ring_budget::free_floor(crate::power::memory().map(|(_, t)| t).unwrap_or(0)),
            // The frame rate the capture thread runs (a graphics chip in the CPU caps it at 30 there): the guard
            // halves that one, so its words name the same number (it said "at 30 FPS" for a 30 that stayed 30).
            protect: protect_words(self.shared.protect_level.load(Ordering::Relaxed) as u8, {
                let effective = *self.shared.effective_target_fps.read();
                if effective > 0 {
                    effective
                } else {
                    cfg.target_fps
                }
            }),
            protect_level: self.shared.protect_level.load(Ordering::Relaxed) as u8,
            replay_paused: gate & !GATE_PRIVACY != 0,
            memory_paused: gate & GATE_MEMORY != 0,
            rebuilds: counters.full_total,
            repairs: counters.in_place_total,
            replay: Default::default(),
        };
        drop(ring);
        st.replay = crate::media::replay_status::status(&crate::media::replay_status::Inputs {
            state: Some(st.state),
            running: self.is_running(),
            wanted: crate::guard::replay_wanted(),
            gave_up: crate::guard::replay_gave_up(),
            holds_history: self.holds_history(),
            ring_frames: st.ring_frames,
            buffered_seconds: st.buffered_seconds,
            privacy_active: st.privacy_active,
            replay_paused: st.replay_paused,
            memory_paused: st.memory_paused,
            state_seconds: self.shared.state_at.lock().elapsed().as_secs(),
            last_error: st.last_error.clone(),
            notice: st.notice.clone(),
            retry_line: platform::dup_probe_line(cfg.monitor_index),
            disk_full: st.replay_disk_full,
        });
        st
    }

    /// The resource guard's step (0 = nothing turned down, 1 = half the
    /// frame rate, 2 = and a lower bitrate, 3 = the replay paused). Every
    /// step is taken without opening anything again (no hitch): the capture
    /// loop skips frames, the running encoder takes a new bitrate, a pause
    /// stops feeding the encoder and keeps what the replay holds.
    pub fn set_protect(&self, level: u8) {
        let level = level.min(3);
        let old = self.shared.protect_level.swap(level as u32, Ordering::AcqRel);
        if old == level as u32 {
            return;
        }
        self.shared.set_gate(GATE_PROTECT, level >= 3);
        let fps = self.config.read().target_fps;
        match protect_words(level, fps) {
            Some(w) => log::info!("[lastshot] resource guard step {level}: {w}"),
            None => log::info!("[lastshot] resource guard: the replay is back to its own settings"),
        }
    }

    pub fn protect_level(&self) -> u8 {
        self.shared.protect_level.load(Ordering::Relaxed) as u8
    }

    /// The replay's memory limit in MB (0 = a quarter of the RAM). Applies
    /// at once: the ceiling is worked out again and the oldest part goes if
    /// the replay holds more.
    pub fn set_ram_limit_mb(&self, mb: u32) {
        crate::media::ring_budget::set_limit_mb(mb);
        self.config.write().ram_limit_mb = mb;
        let cfg = self.config.read().clone();
        self.shared.ring.lock().set_window(cfg.buffer_seconds, cfg.bitrate_kbps);
    }

    /// Everything the recorder counted (Settings > Recorder health, the
    /// measurement plan): rebuilds by cause, encoder opens, the encoders it
    /// leaves alone for now and why, and the replay's memory.
    pub fn counters(&self) -> serde_json::Value {
        let now = Instant::now();
        let st = self.stats();
        serde_json::json!({
            "counters": crate::media::rebuild::COUNTERS.snapshot(),
            "failedEncoders": self.shared.encoders.lock().view(now),
            "ringBytes": st.ring_bytes,
            "ringCapBytes": st.ring_cap_bytes,
            "ringCeilingBytes": st.ring_ceiling_bytes,
            "ringSqueezed": st.ring_squeezed,
            "freeFloorBytes": st.free_floor_bytes,
            "bufferedSeconds": st.buffered_seconds,
            "droppedFrames": st.dropped_frames,
            "protectLevel": st.protect_level,
            "hardwareSessions": platform::hardware_sessions(),
        })
    }

    /// Boots the whole pipeline. Returns as soon as the first key frame has
    /// landed in the ring buffer (or after 2 s, whichever comes first) so the
    /// UI can show "armed" without lying.
    pub fn start(&self, cfg: RecorderConfig) -> RResult<EngineStats> {
        if self.is_running() {
            return Err(RecorderError::AlreadyRunning);
        }
        if let Some(stuck) = self.reap_stalled() {
            return Err(RecorderError::Other(format!(
                "The recorder's last capture has not ended yet ({stuck}). Try again in a moment; if it stays stuck, quit and restart Lastshot."
            )));
        }
        std::fs::create_dir_all(&cfg.output_dir).map_err(|e| RecorderError::folder(e, &cfg.output_dir))?;

        // The replay's memory ceiling follows the settings (R3).
        crate::media::ring_budget::set_limit_mb(cfg.ram_limit_mb);
        // A restart keeps what the replay holds: the old stream stays
        // saveable as its own clip until it ages out of the window.
        let carry = self.keep_history.swap(false, Ordering::AcqRel);
        {
            let mut ring = self.shared.ring.lock();
            let old = std::mem::replace(
                &mut *ring,
                RollingRingBuffer::new(cfg.buffer_seconds, ring_cap_mb(cfg.buffer_seconds, cfg.bitrate_kbps)),
            );
            // A long replay keeps its older part on disk (`disk_ring`).
            if let Some((tier, ram)) = self.disk_part(&cfg) {
                ring.set_disk(Some(tier));
                ring.set_ram_ceiling(ram as usize);
            }
            if carry {
                ring.adopt(old);
            }
        }
        // Every run is a new stream: packets of two runs never share a
        // generation (a Save or a recording would splice them).
        self.shared.generation.fetch_add(1, Ordering::AcqRel);
        *self.config.write() = cfg.clone();
        *self.shared.last_error.write() = None;
        self.shared.stop_requested.store(false, Ordering::Release);
        self.shared.running.store(true, Ordering::Release);
        self.shared.frames_encoded.store(0, Ordering::Relaxed);
        self.shared.encode_ns_total.store(0, Ordering::Relaxed);
        self.shared.submit_ns_total.store(0, Ordering::Relaxed);
        self.shared.dropped_frames.store(0, Ordering::Relaxed);
        *self.shared.effective_target_fps.write() = cfg.target_fps;
        *self.shared.effective_bitrate_kbps.write() = cfg.bitrate_kbps;
        *self.shared.integrated_gpu.write() = false;
        *self.shared.started_at.lock() = Some(Instant::now());
        self.shared.set_state(EngineState::Starting);

        let clock = match (carry, self.clock.lock().clone()) {
            (true, Some(c)) => c,
            _ => Arc::new(QpcClock::new()),
        };
        *self.clock.lock() = Some(Arc::clone(&clock));
        self.shared.clock_origin_qpc.store(clock.origin_qpc(), Ordering::Relaxed);
        self.shared.qpc_freq.store(clock.freq(), Ordering::Relaxed);

        // Audio first: WASAPI needs a couple of hundred ms to spin up its
        // endpoint, and starting it early keeps A/V aligned from frame zero.
        if cfg.capture_system_audio || cfg.capture_microphone {
            // Fresh engine → clear the previous run's audio error (the thread
            // re-populates it if it still cannot capture).
            *self.audio_error.lock() = None;
            // Volumes are 0-100; the audio thread works in permille so a fresh
            // engine always starts from the saved mix balance.
            self.game_gain.store(
                cfg.game_volume.min(100) * 10,
                Ordering::Release,
            );
            // A mic muted from the control bar stays muted across a
            // restart (it used to come back at the saved volume while the
            // bar still said "muted").
            self.mic_gain.store(
                crate::media::voice::effective_mic_volume(cfg.mic_volume.min(100)) * 10,
                Ordering::Release,
            );
            *self.mic_device.write() = cfg.mic_device_id.clone();
            crate::media::audio::set_sources(cfg.app_audio.clone(), cfg.mic_device_ids.clone(), cfg.own_sound);
            crate::media::audio::set_separate(cfg.separate_tracks);
            crate::media::audio::set_share_tracks(cfg.share_tracks);
            crate::media::audio::set_format(cfg.audio_kbps, cfg.audio_mono);
            match crate::media::audio::AudioCapture::start(
                cfg.capture_system_audio,
                cfg.capture_microphone,
                Arc::clone(&self.game_gain),
                Arc::clone(&self.mic_gain),
                Arc::clone(&self.mic_device),
                Arc::clone(&self.shared.ring),
                Arc::clone(&self.shared.generation),
                Arc::clone(&self.audio_error),
                Arc::clone(&clock),
                cfg.performance_mode,
                // The audio thread must observe the same gate as the capture
                // thread, otherwise it keeps pushing into a ring that privacy
                // mode just cleared.
                Arc::clone(&self.shared.privacy_gate),
            ) {
                Ok(a) => *self.audio.lock() = Some(a),
                Err(e) => {
                    *self.audio_error.lock() =
                        Some(format!("audio thread could not start: {e}"));
                    log::warn!("[lastshot::audio] disabled: {e}");
                }
            }
        } else {
            *self.audio_error.lock() = None;
        }

        let shared = Arc::clone(&self.shared);
        let fmt = Arc::clone(&self.video_format);
        let thread_cfg = cfg.clone();
        let clock_c = Arc::clone(&clock);
        let spawned = spawn_capture(move || {
            // Game Mode runs the capture thread at NORMAL so the game's
            // render thread always wins a scheduling race. Outside Game
            // Mode, above-normal keeps capture reliable.
            set_thread_priority(thread_cfg.performance_mode);
            capture_thread_main(shared, thread_cfg, fmt, clock_c);
        });
        let handle = match spawned {
            Ok(h) => h,
            // R-030: everything started above is undone (the sound thread,
            // the running flag), so the engine is Idle with the reason, not
            // "running" with nothing behind it.
            Err(e) => {
                let msg = format!("The recorder could not start its capture thread ({e}).");
                self.stop_with(carry);
                *self.shared.last_error.write() = Some(msg.clone());
                return Err(RecorderError::Other(msg));
            }
        };
        *self.worker.lock() = Some(handle);

        // Wait (bounded) for the pipeline to produce its first key frame.
        let deadline = Instant::now() + Duration::from_millis(2_000);
        while Instant::now() < deadline {
            if matches!(*self.shared.state.read(), EngineState::Buffering) {
                break;
            }
            if matches!(*self.shared.state.read(), EngineState::Error) {
                let msg = self
                    .shared
                    .last_error
                    .read()
                    .clone()
                    .unwrap_or_else(|| "unknown capture failure".into());
                // A failed restart keeps the history for the next try.
                self.stop_with(carry);
                *self.shared.last_error.write() = Some(msg.clone());
                return Err(RecorderError::Other(msg));
            }
            std::thread::sleep(Duration::from_millis(15));
        }

        Ok(self.stats())
    }

    /// Stops the engine; the replay's history goes with it.
    pub fn stop(&self) {
        self.stop_with(false);
    }

    /// Stops and starts the engine with `cfg` (a settings change, another
    /// source, a recovery). The replay keeps its history: a Save right
    /// after saves the part from before the restart as its own clip.
    pub fn restart(&self, cfg: RecorderConfig) -> RResult<EngineStats> {
        if self.is_running() {
            self.stop_with(true);
        }
        self.start(cfg)
    }

    /// Now on the replay ring's clock (the one its frames are stamped with),
    /// or None when the engine has not started.
    pub fn mark_clock_hns(&self) -> Option<i64> {
        self.clock.lock().as_ref().map(|c| c.now_hns())
    }

    /// The replay holds packets from before the last restart.
    pub fn holds_history(&self) -> bool {
        self.keep_history.load(Ordering::Acquire)
    }

    fn stop_with(&self, keep_history: bool) {
        let t0 = Instant::now();
        // A recording must be finalised before the ring goes away, or the
        // MP4 has no index and will not play.
        if self.recording.lock().is_some() {
            if let Err(e) = self.stop_recording() {
                log::warn!("[lastshot] engine stop: the recording did not finish cleanly: {e}");
            }
        }
        let t_rec = t0.elapsed();
        self.shared.stop_requested.store(true, Ordering::Release);
        // Take the handles out first: the locks are not held while waiting,
        // so a second stop (quit while a restart waits) never waits on them.
        let audio = self.audio.lock().take();
        let worker = self.worker.lock().take();
        let t1 = Instant::now();
        let mut stuck: Vec<String> = Vec::new();
        if let Some(a) = audio {
            for h in a.stop_within(STOP_WAIT) {
                stuck.push(format!("sound thread: {}", crate::media::audio::AUDIO_AT.describe()));
                self.stalled.lock().push(h);
            }
        }
        let t_audio = t1.elapsed();
        let t2 = Instant::now();
        if let Some(h) = worker {
            if let Err(h) = join_within(h, STOP_WAIT) {
                stuck.push(format!("capture thread: {}", CAPTURE_AT.describe()));
                self.stalled.lock().push(h);
            }
        }
        let t_capture = t2.elapsed();
        self.shared.running.store(false, Ordering::Release);
        self.shared.set_state(EngineState::Idle);
        {
            let mut ring = self.shared.ring.lock();
            let keep = keep_history && ring.video_frames() > 0;
            if !keep {
                ring.clear();
                crate::marks::reset();
            }
            self.keep_history.store(keep, Ordering::Release);
        }
        *self.shared.effective_target_fps.write() = 0;
        *self.shared.effective_bitrate_kbps.write() = 0;
        *self.shared.integrated_gpu.write() = false;
        let ms = |d: Duration| d.as_millis();
        *LAST_STOP.lock() = Some(StopReport {
            at: chrono::Utc::now().timestamp(),
            total_ms: ms(t0.elapsed()) as u64,
            recording_ms: ms(t_rec) as u64,
            sound_ms: ms(t_audio) as u64,
            capture_ms: ms(t_capture) as u64,
            stuck: stuck.clone(),
        });
        if stuck.is_empty() {
            log::info!(
                "[lastshot] engine stopped in {} ms (recording {} ms, sound {} ms, capture {} ms)",
                ms(t0.elapsed()),
                ms(t_rec),
                ms(t_audio),
                ms(t_capture)
            );
        } else {
            let what = stuck.join("; ");
            log::error!("[lastshot] engine stop: a thread did not end within {} s ({what})", STOP_WAIT.as_secs());
            *self.shared.last_error.write() = Some(format!("The recorder did not stop cleanly ({what})."));
        }
    }

    /// Says on Home (the stats notice) that nothing is being captured, or
    /// takes it back. Never replaces another notice.
    pub fn set_idle_notice(&self, idle: bool) {
        let mut n = self.shared.notice.write();
        if idle {
            if n.is_none() {
                *n = Some(IDLE_NOTICE.into());
            }
        } else if n.as_deref() == Some(IDLE_NOTICE) {
            *n = None;
        }
    }

    /// Threads that did not end in time and still run (None = all fine).
    pub fn stalled_now(&self) -> Option<String> {
        self.reap_stalled()
    }

    /// Joins stalled threads that have ended since; describes one that still
    /// runs (None when there is none).
    fn reap_stalled(&self) -> Option<String> {
        let mut stalled = self.stalled.lock();
        let mut i = 0;
        while i < stalled.len() {
            if stalled[i].is_finished() {
                let _ = stalled.swap_remove(i).join();
                log::info!("[lastshot] a stalled recorder thread has ended");
            } else {
                i += 1;
            }
        }
        (!stalled.is_empty()).then(|| format!("capture: {}; sound: {}", CAPTURE_AT.describe(), crate::media::audio::AUDIO_AT.describe()))
    }

    // ------------------------------------------------------------ recording

    /// Starts writing everything the engine captures from now on to `path`
    /// (screen recording). The engine must be running. The capture ring is
    /// streamed to disk every half second, so no second encoder is needed.
    pub fn start_recording(&self, path: PathBuf, opts: RecordOptions) -> RResult<RecordingStatus> {
        self.start_recording_of(path, opts, None)
    }

    /// Records only `area` of a screen. It is cut out on the GPU frame by
    /// frame and encoded at its own size from the first frame, so stopping
    /// is instant and the instant replay keeps running on the whole screen.
    /// Fails (nothing started) when the area's encoder cannot be set up.
    pub fn start_recording_area(&self, path: PathBuf, opts: RecordOptions, area: AreaSpec) -> RResult<RecordingStatus> {
        self.start_recording_of(path, opts, Some(area))
    }

    /// The size an area recording of `area` gets.
    pub fn area_size(area: &AreaSpec) -> (u32, u32) {
        area.encoded_size()
    }

    /// The newest frame of the running area recording as a picture.
    pub fn area_shot(&self) -> RResult<AreaShot> {
        if !self.recording.lock().as_ref().is_some_and(|r| r.area.is_some()) {
            return Err(RecorderError::Other("No area is being recorded".into()));
        }
        let (tx, rx) = std::sync::mpsc::channel();
        *self.shared.area.shot.lock() = Some(tx);
        rx.recv_timeout(Duration::from_millis(1500)).map_err(|_| {
            self.shared.area.shot.lock().take();
            RecorderError::Other("The picture did not arrive (an HDR screen cannot be snapped this way yet).".into())
        })
    }

    /// The newest frame of the screen the engine captures, as a picture
    /// (one GPU read-back on the capture thread, nothing else). Errors when
    /// the engine is off, captures a window, or no frame came in `wait`.
    pub fn screen_shot(&self, wait: Duration) -> RResult<AreaShot> {
        if !self.is_running() {
            return Err(RecorderError::NotRunning);
        }
        let (tx, rx) = std::sync::mpsc::channel();
        *self.shared.screen_shot.lock() = Some(tx);
        rx.recv_timeout(wait).map_err(|_| {
            self.shared.screen_shot.lock().take();
            RecorderError::Other("No screen frame arrived.".into())
        })
    }

    fn start_recording_of(&self, path: PathBuf, opts: RecordOptions, area: Option<AreaSpec>) -> RResult<RecordingStatus> {
        if !self.is_running() {
            return Err(RecorderError::NotRunning);
        }
        let mut slot = self.recording.lock();
        if slot.as_ref().is_some_and(|r| r.thread.as_ref().is_some_and(|t| !t.is_finished())) {
            return Err(RecorderError::Other("Already recording".into()));
        }
        // A recording is never turned down: the guard's steps and a memory
        // pause end before it starts, not at the guard's next tick (round 2).
        // (The guard's own state follows at its next tick: it sees the
        // recording and stays at 0.)
        self.set_protect(0);
        self.shared.set_gate(GATE_MEMORY, false);
        let starting = || RecorderError::Other("The recorder is still starting. Try again in a second.".into());
        let is_area = area.is_some();
        let (header, generation, start, video_ring) = match area {
            None => {
                // The file starts at the next key frame, asked for right now, so it
                // begins at the press however long the key frame interval is.
                let ring = self.shared.ring.lock();
                let (generation, newest) = ring.newest_video().ok_or_else(starting)?;
                // Right after a stream change (or a restart that kept the
                // history) the newest packet is still the old stream's: wait
                // for the new one, or the file gets the new header over old
                // frames and stops at once.
                if generation != self.shared.generation.load(Ordering::Acquire) {
                    return Err(starting());
                }
                let header = self.shared.format_of(generation).or_else(|| self.video_format.lock().clone()).ok_or_else(starting)?;
                self.shared.force_key_request.store(true, Ordering::Release);
                (header, generation, newest + 1, Arc::clone(&self.shared.ring))
            }
            Some(spec) => {
                if !matches!(*self.shared.state.read(), EngineState::Buffering) {
                    return Err(starting());
                }
                // The capture thread builds the area's encoder between two
                // frames; its first frame is a key frame.
                let seq = self.shared.area.request(Some(spec));
                let deadline = Instant::now() + Duration::from_secs(4);
                let header = loop {
                    if let Some((s, h)) = self.shared.area.format.lock().clone() {
                        if s == seq {
                            break h;
                        }
                    }
                    let failed = self.shared.area.error.lock().clone().filter(|(s, _)| *s == seq).map(|(_, e)| e);
                    if failed.is_some() || Instant::now() >= deadline || !self.is_running() {
                        self.shared.area.request(None);
                        return Err(RecorderError::Other(failed.unwrap_or_else(|| "the area's encoder did not start in time".into())));
                    }
                    std::thread::sleep(Duration::from_millis(5));
                };
                // A new encoder stumbles over its first frames (it settles
                // its output format): the file starts after them, on a key
                // frame asked for now, like a whole-screen recording does.
                let warm = Instant::now() + Duration::from_millis(600);
                while self.shared.area.ring.lock().video_frames() < 6 && Instant::now() < warm {
                    std::thread::sleep(Duration::from_millis(5));
                }
                let start = self.shared.area.ring.lock().newest_video().map_or(0, |(_, pts)| pts + 1);
                self.shared.area.force_key.store(true, Ordering::Release);
                (header, self.shared.generation.load(Ordering::Acquire), start, Arc::clone(&self.shared.area.ring))
            }
        };
        let area_header = is_area.then(|| header.clone());
        // A running audio thread always delivers (silence until a device
        // or the chosen app has sound), so it decides, not whether packets
        // happen to be in the ring yet: a recording started right after the
        // engine used to get no sound track at all.
        let with_audio = self.shared.ring.lock().has_audio() || self.audio.lock().is_some();
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| RecorderError::folder(e, dir))?;
        }

        let stop = Arc::new(AtomicBool::new(false));
        let paused = Arc::new(AtomicBool::new(false));
        let pause_pts = Arc::new(std::sync::atomic::AtomicI64::new(i64::MAX));
        let written = Arc::new(std::sync::atomic::AtomicI64::new(0));
        let info = Arc::new(RecShared {
            left_ms: std::sync::atomic::AtomicI64::new(-1),
            start_hns: std::sync::atomic::AtomicI64::new(i64::MIN),
            ..Default::default()
        });
        let ring = Arc::clone(&self.shared.ring);
        let t_shared = Arc::clone(&self.shared);
        let (t_stop, t_paused, t_pause_pts, t_written, t_info, t_path) = (
            Arc::clone(&stop),
            Arc::clone(&paused),
            Arc::clone(&pause_pts),
            Arc::clone(&written),
            Arc::clone(&info),
            path.clone(),
        );
        let thread = std::thread::Builder::new()
            .name("lastshot-recording".into())
            .spawn(move || {
                let ctl = RecControl {
                    stop: &t_stop,
                    paused: &t_paused,
                    pause_pts: &t_pause_pts,
                    written: &t_written,
                    info: &t_info,
                };
                record_loop(&t_path, &header, &video_ring, &ring, generation, start, with_audio, &opts, ctl, &|g| t_shared.format_of(g), &|| t_shared.force_key_request.store(true, Ordering::Release))
            })
            .map_err(|e| {
                if area_header.is_some() {
                    self.shared.area.request(None);
                }
                RecorderError::Other(format!("could not start recording: {e}"))
            })?;
        self.shared.layers.set_timer(Some(Arc::clone(&written)));
        *slot = Some(Recording {
            stop,
            paused,
            pause_pts,
            written_hns: written,
            info,
            path,
            started: Instant::now(),
            thread: Some(thread),
            area: area_header,
        });
        drop(slot);
        self.shared.recording_on.store(true, Ordering::Release);
        Ok(self.recording_status().expect("just started"))
    }

    /// Moves the area being recorded (same size) to `x`, `y` in its
    /// screen's pixels, from the next frame on. Kept inside the screen.
    pub fn move_area(&self, x: u32, y: u32) {
        if self.recording_is_area() {
            *self.shared.area.origin.lock() = Some((x, y));
        }
    }

    /// True while the recording is of a snipped area (not the whole screen).
    pub fn recording_is_area(&self) -> bool {
        self.recording.lock().as_ref().is_some_and(|r| r.area.is_some())
    }

    /// Every file the running recording writes (all parts); empty when idle.
    pub fn recording_paths(&self) -> Vec<PathBuf> {
        let slot = self.recording.lock();
        match slot.as_ref() {
            Some(r) => {
                let mut v = r.info.paths.lock().clone();
                if v.is_empty() {
                    v.push(r.path.clone());
                }
                v
            }
            None => Vec::new(),
        }
    }

    pub fn recording_status(&self) -> Option<RecordingStatus> {
        let slot = self.recording.lock();
        let r = slot.as_ref()?;
        let status = RecordingStatus {
            path: r.path.to_string_lossy().to_string(),
            file_name: r
                .path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default(),
            seconds: r.written_hns.load(Ordering::Relaxed) as f32 / HNS_PER_SECOND as f32,
            paused: r.paused.load(Ordering::Relaxed),
            active: r.thread.as_ref().is_some_and(|t| !t.is_finished()),
            bytes: r.info.bytes.load(Ordering::Relaxed),
            notice: r.info.notice.lock().clone().or_else(|| r.info.part_note.lock().clone()),
            ended: r.info.ended.lock().clone(),
            seconds_left: match r.info.left_ms.load(Ordering::Relaxed) {
                ms if ms >= 0 => Some(ms as f32 / 1000.0),
                _ => None,
            },
            start_hns: match r.info.start_hns.load(Ordering::Relaxed) {
                i64::MIN => None,
                t => Some(t),
            },
        };
        Some(status)
    }

    pub fn set_recording_paused(&self, paused: bool) -> bool {
        match self.recording.lock().as_ref() {
            Some(r) => {
                let ring = if r.area.is_some() { &self.shared.area.ring } else { &self.shared.ring };
                if paused && !r.paused.load(Ordering::Relaxed) {
                    // What is on screen at the press is still recorded.
                    let newest = ring.lock().newest_video().map_or(i64::MIN, |(_, pts)| pts);
                    r.pause_pts.store(newest, Ordering::Relaxed);
                    r.info.paused_since_ms.store(mono_ms(), Ordering::Relaxed);
                }
                let since = r.info.paused_since_ms.load(Ordering::Relaxed);
                let was = r.paused.swap(paused, Ordering::Relaxed);
                // A blip never cut anything, so it needs no new key frame.
                if was && !paused && pause_counts(true, since, mono_ms()) {
                    // Resume on a fresh key frame instead of the next regular one.
                    if r.area.is_some() {
                        self.shared.area.force_key.store(true, Ordering::Release);
                    } else {
                        self.shared.force_key_request.store(true, Ordering::Release);
                    }
                }
                true
            }
            None => false,
        }
    }

    /// Finishes the recording and returns the written file.
    pub fn stop_recording(&self) -> RResult<ClipWriteResult> {
        self.stop_recording_within(REC_STOP_WAIT, None)
    }

    /// Finishes the recording, waiting at most `wait` for its thread. When
    /// the thread does not end in time (a drive that stopped answering), the
    /// recording is let go: `Stalled` comes back at once, and `late` gets the
    /// result when the thread ends after all.
    pub fn stop_recording_within(&self, wait: Duration, late: Option<LateFinish>) -> RResult<ClipWriteResult> {
        let mut rec = self
            .recording
            .lock()
            .take()
            .ok_or_else(|| RecorderError::Other("Not recording".into()))?;
        let t0 = Instant::now();
        self.shared.layers.set_timer(None);
        self.shared.recording_on.store(false, Ordering::Release);
        rec.stop.store(true, Ordering::Relaxed);
        let header = match rec.area.clone() {
            Some(h) => h,
            None => self.video_format.lock().clone().unwrap_or_default(),
        };
        let fps = self.config.read().target_fps;
        let is_area = rec.area.is_some();
        let path = rec.path.clone();
        log::info!("[lastshot] stopping a recording of {} s", rec.started.elapsed().as_secs());
        let joined = match rec.thread.take() {
            None => Ok(Ok(RecEnd::default())),
            Some(t) => match join_value_within(t, wait) {
                Ok(r) => r,
                Err(t) => {
                    if is_area {
                        self.shared.area.request(None);
                    }
                    let seconds = rec.written_hns.load(Ordering::Relaxed) as f32 / HNS_PER_SECOND as f32;
                    log::error!(
                        "[lastshot] stopping the recording: its thread did not end within {} s ({}); it finishes in the background",
                        wait.as_secs(),
                        path.display()
                    );
                    let p = path.clone();
                    let spawned = std::thread::Builder::new().name("lastshot-rec-late".into()).spawn(move || {
                        let r = finish_write(&p, &header, fps, t.join(), t0);
                        log::info!("[lastshot] the stalled recording {} ended: {}", p.display(), if r.is_ok() { "saved" } else { "failed" });
                        if let Some(cb) = late {
                            cb(r);
                        }
                    });
                    if let Err(e) = spawned {
                        log::error!("[lastshot] could not wait for the stalled recording: {e}");
                    }
                    return Err(RecorderError::Stalled { path: path.to_string_lossy().to_string(), seconds });
                }
            },
        };
        if is_area {
            // The area's encoder goes with its recording.
            self.shared.area.request(None);
        }
        let took = rec.started.elapsed();
        finish_write(&path, &header, fps, joined, t0).map(|mut w| {
            self.check_recording_sound(&mut w, took);
            w
        })
    }

    /// A finished screen recording checks its sound the way a replay clip
    /// does (a mic lost or muted, PC sound missing), from the same samples.
    fn check_recording_sound(&self, w: &mut ClipWriteResult, took: Duration) {
        let Some(clock) = self.clock.lock().clone() else { return };
        let cfg = self.config.read().clone();
        let to = clock.now_hns();
        let from = to - (took.as_millis() as i64) * (HNS_PER_SECOND / 1000);
        let wanted = crate::media::selfcheck::Wanted { pc: cfg.capture_system_audio, mic: cfg.capture_microphone };
        let check = crate::media::selfcheck::check_now(from, to, wanted, w.has_audio).sound_part();
        log::info!("[lastshot] recording saved: {}; {}", w.file_name, check.log_words());
        w.warning = check.message("");
        w.warning_failure = check.is_failure();
        w.sound_badge = check.badge().map(str::to_string);
    }

    /// Where a replay of `cfg` keeps its history: a disk part (and the bytes
    /// its memory head may hold) when the plan says so and a folder takes
    /// it, else None (memory only). The reason is kept for Settings.
    fn disk_part(&self, cfg: &RecorderConfig) -> Option<(crate::media::disk_ring::DiskTier, u64)> {
        use crate::media::disk_ring::{default_dir, plan, DiskTier};
        let ceiling = ring_ceiling_mb() as u64 * 1024 * 1024;
        // Lastshot's local folder first, then the clips' drive.
        let candidates = [default_dir(), cfg.output_dir.join(".lastshot-replay")];
        let mut last = None;
        for dir in candidates {
            let probe = dir.ancestors().find(|a| a.exists()).map(Path::to_path_buf).unwrap_or_else(|| dir.clone());
            let free = free_space_within(&probe, Duration::from_millis(800));
            let p = plan(&cfg.replay_store, cfg.buffer_seconds, cfg.bitrate_kbps, cfg.audio_kbps, ceiling, free);
            if !p.disk {
                // Memory by choice or by length: no other folder changes that.
                let by_space = p.why.contains("free") || p.why.contains("cannot");
                last = Some(p);
                if by_space {
                    continue;
                }
                break;
            }
            match DiskTier::open(dir.clone()) {
                Ok(t) => {
                    #[cfg(windows)]
                    if dir.ends_with(".lastshot-replay") {
                        hide_folder(&dir);
                    }
                    let note = format!("{} ({})", p.why, dir.display());
                    log::info!("[lastshot] replay: {note}");
                    *self.store_note.lock() = Some(note);
                    return Some((t, p.ram_bytes));
                }
                Err(e) => {
                    log::warn!("[lastshot] replay: the disk folder {} can't be used ({e})", dir.display());
                    last = Some(crate::media::disk_ring::Plan { disk: false, ram_bytes: p.ram_bytes, why: format!("the replay folder can't be used ({e}): memory only") });
                }
            }
        }
        let why = last.map(|p| p.why).unwrap_or_else(|| "memory".into());
        if why != "fits in memory" {
            log::info!("[lastshot] replay: {why}");
        }
        *self.store_note.lock() = Some(why);
        None
    }

    pub fn set_buffer_seconds(&self, seconds: u32) {
        let seconds = seconds.clamp(5, crate::settings::MAX_BUFFER_SECONDS);
        let cfg = {
            let mut cfg = self.config.write();
            cfg.buffer_seconds = seconds;
            cfg.clone()
        };
        self.replan(&cfg);
    }

    /// "auto" / "memory" / "disk" changed: a running replay that now needs
    /// its disk part gets it at once; one that no longer does keeps it until
    /// it restarts (dropping it would cut what the replay holds).
    pub fn set_replay_store(&self, store: &str) {
        let cfg = {
            let mut cfg = self.config.write();
            cfg.replay_store = store.to_string();
            cfg.clone()
        };
        self.replan(&cfg);
    }

    /// Follows a new length or store setting live: adds the disk part when
    /// it became needed, then sets the window and the memory ceiling.
    fn replan(&self, cfg: &RecorderConfig) {
        let has_disk = self.shared.ring.lock().has_disk();
        let tier = if !has_disk && self.is_running() { self.disk_part(cfg) } else { None };
        let mut ring = self.shared.ring.lock();
        if let Some((t, _)) = tier {
            if !ring.has_disk() {
                ring.set_disk(Some(t));
            }
        }
        // The byte ceiling is derived from (window, bitrate); pass the live
        // bitrate so raising the duration actually extends the buffer.
        ring.set_window(cfg.buffer_seconds, cfg.bitrate_kbps);
    }

    /// Lets the running engine follow a folder change without a full restart.
    pub fn set_output_dir(&self, dir: PathBuf) {
        self.config.write().output_dir = dir;
    }

    /// Routes Alt+C flushes into `output_dir/<sub>/` (per-game folders). The
    /// commands layer recomputes this on every save, so it can never go stale.
    pub fn set_clip_app(&self, app: Option<String>) {
        self.config.write().clip_app = app;
    }

    pub fn set_output_subfolder(&self, sub: Option<String>) {
        self.config.write().output_subfolder = sub;
    }

    /// Privacy mode: when `gate` turns on (no game focused), the ring history
    /// is dropped and the capture thread stops feeding the encoder, so the
    /// buffer can never hold desktop footage. Turning it off resumes capture
    /// from a clean slate (next frame is forced to a key frame).
    pub fn set_privacy_gate(&self, gate: bool) {
        // The gate is stored BEFORE the clear (SharedState::set_gate): once
        // the capture thread sees it, it stops feeding the encoder, so
        // nothing can be pushed after the clear. The resource guard's pause
        // and a memory pause hold the gate too.
        self.shared.set_gate(GATE_PRIVACY, gate);
    }

    /// Live mix balance (0-100 each). The audio thread picks the new gains up
    /// on its next loop — no engine restart needed.
    pub fn set_audio_volumes(&self, game: u32, mic: u32) {
        self.game_gain.store(game.min(100) * 10, Ordering::Release);
        self.mic_gain.store(mic.min(100) * 10, Ordering::Release);
    }

    /// Selects a specific microphone device live, or None to follow system default.
    pub fn set_mic_device(&self, device_id: Option<String>) {
        *self.mic_device.write() = device_id;
    }

    pub fn simulate_device_loss(&self) {
        self.shared.force_device_reset.store(true, Ordering::Release);
    }

    /// Picks a file name that does not collide with an existing clip.
    ///
    /// The base name has one-second resolution, so two saves inside the same
    /// second (a double Alt+C, or a UI save racing the hotkey) resolved to the
    /// same path and the second mux silently overwrote the first. The suffix
    /// keeps the human-readable timestamp and only disambiguates on collision.
    fn unique_clip_path(out_dir: &Path, stem: &str) -> PathBuf {
        let mut candidate = out_dir.join(format!("{stem}.mp4"));
        let mut n = 2u32;
        while candidate.exists() {
            candidate = out_dir.join(format!("{stem}_{n}.mp4"));
            n += 1;
        }
        candidate
    }

    /// The Alt+C path. Target: < 50 ms wall clock for a 60 s 1080p60 buffer.
    ///
    /// Every failure path restores the previous engine state and removes the
    /// partial file. Leaving the engine in `Flushing` used to be permanent: the
    /// deck then showed "Saving clip to disk…" forever with the Save button
    /// disabled, and the only way out was a restart that dropped the buffer.
    ///
    /// The flush is serialised here rather than at the call sites, so the deck
    /// button, Alt+C, the tray menu and auto-save can never mux concurrently.
    pub fn flush_to_disk(&self, max_seconds: Option<f32>) -> RResult<ClipWriteResult> {
        let pressed = Instant::now();
        let _guard = match self.flush_lock.try_lock() {
            Some(g) => g,
            None => {
                // A second press while a Save runs (300 ms later is the
                // common case) is the same moment when that save holds at
                // least as much as this press asks for: wait for it and say
                // so (R-026). A longer ask (the whole buffer during a 30 s
                // auto-save) runs its own save right after.
                let g = self
                    .flush_lock
                    .try_lock_for(Duration::from_secs(30))
                    .ok_or_else(|| RecorderError::Other("The last Save is still being written. Try again in a moment.".into()))?;
                if let Some(last) = self.last_flush.lock().clone() {
                    if last.at >= pressed && covers(last.max_seconds, max_seconds) {
                        return Err(RecorderError::SameMoment(last.file_name));
                    }
                }
                g
            }
        };
        self.flush_locked(max_seconds)
    }

    /// A Save that never waits for another one (the background watcher's
    /// auto-save: its loop must not stall behind a manual Save).
    pub fn flush_to_disk_now(&self, max_seconds: Option<f32>) -> RResult<ClipWriteResult> {
        let Some(_guard) = self.flush_lock.try_lock() else {
            return Err(RecorderError::Other("Save replay already in progress".into()));
        };
        self.flush_locked(max_seconds)
    }

    fn flush_locked(&self, max_seconds: Option<f32>) -> RResult<ClipWriteResult> {
        let r = self.flush_to_disk_inner(max_seconds);
        if let Ok(w) = r.as_ref() {
            *self.last_flush.lock() = Some(LastFlush { at: Instant::now(), file_name: w.file_name.clone(), max_seconds });
        }
        r
    }

    fn flush_to_disk_inner(&self, max_seconds: Option<f32>) -> RResult<ClipWriteResult> {
        // A restart that failed still lets the user save what the replay held.
        if !self.is_running() && !self.holds_history() {
            return Err(RecorderError::NotRunning);
        }
        let t0 = Instant::now();
        let cfg = self.config.read().clone();

        // --- critical section: pointer-copy snapshot only ---------------
        let parts = {
            let ring = self.shared.ring.lock();
            if ring.video_frames() == 0 {
                return Err(RecorderError::EmptyBuffer);
            }
            ring.snapshot_parts(max_seconds)
        };
        // ----------------------------------------------------------------

        let latest = self.video_format.lock().clone();
        let newest_gen = parts.last().map(|p| p.0);
        let mut parts: Vec<(VideoFormatHeader, Vec<Held>, Vec<Held>)> = parts
            .into_iter()
            .filter_map(|(g, v, a)| {
                let h = self.shared.format_of(g).or_else(|| if Some(g) == newest_gen { latest.clone() } else { None });
                if h.is_none() {
                    log::warn!("[lastshot] save: {} frames of an older stream have no header and are left out", v.len());
                }
                h.map(|h| (h, v, a))
            })
            .collect();
        keep_long_parts(&mut parts);
        let Some((header, video, audio)) = parts.pop() else {
            return Err(RecorderError::Other("encoder header not ready yet".into()));
        };
        let earlier_parts = parts;

        let prev_state = *self.shared.state.read();
        self.shared.set_state(EngineState::Flushing);

        let out_dir = match &cfg.output_subfolder {
            Some(sub) => cfg.output_dir.join(sub),
            None => cfg.output_dir.clone(),
        };
        let stem = crate::appname::file_stem(cfg.clip_app.as_deref().unwrap_or("Desktop"), None, chrono::Local::now());
        // Everything that can fail runs inside this closure so the state is
        // restored on *every* exit path, not just the happy one.
        // Real save times for the perf log: the main clip's mux, and its
        // commit (closing the file and the rename that makes it visible; a
        // replay save does not force the data to the disk).
        let mut mux_ms = 0f32;
        let mut commit_ms = 0f32;
        let written = (|| -> RResult<(PathBuf, String)> {
            std::fs::create_dir_all(&out_dir).map_err(|e| RecorderError::folder(e, &out_dir))?;
            // R-016: a clip that cannot fit is refused at once, with the
            // reason; the replay still holds it for a Save after a clean-up.
            let need = std::iter::once((&video, &audio))
                .chain(earlier_parts.iter().map(|(_, v, a)| (v, a)))
                .map(|(v, a)| v.iter().chain(a.iter()).map(|p| p.len() as u64).sum::<u64>())
                .sum::<u64>()
                + SAVE_MARGIN_BYTES;
            if let Some(free) = free_space_within(&out_dir, Duration::from_millis(1500)) {
                if free < need {
                    return Err(RecorderError::Other(format!(
                        "Not saved: the drive has {} free and this clip needs about {}. Free some space and press Save again: the replay still holds it.",
                        gb(free),
                        gb(need)
                    )));
                }
            }
            let t_clip = Instant::now();
            let path = write_new_clip(&out_dir, &stem, |p| {
                let t_mux = Instant::now();
                let r = mux_packets_to_mp4(p, &header, &video, &audio);
                mux_ms = t_mux.elapsed().as_secs_f32() * 1000.0;
                r
            })?;
            commit_ms = (t_clip.elapsed().as_secs_f32() * 1000.0 - mux_ms).max(0.0);
            let file_name = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| format!("{stem}.mp4"));
            Ok((path, file_name))
        })();
        // The stream(s) from before a restart, each its own clip. The newest
        // one is saved first and stands on its own if one of these fails.
        let mut earlier: Vec<ClipWriteResult> = Vec::new();
        if written.is_ok() {
            let n = earlier_parts.len();
            for (i, (h, v, a)) in earlier_parts.iter().enumerate() {
                let s = if n == 1 { format!("{stem} (earlier)") } else { format!("{stem} (earlier {})", i + 1) };
                match write_new_clip(&out_dir, &s, |p| mux_packets_to_mp4(p, h, v, a)) {
                    Ok(p) => earlier.push(ClipWriteResult {
                        path: p.to_string_lossy().to_string(),
                        file_name: p.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default(),
                        duration_seconds: span_hns(v) as f32 / HNS_PER_SECOND as f32,
                        size_bytes: std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0),
                        flush_ms: 0.0,
                        width: h.width,
                        height: h.height,
                        fps: if h.fps_den > 0 { h.fps_num / h.fps_den } else { cfg.target_fps },
                        has_audio: !a.is_empty(),
                        marks: crate::marks::for_span(
                            v.first().map(|p| p.pts_hns()).unwrap_or(0),
                            v.first().map(|p| p.pts_hns()).unwrap_or(0) + span_hns(v),
                        ),
                        ..Default::default()
                    }),
                    Err(e) => log::warn!("[lastshot] save: the part from before the restart could not be written: {e}"),
                }
            }
        }

        self.shared.set_state(prev_state);

        let (path, file_name) = written?;
        let duration_hns = span_hns(&video);
        let first_pts = earlier_parts.first().and_then(|(_, v, _)| v.first()).or(video.first()).map(|p| p.pts_hns());
        if let Some(first) = first_pts {
            self.shared.last_save_start_hns.store(first, Ordering::Relaxed);
        }
        let has_audio = !audio.is_empty();
        let size_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);

        // The clip checks itself (black or frozen picture, no sound) from
        // samples the engine took anyway; every save is logged with it.
        let method = self.shared.capture_method.read().clone();
        let (from, to) = (video.first().map(|p| p.pts_hns()).unwrap_or(0), video.last().map(|p| p.pts_hns()).unwrap_or(0));
        let wanted = crate::media::selfcheck::Wanted { pc: cfg.capture_system_audio, mic: cfg.capture_microphone };
        let check = crate::media::selfcheck::check_now(from, to, wanted, has_audio);
        let warning = check.message(&method);
        let from_disk = video.iter().filter(|p| p.on_disk()).count();
        let line = format!(
            "[lastshot] clip saved: {} ({:.1} s, {}x{}, {:.1} MB, {} video frames{}, {} sound frames) via {}; {}",
            file_name,
            duration_hns as f32 / HNS_PER_SECOND as f32,
            header.width,
            header.height,
            size_bytes as f32 / 1_048_576.0,
            video.len(),
            if from_disk > 0 { format!(" ({from_disk} read back from disk)") } else { String::new() },
            audio.len(),
            method,
            check.log_words()
        );
        if check.is_ok() {
            log::info!("{line}");
        } else {
            log::warn!("{line}");
        }

        let flush_ms = t0.elapsed().as_secs_f32() * 1000.0;
        crate::perf::note_save(flush_ms, Some(mux_ms), Some(commit_ms));
        Ok(ClipWriteResult {
            path: path.to_string_lossy().to_string(),
            file_name,
            duration_seconds: duration_hns as f32 / HNS_PER_SECOND as f32,
            size_bytes,
            flush_ms,
            width: header.width,
            height: header.height,
            fps: cfg.target_fps,
            has_audio,
            warning,
            warning_failure: check.is_failure(),
            sound_badge: check.badge().map(str::to_string),
            earlier,
            marks: crate::marks::for_span(from, from + duration_hns),
        })
    }
}

/// The last Save that worked.
#[derive(Clone, Debug)]
struct LastFlush {
    at: Instant,
    file_name: String,
    /// What it was asked for (None = the whole buffer).
    max_seconds: Option<f32>,
}

/// A Save of `done` seconds (None = all) holds what a press for `want` asks.
fn covers(done: Option<f32>, want: Option<f32>) -> bool {
    match (done, want) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(d), Some(w)) => d + 0.01 >= w,
    }
}

/// Room kept on top of a Save's own size (the index, the file system).
const SAVE_MARGIN_BYTES: u64 = 16 * 1024 * 1024;

/// Length of a run of video packets, 100 ns units.
fn span_hns(video: &[Held]) -> i64 {
    match (video.first(), video.last()) {
        (Some(a), Some(b)) => (b.pts_hns() + b.duration_hns() - a.pts_hns()).max(0),
        _ => 0,
    }
}

/// Of a Save's parts (one per stream), a stream that only just started (under
/// a second) is not a clip of its own when there is a longer one.
fn keep_long_parts<H>(parts: &mut Vec<(H, Vec<Held>, Vec<Held>)>) {
    if parts.len() < 2 {
        return;
    }
    let long: Vec<bool> = parts.iter().map(|(_, v, _)| span_hns(v) >= HNS_PER_SECOND).collect();
    if long.iter().any(|&l| l) {
        let mut i = 0;
        parts.retain(|_| {
            i += 1;
            long[i - 1]
        });
    }
}

/// `name.mp4` -> `name.mp4.partial`: where a clip is written until it is whole.
pub fn partial_path(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(".partial");
    PathBuf::from(s)
}

/// Writes a new clip as `<stem>.mp4` in `dir` without ever overwriting a
/// file: `mux` writes `<name>.partial`, which is renamed to a free name only
/// when it is whole, so a kill or a crash mid-save leaves no `.mp4` that is
/// not a clip (R-009). A name taken in between gets the next number.
pub fn write_new_clip(dir: &Path, stem: &str, mux: impl FnOnce(&Path) -> RResult<()>) -> RResult<PathBuf> {
    let mut path = CaptureEngine::unique_clip_path(dir, stem);
    let partial = partial_path(&path);
    let _ = std::fs::remove_file(&partial);
    if let Err(e) = mux(&partial) {
        let _ = std::fs::remove_file(&partial);
        return Err(e);
    }
    for _ in 0..1000 {
        match rename_no_replace(&partial, &path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => path = CaptureEngine::unique_clip_path(dir, stem),
            Err(e) => {
                let _ = std::fs::remove_file(&partial);
                return Err(e.into());
            }
        }
    }
    let _ = std::fs::remove_file(&partial);
    Err(RecorderError::Other("no free file name for the clip".into()))
}

/// Renames `from` to `to`, failing with `AlreadyExists` instead of
/// replacing a file that is there (std's rename replaces on Windows).
pub fn rename_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};
        let w = |p: &Path| p.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let (a, b) = (w(from), w(to));
        match unsafe { MoveFileExW(PCWSTR(a.as_ptr()), PCWSTR(b.as_ptr()), MOVE_FILE_FLAGS(0)) } {
            Ok(()) => Ok(()),
            Err(e) => {
                // ERROR_FILE_EXISTS (80) / ERROR_ALREADY_EXISTS (183)
                let code = (e.code().0 as u32) & 0xFFFF;
                if code == 80 || code == 183 {
                    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, e.message()))
                } else {
                    Err(std::io::Error::from_raw_os_error(code as i32))
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        if to.exists() {
            return Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "the name is taken"));
        }
        std::fs::rename(from, to)
    }
}

/// Starts the capture thread (a seam for the spawn-failure test).
fn spawn_capture(f: impl FnOnce() + Send + 'static) -> std::io::Result<std::thread::JoinHandle<()>> {
    #[cfg(test)]
    if FAIL_CAPTURE_SPAWN.load(Ordering::Acquire) {
        return Err(std::io::Error::other("test: no thread"));
    }
    std::thread::Builder::new().name("lastshot-capture".into()).spawn(f)
}

#[cfg(test)]
static FAIL_CAPTURE_SPAWN: AtomicBool = AtomicBool::new(false);

/// Free space on the drive holding `dir`, but never waiting more than
/// `wait` for it: a stalled network share or a hung USB drive would freeze
/// the caller (the guard's supervisor, a recording's loop) inside
/// `GetDiskFreeSpaceExW` (R-014, R-015). On a timeout the last good value
/// for that folder comes back (None if there is none). Only one query per
/// folder runs at a time, so a dead drive leaves one waiting thread, not one
/// per call.
pub fn free_space_within(dir: &Path, wait: Duration) -> Option<u64> {
    use std::collections::HashMap;
    static LAST: Mutex<Option<HashMap<PathBuf, u64>>> = Mutex::new(None);
    static RUNNING: Mutex<Option<HashMap<PathBuf, ()>>> = Mutex::new(None);
    let cached = || LAST.lock().as_ref().and_then(|m| m.get(dir).copied());
    {
        let mut r = RUNNING.lock();
        let r = r.get_or_insert_with(HashMap::new);
        if r.contains_key(dir) {
            return cached();
        }
        r.insert(dir.to_path_buf(), ());
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let d = dir.to_path_buf();
    let spawned = std::thread::Builder::new().name("lastshot-free-space".into()).spawn(move || {
        let free = free_space(&d);
        if let Some(f) = free {
            LAST.lock().get_or_insert_with(HashMap::new).insert(d.clone(), f);
        }
        if let Some(r) = RUNNING.lock().as_mut() {
            r.remove(&d);
        }
        let _ = tx.send(free);
    });
    if spawned.is_err() {
        if let Some(r) = RUNNING.lock().as_mut() {
            r.remove(dir);
        }
        return free_space(dir);
    }
    match rx.recv_timeout(wait) {
        Ok(free) => free,
        Err(_) => {
            log::warn!("[lastshot] the drive of {} did not answer a free-space query within {} ms", dir.display(), wait.as_millis());
            cached()
        }
    }
}

impl Default for CaptureEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for CaptureEngine {
    fn drop(&mut self) {
        if self.is_running() {
            self.stop();
        }
    }
}

// ===========================================================================
//                        WINDOWS IMPLEMENTATION
// ===========================================================================

#[cfg(all(windows, not(feature = "headless-sim")))]
mod win {
    use super::*;
    use crate::media::rebuild::{Backoff, Cause, EncoderMemory, COUNTERS, NO_PICTURE_NOTICE};
    use windows::core::{Interface, PWSTR};
    use windows::Win32::Foundation::{HMODULE, TRUE, E_UNEXPECTED};
    use windows::Win32::Graphics::Direct3D::{
        D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
    };
    use windows::Win32::Graphics::Direct3D11::*;
    use windows::Win32::Graphics::Dxgi::Common::*;
    use windows::Win32::Graphics::Dxgi::*;
    use windows::Win32::Media::MediaFoundation::*;
    use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL,
        THREAD_PRIORITY_NORMAL,
    };

    pub(super) fn hr(e: windows::core::Error) -> RecorderError {
        RecorderError::Win(crate::errors::explain_hresult(e.code().0 as u32, &e.message(), "start the capture"))
    }

    /// The four HRESULTs that mean "throw everything away and start over".
    pub(super) fn is_device_lost(e: &windows::core::Error) -> bool {
        let c = e.code();
        c == DXGI_ERROR_DEVICE_REMOVED
            || c == DXGI_ERROR_DEVICE_RESET
            || c == DXGI_ERROR_ACCESS_LOST
            || c == DXGI_ERROR_DEVICE_HUNG
            || c == DXGI_ERROR_DRIVER_INTERNAL_ERROR
            || c == E_UNEXPECTED
    }

    /// Windows' secure screen is showing (the lock screen, Ctrl+Alt+Del, an
    /// administrator prompt, the screen saver): no app can capture it, and
    /// desktop duplication answers "Access is denied" until it closes. That
    /// is a pause, never a reason to give up on duplication (it once
    /// switched a whole run to Graphics Capture, which then recorded black).
    pub(super) fn secure_desktop_active() -> bool {
        #[link(name = "user32")]
        extern "system" {
            fn OpenInputDesktop(flags: u32, inherit: i32, access: u32) -> isize;
            fn CloseDesktop(desktop: isize) -> i32;
            fn GetUserObjectInformationW(obj: isize, index: i32, info: *mut u16, len: u32, needed: *mut u32) -> i32;
        }
        const DESKTOP_READOBJECTS: u32 = 0x0001;
        const UOI_NAME: i32 = 2;
        unsafe {
            let h = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
            if h == 0 {
                // The input desktop can't even be opened: it is Winlogon's.
                return true;
            }
            let mut buf = [0u16; 64];
            let mut needed = 0u32;
            let ok = GetUserObjectInformationW(h, UOI_NAME, buf.as_mut_ptr(), (buf.len() * 2) as u32, &mut needed) != 0;
            CloseDesktop(h);
            if !ok {
                return false;
            }
            let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            !String::from_utf16_lossy(&buf[..n]).eq_ignore_ascii_case("Default")
        }
    }

    /// The size Windows keeps for this monitor's desktop (the registry mode),
    /// which a game's temporary full-screen mode does not change.
    pub(super) fn desktop_size(monitor: windows::Win32::Graphics::Gdi::HMONITOR) -> Option<(u32, u32)> {
        use windows::Win32::Graphics::Gdi::{EnumDisplaySettingsW, GetMonitorInfoW, DEVMODEW, ENUM_REGISTRY_SETTINGS, MONITORINFO, MONITORINFOEXW};
        unsafe {
            let mut mi = MONITORINFOEXW::default();
            mi.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
            if !GetMonitorInfoW(monitor, &mut mi as *mut MONITORINFOEXW as *mut MONITORINFO).as_bool() {
                return None;
            }
            let mut dm = DEVMODEW { dmSize: std::mem::size_of::<DEVMODEW>() as u16, ..Default::default() };
            if !EnumDisplaySettingsW(windows::core::PCWSTR(mi.szDevice.as_ptr()), ENUM_REGISTRY_SETTINGS, &mut dm).as_bool() {
                return None;
            }
            (dm.dmPelsWidth > 0 && dm.dmPelsHeight > 0).then_some((dm.dmPelsWidth, dm.dmPelsHeight))
        }
    }

    // ------------------------------------------------------- MF lifecycle
    pub(super) struct MfSession;

    impl MfSession {
        pub fn new() -> RResult<Self> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).map_err(hr)?;
            }
            Ok(Self)
        }
    }

    impl Drop for MfSession {
        fn drop(&mut self) {
            unsafe {
                let _ = MFShutdown();
                CoUninitialize();
            }
        }
    }

    // ------------------------------------------------- timer resolution
    pub(super) struct HighResTimerGuard;

    impl HighResTimerGuard {
        pub fn new() -> Self {
            unsafe {
                let _ = timeBeginPeriod(1);
            }
            Self
        }
    }

    impl Drop for HighResTimerGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = timeEndPeriod(1);
            }
        }
    }

    // ----------------------------------------------------- D3D11 + DXGI
    /// How the stack should get the monitor's picture.
    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    pub(super) enum ScreenMode {
        /// Desktop duplication only (fails if unavailable).
        Duplication,
        /// Desktop duplication, Graphics Capture when it is unsupported.
        DuplicationOrCapture,
        /// Graphics Capture of the monitor.
        Capture,
        /// No monitor picture (a window source captured on its own).
        None,
        /// Test copies: a made-up moving picture, nothing captured.
        Synthetic,
    }

    /// The made-up picture of a test copy: a box that moves across once a
    /// second and a white flash in the first tenth of every second (the test
    /// sound beeps then too, so A/V sync can be measured in the file).
    pub(super) struct Synth {
        tex: ID3D11Texture2D,
        rtv: ID3D11RenderTargetView,
        ctx1: Option<ID3D11DeviceContext1>,
        w: u32,
        h: u32,
    }

    impl Synth {
        unsafe fn new(device: &ID3D11Device, context: &ID3D11DeviceContext, w: u32, h: u32) -> RResult<Self> {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: w,
                Height: h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut tex = None;
            device.CreateTexture2D(&desc, None, Some(&mut tex)).map_err(hr)?;
            let tex = tex.ok_or_else(|| RecorderError::Other("no test texture".into()))?;
            let mut rtv = None;
            device.CreateRenderTargetView(&tex, None, Some(&mut rtv)).map_err(hr)?;
            let rtv = rtv.ok_or_else(|| RecorderError::Other("no test target".into()))?;
            Ok(Self { tex, rtv, ctx1: context.cast().ok(), w, h })
        }

        /// The picture at engine time `t_hns`.
        pub fn frame(&self, ctx: &ID3D11DeviceContext, t_hns: i64) -> ID3D11Texture2D {
            let frac = (t_hns.rem_euclid(HNS_PER_SECOND)) as f32 / HNS_PER_SECOND as f32;
            let bg = if frac < 0.1 { [1.0, 1.0, 1.0, 1.0] } else { [0.08, 0.10, 0.16, 1.0] };
            unsafe {
                ctx.ClearRenderTargetView(&self.rtv, &bg);
                if let Some(c1) = self.ctx1.as_ref() {
                    let size = (self.h / 4).max(2) as i32;
                    let x = (frac * (self.w as i32 - size).max(1) as f32) as i32;
                    let y = (self.h as i32 - size) / 2;
                    let rect = windows::Win32::Foundation::RECT { left: x, top: y, right: x + size, bottom: y + size };
                    c1.ClearView(&self.rtv, &[0.95, 0.35, 0.2, 1.0], Some(&[rect]));
                    // The viewer's frame-step bench (`LASTSHOT_SYNTH_CODE=1`): the engine time in ms as
                    // 24 big black/white blocks along the top, so a decoded frame says which one it is.
                    if synth_code() {
                        let ms = (t_hns / 10_000).max(0) as u32;
                        let bw = (self.w / 24).max(1) as i32;
                        let bh = (self.h / 12).max(2) as i32;
                        for bit in 0..24 {
                            let on = (ms >> (23 - bit)) & 1 == 1;
                            let r = windows::Win32::Foundation::RECT { left: bit * bw, top: 0, right: (bit + 1) * bw, bottom: bh };
                            let c = if on { [1.0, 1.0, 1.0, 1.0] } else { [0.0, 0.0, 0.0, 1.0] };
                            c1.ClearView(&self.rtv, &c, Some(&[r]));
                        }
                    }
                }
            }
            self.tex.clone()
        }
    }

    /// The bench's time code strip is drawn (tests only ask for it).
    fn synth_code() -> bool {
        static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *ON.get_or_init(|| std::env::var("LASTSHOT_SYNTH_CODE").ok().as_deref() == Some("1"))
    }

    /// Size of the test picture: `LASTSHOT_SYNTH_SIZE=WxH` (odd sizes too), 1280x720 otherwise.
    fn synth_size() -> (u32, u32) {
        std::env::var("LASTSHOT_SYNTH_SIZE")
            .ok()
            .and_then(|v| {
                let (w, h) = v.split_once(['x', 'X'])?;
                Some((w.trim().parse::<u32>().ok()?, h.trim().parse::<u32>().ok()?))
            })
            .filter(|&(w, h)| (16..=8192).contains(&w) && (16..=8192).contains(&h))
            .unwrap_or((1280, 720))
    }

    pub(super) struct GraphicsStack {
        pub device: ID3D11Device,
        pub context: ID3D11DeviceContext,
        pub duplication: Option<IDXGIOutputDuplication>,
        /// Graphics Capture of the monitor (fallback or chosen method).
        pub wgc: Option<crate::media::wincap::WindowCapture>,
        /// Copy of the newest Graphics Capture frame.
        pub wgc_tex: Option<crate::media::compositor::SourceTexture>,
        /// When Graphics Capture last delivered a new frame.
        pub wgc_new_at: Instant,
        /// The screen's output, to try desktop duplication again later.
        pub output: Option<IDXGIOutput1>,
        pub monitor: windows::Win32::Graphics::Gdi::HMONITOR,
        /// The monitor's place on the desktop.
        pub desktop: crate::media::winvis::IRect,
        pub adapter_name: String,
        pub vram_mb: u64,
        pub src_width: u32,
        pub src_height: u32,
        pub src_format: DXGI_FORMAT,
        /// Test copies: the made-up picture (nothing is captured).
        pub synth: Option<Synth>,
        /// The screen is on a software adapter (VM, remote session) and is
        /// captured with Graphics Capture on another GPU.
        pub cross_adapter: bool,
        /// The factory the screen was found with: when it is no longer
        /// current, the adapters or outputs changed (a screen plugged in or
        /// out, a GPU switch on a laptop).
        pub factory: Option<IDXGIFactory1>,
    }

    impl GraphicsStack {
        pub fn create(monitor_index: u32, mode: ScreenMode, cursor: bool) -> RResult<Self> {
            unsafe {
                let factory: IDXGIFactory1 = CreateDXGIFactory1().map_err(hr)?;
                if mode == ScreenMode::Synthetic {
                    return Self::build_synthetic(&factory);
                }
                let keep = |mut s: Self| {
                    s.factory = Some(factory.clone());
                    s
                };

                // Walk adapters/outputs to find the requested monitor. Index is
                // flattened across adapters (as in the monitor list) so a
                // 2-GPU laptop behaves sanely.
                let mut flat = 0u32;
                let mut adapter_idx = 0u32;
                loop {
                    let adapter: IDXGIAdapter1 = match factory.EnumAdapters1(adapter_idx) {
                        Ok(a) => a,
                        Err(_) => break,
                    };
                    let adesc = adapter.GetDesc1().map_err(hr)?;
                    let software = (adesc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0;

                    let mut output_idx = 0u32;
                    loop {
                        let output: IDXGIOutput = match adapter.EnumOutputs(output_idx) {
                            Ok(o) => o,
                            Err(_) => break,
                        };
                        if flat == monitor_index {
                            if !software {
                                return Self::build(&adapter, &adesc, &output, mode, cursor).map(keep);
                            }
                            // No graphics card drives this screen (a virtual
                            // machine, a remote session, the basic display
                            // driver): Graphics Capture on the first real GPU,
                            // which works across adapters.
                            return Self::build_cross(&factory, &output, mode, cursor).map(keep);
                        }
                        flat += 1;
                        output_idx += 1;
                    }
                    adapter_idx += 1;
                }
                Err(RecorderError::NoSuchMonitor(monitor_index))
            }
        }

        /// A screen on a software adapter, captured with Graphics Capture on
        /// the first hardware GPU (desktop duplication needs the screen's own).
        unsafe fn build_cross(factory: &IDXGIFactory1, output: &IDXGIOutput, mode: ScreenMode, cursor: bool) -> RResult<Self> {
            let mut i = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(i) {
                i += 1;
                let adesc = adapter.GetDesc1().map_err(hr)?;
                if (adesc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                    continue;
                }
                let mode = if mode == ScreenMode::None { ScreenMode::None } else { ScreenMode::Capture };
                log::warn!(
                    "[lastshot] no graphics card drives this screen (software adapter: virtual machine or remote session); Graphics Capture on {}",
                    adapter_name(&adesc)
                );
                let mut s = Self::build(&adapter, &adesc, output, mode, cursor)?;
                s.cross_adapter = true;
                return Ok(s);
            }
            Err(RecorderError::Other("No graphics card found: Lastshot needs one to record (only the basic display driver is there).".into()))
        }

        /// The first hardware GPU with a made-up picture: no monitor, no screen.
        unsafe fn build_synthetic(factory: &IDXGIFactory1) -> RResult<Self> {
            let mut i = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(i) {
                i += 1;
                let adesc = adapter.GetDesc1().map_err(hr)?;
                if (adesc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
                    continue;
                }
                let (device, context) = Self::make_device(&adapter)?;
                let (w, h) = synth_size();
                let synth = Synth::new(&device, &context, w, h)?;
                return Ok(Self {
                    src_width: w,
                    src_height: h,
                    src_format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    device,
                    context,
                    duplication: None,
                    wgc: None,
                    wgc_tex: None,
                    wgc_new_at: Instant::now(),
                    output: None,
                    monitor: windows::Win32::Graphics::Gdi::HMONITOR::default(),
                    desktop: crate::media::winvis::IRect { left: 0, top: 0, right: w as i32, bottom: h as i32 },
                    adapter_name: adapter_name(&adesc),
                    vram_mb: (adesc.DedicatedVideoMemory / (1024 * 1024)) as u64,
                    synth: Some(synth),
                    cross_adapter: false,
                    factory: None,
                });
            }
            Err(RecorderError::Other("no graphics card for the test picture".into()))
        }

        unsafe fn make_device(adapter: &IDXGIAdapter1) -> RResult<(ID3D11Device, ID3D11DeviceContext)> {
            let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            let mut level = D3D_FEATURE_LEVEL::default();
            D3D11CreateDevice(
                adapter,
                windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                Some(&mut level),
                Some(&mut context),
            )
            .map_err(hr)?;
            let device = device.ok_or_else(|| RecorderError::Other("no d3d11 device".into()))?;
            let context = context.ok_or_else(|| RecorderError::Other("no d3d11 context".into()))?;
            let mt: ID3D11Multithread = device.cast().map_err(hr)?;
            let _ = mt.SetMultithreadProtected(TRUE);
            if let Ok(dxgi_dev) = device.cast::<IDXGIDevice>() {
                let _ = dxgi_dev.SetGPUThreadPriority(-2);
            }
            Ok((device, context))
        }

        unsafe fn build(
            adapter: &IDXGIAdapter1,
            adesc: &DXGI_ADAPTER_DESC1,
            output: &IDXGIOutput,
            mode: ScreenMode,
            cursor: bool,
        ) -> RResult<Self> {
            let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            let mut level = D3D_FEATURE_LEVEL::default();

            D3D11CreateDevice(
                adapter,
                // Must be UNKNOWN when an adapter is supplied.
                windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                Some(&mut level),
                Some(&mut context),
            )
            .map_err(hr)?;

            let device = device.ok_or_else(|| RecorderError::Other("no d3d11 device".into()))?;
            let context = context.ok_or_else(|| RecorderError::Other("no d3d11 context".into()))?;

            // Desktop Duplication + MF both call into the device from several
            // threads; without this the driver will happily corrupt itself.
            let mt: ID3D11Multithread = device.cast().map_err(hr)?;
            let _ = mt.SetMultithreadProtected(TRUE);

            // Keep our GPU work behind the game's: a lower scheduling priority
            // for this device's work (drivers without support ignore it).
            if let Ok(dxgi_dev) = device.cast::<IDXGIDevice>() {
                let _ = dxgi_dev.SetGPUThreadPriority(-2);
            }

            let odesc = output.GetDesc().map_err(hr)?;
            let r = odesc.DesktopCoordinates;
            let desktop = crate::media::winvis::IRect { left: r.left, top: r.top, right: r.right, bottom: r.bottom };

            let mut duplication = None;
            let mut wgc = None;
            let (mut src_width, mut src_height, mut src_format) =
                (desktop.width() as u32, desktop.height() as u32, DXGI_FORMAT_B8G8R8A8_UNORM);
            let want_dup = matches!(mode, ScreenMode::Duplication | ScreenMode::DuplicationOrCapture);
            let mut use_wgc = mode == ScreenMode::Capture;
            let output1: Option<IDXGIOutput1> = output.cast().ok();
            if want_dup {
                let output1 = output1.clone().ok_or_else(|| RecorderError::Other("this screen's output has no duplication interface".into()))?;
                match output1.DuplicateOutput(&device) {
                    Ok(d) => {
                        let desc = d.GetDesc();
                        src_width = desc.ModeDesc.Width;
                        src_height = desc.ModeDesc.Height;
                        src_format = desc.ModeDesc.Format;
                        duplication = Some(d);
                    }
                    Err(e) if e.code() == DXGI_ERROR_UNSUPPORTED && mode == ScreenMode::DuplicationOrCapture => {
                        log::warn!("[lastshot] desktop duplication unsupported on this output; using Graphics Capture");
                        use_wgc = true;
                    }
                    Err(e) => {
                        return Err(if e.code() == DXGI_ERROR_UNSUPPORTED {
                            RecorderError::Other(
                                "Desktop Duplication is unavailable on this output (hybrid-GPU: run Lastshot on the GPU driving the display)".into(),
                            )
                        } else {
                            hr(e)
                        })
                    }
                }
            }
            if use_wgc {
                if !crate::media::wincap::supported() {
                    return Err(RecorderError::Other("screen capture is unavailable (needs Windows 10 1903 or newer)".into()));
                }
                let cap = crate::media::wincap::WindowCapture::for_monitor(&device, odesc.Monitor, cursor)
                    .map_err(RecorderError::Other)?;
                // The picture's own size (it differs from the desktop's
                // place while a game holds another mode).
                let (cw, ch) = cap.size();
                if cw > 0 && ch > 0 {
                    src_width = cw;
                    src_height = ch;
                }
                wgc = Some(cap);
                src_format = DXGI_FORMAT_B8G8R8A8_UNORM;
            }
            if src_format == DXGI_FORMAT_UNKNOWN {
                src_format = DXGI_FORMAT_B8G8R8A8_UNORM;
            }

            let adapter_name = adapter_name(adesc);

            let _ = adapter; // adapter kept alive through `device`

            Ok(Self {
                src_width,
                src_height,
                src_format,
                device,
                context,
                duplication,
                wgc,
                wgc_tex: None,
                wgc_new_at: Instant::now(),
                output: output1,
                monitor: odesc.Monitor,
                desktop,
                adapter_name,
                vram_mb: (adesc.DedicatedVideoMemory / (1024 * 1024)) as u64,
                synth: None,
                cross_adapter: false,
                factory: None,
            })
        }

        /// Plain-words name of the capture method in use.
        pub fn method_label(&self) -> &'static str {
            if self.synth.is_some() {
                "Test picture (nothing captured)"
            } else if self.duplication.is_some() {
                "Desktop duplication"
            } else if self.wgc.is_some() && self.cross_adapter {
                "Graphics Capture (screen on a software adapter)"
            } else if self.wgc.is_some() {
                "Graphics Capture"
            } else {
                "Window capture"
            }
        }

        /// Swaps desktop duplication for an already running Graphics Capture
        /// of the same monitor. The device, converter and encoder stay, so
        /// the replay buffer keeps its history.
        pub fn adopt_wgc(&mut self, cap: crate::media::wincap::WindowCapture) {
            self.duplication = None;
            self.wgc = Some(cap);
            self.wgc_tex = None;
        }

        /// The newest monitor picture from Graphics Capture (copied, so it
        /// stays valid), or the previous one when nothing changed.
        /// Also says whether a new frame came this time.
        pub fn wgc_frame(&mut self) -> (Option<ID3D11Texture2D>, bool) {
            let (wgc, slot, device, context) = (&mut self.wgc, &mut self.wgc_tex, &self.device, &self.context);
            let mut new = false;
            if let Some(c) = wgc.as_mut() {
                let fresh = c.with_latest(|t| {
                    let _ = crate::media::compositor::SourceTexture::update(slot, device, context, t);
                });
                if fresh.is_some() {
                    self.wgc_new_at = Instant::now();
                    new = true;
                }
            }
            (slot.as_ref().map(|s| s.tex.clone()), new)
        }

        /// The size of the newest Graphics Capture frame.
        pub fn wgc_frame_size(&self) -> Option<(u32, u32)> {
            self.wgc_tex.as_ref().map(|s| (s.width, s.height))
        }

        /// Starts the monitor's Graphics Capture session over (it stopped
        /// delivering frames, or delivers only black ones). The device,
        /// converter and encoder stay, so the replay keeps its history.
        pub fn restart_wgc(&mut self, cursor: bool) -> bool {
            if self.wgc.is_none() || self.monitor.is_invalid() {
                return false;
            }
            self.wgc = None;
            match crate::media::wincap::WindowCapture::for_monitor(&self.device, self.monitor, cursor) {
                Ok(c) => {
                    // The frame clock stays: only a real frame moves it, so
                    // the stale backoff can grow (round-1 review).
                    self.wgc = Some(c);
                    true
                }
                Err(e) => {
                    log::warn!("[lastshot] Graphics Capture could not start again: {e}");
                    false
                }
            }
        }

        /// Desktop duplication of this screen works (again): tried once and
        /// let go at once. Used while Automatic runs on Graphics Capture.
        /// Desktop duplication works on this screen again: a new one is set
        /// up and must hand over a real frame (and fail on none of up to
        /// three acquires), then it is let go. `DuplicateOutput` alone is no
        /// proof: in a VM it works and every frame after it fails
        /// (0x887A0001), which made Automatic flap (beta 1). Costs at most
        /// about 100 ms on the capture thread, and runs every 20 s at most.
        pub fn duplication_delivers(&self) -> bool {
            let Some(o) = self.output.as_ref() else { return false };
            let Ok(d) = (unsafe { o.DuplicateOutput(&self.device) }) else { return false };
            let mut frames = 0u32;
            for _ in 0..3 {
                let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
                let mut res: Option<IDXGIResource> = None;
                match unsafe { d.AcquireNextFrame(30, &mut info, &mut res) } {
                    Ok(()) => {
                        let _ = unsafe { d.ReleaseFrame() };
                        if res.is_some() {
                            frames += 1;
                        }
                    }
                    Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                        // Nothing changed: fine once a frame came.
                        if frames > 0 {
                            break;
                        }
                    }
                    Err(_) => return false,
                }
            }
            frames > 0
        }

        /// The screen's own name (DISPLAY1 and so on), which outlives a change
        /// of the monitor's number in the list.
        pub fn screen_name(&self) -> String {
            self.output
                .as_ref()
                .and_then(|o| unsafe { o.GetDesc() }.ok())
                .map(|d| {
                    let n = d.DeviceName.iter().position(|&c| c == 0).unwrap_or(d.DeviceName.len());
                    String::from_utf16_lossy(&d.DeviceName[..n])
                })
                .unwrap_or_default()
        }

        /// The factory no longer matches the PC's adapters and outputs.
        pub fn factory_stale(&self) -> bool {
            self.factory.as_ref().is_some_and(|f| !unsafe { f.IsCurrent() }.as_bool())
        }

        /// Takes a fresh factory (after a change that did not touch this screen).
        pub fn refresh_factory(&mut self) {
            if let Ok(f) = unsafe { CreateDXGIFactory1::<IDXGIFactory1>() } {
                self.factory = Some(f);
            }
        }

        /// Desktop duplication was lost (a mode switch, a game taking the
        /// screen): sets up a new one on the same device (R2). The device,
        /// the video processor and the encoder stay, so nothing is opened
        /// again and the replay's stream goes on. Returns the new picture's
        /// size and format; the caller rebuilds in full when they differ.
        pub fn reduplicate(&mut self) -> windows::core::Result<(u32, u32, DXGI_FORMAT)> {
            self.duplication = None;
            let o = self.output.clone().ok_or_else(|| windows::core::Error::from(DXGI_ERROR_UNSUPPORTED))?;
            let d = unsafe { o.DuplicateOutput(&self.device) }?;
            let desc = unsafe { d.GetDesc() };
            let fmt = if desc.ModeDesc.Format == DXGI_FORMAT_UNKNOWN { DXGI_FORMAT_B8G8R8A8_UNORM } else { desc.ModeDesc.Format };
            self.duplication = Some(d);
            Ok((desc.ModeDesc.Width, desc.ModeDesc.Height, fmt))
        }

        /// The graphics driver reset or the card went away (a TDR): this
        /// device is dead and everything on it must be made again.
        pub fn device_removed(&self) -> bool {
            unsafe { self.device.GetDeviceRemovedReason() }.is_err()
        }
    }

    fn adapter_name(adesc: &DXGI_ADAPTER_DESC1) -> String {
        String::from_utf16_lossy(
            &adesc.Description[..adesc.Description.iter().position(|&c| c == 0).unwrap_or(adesc.Description.len())],
        )
    }

    /// The flat DXGI output index of the monitor showing most of `hwnd`.
    pub(super) fn monitor_index_of_window(hwnd: i64) -> Option<u32> {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONULL};
        unsafe {
            let mon = MonitorFromWindow(HWND(hwnd as isize as *mut _), MONITOR_DEFAULTTONULL);
            if mon.is_invalid() {
                return None;
            }
            let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
            let mut flat = 0u32;
            let mut ai = 0u32;
            // Counted like GraphicsStack::create and the monitor list: every adapter.
            while let Ok(adapter) = factory.EnumAdapters1(ai) {
                let mut oi = 0u32;
                while let Ok(output) = adapter.EnumOutputs(oi) {
                    if output.GetDesc().map(|d| d.Monitor == mon).unwrap_or(false) {
                        return Some(flat);
                    }
                    flat += 1;
                    oi += 1;
                }
                ai += 1;
            }
            None
        }
    }

    // --------------------------------------------- BGRA ➜ NV12 on the GPU
    #[allow(dead_code)]
    pub(super) struct ColorConverter {
        vdevice: ID3D11VideoDevice,
        vcontext: ID3D11VideoContext,
        context: ID3D11DeviceContext,
        processor: ID3D11VideoProcessor,
        enumerator: ID3D11VideoProcessorEnumerator,
        pub(super) input_tex: ID3D11Texture2D,
        in_view: ID3D11VideoProcessorInputView,
        pub nv12: ID3D11Texture2D,
        out_view: ID3D11VideoProcessorOutputView,
        src_w: u32,
        src_h: u32,
        _dst_w: u32,
        _dst_h: u32,
    }

    impl ColorConverter {
        pub fn new(
            device: &ID3D11Device,
            context: &ID3D11DeviceContext,
            src_w: u32,
            src_h: u32,
            src_format: DXGI_FORMAT,
            dst_w: u32,
            dst_h: u32,
            fps: u32,
            performance_mode: bool,
        ) -> RResult<Self> {
            unsafe {
                let vdevice: ID3D11VideoDevice = device.cast().map_err(hr)?;
                let vcontext: ID3D11VideoContext = context.cast().map_err(hr)?;

                let content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                    InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                    InputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
                    InputWidth: src_w,
                    InputHeight: src_h,
                    OutputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
                    OutputWidth: dst_w,
                    OutputHeight: dst_h,
                    Usage: if performance_mode {
                        D3D11_VIDEO_USAGE_OPTIMAL_SPEED
                    } else {
                        D3D11_VIDEO_USAGE_PLAYBACK_NORMAL
                    },
                };

                let enumerator = vdevice
                    .CreateVideoProcessorEnumerator(&content_desc)
                    .map_err(hr)?;
                let processor = vdevice
                    .CreateVideoProcessor(&enumerator, 0)
                    .map_err(hr)?;

                // Game capture is full-range RGB going to limited-range NV12;
                // getting this wrong is the classic "washed out clip" bug.
                let in_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                    _bitfield: 0x0000_0001, // Usage = video processing, RGB_Range = full
                };
                let out_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                    _bitfield: 0x0000_0004, // YCbCr_Matrix = BT.709, nominal range 16-235
                };
                vcontext.VideoProcessorSetStreamColorSpace(&processor, 0, &in_cs);
                vcontext.VideoProcessorSetOutputColorSpace(&processor, &out_cs);
                vcontext.VideoProcessorSetStreamFrameFormat(
                    &processor,
                    0,
                    D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                );

                let input_desc = D3D11_TEXTURE2D_DESC {
                    Width: src_w,
                    Height: src_h,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: if src_format == DXGI_FORMAT_UNKNOWN {
                        DXGI_FORMAT_B8G8R8A8_UNORM
                    } else {
                        src_format
                    },
                    SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                    CPUAccessFlags: 0,
                    MiscFlags: 0,
                };
                let mut input_tex: Option<ID3D11Texture2D> = None;
                device
                    .CreateTexture2D(&input_desc, None, Some(&mut input_tex))
                    .map_err(hr)?;
                let input_tex =
                    input_tex.ok_or_else(|| RecorderError::Other("no input texture".into()))?;

                let ivd = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    FourCC: 0,
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                        Texture2D: D3D11_TEX2D_VPIV {
                            MipSlice: 0,
                            ArraySlice: 0,
                        },
                    },
                };
                let mut in_view: Option<ID3D11VideoProcessorInputView> = None;
                vdevice
                    .CreateVideoProcessorInputView(&input_tex, &enumerator, &ivd, Some(&mut in_view))
                    .map_err(hr)?;
                let in_view =
                    in_view.ok_or_else(|| RecorderError::Other("no vp input view".into()))?;

                let nv12_desc = D3D11_TEXTURE2D_DESC {
                    Width: dst_w,
                    Height: dst_h,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: DXGI_FORMAT_NV12,
                    SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                    CPUAccessFlags: 0,
                    MiscFlags: 0,
                };
                let mut nv12: Option<ID3D11Texture2D> = None;
                device
                    .CreateTexture2D(&nv12_desc, None, Some(&mut nv12))
                    .map_err(hr)?;
                let nv12 = nv12.ok_or_else(|| RecorderError::Other("no nv12 texture".into()))?;

                let ovd = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                        Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                    },
                };
                let mut out_view: Option<ID3D11VideoProcessorOutputView> = None;
                vdevice
                    .CreateVideoProcessorOutputView(&nv12, &enumerator, &ovd, Some(&mut out_view))
                    .map_err(hr)?;
                let out_view =
                    out_view.ok_or_else(|| RecorderError::Other("no vp output view".into()))?;

                Ok(Self {
                    vdevice,
                    vcontext,
                    context: context.clone(),
                    processor,
                    enumerator,
                    input_tex,
                    in_view,
                    nv12,
                    out_view,
                    src_w,
                    src_h,
                    _dst_w: dst_w,
                    _dst_h: dst_h,
                })
            }
        }

        /// One `VideoProcessorBlt` = colour convert + scale + (optional) crop.
        /// `overlay` draws onto the frame's copy before it is converted
        /// (the mouse pointer).
        pub fn convert_with(&self, src: &ID3D11Texture2D, overlay: impl FnOnce(&ID3D11Texture2D)) -> RResult<()> {
            self.compose(src, overlay);
            self.blt()
        }

        /// The first half of `convert_with`: the frame's copy with `overlay`
        /// drawn on it (see `input`), not converted yet.
        pub fn compose(&self, src: &ID3D11Texture2D, overlay: impl FnOnce(&ID3D11Texture2D)) {
            copy_fit(&self.context, &self.input_tex, src);
            overlay(&self.input_tex);
        }

        /// Converts the `src_w` x `src_h` part of `src` that starts at
        /// (`x`, `y`): an area cut out of a bigger picture on the GPU. What
        /// lies outside `src` stays as it was (black at first).
        pub fn convert_region(&self, src: &ID3D11Texture2D, x: u32, y: u32) -> RResult<()> {
            let mut d = D3D11_TEXTURE2D_DESC::default();
            unsafe {
                src.GetDesc(&mut d);
                let right = (x + self.src_w).min(d.Width);
                let bottom = (y + self.src_h).min(d.Height);
                if x < right && y < bottom {
                    let bx = D3D11_BOX { left: x, top: y, front: 0, right, bottom, back: 1 };
                    self.context.CopySubresourceRegion(&self.input_tex, 0, 0, 0, 0, src, 0, Some(&bx));
                }
            }
            self.blt()
        }

        fn blt(&self) -> RResult<()> {
            unsafe {
                let mut streams = [D3D11_VIDEO_PROCESSOR_STREAM {
                    Enable: TRUE,
                    OutputIndex: 0,
                    InputFrameOrField: 0,
                    PastFrames: 0,
                    FutureFrames: 0,
                    pInputSurface: std::mem::ManuallyDrop::new(Some(self.in_view.clone())),
                    ..Default::default()
                }];

                let result = self
                    .vcontext
                    .VideoProcessorBlt(&self.processor, &self.out_view, 0, &streams);

                let _ = std::mem::ManuallyDrop::take(&mut streams[0].pInputSurface);

                result.map_err(hr)
            }
        }
    }

    impl ColorConverter {
        /// The frame as it goes to the encoder (source size, with the
        /// pointer and layers drawn on it).
        pub fn input(&self) -> &ID3D11Texture2D {
            &self.input_tex
        }
    }

    /// CopyResource when the sizes match, otherwise the overlapping part
    /// (a capture that changed size mid-run must not make the copy fail).
    pub(super) fn copy_fit(ctx: &ID3D11DeviceContext, dst: &ID3D11Texture2D, src: &ID3D11Texture2D) {
        let (mut a, mut b) = (D3D11_TEXTURE2D_DESC::default(), D3D11_TEXTURE2D_DESC::default());
        unsafe {
            dst.GetDesc(&mut a);
            src.GetDesc(&mut b);
            if a.Width == b.Width && a.Height == b.Height {
                ctx.CopyResource(dst, src);
            } else if a.Format == b.Format {
                let bx = D3D11_BOX { left: 0, top: 0, front: 0, right: a.Width.min(b.Width), bottom: a.Height.min(b.Height), back: 1 };
                ctx.CopySubresourceRegion(dst, 0, 0, 0, 0, src, 0, Some(&bx));
            }
        }
    }

    // ------------------------------------------------ hardware H.264 MFT
    pub(super) struct HardwareEncoder {
        transform: IMFTransform,
        codec_api: Option<ICodecAPI>,
        /// The rate control it took (a bitrate change needs VBR or CBR).
        rate: RateControl,
        /// Counted in `HW_SESSIONS` while open.
        hardware: bool,
        /// Which encoder this is (to skip it if it stops taking frames).
        pub candidate: String,
        events: Option<IMFMediaEventGenerator>,
        _dxgi_manager: IMFDXGIDeviceManager,
        /// The activation that made it (a hardware encoder): shut down with it.
        act: Option<IMFActivate>,
        pub info: EncoderInfo,
        pub header: VideoFormatHeader,
        async_mode: bool,
        pending_input: u32,
        /// METransformHaveOutput events not yet answered with ProcessOutput.
        /// An async MFT must get exactly one ProcessOutput per event; calls
        /// without one fail (or, on some drivers, stall the next input).
        pending_output: u32,
        /// Encoders that don't hand out their own output samples (Windows'
        /// software H.264 encoder) write into this one; ProcessOutput without
        /// it fails with E_INVALIDARG, so nothing was ever encoded.
        out_sample: Option<(IMFSample, IMFMediaBuffer)>,
        width: u32,
        height: u32,
        fps: u32,
    }

    /// What the encoder is asked for (from the settings).
    #[derive(Clone, Debug)]
    pub(super) struct EncoderOpts {
        pub codec: Codec,
        pub bitrate_kbps: u32,
        pub rate_control: RateControl,
        pub cqp_level: u32,
        pub keyframe_seconds: f32,
        pub preset: EncoderPreset,
        pub backend: EncoderBackend,
        pub performance_mode: bool,
    }

    /// Hardware encoder sessions Lastshot holds right now (NVIDIA's consumer
    /// cards allow only a few at once, shared with every other app).
    static HW_SESSIONS: AtomicU32 = AtomicU32::new(0);

    /// Lets an encoder go for good. An asynchronous MFT (NVIDIA's, AMD's,
    /// Intel's) and its event queue hold each other: released without
    /// IMFShutdown::Shutdown it never goes away, and neither does its
    /// encode session. Every capture rebuild (a game going in and out of
    /// exclusive full screen rebuilds often) then kept one more session,
    /// until the card had none left and its encoder answered "the input type
    /// is not supported for D3D device" (0xC00D6D76) for the rest of the run,
    /// so the CPU encoded during the game.
    unsafe fn shut_down_mft(t: &IMFTransform, act: Option<&IMFActivate>) {
        let _ = t.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
        if let Ok(sd) = t.cast::<IMFShutdown>() {
            let _ = sd.Shutdown();
        }
        if let Some(a) = act {
            let _ = a.ShutdownObject();
        }
    }

    /// Shuts an encoder that failed to open down (it is not kept).
    struct OpenGuard {
        t: IMFTransform,
        act: Option<IMFActivate>,
        keep: bool,
    }

    impl Drop for OpenGuard {
        fn drop(&mut self) {
            if !self.keep {
                unsafe { shut_down_mft(&self.t, self.act.as_ref()) };
            }
        }
    }

    pub(crate) fn hardware_sessions() -> u32 {
        HW_SESSIONS.load(Ordering::Relaxed)
    }

    /// The output sample for an encoder that wants the caller to provide one
    /// (no MFT_OUTPUT_STREAM_PROVIDES_SAMPLES / CAN_PROVIDE_SAMPLES), sized
    /// for its largest access unit; None when the encoder hands out its own.
    unsafe fn own_output_sample(
        transform: &IMFTransform,
        width: u32,
        height: u32,
    ) -> RResult<Option<(IMFSample, IMFMediaBuffer)>> {
        let info = transform.GetOutputStreamInfo(0).map_err(hr)?;
        let provides = (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0) as u32;
        if info.dwFlags & provides != 0 {
            return Ok(None);
        }
        // A raw NV12 frame bounds any sane access unit when cbSize is 0.
        let size = info.cbSize.max(width * height * 3 / 2).max(64 * 1024);
        let buffer = MFCreateMemoryBuffer(size).map_err(hr)?;
        let sample = MFCreateSample().map_err(hr)?;
        sample.AddBuffer(&buffer).map_err(hr)?;
        Ok(Some((sample, buffer)))
    }

    /// One encoder that might be used.
    struct Candidate {
        /// None = the Microsoft software H.264 encoder.
        act: Option<IMFActivate>,
        name: String,
        codec: Codec,
        vendor: EncoderVendor,
        same_adapter: bool,
    }

    impl Candidate {
        fn key(&self) -> String {
            format!("{} / {}", self.name, self.codec.as_str())
        }
    }

    fn codec_subtype(c: Codec) -> windows::core::GUID {
        match c {
            Codec::H264 => MFVideoFormat_H264,
            Codec::Hevc => MFVideoFormat_HEVC,
            Codec::Av1 => MFVideoFormat_AV1,
        }
    }

    unsafe fn activate_name(act: &IMFActivate) -> String {
        let mut name = PWSTR::null();
        let mut len = 0u32;
        if act.GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut name, &mut len).is_ok() {
            let s = name.to_string().unwrap_or_default();
            windows::Win32::System::Com::CoTaskMemFree(Some(name.0 as *const std::ffi::c_void));
            s
        } else {
            "Hardware Encoder".to_string()
        }
    }

    /// Hardware encoders that make `codec` from NV12: (activate, name, adapter LUID).
    pub(super) unsafe fn hardware_encoders(codec: Codec) -> Vec<(IMFActivate, String, Option<u64>)> {
        let in_info = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_NV12 };
        let out_info = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: codec_subtype(codec) };
        let mut activates: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count: u32 = 0;
        let mut out = Vec::new();
        if MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
            Some(&in_info),
            Some(&out_info),
            &mut activates,
            &mut count,
        )
        .is_err()
        {
            return out;
        }
        if count > 0 && !activates.is_null() {
            let slice = std::slice::from_raw_parts(activates, count as usize);
            for act in slice.iter().flatten() {
                let luid = act.GetUINT64(&MFT_ENUM_ADAPTER_LUID).ok();
                out.push((act.clone(), activate_name(act), luid));
            }
        }
        if !activates.is_null() {
            windows::Win32::System::Com::CoTaskMemFree(Some(activates as *const std::ffi::c_void));
        }
        out
    }

    fn device_luid(device: &ID3D11Device) -> Option<u64> {
        unsafe {
            let dxgi: IDXGIDevice = device.cast().ok()?;
            let d = dxgi.GetAdapter().ok()?.GetDesc().ok()?;
            Some(((d.AdapterLuid.HighPart as u32 as u64) << 32) | d.AdapterLuid.LowPart as u64)
        }
    }

    fn backend_vendor(b: EncoderBackend) -> Option<EncoderVendor> {
        match b {
            EncoderBackend::Nvidia => Some(EncoderVendor::Nvenc),
            EncoderBackend::Amd => Some(EncoderVendor::AmdAmf),
            EncoderBackend::Intel => Some(EncoderVendor::IntelQsv),
            _ => None,
        }
    }

    /// The codecs to try, wanted one first. H.264 falls back to HEVC on the
    /// GPU before the CPU (super-wide screens are past H.264's 4096 limit).
    fn codec_chain(c: Codec) -> &'static [Codec] {
        match c {
            Codec::Av1 => &[Codec::Av1, Codec::Hevc, Codec::H264],
            Codec::Hevc => &[Codec::Hevc, Codec::H264],
            Codec::H264 => &[Codec::H264, Codec::Hevc],
        }
    }

    /// Every encoder worth trying, best first: per codec (wanted, then the
    /// fallbacks) the chosen vendor, then the GPU that draws the picture,
    /// then the others; the software H.264 encoder last (first when Software
    /// is chosen).
    unsafe fn candidates(device: &ID3D11Device, opts: &EncoderOpts) -> Vec<Candidate> {
        let luid = device_luid(device);
        let want = backend_vendor(opts.backend);
        let mut out = Vec::new();
        for &c in codec_chain(opts.codec) {
            let mut list: Vec<Candidate> = hardware_encoders(c)
                .into_iter()
                .map(|(act, name, l)| Candidate {
                    vendor: EncoderVendor::from_friendly_name(&name),
                    same_adapter: luid.is_some() && l == luid,
                    act: Some(act),
                    name,
                    codec: c,
                })
                .collect();
            list.sort_by_key(|k| (want.is_some_and(|v| k.vendor != v), !k.same_adapter));
            out.extend(list);
        }
        let sw = Candidate {
            act: None,
            name: "Microsoft H.264 Encoder MFT".into(),
            codec: Codec::H264,
            vendor: EncoderVendor::MediaFoundationSoftware,
            same_adapter: true,
        };
        if opts.backend == EncoderBackend::Software {
            out.insert(0, sw);
        } else {
            out.push(sw);
        }
        out
    }

    /// Why the encoder in use is not the one asked for, in plain words.
    fn fallback_notice(opts: &EncoderOpts, used: &Candidate, list: &[Candidate], _errors: &[String]) -> Option<String> {
        let used_hw = used.act.is_some();
        if used.codec != opts.codec {
            let why = if opts.codec == Codec::Av1 && !list.iter().any(|c| c.codec == Codec::Av1) {
                " (AV1 needs an NVIDIA RTX 40, AMD RX 7000 or Intel Arc graphics card)"
            } else {
                ""
            };
            return Some(format!(
                "{} isn't available on this PC{why}, so {} is used.",
                opts.codec.as_str(),
                used.codec.as_str()
            ));
        }
        if let Some(v) = backend_vendor(opts.backend) {
            if used.vendor != v {
                return Some(format!("No {} encoder could start, so {} is used.", v.label(), used.vendor.label()));
            }
        }
        if !used_hw && opts.backend != EncoderBackend::Software {
            return Some(if list.iter().any(|c| c.act.is_some()) {
                // B-10: it is tried again by itself, so no restart is needed.
                "The graphics card's encoder could not start (another app may be using all of it), so the CPU encodes for now. \
                 Lastshot tries the graphics card again when no game is in front and switches back by itself."
                    .to_string()
            } else {
                "No graphics card encoder was found, so the CPU encodes (slower).".to_string()
            });
        }
        // The same codec on another graphics card (the iGPU while the main
        // card's encoder is busy): said too, and tried back by itself (round 2).
        if used_hw {
            if let Some(best) = list.iter().find(|c| c.act.is_some() && c.codec == used.codec) {
                if best.key() != used.key() {
                    return Some(format!(
                        "The {} encoder could not start (another app may be using it), so the encoder on the other graphics card ({}) is used for now. \
                         Lastshot tries the first one again when no game is in front and switches back by itself.",
                        best.vendor.label(),
                        used.vendor.label()
                    ));
                }
            }
        }
        None
    }

    /// Rate control, key frames and the speed preset through ICodecAPI.
    /// Returns the rate control the encoder took (some have no CQP).
    unsafe fn apply_codec_api(api: &ICodecAPI, opts: &EncoderOpts, gop: u32) -> RateControl {
        let b = opts.bitrate_kbps.saturating_mul(1000);
        let try_mode = |m: RateControl| {
            let v = match m {
                RateControl::Cbr => eAVEncCommonRateControlMode_CBR.0 as u32,
                RateControl::Vbr => eAVEncCommonRateControlMode_PeakConstrainedVBR.0 as u32,
                RateControl::Cqp => eAVEncCommonRateControlMode_Quality.0 as u32,
            };
            set_codec_u32(api, &CODECAPI_AVEncCommonRateControlMode, v).is_ok()
        };
        let mut rc = opts.rate_control;
        if !try_mode(rc) {
            rc = [RateControl::Vbr, RateControl::Cbr].into_iter().find(|&m| m != rc && try_mode(m)).unwrap_or(rc);
        }
        match rc {
            RateControl::Cbr => {
                let _ = set_codec_u32(api, &CODECAPI_AVEncCommonMeanBitRate, b);
            }
            RateControl::Vbr => {
                let _ = set_codec_u32(api, &CODECAPI_AVEncCommonMeanBitRate, b);
                let _ = set_codec_u32(api, &CODECAPI_AVEncCommonMaxBitRate, b.saturating_mul(3) / 2);
            }
            RateControl::Cqp => {
                let qp = opts.cqp_level.clamp(1, 51);
                let _ = api.SetValue(&CODECAPI_AVEncVideoEncodeQP, &windows::core::VARIANT::from(qp as u64));
                // Encoders without a QP knob read this 0-100 quality.
                let _ = set_codec_u32(api, &CODECAPI_AVEncCommonQuality, ((51 - qp) * 100 / 50).min(100));
            }
        }
        let _ = set_codec_u32(api, &CODECAPI_AVEncCommonLowLatency, 1);
        let _ = set_codec_u32(api, &CODECAPI_AVEncMPVGOPSize, gop);
        let _ = set_codec_u32(api, &CODECAPI_AVEncVideoMaxNumRefFrame, 1);
        // No B-frames, ever: frames come out in display order (the replay
        // buffer and the file writer rely on it) and with no reorder delay.
        let _ = set_codec_u32(api, &CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        // 0 = best quality, 100 = fastest: the knob NVENC/AMF/QSV honour.
        let speed = match opts.preset {
            EncoderPreset::Auto if opts.performance_mode => Some(80),
            EncoderPreset::Auto => None,
            EncoderPreset::Speed => Some(85),
            EncoderPreset::Balanced => Some(50),
            EncoderPreset::Quality => Some(15),
        };
        if let Some(v) = speed {
            let _ = set_codec_u32(api, &CODECAPI_AVEncCommonQualityVsSpeed, v);
        }
        if opts.performance_mode && opts.preset == EncoderPreset::Auto && rc != RateControl::Cqp {
            let _ = set_codec_u32(api, &CODECAPI_AVEncCommonQuality, 55);
        }
        rc
    }

    impl HardwareEncoder {
        /// Opens the best encoder that works: the wanted codec and encoder
        /// first, then the fallbacks (another codec, another GPU, the CPU).
        /// An encoder that failed lately (`memory`: it refused to open, or
        /// opened and took no frames) is left out until it is due again, so
        /// a rebuild never opens it again while it keeps failing (R2 B-05);
        /// only when nothing else opens are those tried after all. The
        /// info's notice says why it is not the one asked for.
        pub fn create(
            device: &ID3D11Device,
            width: u32,
            height: u32,
            fps: u32,
            opts: &EncoderOpts,
            adapter_name: &str,
            vram_mb: u64,
            memory: &mut EncoderMemory,
        ) -> RResult<Self> {
            unsafe {
                let list = candidates(device, opts);
                Self::open_first(list, device, width, height, fps, opts, adapter_name, vram_mb, memory, true)
            }
        }

        /// For a tap's extra output (`media::tap`): only encoders of the
        /// asked codec (and only graphics card ones with `hardware_only`),
        /// so nothing the caller would refuse is opened; not counted in the
        /// replay's health counters.
        pub fn create_for_tap(
            device: &ID3D11Device,
            width: u32,
            height: u32,
            fps: u32,
            opts: &EncoderOpts,
            adapter_name: &str,
            vram_mb: u64,
            memory: &mut EncoderMemory,
            hardware_only: bool,
        ) -> RResult<Self> {
            unsafe {
                let list: Vec<Candidate> = candidates(device, opts)
                    .into_iter()
                    .filter(|c| c.codec == opts.codec && (!hardware_only || c.act.is_some()))
                    .collect();
                if list.is_empty() {
                    return Err(RecorderError::Other(if hardware_only {
                        format!("no graphics card encoder for {} was found (the CPU would have to encode next to the game)", opts.codec.as_str())
                    } else {
                        format!("no {} encoder was found", opts.codec.as_str())
                    }));
                }
                Self::open_first(list, device, width, height, fps, opts, adapter_name, vram_mb, memory, false)
            }
        }

        #[allow(clippy::too_many_arguments)]
        fn open_first(
            list: Vec<Candidate>,
            device: &ID3D11Device,
            width: u32,
            height: u32,
            fps: u32,
            opts: &EncoderOpts,
            adapter_name: &str,
            vram_mb: u64,
            memory: &mut EncoderMemory,
            count: bool,
        ) -> RResult<Self> {
            use crate::media::rebuild::{plain_open_error, COUNTERS};
            unsafe {
                let now = Instant::now();
                let mut errors: Vec<String> = Vec::new();
                let (fresh, skipped): (Vec<&Candidate>, Vec<&Candidate>) = list.iter().partition(|c| !memory.skip(&c.key(), now));
                if !skipped.is_empty() && count {
                    COUNTERS.encoder_skips.fetch_add(skipped.len() as u32, Ordering::Relaxed);
                    for c in &skipped {
                        errors.push(format!("{}: failed a moment ago, left alone for now", c.key()));
                    }
                }
                for cand in fresh.into_iter().chain(skipped) {
                    if cand.codec == Codec::H264 && width > 4096 {
                        errors.push(format!("{}: H.264 stops at 4096 pixels wide", cand.key()));
                        continue;
                    }
                    match Self::open(cand, device, width, height, fps, opts, adapter_name, vram_mb) {
                        Ok(mut enc) => {
                            if count {
                                COUNTERS.encoder_opens.fetch_add(1, Ordering::Relaxed);
                            }
                            memory.worked(&cand.key());
                            enc.info.notice = fallback_notice(opts, cand, &list, &errors);
                            // Said once per change, not on every rebuild.
                            if enc.info.notice != memory.last_notice {
                                if let Some(n) = enc.info.notice.as_ref() {
                                    log::warn!("[lastshot] encoder fallback: {n}");
                                }
                                memory.last_notice = enc.info.notice.clone();
                            }
                            // B-08: once per run, with the real reason.
                            if opts.performance_mode && cand.act.is_none() && !memory.said_software {
                                memory.said_software = true;
                                if list.iter().any(|c| c.act.is_some()) {
                                    log::warn!(
                                        "[lastshot] Game Mode: the CPU encodes because the graphics card's encoders did not start ({}); the encoder competes with the game for CPU until they are free again",
                                        errors.join("; ")
                                    );
                                } else {
                                    log::warn!("[lastshot] Game Mode: this PC has no graphics card encoder, so the CPU encodes");
                                }
                            }
                            return Ok(enc);
                        }
                        Err(e) => {
                            if count {
                                COUNTERS.encoder_open_failures.fetch_add(1, Ordering::Relaxed);
                            }
                            let text = format!("{e}");
                            log::warn!("[lastshot] encoder {} failed: {text}", cand.key());
                            memory.failed(&cand.key(), &plain_open_error(&text), now);
                            errors.push(format!("{}: {text}", cand.key()));
                        }
                    }
                }
                Err(if errors.is_empty() {
                    RecorderError::NoEncoder
                } else {
                    RecorderError::Other(crate::errors::tagged(
                        "No video encoder could start. Try again; if it keeps failing, update the graphics driver.",
                        crate::errors::Kind::Encoder,
                        &errors.join("; "),
                    ))
                })
            }
        }

        /// While a fallback runs and no game is in front: tries the
        /// encoders ahead of `current` that failed lately and are due for a
        /// quiet retry (opened and shut down again at once). Returns the one
        /// that works now; the caller sets the capture up again with it
        /// (R2 B-10). Never runs during a game: an open can stall a frame.
        pub fn probe_better(
            device: &ID3D11Device,
            width: u32,
            height: u32,
            fps: u32,
            opts: &EncoderOpts,
            adapter_name: &str,
            vram_mb: u64,
            memory: &mut EncoderMemory,
            current: &str,
        ) -> Option<String> {
            use crate::media::rebuild::{plain_open_error, COUNTERS};
            unsafe {
                let now = Instant::now();
                for cand in candidates(device, opts) {
                    let key = cand.key();
                    if key == current {
                        return None;
                    }
                    if !memory.knows(&key) || !memory.quiet_retry_due(&key, now) {
                        continue;
                    }
                    if cand.codec == Codec::H264 && width > 4096 {
                        continue;
                    }
                    match Self::open(&cand, device, width, height, fps, opts, adapter_name, vram_mb) {
                        Ok(enc) => {
                            drop(enc);
                            memory.worked(&key);
                            // A real session open (the NVENC session count needs it).
                            COUNTERS.encoder_opens.fetch_add(1, Ordering::Relaxed);
                            log::info!("[lastshot] {key} opens again; switching back to it");
                            return Some(key);
                        }
                        Err(e) => {
                            COUNTERS.encoder_open_failures.fetch_add(1, Ordering::Relaxed);
                            let text = format!("{e}");
                            log::info!("[lastshot] {key} still does not open ({text}); trying again later");
                            memory.failed(&key, &plain_open_error(&text), now);
                        }
                    }
                }
                None
            }
        }

        /// A new target bitrate for the running encoder, without opening it
        /// again (the resource guard's bitrate step). False when the
        /// encoder does not take it (constant quality, no ICodecAPI).
        pub fn set_bitrate(&self, kbps: u32) -> bool {
            let Some(api) = self.codec_api.as_ref() else { return false };
            if self.rate == RateControl::Cqp {
                return false;
            }
            let b = kbps.max(500).saturating_mul(1000);
            unsafe {
                let ok = set_codec_u32(api, &CODECAPI_AVEncCommonMeanBitRate, b).is_ok();
                if ok && self.rate == RateControl::Vbr {
                    let _ = set_codec_u32(api, &CODECAPI_AVEncCommonMaxBitRate, b.saturating_mul(3) / 2);
                }
                ok
            }
        }

        unsafe fn open(
            cand: &Candidate,
            device: &ID3D11Device,
            width: u32,
            height: u32,
            fps: u32,
            opts: &EncoderOpts,
            adapter_name: &str,
            vram_mb: u64,
        ) -> RResult<Self> {
            let codec = cand.codec;
            let subtype = codec_subtype(codec);
            let hardware = cand.act.is_some();
            let transform: IMFTransform = match cand.act.as_ref() {
                Some(act) => act.ActivateObject().map_err(hr)?,
                None => windows::Win32::System::Com::CoCreateInstance(
                    &CLSID_MSH264EncoderMFT,
                    None,
                    windows::Win32::System::Com::CLSCTX_INPROC_SERVER,
                )
                .map_err(|_| RecorderError::NoEncoder)?,
            };
            // Any failure below shuts it down again (never a leaked session).
            let mut guard = OpenGuard { t: transform.clone(), act: cand.act.clone(), keep: false };
            // The "CPU encodes in Game Mode" line is said once per run, with
            // its reason, by `create` (it was logged on every rebuild, B-08).

            // Async unlock + low latency BEFORE any type negotiation.
            let attrs = transform.GetAttributes().ok();
            let mut async_mode = false;
            if let Some(a) = attrs.as_ref() {
                if a.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) == 1 {
                    a.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1).map_err(hr)?;
                    async_mode = true;
                }
                let _ = a.SetUINT32(&MF_LOW_LATENCY, 1);
                let _ = a.SetUINT32(&MF_SA_D3D11_AWARE, 1);
            }

            // Bind our D3D11 device so the MFT reads the NV12 texture in
            // place (true zero-copy; no staging, no PCIe round trip).
            let mut reset_token = 0u32;
            let mut manager: Option<IMFDXGIDeviceManager> = None;
            MFCreateDXGIDeviceManager(&mut reset_token, &mut manager).map_err(hr)?;
            let manager = manager.ok_or_else(|| RecorderError::Other("no dxgi manager".into()))?;
            manager.ResetDevice(device, reset_token).map_err(hr)?;
            let bound = transform.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize);
            if hardware {
                bound.map_err(hr)?;
            }

            let gop = ((opts.keyframe_seconds.clamp(0.25, 10.0) * fps as f32).round() as u32).max(1);
            let codec_api = transform.cast::<ICodecAPI>().ok();
            // Some encoders take rate control only before the types are set,
            // others only after: set it at both points.
            if let Some(api) = codec_api.as_ref() {
                apply_codec_api(api, opts, gop);
            }

            // Output type first - that is the MFT contract.
            let out_type = MFCreateMediaType().map_err(hr)?;
            out_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(hr)?;
            out_type.SetGUID(&MF_MT_SUBTYPE, &subtype).map_err(hr)?;
            out_type.SetUINT32(&MF_MT_AVG_BITRATE, opts.bitrate_kbps.saturating_mul(1000)).map_err(hr)?;
            out_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(hr)?;
            set_attr_size(&out_type, &MF_MT_FRAME_SIZE, width, height)?;
            set_attr_ratio(&out_type, &MF_MT_FRAME_RATE, fps, 1)?;
            set_attr_ratio(&out_type, &MF_MT_PIXEL_ASPECT_RATIO, 1, 1)?;
            if codec == Codec::H264 {
                out_type
                    .SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32)
                    .map_err(hr)?;
            }
            let _ = out_type.SetUINT32(&MF_MT_MAX_KEYFRAME_SPACING, gop);
            // Level and BT.709 limited-range tags (the processor above makes
            // exactly that); an encoder that refuses them gets the plain type.
            let tagged_out = codec == Codec::H264;
            if tagged_out {
                crate::media::h264tags::set(&out_type, width, height, fps, opts.bitrate_kbps.saturating_mul(1000), Some(false));
            }
            if let Err(e) = transform.SetOutputType(0, &out_type, 0) {
                if !tagged_out {
                    return Err(hr(e));
                }
                crate::media::h264tags::clear(&out_type);
                transform.SetOutputType(0, &out_type, 0).map_err(hr)?;
            }

            // Input type: NV12 straight from the video processor.
            let in_type = MFCreateMediaType().map_err(hr)?;
            in_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(hr)?;
            in_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(hr)?;
            in_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(hr)?;
            set_attr_size(&in_type, &MF_MT_FRAME_SIZE, width, height)?;
            set_attr_ratio(&in_type, &MF_MT_FRAME_RATE, fps, 1)?;
            set_attr_ratio(&in_type, &MF_MT_PIXEL_ASPECT_RATIO, 1, 1)?;
            transform.SetInputType(0, &in_type, 0).map_err(hr)?;

            let rc = match codec_api.as_ref() {
                Some(api) => apply_codec_api(api, opts, gop),
                None => opts.rate_control,
            };

            let events: Option<IMFMediaEventGenerator> = if async_mode { transform.cast().ok() } else { None };

            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0).map_err(hr)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0).map_err(hr)?;

            // Parameter sets for the file writer (present after negotiation;
            // the writer also reads them from the first key frame).
            let negotiated = transform.GetOutputCurrentType(0).map_err(hr)?;
            let mut sequence_header = Vec::new();
            if let Ok(size) = negotiated.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER) {
                if size > 0 {
                    sequence_header.resize(size as usize, 0u8);
                    let _ = negotiated.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut sequence_header, None);
                }
            }

            let vendor = if hardware { cand.vendor } else { EncoderVendor::MediaFoundationSoftware };
            let quality = match rc {
                RateControl::Cqp => format!("CQP {}", opts.cqp_level.clamp(1, 51)),
                _ => format!("{} {} Mbit/s", rc.label(), (opts.bitrate_kbps as f32 / 1000.0 * 10.0).round() / 10.0),
            };
            let preset = match opts.preset {
                EncoderPreset::Auto if opts.performance_mode => ", speed preset (Game Mode)",
                EncoderPreset::Auto => "",
                EncoderPreset::Speed => ", speed preset",
                EncoderPreset::Balanced => ", balanced preset",
                EncoderPreset::Quality => ", quality preset",
            };
            let detail = format!("{quality}, key frame every {} s{preset}", gop as f32 / fps.max(1) as f32);
            let out_sample = own_output_sample(&transform, width, height)?;
            if hardware {
                HW_SESSIONS.fetch_add(1, Ordering::Relaxed);
            }
            guard.keep = true;
            Ok(Self {
                transform,
                codec_api,
                rate: rc,
                hardware,
                candidate: cand.key(),
                events,
                _dxgi_manager: manager,
                act: cand.act.clone(),
                info: EncoderInfo {
                    vendor,
                    friendly_name: cand.name.clone(),
                    codec: codec.as_str().to_string(),
                    hardware,
                    adapter_name: adapter_name.to_string(),
                    dedicated_vram_mb: vram_mb,
                    notice: None,
                    detail,
                },
                header: VideoFormatHeader {
                    width,
                    height,
                    fps_num: fps,
                    fps_den: 1,
                    bitrate: opts.bitrate_kbps.saturating_mul(1000),
                    profile: eAVEncH264VProfile_High.0 as u32,
                    codec: codec.header_id(),
                    sequence_header,
                },
                async_mode,
                pending_input: 0,
                pending_output: 0,
                out_sample,
                width,
                height,
                fps,
            })
        }

        /// Feeds one NV12 texture. `force_key` is used right after a device
        /// reset so the new generation always begins with an IDR.
        ///
        /// Returns `Ok(false)` when the encoder did not take the frame (it is
        /// saturated), so the caller can count it as dropped.
        pub fn submit(
            &mut self,
            texture: &ID3D11Texture2D,
            pts_hns: i64,
            duration_hns: i64,
            force_key: bool,
        ) -> RResult<bool> {
            // Up to half a frame for the encoder to ask for input.
            let wait = Duration::from_micros(500_000 / self.fps.max(1) as u64);
            self.submit_within(texture, pts_hns, duration_hns, force_key, wait)
        }

        /// `submit`, giving a busy encoder at most `wait` to ask for input
        /// (a second encoder on the capture thread must not use up the
        /// frame's time).
        pub fn submit_within(
            &mut self,
            texture: &ID3D11Texture2D,
            pts_hns: i64,
            duration_hns: i64,
            force_key: bool,
            wait: Duration,
        ) -> RResult<bool> {
            unsafe {
                if self.async_mode {
                    // Async MFTs must be driven by METransformNeedInput.
                    // Collect every event that is already queued, then, if the
                    // encoder has not asked for input yet, give it up to half a
                    // frame to do so. The old pump blocked for exactly one event
                    // and dropped the frame whenever that event happened to be
                    // METransformHaveOutput, which threw away about every other
                    // frame (60 fps settings gave ~29 fps clips).
                    self.pump_events()?;
                    if self.pending_input == 0 {
                        let deadline = Instant::now() + wait;
                        while self.pending_input == 0 && Instant::now() < deadline {
                            std::thread::sleep(Duration::from_millis(1));
                            self.pump_events()?;
                        }
                    }
                    if self.pending_input == 0 {
                        return Ok(false); // encoder is saturated; caller drops the frame
                    }
                    self.pending_input -= 1;
                }

                let buffer = MFCreateDXGISurfaceBuffer(
                    &ID3D11Texture2D::IID,
                    texture,
                    0,
                    false,
                )
                .map_err(hr)?;

                // 2D buffers report their length lazily; the MFT needs it set.
                if let Ok(b2d) = buffer.cast::<IMF2DBuffer>() {
                    if let Ok(len) = b2d.GetContiguousLength() {
                        let _ = buffer.SetCurrentLength(len);
                    }
                }

                let sample = MFCreateSample().map_err(hr)?;
                sample.AddBuffer(&buffer).map_err(hr)?;
                sample.SetSampleTime(pts_hns).map_err(hr)?;
                sample.SetSampleDuration(duration_hns).map_err(hr)?;
                if force_key {
                    let _ = sample.SetUINT32(&MFSampleExtension_CleanPoint, 1);
                    // The way most hardware encoders actually take the request.
                    if let Some(api) = self.codec_api.as_ref() {
                        let _ = set_codec_u32(api, &CODECAPI_AVEncVideoForceKeyFrame, 1);
                    }
                }

                match self.transform.ProcessInput(0, &sample, 0) {
                    Ok(()) => Ok(true),
                    Err(e) if e.code() == MF_E_NOTACCEPTING => Ok(false),
                    Err(e) => Err(hr(e)),
                }
            }
        }

        /// Drains every ready access unit into `sink`.
        pub fn drain(&mut self, mut sink: impl FnMut(&[u8], i64, i64, bool)) -> RResult<()> {
            unsafe {
                if self.async_mode {
                    self.pump_events()?;
                }

                loop {
                    if self.async_mode {
                        if self.pending_output == 0 {
                            return Ok(());
                        }
                        self.pending_output -= 1;
                    }
                    let mut status = 0u32;
                    let own = match self.out_sample.as_ref() {
                        Some((sample, buffer)) => {
                            // Reused: clear what the last access unit left.
                            let _ = sample.DeleteAllItems();
                            let _ = buffer.SetCurrentLength(0);
                            Some(sample.clone())
                        }
                        None => None,
                    };
                    let mut out = [MFT_OUTPUT_DATA_BUFFER {
                        dwStreamID: 0,
                        pSample: std::mem::ManuallyDrop::new(own),
                        dwStatus: 0,
                        pEvents: std::mem::ManuallyDrop::new(None),
                    }];

                    let result = self.transform.ProcessOutput(0, &mut out, &mut status);
                    // The caller owns any event collection the MFT hands back;
                    // windows-rs never drops `ManuallyDrop` fields on its own.
                    drop(std::mem::ManuallyDrop::take(&mut out[0].pEvents));
                    if result.is_err() {
                        drop(std::mem::ManuallyDrop::take(&mut out[0].pSample));
                    }
                    match result {
                        Ok(()) => {}
                        Err(e)
                            if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT
                                || e.code() == MF_E_TRANSFORM_STREAM_CHANGE =>
                        {
                            if e.code() == MF_E_TRANSFORM_STREAM_CHANGE {
                                self.renegotiate_output()?;
                                continue;
                            }
                            return Ok(());
                        }
                        Err(e) if e.code() == E_UNEXPECTED => {
                            // E_UNEXPECTED (0x8000FFFF) cleanly signals shutdown/device teardown
                            return Ok(());
                        }
                        Err(e) => return Err(hr(e)),
                    }

                    let sample = match std::mem::ManuallyDrop::take(&mut out[0].pSample) {
                        Some(s) => s,
                        None => return Ok(()),
                    };

                    let pts = sample.GetSampleTime().unwrap_or(0);
                    let dur = sample
                        .GetSampleDuration()
                        .unwrap_or(HNS_PER_SECOND / self.fps.max(1) as i64);
                    let keyframe = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) == 1;

                    let buffer = sample.ConvertToContiguousBuffer().map_err(hr)?;
                    let mut ptr: *mut u8 = std::ptr::null_mut();
                    let mut max_len = 0u32;
                    let mut cur_len = 0u32;
                    buffer
                        .Lock(&mut ptr, Some(&mut max_len), Some(&mut cur_len))
                        .map_err(hr)?;
                    let slice = std::slice::from_raw_parts(ptr, cur_len as usize);
                    sink(slice, pts, dur, keyframe);
                    let _ = buffer.Unlock();
                }
            }
        }

        /// Async MFT event pump. Never blocks: it takes every event that is
        /// already queued and counts each METransformNeedInput, so no input
        /// request is lost behind a METransformHaveOutput. Output itself is
        /// collected by `drain`, which loops `ProcessOutput` until empty.
        unsafe fn pump_events(&mut self) -> RResult<()> {
            let Some(gen) = self.events.clone() else {
                self.pending_input = 1;
                return Ok(());
            };

            let flags = MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS(MF_EVENT_FLAG_NO_WAIT.0);
            loop {
                let evt = match gen.GetEvent(flags) {
                    Ok(e) => e,
                    Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => return Ok(()),
                    Err(e) if e.code() == MF_E_MULTIPLE_SUBSCRIBERS => return Ok(()),
                    Err(e) => return Err(hr(e)),
                };
                let kind = evt.GetType().unwrap_or(0);
                match me_transform_need_input_or(kind) {
                    EventKind::NeedInput => self.pending_input += 1,
                    EventKind::HaveOutput => self.pending_output += 1,
                    _ => {}
                }
            }
        }

        unsafe fn renegotiate_output(&mut self) -> RResult<()> {
            let available = self.transform.GetOutputAvailableType(0, 0).map_err(hr)?;
            self.transform.SetOutputType(0, &available, 0).map_err(hr)?;
            self.out_sample = own_output_sample(&self.transform, self.width, self.height)?;
            if let Ok(size) = available.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER) {
                if size > 0 {
                    let mut hdr = vec![0u8; size as usize];
                    if available
                        .GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut hdr, None)
                        .is_ok()
                    {
                        self.header.sequence_header = hdr;
                    }
                }
            }
            Ok(())
        }

        pub fn flush(&mut self) {
            unsafe {
                let _ = self
                    .transform
                    .ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            }
        }

        pub fn dimensions(&self) -> (u32, u32) {
            (self.width, self.height)
        }
    }

    impl Drop for HardwareEncoder {
        fn drop(&mut self) {
            if self.hardware {
                HW_SESSIONS.fetch_sub(1, Ordering::Relaxed);
            }
            unsafe {
                let _ = self
                    .transform
                    .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
                let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
                let _ = self
                    .transform
                    .ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
                self.events = None;
                shut_down_mft(&self.transform, self.act.as_ref());
            }
        }
    }

    pub(super) enum EventKind {
        NeedInput,
        HaveOutput,
        DrainComplete,
        Other,
    }

    fn me_transform_need_input_or(kind: u32) -> EventKind {
        const NEED_INPUT: u32 = 601; // METransformNeedInput
        const HAVE_OUTPUT: u32 = 602; // METransformHaveOutput
        const DRAIN_COMPLETE: u32 = 603; // METransformDrainComplete
        match kind {
            NEED_INPUT => EventKind::NeedInput,
            HAVE_OUTPUT => EventKind::HaveOutput,
            DRAIN_COMPLETE => EventKind::DrainComplete,
            _ => EventKind::Other,
        }
    }

    // ------------------------------------------------------ MF attr helpers
    pub(super) fn set_attr_size(
        t: &IMFMediaType,
        key: &windows::core::GUID,
        w: u32,
        h: u32,
    ) -> RResult<()> {
        unsafe {
            t.SetUINT64(key, ((w as u64) << 32) | h as u64).map_err(hr)
        }
    }

    pub(super) fn set_attr_ratio(
        t: &IMFMediaType,
        key: &windows::core::GUID,
        num: u32,
        den: u32,
    ) -> RResult<()> {
        unsafe {
            t.SetUINT64(key, ((num as u64) << 32) | den as u64)
                .map_err(hr)
        }
    }

    unsafe fn set_codec_u32(
        api: &ICodecAPI,
        key: &windows::core::GUID,
        value: u32,
    ) -> windows::core::Result<()> {
        let v = windows::core::VARIANT::from(value);
        api.SetValue(key, &v)
    }

    pub(super) fn encoder_caps() -> EncoderCaps {
        let _session = MfSession::new().ok();
        let codecs = [Codec::H264, Codec::Hevc, Codec::Av1]
            .into_iter()
            .map(|c| CodecCaps {
                codec: c,
                hardware: unsafe { hardware_encoders(c) }.into_iter().map(|(_, n, _)| n).collect(),
                software: c == Codec::H264,
            })
            .collect();
        EncoderCaps { codecs, sessions: hardware_sessions() }
    }

    // -------------------------------------------------------------- misc
    pub(super) fn rss_bytes() -> u64 {
        unsafe {
            let mut pmc = PROCESS_MEMORY_COUNTERS::default();
            let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            if GetProcessMemoryInfo(GetCurrentProcess(), &mut pmc, size).is_ok() {
                pmc.WorkingSetSize as u64
            } else {
                0
            }
        }
    }

    pub(super) fn boost_thread(performance_mode: bool) {
        // In Game Mode the capture thread deliberately runs at NORMAL so it
        // cannot outrank the game's render thread. A missed duplicate frame is
        // harmless in a replay ring; a 1% low spike is not. With Game Mode off
        // we keep the old above-normal hint for reliability.
        let priority = if performance_mode {
            THREAD_PRIORITY_NORMAL
        } else {
            THREAD_PRIORITY_ABOVE_NORMAL
        };
        unsafe {
            let _ = SetThreadPriority(GetCurrentThread(), priority);
        }
    }

    // ----------------------------------------------- window / app source
    /// A window drawn, fitted, into a fixed canvas (windows can be resized;
    /// the encoder cannot). Captured either by cropping it out of the
    /// duplicated screen (never touches the app) or with Windows.Graphics.
    /// Capture (works while covered); Automatic picks per frame.
    pub(super) struct WindowSource {
        hwnd: windows::Win32::Foundation::HWND,
        cap: Option<crate::media::wincap::WindowCapture>,
        exe: String,
        tex: Option<crate::media::compositor::SourceTexture>,
        part: Option<crate::media::compositor::SourceTexture>,
        comp: crate::media::compositor::Compositor,
        last_retry: Instant,
        cursor: bool,
        method: crate::media::winvis::WindowMethod,
        chooser: crate::media::winvis::MethodChooser,
        last_frame: Instant,
        /// Since when the crop method has been used without a break (the
        /// Graphics Capture session is closed after a while to save work).
        cropping_since: Option<Instant>,
        pub cropping: bool,
    }

    impl WindowSource {
        pub fn open(
            device: &ID3D11Device,
            context: &ID3D11DeviceContext,
            hwnd: i64,
            exe: &str,
            max_height: u32,
            cursor: bool,
            method: crate::media::winvis::WindowMethod,
        ) -> RResult<Self> {
            use crate::media::wincap;
            use windows::Win32::Foundation::HWND;
            if !wincap::supported() && method == crate::media::winvis::WindowMethod::Capture {
                return Err(RecorderError::Other("window capture needs Windows 10 (1903) or newer".into()));
            }
            let h = HWND(hwnd as isize as *mut _);
            let found = wincap::info(h).or_else(|| wincap::find_app_window(exe));
            let Some(win) = found else {
                return Err(RecorderError::Other(format!("the window to record is gone ({exe})")));
            };
            // Canvas: the window's own size (no black bars), even, capped by
            // the Game Mode height. Minimised windows report a tiny size.
            let (mut w, mut h2) = if win.width >= 64 && win.height >= 64 {
                (win.width, win.height)
            } else {
                (1920, 1080)
            };
            if max_height > 0 && h2 > max_height {
                w = ((w as u64 * max_height as u64) / h2 as u64) as u32;
                h2 = max_height;
            }
            let (w, h2) = ((w & !1).max(2), (h2 & !1).max(2));
            let comp = crate::media::compositor::Compositor::new(device, context, w, h2)
                .map_err(RecorderError::Other)?;
            let hwnd = HWND(win.hwnd as isize as *mut _);
            // Graphics Capture starts only when it is needed (Automatic opens
            // it the first time the window is covered).
            let cap = if method == crate::media::winvis::WindowMethod::Capture {
                Some(crate::media::wincap::WindowCapture::new(device, hwnd, cursor).map_err(RecorderError::Other)?)
            } else {
                None
            };
            Ok(Self {
                hwnd,
                cap,
                exe: win.exe,
                tex: None,
                part: None,
                comp,
                last_retry: Instant::now(),
                cursor,
                method,
                chooser: Default::default(),
                last_frame: Instant::now(),
                cropping_since: None,
                cropping: false,
            })
        }

        pub fn size(&self) -> (u32, u32) {
            (self.comp.width, self.comp.height)
        }

        /// Whether this source needs the duplicated screen.
        pub fn wants_screen(&self) -> bool {
            self.method != crate::media::winvis::WindowMethod::Capture
        }

        pub fn method_label(&self) -> &'static str {
            if self.cropping {
                "Window: crop from screen"
            } else {
                "Window: Graphics Capture"
            }
        }

        /// The window's part of the monitor, or None when it cannot be
        /// cropped right now.
        fn crop_rect(&self, desktop: &crate::media::winvis::IRect, force: bool) -> Option<crate::media::winvis::IRect> {
            use crate::media::winvis;
            if winvis::is_minimised(self.hwnd) {
                return None;
            }
            let r = winvis::window_rect(self.hwnd)?;
            if force {
                // Crop method: whatever part of it is on this monitor.
                let c = winvis::IRect {
                    left: r.left.max(desktop.left),
                    top: r.top.max(desktop.top),
                    right: r.right.min(desktop.right),
                    bottom: r.bottom.min(desktop.bottom),
                };
                return (!c.is_empty()).then_some(c);
            }
            let above = winvis::windows_above(self.hwnd, 96);
            winvis::unobstructed(r, *desktop, &above).then_some(r)
        }

        /// Composes the newest window frame into the canvas. `screen` is the
        /// duplicated monitor (when available) at `desktop`.
        pub fn frame(
            &mut self,
            screen: Option<&ID3D11Texture2D>,
            desktop: &crate::media::winvis::IRect,
            cursor: Option<&mut crate::media::cursor::CursorOverlay>,
        ) -> &ID3D11Texture2D {
            use crate::media::compositor::{fit, Crop, Rect, SourceTexture};
            use crate::media::winvis::WindowMethod;
            let dt = self.last_frame.elapsed().as_millis() as u64;
            self.last_frame = Instant::now();

            // The window was closed: look for the app again once a second.
            if unsafe { !windows::Win32::UI::WindowsAndMessaging::IsWindow(self.hwnd).as_bool() }
                || self.cap.as_ref().map(|c| c.is_closed()).unwrap_or(false)
            {
                if self.cap.is_some() {
                    CAPTURE_AT.set("closing the closed window's Graphics Capture");
                    self.cap = None;
                }
                if self.last_retry.elapsed() >= Duration::from_secs(1) && !self.exe.is_empty() {
                    self.last_retry = Instant::now();
                    CAPTURE_AT.set("looking for the app's window again");
                    if let Some(w) = crate::media::wincap::find_app_window(&self.exe) {
                        self.hwnd = windows::Win32::Foundation::HWND(w.hwnd as isize as *mut _);
                    }
                }
                CAPTURE_AT.set("reading the window");
            }

            let crop = match (self.method, screen) {
                (WindowMethod::Capture, _) | (_, None) => None,
                (WindowMethod::Crop, Some(_)) => self.crop_rect(desktop, true),
                (WindowMethod::Auto, Some(_)) => {
                    let r = self.crop_rect(desktop, false);
                    if self.chooser.crop(r.is_some(), dt) {
                        r
                    } else {
                        None
                    }
                }
            };
            self.cropping = crop.is_some();

            if let (Some(r), Some(scr)) = (crop, screen) {
                self.cropping_since.get_or_insert_with(Instant::now);
                // Close an idle Graphics Capture session after 10 s of crop.
                if self.cropping_since.map(|t| t.elapsed() > Duration::from_secs(10)).unwrap_or(false) {
                    self.cap = None;
                }
                let (pw, ph) = (r.width() as u32, r.height() as u32);
                if self.part.as_ref().map(|p| p.width != pw || p.height != ph).unwrap_or(true) {
                    self.part = SourceTexture::new(self.comp.device(), pw, ph, DXGI_FORMAT_B8G8R8A8_UNORM).ok();
                }
                let comp = &self.comp;
                comp.begin([0.0, 0.0, 0.0, 1.0]);
                if let Some(p) = self.part.as_ref() {
                    p.copy_region(comp.context(), scr, (r.left - desktop.left) as u32, (r.top - desktop.top) as u32);
                    let dst = fit(pw as f32, ph as f32, Rect { x: 0.0, y: 0.0, w: comp.width as f32, h: comp.height as f32 });
                    comp.draw(p, dst, Crop::NONE, 1.0, true);
                    comp.end();
                    if let Some(c) = cursor {
                        c.draw_mapped(
                            comp.device(),
                            comp.context(),
                            comp.canvas(),
                            ((r.left - desktop.left) as f32, (r.top - desktop.top) as f32),
                            (dst.x, dst.y),
                            dst.w / pw as f32,
                        );
                    }
                } else {
                    comp.end();
                }
                return comp.canvas();
            }

            self.cropping_since = None;
            if self.cap.is_none() && unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindow(self.hwnd).as_bool() } {
                CAPTURE_AT.set("starting Graphics Capture of the window");
                self.cap = crate::media::wincap::WindowCapture::new(self.comp.device(), self.hwnd, self.cursor).ok();
                CAPTURE_AT.set("reading the window");
            }
            let (cap, tex, comp) = (&mut self.cap, &mut self.tex, &self.comp);
            if let Some(c) = cap.as_mut() {
                c.with_latest(|t| {
                    let _ = SourceTexture::update(tex, comp.device(), comp.context(), t);
                });
            } else {
                // The window is gone: show black until it comes back.
                *tex = None;
            }
            comp.begin([0.0, 0.0, 0.0, 1.0]);
            if let Some(t) = tex.as_ref() {
                let r = fit(
                    t.width as f32,
                    t.height as f32,
                    Rect { x: 0.0, y: 0.0, w: comp.width as f32, h: comp.height as f32 },
                );
                comp.draw(t, r, Crop::NONE, 1.0, true);
            }
            comp.end();
            comp.canvas()
        }
    }

    /// Duplication failures in a row before Automatic uses Graphics Capture.
    const DUP_FAILURES_TO_FALL_BACK: u32 = 3;

    /// Per screen, for the whole Lastshot session: Automatic fell back to
    /// Graphics Capture there, and when to try duplication again
    /// (`rebuild::DupProbe`: 20 s, 1, 5, 15 min, a real frame needed). Keyed
    /// by the monitor's number, checked against the screen's name so a
    /// renumbered list never carries one screen's memory to another.
    static DUP_PROBES: Mutex<Vec<(u32, String, crate::media::rebuild::DupProbe)>> = Mutex::new(Vec::new());

    fn with_probe<R>(monitor: u32, name: Option<&str>, f: impl FnOnce(&mut crate::media::rebuild::DupProbe) -> R) -> R {
        let mut list = DUP_PROBES.lock();
        if let Some(name) = name {
            // Another screen has this number now: its memory starts over.
            list.retain(|(m, n, _)| *m != monitor || n.is_empty() || n == name);
        }
        let i = match list.iter().position(|(m, _, _)| *m == monitor) {
            Some(i) => i,
            None => {
                list.push((monitor, String::new(), Default::default()));
                list.len() - 1
            }
        };
        if let Some(name) = name {
            list[i].1 = name.to_string();
        }
        f(&mut list[i].2)
    }

    /// What Recorder health and the log say about the fallback, if any.
    pub(crate) fn dup_probe_line(monitor: u32) -> Option<String> {
        let now = Instant::now();
        DUP_PROBES.lock().iter().find(|(m, _, _)| *m == monitor).and_then(|(_, _, p)| {
            p.next_in(now).map(|s| {
                format!(
                    "Desktop duplication failed on this screen {} time{}; Graphics Capture is used, duplication is tried again in {}",
                    p.fallbacks.max(1),
                    if p.fallbacks > 1 { "s" } else { "" },
                    if s >= 60 { format!("{} min", s.div_ceil(60)) } else { format!("{s} s") }
                )
            })
        })
    }
    /// Bytes of the replay a memory squeeze lets go per frame: about 2 GB
    /// a second at 60 FPS, each slice well under a millisecond of work.
    const TRIM_SLICE: usize = 32 * 1024 * 1024;
    /// Graphics Capture with no new frame this long is started again.
    const WGC_STALE_SECS: u64 = 10;
    /// Clean acquires in a row (about a second) that make a duplication healthy.
    const DUP_HEALTHY_ACQUIRES: u32 = 60;
    /// Failed acquires in a row before a duplication is set up again (in
    /// place, on the same device). Each one drops a frame, so it is soon;
    /// sooner while a game holds the screen in exclusive full screen. It was
    /// 30, with a whole new device and encoder each time (R2 B-07).
    const DUP_ERRORS_TO_REPAIR: u32 = 15;
    const DUP_ERRORS_TO_REPAIR_EXCLUSIVE: u32 = 5;

    /// Automatic (or a window's duplication) is due to leave duplication for
    /// Graphics Capture after this many failures in a row.
    fn dup_fallback_due(cfg: &RecorderConfig, failures: u32) -> bool {
        failures >= DUP_FAILURES_TO_FALL_BACK
            && match &cfg.source {
                CaptureSource::Display => cfg.display_method == DisplayMethod::Auto,
                CaptureSource::Window { method, .. } => *method != crate::media::winvis::WindowMethod::Capture,
            }
    }

    /// What the user reads while the graphics driver resets (one message
    /// per reset, however many retries follow; R-142).
    pub(super) const DRIVER_RESET_NOTICE: &str = "Your graphics driver reset. The replay restarts in a moment.";

    fn say_driver_reset(shared: &SharedState, said: &mut bool) {
        if *said {
            return;
        }
        *said = true;
        COUNTERS.driver_resets.fetch_add(1, Ordering::Relaxed);
        log::warn!("[lastshot] the graphics driver reset (the device was removed); the capture is set up again");
        *shared.notice.write() = Some(DRIVER_RESET_NOTICE.into());
        *STREAM_CHANGE.write() = Some("Your graphics driver reset".into());
    }

    /// Nothing that could be a game is in front: no exclusive or full-screen
    /// app, and the window in front is Lastshot's own or the desktop (the
    /// privacy rule's test). A windowed or borderless game that does not
    /// fill its screen never gets an encoder opened next to it (round 2).
    fn no_game_in_front() -> bool {
        !crate::frames::d3d_exclusive() && crate::frames::fullscreen_app().is_none() && crate::commands::privacy_should_gate()
    }

    /// The window in front, when it is on this screen (the stall watch only
    /// cares about changes it can see).
    fn foreground_on(monitor: windows::Win32::Graphics::Gdi::HMONITOR) -> Option<isize> {
        use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONULL};
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        unsafe {
            let h = GetForegroundWindow();
            if h.is_invalid() || MonitorFromWindow(h, MONITOR_DEFAULTTONULL) != monitor {
                return None;
            }
            Some(h.0 as isize)
        }
    }

    /// A notice that stays over a setup until frames come again (a driver
    /// reset, no picture): the setup would otherwise replace it at once.
    fn sticky_notice(shared: &SharedState) -> bool {
        matches!(shared.notice.read().as_deref(), Some(n) if n == DRIVER_RESET_NOTICE || n == NO_PICTURE_NOTICE)
    }

    /// A clean acquire (a frame, or nothing changed): after a healthy run the
    /// failure count starts over, so a one-off loss (UAC, a mode switch) never
    /// adds up with one much later.
    fn dup_clean(ok: &mut u32, errs: &mut u32, failures: &mut u32) {
        *errs = 0;
        *ok = ok.saturating_add(1);
        if *ok == DUP_HEALTHY_ACQUIRES {
            *failures = 0;
        }
    }

    /// Picks how to capture the screen for this engine run.
    fn screen_mode(cfg: &RecorderConfig, dup_failures: u32) -> ScreenMode {
        match &cfg.source {
            CaptureSource::Window { method, .. } => {
                if *method == crate::media::winvis::WindowMethod::Capture || dup_failures >= DUP_FAILURES_TO_FALL_BACK {
                    ScreenMode::None
                } else {
                    ScreenMode::Duplication
                }
            }
            CaptureSource::Display => match cfg.display_method {
                DisplayMethod::Duplication => ScreenMode::Duplication,
                DisplayMethod::GraphicsCapture => ScreenMode::Capture,
                DisplayMethod::Auto if dup_failures >= DUP_FAILURES_TO_FALL_BACK => ScreenMode::Capture,
                DisplayMethod::Auto => ScreenMode::DuplicationOrCapture,
            },
        }
    }

    // ---------------------------------------------- area recording (live)
    /// The area recording's own converter and encoder. Each frame, the area
    /// is copied out of the screen picture on the GPU (one small
    /// CopySubresourceRegion) and encoded at the area's size.
    struct AreaPipe {
        spec: AreaSpec,
        conv: ColorConverter,
        enc: HardwareEncoder,
        /// Graphics Capture of the area's screen, when that is not the
        /// picture the engine has anyway (another monitor, or the engine
        /// records one window).
        cap: Option<crate::media::wincap::WindowCapture>,
        cap_tex: Option<crate::media::compositor::SourceTexture>,
        force_key: bool,
        last_pts: i64,
        frame_hns: i64,
        /// Frames the encoder would not take since the last one it took.
        refused: u32,
    }

    impl AreaPipe {
        /// `screen`: size and format of the engine's own screen picture,
        /// None when it has none to offer (it records a window).
        fn open(
            gfx: &GraphicsStack,
            cfg: &RecorderConfig,
            opts: &EncoderOpts,
            spec: AreaSpec,
            screen: Option<(u32, u32, DXGI_FORMAT)>,
            memory: &mut EncoderMemory,
        ) -> RResult<Self> {
            use windows::Win32::Graphics::Gdi::HMONITOR;
            let own_screen = gfx.synth.is_some() || spec.monitor == 0 || spec.monitor == gfx.monitor.0 as isize;
            let (w, h) = ((spec.w & !1).max(2), (spec.h & !1).max(2));
            let (src_fmt, cap) = match (own_screen, screen) {
                (true, Some((sw, sh, fmt))) => {
                    if spec.x + w > sw || spec.y + h > sh {
                        return Err(RecorderError::Other(format!(
                            "the area ({}x{} at {},{}) is not inside the screen ({sw}x{sh})",
                            w, h, spec.x, spec.y
                        )));
                    }
                    (fmt, None)
                }
                _ => {
                    if !crate::media::wincap::supported() {
                        return Err(RecorderError::Other("recording an area of this screen needs Windows 10 (1903) or newer".into()));
                    }
                    let monitor = if spec.monitor == 0 { gfx.monitor } else { HMONITOR(spec.monitor as *mut _) };
                    let cap = crate::media::wincap::WindowCapture::for_monitor(&gfx.device, monitor, cfg.capture_cursor)
                        .map_err(RecorderError::Other)?;
                    (DXGI_FORMAT_B8G8R8A8_UNORM, Some(cap))
                }
            };
            let (ew, eh) = spec.encoded_size();
            let conv = ColorConverter::new(&gfx.device, &gfx.context, w, h, src_fmt, ew, eh, cfg.target_fps, cfg.performance_mode)?;
            // The bitrate follows the picture's size (never below what keeps
            // small text sharp, never above the full screen's).
            let full = (gfx.src_width as u64 * gfx.src_height as u64).max(1);
            let share = (ew as u64 * eh as u64) as f64 / full as f64;
            let top = cfg.bitrate_kbps.max(1);
            let kbps = ((top as f64 * share * 1.5) as u32).clamp(1_500.min(top), top);
            let opts = EncoderOpts { bitrate_kbps: kbps, ..opts.clone() };
            let enc = HardwareEncoder::create(&gfx.device, ew, eh, cfg.target_fps, &opts, &gfx.adapter_name, gfx.vram_mb, memory)?;
            Ok(Self {
                spec: AreaSpec { w, h, ..spec },
                conv,
                enc,
                cap,
                cap_tex: None,
                force_key: true,
                last_pts: i64::MIN,
                frame_hns: HNS_PER_SECOND / cfg.target_fps.max(1) as i64,
                refused: 0,
            })
        }

        /// Encodes this frame's area. `screen`: the engine's composed screen
        /// picture (pointer and layers on it), when this pipe uses it.
        fn frame(
            &mut self,
            gfx: &GraphicsStack,
            screen: Option<&ID3D11Texture2D>,
            now_hns: i64,
            fps: u32,
            generation: u32,
            shared: &SharedState,
        ) {
            let (cap, slot) = (&mut self.cap, &mut self.cap_tex);
            let src: Option<ID3D11Texture2D> = match cap.as_mut() {
                Some(c) => {
                    c.with_latest(|t| {
                        let _ = crate::media::compositor::SourceTexture::update(slot, &gfx.device, &gfx.context, t);
                    });
                    slot.as_ref().map(|s| s.tex.clone())
                }
                None => screen.cloned(),
            };
            let Some(src) = src else { return };
            if let Some((x, y)) = shared.area.origin.lock().take() {
                let mut d = windows::Win32::Graphics::Direct3D11::D3D11_TEXTURE2D_DESC::default();
                unsafe { src.GetDesc(&mut d) };
                self.spec.x = x.min(d.Width.saturating_sub(self.spec.w));
                self.spec.y = y.min(d.Height.saturating_sub(self.spec.h));
            }
            if let Err(e) = self.conv.convert_region(&src, self.spec.x, self.spec.y) {
                log::warn!("[lastshot] area convert failed: {e}");
                return;
            }
            if let Some(tx) = shared.area.shot.lock().take() {
                if let Some(shot) = read_bgra(&gfx.device, &gfx.context, self.conv.input()) {
                    let _ = tx.send(shot);
                }
            }
            if shared.area.force_key.swap(false, Ordering::AcqRel) {
                self.force_key = true;
            }
            let pts = cfr_pts(now_hns, fps, self.last_pts);
            self.last_pts = pts;
            let ring = Arc::clone(&shared.area.ring);
            let mut push = |slice: &[u8], pts: i64, dur: i64, key: bool| {
                ring.lock().push(EncodedPacket {
                    track: TrackKind::Video,
                    data: Arc::from(slice),
                    pts_hns: pts,
                    duration_hns: dur,
                    keyframe: key,
                    generation, atrack: 0,
                });
            };
            let _ = self.enc.drain(&mut push);
            let wait = Duration::from_micros(250_000 / fps.max(1) as u64);
            match self.enc.submit_within(&self.conv.nv12, pts, self.frame_hns, self.force_key, wait) {
                Ok(true) => {
                    self.force_key = false;
                    self.refused = 0;
                }
                Ok(false) => self.refused += 1,
                Err(e) => {
                    self.refused += 1;
                    if self.refused == 1 {
                        log::warn!("[lastshot] area encoder submit failed: {e}");
                    }
                }
            }
            let _ = self.enc.drain(&mut push);
        }
    }

    // --------------------------------------- the extra output (taps, live)
    /// The extra output's own converter and encoder (`media::tap`): the
    /// composed picture the replay encodes (pointer and layers on it),
    /// scaled on the GPU and encoded at its own settings. The replay's own
    /// encoder, settings and pauses are never touched; its packets go only
    /// to the taps.
    struct ExtraPipe {
        /// The request this pipe was opened for.
        seq: u32,
        conv: ColorConverter,
        enc: HardwareEncoder,
        /// Clears the converter's input to black (privacy).
        black_rtv: ID3D11RenderTargetView,
        /// The converter's output holds a black picture already.
        black: bool,
        fps: u32,
        frame_hns: i64,
        last_pts: i64,
        force_key: bool,
        bitrate: u32,
        said_refused: bool,
        /// Frames tried since the encoder last gave a packet (a dead
        /// encoder is noticed by this, `frame`).
        dry: u32,
        /// It gave at least one packet.
        gave_any: bool,
    }

    /// The pipe is made on a helper thread and used on the capture thread
    /// only after it is handed over (the device is multithread protected,
    /// the encoder is an MTA object).
    struct SendPipe(RResult<ExtraPipe>);
    unsafe impl Send for SendPipe {}
    struct SendDevice(ID3D11Device, ID3D11DeviceContext);
    unsafe impl Send for SendDevice {}

    /// An extra output being opened off the capture thread.
    struct ExtraJob {
        seq: u32,
        rx: std::sync::mpsc::Receiver<SendPipe>,
    }

    /// Frames with no packet before a running extra encoder counts as dead.
    const EXTRA_DRY_SECONDS: u32 = 3;

    impl ExtraPipe {
        /// Starts opening the extra output for request `seq` on a helper
        /// thread (below normal priority): the capture thread keeps feeding
        /// the replay meanwhile and picks the result up with `try_recv`.
        /// `input`: the composed picture's size and format. Its own encoder
        /// memory, so a refusal here never marks the replay's encoder as
        /// failed.
        fn spawn_open(
            seq: u32,
            gfx: &GraphicsStack,
            cfg: &RecorderConfig,
            opts: &EncoderOpts,
            spec: crate::media::tap::ExtraSpec,
            input: (u32, u32, DXGI_FORMAT),
            memory: Arc<Mutex<EncoderMemory>>,
        ) -> ExtraJob {
            let (tx, rx) = std::sync::mpsc::channel();
            let dev = SendDevice(gfx.device.clone(), gfx.context.clone());
            let (adapter, vram) = (gfx.adapter_name.clone(), gfx.vram_mb);
            let (target_fps, perf) = (cfg.target_fps, cfg.performance_mode);
            let opts = opts.clone();
            let spawned = std::thread::Builder::new().name("lastshot-extra-open".into()).spawn(move || {
                use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};
                unsafe {
                    let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
                }
                let dev = dev;
                // Its own Media Foundation start (counted), so an engine that
                // stops meanwhile never shuts MF down under it.
                let session = MfSession::new();
                let r = match session {
                    Ok(_) => Self::open(seq, &dev.0, &dev.1, &adapter, vram, target_fps, perf, &opts, &spec, input, &mut memory.lock()),
                    Err(e) => Err(e),
                };
                // Dropped here (before the session) when nobody waits any more.
                let _ = tx.send(SendPipe(r));
            });
            if let Err(e) = spawned {
                let (tx2, rx2) = std::sync::mpsc::channel();
                let _ = tx2.send(SendPipe(Err(RecorderError::Other(format!("could not start a thread for it: {e}")))));
                return ExtraJob { seq, rx: rx2 };
            }
            ExtraJob { seq, rx }
        }

        #[allow(clippy::too_many_arguments)]
        fn open(
            seq: u32,
            device: &ID3D11Device,
            context: &ID3D11DeviceContext,
            adapter_name: &str,
            vram_mb: u64,
            target_fps: u32,
            performance_mode: bool,
            opts: &EncoderOpts,
            spec: &crate::media::tap::ExtraSpec,
            input: (u32, u32, DXGI_FORMAT),
            memory: &mut EncoderMemory,
        ) -> RResult<Self> {
            let (iw, ih, ifmt) = input;
            let (ew, eh) = crate::media::tap::fit_size((iw, ih), spec.max_width, spec.max_height);
            let fps = if spec.fps == 0 { target_fps } else { spec.fps.min(target_fps) }.max(1);
            let o = EncoderOpts {
                codec: spec.codec,
                bitrate_kbps: spec.bitrate_kbps.max(crate::media::tap::MIN_BITRATE_KBPS),
                rate_control: spec.rate_control,
                cqp_level: opts.cqp_level,
                keyframe_seconds: spec.keyframe_seconds.clamp(0.25, 10.0),
                preset: spec.preset,
                backend: opts.backend,
                performance_mode: opts.performance_mode,
            };
            // The encoder first: it is the part that can fail, and then no
            // converter textures were made for nothing.
            let enc = HardwareEncoder::create_for_tap(device, ew, eh, fps, &o, adapter_name, vram_mb, memory, spec.hardware_only)?;
            if enc.header.codec != spec.codec.header_id() {
                return Err(RecorderError::Other(format!(
                    "the graphics card could not encode {} at {ew}x{eh}",
                    spec.codec.as_str()
                )));
            }
            let conv = ColorConverter::new(device, context, iw, ih, ifmt, ew, eh, fps, performance_mode)?;
            let mut rtv: Option<ID3D11RenderTargetView> = None;
            unsafe { device.CreateRenderTargetView(&conv.input_tex, None, Some(&mut rtv)).map_err(hr)? };
            let black_rtv = rtv.ok_or_else(|| RecorderError::Other("no render target for the extra output".into()))?;
            Ok(Self {
                seq,
                conv,
                enc,
                black_rtv,
                black: false,
                fps,
                frame_hns: HNS_PER_SECOND / fps as i64,
                last_pts: i64::MIN,
                force_key: true,
                bitrate: o.bitrate_kbps,
                said_refused: false,
                dry: 0,
                gave_any: false,
            })
        }

        /// The frame's slot on a `fps` grid (the output may run slower than
        /// the replay: a frame whose slot was sent already is skipped).
        fn slot(hns: i64, fps: u32) -> i64 {
            ((hns as i128 * fps.max(1) as i128 + HNS_PER_SECOND as i128 / 2) / HNS_PER_SECOND as i128) as i64
        }

        /// One frame: `input` is the composed picture, or None for a black
        /// one (the replay is paused for privacy). `slow`: the resource
        /// guard paused the replay, so this output runs at half its rate.
        /// Returns why the encoder is dead (no packet for
        /// [`EXTRA_DRY_SECONDS`] of frames); the caller closes it.
        fn frame(&mut self, input: Option<&ID3D11Texture2D>, now_hns: i64, generation: u32, slow: bool) -> Option<String> {
            use crate::media::tap::{self, Source, EXTRA};
            let grid = if slow { (self.fps / 2).max(1) } else { self.fps };
            if self.last_pts != i64::MIN && Self::slot(now_hns, grid) <= Self::slot(self.last_pts, grid) {
                return None;
            }
            let b = EXTRA.bitrate.swap(0, Ordering::AcqRel);
            if b != 0 && b != self.bitrate && self.enc.set_bitrate(b) {
                self.bitrate = b;
                tap::extra_bitrate_now(b);
            }
            if EXTRA.force_key.swap(false, Ordering::AcqRel) {
                self.force_key = true;
            }
            let t0 = Instant::now();
            match input {
                Some(tex) => {
                    if let Err(e) = self.conv.convert_with(tex, |_| {}) {
                        log::warn!("[lastshot] extra output convert failed: {e}");
                        return self.dry_frame();
                    }
                    self.black = false;
                }
                None if !self.black => {
                    unsafe { self.conv.context.ClearRenderTargetView(&self.black_rtv, &[0.0, 0.0, 0.0, 1.0]) };
                    if let Err(e) = self.conv.blt() {
                        log::warn!("[lastshot] extra output convert failed: {e}");
                        return self.dry_frame();
                    }
                    self.black = true;
                }
                None => {}
            }
            let pts = cfr_pts(now_hns, self.fps, self.last_pts);
            self.last_pts = pts;
            let mut gave = false;
            let mut push = |slice: &[u8], pts: i64, dur: i64, key: bool| {
                gave = true;
                let pkt = EncodedPacket {
                    track: TrackKind::Video,
                    data: Arc::from(slice),
                    pts_hns: pts,
                    duration_hns: dur,
                    keyframe: key,
                    generation, atrack: 0,
                };
                tap::emit(Source::Extra, &pkt);
            };
            let mut drain_err: Option<String> = None;
            if let Err(e) = self.enc.drain(&mut push) {
                drain_err = Some(format!("{e}"));
            }
            // A busy encoder gets at most 2 ms: the replay's frame comes first.
            let wait = Duration::from_micros((250_000 / self.fps as u64).min(2_000));
            match self.enc.submit_within(&self.conv.nv12, pts, self.frame_hns, self.force_key, wait) {
                Ok(true) => {
                    self.force_key = false;
                    EXTRA.frames.fetch_add(1, Ordering::Relaxed);
                }
                Ok(false) => {
                    EXTRA.refused.fetch_add(1, Ordering::Relaxed);
                }
                Err(e) => {
                    EXTRA.refused.fetch_add(1, Ordering::Relaxed);
                    if !self.said_refused {
                        self.said_refused = true;
                        log::warn!("[lastshot] extra output submit failed: {e}");
                    }
                }
            }
            if let Err(e) = self.enc.drain(&mut push) {
                drain_err = Some(format!("{e}"));
            }
            EXTRA.encode_ns.fetch_add(t0.elapsed().as_nanos() as u64, Ordering::Relaxed);
            if gave {
                self.dry = 0;
                self.gave_any = true;
                return None;
            }
            if let Some(e) = drain_err {
                if self.dry == 0 {
                    log::warn!("[lastshot] extra output drain failed: {e}");
                }
            }
            self.dry_frame()
        }

        /// A frame that gave no packet; dead after [`EXTRA_DRY_SECONDS`].
        fn dry_frame(&mut self) -> Option<String> {
            self.dry += 1;
            if self.dry < self.fps * EXTRA_DRY_SECONDS {
                return None;
            }
            Some(if self.gave_any {
                format!("{} stopped giving pictures", self.enc.info.friendly_name)
            } else {
                format!("{} opened but gave no pictures", self.enc.info.friendly_name)
            })
        }
    }

    /// Reads a BGRA8 texture back as tightly packed pixels (a still of the
    /// recorded area). None for other formats (HDR screens).
    fn read_bgra(device: &ID3D11Device, context: &ID3D11DeviceContext, tex: &ID3D11Texture2D) -> Option<AreaShot> {
        unsafe {
            let mut d = D3D11_TEXTURE2D_DESC::default();
            tex.GetDesc(&mut d);
            if d.Format != DXGI_FORMAT_B8G8R8A8_UNORM && d.Format != DXGI_FORMAT_B8G8R8A8_UNORM_SRGB {
                return None;
            }
            let desc = D3D11_TEXTURE2D_DESC {
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
                ..d
            };
            let mut staging = None;
            device.CreateTexture2D(&desc, None, Some(&mut staging)).ok()?;
            let staging: ID3D11Texture2D = staging?;
            context.CopyResource(&staging, tex);
            let mut map = D3D11_MAPPED_SUBRESOURCE::default();
            context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut map)).ok()?;
            let (w, h, pitch) = (d.Width as usize, d.Height as usize, map.RowPitch as usize);
            let mut bgra = vec![0u8; w * h * 4];
            for y in 0..h {
                let row = std::slice::from_raw_parts((map.pData as *const u8).add(y * pitch), w * 4);
                bgra[y * w * 4..(y + 1) * w * 4].copy_from_slice(row);
            }
            context.Unmap(&staging, 0);
            Some(AreaShot { width: d.Width, height: d.Height, bgra })
        }
    }

    // ------------------------------------------------------- capture loop
    pub(super) fn capture_loop(
        shared: Arc<SharedState>,
        mut cfg: RecorderConfig,
        fmt: Arc<Mutex<Option<VideoFormatHeader>>>,
        clock: Arc<super::QpcClock>,
    ) {
        use crate::media::watchdog::{is_black, BlackWatch, LumaProbe, WatchAction, BLACK_NOTICE};
        super::RUN.fetch_add(1, Ordering::Relaxed);
        CAPTURE_AT.set("starting Media Foundation");
        let _timer_guard = HighResTimerGuard::new();
        let session = match MfSession::new() {
            Ok(s) => s,
            Err(e) => {
                shared.fail(format!("Media Foundation unavailable: {e}"));
                CAPTURE_AT.set("ended");
                return;
            }
        };

        // R2: one waiting rule for every retry (rebuild.rs). A full rebuild
        // (new device and encoder) waits 0, 1, 2 ... 30 s in a streak; a
        // cheap repair on the same device (a new duplication) 0, 250 ms ...
        // 4 s. A minute of good frames ends a streak.
        // The full backoff lives in the engine, so the supervisor's restart
        // of a failing engine continues the streak instead of starting at 0
        // (round 2: two owners). The supervisor also leaves an engine that
        // retries by itself alone (`retrying`).
        let full_backoff = &shared.full_backoff;
        let mut cheap_backoff = Backoff::cheap();
        // Wait before the next set-up (from the backoff).
        let mut rebuild_wait = Duration::ZERO;
        // A driver reset was said (one message per reset, R-142).
        let mut tdr_said = false;
        // Consecutive failures of desktop duplication: setting it up, or a
        // duplication that was lost or kept failing before it ran well for a
        // second. After three, Automatic switches to Graphics Capture for this
        // run (remote sessions and virtual displays: RDP, Parsec, cloud VMs).
        // A second of clean frames clears the count.
        let mut dup_failures = 0u32;
        let mut dup_why = String::new();
        // Duplication already failed on this screen this session and was
        // never trusted again: this run starts on Graphics Capture (no
        // second flap per restart), and its probe goes on where it was.
        let auto_display = matches!(cfg.source, CaptureSource::Display) && cfg.display_method == DisplayMethod::Auto;
        if auto_display && !super::synthetic_source() && with_probe(cfg.monitor_index, None, |p| p.start_on_fallback()) {
            dup_failures = DUP_FAILURES_TO_FALL_BACK;
            dup_why = "it failed on this screen earlier in this session".into();
        }
        // A game in exclusive full screen holds the display: duplication only
        // fails until it lets go. It is repaired in place on the backoff
        // (never a new device or encoder for it), and the replay says why it
        // waits, once.
        let mut exclusive_said = false;
        let mut dup_fallback_said = false;
        // Windows' secure screen (lock screen, an admin prompt) is showing:
        // capture waits for it, and says so once.
        let mut secure_said = false;
        // The same set-up error is logged once, not every retry.
        let mut last_fail = String::new();
        // The stream the last encoder made: a rebuild that makes the same one
        // keeps the replay's history (same generation).
        let mut last_stream: Option<(VideoFormatHeader, String)> = None;
        crate::media::selfcheck::clear();
        // Encoders that failed (to open, or to take frames) live in
        // `shared.encoders` with a reason and a retry time (B-05); a new
        // run says the Game Mode line again.
        shared.encoders.lock().said_software = false;
        let synthetic = super::synthetic_source();
        if synthetic {
            // A test copy never captures a window or the screen.
            cfg.source = CaptureSource::Display;
        }

        // The extra output's encoders (taps) fail on their own: a refusal
        // there never marks the replay's encoder as failed.
        let extra_memory = Arc::new(Mutex::new(EncoderMemory::default()));

        'outer: while !shared.stop_requested.load(Ordering::Acquire) {
            // A running extra output is opened again with the new stack.
            crate::media::tap::extra_closed();
            // ---------------- wait, if the backoff says so ----------------
            *shared.last_attempt.lock() = Some(Instant::now());
            if !rebuild_wait.is_zero() {
                CAPTURE_AT.set("waiting before setting capture up again");
                let t = Instant::now();
                while t.elapsed() < rebuild_wait && !shared.stop_requested.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(50).min(rebuild_wait));
                }
                COUNTERS.waited_ms.fetch_add(t.elapsed().as_millis() as u64, Ordering::Relaxed);
                rebuild_wait = Duration::ZERO;
                if shared.stop_requested.load(Ordering::Acquire) {
                    break 'outer;
                }
            }
            *shared.last_attempt.lock() = Some(Instant::now());
            // ---------------- build (or rebuild) the graphics stack -------
            CAPTURE_AT.set("setting up the graphics card");
            let mode = if synthetic { ScreenMode::Synthetic } else { screen_mode(&cfg, dup_failures) };
            let dup_fallback = dup_failures >= DUP_FAILURES_TO_FALL_BACK
                && match &cfg.source {
                    CaptureSource::Display => cfg.display_method == DisplayMethod::Auto,
                    CaptureSource::Window { method, .. } => *method != crate::media::winvis::WindowMethod::Capture,
                };
            if dup_fallback && !dup_fallback_said {
                dup_fallback_said = true;
                log::warn!(
                    "[lastshot] desktop duplication failed {dup_failures} times in a row on this screen ({dup_why}); using Graphics Capture for this run"
                );
            }
            let monitor_index = match &cfg.source {
                CaptureSource::Window { hwnd, .. } => monitor_index_of_window(*hwnd).unwrap_or(cfg.monitor_index),
                CaptureSource::Display => cfg.monitor_index,
            };
            let mut gfx = match GraphicsStack::create(monitor_index, mode, cfg.capture_cursor) {
                Ok(g) => g,
                Err(e) => {
                    if !synthetic && secure_desktop_active() {
                        // Lock screen, Ctrl+Alt+Del or an admin prompt: wait
                        // for it to close, then go on as before. Never a
                        // reason to leave desktop duplication.
                        if !secure_said {
                            secure_said = true;
                            log::info!("[lastshot] Windows' secure screen is showing (lock screen or an admin prompt); the replay waits for it to close ({e})");
                        }
                        *shared.notice.write() = Some(SECURE_NOTICE.into());
                        shared.set_state(EngineState::Recovering);
                        std::thread::sleep(Duration::from_millis(250));
                        continue 'outer;
                    }
                    if matches!(mode, ScreenMode::Duplication | ScreenMode::DuplicationOrCapture) {
                        dup_failures += 1;
                        dup_why = format!("{e}");
                    }
                    let msg = format!("{e}");
                    if msg != last_fail {
                        shared.fail(msg.clone());
                        last_fail = msg;
                    } else {
                        shared.set_state(EngineState::Error);
                    }
                    COUNTERS.full(Cause::SetupFailed);
                    rebuild_wait = full_backoff.lock().fail(Instant::now()).max(Duration::from_millis(40));
                    continue 'outer;
                }
            };
            last_fail.clear();
            super::dup_monitor(gfx.duplication.as_ref().map(|_| (gfx.desktop.left, gfx.desktop.top, gfx.desktop.right, gfx.desktop.bottom)));
            if secure_said {
                secure_said = false;
                log::info!("[lastshot] the secure screen closed; capturing again ({})", gfx.method_label());
            }

            // Integrated GPUs (Intel Iris Xe/UHD, AMD Radeon Graphics) share
            // memory bandwidth and the power/thermal budget with the game, so
            // Game Mode caps harder than on a discrete NVENC/AMF card. 720p30
            // roughly halves the per-frame bandwidth the encoder steals from
            // Valorant and friends while keeping instant-replay clips readable.
            let integrated_gpu = is_integrated_gpu(&gfx.adapter_name, gfx.vram_mb);
            *shared.integrated_gpu.write() = integrated_gpu;
            if integrated_gpu && cfg.performance_mode {
                cfg.target_fps = cfg.target_fps.min(30);
                cfg.max_height = if cfg.max_height == 0 {
                    720
                } else {
                    cfg.max_height.min(720)
                };
                cfg.bitrate_kbps = cfg.bitrate_kbps.min(6_000);
            }
            *shared.effective_target_fps.write() = cfg.target_fps;
            *shared.effective_bitrate_kbps.write() = cfg.bitrate_kbps;

            // The full-screen replay is encoded at the desktop's size, also
            // while a game holds another mode (see `base_encode_size`).
            let (base_w, base_h) = if matches!(cfg.source, CaptureSource::Display) && gfx.synth.is_none() {
                base_encode_size(desktop_size(gfx.monitor), (gfx.src_width, gfx.src_height))
            } else {
                (gfx.src_width, gfx.src_height)
            };
            let dst_w = if cfg.width == 0 { base_w } else { cfg.width } & !1;
            let dst_h = if cfg.height == 0 { base_h } else { cfg.height } & !1;
            // Game Mode: downscale >1080p monitors without breaking aspect
            // ratio. 1080p60 NVENC/AMF/QSV is effectively free on modern GPUs
            // while 1440p/4K capture is what usually shows up as a game stutter.
            let (dst_w, dst_h) = if cfg.max_height > 0
                && cfg.max_height < dst_h
                && cfg.width == 0
                && cfg.height == 0
            {
                let h = (cfg.max_height & !1).max(2);
                let w = (((base_w as u64 * h as u64) / base_h.max(1) as u64) as u32)
                    & !1;
                (w.max(2), h.max(2))
            } else {
                (dst_w, dst_h)
            };

            CAPTURE_AT.set("opening the window");
            let mut window = match &cfg.source {
                CaptureSource::Window { hwnd, exe, method, .. } => {
                    match WindowSource::open(&gfx.device, &gfx.context, *hwnd, exe, cfg.max_height, cfg.capture_cursor, *method) {
                        Ok(w) => Some(w),
                        Err(e) => {
                            shared.fail(format!("{e}"));
                            COUNTERS.full(Cause::SetupFailed);
                            rebuild_wait = full_backoff.lock().fail(Instant::now()).max(Duration::from_millis(40));
                            continue 'outer;
                        }
                    }
                }
                CaptureSource::Display => None,
            };
            let (src_w, src_h, src_fmt, dst_w, dst_h) = match window.as_ref() {
                Some(w) => {
                    let (cw, ch) = w.size();
                    (cw, ch, DXGI_FORMAT_B8G8R8A8_UNORM, cw, ch)
                }
                None => (gfx.src_width, gfx.src_height, gfx.src_format, dst_w, dst_h),
            };

            CAPTURE_AT.set("setting up the encoder");
            let converter = match ColorConverter::new(
                &gfx.device,
                &gfx.context,
                src_w,
                src_h,
                src_fmt,
                dst_w,
                dst_h,
                cfg.target_fps,
                cfg.performance_mode,
            ) {
                Ok(c) => c,
                Err(e) => {
                    shared.fail(format!("video processor: {e}"));
                    COUNTERS.full(Cause::SetupFailed);
                    rebuild_wait = full_backoff.lock().fail(Instant::now()).max(Duration::from_millis(40));
                    continue 'outer;
                }
            };

            let enc_opts = EncoderOpts {
                codec: cfg.codec,
                bitrate_kbps: cfg.bitrate_kbps,
                rate_control: cfg.rate_control,
                cqp_level: cfg.cqp_level,
                keyframe_seconds: cfg.keyframe_seconds,
                preset: cfg.encoder_preset,
                backend: cfg.encoder_backend,
                performance_mode: cfg.performance_mode,
            };
            let created = HardwareEncoder::create(
                &gfx.device,
                dst_w,
                dst_h,
                cfg.target_fps,
                &enc_opts,
                &gfx.adapter_name,
                gfx.vram_mb,
                &mut shared.encoders.lock(),
            );
            let mut encoder = match created {
                Ok(e) => e,
                Err(e) => {
                    shared.fail(format!("encoder: {e}"));
                    COUNTERS.full(Cause::SetupFailed);
                    rebuild_wait = full_backoff.lock().fail(Instant::now()).max(Duration::from_millis(40));
                    continue 'outer;
                }
            };

            // A rebuild that makes the same stream keeps the replay (and a
            // running recording) going; anything else starts a new one.
            let same = last_stream
                .as_ref()
                .is_some_and(|(h, c)| *c == encoder.candidate && same_stream(h, &encoder.header));
            if last_stream.is_some() && !same {
                // Why, for a recording that ends on it (R-019).
                let why = match last_stream.as_ref() {
                    _ if tdr_said => "Your graphics driver reset".to_string(),
                    Some((_, c)) if *c != encoder.candidate => format!("The encoder changed to {}", encoder.info.friendly_name),
                    _ => format!("The picture size changed to {}x{}", encoder.header.width, encoder.header.height),
                };
                *STREAM_CHANGE.write() = Some(why);
                shared.generation.fetch_add(1, Ordering::AcqRel);
                log::info!(
                    "[lastshot] the video stream changed ({}x{} {}): the replay keeps the part before as its own clip",
                    encoder.header.width,
                    encoder.header.height,
                    encoder.candidate
                );
            } else if same {
                log::info!("[lastshot] capture set up again ({}); the replay keeps its history", gfx.method_label());
            }
            last_stream = Some((encoder.header.clone(), encoder.candidate.clone()));
            *shared.encoder.write() = encoder.info.clone();
            *shared.dimensions.write() = encoder.dimensions();
            publish_format(&shared, &fmt, encoder.header.clone());
            *shared.last_error.write() = None;
            // A fallback (other codec, other encoder, the CPU) is said plainly.
            // A driver reset or "no picture" stays until frames come again
            // (the 500 ms tick below puts the encoder's notice back).
            if !sticky_notice(&shared) {
                *shared.notice.write() = encoder.info.notice.clone();
            }
            *shared.capture_method.write() = match window.as_ref() {
                Some(w) => w.method_label().to_string(),
                None if dup_fallback => "Graphics Capture (duplication failed)".to_string(),
                None => gfx.method_label().to_string(),
            };
            if dup_failures >= DUP_FAILURES_TO_FALL_BACK
                && matches!(cfg.source, CaptureSource::Display)
                && cfg.display_method == DisplayMethod::Duplication
            {
                // The user chose duplication: keep it, but say why nothing comes.
                *shared.notice.write() = Some(
                    "Desktop duplication keeps failing on this screen (remote session or virtual display?). The Automatic capture method would use Graphics Capture here.".into(),
                );
            }
            shared.set_state(EngineState::Buffering);
            tdr_said = false;

            let generation = shared.generation.load(Ordering::Acquire);
            let mut frame_interval = Duration::from_secs_f64(1.0 / cfg.target_fps.max(1) as f64);
            let mut frame_hns = HNS_PER_SECOND / cfg.target_fps.max(1) as i64;
            // The resource guard's step in force on this encoder (L-06): a
            // frame-rate divisor (frames are skipped, nothing is opened
            // again) and a share of the bitrate (the running encoder takes it).
            let mut protect_seen = u32::MAX;
            let mut fps_div = 1u32;
            let mut grid_fps = cfg.target_fps.max(1);
            // Desktop duplication lost and waiting to be repaired in place:
            // when to try, and why it was lost.
            let mut redup_at: Option<(Instant, Cause)> = None;
            let mut no_pic = crate::media::rebuild::NoPicture::default();
            let mut squeeze = crate::media::ring_budget::Squeeze::default();
            let mut trimming = false;
            // Every 2 s: the replay's memory check; every 5 s: a better encoder.
            let mut slow_tick = 0u32;

            let mut next_deadline = Instant::now();
            let mut force_key = true;
            let mut last_pts = i64::MIN;
            let mut was_gated = false;
            // The PC slept: the replay starts again after it (`sleep_watch`).
            let mut sleep_watch = crate::media::sleep_watch::SleepWatch::new();
            let mut last_screen: Option<ID3D11Texture2D> = None;
            // Duplication health: clean acquires (a frame or "nothing changed")
            // in a row, and failed acquires in a row.
            let mut dup_ok = 0u32;
            let mut dup_errs = 0u32;
            // Desktop Duplication leaves the pointer out; we draw it.
            let mut cursor = (cfg.capture_cursor && gfx.duplication.is_some())
                .then(crate::media::cursor::CursorOverlay::default);
            let mut fps_window = Instant::now();
            let mut fps_frames = 0u32;
            // An encoder that never takes a frame is given up on after ~2 s.
            let mut accepted_any = false;
            let mut refused = 0u32;

            // Studio layers and the live preview (both cost nothing when unused).
            let mut layers = crate::media::layers::LayerRenderer::default();
            let mut previewer: Option<crate::media::preview::Previewer> = None;

            // The area recording's own pipe (built when one is asked for).
            let mut area: Option<AreaPipe> = None;
            let mut area_seen = 0u32;

            // The extra output (taps): opened when one is asked for, and
            // again after a rebuild.
            let mut extra: Option<ExtraPipe> = None;
            let mut extra_job: Option<ExtraJob> = None;
            let mut extra_seen = 0u32;

            // Black-frame watchdog (full-screen capture only).
            let mut black_watch = BlackWatch::default();
            let mut luma: Option<LumaProbe> = None;
            let mut last_luma = Instant::now();
            let mut probe_cap: Option<(crate::media::wincap::WindowCapture, Instant)> = None;
            let mut probe_tex: Option<crate::media::compositor::SourceTexture> = None;
            let mut probe_luma: Option<LumaProbe> = None;
            // Graphics Capture of the whole screen in Automatic: desktop
            // duplication is tried again now and then, and at once when the
            // picture turns black, so a passing failure (the lock screen, a
            // driver hiccup) never leaves the run on the fallback.
            let wgc_watch = window.is_none()
                && gfx.duplication.is_none()
                && gfx.wgc.is_some()
                && !gfx.cross_adapter
                && cfg.display_method == DisplayMethod::Auto
                && matches!(cfg.source, CaptureSource::Display);
            // When to try duplication again lives in the session's memory
            // (DupProbe: 20 s, 1, 5, 15 min; a real frame needed), so a flap
            // can never loop; a black picture asks for a try at once.
            let screen_name = gfx.screen_name();
            if wgc_watch {
                with_probe(monitor_index, Some(&screen_name), |p| p.fell_back(Instant::now()));
            }
            let mut probe_now = false;
            let mut probe_checked = Instant::now();
            // Silent stalls of duplication (KAGE, MIT): checked every 200 ms.
            let mut stall = crate::media::rebuild::StallWatch::new(Instant::now());
            let mut stall_checked = Instant::now();
            let mut fg_seen = if synthetic { None } else { foreground_on(gfx.monitor) };
            // "A full-screen app is in front of this screen" (not exclusive:
            // the error path owns that), read at most once a second.
            let mut fs_cache: (Option<Instant>, bool) = (None, false);
            let screen_rect = (gfx.desktop.left, gfx.desktop.top, gfx.desktop.right, gfx.desktop.bottom);
            // A black Graphics Capture picture starts the session again at
            // most this often; a session that sends nothing backs off (L-09).
            let mut wgc_restarted_at = Instant::now();
            let mut wgc_stale = crate::media::rebuild::StaleRestart::new(Instant::now());

            // ---------------------------- steady-state capture ------------
            loop {
                if shared.stop_requested.load(Ordering::Acquire) {
                    // Closed one by one, so a stuck stop names the part.
                    CAPTURE_AT.set("closing the window capture");
                    drop(probe_cap);
                    drop(window);
                    CAPTURE_AT.set("closing the preview and layers");
                    drop(previewer);
                    drop(layers);
                    CAPTURE_AT.set("closing the encoder");
                    drop(area);
                    drop(extra);
                    drop(encoder);
                    drop(converter);
                    CAPTURE_AT.set("closing the graphics device");
                    drop(gfx);
                    break 'outer;
                }
                CAPTURE_AT.set("waiting for the next frame");

                if shared.force_device_reset.swap(false, Ordering::AcqRel) {
                    log::warn!("[lastshot] simulated device reset requested via IPC");
                    shared.device_resets.fetch_add(1, Ordering::Relaxed);
                    shared.set_state(EngineState::Recovering);
                    encoder.flush();
                    COUNTERS.full(Cause::Requested);
                    rebuild_wait = full_backoff.lock().fail(Instant::now());
                    continue 'outer;
                }

                // ---- the resource guard's step (L-06): never a reopen
                let protect = shared.protect_level.load(Ordering::Relaxed);
                if protect != protect_seen {
                    let first = protect_seen == u32::MAX;
                    protect_seen = protect;
                    let (div, pct) = protect_factors(protect as u8, cfg.target_fps);
                    if div != fps_div {
                        fps_div = div;
                        grid_fps = (cfg.target_fps / div).max(1);
                        frame_interval = Duration::from_secs_f64(1.0 / grid_fps as f64);
                        frame_hns = HNS_PER_SECOND / grid_fps as i64;
                        // The stats keep the set rate: a step is said by its own
                        // words (`protect`), and Settings never offers an Apply
                        // (a restart during play) for it (round 2).
                        // The stream's timing follows the grid.
                    }
                    // A new encoder starts at the full bitrate.
                    if !(first && pct == 100) {
                        let kbps = cfg.bitrate_kbps / 100 * pct;
                        // (the stats keep the set bitrate, as for the frame rate)
                        if !encoder.set_bitrate(kbps) && pct < 100 {
                            log::info!("[lastshot] the encoder does not take a new bitrate while it runs; only the frame rate is lowered");
                        }
                    }
                }

                // R3: a trim the memory asked for goes a slice per frame,
                // the packets freed after the ring lock is let go (one big
                // squeeze never stalls capture, sound or the encoder).
                if trimming {
                    let old = {
                        let mut ring = shared.ring.lock();
                        let old = ring.trim_step(TRIM_SLICE);
                        trimming = ring.trimming();
                        old
                    };
                    drop(old);
                }

                // Frame pacing: a plain high-resolution sleep. The old loop
                // spun the last 0.4 ms of every frame, which kept a CPU core
                // hot and stole scheduler time from CPU-bound games such as
                // Valorant. timeBeginPeriod(1) already gives ~1 ms accuracy,
                // more than enough for a 16.6 ms replay frame.
                let now = Instant::now();
                if now < next_deadline {
                    std::thread::sleep(next_deadline - now);
                }
                next_deadline += frame_interval;
                let after_frame = Instant::now();
                if after_frame >= next_deadline {
                    // We are already late for the *next* frame (a hitch or a
                    // slow encode). Resync once instead of burning through a
                    // burst of near-identical frames trying to catch up.
                    next_deadline = after_frame + frame_interval;
                    shared.dropped_frames.fetch_add(1, Ordering::Relaxed);
                }

                // ---- an area recording starts or ends
                let area_seq = shared.area.seq.load(Ordering::Acquire);
                if area_seq != area_seen {
                    area_seen = area_seq;
                    area = None;
                    shared.area.ring.lock().clear();
                    let want = shared.area.want.lock().clone();
                    if let Some(spec) = want {
                        CAPTURE_AT.set("setting up the area recording");
                        let screen = window.is_none().then_some((src_w, src_h, src_fmt));
                        match AreaPipe::open(&gfx, &cfg, &enc_opts, spec, screen, &mut shared.encoders.lock()) {
                            Ok(p) => {
                                log::info!(
                                    "[lastshot] area recording: {}x{} at {},{} as {}x{}, {} ({})",
                                    p.spec.w,
                                    p.spec.h,
                                    p.spec.x,
                                    p.spec.y,
                                    p.enc.dimensions().0,
                                    p.enc.dimensions().1,
                                    p.enc.candidate,
                                    if p.cap.is_some() { "its own Graphics Capture" } else { "cut from the screen picture" }
                                );
                                *shared.area.format.lock() = Some((area_seq, p.enc.header.clone()));
                                area = Some(p);
                            }
                            Err(e) => {
                                log::warn!("[lastshot] area recording could not be set up: {e}");
                                *shared.area.error.lock() = Some((area_seq, format!("{e}")));
                            }
                        }
                        // Setting up took a moment: no burst of catch-up frames.
                        next_deadline = Instant::now() + frame_interval;
                    }
                }

                // ---- the extra output (taps) starts, changes or ends
                // Opened on a helper thread: the replay never waits for it.
                let extra_seq = crate::media::tap::EXTRA.seq.load(Ordering::Acquire);
                if extra_seq != extra_seen {
                    extra_seen = extra_seq;
                    extra = None;
                    // An open still running for an older request is left to
                    // finish; its result is dropped (nobody receives it).
                    extra_job = None;
                    let want = crate::media::tap::EXTRA.want.lock().clone();
                    if let Some(spec) = want {
                        let mut d = D3D11_TEXTURE2D_DESC::default();
                        unsafe { converter.input().GetDesc(&mut d) };
                        extra_job = Some(ExtraPipe::spawn_open(
                            extra_seq,
                            &gfx,
                            &cfg,
                            &enc_opts,
                            spec,
                            (d.Width, d.Height, d.Format),
                            Arc::clone(&extra_memory),
                        ));
                    }
                }
                if let Some(job) = extra_job.as_ref() {
                    match job.rx.try_recv() {
                        Err(std::sync::mpsc::TryRecvError::Empty) => {}
                        Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                            crate::media::tap::extra_failed(job.seq, "the extra output's set-up ended without an answer".into());
                            extra_job = None;
                        }
                        Ok(SendPipe(r)) => {
                            let seq = job.seq;
                            extra_job = None;
                            match r {
                                Ok(p) => {
                                    let (w, h) = p.enc.dimensions();
                                    log::info!(
                                        "[lastshot] extra output: {w}x{h} at {} fps, {} kbps, {}",
                                        p.fps,
                                        p.bitrate,
                                        p.enc.candidate
                                    );
                                    // The format first: a tap that sees Running
                                    // finds the new header already.
                                    crate::media::tap::emit_format(crate::media::tap::Source::Extra, &p.enc.header);
                                    crate::media::tap::extra_opened(seq, w, h, p.fps, &p.enc.info.friendly_name, p.enc.info.hardware, p.bitrate);
                                    extra = Some(p);
                                }
                                Err(e) => {
                                    log::warn!("[lastshot] the extra output could not be set up: {e}");
                                    crate::media::tap::extra_failed(seq, format!("{e}"));
                                }
                            }
                        }
                    }
                }

                let submit_start = Instant::now();
                let mut composed = false;
                CAPTURE_AT.set("reading the screen");

                // ---- the screen picture (full screen, or a window to crop)
                let needs_screen = window.as_ref().map(|w| w.wants_screen()).unwrap_or(true);
                let mut screen: Option<ID3D11Texture2D> = None;
                let mut acquired = false;
                if needs_screen {
                    // ---- silent stalls and changed screens (every 200 ms)
                    if !synthetic && gfx.duplication.is_some() && stall_checked.elapsed() >= Duration::from_millis(200) {
                        let now = Instant::now();
                        stall_checked = now;
                        let fg = foreground_on(gfx.monitor);
                        if fg != fg_seen {
                            fg_seen = fg;
                            if fg.is_some() {
                                stall.foreground_changed(now);
                            }
                        }
                        if gfx.factory_stale() {
                            // Screens or graphics cards changed (plugged in or
                            // out, a laptop switched GPUs). Only a duplication
                            // that is failing (errors, or waiting for a picture
                            // after a loss) is set up again, never while a game
                            // holds exclusive full screen; an idle desktop that
                            // sends nothing just takes a fresh factory (review:
                            // a hot-plug rebuilt the encoder for nothing).
                            if (dup_errs > 0 || no_pic.waiting()) && !crate::frames::d3d_exclusive() {
                                log::info!("[lastshot] the PC's screens or graphics cards changed and this screen's duplication is failing; setting capture up again");
                                shared.set_state(EngineState::Recovering);
                                encoder.flush();
                                COUNTERS.full(Cause::Stalled);
                                rebuild_wait = full_backoff.lock().fail(now);
                                continue 'outer;
                            }
                            log::info!("[lastshot] the PC's screens or graphics cards changed; this screen's duplication is fine, capture goes on");
                            gfx.refresh_factory();
                        }
                        let why = stall.check(now, || {
                            if fs_cache.0.is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_secs(1)) {
                                let full = crate::frames::fullscreen_app().is_some_and(|(r, _)| r == screen_rect) && !crate::frames::d3d_exclusive();
                                fs_cache = (Some(now), full);
                            }
                            fs_cache.1
                        });
                        if let Some(why) = why {
                            log::info!("[lastshot] desktop duplication may be stalled ({}); setting it up again on the same device", why.key());
                            stall.refreshed(now, why);
                            COUNTERS.in_place(Cause::Stalled);
                            gfx.duplication = None;
                            if redup_at.is_none() {
                                redup_at = Some((now, Cause::Stalled));
                            }
                        }
                    }
                    // ---- a lost duplication is set up again in place (R2)
                    if let Some((at, cause)) = redup_at {
                        let now = Instant::now();
                        if now >= at && no_pic.waiting() && (no_pic.stuck(now) || no_pic.say(now)) && (synthetic || !secure_desktop_active()) {
                            // Repairs that bring no picture back: say so, and
                            // past the limit set everything up again, in an
                            // exclusive game too (a stale output, a screen
                            // plugged in or out). It counts toward Automatic's
                            // switch to Graphics Capture.
                            if shared.notice.read().as_deref() != Some(NO_PICTURE_NOTICE) {
                                *shared.notice.write() = Some(NO_PICTURE_NOTICE.into());
                            }
                            if no_pic.stuck(now) {
                                log::warn!("[lastshot] repairing desktop duplication in place brought no picture back; setting the whole capture up again");
                                dup_failures += 1;
                                dup_why = "no picture after setting duplication up again".into();
                                shared.set_state(EngineState::Recovering);
                                encoder.flush();
                                COUNTERS.full(cause);
                                rebuild_wait = full_backoff.lock().fail(now);
                                continue 'outer;
                            }
                        }
                        if now >= at {
                            CAPTURE_AT.set("setting desktop duplication up again");
                            match gfx.reduplicate() {
                                Ok(m) if m == (gfx.src_width, gfx.src_height, gfx.src_format) => {
                                    COUNTERS.in_place(cause);
                                    // A frame has still to follow (NoPicture);
                                    // the old duplication's last picture is
                                    // not used again.
                                    no_pic.repaired();
                                    last_screen = None;
                                    redup_at = None;
                                    dup_ok = 0;
                                    dup_errs = 0;
                                    if cheap_backoff.streak() <= 1 {
                                        log::info!("[lastshot] desktop duplication set up again on the same device ({}): the encoder and the replay go on", cause.key());
                                    }
                                    if secure_said {
                                        secure_said = false;
                                        log::info!("[lastshot] the secure screen closed; capturing again");
                                    }
                                    if shared.notice.read().as_deref() == Some(SECURE_NOTICE) {
                                        *shared.notice.write() = encoder.info.notice.clone();
                                    }
                                    shared.set_state(EngineState::Buffering);
                                }
                                Ok((w, h, _)) => {
                                    log::info!("[lastshot] the screen is now {w}x{h} (was {}x{}); setting capture up again", gfx.src_width, gfx.src_height);
                                    shared.set_state(EngineState::Recovering);
                                    encoder.flush();
                                    COUNTERS.full(Cause::ScreenChanged);
                                    rebuild_wait = full_backoff.lock().fail(now);
                                    continue 'outer;
                                }
                                Err(e) => {
                                    if gfx.device_removed() {
                                        say_driver_reset(&shared, &mut tdr_said);
                                        shared.set_state(EngineState::Recovering);
                                        encoder.flush();
                                        COUNTERS.full(Cause::DeviceRemoved);
                                        rebuild_wait = full_backoff.lock().fail(now);
                                        continue 'outer;
                                    }
                                    if !synthetic && secure_desktop_active() {
                                        // The lock screen or an admin prompt:
                                        // polled cheaply, never escalated.
                                        if !secure_said {
                                            secure_said = true;
                                            log::info!("[lastshot] Windows' secure screen is showing (lock screen or an admin prompt); the replay waits for it to close ({e})");
                                        }
                                        *shared.notice.write() = Some(SECURE_NOTICE.into());
                                        shared.set_state(EngineState::Recovering);
                                        redup_at = Some((now + Duration::from_millis(250), cause));
                                        no_pic.hold(now);
                                    } else {
                                        let wait = cheap_backoff.fail(now);
                                        let exclusive = crate::frames::d3d_exclusive();
                                        if !exclusive && cheap_backoff.streak() >= 12 {
                                            // Not a game holding the screen and
                                            // it keeps failing: the device may
                                            // be at fault; make everything again.
                                            log::warn!("[lastshot] desktop duplication still does not start ({e}); setting the whole capture up again");
                                            if !secure_desktop_active() {
                                                dup_failures += 1;
                                                dup_why = format!("{e}");
                                            }
                                            shared.set_state(EngineState::Recovering);
                                            encoder.flush();
                                            COUNTERS.full(cause);
                                            rebuild_wait = full_backoff.lock().fail(now);
                                            continue 'outer;
                                        }
                                        if cheap_backoff.streak() == 2 {
                                            log::info!("[lastshot] desktop duplication does not start yet ({e}); trying again, waiting longer each time (up to 4 s)");
                                        }
                                        redup_at = Some((now + wait, cause));
                                    }
                                }
                            }
                        }
                    }
                    if let Some(s) = gfx.synth.as_ref() {
                        screen = Some(s.frame(&gfx.context, clock.now_hns()));
                    } else if let Some(dup) = gfx.duplication.clone() {
                        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                        let mut resource: Option<IDXGIResource> = None;
                        super::dup_alive();
                        match unsafe { dup.AcquireNextFrame(0, &mut frame_info, &mut resource) } {
                            Ok(()) => {
                                acquired = true;
                                if no_pic.waiting() && resource.is_some() {
                                    if let Some(d) = no_pic.frame(Instant::now()) {
                                        COUNTERS.no_picture_ms.fetch_add(d.as_millis() as u64, Ordering::Relaxed);
                                    }
                                }
                                // Only a presented frame says the screen is
                                // composed and seen; a pointer-only update or
                                // a timeout (a screen nothing composes, true
                                // exclusive) says nothing.
                                if let Some(ok) = super::dup_signal(true, frame_info.LastPresentTime) {
                                    super::dup_saw(ok);
                                    stall.present(Instant::now());
                                }
                                dup_clean(&mut dup_ok, &mut dup_errs, &mut dup_failures);
                                if let Some(c) = cursor.as_mut() {
                                    c.update(&dup, &gfx.device, &gfx.context, &frame_info);
                                }
                                if let Some(res) = resource.as_ref() {
                                    match res.cast::<ID3D11Texture2D>() {
                                        Ok(t) => {
                                            // The hub's screen check, only while
                                            // one asks (a key press over a game).
                                            crate::screen_probe::on_replay_frame(
                                                &gfx.device,
                                                &gfx.context,
                                                &t,
                                                (gfx.desktop.left, gfx.desktop.top, gfx.desktop.right, gfx.desktop.bottom),
                                            );
                                            last_screen = Some(t.clone());
                                            screen = Some(t);
                                        }
                                        Err(e) => log::warn!("[lastshot] frame cast failed: {e}"),
                                    }
                                }
                            }
                            Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                                // Nothing changed on screen. Re-encode the previous
                                // surface so the timeline stays constant-frame-rate.
                                // A repaired duplication that only ever times
                                // out gives no picture: the check before the
                                // next repair handles it.
                                if no_pic.waiting() && redup_at.is_none() && no_pic.stuck(Instant::now()) {
                                    redup_at = Some((Instant::now(), Cause::DupErrors));
                                }
                                dup_clean(&mut dup_ok, &mut dup_errs, &mut dup_failures);
                                screen = last_screen.clone();
                            }
                            Err(e) if is_device_lost(&e) => {
                                super::dup_saw(false);
                                let _ = unsafe { dup.ReleaseFrame() };
                                shared.device_resets.fetch_add(1, Ordering::Relaxed);
                                let now = Instant::now();
                                let secure = secure_desktop_active();
                                let exclusive = !synthetic && crate::frames::d3d_exclusive();
                                if dup_ok < DUP_HEALTHY_ACQUIRES && !secure && !exclusive {
                                    // Lost before it ever ran well: counts toward
                                    // Automatic's switch to Graphics Capture
                                    // (the lock screen and a game holding the
                                    // screen never do).
                                    dup_failures += 1;
                                    dup_why = format!("{e}");
                                }
                                let code = e.code();
                                let tdr = gfx.device_removed()
                                    || code == DXGI_ERROR_DEVICE_REMOVED
                                    || code == DXGI_ERROR_DEVICE_RESET
                                    || code == DXGI_ERROR_DEVICE_HUNG;
                                let fall_back = dup_fallback_due(&cfg, dup_failures);
                                if tdr || fall_back || code != DXGI_ERROR_ACCESS_LOST {
                                    // The device itself (a driver reset), the
                                    // switch to Graphics Capture, or an error we
                                    // cannot repair in place: everything again.
                                    let cause = if tdr {
                                        Cause::DeviceRemoved
                                    } else if fall_back {
                                        Cause::MethodSwitch
                                    } else {
                                        Cause::DupErrors
                                    };
                                    log::warn!("[lastshot] device lost during acquire ({}): {e}", cause.key());
                                    if tdr {
                                        say_driver_reset(&shared, &mut tdr_said);
                                    }
                                    shared.set_state(EngineState::Recovering);
                                    encoder.flush();
                                    COUNTERS.full(cause);
                                    // Going to Graphics Capture is no failure
                                    // of the device: no wait (the session's
                                    // DupProbe keeps it from looping).
                                    rebuild_wait = if cause == Cause::MethodSwitch { Duration::ZERO } else { full_backoff.lock().fail(now) };
                                    continue 'outer;
                                }
                                // DXGI_ERROR_ACCESS_LOST ("The keyed mutex was
                                // abandoned"): only the duplication is gone. A
                                // new one on the same device; the encoder, the
                                // stream and a running recording go on.
                                gfx.duplication = None;
                                let wait = cheap_backoff.fail(now);
                                if cheap_backoff.streak() == 1 {
                                    log::info!("[lastshot] desktop duplication was lost ({e}); setting it up again on the same device");
                                }
                                if exclusive && !exclusive_said {
                                    exclusive_said = true;
                                    log::info!("[lastshot] a game holds the screen in exclusive full screen: desktop duplication is set up again on the same device, waiting longer each time (never a new device or encoder for it)");
                                }
                                redup_at = Some((now + wait, Cause::AccessLost));
                                no_pic.lost(now);
                                continue;
                            }
                            Err(e) => {
                                super::dup_saw(false);
                                dup_errs += 1;
                                dup_ok = 0;
                                if dup_errs == 1 {
                                    log::warn!("[lastshot] acquire error: {e}");
                                }
                                shared.dropped_frames.fetch_add(1, Ordering::Relaxed);
                                let _ = unsafe { dup.ReleaseFrame() };
                                // A duplication that only fails (seen on remote
                                // display adapters, and in exclusive games as
                                // "invalid call") is set up again: soon in an
                                // exclusive game (each failure drops a frame).
                                let exclusive = dup_errs == DUP_ERRORS_TO_REPAIR_EXCLUSIVE
                                    && !synthetic
                                    && crate::frames::d3d_exclusive();
                                if dup_errs == DUP_ERRORS_TO_REPAIR_EXCLUSIVE && exclusive || dup_errs >= DUP_ERRORS_TO_REPAIR {
                                    let now = Instant::now();
                                    if exclusive {
                                        if !exclusive_said {
                                            exclusive_said = true;
                                            log::info!("[lastshot] a game holds the screen in exclusive full screen: desktop duplication is set up again on the same device, waiting longer each time (never a new device or encoder for it)");
                                        }
                                    } else {
                                        exclusive_said = false;
                                        if !secure_desktop_active() {
                                            dup_failures += 1;
                                            dup_why = format!("{e}");
                                        }
                                    }
                                    shared.device_resets.fetch_add(1, Ordering::Relaxed);
                                    if dup_fallback_due(&cfg, dup_failures) {
                                        log::warn!("[lastshot] desktop duplication failed {dup_errs} times in a row ({e}); switching the capture method");
                                        shared.set_state(EngineState::Recovering);
                                        encoder.flush();
                                        COUNTERS.full(Cause::MethodSwitch);
                                        rebuild_wait = Duration::ZERO;
                                        continue 'outer;
                                    }
                                    let wait = cheap_backoff.fail(now);
                                    if cheap_backoff.streak() == 1 {
                                        log::warn!("[lastshot] desktop duplication failed {dup_errs} times in a row ({e}); setting it up again on the same device");
                                    }
                                    gfx.duplication = None;
                                    dup_errs = 0;
                                    redup_at = Some((now + wait, Cause::DupErrors));
                                    no_pic.lost(now);
                                }
                                continue;
                            }
                        }
                    } else if gfx.wgc.is_some() {
                        if gfx.wgc.as_ref().map(|c| c.is_closed()).unwrap_or(false) {
                            // The monitor went away (unplugged, mode change).
                            shared.set_state(EngineState::Recovering);
                            encoder.flush();
                            COUNTERS.full(Cause::ScreenChanged);
                            rebuild_wait = full_backoff.lock().fail(Instant::now());
                            continue 'outer;
                        }
                        let (tex, fresh) = gfx.wgc_frame();
                        screen = tex;
                        if fresh {
                            wgc_stale.frame(Instant::now());
                        }
                        if window.is_none() {
                            // The screen's mode changed under Graphics Capture
                            // (a game took another resolution): set up again
                            // at the new size; the encoder keeps its size.
                            if let Some(sz) = gfx.wgc_frame_size() {
                                if sz != (src_w, src_h) && sz.0 > 0 && sz.1 > 0 {
                                    log::info!("[lastshot] the screen's picture is now {}x{} (was {src_w}x{src_h}); setting capture up again", sz.0, sz.1);
                                    shared.set_state(EngineState::Recovering);
                                    encoder.flush();
                                    COUNTERS.full(Cause::ScreenChanged);
                                    rebuild_wait = full_backoff.lock().fail(Instant::now());
                                    continue 'outer;
                                }
                            }
                            // No new frame for a long while: the session may
                            // be stuck (it was, after the lock screen, and
                            // recorded one black frame for hours). A new
                            // session costs a few ms; a still screen just
                            // gets the same picture again. A screen that
                            // stays still is asked less often each time (10,
                            // 20, 40, then every 80 s) until frames come (L-09).
                            // Only a real frame resets it (StaleRestart; the
                            // restart itself never does).
                            let now = Instant::now();
                            if wgc_stale.due(now) {
                                if secure_desktop_active() {
                                    wgc_stale.put_off(now);
                                } else {
                                    log::debug!("[lastshot] Graphics Capture sent nothing for {} s; starting it again", wgc_stale.interval().as_secs());
                                    wgc_stale.restarted(now);
                                    wgc_restarted_at = now;
                                    gfx.restart_wgc(cfg.capture_cursor);
                                    COUNTERS.in_place(Cause::ScreenChanged);
                                }
                            }
                        }
                        // Asked at most every 250 ms (the memory is behind a lock).
                        if wgc_watch && (probe_now || probe_checked.elapsed() >= Duration::from_millis(250)) {
                            probe_checked = Instant::now();
                            let now = Instant::now();
                            let due = std::mem::take(&mut probe_now) || with_probe(monitor_index, None, |p| p.due(now));
                            // A game in full screen (exclusive or not): no try
                            // (a new duplication can knock it out of
                            // independent flip, and an exclusive game makes
                            // every try fail), and no miss counted (review).
                            let busy = due && (secure_desktop_active() || crate::frames::d3d_exclusive() || crate::frames::fullscreen_app().is_some());
                            if busy {
                                with_probe(monitor_index, None, |p| p.put_off(now));
                            } else if due {
                                CAPTURE_AT.set("trying desktop duplication again");
                                let delivered = gfx.duplication_delivers();
                                let misses = with_probe(monitor_index, None, |p| {
                                    p.tried(Instant::now(), delivered);
                                    p.misses()
                                });
                                // The try took a moment: no burst of catch-up frames.
                                next_deadline = Instant::now() + frame_interval;
                                if delivered {
                                    log::info!("[lastshot] desktop duplication gives frames again on this screen; leaving Graphics Capture (one more failure goes straight back)");
                                    // One failure, not three, takes it back to
                                    // Graphics Capture: a flap costs a moment.
                                    dup_failures = DUP_FAILURES_TO_FALL_BACK - 1;
                                    dup_why = "it failed again right after Graphics Capture was left".into();
                                    dup_fallback_said = false;
                                    shared.set_state(EngineState::Recovering);
                                    encoder.flush();
                                    COUNTERS.full(Cause::MethodSwitch);
                                    // A method switch is no failure: no wait.
                                    rebuild_wait = Duration::ZERO;
                                    continue 'outer;
                                }
                                if let Some(line) = dup_probe_line(monitor_index) {
                                    log::info!("[lastshot] desktop duplication still gives no frame (try {misses}). {line}");
                                }
                            }
                        }
                    }
                }

                let texture: Option<ID3D11Texture2D> = match window.as_mut() {
                    Some(w) => {
                        CAPTURE_AT.set("reading the window");
                        let t = w.frame(screen.as_ref(), &gfx.desktop, cursor.as_mut()).clone();
                        Some(t)
                    }
                    None => screen,
                };

                // ---- black-frame probe of the other method (full screen)
                if let Some((cap, started)) = probe_cap.as_mut() {
                    let mut verdict: Option<bool> = None;
                    let (dev, ctx) = (&gfx.device, &gfx.context);
                    cap.with_latest(|t| {
                        let _ = crate::media::compositor::SourceTexture::update(&mut probe_tex, dev, ctx, t);
                    });
                    if let Some(t) = probe_tex.as_ref() {
                        if probe_luma.is_none() {
                            probe_luma = LumaProbe::new(dev, ctx).ok();
                        }
                        if let Some(p) = probe_luma.as_mut() {
                            verdict = p.measure_now(&t.tex).map(is_black);
                        }
                    }
                    let timed_out = started.elapsed() > Duration::from_secs(2);
                    match verdict {
                        Some(false) => {
                            // Graphics Capture sees a picture, duplication
                            // does not: switch in place, keep the replay.
                            log::warn!("[lastshot] duplication gives black frames, Graphics Capture does not: switching");
                            let (cap, _) = probe_cap.take().expect("probe running");
                            gfx.adopt_wgc(cap);
                            cursor = None;
                            last_screen = None;
                            *shared.capture_method.write() = "Graphics Capture (black screen fallback)".into();
                        }
                        Some(true) => {
                            probe_cap = None;
                        }
                        None if timed_out => probe_cap = None,
                        None => {}
                    }
                    if probe_cap.is_none() {
                        probe_tex = None;
                    }
                }

                CAPTURE_AT.set("encoding");
                if let Some(tex) = texture.as_ref() {
                    // Privacy mode: no game is focused, so this frame is dropped
                    // before the encoder — the ring can never hold desktop
                    // footage. When the gate lifts, the next frame is forced to
                    // a key frame so the buffer restarts cleanly.
                    let sample_luma = window.is_none() && last_luma.elapsed() >= Duration::from_secs(1);
                    let mut dark: Option<f32> = None;
                    if shared.privacy_gate.load(Ordering::Acquire) {
                        was_gated = true;
                        // Nothing goes to the replay, but an area recording
                        // the user started, or the extra output, still needs
                        // the picture (the extra output not for privacy: it
                        // is black then, `media::tap`).
                        let extra_sees = extra.is_some() && !shared.privacy_wanted.load(Ordering::Acquire);
                        if (window.is_none() && area.as_ref().is_some_and(|a| a.cap.is_none())) || extra_sees {
                            converter.compose(tex, |t| {
                                if window.is_none() {
                                    if let Some(c) = cursor.as_mut() {
                                        c.draw_on(&gfx.device, &gfx.context, t);
                                    }
                                }
                                layers.draw_on(&gfx.device, &gfx.context, t, &shared.layers);
                            });
                            composed = true;
                        }
                    } else if let Err(e) = converter.convert_with(tex, |t| {
                        // Before the pointer and layers are drawn on it.
                        if sample_luma {
                            if luma.is_none() {
                                luma = LumaProbe::new(&gfx.device, &gfx.context).ok();
                            }
                            dark = luma.as_mut().and_then(|p| p.sample(t));
                        }
                        if window.is_none() {
                            if let Some(c) = cursor.as_mut() {
                                c.draw_on(&gfx.device, &gfx.context, t);
                            }
                        }
                        layers.draw_on(&gfx.device, &gfx.context, t, &shared.layers);
                    }) {
                        log::warn!("[lastshot] color convert failed: {e}");
                        shared.dropped_frames.fetch_add(1, Ordering::Relaxed);
                    } else {
                        composed = true;
                        if sample_luma {
                            last_luma = Instant::now();
                            if let Some(d) = dark {
                                // Kept for the saved clip's own check.
                                crate::media::selfcheck::note_picture(crate::media::selfcheck::PictureSample {
                                    pts_hns: clock.now_hns(),
                                    black: is_black(d),
                                    print: luma.as_ref().map(|p| p.last_print).unwrap_or(0),
                                });
                                match black_watch.on_sample(is_black(d)) {
                                    WatchAction::ProbeOther if gfx.duplication.is_none() && gfx.wgc.is_some() => {
                                        // Black on Graphics Capture: try
                                        // duplication now, and give the
                                        // session a fresh start meanwhile.
                                        log::warn!("[lastshot] Graphics Capture gives black frames; trying desktop duplication and a new capture session");
                                        probe_now = true;
                                        if wgc_restarted_at.elapsed() >= Duration::from_secs(WGC_STALE_SECS) {
                                            wgc_restarted_at = Instant::now();
                                            gfx.restart_wgc(cfg.capture_cursor);
                                        }
                                    }
                                    WatchAction::ProbeOther => {
                                        if gfx.duplication.is_some()
                                            && cfg.display_method == DisplayMethod::Auto
                                            && probe_cap.is_none()
                                        {
                                            probe_cap = crate::media::wincap::WindowCapture::for_monitor(
                                                &gfx.device,
                                                gfx.monitor,
                                                cfg.capture_cursor,
                                            )
                                            .ok()
                                            .map(|c| (c, Instant::now()));
                                        }
                                    }
                                    WatchAction::Notice => *shared.notice.write() = Some(BLACK_NOTICE.into()),
                                    WatchAction::ClearNotice => *shared.notice.write() = None,
                                    WatchAction::None => {}
                                }
                            }
                        }
                        if shared.preview.wanted() {
                            if previewer.is_none() {
                                previewer = crate::media::preview::Previewer::new(&gfx.device, &gfx.context).ok();
                            }
                            if let Some(p) = previewer.as_mut() {
                                p.capture(converter.input(), &shared.preview);
                            }
                        } else if previewer.is_some() && !shared.preview.recently_wanted() {
                            previewer = None;
                        }
                        if was_gated {
                            shared.take_gap();
                            force_key = true;
                            was_gated = false;
                        }
                        if let Some(ms) = sleep_watch.check() {
                            // A save never spans the sleep: the part before
                            // it goes (memory and disk), the next frame is a
                            // key frame.
                            let old = shared.ring.lock().take_all();
                            log::info!(
                                "[lastshot] the PC slept for {} s: the replay starts again from here ({} frames from before the sleep let go)",
                                ms / 1000,
                                old.0.len()
                            );
                            drop(old);
                            force_key = true;
                        }
                        if shared.force_key_request.swap(false, Ordering::AcqRel) {
                            force_key = true;
                        }
                        // Constant frame rate: stamp the frame on the fps
                        // grid (REC-036). Players then see an even cadence,
                        // and a late frame leaves a one-slot gap instead of
                        // jitter on every frame.
                        let pts = cfr_pts(clock.now_hns(), grid_fps, last_pts);
                        last_pts = pts;
                        let submit_ns = submit_start.elapsed().as_nanos() as u64;
                        let encode_start = Instant::now();

                        let ring = Arc::clone(&shared.ring);
                        let mut push = |slice: &[u8], pts: i64, dur: i64, key: bool| {
                            let pkt = EncodedPacket {
                                track: TrackKind::Video,
                                data: Arc::from(slice),
                                pts_hns: pts,
                                duration_hns: dur,
                                keyframe: key,
                                generation, atrack: 0,
                            };
                            crate::media::tap::emit(crate::media::tap::Source::Replay, &pkt);
                            ring.lock().push(pkt);
                        };

                        // Collect anything the encoder finished since the last
                        // frame first, so a full output queue never stops it
                        // from asking for this frame.
                        if let Err(e) = encoder.drain(&mut push) {
                            if !shared.stop_requested.load(Ordering::Acquire) {
                                log::warn!("[lastshot] encoder drain failed: {e}");
                            }
                        }

                        // Only frames the encoder actually took count as
                        // encoded; the rest are drops, and a pending key frame
                        // request stays armed for the next frame.
                        let accepted =
                            match encoder.submit(&converter.nv12, pts, frame_hns, force_key) {
                                Ok(true) => {
                                    force_key = false;
                                    true
                                }
                                Ok(false) => false,
                                Err(e) => {
                                    log::warn!("[lastshot] encoder submit failed: {e}");
                                    false
                                }
                            };
                        if !accepted {
                            shared.dropped_frames.fetch_add(1, Ordering::Relaxed);
                            if !accepted_any {
                                refused += 1;
                                if refused >= cfg.target_fps.max(1) * 2 {
                                    log::warn!("[lastshot] {} took no frames; trying the next encoder", encoder.candidate);
                                    shared.encoders.lock().failed(&encoder.candidate, "it opened but took no frames", Instant::now());
                                    // It opened but did not work: a failure, not an open that worked.
                                    if COUNTERS.encoder_opens.load(Ordering::Relaxed) > 0 {
                                        COUNTERS.encoder_opens.fetch_sub(1, Ordering::Relaxed);
                                    }
                                    COUNTERS.encoder_open_failures.fetch_add(1, Ordering::Relaxed);
                                    COUNTERS.full(Cause::EncoderRefused);
                                    rebuild_wait = full_backoff.lock().fail(Instant::now());
                                    drop(encoder);
                                    continue 'outer;
                                }
                            }
                        } else {
                            accepted_any = true;
                        }

                        let drain = encoder.drain(&mut push);

                        if let Err(e) = drain {
                            if !shared.stop_requested.load(Ordering::Acquire) {
                                log::warn!("[lastshot] encoder drain failed: {e}");
                            }
                        }

                        if accepted {
                            shared.frames_encoded.fetch_add(1, Ordering::Relaxed);
                            fps_frames += 1;
                        }
                        shared
                            .encode_ns_total
                            .fetch_add(encode_start.elapsed().as_nanos() as u64, Ordering::Relaxed);
                        shared.submit_ns_total.fetch_add(submit_ns, Ordering::Relaxed);
                    }
                }

                // ---- a still of the screen (the snip in a full-screen game)
                if composed && window.is_none() {
                    if let Some(tx) = shared.screen_shot.lock().take() {
                        if let Some(shot) = read_bgra(&gfx.device, &gfx.context, converter.input()) {
                            let _ = tx.send(shot);
                        }
                    }
                }

                // ---- the extra output's frame (the same composed picture;
                // black while the replay is paused for privacy, half rate
                // while the resource guard pauses it)
                if let Some(x) = extra.as_mut() {
                    let private = shared.privacy_wanted.load(Ordering::Acquire) && shared.privacy_gate.load(Ordering::Acquire);
                    let input = if private { None } else { composed.then(|| converter.input()) };
                    if private || input.is_some() {
                        CAPTURE_AT.set("encoding the extra output");
                        // Step 3 is the guard's pause (GATE_PROTECT).
                        let slow = shared.protect_level.load(Ordering::Relaxed) >= 3;
                        crate::media::tap::EXTRA.slowed.store(slow, Ordering::Relaxed);
                        if let Some(why) = x.frame(input, clock.now_hns(), generation, slow) {
                            log::warn!("[lastshot] the extra output stopped: {why}");
                            extra_memory.lock().failed(&x.enc.candidate, "it stopped giving pictures", Instant::now());
                            crate::media::tap::extra_failed(x.seq, why);
                            extra = None;
                        }
                    }
                }

                // ---- the area recording's frame
                if let Some(a) = area.as_mut() {
                    CAPTURE_AT.set("encoding the area");
                    let screen = (a.cap.is_none() && composed && window.is_none()).then(|| converter.input());
                    if a.cap.is_some() || screen.is_some() {
                        a.frame(&gfx, screen, clock.now_hns(), cfg.target_fps, generation, &shared);
                    }
                }

                // Always release an acquired frame - DXGI reference counts
                // it and refuses the next acquire otherwise.
                if acquired {
                    if let Some(dup) = gfx.duplication.as_ref() {
                        unsafe {
                            let _ = dup.ReleaseFrame();
                        }
                    }
                }

                if fps_window.elapsed() >= Duration::from_millis(500) {
                    let now = Instant::now();
                    // Frames flow: the retry streaks end after a good minute.
                    if fps_frames > 0 {
                        full_backoff.lock().good(now);
                        cheap_backoff.good(now);
                        // Duplication that runs clean a minute after it was
                        // taken back is trusted again on this screen.
                        if auto_display && gfx.duplication.is_some() && dup_ok >= DUP_HEALTHY_ACQUIRES {
                            with_probe(monitor_index, None, |p| p.clean(now));
                        }
                        if !no_pic.waiting() && sticky_notice(&shared) {
                            *shared.notice.write() = encoder.info.notice.clone();
                        }
                    }
                    *shared.capture_fps.write() =
                        fps_frames as f32 / fps_window.elapsed().as_secs_f32();
                    fps_frames = 0;
                    fps_window = Instant::now();
                    if let Some(w) = window.as_ref() {
                        let label = w.method_label();
                        if *shared.capture_method.read() != label {
                            *shared.capture_method.write() = label.to_string();
                        }
                    }
                    slow_tick = slow_tick.wrapping_add(1);
                    if slow_tick % 4 == 0 {
                        // R3: the replay keeps the PC's free-memory floor.
                        let t = Instant::now();
                        trimming = super::recheck_ring_memory(&shared, &cfg, &mut squeeze);
                        super::report_counters(&shared, false);
                        // A slow reading: no burst of catch-up frames after it.
                        if t.elapsed() > frame_interval / 4 {
                            next_deadline = Instant::now() + frame_interval;
                        }
                    }
                    // B-10: a fallback encoder runs and no game is in front:
                    // is the better one free again? (every 5 s at most; the
                    // memory spaces the tries out further).
                    if slow_tick % 10 == 0
                        && !synthetic
                        && !shared.recording_on.load(Ordering::Acquire)
                        // Gated on the memory and the candidate order (probe_better
                        // stops at the encoder in use), not on a notice: a quiet
                        // fallback to another graphics card is tried too.
                        && shared.encoders.lock().any_quiet_retry_due(Instant::now())
                        && no_game_in_front()
                    {
                        CAPTURE_AT.set("trying the better encoder again");
                        let (w, h) = encoder.dimensions();
                        let back = HardwareEncoder::probe_better(
                            &gfx.device,
                            w,
                            h,
                            cfg.target_fps,
                            &enc_opts,
                            &gfx.adapter_name,
                            gfx.vram_mb,
                            &mut shared.encoders.lock(),
                            &encoder.candidate,
                        );
                        // The try took a moment: no burst of catch-up frames.
                        next_deadline = Instant::now() + frame_interval;
                        if back.is_some() {
                            shared.set_state(EngineState::Recovering);
                            encoder.flush();
                            COUNTERS.full(Cause::EncoderBack);
                            continue 'outer;
                        }
                    }
                }
            }
        }

        super::report_counters(&shared, true);
        crate::media::tap::extra_closed();
        CAPTURE_AT.set("shutting down Media Foundation");
        drop(session);
        shared.set_state(EngineState::Idle);
        shared.running.store(false, Ordering::Release);
        CAPTURE_AT.set("ended");
    }

    /// Needs a graphics card with an encoder, so run by hand:
    /// `cargo test --lib encoder_sessions -- --ignored --nocapture`
    #[cfg(all(test, not(feature = "headless-sim")))]
    mod encoder_sessions {
        use super::*;

        /// A capture rebuild makes a new encoder each time (a game going in
        /// and out of exclusive full screen: dozens in a session). Each must
        /// give its encode session back, or the card runs out (NVIDIA's
        /// consumer cards have a few) and the CPU encodes for the rest of the run.
        #[test]
        #[ignore]
        fn twenty_rebuilds_never_run_the_card_out_of_sessions() {
            let _mf = MfSession::new().expect("Media Foundation");
            let gfx = GraphicsStack::create(0, ScreenMode::Synthetic, false).expect("a graphics card");
            let opts = EncoderOpts {
                codec: Codec::H264,
                bitrate_kbps: 8_000,
                rate_control: RateControl::default(),
                cqp_level: 23,
                keyframe_seconds: 2.0,
                preset: EncoderPreset::default(),
                backend: EncoderBackend::default(),
                performance_mode: true,
            };
            let first = HardwareEncoder::create(&gfx.device, 1280, 720, 60, &opts, &gfx.adapter_name, gfx.vram_mb, &mut EncoderMemory::default()).expect("an encoder");
            if !first.info.hardware {
                eprintln!("no hardware encoder on this PC: nothing to check");
                return;
            }
            drop(first);
            for i in 0..20 {
                let e = HardwareEncoder::create(&gfx.device, 1280, 720, 60, &opts, &gfx.adapter_name, gfx.vram_mb, &mut EncoderMemory::default()).expect("an encoder");
                assert!(e.info.hardware, "rebuild {i}: the card's encoder would not start again ({:?})", e.info);
                drop(e);
            }
            assert_eq!(HW_SESSIONS.load(Ordering::Relaxed), 0);
        }
    }
}

// ===========================================================================
//                  CROSS-PLATFORM / SIMULATION IMPLEMENTATION
// ===========================================================================
//
// Compiled on non-Windows hosts (or with `--features headless-sim`) so the IPC
// surface, ring-buffer logic and the entire UI remain testable off-Windows.

#[cfg(any(not(windows), feature = "headless-sim"))]
mod sim {
    use super::*;

    pub(super) fn rss_bytes() -> u64 {
        18 * 1024 * 1024
    }

    pub(super) fn boost_thread(_performance_mode: bool) {}

    pub(crate) fn dup_probe_line(_monitor: u32) -> Option<String> {
        None
    }

    pub(crate) fn hardware_sessions() -> u32 {
        0
    }

    pub(super) fn encoder_caps() -> EncoderCaps {
        EncoderCaps {
            codecs: vec![CodecCaps { codec: Codec::H264, hardware: Vec::new(), software: true }],
            sessions: 0,
        }
    }

    pub(super) fn capture_loop(
        shared: Arc<SharedState>,
        cfg: RecorderConfig,
        fmt: Arc<Mutex<Option<VideoFormatHeader>>>,
        _clock: Arc<super::QpcClock>,
    ) {
        // A small real H.264 stream, so saved files play.
        // Whole macroblocks (the test stream asserts it; 180 made the
        // simulated capture thread panic at once).
        let (w, h) = (320, 192);
        let stream = crate::media::container::testdata::H264Stream::new(w, h);

        *shared.encoder.write() = EncoderInfo {
            vendor: EncoderVendor::MediaFoundationSoftware,
            friendly_name: "Synthetic pipeline (headless-sim)".into(),
            codec: cfg.codec.as_str().into(),
            hardware: false,
            adapter_name: "Virtual Adapter".into(),
            dedicated_vram_mb: 0,
            notice: None,
            detail: String::new(),
        };
        *shared.dimensions.write() = (w, h);
        super::publish_format(
            &shared,
            &fmt,
            VideoFormatHeader {
                width: w,
                height: h,
                fps_num: cfg.target_fps,
                fps_den: 1,
                bitrate: cfg.bitrate_kbps * 1000,
                profile: 66,
                codec: 0,
                sequence_header: stream.header(),
            },
        );
        shared.set_state(EngineState::Buffering);

        let frame_hns = HNS_PER_SECOND / cfg.target_fps.max(1) as i64;
        let interval = Duration::from_secs_f64(1.0 / cfg.target_fps.max(1) as f64);
        // On the engine's clock (0 for a fresh one), so a restart that keeps
        // the history continues its time line.
        let mut pts = _clock.now_hns().max(0);
        let mut n = 0u64;
        let mut was_gated = false;
        let generation = shared.generation.load(Ordering::Acquire);
        let start = Instant::now();
        // The extra output (taps): the same synthetic picture, its own GOP.
        let mut extra_seen = 0u32;
        let mut extra_on = false;
        let mut extra_n = 0u32;
        let mut extra_tick = 0u32;
        let mut extra_pts = pts;
        let header = stream.header();

        while !shared.stop_requested.load(Ordering::Acquire) {
            {
                use crate::media::tap;
                let seq = tap::EXTRA.seq.load(Ordering::Acquire);
                if seq != extra_seen {
                    extra_seen = seq;
                    extra_n = 0;
                    let want = tap::EXTRA.want.lock().clone();
                    extra_on = want.is_some();
                    if let Some(s) = want {
                        let fmt = VideoFormatHeader {
                            width: w,
                            height: h,
                            fps_num: cfg.target_fps,
                            fps_den: 1,
                            bitrate: s.bitrate_kbps * 1000,
                            profile: 66,
                            codec: 0,
                            sequence_header: header.clone(),
                        };
                        tap::emit_format(tap::Source::Extra, &fmt);
                        tap::extra_opened(seq, w, h, cfg.target_fps, "Synthetic pipeline (headless-sim)", false, s.bitrate_kbps);
                    }
                }
                // The guard's pause halves its rate, as on Windows.
                let slow = shared.protect_level.load(Ordering::Relaxed) >= 3;
                tap::EXTRA.slowed.store(slow, Ordering::Relaxed);
                extra_tick = extra_tick.wrapping_add(1);
                if extra_on && !(slow && extra_tick % 2 == 1) {
                    let gop = (cfg.target_fps.max(1) * 2).max(1);
                    if tap::EXTRA.force_key.swap(false, Ordering::AcqRel) {
                        extra_n = 0;
                    }
                    let (au, key) = stream.frame(extra_n, gop);
                    extra_n += 1;
                    let pkt = EncodedPacket {
                        track: TrackKind::Video,
                        data: Arc::from(au.into_boxed_slice()),
                        pts_hns: extra_pts,
                        duration_hns: frame_hns,
                        keyframe: key,
                        generation, atrack: 0,
                    };
                    tap::EXTRA.frames.fetch_add(1, Ordering::Relaxed);
                    tap::emit(tap::Source::Extra, &pkt);
                }
                extra_pts += frame_hns;
            }
            // Privacy mode: no game focused → nothing enters the ring buffer.
            if shared.privacy_gate.load(Ordering::Acquire) {
                was_gated = true;
                std::thread::sleep(interval);
                continue;
            }
            // Resuming from a gate: restart the GOP cadence so the buffer
            // begins on a key frame again.
            if was_gated {
                shared.take_gap();
                was_gated = false;
                n = 0;
            }
            let (au, key) = stream.frame(n as u32, cfg.target_fps.max(1));
            let pkt = EncodedPacket {
                track: TrackKind::Video,
                data: Arc::from(au.into_boxed_slice()),
                pts_hns: pts,
                duration_hns: frame_hns,
                keyframe: key,
                generation, atrack: 0,
            };
            crate::media::tap::emit(crate::media::tap::Source::Replay, &pkt);
            shared.ring.lock().push(pkt);
            shared.frames_encoded.fetch_add(1, Ordering::Relaxed);
            shared.encode_ns_total.fetch_add(1_400_000, Ordering::Relaxed);
            shared.submit_ns_total.fetch_add(300_000, Ordering::Relaxed);
            pts += frame_hns;
            n += 1;
            if n % 30 == 0 {
                *shared.capture_fps.write() = n as f32 / start.elapsed().as_secs_f32().max(0.001);
            }
            std::thread::sleep(interval);
        }

        crate::media::tap::extra_closed();
        shared.set_state(EngineState::Idle);
        shared.running.store(false, Ordering::Release);
    }
}

// ---------------------------------------------------------------------------
// Platform dispatch
// ---------------------------------------------------------------------------

#[cfg(all(windows, not(feature = "headless-sim")))]
use win as platform;
#[cfg(any(not(windows), feature = "headless-sim"))]
use sim as platform;

fn capture_thread_main(
    shared: Arc<SharedState>,
    cfg: RecorderConfig,
    fmt: Arc<Mutex<Option<VideoFormatHeader>>>,
    clock: Arc<QpcClock>,
) {
    platform::capture_loop(shared, cfg, fmt, clock);
}

/// One stretch of a recording between pauses: raw engine timestamps
/// `start..end` are written shifted back by `offset`.
struct RecSegment {
    start: i64,
    end: Option<i64>,
    offset: i64,
}

/// The recording thread's links to the engine and the UI.
struct RecControl<'a> {
    stop: &'a AtomicBool,
    paused: &'a AtomicBool,
    pause_pts: &'a std::sync::atomic::AtomicI64,
    written: &'a std::sync::atomic::AtomicI64,
    info: &'a RecShared,
}

/// Test copies (`LASTSHOT_TEST_INSTANCE=1`) record a made-up picture and sound
/// instead of the screen and the PC's audio, so a test can never capture the
/// user's desktop. `LASTSHOT_REAL_CAPTURE=1` turns that off for a test that
/// records its own window: only the exact `LASTSHOT_TEST_CAPTURE=1` (the old
/// `LASTSHOT_REAL_CAPTURE` no longer does). This sits in the real capture
/// start path (the recorder, snip and the audio taps all ask it); the unit
/// tests that set only `LASTSHOT_TEST_INSTANCE` already get the made-up source.
pub fn synthetic_source() -> bool {
    synthetic_for(
        std::env::var("LASTSHOT_TEST_INSTANCE").ok().as_deref(),
        std::env::var("LASTSHOT_TEST_CAPTURE").ok().as_deref(),
    )
}

/// The rule itself, apart from the environment: a test copy never captures
/// the real screen unless it also says `LASTSHOT_TEST_CAPTURE=1`.
fn synthetic_for(test_instance: Option<&str>, test_capture: Option<&str>) -> bool {
    test_instance == Some("1") && test_capture != Some("1")
}

/// What the file writer needs to know about the engine's streams.
/// `parts`: the separate sound tracks after the mix, by name (empty: the mix alone).
fn stream_info(header: &VideoFormatHeader, with_audio: bool, parts: Vec<String>) -> crate::media::container::stream::StreamInfo {
    use crate::media::container::{stream::StreamInfo, CodecId};
    StreamInfo {
        codec: match header.codec {
            1 => CodecId::Hevc,
            2 => CodecId::Av1,
            _ => CodecId::H264,
        },
        width: header.width,
        height: header.height,
        fps_num: header.fps_num,
        fps_den: header.fps_den,
        bitrate: header.bitrate,
        header: header.sequence_header.clone(),
        audio: with_audio.then_some((
            crate::media::audio::SAMPLE_RATE,
            crate::media::audio::active_format().1,
            crate::media::audio::active_format().0 * 8,
        )),
        parts: if with_audio { parts } else { Vec::new() },
    }
}

/// Free space on the drive holding `dir` (None when it can't be read).
pub fn free_space(dir: &Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut avail = 0u64;
        unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut avail), None, None) }.ok()?;
        Some(avail)
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        None
    }
}

/// Whether `dir` is on a FAT32 drive (files stop at 4 GB there).
pub fn is_fat32(dir: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{GetVolumeInformationW, GetVolumePathNameW};
        let mut probe = dir;
        while !probe.exists() {
            match probe.parent() {
                Some(p) => probe = p,
                None => return false,
            }
        }
        let wide: Vec<u16> = probe.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut root = [0u16; 260];
        let mut fs = [0u16; 32];
        unsafe {
            if GetVolumePathNameW(PCWSTR(wide.as_ptr()), &mut root).is_err() {
                return false;
            }
            if GetVolumeInformationW(PCWSTR(root.as_ptr()), None, None, None, None, Some(&mut fs)).is_err() {
                return false;
            }
        }
        let n = fs.iter().position(|&c| c == 0).unwrap_or(fs.len());
        String::from_utf16_lossy(&fs[..n]).eq_ignore_ascii_case("FAT32")
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        false
    }
}

/// On FAT32 a file can't pass 4 GB: the recording goes on in a new file
/// before that, whatever the limits say.
pub fn fat32_options(mut o: RecordOptions) -> RecordOptions {
    const CAP: u64 = 4_000_000_000;
    if o.max_bytes == 0 || o.max_bytes > CAP {
        o.max_bytes = CAP;
    }
    o.split = true;
    o
}

/// "6.4 GB", "458 GB".
pub fn gb(bytes: u64) -> String {
    let g = bytes as f64 / 1e9;
    if g >= 10.0 {
        format!("{g:.0} GB")
    } else {
        format!("{g:.1} GB")
    }
}

fn minutes(secs: f64) -> String {
    let m = (secs / 60.0).round().max(1.0) as u64;
    if m == 1 {
        "about a minute".into()
    } else {
        format!("about {m} minutes")
    }
}

/// Room kept for finishing the file (index, last fragment) under a size limit.
const SIZE_LIMIT_MARGIN: u64 = 16 << 20;

/// The screen-recording thread: streams new ring packets into the file until
/// `stop`, skipping paused stretches (it resumes on a key frame so the file
/// stays decodable). Each poll is written and flushed, so a crash or power
/// cut loses at most about a second. It stops by itself at the time or size
/// limit, when the drive runs low, or when a write fails (full disk, drive
/// removed), always keeping what reached the disk.
/// The result of a recording thread as the written file. A failed one
/// leaves the file alone unless it is empty: what reached the disk is the
/// user's and is repaired, never removed (R-008).
fn finish_write(
    path: &Path,
    header: &VideoFormatHeader,
    fps: u32,
    joined: std::thread::Result<RResult<RecEnd>>,
    t0: Instant,
) -> RResult<ClipWriteResult> {
    let end = match joined {
        Ok(r) => r,
        Err(_) => Err(RecorderError::Other("The recording stopped because of an error inside Lastshot. What reached the drive is kept, and Lastshot repairs it.".into())),
    }
    .inspect_err(|_| {
        if std::fs::metadata(path).map(|m| m.len() == 0).unwrap_or(false) {
            let _ = std::fs::remove_file(path);
        }
    });
    let RecEnd { duration_hns, has_audio, earlier, last, .. } = end?;
    // Across a display change the newest file is the clip, the ones before it
    // are listed next to it (the same shape a replay Save has).
    let (path, header) = match last.as_ref() {
        Some((p, h)) => (p.as_path(), h),
        None => (path, header),
    };
    let one = |path: &Path, header: &VideoFormatHeader, duration_hns: i64, has_audio: bool| ClipWriteResult {
        path: path.to_string_lossy().to_string(),
        file_name: path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        duration_seconds: duration_hns as f32 / HNS_PER_SECOND as f32,
        size_bytes: std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        flush_ms: t0.elapsed().as_secs_f32() * 1000.0,
        width: header.width,
        height: header.height,
        fps,
        has_audio,
        warning: None,
        ..Default::default()
    };
    let mut w = one(path, header, duration_hns, has_audio);
    w.earlier = earlier.iter().map(|e| one(&e.path, &e.header, e.duration_hns, e.has_audio)).collect();
    Ok(w)
}

/// What a part started after the earlier ones already wrote.
#[derive(Clone, Copy, Default)]
struct PartBase {
    hns: i64,
    bytes: u64,
}

/// The recording thread. One file, unless the display (size, monitor, HDR,
/// graphics card) changes mid-recording: then the file ends cleanly and the
/// recording goes on in `Name (part 2).mp4`, and so on, with the time and
/// size limits counted over all parts. `header_of` gives a stream's header.
fn record_loop(
    path: &Path,
    header: &VideoFormatHeader,
    video_ring: &Arc<Mutex<RollingRingBuffer>>,
    ring: &Arc<Mutex<RollingRingBuffer>>,
    generation: u32,
    start: i64,
    with_audio: bool,
    opts: &RecordOptions,
    ctl: RecControl<'_>,
    header_of: &dyn Fn(u32) -> Option<VideoFormatHeader>,
    request_key: &dyn Fn(),
) -> RResult<RecEnd> {
    let can_continue = Arc::ptr_eq(video_ring, ring);
    let mut done: Vec<PartDone> = Vec::new();
    let mut base = PartBase::default();
    let (mut cur_path, mut cur_header, mut cur_gen, mut cur_start) = (path.to_path_buf(), header.clone(), generation, start);
    ctl.info.paths.lock().push(cur_path.clone());
    loop {
        let RecControl { stop, paused, pause_pts, written, info } = ctl;
        let mut o = opts.clone();
        // The limits count over the whole recording, the file only its part.
        if o.max_seconds > 0.0 && !o.split {
            o.max_seconds = (o.max_seconds - base.hns as f64 / HNS_PER_SECOND as f64).max(0.001);
        }
        if o.max_bytes > 0 && !o.split {
            let left = o.max_bytes.saturating_sub(base.bytes);
            if left <= SIZE_LIMIT_MARGIN + (1 << 20) && !done.is_empty() {
                // The earlier parts used the size budget: the recording is over.
                info.ended.lock().get_or_insert_with(|| format!("Stopped at the size limit ({}).", gb(opts.max_bytes)));
                return Ok(finish_parts(done, cur_path, cur_header));
            }
            o.max_bytes = left.max(SIZE_LIMIT_MARGIN + 1);
        }
        let part_ctl = RecControl { stop, paused, pause_pts, written, info };
        let r = record_part(&cur_path, &cur_header, video_ring, ring, cur_gen, cur_start, with_audio, &o, part_ctl, base, can_continue, request_key);
        let mut end = match r {
            Ok(e) => e,
            // A later part failed: the parts before it are good files and
            // are the result; with none, the error is the recording's end.
            Err(e) if done.is_empty() => return Err(e),
            Err(e) => {
                log::warn!("[lastshot] the last part of the recording failed: {e}");
                info.ended.lock().get_or_insert_with(|| format!("The recording stopped: the next file could not be written ({e}). Everything before it is saved."));
                // An empty or missing file has nothing to repair; a half-written one stays listed for the repair at the next start.
                if std::fs::metadata(&cur_path).map_or(true, |m| m.len() == 0) {
                    let _ = std::fs::remove_file(&cur_path);
                    #[cfg(not(test))]
                    crate::recording::journal_remove(&cur_path);
                }
                return Ok(finish_parts(done, cur_path, cur_header));
            }
        };
        let Some((next_gen, resume)) = end.next else {
            if !done.is_empty() || end.empty {
                end.last = Some((cur_path, cur_header));
                end.earlier = done;
            }
            return Ok(end);
        };
        if !end.empty {
            base.hns += end.duration_hns;
            base.bytes += std::fs::metadata(&cur_path).map(|m| m.len()).unwrap_or(0);
            done.push(PartDone { path: cur_path.clone(), header: cur_header.clone(), duration_hns: end.duration_hns, has_audio: end.has_audio });
        }
        let Some(h) = header_of(next_gen) else {
            info.ended.lock().get_or_insert_with(|| "The display changed, so the recording stopped. Everything up to then is saved.".into());
            #[cfg(not(test))]
            crate::recording::journal_remove(&cur_path);
            if done.is_empty() {
                return Err(RecorderError::Other("Nothing was recorded.".into()));
            }
            return Ok(finish_parts(done, cur_path, cur_header));
        };
        let n = info.parts_done.fetch_add(1, Ordering::Relaxed) + 2;
        let next_path = part_path(path, n);
        log::info!("[lastshot] the display changed: the recording goes on in {}", next_path.display());
        #[cfg(not(test))]
        crate::recording::journal_add(&next_path);
        info.paths.lock().push(next_path.clone());
        cur_path = next_path;
        cur_header = h;
        cur_gen = next_gen;
        cur_start = resume;
    }
}

fn finish_parts(mut done: Vec<PartDone>, cur_path: PathBuf, cur_header: VideoFormatHeader) -> RecEnd {
    // The newest finished part is the clip; the rest are listed before it.
    match done.pop() {
        Some(last) => RecEnd {
            duration_hns: last.duration_hns,
            has_audio: last.has_audio,
            last: Some((last.path, last.header)),
            earlier: done,
            ..Default::default()
        },
        None => RecEnd { empty: true, last: Some((cur_path, cur_header)), ..Default::default() },
    }
}

#[allow(clippy::too_many_arguments)]
fn record_part(
    path: &Path,
    header: &VideoFormatHeader,
    video_ring: &Arc<Mutex<RollingRingBuffer>>,
    ring: &Arc<Mutex<RollingRingBuffer>>,
    generation: u32,
    start: i64,
    with_audio: bool,
    opts: &RecordOptions,
    ctl: RecControl<'_>,
    base: PartBase,
    can_continue: bool,
    request_key: &dyn Fn(),
) -> RResult<RecEnd> {
    use crate::media::container::mp4::Mode;
    use crate::media::container::stream::{describe_write_error, StreamWriter};
    let RecControl { stop, paused, pause_pts, written, info } = ctl;
    let limit_hns = (opts.max_seconds * HNS_PER_SECOND as f64) as i64;
    // Separate tracks: every kind of sound gets its track from the start (a
    // recording's track list is fixed when it opens); the ones nothing was
    // heard on are left out when it finishes, and the rest are named then
    // after what was heard on them.
    use crate::media::audio::{PARTS, PART_ROLES};
    let parts: Vec<String> = if with_audio && crate::media::audio::separate() { PART_ROLES.iter().map(|s| s.to_string()).collect() } else { Vec::new() };
    let with_parts = !parts.is_empty();
    let mut mux = StreamWriter::new(path, opts.format, Mode::Hybrid, stream_info(header, with_audio, parts));
    let mut last_v = start - 1;
    // The newest sound packet taken, per track (0 = the mix).
    let mut last_a = [start - 1; 1 + PARTS];
    // Where each separate track's written sound ends (file time): a gap
    // is filled with silent frames, so the track stays in step with the mix.
    let mut part_end: [Option<i64>; PARTS] = [None; PARTS];
    let silent = crate::media::container::codec::silent_aac(crate::media::audio::active_format().1);
    let frame_hns = 1024 * HNS_PER_SECOND / crate::media::audio::SAMPLE_RATE as i64;
    let mut segs: Vec<RecSegment> = Vec::new();
    let mut need_key = true;
    let mut end_raw = start; // end of the last written video frame
    let mut wrote_audio = false;
    let mut wrote_video = false;
    let dir = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut last_disk: Option<Instant> = None;
    let mut ended: Option<String> = None;
    let mut next: Option<(u32, i64)> = None;
    // Splitting at a limit: the new file starts on a key frame, so nothing is lost between the files.
    let split = opts.split && can_continue;
    let mut split_at_key = false;
    let mut split_resume: Option<i64> = None;
    loop {
        let stopping = stop.load(Ordering::Relaxed);
        // A press of Pause that has not lasted half a second yet changes
        // nothing: the packets wait in the ring, and a quick second press
        // leaves no gap in the file at all.
        if !stopping && paused.load(Ordering::Relaxed) && !pause_counts(true, info.paused_since_ms.load(Ordering::Relaxed), mono_ms()) {
            std::thread::sleep(Duration::from_millis(40));
            continue;
        }
        // The picture and the sound may come from two rings (an area
        // recording has its own picture); both run on the engine's clock.
        let (video, audio, gen_changed) = if Arc::ptr_eq(video_ring, ring) {
            let r = ring.lock();
            let changed = r.newest_video().is_some_and(|(g, _)| g != generation);
            let (v, a) = r.packets_after(generation, last_v, &last_a);
            (v, a, changed)
        } else {
            let (v, changed) = {
                let r = video_ring.lock();
                (r.packets_after(generation, last_v, &[]).0, r.newest_video().is_some_and(|(g, _)| g != generation))
            };
            let r = ring.lock();
            let changed = changed || r.newest_video().is_some_and(|(g, _)| g != generation);
            (v, r.packets_after(generation, i64::MAX, &last_a).1, changed)
        };
        let is_paused = paused.load(Ordering::Relaxed);
        // Frames up to the press are kept when pausing.
        let pause_at = if is_paused { pause_pts.load(Ordering::Relaxed) } else { i64::MAX };
        let mut limit_hit = false;
        let wrote = (|| -> std::io::Result<()> {
            for p in &video {
                last_v = p.pts_hns;
                if p.pts_hns > pause_at || limit_hit {
                    continue;
                }
                if need_key {
                    if !p.keyframe {
                        continue;
                    }
                    let offset = match segs.last() {
                        Some(prev) => prev.offset + (p.pts_hns - prev.end.unwrap_or(end_raw)),
                        None => {
                            info.start_hns.store(p.pts_hns, Ordering::Relaxed);
                            p.pts_hns
                        }
                    };
                    segs.push(RecSegment { start: p.pts_hns, end: None, offset });
                    need_key = false;
                }
                let seg = segs.last().expect("segment opened above");
                if split {
                    // A limit reached: the next key frame starts the next file.
                    if p.keyframe && wrote_video && (split_at_key || (limit_hns > 0 && p.pts_hns - seg.offset >= limit_hns)) {
                        split_resume = Some(p.pts_hns);
                        break;
                    }
                    // A second ahead of the limit, ask the encoder for a key frame
                    // so the file ends at the limit however long its key frame interval is.
                    if !split_at_key && limit_hns > 0 && p.pts_hns - seg.offset >= (limit_hns - HNS_PER_SECOND).max(limit_hns / 2) {
                        split_at_key = true;
                        request_key();
                    }
                } else if limit_hns > 0 && p.pts_hns - seg.offset >= limit_hns {
                    // The time limit cuts on the exact frame.
                    limit_hit = true;
                    continue;
                }
                if mux.write_video(&p.data, p.pts_hns - seg.offset, p.duration_hns, p.keyframe)? {
                    wrote_video = true;
                    end_raw = p.pts_hns + p.duration_hns;
                    written.store(base.hns + end_raw - seg.offset, Ordering::Relaxed);
                }
            }
            if is_paused {
                if let Some(seg) = segs.last_mut() {
                    if seg.end.is_none() {
                        seg.end = Some(end_raw);
                    }
                }
                need_key = true;
            }
            // On the last pass, the sound ends with the picture.
            let open_end = if stopping || limit_hit || split_resume.is_some() { end_raw } else { end_raw + 2 * HNS_PER_SECOND };
            for p in &audio {
                let track = p.atrack as usize;
                if let Some(l) = last_a.get_mut(track) {
                    *l = p.pts_hns;
                }
                if !with_audio || track > 0 && !with_parts {
                    continue;
                }
                // Only audio that belongs to a written stretch of video.
                let seg = segs
                    .iter()
                    .find(|s| p.pts_hns >= s.start && s.end.map_or(p.pts_hns < open_end, |e| p.pts_hns < e));
                let Some(seg) = seg else { continue };
                let at = p.pts_hns - seg.offset;
                if track == 0 {
                    wrote_audio |= mux.write_audio(&p.data, at, p.duration_hns)?;
                } else if let Some(end) = part_end.get_mut(track - 1) {
                    let k = track - 1;
                    let mut t = end.unwrap_or(0);
                    if at + frame_hns / 2 < t {
                        continue;
                    }
                    if at - t > 30 * 60 * HNS_PER_SECOND {
                        t = at;
                    }
                    while at - t > frame_hns / 2 {
                        mux.write_part(k, silent, t, frame_hns)?;
                        t += frame_hns;
                    }
                    if mux.write_part(k, &p.data, at, p.duration_hns)? {
                        *end = Some(at + p.duration_hns);
                    }
                }
            }
            mux.flush()
        })();
        if let Err(e) = wrote {
            log::warn!("[lastshot] recording write failed: {e}");
            ended = Some(format!("{}, so the recording stopped. Everything up to that moment is saved.", describe_write_error(&e)));
            break;
        }
        if let Some(at) = split_resume {
            log::info!("[lastshot] recording: the file reached its limit, going on in a new file");
            next = Some((generation, at));
            break;
        }
        let bytes = mux.bytes();
        info.bytes.store(base.bytes + bytes, Ordering::Relaxed);
        let secs = (written.load(Ordering::Relaxed) - base.hns) as f64 / HNS_PER_SECOND as f64;

        // ---- limits: time, size, free space
        let mut left: Option<f64> = None;
        let rate = if secs > 2.0 { bytes as f64 / secs } else { 0.0 };
        if split {
            // The size limit: the next key frame starts the next file.
            // The margin is the data of a few seconds, so a key frame asked for now
            // still lands under the size (and under FAT32's 4 GB).
            let margin = (header.bitrate as u64 / 8 * 4).max(SIZE_LIMIT_MARGIN);
            if !split_at_key && opts.max_bytes > 0 && bytes >= opts.max_bytes.saturating_sub(margin) {
                split_at_key = true;
                request_key();
            }
        } else if opts.max_seconds > 0.0 {
            if limit_hit || secs >= opts.max_seconds {
                ended = Some(format!("Stopped at the time limit ({}).", fmt_duration(opts.max_seconds + base.hns as f64 / HNS_PER_SECOND as f64)));
                break;
            }
            left = Some(opts.max_seconds - secs);
        }
        if opts.max_bytes > 0 && !split {
            let cap = opts.max_bytes.saturating_sub(SIZE_LIMIT_MARGIN);
            if bytes >= cap {
                ended = Some(format!("Stopped at the size limit ({}).", gb(opts.max_bytes + base.bytes)));
                break;
            }
            if rate > 0.0 {
                let l = (cap - bytes) as f64 / rate;
                left = Some(left.map_or(l, |x| x.min(l)));
            }
        }
        if last_disk.map_or(true, |t| t.elapsed() >= Duration::from_secs(2)) {
            last_disk = Some(Instant::now());
            if let Some(free) = free_space_within(&dir, Duration::from_secs(1)) {
                if free <= opts.reserve_bytes {
                    ended = Some(format!(
                        "The drive is down to {} free (Lastshot keeps {} free), so the recording stopped. Everything up to then is saved.",
                        gb(free),
                        gb(opts.reserve_bytes)
                    ));
                    break;
                }
                let room = free - opts.reserve_bytes;
                let disk_left = if rate > 0.0 { Some(room as f64 / rate) } else { None };
                let warn = match disk_left {
                    Some(l) => l < 600.0,
                    None => room < 2_000_000_000,
                };
                *info.notice.lock() = warn.then(|| match disk_left {
                    Some(l) => format!("Disk almost full: {} of recording left", minutes(l)),
                    None => format!("Disk almost full: {} left", gb(room)),
                });
                if let Some(l) = disk_left {
                    left = Some(left.map_or(l, |x| x.min(l)));
                }
            }
        }
        info.left_ms.store(left.map_or(-1, |l| (l.max(0.0) * 1000.0) as i64), Ordering::Relaxed);

        if stopping {
            break;
        }
        if gen_changed && can_continue {
            // The display changed: this file ends cleanly and the recording
            // goes on in the next part (R-019 said "stopped" before).
            let why = STREAM_CHANGE.read().clone().unwrap_or_else(|| "The display or graphics card changed".into());
            log::warn!("[lastshot] recording continues in a new part: {why}");
            *info.part_note.lock() = Some(format!("{why}: the recording goes on in a new file"));
            next = ring.lock().newest_video().map(|(g, _)| (g, end_raw));
            if next.is_some() {
                break;
            }
        }
        if gen_changed {
            // Says why, in the words of what changed (R-019).
            let why = STREAM_CHANGE.read().clone().unwrap_or_else(|| "The display or graphics card changed".into());
            log::warn!("[lastshot] recording ended: {why}");
            ended = Some(format!("{why}, so the recording stopped. Everything up to then is saved."));
            break;
        }
        // Up to half a second, but a stop is picked up at once.
        for _ in 0..10 {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    if let Some(e) = ended {
        log::info!("[lastshot] {e}");
        *info.ended.lock() = Some(e);
    }
    if with_parts {
        // Each track named after what was heard on it during the recording.
        let from = segs.first().map(|s| s.start).unwrap_or(start);
        mux.rename_parts(&crate::media::audio::part_names(from, end_raw));
    }
    let started = mux.started();
    match mux.finish() {
        Ok(Some(_)) => {}
        Ok(None) if next.is_some() => {
            // The display changed before this part got a picture.
            let _ = std::fs::remove_file(path);
            #[cfg(not(test))]
            crate::recording::journal_remove(path);
            return Ok(RecEnd { next, empty: true, ..Default::default() });
        }
        Ok(None) => {
            let _ = std::fs::remove_file(path);
            return Err(RecorderError::Other(
                if paused.load(Ordering::Relaxed) {
                    "Nothing was recorded: it was paused the whole time."
                } else {
                    "Nothing was recorded."
                }
                .into(),
            ));
        }
        // The file keeps what reached the disk (it plays) and is finished
        // by the repair on the next start.
        Err(e) if started => log::warn!("[lastshot] finishing the recording failed: {e}"),
        Err(e) => return Err(e.into()),
    }
    Ok(RecEnd { duration_hns: written.load(Ordering::Relaxed) - base.hns, has_audio: with_audio && wrote_audio, next, ..Default::default() })
}

fn fmt_duration(secs: f64) -> String {
    let s = secs.round() as u64;
    match (s / 3600, (s / 60) % 60, s % 60) {
        (0, 0, s) => format!("{s} s"),
        (0, m, 0) => format!("{m} min"),
        (0, m, s) => format!("{m} min {s} s"),
        (h, 0, _) => format!("{h} h"),
        (h, m, _) => format!("{h} h {m} min"),
    }
}

/// Writes a replay (ring packets) as a normal MP4, video and sound
/// interleaved by time. Sound from before the first picture is left out.
/// The mix is the first sound track; with separate tracks on, each kind of
/// sound heard in the clip follows it, named after what was heard.
pub(crate) fn mux_packets_to_mp4(
    path: &Path,
    header: &VideoFormatHeader,
    video: &[Held],
    audio: &[Held],
) -> RResult<()> {
    use crate::media::audio::PARTS;
    use crate::media::container::mp4::Mode;
    use crate::media::container::stream::{Format, StreamWriter};
    let base = video.first().map(|p| p.pts_hns()).unwrap_or(0);
    let end = video.last().map(|p| p.pts_hns() + p.duration_hns()).unwrap_or(base);
    let silent_len = crate::media::container::codec::SILENT_AAC_STEREO.len();
    // A separate track goes in when something was heard on it in this clip
    // (our silent frames are a few bytes; a real frame is hundreds).
    let mut kept: Vec<usize> = Vec::new();
    if crate::media::audio::separate() {
        for k in 0..PARTS {
            let atrack = (k + 1) as u8;
            if audio.iter().any(|p| p.atrack() == atrack && p.len() > silent_len && p.pts_hns() >= base && p.pts_hns() < end) {
                kept.push(k);
            }
        }
        // One kind of sound alone is the mix already: no copy of it.
        if kept.len() < 2 {
            kept.clear();
        }
    }
    let names = crate::media::audio::part_names(base, end);
    let parts: Vec<String> = kept.iter().map(|k| names[*k].clone()).collect();
    let has_mix = audio.iter().any(|p| p.atrack() == 0);
    // In time order; at the same time the picture first, then the mix, then the tracks.
    let mut order: Vec<(i64, usize, &Held)> = Vec::with_capacity(video.len() + audio.len());
    order.extend(video.iter().map(|p| (p.pts_hns(), 0usize, p)));
    for p in audio {
        let slot = match p.atrack() {
            0 => Some(1),
            a => kept.iter().position(|k| *k + 1 == a as usize).map(|i| 2 + i),
        };
        if let Some(s) = slot {
            order.push((p.pts_hns(), s, p));
        }
    }
    order.sort_by_key(|(t, s, _)| (*t, *s));
    let mut w = StreamWriter::new(path, Format::Mp4, Mode::Plain, stream_info(header, has_mix, parts));
    w.expect_samples(order.len() as u64);
    let disk_err = |e: std::io::Error| RecorderError::Other(format!("The replay's disk part could not be read back ({e}). Press Save again: what is in memory still saves."));
    let silent = crate::media::container::codec::silent_aac(crate::media::audio::active_format().1);
    let frame_hns = 1024 * HNS_PER_SECOND / crate::media::audio::SAMPLE_RATE as i64;
    let mut part_end: Vec<Option<i64>> = vec![None; kept.len()];
    for (_, slot, p) in order {
        let at = p.pts_hns() - base;
        match slot {
            0 => {
                p.with_data(|d| w.write_video(d, at, p.duration_hns(), p.keyframe())).map_err(disk_err)??;
            }
            1 => {
                p.with_data(|d| w.write_audio(d, at, p.duration_hns())).map_err(disk_err)??;
            }
            s => {
                let i = s - 2;
                // Gaps (none in a healthy ring) become silence, so the track stays in step.
                let mut t = part_end[i].unwrap_or(0);
                if at + frame_hns / 2 < t {
                    continue;
                }
                while at - t > frame_hns / 2 && t >= 0 {
                    w.write_part(i, silent, t, frame_hns)?;
                    t += frame_hns;
                }
                if p.with_data(|d| w.write_part(i, d, at, p.duration_hns())).map_err(disk_err)?? {
                    part_end[i] = Some(at + p.duration_hns());
                }
            }
        }
    }
    match w.finish()? {
        Some(_) => Ok(()),
        None => Err(RecorderError::EmptyBuffer),
    }
}

/// The encoders one codec has on this PC.
#[derive(Debug, Clone, Serialize)]
pub struct CodecCaps {
    pub codec: Codec,
    /// Names of the graphics card encoders found.
    pub hardware: Vec<String>,
    /// Windows' own software encoder exists for it.
    pub software: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct EncoderCaps {
    pub codecs: Vec<CodecCaps>,
    /// Hardware encoder sessions Lastshot holds right now.
    pub sessions: u32,
}

/// Which encoders this PC has (Settings shows it; nothing is opened).
pub fn encoder_caps() -> EncoderCaps {
    platform::encoder_caps()
}

pub fn process_rss_bytes() -> u64 {
    platform::rss_bytes()
}

fn set_thread_priority(performance_mode: bool) {
    platform::boost_thread(performance_mode);
}

// ---------------------------------------------------------------------------
// Monitor enumeration (used by the settings panel)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MonitorInfo {
    pub index: u32,
    /// Top-left corner on the desktop, physical pixels.
    pub x: i32,
    pub y: i32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub refresh_hz: u32,
    pub primary: bool,
    pub adapter: String,
}

pub fn enumerate_monitors() -> Vec<MonitorInfo> {
    #[cfg(all(windows, not(feature = "headless-sim")))]
    {
        use windows::Win32::Graphics::Dxgi::*;
        let mut out = Vec::new();
        unsafe {
            let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else {
                return out;
            };
            let mut flat = 0u32;
            let mut ai = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(ai) {
                let Ok(adesc) = adapter.GetDesc1() else {
                    ai += 1;
                    continue;
                };
                let adapter_name = String::from_utf16_lossy(
                    &adesc.Description[..adesc
                        .Description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(adesc.Description.len())],
                );
                let mut oi = 0u32;
                while let Ok(output) = adapter.EnumOutputs(oi) {
                    if let Ok(odesc) = output.GetDesc() {
                        let r = odesc.DesktopCoordinates;
                        out.push(MonitorInfo {
                            index: flat,
                            x: r.left,
                            y: r.top,
                            name: String::from_utf16_lossy(
                                &odesc.DeviceName[..odesc
                                    .DeviceName
                                    .iter()
                                    .position(|&c| c == 0)
                                    .unwrap_or(odesc.DeviceName.len())],
                            ),
                            width: (r.right - r.left) as u32,
                            height: (r.bottom - r.top) as u32,
                            refresh_hz: 0,
                            primary: r.left == 0 && r.top == 0,
                            adapter: adapter_name.clone(),
                        });
                    }
                    flat += 1;
                    oi += 1;
                }
                ai += 1;
            }
        }
        out
    }

    #[cfg(any(not(windows), feature = "headless-sim"))]
    {
        vec![MonitorInfo {
            index: 0,
            x: 0,
            y: 0,
            name: "\\\\.\\DISPLAY1 (virtual)".into(),
            width: 1920,
            height: 1080,
            refresh_hz: 60,
            primary: true,
            adapter: "Virtual Adapter".into(),
        }]
    }
}

#[cfg(test)]
mod dup_verdict_tests {
    use super::dup_verdict;

    #[test]
    fn failing_now_is_blocked_delivering_is_not_and_old_news_says_nothing() {
        // Failing every frame (true exclusive): blocked.
        assert_eq!(dup_verdict(1_000, 9_990, 10_000), Some(true));
        // Delivering (a flip-model game, the desktop): not blocked.
        assert_eq!(dup_verdict(9_990, 2_000, 10_000), Some(false));
        // A failure after the last good frame wins (it just went exclusive).
        assert_eq!(dup_verdict(9_800, 9_900, 10_000), Some(true));
        // A frame after a passing failure (a mode switch): not blocked.
        assert_eq!(dup_verdict(9_950, 9_900, 10_000), Some(false));
        // Nothing recent, or never: unknown.
        assert_eq!(dup_verdict(1_000, 2_000, 10_000), None);
        assert_eq!(dup_verdict(0, 0, 10_000), None);
    }

    #[test]
    fn a_timeout_only_screen_is_never_called_delivering() {
        use super::dup_signal;
        // True exclusive can just stop delivering: timeouts and pointer-only
        // updates say nothing, so the screen stays unknown (blind), never
        // "delivering" (the live hub over a game it cannot be seen on).
        assert_eq!(dup_signal(false, 0), None);
        assert_eq!(dup_signal(true, 0), None);
        assert_eq!(dup_signal(true, 123_456), Some(true));
        // A stream of timeouts only: no good frame is ever recorded.
        let ok = 0;
        assert_eq!(dup_verdict(ok, 0, 10_000), None);
    }
}

#[cfg(test)]
mod cfr_tests {
    use super::*;

    #[test]
    fn frames_land_on_the_fps_grid() {
        // 60 fps: slot n is n * 10_000_000 / 60, exact (no accumulated drift).
        assert_eq!(cfr_pts(166_000, 60, i64::MIN), 166_666);
        assert_eq!(cfr_pts(10_000_000 + 3_000, 60, i64::MIN), 10_000_000);
        assert_eq!(cfr_pts(3_600 * HNS_PER_SECOND + 70_000, 60, i64::MIN), 3_600 * HNS_PER_SECOND);
    }

    #[test]
    fn a_frame_never_shares_or_goes_back_a_slot() {
        let a = cfr_pts(1_000_000, 60, i64::MIN);
        let b = cfr_pts(1_010_000, 60, a); // woke up early: same slot
        assert!(b > a);
        assert_eq!((a, b), (1_000_000, 1_166_666));
        // A late frame skips a slot (a gap), it is not squeezed in.
        let c = cfr_pts(1_000_000 + 3 * 166_667, 60, b);
        assert_eq!(c, cfr_pts(1_000_000 + 3 * 166_667, 60, i64::MIN));
    }

    #[test]
    fn steady_capture_gives_an_even_cadence() {
        let mut last = i64::MIN;
        let mut out = Vec::new();
        for i in 0..600i64 {
            // Wake-ups jitter by up to +-2 ms around the ideal time.
            let jitter = [0, 15_000, -12_000, 20_000, -5_000][(i % 5) as usize];
            let p = cfr_pts(i * HNS_PER_SECOND / 60 + jitter, 60, last);
            out.push(p);
            last = p;
        }
        for w in out.windows(2) {
            let d = w[1] - w[0];
            assert!((166_666..=166_667).contains(&d), "uneven step {d}");
        }
    }
}

#[cfg(test)]
mod area_size_tests {
    use super::AreaSpec;

    fn size(w: u32, h: u32) -> (u32, u32) {
        AreaSpec { monitor: 0, x: 0, y: 0, w, h }.encoded_size()
    }

    #[test]
    fn an_area_is_encoded_at_its_own_even_size() {
        assert_eq!(size(1280, 720), (1280, 720));
        // Odd sides lose their last pixel.
        assert_eq!(size(641, 359), (640, 358));
        assert_eq!(size(399, 223), (398, 222));
    }

    #[test]
    fn a_tiny_area_is_doubled_until_every_encoder_takes_it() {
        assert_eq!(size(100, 60), (200, 120));
        assert_eq!(size(40, 30), (160, 120));
        assert_eq!(size(159, 95), (316, 188));
        // Wide and flat: the height decides, up to what encoders take.
        assert_eq!(size(600, 20), (3000, 100));
        assert_eq!(size(1900, 20), (3800, 40));
        assert_eq!(size(3000, 30), (3000, 30));
        // Never more than eight times, never zero.
        assert_eq!(size(4, 4), (32, 32));
        assert_eq!(size(0, 0), (16, 16));
    }
}

#[cfg(test)]
mod capture_continuity_tests {
    use super::*;

    fn header(w: u32, h: u32, seq: &[u8]) -> VideoFormatHeader {
        VideoFormatHeader { width: w, height: h, fps_num: 60, fps_den: 1, bitrate: 12_000_000, profile: 100, codec: 0, sequence_header: seq.to_vec() }
    }

    #[test]
    fn a_game_mode_switch_keeps_the_desktop_size() {
        // CS2 "Fullscreen" at 1280x960 stretched on a 1920x1080 desktop.
        assert_eq!(base_encode_size(Some((1920, 1080)), (1280, 960)), (1920, 1080));
        // The desktop as it is: nothing changes.
        assert_eq!(base_encode_size(Some((1920, 1080)), (1920, 1080)), (1920, 1080));
        // A portrait screen may report its size turned: same size.
        assert_eq!(base_encode_size(Some((1080, 1920)), (1920, 1080)), (1920, 1080));
        // Unknown desktop size: the picture's own.
        assert_eq!(base_encode_size(None, (2560, 1440)), (2560, 1440));
        assert_eq!(base_encode_size(Some((0, 0)), (2560, 1440)), (2560, 1440));
    }

    #[test]
    fn the_same_encoder_settings_make_the_same_stream() {
        let a = header(1920, 1080, &[1, 2, 3]);
        assert!(same_stream(&a, &a.clone()));
        // Parameter sets known on one side only: still the same settings.
        assert!(same_stream(&a, &header(1920, 1080, &[])));
        assert!(!same_stream(&a, &header(1920, 1080, &[1, 2, 4])));
        assert!(!same_stream(&a, &header(1280, 960, &[1, 2, 3])));
        let mut b = a.clone();
        b.bitrate = 6_000_000;
        assert!(!same_stream(&a, &b));
    }

    fn packet(track: TrackKind, pts: i64, key: bool, generation: u32) -> EncodedPacket {
        EncodedPacket { track, data: Arc::from(&[0u8; 64][..]), pts_hns: pts, duration_hns: HNS_PER_SECOND / 60, keyframe: key, generation, atrack: 0 }
    }

    #[test]
    fn a_rebuild_with_the_same_stream_keeps_the_history_in_the_clip() {
        // 10 s of replay, a 3 s gap (lock screen, alt-tab out of exclusive
        // full screen), 5 s more: one generation, so the clip spans all of it.
        let mut ring = RollingRingBuffer::new(120, 512);
        let mut t = 0i64;
        let frame = HNS_PER_SECOND / 60;
        for i in 0..600 {
            ring.push(packet(TrackKind::Video, t, i % 60 == 0, 1));
            t += frame;
        }
        let gap_end = t + 3 * HNS_PER_SECOND;
        t = gap_end;
        for i in 0..300 {
            ring.push(packet(TrackKind::Video, t, i % 60 == 0, 1));
            t += frame;
        }
        let (video, _) = ring.snapshot(None);
        assert_eq!(video.len(), 900);
        assert_eq!(video.first().unwrap().pts_hns, 0);
        assert!(video.last().unwrap().pts_hns > gap_end);
    }
}

#[cfg(test)]
mod integrated_gpu_tests {
    use super::is_integrated_gpu;

    #[test]
    fn intel_iris_xe_is_integrated() {
        assert!(is_integrated_gpu("Intel(R) Iris(R) Xe Graphics", 128));
    }

    #[test]
    fn amd_igpu_low_vram_is_integrated() {
        assert!(is_integrated_gpu("AMD Radeon(TM) Graphics", 512));
    }

    #[test]
    fn nvidia_discrete_is_not_integrated() {
        assert!(!is_integrated_gpu("NVIDIA GeForce RTX 4070", 12288));
    }

    #[test]
    fn intel_arc_discrete_is_not_integrated() {
        assert!(!is_integrated_gpu("Intel(R) Arc(TM) A770 Graphics", 8192));
    }

    #[test]
    fn amd_discrete_is_not_integrated() {
        assert!(!is_integrated_gpu("AMD Radeon RX 6800 XT", 16384));
    }
}

// ===========================================================================
//                        RING BUFFER / SNAPSHOT TESTS
// ===========================================================================
//
// These cover the logic that decides whether a clip can be saved at all:
// GOP-aligned eviction, the "last N seconds" snapshot, the byte ceiling that
// enforces the window, and audio hygiene. They are pure (no D3D11, no MF), so
// they run on every platform — which is exactly why they were the biggest
// blind spot: `flush_to_disk` and `prune` had zero coverage.

#[cfg(test)]
mod ring_buffer_tests {
    use super::*;

    /// One encoded packet of `bytes` length, optionally a key frame.
    fn pkt(pts_hns: i64, bytes: usize, keyframe: bool) -> EncodedPacket {
        EncodedPacket {
            track: TrackKind::Video,
            data: Arc::from(vec![0u8; bytes].into_boxed_slice()),
            pts_hns,
            duration_hns: HNS_PER_SECOND / 60,
            keyframe,
            generation: 1, atrack: 0,
        }
    }

    fn audio_pkt(pts_hns: i64, bytes: usize) -> EncodedPacket {
        EncodedPacket {
            track: TrackKind::Audio,
            data: Arc::from(vec![0u8; bytes].into_boxed_slice()),
            pts_hns,
            duration_hns: 1024 * HNS_PER_SECOND / 48_000,
            keyframe: true,
            generation: 1, atrack: 0,
        }
    }

    /// Feeds `seconds` of 60 fps video with a key frame every `gop` frames.
    fn feed_video(ring: &mut RollingRingBuffer, seconds: u32, gop: u32, frame_bytes: usize) {
        let frames = seconds * 60;
        for i in 0..frames {
            let pts = i as i64 * HNS_PER_SECOND / 60;
            ring.push(pkt(pts, frame_bytes, i % gop == 0));
        }
    }

    // ---------------------------------------------------------- window / cap

    #[test]
    fn short_memory_drops_the_oldest_part_first_and_lifting_it_lets_it_grow_again() {
        // 60 s at 60 fps, 10 KB a frame, a key frame every second: ~36 MB.
        let mut ring = RollingRingBuffer::new(120, 512);
        feed_video(&mut ring, 60, 60, 10_000);
        let full = ring.bytes();
        let newest = ring.newest_video().unwrap().1;
        assert!(!ring.squeezed());
        // The PC needs 18 MB back: only the target is set, nothing is cut
        // under the lock at once.
        let target = full - 18_000_000;
        ring.set_live_cap(Some(target));
        assert!(ring.squeezed());
        assert!(ring.trimming());
        assert_eq!(ring.bytes(), full, "the trim waits for the capture thread");
        // It goes a slice at a time (whole GOPs), each slice handed back to
        // be freed outside the lock.
        let slice = 4 * 1024 * 1024;
        let gop = 60 * 10_100;
        let mut steps = 0;
        while ring.trimming() {
            let before = ring.bytes();
            let gone = ring.trim_step(slice);
            assert!(!gone.is_empty());
            assert!(before - ring.bytes() <= slice + gop, "one slice: {}", before - ring.bytes());
            steps += 1;
            assert!(steps < 20);
        }
        assert!(steps >= 4, "18 MB in 4 MB slices: {steps}");
        // It ends at the target.
        assert!(ring.bytes() <= target);
        // The newest moments stay, the oldest went, and it starts on a key frame.
        assert_eq!(ring.newest_video().unwrap().1, newest);
        let (v, _) = ring.snapshot(None);
        assert!(v[0].keyframe);
        assert!(v[0].pts_hns >= 29 * HNS_PER_SECOND, "about half of the minute is gone: {}", v[0].pts_hns);
        assert_eq!(ring.cap(), target.max(ring.bytes()));
        // Memory is free again: the ceiling is back, nothing comes back by itself.
        let held = ring.bytes();
        ring.set_live_cap(None);
        assert!(!ring.squeezed());
        assert_eq!(ring.bytes(), held);
        assert_eq!(ring.cap(), ring.ceiling_cap());
    }

    #[test]
    fn the_resource_guard_steps_halve_the_frame_rate_then_lower_the_bitrate() {
        assert_eq!(protect_factors(0, 60), (1, 100));
        assert_eq!(protect_factors(1, 60), (2, 100));
        assert_eq!(protect_factors(2, 144), (2, 60));
        // 30 FPS is already light: the frame rate stays.
        assert_eq!(protect_factors(1, 30), (1, 100));
        assert!(protect_words(0, 60).is_none());
        let w = protect_words(2, 60).unwrap();
        assert!(w.contains("at 30 FPS and at 60% of its bitrate") && w.contains("back to 60 FPS and its full bitrate"), "{w}");
        assert!(protect_words(3, 60).unwrap().contains("paused"));
    }

    #[test]
    fn set_window_updates_the_byte_cap_with_the_window() {
        // Regression: the cap was computed once in `new()` and never moved, so
        // asking for 300 s on a 60 s engine silently kept the 60 s ceiling
        // (~141 MB at 12 Mbps) and delivered ~96 s.
        let mut ring = RollingRingBuffer::new(60, ring_cap_mb(60, 12_000));
        let cap_60 = ring.hard_byte_cap();

        ring.set_window(300, 12_000);
        let cap_300 = ring.hard_byte_cap();

        assert_eq!(cap_300, ring_cap_mb(300, 12_000) * 1024 * 1024);
        assert!(
            cap_300 > cap_60,
            "raising the window must raise the ceiling: {cap_60} -> {cap_300}"
        );
    }

    #[test]
    fn set_window_shrinks_the_cap_when_the_window_shrinks() {
        let mut ring = RollingRingBuffer::new(300, ring_cap_mb(300, 12_000));
        let cap_300 = ring.hard_byte_cap();
        ring.set_window(30, 12_000);
        assert_eq!(ring.hard_byte_cap(), ring_cap_mb(30, 12_000) * 1024 * 1024);
        assert!(ring.hard_byte_cap() < cap_300);
    }

    #[test]
    fn a_300s_window_actually_holds_300s_of_packets() {
        // The end-to-end version of the bug above: feed 300 s of data at a
        // bitrate whose 60 s cap would have truncated it to ~96 s.
        let mut ring = RollingRingBuffer::new(60, ring_cap_mb(60, 12_000));
        ring.set_window(300, 12_000);

        // 12 Mbps over 300 s = 450 MB nominal; ring_cap_mb adds 1.6x head room.
        feed_video(&mut ring, 300, 60, 25_000);

        let span = ring.span_seconds();
        assert!(
            span > 290.0,
            "a 300 s window must retain ~300 s, got {span:.1}s"
        );
    }

    #[test]
    fn cap_never_exceeds_the_hard_ceiling() {
        // `ring_cap_mb` clamps to half the RAM so a long window cannot eat it all.
        assert!(ring_cap_mb(3600, 150_000) <= ring_ceiling_mb());
        assert!(ring_ceiling_mb() >= 1536);
        assert!(ring_cap_mb(5, 1_000) >= 24);
    }

    // -------------------------------------------------------------- eviction

    #[test]
    fn eviction_never_leaves_a_delta_frame_at_the_front() {
        // A clip that starts on a P frame decodes to macro-block soup.
        let mut ring = RollingRingBuffer::new(2, ring_cap_mb(2, 12_000));
        feed_video(&mut ring, 6, 30, 2_000);

        let (video, _) = ring.snapshot(None);
        assert!(!video.is_empty());
        assert!(
            video[0].keyframe,
            "snapshot must start on a key frame, got a delta frame"
        );
    }

    #[test]
    fn eviction_keeps_the_buffer_within_its_window() {
        let mut ring = RollingRingBuffer::new(2, ring_cap_mb(2, 12_000));
        feed_video(&mut ring, 10, 30, 1_000);
        // One GOP of slack is expected because eviction is GOP aligned.
        assert!(
            ring.span_seconds() <= 3.5,
            "2 s window kept {:.1}s",
            ring.span_seconds()
        );
    }

    #[test]
    fn clear_empties_everything_and_zeroes_the_byte_counter() {
        let mut ring = RollingRingBuffer::new(5, 24);
        feed_video(&mut ring, 2, 30, 1_000);
        ring.push(audio_pkt(0, 512));
        assert!(ring.bytes() > 0);

        ring.clear();
        assert_eq!(ring.bytes(), 0);
        assert_eq!(ring.video_frames(), 0);
        assert_eq!(ring.span_seconds(), 0.0);
        let (v, a) = ring.snapshot(None);
        assert!(v.is_empty() && a.is_empty());
    }

    // -------------------------------------------------------------- snapshot

    #[test]
    fn snapshot_without_a_limit_returns_the_whole_buffer() {
        let mut ring = RollingRingBuffer::new(10, ring_cap_mb(10, 12_000));
        feed_video(&mut ring, 5, 60, 1_000);
        let (video, _) = ring.snapshot(None);
        assert_eq!(video.len(), 300, "5 s at 60 fps");
    }

    #[test]
    fn snapshot_with_a_limit_returns_roughly_that_many_seconds() {
        let mut ring = RollingRingBuffer::new(60, ring_cap_mb(60, 12_000));
        feed_video(&mut ring, 60, 60, 1_000);

        let (video, _) = ring.snapshot(Some(10.0));
        let span = (video.last().unwrap().pts_hns - video[0].pts_hns) as f32
            / HNS_PER_SECOND as f32;
        // Key-frame snapping can only ever give *more* history, never less.
        assert!(span >= 9.0, "10 s request returned {span:.1}s");
        assert!(span <= 12.5, "10 s request returned {span:.1}s (too much)");
        assert!(video[0].keyframe);
    }

    #[test]
    fn snapshot_never_returns_less_than_asked_when_the_gop_is_off_grid() {
        // 1.5 s GOP: key frames at 0, 1.5, 3, ... never on the 10 s mark.
        let mut ring = RollingRingBuffer::new(60, ring_cap_mb(60, 12_000));
        feed_video(&mut ring, 31, 90, 1_000);
        for want in [4.0f32, 10.0, 7.3] {
            let (video, _) = ring.snapshot(Some(want));
            let span = (video.last().unwrap().pts_hns - video[0].pts_hns) as f32 / HNS_PER_SECOND as f32;
            assert!(video[0].keyframe);
            assert!(span >= want - 0.02, "{want} s request returned {span:.2}s");
            assert!(span <= want + 1.5, "{want} s request returned {span:.2}s (too much)");
        }
    }

    #[test]
    fn snapshot_limit_larger_than_the_buffer_returns_everything() {
        let mut ring = RollingRingBuffer::new(10, ring_cap_mb(10, 12_000));
        feed_video(&mut ring, 4, 60, 1_000);
        let (video, _) = ring.snapshot(Some(999.0));
        assert_eq!(video.len(), 240);
    }

    #[test]
    fn snapshot_never_mixes_generations() {
        // A device reset bumps the generation; a file must not contain packets
        // from two encoder sessions.
        let mut ring = RollingRingBuffer::new(10, ring_cap_mb(10, 12_000));
        for i in 0..60 {
            ring.push(EncodedPacket {
                track: TrackKind::Video,
                data: Arc::from(vec![0u8; 100].into_boxed_slice()),
                pts_hns: i as i64 * HNS_PER_SECOND / 60,
                duration_hns: HNS_PER_SECOND / 60,
                keyframe: i % 30 == 0,
                generation: 1, atrack: 0,
            });
        }
        for i in 60..120 {
            ring.push(EncodedPacket {
                track: TrackKind::Video,
                data: Arc::from(vec![0u8; 100].into_boxed_slice()),
                pts_hns: i as i64 * HNS_PER_SECOND / 60,
                duration_hns: HNS_PER_SECOND / 60,
                keyframe: i % 30 == 0,
                generation: 2, atrack: 0,
            });
        }

        let (video, _) = ring.snapshot(None);
        assert!(!video.is_empty());
        assert!(
            video.iter().all(|p| p.generation == 2),
            "snapshot leaked packets from the previous generation"
        );
        assert!(video[0].keyframe);
    }

    #[test]
    fn snapshot_on_an_empty_ring_is_empty_not_a_panic() {
        let ring = RollingRingBuffer::new(5, 24);
        let (v, a) = ring.snapshot(None);
        assert!(v.is_empty() && a.is_empty());
    }

    // ---------------------------------------------------------- audio hygiene

    #[test]
    fn audio_is_trimmed_alongside_video() {
        let mut ring = RollingRingBuffer::new(2, ring_cap_mb(2, 12_000));
        // Interleave 4 s of audio with 4 s of video; the window is 2 s.
        for i in 0..240 {
            let pts = i as i64 * HNS_PER_SECOND / 60;
            ring.push(pkt(pts, 500, i % 30 == 0));
            if i % 3 == 0 {
                ring.push(audio_pkt(pts, 200));
            }
        }
        let (_, audio) = ring.snapshot(None);
        assert!(
            audio.len() < 120,
            "audio track was not trimmed with the video window: {} packets",
            audio.len()
        );
    }

    #[test]
    fn audio_does_not_accumulate_when_the_video_track_is_empty() {
        // Regression for the privacy-gate leak: the gate clears the ring, and
        // if audio keeps arriving with no video to anchor the cutoff it used
        // to grow forever (~86 MB/hour).
        //
        // Asserted on the live audio queue, not on `snapshot()`: the snapshot
        // filters by the newest *video* generation, so an empty video track
        // makes it return nothing and the assertion would pass vacuously.
        let mut ring = RollingRingBuffer::new(30, 24);
        for i in 0..(60 * 300) {
            ring.push(audio_pkt(i as i64 * HNS_PER_SECOND / 60, 128));
        }
        // 30 s window at 60 pushes/s ≈ 1800 packets; anything near 18000 means
        // nothing was ever evicted.
        assert!(
            ring.audio_packets() <= 1_900,
            "audio accumulated unbounded: {} packets for a 30 s window",
            ring.audio_packets()
        );
        assert!(ring.bytes() <= 24 * 1024 * 1024);
    }

    #[test]
    fn byte_counter_matches_the_packets_that_remain() {
        let mut ring = RollingRingBuffer::new(2, ring_cap_mb(2, 12_000));
        feed_video(&mut ring, 8, 30, 2_000);
        for i in 0..100 {
            ring.push(audio_pkt(i as i64 * HNS_PER_SECOND / 60, 300));
        }

        let (video, audio) = ring.snapshot(None);
        let expected: usize = video
            .iter()
            .chain(audio.iter())
            .map(|p| p.heap_size())
            .sum();
        // `snapshot` clones, so compare against the live counter instead of
        // recomputing from the snapshot (audio lead-in is excluded there).
        assert!(ring.bytes() > 0);
        assert!(
            ring.bytes() >= expected / 2,
            "byte counter drifted from the live packets"
        );
    }
}

/// A stop never hangs the app: a thread that does not end in time is set
/// aside, and the engine refuses to start until it has ended.
#[cfg(test)]
mod stop_tests {
    use super::*;

    #[test]
    fn join_within_gives_back_a_thread_that_runs_on() {
        let h = std::thread::spawn(|| std::thread::sleep(Duration::from_millis(400)));
        let t = Instant::now();
        let h = join_within(h, Duration::from_millis(50)).unwrap_err();
        assert!(t.elapsed() < Duration::from_millis(300));
        assert!(join_within(h, Duration::from_secs(5)).is_ok());
        let quick = std::thread::spawn(|| ());
        assert!(join_within(quick, Duration::from_secs(5)).is_ok());
    }

    #[test]
    fn a_stalled_thread_blocks_start_until_it_ends() {
        let e = CaptureEngine::new();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        e.stalled.lock().push(std::thread::spawn(move || {
            let _ = rx.recv();
        }));
        CAPTURE_AT.set("closing the window capture");
        let cfg = RecorderConfig { output_dir: std::env::temp_dir(), ..Default::default() };
        let t = Instant::now();
        let err = e.start(cfg).unwrap_err().to_string();
        assert!(t.elapsed() < Duration::from_millis(500), "start waited {:?}", t.elapsed());
        assert!(err.contains("has not ended yet") && err.contains("closing the window capture"), "{err}");
        assert!(!e.is_running());
        // A second stop (quit) does not wait for it either.
        let t = Instant::now();
        e.stop();
        assert!(t.elapsed() < Duration::from_millis(500));
        tx.send(()).unwrap();
        let t = Instant::now();
        while e.reap_stalled().is_some() {
            assert!(t.elapsed() < Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(e.stalled.lock().is_empty());
    }
}

/// The real engine (GPU picture, Media Foundation hardware encoder, AAC)
/// fed by the test source: nothing on the screen or the PC's sound is
/// captured. Needs a GPU, so run by hand:
/// `cargo test --lib engine_e2e -- --ignored --test-threads=1 --nocapture`
#[cfg(all(test, windows, not(feature = "headless-sim")))]
mod engine_e2e {
    use super::*;
    use crate::media::container::{mkv, mp4, remux, stream::Format, testdata, CodecId};

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-e2e-rec-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&d);
        d
    }

    /// Prints where an access violation happens (no debugger needed).
    fn trace_crashes() {
        #[repr(C)]
        struct Record {
            code: u32,
            flags: u32,
            next: *mut Record,
            address: *mut std::ffi::c_void,
            n: u32,
            info: [usize; 15],
        }
        #[repr(C)]
        struct Pointers {
            record: *mut Record,
            context: *mut std::ffi::c_void,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn AddVectoredExceptionHandler(first: u32, f: unsafe extern "system" fn(*mut Pointers) -> i32) -> *mut std::ffi::c_void;
        }
        unsafe extern "system" fn on_exception(p: *mut Pointers) -> i32 {
            let r = &*(*p).record;
            if r.code == 0xC000_0005 {
                eprintln!(
                    "ACCESS VIOLATION at {:?} ({} {:#x}) on thread {:?}
{}",
                    r.address,
                    if r.info[0] == 0 { "read" } else { "write" },
                    r.info[1],
                    std::thread::current().name(),
                    std::backtrace::Backtrace::force_capture()
                );
            }
            0 // keep searching
        }
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| unsafe {
            AddVectoredExceptionHandler(1, on_exception);
        });
    }

    #[test]
    fn test_copy_never_captures_the_real_screen_without_test_capture() {
        assert!(synthetic_for(Some("1"), None));
        assert!(synthetic_for(Some("1"), Some("0")));
        assert!(synthetic_for(Some("1"), Some("")));
        assert!(!synthetic_for(Some("1"), Some("1")));
        // A normal run is never synthetic, whatever else is set.
        assert!(!synthetic_for(None, None));
        assert!(!synthetic_for(None, Some("1")));
        assert!(!synthetic_for(Some("0"), None));
    }

    fn engine(cfg: RecorderConfig) -> CaptureEngine {
        trace_crashes();
        std::env::set_var("LASTSHOT_TEST_INSTANCE", "1");
        assert!(synthetic_source());
        let e = CaptureEngine::new();
        e.start(cfg).expect("engine starts");
        let t = Instant::now();
        while e.video_format.lock().is_none() || e.shared.ring.lock().video_frames() < 10 {
            assert!(t.elapsed() < Duration::from_secs(20), "no frames: {:?}", e.stats().last_error);
            std::thread::sleep(Duration::from_millis(100));
        }
        let st = e.stats();
        println!(
            "encoder: {} / {} ({}) {}x{} [{}] notice: {:?}",
            st.encoder.friendly_name, st.encoder.codec, st.capture_method, st.width, st.height, st.encoder.detail, st.encoder.notice
        );
        e
    }

    fn cfg(fps: u32) -> RecorderConfig {
        RecorderConfig {
            target_fps: fps,
            buffer_seconds: 20,
            output_dir: dir(),
            capture_system_audio: true,
            capture_microphone: false,
            ..Default::default()
        }
    }

    fn opts() -> RecordOptions {
        RecordOptions { reserve_bytes: 0, ..Default::default() }
    }

    fn codec_name(c: CodecId) -> &'static str {
        match c {
            CodecId::H264 => "h264",
            CodecId::Hevc => "hevc",
            CodecId::Av1 => "av1",
            CodecId::Aac => "aac",
        }
    }

    /// A finished recording: normal MP4, about `secs` long at `fps`, with
    /// sound, clean for ffmpeg and readable by Media Foundation.
    fn check(p: &Path, secs: f64, fps: u32) {
        let info = mp4::read(p).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
        assert_eq!(info.layout, mp4::Layout::Regular, "{}", p.display());
        let v = info.video().expect("video track");
        let frames = v.samples.len() as f64;
        assert!((frames - secs * fps as f64).abs() <= fps as f64 * 0.75, "{}: {frames} frames for {secs} s", p.display());
        assert!(v.samples[0].key, "starts on a key frame");
        let audio = info.tracks.iter().find(|t| t.config.codec == CodecId::Aac).expect("sound track");
        let a_secs = audio.duration_seconds();
        assert!((a_secs - v.duration_seconds()).abs() < 0.3, "sound {a_secs} s vs picture {} s", v.duration_seconds());
        if let Some(pr) = testdata::probe(p) {
            assert!(pr.stderr.trim().is_empty(), "{}", pr.stderr);
            assert_eq!(pr.packets(codec_name(v.config.codec)), Some(v.samples.len() as u64), "{pr:?}");
        }
        if let Some(e) = testdata::decode_errors(p) {
            assert!(e.trim().is_empty(), "{}: {e}", p.display());
        }
        let m = crate::media::library::probe(p).expect("Media Foundation reads it");
        assert!((m.duration_seconds as f64 - secs).abs() < 0.8, "MF: {} s", m.duration_seconds);
        assert!(m.has_audio);
        println!("ok {}: {frames} frames, {:.2} s, {} bytes", p.display(), v.duration_seconds(), std::fs::metadata(p).unwrap().len());
    }

    /// Sound minus picture, seconds, at each flash of the test picture (the
    /// test sound beeps at the same engine time). None without ffmpeg.
    fn av_offsets(p: &Path) -> Option<Vec<f64>> {
        let out = std::process::Command::new(testdata::ffmpeg()?)
            .args(["-v", "info", "-i"])
            .arg(p)
            .args(["-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG", "-af", "silencedetect=noise=-15dB:d=0.02", "-f", "null", "-"])
            .output()
            .ok()?;
        let log = String::from_utf8_lossy(&out.stderr);
        let (mut flashes, mut beeps) = (Vec::new(), Vec::new());
        let (mut t, mut was_bright) = (0.0f64, false);
        for line in log.lines() {
            if let Some(i) = line.find("pts_time:") {
                t = line[i + 9..].split_whitespace().next()?.parse().ok()?;
            } else if let Some(i) = line.find("YAVG=") {
                let y: f64 = line[i + 5..].trim().parse().ok()?;
                let bright = y > 128.0;
                if bright && !was_bright {
                    flashes.push(t);
                }
                was_bright = bright;
            } else if let Some(i) = line.find("silence_end: ") {
                beeps.push(line[i + 13..].split_whitespace().next()?.parse::<f64>().ok()?);
            }
        }
        Some(
            flashes
                .iter()
                .filter_map(|f| beeps.iter().map(|b| b - f).min_by(|a, b| a.abs().total_cmp(&b.abs())))
                .collect(),
        )
    }

    fn record(e: &CaptureEngine, name: &str, secs: f64, o: RecordOptions) -> (PathBuf, ClipWriteResult) {
        let p = dir().join(name);
        let _ = std::fs::remove_file(&p);
        e.start_recording(p.clone(), o).unwrap();
        std::thread::sleep(Duration::from_secs_f64(secs));
        let r = e.stop_recording().unwrap();
        (p, r)
    }

    /// The extra output (taps): its own CBR encode at its own size, frame
    /// rate and key-frame interval, while the replay keeps its own; it goes
    /// on while the replay is paused by privacy; a forced key frame comes at
    /// once; off closes it. Uses the graphics card's encoder.
    #[test]
    #[ignore]
    fn the_extra_output_runs_beside_the_replay_with_its_own_settings() {
        use crate::media::tap::{self, ExtraSpec, ExtraState, Source, Tap};
        struct Seen(Mutex<Vec<(Source, i64, bool, usize)>>, Mutex<Option<VideoFormatHeader>>);
        impl Tap for Seen {
            fn format(&self, s: Source, h: &VideoFormatHeader) {
                if s == Source::Extra {
                    *self.1.lock() = Some(h.clone());
                }
            }
            fn packet(&self, s: Source, p: &EncodedPacket) {
                self.0.lock().push((s, p.pts_hns, p.keyframe, p.data.len()));
            }
        }
        let e = engine(cfg(60));
        let seen = Arc::new(Seen(Mutex::new(Vec::new()), Mutex::new(None)));
        let _h = tap::add(seen.clone());
        tap::request_extra(Some(ExtraSpec { max_width: 640, max_height: 360, fps: 30, bitrate_kbps: 2000, keyframe_seconds: 1.0, ..ExtraSpec::default() }));
        let t = Instant::now();
        while tap::extra_status().state == ExtraState::Starting && t.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(50));
        }
        let st = tap::extra_status();
        println!("extra: {st:?}");
        assert_eq!(st.state, ExtraState::Running, "{:?}", st.error);
        assert_eq!((st.width, st.height, st.fps), (640, 360, 30));
        std::thread::sleep(Duration::from_secs(3));
        // Privacy pauses the replay; the extra output goes on, black and silent.
        e.set_privacy_gate(true);
        seen.0.lock().clear();
        std::thread::sleep(Duration::from_secs(2));
        tap::force_extra_key();
        std::thread::sleep(Duration::from_millis(300));
        assert!(tap::extra_status().hidden, "the extra output says it is hidden");
        e.set_privacy_gate(false);
        let v: Vec<_> = seen.0.lock().iter().filter(|p| p.0 == Source::Extra).cloned().collect();
        let replay_while_gated = seen.0.lock().iter().filter(|p| p.0 == Source::Replay).count();
        assert_eq!(replay_while_gated, 0, "the replay is paused");
        assert!(v.len() >= 55, "about 30 fps for 2.3 s while the replay is paused: {}", v.len());
        let keys = v.iter().filter(|p| p.2).count();
        assert!((2..=5).contains(&keys), "a key frame a second plus the forced one: {keys}");
        let audio = seen.0.lock().iter().filter(|p| p.0 == Source::Audio).count();
        assert!(audio > 50, "the sound goes to taps while the replay is paused: {audio}");
        assert!(seen.1.lock().as_ref().is_some_and(|h| h.width == 640 && h.codec == 0));
        // The replay's own encoder is unchanged.
        assert_eq!(e.stats().bitrate_kbps, cfg(60).bitrate_kbps);
        assert_eq!(e.config().rate_control, RateControl::Vbr);
        tap::set_extra_bitrate(1000);
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(tap::extra_status().bitrate_kbps, 1000, "a live bitrate change");
        tap::request_extra(None);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(tap::extra_status().state, ExtraState::Off);
        e.stop();
    }

    #[test]
    #[ignore]
    fn engine_records_with_the_test_source() {
        let e = engine(cfg(60));

        // A plain recording, stopped twice (the second is a clean error).
        let (p, r) = record(&e, "plain.mp4", 4.0, opts());
        assert!(e.stop_recording().is_err());
        assert!(r.has_audio);
        check(&p, 4.0, 60);
        if let Some(off) = av_offsets(&p) {
            println!("A/V offsets (sound - picture, s): {off:?}");
            assert!(off.len() >= 3, "flashes and beeps found: {off:?}");
            let mut o = off.clone();
            o.sort_by(f64::total_cmp);
            let median = o[o.len() / 2];
            assert!(median.abs() < 0.05, "sound is {median:+.3} s off the picture");
        }

        // Paused for 1.5 s in the middle: the file is the 4 s around it.
        let p = dir().join("paused.mp4");
        e.start_recording(p.clone(), opts()).unwrap();
        std::thread::sleep(Duration::from_secs(2));
        e.set_recording_paused(true);
        std::thread::sleep(Duration::from_millis(1500));
        e.set_recording_paused(false);
        std::thread::sleep(Duration::from_secs(2));
        e.stop_recording().unwrap();
        check(&p, 4.0, 60);

        // The time limit stops it by itself, with the reason.
        let p = dir().join("limit.mp4");
        e.start_recording(p.clone(), RecordOptions { max_seconds: 2.0, ..opts() }).unwrap();
        let t = Instant::now();
        while e.recording_status().unwrap().active {
            assert!(t.elapsed() < Duration::from_secs(8), "did not stop at the limit");
            std::thread::sleep(Duration::from_millis(100));
        }
        let ended = e.recording_status().unwrap().ended.unwrap();
        assert!(ended.contains("time limit"), "{ended}");
        e.stop_recording().unwrap();
        check(&p, 2.0, 60);
        let secs = mp4::read(&p).unwrap().video().unwrap().duration_seconds();
        assert!((secs - 2.0).abs() < 0.02, "cut at {secs} s, not 2 s");

        // MKV, then converted.
        let (p, _) = record(&e, "rec.mkv", 2.5, RecordOptions { format: Format::Mkv, ..opts() });
        let m = mkv::read(&p).unwrap();
        assert!(m.tracks.len() == 2 && !m.truncated, "{m:?}");
        let f = remux::fix(&p, &mut |_| {}).unwrap();
        check(Path::new(&f.path), 2.5, 60);

        // Paused at once and stopped: nothing recorded, no file.
        let p = dir().join("nothing.mp4");
        e.start_recording(p.clone(), opts()).unwrap();
        e.set_recording_paused(true);
        std::thread::sleep(Duration::from_millis(800));
        let err = e.stop_recording().unwrap_err().to_string();
        assert!(err.contains("Nothing was recorded"), "{err}");
        assert!(!p.exists());

        // An instant replay of the last 5 s.
        let r = e.flush_to_disk(Some(5.0)).unwrap();
        check(Path::new(&r.path), r.duration_seconds as f64, 60);
        assert!(r.duration_seconds >= 5.0 && r.duration_seconds < 7.0, "{}", r.duration_seconds);
        e.stop();
    }

    /// The orange square of the test picture in a decoded frame: its left
    /// and right edge on `row`, None when the row has none of it.
    fn square_on_row(f: &crate::media::shrink_verify::Frame, row: u32) -> Option<(u32, u32)> {
        let line = &f.y[(row * f.w) as usize..((row + 1) * f.w) as usize];
        let orange = |v: u8| (75..175).contains(&v);
        let l = line.iter().position(|&v| orange(v))?;
        let r = line.iter().rposition(|&v| orange(v))?;
        Some((l as u32, r as u32 + 1))
    }

    /// Top and bottom edge of the square on `col`.
    fn square_on_col(f: &crate::media::shrink_verify::Frame, col: u32) -> Option<(u32, u32)> {
        let orange = |row: u32| (75..175).contains(&f.y[(row * f.w + col) as usize]);
        let t = (0..f.h).find(|&r| orange(r))?;
        let b = (0..f.h).rev().find(|&r| orange(r))?;
        Some((t, b + 1))
    }

    /// An area recording is cut out of the picture live: the file has the
    /// area's size from the first frame, holds exactly the area's pixels
    /// (the test picture's square is where it should be, at its real size,
    /// not sheared, moving evenly), is ready right at the stop, and the
    /// instant replay keeps the whole picture meanwhile.
    /// `cargo test --release --lib engine_area -- --ignored --test-threads=1 --nocapture`
    #[test]
    #[ignore]
    fn engine_area_recording_is_cut_live() {
        std::env::set_var("LASTSHOT_SYNTH_SIZE", "1280x720");
        let e = engine(cfg(60));
        // The square: 180 px, rows 270..450, crossing 0..1100 once a second.
        let (size, top, travel) = (180u32, 270u32, 1100f64);
        let cases: [(u32, u32, u32, u32); 6] = [
            (300, 200, 640, 360), // plain, inside
            (101, 251, 399, 223), // odd place and odd size
            (0, 0, 1280, 720),    // the whole picture through the area path
            (500, 250, 100, 60),  // tiny: doubled to reach the encoder's minimum
            (880, 268, 400, 452), // touching the right and bottom edges
            (2, 2, 1276, 716),    // nearly everything
        ];
        for (i, (x, y, w, h)) in cases.into_iter().enumerate() {
            let p = dir().join(format!("area{i}.mp4"));
            let _ = std::fs::remove_file(&p);
            let spec = AreaSpec { monitor: 0, x, y, w, h };
            let (ew, eh) = spec.encoded_size();
            let (w, h) = (w & !1, h & !1);
            let k = ew / w;
            let t = Instant::now();
            e.start_recording_area(p.clone(), opts(), spec).unwrap_or_else(|err| panic!("case {i}: {err}"));
            let start_ms = t.elapsed().as_millis();
            std::thread::sleep(Duration::from_secs(3));
            let shot = e.area_shot().expect("a still of the area");
            assert_eq!((shot.width, shot.height, shot.bgra.len() as u32), (w, h, w * h * 4), "case {i}: still");
            let t = Instant::now();
            let r = e.stop_recording().unwrap();
            let stop_ms = t.elapsed().as_millis();
            println!("case {i}: {w}x{h} at {x},{y} -> {}x{} (x{k}), start {start_ms} ms, stop {stop_ms} ms, {} bytes", r.width, r.height, r.size_bytes);
            assert_eq!((r.width, r.height), (ew, eh), "case {i}");
            assert!(start_ms < 2500, "case {i}: start took {start_ms} ms");
            assert!(stop_ms < 1000, "case {i}: stop took {stop_ms} ms");
            assert!(r.has_audio, "case {i}: sound");
            check(&p, 3.0, 60);
            let probe = crate::media::library::probe(&p).unwrap();
            assert_eq!((probe.width, probe.height), (ew, eh), "case {i}: size on disk");

            let frames = crate::media::shrink_verify::decode(&p, 1, 150);
            assert!(frames.len() > 120, "case {i}: {} frames decoded", frames.len());
            // Where the square is in the area, in file pixels.
            let want_top = top.saturating_sub(y).min(h) * k;
            let want_bottom = (top + size).saturating_sub(y).min(h) * k;
            let mid = (want_top + want_bottom) / 2;
            let (mut checked, mut steps, mut last): (u32, Vec<f64>, Option<(usize, u32)>) = (0, Vec::new(), None);
            for (n, f) in frames.iter().enumerate() {
                assert_eq!((f.w, f.h), (ew, eh));
                let mean = f.y.iter().map(|&v| v as u64).sum::<u64>() / f.y.len() as u64;
                if mean > 150 || want_bottom <= want_top + 8 {
                    last = None; // the white flash, or the square is not in this area
                    continue;
                }
                let Some((l, rr)) = square_on_row(f, mid) else {
                    last = None;
                    continue;
                };
                // Whole in the area sideways: its real width, and upright edges.
                if l > 2 && rr + 2 < ew {
                    assert!((rr - l).abs_diff(size * k) <= 3, "case {i} frame {n}: square is {} px wide, not {}", rr - l, size * k);
                    let (t2, b2) = square_on_col(f, (l + rr) / 2).unwrap();
                    assert!(t2.abs_diff(want_top) <= 2 && b2.abs_diff(want_bottom) <= 2, "case {i} frame {n}: rows {t2}..{b2}, not {want_top}..{want_bottom}");
                    // The same edges near its top and bottom rows: no shear.
                    for row in [want_top + 6, want_bottom - 7] {
                        let (l2, r2) = square_on_row(f, row).unwrap();
                        assert!(l2.abs_diff(l) <= 2 && r2.abs_diff(rr) <= 2, "case {i} frame {n}: row {row} has {l2}..{r2}, the middle {l}..{rr}");
                    }
                    checked += 1;
                    if let Some((pn, pl)) = last {
                        if pn + 1 == n && l > pl {
                            steps.push((l - pl) as f64 / k as f64);
                        }
                    }
                    last = Some((n, l));
                } else {
                    // Wider than the area (a tiny area): its rows still tell.
                    if l <= 1 && rr + 1 >= ew {
                        let (t2, b2) = square_on_col(f, ew / 2).unwrap();
                        assert!(t2.abs_diff(want_top) <= 2 && b2.abs_diff(want_bottom) <= 2, "case {i} frame {n}: rows {t2}..{b2}, not {want_top}..{want_bottom}");
                        checked += 1;
                    }
                    last = None;
                }
            }
            if w <= size {
                assert!(checked >= 6, "case {i}: the square filled the area in only {checked} frames");
            }
            if want_bottom > want_top + 8 && w > size + 40 {
                assert!(checked >= 20, "case {i}: the square was whole in only {checked} frames");
                // It moves 1100 px a second: one frame is 18.3 px. Every
                // frame is a new picture (no repeats, no jumps).
                let step = travel / 60.0;
                let off = steps.iter().filter(|s| (**s - step).abs() > 4.0).count();
                assert!(off * 20 <= steps.len(), "case {i}: {off} of {} steps are not {step:.1} px: {steps:?}", steps.len());
            }
            println!("case {i}: ok, {} frames decoded, the square checked in {checked}, {} even steps", frames.len(), steps.len());
        }
        // The replay went on at full size the whole time.
        let r = e.flush_to_disk(Some(8.0)).unwrap();
        assert_eq!((r.width, r.height), (1280, 720));
        assert!(r.duration_seconds >= 8.0, "replay holds {} s", r.duration_seconds);
        // Pause in an area recording: the file is the 3 s around it.
        let p = dir().join("area-paused.mp4");
        let _ = std::fs::remove_file(&p);
        e.start_recording_area(p.clone(), opts(), AreaSpec { monitor: 0, x: 200, y: 100, w: 800, h: 500 }).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        e.set_recording_paused(true);
        std::thread::sleep(Duration::from_millis(1500));
        e.set_recording_paused(false);
        std::thread::sleep(Duration::from_millis(1500));
        e.stop_recording().unwrap();
        check(&p, 3.0, 60);
        // An area outside the picture is refused cleanly, and a plain recording still works after.
        let err = e.start_recording_area(dir().join("bad.mp4"), opts(), AreaSpec { monitor: 0, x: 1000, y: 100, w: 800, h: 500 });
        assert!(err.is_err());
        assert!(e.recording_status().is_none());
        let (p, _) = record(&e, "after-area.mp4", 2.0, opts());
        check(&p, 2.0, 60);
        e.stop();
    }

    #[test]
    #[ignore]
    fn engine_codecs_rate_controls_and_odd_sizes() {
        for (codec, rc, size, fps) in [
            (Codec::Hevc, RateControl::Vbr, "1280x720", 60),
            (Codec::H264, RateControl::Cbr, "1366x768", 30),
            (Codec::H264, RateControl::Cqp, "854x481", 144),
            (Codec::Av1, RateControl::Vbr, "1920x1080", 60),
        ] {
            std::env::set_var("LASTSHOT_SYNTH_SIZE", size);
            let e = engine(RecorderConfig { codec, rate_control: rc, keyframe_seconds: 2.0, ..cfg(fps) });
            let (p, _) = record(&e, &format!("{}-{}-{size}.mp4", codec.as_str(), rc.label()), 3.0, opts());
            check(&p, 3.0, fps);
            e.stop();
        }
        std::env::remove_var("LASTSHOT_SYNTH_SIZE");
    }

    /// Windows' software H.264 encoder (no graphics card encoder: VMs,
    /// remote sessions, old GPUs, or every hardware session taken). It wants
    /// the caller's output sample; without one nothing was ever encoded.
    #[test]
    #[ignore]
    fn engine_software_encoder_records() {
        std::env::set_var("LASTSHOT_SYNTH_SIZE", "1280x720");
        let e = engine(RecorderConfig { encoder_backend: EncoderBackend::Software, performance_mode: false, ..cfg(30) });
        let (p, _) = record(&e, "software.mp4", 3.0, opts());
        assert!(!e.stats().encoder.hardware, "{:?}", e.stats().encoder);
        check(&p, 3.0, 30);
        let r = e.flush_to_disk(Some(3.0)).unwrap();
        check(Path::new(&r.path), r.duration_seconds as f64, 30);
        e.stop();
        std::env::remove_var("LASTSHOT_SYNTH_SIZE");
    }

    /// Real media for the viewer's pre-render bench (fix/viewer-prerender): records the test picture with its
    /// time code strip at 1920x1080 60 fps, no sound, for `LS_BENCH_SECS` (180) into `LS_BENCH_DIR`:
    /// `long.mp4` (a finished recording, what Lastshot saves), then `frag.mp4` (the same samples as a fragmented
    /// MP4 with no index, a crash-cut recording or a download, padded with filler NAL units to `LS_BENCH_MB`, 700)
    /// and `frag.served.mp4` (what the media server serves: the sidx boxes in front of the first moof), plus the
    /// whole sample table of each as `<name>.index.json` for the dev stub, and the Rust side's numbers.
    /// `cargo test --lib viewer_bench_media -- --ignored --test-threads=1 --nocapture`
    #[test]
    #[ignore]
    fn viewer_bench_media() {
        use crate::media::container::{fragindex, mp4::Mode, mp4::Mp4Writer};
        let Ok(out) = std::env::var("LS_BENCH_DIR") else { return };
        let out = PathBuf::from(out);
        std::fs::create_dir_all(&out).unwrap();
        let secs: f64 = std::env::var("LS_BENCH_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(180.0);
        let want_mb: u64 = std::env::var("LS_BENCH_MB").ok().and_then(|s| s.parse().ok()).unwrap_or(700);
        std::env::set_var("LASTSHOT_SYNTH_SIZE", "1920x1080");
        std::env::set_var("LASTSHOT_SYNTH_CODE", "1");
        let e = engine(RecorderConfig { capture_system_audio: false, bitrate_kbps: 40_000, output_dir: out.clone(), ..cfg(60) });
        let long = out.join("long.mp4");
        let _ = std::fs::remove_file(&long);
        e.start_recording(long.clone(), opts()).unwrap();
        std::thread::sleep(Duration::from_secs_f64(secs));
        e.stop_recording().unwrap();
        e.stop();

        let t = Instant::now();
        let info = mp4::read(&long).unwrap();
        let read_ms = t.elapsed().as_secs_f64() * 1e3;
        assert_eq!(info.layout, mp4::Layout::Regular);
        assert!(info.tracks.iter().all(|t| t.config.is_video()), "no sound track in bench media");
        let v = info.video().unwrap().clone();
        let n = v.samples.len();
        let keys = v.samples.iter().filter(|s| s.key).count();
        let ts = v.config.timescale as f64;
        let mut pts: Vec<i64> = v.samples.iter().map(|s| s.dts + s.cts as i64).collect();
        pts.sort();
        let gaps: Vec<f64> = pts.windows(2).map(|w| (w[1] - w[0]) as f64 / ts * 1e3).collect();
        let (gmin, gmax) = gaps.iter().fold((f64::MAX, 0f64), |(a, b), &g| (a.min(g), b.max(g)));
        let uneven = gaps.iter().filter(|g| (**g - 1000.0 / 60.0).abs() > 1.0).count();
        println!(
            "BENCH long.mp4: {} bytes, {n} frames, {keys} key frames, {:.2} s, moov read {read_ms:.1} ms, frame gaps {gmin:.2}..{gmax:.2} ms, {uneven} gaps off the 60 fps grid by > 1 ms",
            std::fs::metadata(&long).unwrap().len(),
            v.duration_seconds()
        );
        // The length prefix is 4 bytes (the filler NAL units below assume it).
        assert_eq!(v.config.config.get(4).map(|b| (b & 3) + 1), Some(4), "avcC length size");

        // The same samples as a fragmented MP4 with no index (never finished), padded to about `want_mb`.
        let frag = out.join("frag.mp4");
        let raw_total: u64 = v.samples.iter().map(|s| s.size as u64).sum();
        let pad = ((want_mb << 20).saturating_sub(raw_total) / n.max(1) as u64).min(4 << 20) as usize;
        {
            use std::io::{Read, Seek, SeekFrom};
            let mut src = std::fs::File::open(&long).unwrap();
            let mut w = Mp4Writer::create(&frag, Mode::Hybrid, vec![v.config.clone()]).unwrap();
            let mut buf = Vec::new();
            for s in &v.samples {
                buf.resize(s.size as usize, 0);
                src.seek(SeekFrom::Start(s.offset)).unwrap();
                src.read_exact(&mut buf).unwrap();
                w.write_sample(0, s.dts, s.cts, s.key, s.duration, |d| {
                    d.extend_from_slice(&buf);
                    if pad > 6 {
                        // A filler NAL unit (type 12): decoders skip it, the file gets the bytes of a busy game.
                        d.extend_from_slice(&((pad - 4) as u32).to_be_bytes());
                        d.push(0x0C);
                        d.extend(std::iter::repeat(0xFF).take(pad - 6));
                        d.push(0x80);
                    }
                })
                .unwrap();
            }
            w.flush().unwrap();
            // Never finished: it stays fragmented, like a recording cut off by a crash.
            drop(w);
        }
        let t = Instant::now();
        let ix = fragindex::scan(&frag).unwrap().expect("a fragment table");
        let scan_ms = t.elapsed().as_secs_f64() * 1e3;
        let t = Instant::now();
        let part = crate::viewer_io::video_index_part(&frag, Some((secs / 2.0, secs / 2.0 + 5.0))).unwrap();
        let part_ms = t.elapsed().as_secs_f64() * 1e3;
        println!(
            "BENCH frag.mp4: {} bytes, {} fragments, {} frames, scan {scan_ms:.1} ms, 5 s part index {part_ms:.1} ms ({} samples, partial {})",
            std::fs::metadata(&frag).unwrap().len(),
            ix.frags.len(),
            ix.video_samples(),
            part.samples.len(),
            part.partial
        );
        assert!(part.partial);
        // Every frame of the part is a frame of the file, at the same time (seek/step accuracy of the partial table).
        let all: std::collections::HashSet<i64> = pts.iter().map(|p| (*p as f64 / ts * 1e6).round() as i64).collect();
        for s in &part.samples {
            assert!(all.contains(&((s.0 * 1e6).round() as i64)), "a partial-table frame time not in the file: {}", s.0);
        }
        // What the media server serves: the sidx boxes in front of the first moof.
        {
            use std::io::{Read, Seek, SeekFrom, Write};
            let served = out.join("frag.served.mp4");
            let mut src = std::fs::File::open(&frag).unwrap();
            let mut dst = std::io::BufWriter::new(std::fs::File::create(&served).unwrap());
            let mut head = vec![0u8; ix.first_moof as usize];
            src.read_exact(&mut head).unwrap();
            dst.write_all(&head).unwrap();
            dst.write_all(&ix.sidx_boxes()).unwrap();
            src.seek(SeekFrom::Start(ix.first_moof)).unwrap();
            std::io::copy(&mut src, &mut dst).unwrap();
        }
        // The whole sample tables for the dev stub (it answers viewer_video_index from these).
        for (name, p) in [("long", &long), ("frag", &frag)] {
            let t = Instant::now();
            let whole = if name == "frag" {
                crate::viewer_io::video_index_part(p, Some((0.0, secs + 10.0))).unwrap()
            } else {
                crate::viewer_io::video_index_part(p, None).unwrap()
            };
            let ms = t.elapsed().as_secs_f64() * 1e3;
            let json = serde_json::to_string(&whole).unwrap();
            println!("BENCH {name} whole index: {} samples, {ms:.1} ms, {} KB as JSON", whole.samples.len(), json.len() / 1024);
            std::fs::write(out.join(format!("{name}.index.json")), json).unwrap();
        }
        std::env::remove_var("LASTSHOT_SYNTH_SIZE");
        std::env::remove_var("LASTSHOT_SYNTH_CODE");
    }

    /// The child side of the kill test: records until it is killed.
    #[test]
    #[ignore]
    fn engine_child_records_until_killed() {
        let Ok(path) = std::env::var("LASTSHOT_KILL_REC") else { return };
        use std::io::Write as _;
        let e = engine(cfg(60));
        e.start_recording(PathBuf::from(&path), opts()).unwrap();
        println!("RECORDING");
        let _ = std::io::stdout().flush();
        std::thread::sleep(Duration::from_secs(60));
    }

    #[test]
    #[ignore]
    fn a_killed_app_leaves_a_playable_recording() {
        use std::io::BufRead as _;
        let p = dir().join("killed.mp4");
        let _ = std::fs::remove_file(&p);
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "media::recorder::engine_e2e::engine_child_records_until_killed",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("LASTSHOT_KILL_REC", &p)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut lines = std::io::BufReader::new(child.stdout.take().unwrap()).lines();
        loop {
            let l = lines.next().expect("child ended early").unwrap();
            if l.contains("RECORDING") {
                break;
            }
        }
        std::thread::sleep(Duration::from_secs(4));
        child.kill().unwrap();
        let _ = child.wait();
        let d = remux::diagnose(&p).unwrap();
        assert_eq!(d.need, remux::Need::RepairInPlace, "{d:?}");
        // Plays as it is, before any repair.
        if let Some(pr) = testdata::probe(&p) {
            assert!(pr.packets("h264").unwrap_or(0) >= 150, "{pr:?}");
            println!("cut-off file plays: {}", pr.stdout.trim());
        }
        let f = remux::fix(&p, &mut |_| {}).unwrap();
        assert!(!f.new_file);
        println!("repaired: {}", f.message);
        let info = mp4::read(&p).unwrap();
        assert_eq!(info.layout, mp4::Layout::Regular);
        let secs = info.video().unwrap().duration_seconds();
        assert!(secs > 2.5, "{secs} s kept of ~4");
        check(&p, secs, 60);
    }

    /// The child side of the window-restart test: one plain window, off
    /// screen and never activated (nothing on the user's desktop changes but
    /// a taskbar button), until it is killed.
    #[test]
    #[ignore]
    fn engine_child_window_until_killed() {
        let Ok(title) = std::env::var("LASTSHOT_CHILD_WINDOW") else { return };
        use std::io::Write as _;
        use windows::core::{w, HSTRING};
        use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::WindowsAndMessaging::*;
        unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
            DefWindowProcW(h, m, w, l)
        }
        unsafe {
            let inst = HINSTANCE(GetModuleHandleW(None).unwrap().0);
            let class = w!("LastshotRestartTestWindow");
            let wc = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: inst, lpszClassName: class, ..Default::default() };
            RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                class,
                &HSTRING::from(title),
                WS_OVERLAPPEDWINDOW,
                -4000,
                -4000,
                640,
                360,
                HWND::default(),
                HMENU::default(),
                inst,
                None,
            )
            .unwrap();
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            // Straight to stdout (println! may be captured by the harness).
            let mut out = std::io::stdout();
            let _ = writeln!(out, "WINDOW {}", hwnd.0 as i64);
            let _ = out.flush();
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    /// Window children to end if the watchdog fires.
    static CHILDREN: Mutex<Vec<u32>> = Mutex::new(Vec::new());

    /// A hang is a test failure, never a stuck test: after `secs` the
    /// process says where the capture thread is and exits.
    fn watchdog(secs: u64) {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(secs));
            eprintln!("WATCHDOG: test still running after {secs} s; capture thread at: {}", CAPTURE_AT.describe());
            for pid in CHILDREN.lock().iter() {
                let _ = std::process::Command::new("taskkill").args(["/F", "/PID", &pid.to_string()]).output();
            }
            std::process::exit(3);
        });
    }

    fn window_child(title: &str) -> (std::process::Child, i64) {
        use std::io::BufRead as _;
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "media::recorder::engine_e2e::engine_child_window_until_killed", "--ignored", "--nocapture", "--test-threads=1"])
            .env("LASTSHOT_CHILD_WINDOW", title)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut lines = std::io::BufReader::new(child.stdout.take().unwrap()).lines();
        loop {
            let l = lines.next().expect("child ended early").unwrap();
            // libtest prints "test name ... " without a line break first.
            if let Some(i) = l.find("WINDOW ") {
                CHILDREN.lock().push(child.id());
                return (child, l[i + 7..].trim().parse().unwrap());
            }
        }
    }

    /// The sandbox hang of 2026-11-17: record an app's window, the app is
    /// killed and started again, then switch to full screen (an engine
    /// stop). The stop must end at once and leave no thread behind. Records
    /// only its own off-screen window with Graphics Capture, never the screen.
    #[test]
    #[ignore]
    fn window_app_restart_then_stop_ends_quickly() {
        trace_crashes();
        watchdog(60);
        std::env::remove_var("LASTSHOT_TEST_INSTANCE");
        assert!(!synthetic_source());
        let title = format!("Lastshot restart test {}", std::process::id());
        let exe = std::env::current_exe().unwrap().file_name().unwrap().to_string_lossy().into_owned();
        let frames = |e: &CaptureEngine| e.shared.frames_encoded.load(Ordering::Relaxed);
        for method in [crate::media::winvis::WindowMethod::Capture] {
            let (mut a, hwnd) = window_child(&title);
            let e = CaptureEngine::new();
            let source = CaptureSource::Window { hwnd, exe: exe.clone(), title: title.clone(), method };
            e.start(RecorderConfig { source, capture_system_audio: false, ..cfg(30) }).expect("engine starts");
            let t = Instant::now();
            while frames(&e) < 15 {
                assert!(t.elapsed() < Duration::from_secs(15), "no frames: {:?}", e.stats().last_error);
                std::thread::sleep(Duration::from_millis(50));
            }
            println!("{method:?}: {} via {}", e.stats().encoder.friendly_name, e.stats().capture_method);
            // Killed like taskkill /F, then started again.
            a.kill().unwrap();
            let _ = a.wait();
            std::thread::sleep(Duration::from_millis(2500));
            println!("window gone: at {}", CAPTURE_AT.describe());
            let (mut b, _) = window_child(&title);
            std::thread::sleep(Duration::from_millis(3000));
            let before = frames(&e);
            std::thread::sleep(Duration::from_millis(500));
            println!("window back: {} frames in 0.5 s, at {}", frames(&e) - before, CAPTURE_AT.describe());
            let t = Instant::now();
            e.stop();
            let took = t.elapsed();
            println!("stop took {} ms", took.as_millis());
            assert!(took < Duration::from_secs(2), "stop took {took:?} (at {})", CAPTURE_AT.describe());
            assert!(e.stalled.lock().is_empty(), "a thread was left: {}", CAPTURE_AT.describe());
            assert!(!e.is_running());
            let _ = b.kill();
            let _ = b.wait();
        }
    }
}

/// Stop, Save and restart never hang and never lose what the user has
/// (R1 / RL2). Pure: no GPU, no screen, no sound; real files in %TEMP%.
#[cfg(test)]
mod never_lose_tests {
    use super::*;
    use crate::media::container::{mp4, testdata::H264Stream};

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-neverlose-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn header(stream: &H264Stream) -> VideoFormatHeader {
        VideoFormatHeader {
            width: stream.width,
            height: stream.height,
            fps_num: 30,
            fps_den: 1,
            bitrate: 1_000_000,
            profile: 66,
            codec: 0,
            sequence_header: stream.header(),
        }
    }

    /// `secs` of real H.264 at 30 fps (a key frame a second) from `t0`.
    fn push_stream(ring: &mut RollingRingBuffer, stream: &H264Stream, generation: u32, t0: i64, secs: u32) -> i64 {
        let frame = HNS_PER_SECOND / 30;
        let mut t = t0;
        for i in 0..secs * 30 {
            let (au, key) = stream.frame(i, 30);
            ring.push(EncodedPacket {
                track: TrackKind::Video,
                data: Arc::from(au.into_boxed_slice()),
                pts_hns: t,
                duration_hns: frame,
                keyframe: key,
                generation, atrack: 0,
            });
            t += frame;
        }
        t
    }

    fn fake_recording(path: PathBuf, thread: std::thread::JoinHandle<RResult<RecEnd>>) -> Recording {
        Recording {
            stop: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            pause_pts: Arc::new(AtomicI64::new(i64::MAX)),
            written_hns: Arc::new(AtomicI64::new(42 * HNS_PER_SECOND)),
            info: Arc::new(RecShared::default()),
            path,
            started: Instant::now(),
            thread: Some(thread),
            area: None,
        }
    }

    #[test]
    fn stop_answers_within_its_deadline_when_the_drive_hangs_and_finishes_later() {
        let d = dir("stall");
        let p = d.join("Game Recording.mp4");
        std::fs::write(&p, vec![1u8; 4096]).unwrap();
        let e = CaptureEngine::new();
        // The recording thread is stuck in a write until "the drive answers".
        let (answer, wait) = std::sync::mpsc::channel::<()>();
        let t = std::thread::spawn(move || {
            let _ = wait.recv();
            Ok(RecEnd { duration_hns: 42 * HNS_PER_SECOND, ..Default::default() })
        });
        *e.recording.lock() = Some(fake_recording(p.clone(), t));
        let (late_tx, late_rx) = std::sync::mpsc::channel();
        let t0 = Instant::now();
        let r = e.stop_recording_within(Duration::from_millis(300), Some(Box::new(move |r| late_tx.send(r).unwrap())));
        let took = t0.elapsed();
        assert!(took < Duration::from_millis(900), "Stop waited {took:?}");
        match r {
            Err(RecorderError::Stalled { path, seconds }) => {
                assert_eq!(path, p.to_string_lossy());
                assert!((seconds - 42.0).abs() < 0.01);
            }
            other => panic!("expected Stalled, got {other:?}"),
        }
        // The app goes on: not recording any more, a new stop is a clean error.
        assert!(e.recording_status().is_none());
        assert!(e.stop_recording().is_err());
        // The file is kept while the thread is stuck.
        assert!(p.exists());
        // The drive answers: the late result is the finished file.
        answer.send(()).unwrap();
        let late = late_rx.recv_timeout(Duration::from_secs(5)).expect("late result").expect("saved");
        assert_eq!(late.path, p.to_string_lossy());
        assert!((late.duration_seconds - 42.0).abs() < 0.01);
        assert_eq!(late.size_bytes, 4096);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_failed_recording_thread_keeps_what_reached_the_disk() {
        let d = dir("failed");
        let kept = d.join("kept.mp4");
        std::fs::write(&kept, vec![1u8; 1000]).unwrap();
        let r = finish_write(&kept, &VideoFormatHeader::default(), 60, Ok(Err(RecorderError::Other("boom".into()))), Instant::now());
        assert!(r.is_err());
        assert!(kept.exists(), "a non-empty file is the user's: kept for the repair");
        let empty = d.join("empty.mp4");
        std::fs::write(&empty, b"").unwrap();
        let _ = finish_write(&empty, &VideoFormatHeader::default(), 60, Ok(Err(RecorderError::Other("boom".into()))), Instant::now());
        assert!(!empty.exists(), "an empty file is not a recording");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_save_is_written_as_partial_and_never_overwrites() {
        let d = dir("partial");
        std::fs::write(d.join("Game 2026.mp4"), b"an older clip").unwrap();
        // A failed mux leaves neither a clip nor a .partial.
        let r = write_new_clip(&d, "Game 2026", |p| {
            assert!(p.to_string_lossy().ends_with(".mp4.partial"), "{}", p.display());
            std::fs::write(p, b"half").unwrap();
            Err(RecorderError::Other("disk full".into()))
        });
        assert!(r.is_err());
        let names: Vec<String> = std::fs::read_dir(&d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(names, vec!["Game 2026.mp4".to_string()], "{names:?}");
        // A good one gets the next name; the old clip is untouched.
        let p = write_new_clip(&d, "Game 2026", |p| std::fs::write(p, b"new clip").map_err(Into::into)).unwrap();
        assert_eq!(p.file_name().unwrap(), "Game 2026_2.mp4");
        assert_eq!(std::fs::read(d.join("Game 2026.mp4")).unwrap(), b"an older clip");
        assert_eq!(std::fs::read(&p).unwrap(), b"new clip");
        assert!(!partial_path(&p).exists());
        // A name taken while the mux ran is not replaced either.
        let p3 = write_new_clip(&d, "Game 2026", |part| {
            std::fs::write(d.join("Game 2026_3.mp4"), b"someone else").unwrap();
            std::fs::write(part, b"mine").map_err(Into::into)
        })
        .unwrap();
        assert_eq!(std::fs::read(d.join("Game 2026_3.mp4")).unwrap(), b"someone else");
        assert_eq!(std::fs::read(&p3).unwrap(), b"mine");
        let err = rename_no_replace(&p3, &d.join("Game 2026.mp4")).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_save_across_a_stream_change_is_one_clip_per_stream() {
        let a = H264Stream::new(320, 176);
        let b = H264Stream::new(256, 144);
        let mut ring = RollingRingBuffer::new(120, 512);
        let t = push_stream(&mut ring, &a, 4, 0, 6);
        push_stream(&mut ring, &b, 5, t, 3);
        let parts = ring.snapshot_parts(None);
        assert_eq!(parts.iter().map(|p| p.0).collect::<Vec<_>>(), vec![4, 5]);
        assert_eq!(parts[0].1.len(), 180);
        assert_eq!(parts[1].1.len(), 90);
        assert!(parts.iter().all(|(g, v, _)| v[0].keyframe() && v.iter().all(|p| p.generation() == *g)));
        // The last 2 s are only the new stream.
        let parts = ring.snapshot_parts(Some(2.0));
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].0, 5);
        // A new stream under a second is not a clip of its own next to a long one.
        let mut ring = RollingRingBuffer::new(120, 512);
        let t = push_stream(&mut ring, &a, 4, 0, 6);
        let frame = HNS_PER_SECOND / 30;
        for i in 0..10 {
            let (au, key) = b.frame(i, 30);
            ring.push(EncodedPacket { track: TrackKind::Video, data: Arc::from(au.into_boxed_slice()), pts_hns: t + i as i64 * frame, duration_hns: frame, keyframe: key, generation: 5, atrack: 0 });
        }
        let mut parts: Vec<_> = ring.snapshot_parts(None).into_iter().map(|(g, v, a)| (g, v, a)).collect();
        keep_long_parts(&mut parts);
        assert_eq!(parts.iter().map(|p| p.0).collect::<Vec<_>>(), vec![4]);
    }

    #[test]
    fn a_restart_keeps_the_replay_history_and_a_plain_stop_drops_it() {
        let a = H264Stream::new(320, 176);
        let e = CaptureEngine::new();
        push_stream(&mut e.shared.ring.lock(), &a, 1, 0, 5);
        e.stop_with(true);
        assert!(e.holds_history());
        assert_eq!(e.shared.ring.lock().video_frames(), 150);
        // A new ring takes the old packets over and ages them with its window.
        let mut fresh = RollingRingBuffer::new(4, 512);
        let old = std::mem::replace(&mut *e.shared.ring.lock(), RollingRingBuffer::new(4, 512));
        fresh.adopt(old);
        push_stream(&mut fresh, &a, 2, 5 * HNS_PER_SECOND, 2);
        let parts = fresh.snapshot_parts(None);
        assert_eq!(parts.iter().map(|p| p.0).collect::<Vec<_>>(), vec![1, 2], "the old stream is still there");
        assert!(fresh.span_seconds() <= 5.1, "{} s kept with a 4 s window", fresh.span_seconds());
        // Turned off by the user: the history goes.
        push_stream(&mut e.shared.ring.lock(), &a, 3, 0, 2);
        e.stop();
        assert!(!e.holds_history());
        assert_eq!(e.shared.ring.lock().video_frames(), 0);
    }

    #[test]
    fn a_save_right_after_a_stream_change_saves_both_streams_with_their_own_headers() {
        let d = dir("twostreams");
        let a = H264Stream::new(320, 176);
        let b = H264Stream::new(256, 144);
        let e = CaptureEngine::new();
        *e.config.write() = RecorderConfig { output_dir: d.clone(), target_fps: 30, clip_app: Some("Game".into()), ..Default::default() };
        {
            let mut g = e.shared.gen_formats.lock();
            g.push((7, header(&a)));
            g.push((8, header(&b)));
        }
        *e.video_format.lock() = Some(header(&b));
        {
            let mut ring = e.shared.ring.lock();
            let t = push_stream(&mut ring, &a, 7, 0, 4);
            push_stream(&mut ring, &b, 8, t, 2);
        }
        e.shared.running.store(true, Ordering::Release);
        let r = e.flush_to_disk(None).unwrap();
        e.shared.running.store(false, Ordering::Release);
        assert_eq!(r.earlier.len(), 1, "{r:?}");
        let main = mp4::read(Path::new(&r.path)).unwrap();
        let v = main.video().unwrap();
        assert_eq!(v.samples.len(), 60);
        assert_eq!((v.config.width, v.config.height), (256, 144), "the new stream with its own header");
        let old = mp4::read(Path::new(&r.earlier[0].path)).unwrap();
        let v = old.video().unwrap();
        assert_eq!(v.samples.len(), 120);
        assert_eq!((v.config.width, v.config.height), (320, 176), "the old stream with ITS header");
        assert!(r.earlier[0].file_name.contains("(earlier)"), "{}", r.earlier[0].file_name);
        // No .partial is left behind.
        assert!(std::fs::read_dir(&d).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".partial")));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A long replay: its older part on disk, its newest part in memory. A
    /// save reads both back into one clip that plays, a shorter save cuts
    /// across the two, and turning the replay off empties the disk part.
    #[test]
    fn a_long_replay_saves_its_disk_part_and_its_memory_part_as_one_clip() {
        use crate::media::disk_ring::DiskTier;
        let d = dir("diskring");
        let a = H264Stream::new(320, 176);
        let e = CaptureEngine::new();
        let clips = d.join("clips");
        std::fs::create_dir_all(&clips).unwrap();
        *e.config.write() = RecorderConfig { output_dir: clips.clone(), target_fps: 30, clip_app: Some("Game".into()), ..Default::default() };
        e.shared.gen_formats.lock().push((3, header(&a)));
        *e.video_format.lock() = Some(header(&a));
        // The memory part holds about 5 s; the rest goes to disk.
        let mut probe = RollingRingBuffer::new(60, 512);
        push_stream(&mut probe, &a, 3, 0, 5);
        let five = probe.bytes();
        {
            let mut ring = e.shared.ring.lock();
            *ring = RollingRingBuffer::new(60, 512);
            ring.set_disk(Some(DiskTier::open(d.join("ring")).unwrap()));
            ring.hard_byte_cap = five;
            push_stream(&mut ring, &a, 3, 0, 20);
            assert_eq!(ring.video_frames(), 600, "nothing lost between the two parts");
            assert!(ring.disk_seconds() > 12.0, "{} s on disk", ring.disk_seconds());
            assert!(ring.bytes() <= five + five / 4, "memory stays at its cap");
        }
        // Let the writer put it on disk, so the save really reads it back.
        let t = Instant::now();
        while e.shared.ring.lock().disk_usage().is_some_and(|u| u.1 > 0) && t.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(e.shared.ring.lock().disk_usage().is_some_and(|u| u.0 > 0 && u.1 == 0), "written to disk");

        e.shared.running.store(true, Ordering::Release);
        let r = e.flush_to_disk(None).unwrap();
        let v = mp4::read(Path::new(&r.path)).unwrap();
        let v = v.video().unwrap();
        assert_eq!(v.samples.len(), 600, "the whole 20 s, disk and memory");
        assert!(v.samples[0].key);
        // The last 8 s: starts on a key frame on disk, ends in memory.
        *e.last_flush.lock() = None;
        let r = e.flush_to_disk(Some(8.0)).unwrap();
        e.shared.running.store(false, Ordering::Release);
        let v = mp4::read(Path::new(&r.path)).unwrap();
        let v = v.video().unwrap();
        assert!((240..=270).contains(&v.samples.len()), "{} frames for 8 s", v.samples.len());
        assert!(v.samples[0].key);
        // Off: the history goes, from disk too.
        e.stop();
        assert_eq!(e.shared.ring.lock().video_frames(), 0);
        assert!(e.shared.ring.lock().disk_usage().map_or(true, |u| u.0 == 0 && u.1 == 0));
        drop(std::mem::replace(&mut *e.shared.ring.lock(), RollingRingBuffer::new(4, 512)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_second_save_while_one_runs_is_the_same_moment() {
        let e = Arc::new(CaptureEngine::new());
        let busy = e.flush_lock.lock();
        let e2 = Arc::clone(&e);
        let second = std::thread::spawn(move || e2.flush_to_disk(None));
        std::thread::sleep(Duration::from_millis(100));
        *e.last_flush.lock() = Some(LastFlush { at: Instant::now(), file_name: "Game 2026.mp4".into(), max_seconds: None });
        drop(busy);
        match second.join().unwrap() {
            Err(RecorderError::SameMoment(name)) => assert_eq!(name, "Game 2026.mp4"),
            other => panic!("expected the same moment, got {other:?}"),
        }
    }

    #[test]
    fn a_longer_save_during_a_short_one_runs_its_own_and_the_auto_save_never_waits() {
        let e = Arc::new(CaptureEngine::new());
        let busy = e.flush_lock.lock();
        // The auto-save (background loop) gives up at once instead of waiting.
        let t = Instant::now();
        assert!(e.flush_to_disk_now(Some(30.0)).is_err());
        assert!(t.elapsed() < Duration::from_millis(100));
        // The whole buffer asked while a 30 s save runs: not "the same moment".
        let e2 = Arc::clone(&e);
        let second = std::thread::spawn(move || e2.flush_to_disk(None));
        std::thread::sleep(Duration::from_millis(100));
        *e.last_flush.lock() = Some(LastFlush { at: Instant::now(), file_name: "Game 30s.mp4".into(), max_seconds: Some(30.0) });
        drop(busy);
        // It ran its own save (here: nothing to save, the engine is off).
        assert!(matches!(second.join().unwrap(), Err(RecorderError::NotRunning)));
        assert!(covers(Some(30.0), Some(30.0)) && covers(None, Some(5.0)) && !covers(Some(30.0), None) && !covers(Some(10.0), Some(30.0)));
    }

    #[test]
    fn a_failed_capture_spawn_rolls_the_start_back() {
        let e = CaptureEngine::new();
        let cfg = RecorderConfig { output_dir: dir("spawn"), capture_system_audio: false, capture_microphone: false, ..Default::default() };
        FAIL_CAPTURE_SPAWN.store(true, Ordering::Release);
        let r = e.start(cfg);
        FAIL_CAPTURE_SPAWN.store(false, Ordering::Release);
        let err = r.unwrap_err().to_string();
        assert!(err.contains("capture thread"), "{err}");
        assert!(!e.is_running(), "not left 'running' with nothing behind it");
        assert_eq!(*e.shared.state.read(), EngineState::Idle);
        assert!(e.stats().last_error.is_some_and(|m| m.contains("capture thread")));
        assert!(e.worker.lock().is_none());
    }

    #[test]
    fn free_space_never_waits_past_its_deadline() {
        let t = Instant::now();
        let _ = free_space_within(&std::env::temp_dir(), Duration::from_secs(2));
        assert!(t.elapsed() < Duration::from_millis(2500));
    }
}

/// The extra output's life on the simulated engine (no graphics card):
/// `cargo test --features headless-sim --lib sim_extra`.
#[cfg(all(test, any(not(windows), feature = "headless-sim")))]
mod sim_extra {
    use super::*;
    use crate::media::tap::{self, ExtraSpec, ExtraState, Source, Tap};
    use std::sync::atomic::AtomicU64;

    #[derive(Default)]
    struct Seen {
        replay: AtomicU64,
        extra: AtomicU64,
        audio: AtomicU64,
        extra_format: AtomicU64,
    }
    impl Tap for Seen {
        fn format(&self, s: Source, _h: &VideoFormatHeader) {
            if s == Source::Extra {
                self.extra_format.fetch_add(1, Ordering::Relaxed);
            }
        }
        fn packet(&self, s: Source, _p: &EncodedPacket) {
            let c = match s {
                Source::Replay => &self.replay,
                Source::Extra => &self.extra,
                Source::Audio => &self.audio,
            };
            c.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn until(what: &str, secs: u64, f: impl Fn() -> bool) {
        let t = Instant::now();
        while !f() {
            assert!(t.elapsed() < Duration::from_secs(secs), "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn grew(c: &AtomicU64, ms: u64) -> u64 {
        let a = c.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(ms));
        c.load(Ordering::Relaxed) - a
    }

    #[test]
    fn the_extra_output_opens_follows_the_pauses_reopens_after_a_restart_and_goes_off() {
        let _s = tap::TEST_SERIAL.lock();
        std::env::set_var("LASTSHOT_TEST_INSTANCE", "1");
        let cfg = RecorderConfig { target_fps: 30, buffer_seconds: 10, ..Default::default() };
        let e = CaptureEngine::new();
        e.start(cfg.clone()).expect("the simulated engine starts");
        let seen = Arc::new(Seen::default());
        let h = tap::add(seen.clone());

        // Open: the format is published before the state says Running.
        let seq = tap::request_extra(Some(ExtraSpec::default()));
        until("Running", 5, || tap::extra_status().state == ExtraState::Running);
        assert!(tap::last_format(Source::Extra).is_some(), "the header is there when Running is");
        assert!(seen.extra_format.load(Ordering::Relaxed) >= 1);
        assert!(grew(&seen.extra, 400) >= 5, "extra packets flow");

        // Privacy: the replay stops, the extra output goes on (black, `hidden`),
        // and its sound goes on (silence).
        e.set_privacy_gate(true);
        std::thread::sleep(Duration::from_millis(100));
        assert!(tap::extra_status().hidden);
        assert_eq!(grew(&seen.replay, 300), 0, "the replay is paused");
        assert!(grew(&seen.extra, 300) >= 4);
        assert!(grew(&seen.audio, 300) >= 4, "sound for the extra output while the replay is paused");
        e.set_privacy_gate(false);
        assert!(!tap::extra_status().hidden);

        // The guard's pause: half the rate, said in the status.
        let full = grew(&seen.extra, 1000);
        e.set_protect(3);
        std::thread::sleep(Duration::from_millis(100));
        let half = grew(&seen.extra, 1000);
        assert!(tap::extra_status().slowed);
        assert!(half * 10 < full * 7, "slowed: {half} vs {full}");
        e.set_protect(0);

        // A restart (a settings change): waits, then opens again by itself
        // for the same request, and its counters go on.
        let frames_before = tap::extra_status().frames;
        e.stop();
        until("Starting after the stop", 5, || tap::extra_status().state == ExtraState::Starting);
        e.start(cfg.clone()).expect("starts again");
        until("Running again", 5, || tap::extra_status().state == ExtraState::Running);
        assert_eq!(tap::extra_status().seq, seq, "the same request");
        assert!(tap::extra_status().frames >= frames_before, "counted from the request, not the reopen");
        assert!(grew(&seen.extra, 300) >= 4);

        // Off: no more extra packets, and no sound while the replay is paused
        // ("Same as the replay" pauses with it).
        tap::request_extra(None);
        assert_eq!(tap::extra_status().state, ExtraState::Off);
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(grew(&seen.extra, 300), 0);
        e.set_privacy_gate(true);
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(grew(&seen.audio, 300), 0, "no sound is encoded for a paused replay's taps");
        e.set_privacy_gate(false);
        drop(h);
        e.stop();
    }
}
#[cfg(test)]
mod record_loop_tests {
    use super::*;
    use crate::media::container::{mp4, testdata::H264Stream};

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-recloop-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn header(stream: &H264Stream) -> VideoFormatHeader {
        VideoFormatHeader {
            width: stream.width,
            height: stream.height,
            fps_num: 30,
            fps_den: 1,
            bitrate: 1_000_000,
            profile: 66,
            codec: 0,
            sequence_header: stream.header(),
        }
    }

    fn push_stream(ring: &Arc<Mutex<RollingRingBuffer>>, stream: &H264Stream, generation: u32, t0: i64, secs: u32) -> i64 {
        let frame = HNS_PER_SECOND / 30;
        let mut t = t0;
        let mut r = ring.lock();
        for i in 0..secs * 30 {
            let (au, key) = stream.frame(i, 30);
            r.push(EncodedPacket {
                track: TrackKind::Video,
                data: Arc::from(au.into_boxed_slice()),
                pts_hns: t,
                duration_hns: frame,
                keyframe: key,
                generation, atrack: 0,
            });
            t += frame;
        }
        t
    }

    struct Rig {
        stop: AtomicBool,
        paused: AtomicBool,
        pause_pts: AtomicI64,
        written: AtomicI64,
        info: RecShared,
    }

    impl Rig {
        fn new() -> Self {
            Rig {
                stop: AtomicBool::new(false),
                paused: AtomicBool::new(false),
                pause_pts: AtomicI64::new(i64::MAX),
                written: AtomicI64::new(0),
                info: RecShared { left_ms: AtomicI64::new(-1), start_hns: AtomicI64::new(i64::MIN), ..Default::default() },
            }
        }
        fn ctl(&self) -> RecControl<'_> {
            RecControl { stop: &self.stop, paused: &self.paused, pause_pts: &self.pause_pts, written: &self.written, info: &self.info }
        }
    }

    #[test]
    fn fat32_caps_the_file_and_splits() {
        let o = fat32_options(RecordOptions::default());
        assert_eq!((o.max_bytes, o.split), (4_000_000_000, true));
        let o = fat32_options(RecordOptions { max_bytes: 1_000_000_000, ..Default::default() });
        assert_eq!(o.max_bytes, 1_000_000_000);
    }

    #[test]
    fn the_pause_rule() {
        assert!(!pause_counts(false, 1, 10_000));
        assert!(!pause_counts(true, 1000, 1000 + PAUSE_BLIP_MS - 1));
        assert!(pause_counts(true, 1000, 1000 + PAUSE_BLIP_MS));
    }

    #[test]
    fn part_names_are_the_next_free_ones() {
        let d = dir("names");
        let first = d.join("Game 2026.mp4");
        assert_eq!(part_path(&first, 2), d.join("Game 2026 (part 2).mp4"));
        std::fs::write(d.join("Game 2026 (part 2).mp4"), b"x").unwrap();
        assert_eq!(part_path(&first, 2), d.join("Game 2026 (part 3).mp4"));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Runs one recording of what is in `ring` (3 s of generation 1) with the
    /// pause set up by `go`, and returns the seconds written.
    fn run_pause(tag: &str, go: impl FnOnce(&Rig) + Send) -> f64 {
        let d = dir(tag);
        let stream = H264Stream::new(320, 176);
        let ring = Arc::new(Mutex::new(RollingRingBuffer::new(120, 512)));
        push_stream(&ring, &stream, 1, 0, 3);
        let h = header(&stream);
        let rig = Rig::new();
        let p = d.join("a.mp4");
        let secs = std::thread::scope(|sc| {
            let t = sc.spawn(|| {
                record_loop(&p, &h, &ring, &ring, 1, -1, false, &RecordOptions::default(), rig.ctl(), &|_| None, &|| {}).unwrap()
            });
            go(&rig);
            // The whole 3 s is written within a moment of the pause settling.
            std::thread::sleep(Duration::from_millis(1500));
            rig.stop.store(true, Ordering::Relaxed);
            t.join().unwrap().duration_hns as f64 / HNS_PER_SECOND as f64
        });
        let _ = std::fs::remove_dir_all(&d);
        secs
    }

    #[test]
    fn a_pause_under_half_a_second_leaves_no_gap() {
        let secs = run_pause("blip", |rig| {
            // Pause pressed at 1 s, released 150 ms later.
            rig.pause_pts.store(HNS_PER_SECOND, Ordering::Relaxed);
            rig.info.paused_since_ms.store(mono_ms(), Ordering::Relaxed);
            rig.paused.store(true, Ordering::Relaxed);
            std::thread::sleep(Duration::from_millis(150));
            rig.paused.store(false, Ordering::Relaxed);
        });
        assert!(secs > 2.9, "every frame is kept across a blip, got {secs} s");
    }

    #[test]
    fn a_real_pause_still_cuts_what_came_after_the_press() {
        let secs = run_pause("real", |rig| {
            rig.pause_pts.store(HNS_PER_SECOND, Ordering::Relaxed);
            rig.info.paused_since_ms.store(mono_ms().saturating_sub(2000), Ordering::Relaxed);
            rig.paused.store(true, Ordering::Relaxed);
        });
        assert!(secs > 0.9 && secs < 1.3, "frames up to the press are kept, got {secs} s");
    }

    #[test]
    fn a_limit_with_split_on_goes_on_in_a_new_file_and_loses_nothing() {
        let d = dir("split");
        let a = H264Stream::new(320, 176);
        let ring = Arc::new(Mutex::new(RollingRingBuffer::new(120, 512)));
        push_stream(&ring, &a, 4, 0, 6);
        let h = header(&a);
        let rig = Rig::new();
        let p = d.join("Game.mp4");
        let opts = RecordOptions { max_seconds: 2.5, split: true, ..Default::default() };
        let end = std::thread::scope(|sc| {
            let th = sc.spawn(|| record_loop(&p, &h, &ring, &ring, 4, -1, false, &opts, rig.ctl(), &|g| (g == 4).then(|| h.clone()), &|| {}).unwrap());
            std::thread::sleep(Duration::from_millis(2500));
            rig.stop.store(true, Ordering::Relaxed);
            th.join().unwrap()
        });
        let mut files: Vec<PathBuf> = end.earlier.iter().map(|e| e.path.clone()).collect();
        files.push(end.last.clone().expect("split says where its newest file is").0);
        assert_eq!(files.len(), 3, "{files:?}");
        let secs: Vec<f64> = files.iter().map(|f| mp4::read(f).unwrap().video().unwrap().duration_seconds()).collect();
        // A key frame is asked for a second before the limit, so each file ends at it (2 s here) and together they are all 6 s.
        assert!(secs.iter().all(|x| (x - 2.0).abs() < 0.2), "{secs:?}");
        assert!(rig.info.ended.lock().is_none(), "a split is not an end");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_display_change_goes_on_in_part_2() {
        let d = dir("parts");
        let a = H264Stream::new(320, 176);
        let b = H264Stream::new(256, 144);
        let ring = Arc::new(Mutex::new(RollingRingBuffer::new(120, 512)));
        let t = push_stream(&ring, &a, 4, 0, 3);
        let (ha, hb) = (header(&a), header(&b));
        let rig = Rig::new();
        let p = d.join("Game.mp4");
        let end = std::thread::scope(|sc| {
            let th = sc.spawn(|| {
                record_loop(&p, &ha, &ring, &ring, 4, -1, false, &RecordOptions::default(), rig.ctl(), &|g| (g == 5).then(|| hb.clone()), &|| {}).unwrap()
            });
            std::thread::sleep(Duration::from_millis(900));
            // The monitor changed: a new stream, 2 s more.
            push_stream(&ring, &b, 5, t, 2);
            std::thread::sleep(Duration::from_millis(1500));
            rig.stop.store(true, Ordering::Relaxed);
            th.join().unwrap()
        });
        let (last, _) = end.last.clone().expect("a continued recording says where its newest part is");
        assert_eq!(last, d.join("Game (part 2).mp4"));
        assert_eq!(end.earlier.len(), 1);
        assert_eq!(end.earlier[0].path, p);
        let first = mp4::read(&p).unwrap();
        assert_eq!(first.video().unwrap().config.width, 320);
        assert!((first.video().unwrap().duration_seconds() - 3.0).abs() < 0.2);
        let second = mp4::read(&last).unwrap();
        assert_eq!(second.video().unwrap().config.width, 256);
        assert!((second.video().unwrap().duration_seconds() - 2.0).abs() < 0.2);
        assert!(rig.info.ended.lock().is_none(), "the recording did not end");
        let _ = std::fs::remove_dir_all(&d);
    }
}

/// Ring-buffer timings for the release opt-level check (ignored by default).
#[cfg(test)]
mod bench {
    use super::*;
    use crate::bench_util::bench;

    fn pkt(track: TrackKind, data: &Arc<[u8]>, pts: i64, dur: i64, key: bool) -> EncodedPacket {
        EncodedPacket { track, data: data.clone(), pts_hns: pts, duration_hns: dur, keyframe: key, generation: 1, atrack: 0 }
    }

    #[test]
    #[ignore]
    fn bench_ring_push_and_snapshot() {
        let big: Arc<[u8]> = Arc::from(vec![7u8; 40_000].into_boxed_slice());
        let small: Arc<[u8]> = Arc::from(vec![3u8; 400].into_boxed_slice());
        let vdur = HNS_PER_SECOND / 60;
        let adur = HNS_PER_SECOND * 1024 / 48_000;
        // A 30 s window filled to its steady state, then one 60 fps video packet + the audio due, per call.
        let mut ring = RollingRingBuffer::new(30, 2000);
        let (mut vi, mut ai, mut vt, mut at) = (0u64, 0u64, 0i64, 0i64);
        let mut step = |ring: &mut RollingRingBuffer| {
            ring.push(pkt(TrackKind::Video, &big, vt, vdur, vi % 60 == 0));
            vi += 1;
            vt += vdur;
            while at < vt {
                ring.push(pkt(TrackKind::Audio, &small, at, adur, true));
                ai += 1;
                at += adur;
            }
        };
        for _ in 0..(31 * 60) {
            step(&mut ring);
        }
        bench("ring_push_60fps_video_plus_audio_steady (per frame)", 60, 500, || step(&mut ring));
        bench("ring_snapshot_30s (clone ~1800 video + 1400 audio Arcs)", 1, 300, || {
            std::hint::black_box(ring.snapshot(None));
        });
        bench("ring_snapshot_10s", 1, 300, || {
            std::hint::black_box(ring.snapshot(Some(10.0)));
        });
        let _ = ai;
    }
}
