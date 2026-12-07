//! WASAPI loopback + microphone capture, mixed and AAC-encoded into the same
//! rolling ring buffer that holds the video packets.
//!
//! Drift avoidance
//! ---------------
//! WASAPI hands every packet a QPC timestamp taken by the audio engine itself.
//! We convert that stamp with exactly the same [`QpcClock`] epoch the capture
//! thread uses for video, so A/V share one monotonic timeline. No resampling
//! guesswork, no "add 40 ms and hope" - the muxer just writes the stamps.
//!
//! The mic is mixed into the loopback stream in the float domain as a plain
//! sum (no pre-scaling: a clip with the mic on is exactly as loud as one
//! without), and a look-ahead limiter on the final mix (`voice::Limiter`,
//! -1 dBFS, recording path only) keeps it from ever clipping. The mix balance
//! is user-controlled: `game_gain`/`mic_gain` carry the permille volumes
//! (0-1000) set in Settings, read fresh on every loop so changes apply live
//! without an engine restart.
//!
//! Honesty: every second the thread writes what each source is doing into
//! [`HEALTH`] (Settings, Home and the bar read it: "what the next clip gets")
//! and into the clip self-check (`selfcheck::SoundSample`), so a saved clip
//! can say "your mic is missing from 0:12" instead of being silently short.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;

use super::recorder::{
    EncodedPacket, QpcClock, RecorderError, RollingRingBuffer, TrackKind, HNS_PER_SECOND,
};

use serde::{Deserialize, Serialize};

/// Whose sound the system-audio track records; set by the engine before
/// audio starts and read every time the endpoint is (re)opened.
pub static APP_AUDIO: parking_lot::RwLock<super::procaudio::AppAudio> =
    parking_lot::RwLock::new(super::procaudio::AppAudio::All);

/// The microphones recorded (ids; "default" = Windows' default mic). Empty =
/// the one mic of `mic_device` (old profiles). Read live by the planner.
pub static MIC_IDS: parking_lot::RwLock<Vec<String>> = parking_lot::RwLock::new(Vec::new());

/// Lastshot's own sound (the viewer, previews) goes into clips too. Off by
/// default: watching a clip while the replay runs never ends up in the next one.
pub static OWN_SOUND: AtomicBool = AtomicBool::new(false);

/// What PC sound and the mics record, applied live (no engine restart): the
/// planner picks the change up within 100 ms.
pub fn set_sources(app_audio: super::procaudio::AppAudio, mics: Vec<String>, own_sound: bool) {
    *APP_AUDIO.write() = app_audio;
    *MIC_IDS.write() = mics;
    OWN_SOUND.store(own_sound, Ordering::Release);
}

// ---------------------------------------------------------------------------
// Separate tracks: each kind of sound on its own track after the mix
// ---------------------------------------------------------------------------
//
// The mix stays track 1 (every player, Discord and phones play it). With
// "Separate tracks in clips" on, the clip also gets one track per kind of
// sound: the game, voice chat, other apps and the mic. Each is encoded beside
// the mix from the same frames on the same grid, so the tracks line up to the
// sample. A track nothing was heard on is left out of the file.

/// The separate tracks, 0-based ("parts"); the file track is the part + 1
/// (0 is the mix).
pub const PARTS: usize = super::mixer::PARTS;
pub const PART_GAME: usize = 0;
pub const PART_VOICE: usize = 1;
pub const PART_OTHER: usize = 2;
pub const PART_MIC: usize = 3;
/// What a track is called when no single app names it.
pub const PART_ROLES: [&str; PARTS] = ["Game", "Voice chat", "Other apps", "Mic"];

static SEPARATE: AtomicBool = AtomicBool::new(true);

/// Separate tracks on or off, applied live (the planner opens or closes the
/// per-app streams within 100 ms; the next clip has them or not).
pub fn set_separate(on: bool) {
    SEPARATE.store(on, Ordering::Release);
}

pub fn separate() -> bool {
    SEPARATE.load(Ordering::Acquire)
}

static SHARE_TRACKS: AtomicBool = AtomicBool::new(false);

/// "Keep the tracks when sharing": off, a shared clip (Discord, the clipboard) carries the
/// mix only, smaller and what every app plays; on, every track goes with it.
pub fn set_share_tracks(on: bool) {
    SHARE_TRACKS.store(on, Ordering::Release);
}

pub fn share_tracks() -> bool {
    SHARE_TRACKS.load(Ordering::Acquire)
}

/// Test copies' engine tests: the made-up sound without the environment.
#[cfg(test)]
pub(crate) static TEST_SYNTH: AtomicBool = AtomicBool::new(false);
#[cfg(all(test, windows, not(feature = "headless-sim")))]
pub(crate) use imp::time_aac_frames;

/// Voice chat apps: their sound goes on the voice chat track.
pub fn voice_app(exe: &str) -> bool {
    let e = exe.to_ascii_lowercase();
    let stem = e.trim_end_matches(".exe");
    matches!(
        stem,
        "discord" | "discordptb" | "discordcanary" | "discorddevelopment" | "vesktop" | "legcord" | "armcord" | "webcord"
            | "teamspeak" | "ts3client_win64" | "ts3client_win32" | "mumble" | "skype" | "teams" | "ms-teams" | "zoom"
            | "slack" | "telegram" | "whatsapp" | "signal" | "guilded" | "element" | "revolt" | "ventrilo" | "raidcall"
            | "viber" | "webex" | "ciscocollabhost" | "lync" | "jitsi meet"
    )
}

/// The track an app's sound goes on.
pub fn part_of(pid: u32, exe: &str) -> usize {
    if voice_app(exe) {
        PART_VOICE
    } else if crate::appname::is_game(pid, exe) {
        PART_GAME
    } else {
        PART_OTHER
    }
}

/// Who was heard on which track, and when (engine clock, 100 ns).
#[derive(Debug, Clone, PartialEq)]
struct Heard {
    part: usize,
    name: String,
    from: i64,
    to: i64,
    /// When it was last heard, in app-run milliseconds (the Settings preview).
    seen_ms: u64,
}

fn run_ms() -> u64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed().as_millis() as u64
}

static HEARD: parking_lot::RwLock<Vec<Heard>> = parking_lot::RwLock::new(Vec::new());

/// Notes that `name` was heard on `part` at `at` (several times a second).
pub fn note_heard(part: usize, name: &str, at: i64) {
    note_heard_in(&mut HEARD.write(), part, name, at);
}

fn note_heard_in(list: &mut Vec<Heard>, part: usize, name: &str, at: i64) {
    // A pause of up to a minute is the same stretch (a round, a call).
    let seen_ms = run_ms();
    if let Some(h) = list.iter_mut().rev().find(|h| h.part == part && h.name == name && at - h.to <= 60 * HEARD_GAP && at >= h.from) {
        h.to = h.to.max(at);
        h.seen_ms = seen_ms;
        return;
    }
    list.push(Heard { part, name: name.to_string(), from: at, to: at, seen_ms });
    // Bounded: the oldest stretches go first (hours of recording stay named
    // by what is newest).
    if list.len() > 512 {
        list.drain(..list.len() - 512);
    }
}

const HEARD_GAP: i64 = HNS_PER_SECOND;

/// What a track of a clip from `from` to `to` (engine clock) is called: the
/// app heard on it ("Valorant"), two apps ("Discord and TeamSpeak"), else
/// what it is ("Game", "Other apps"). The mic is always "Mic".
pub fn part_name(part: usize, from: i64, to: i64) -> String {
    part_name_in(&HEARD.read(), part, from, to)
}

fn part_name_in(list: &[Heard], part: usize, from: i64, to: i64) -> String {
    let role = PART_ROLES.get(part).copied().unwrap_or("Sound").to_string();
    if part == PART_MIC {
        return role;
    }
    let mut names: Vec<&str> = Vec::new();
    for h in list.iter().filter(|h| h.part == part && h.to + HEARD_GAP >= from && h.from <= to + HEARD_GAP) {
        if !names.contains(&h.name.as_str()) {
            names.push(&h.name);
        }
    }
    match names.as_slice() {
        [one] => one.to_string(),
        [a, b] => format!("{a} and {b}"),
        _ => role,
    }
}

/// The names of every track for a clip from `from` to `to` (engine clock).
pub fn part_names(from: i64, to: i64) -> Vec<String> {
    let list = HEARD.read();
    (0..PARTS).map(|p| part_name_in(&list, p, from, to)).collect()
}

/// What the tracks of a clip saved now would be called (Settings shows it
/// under "Separate tracks in clips"): every track that has a source now,
/// named by what was heard on it in the last two minutes.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackPreview {
    pub on: bool,
    /// Track 1 first ("Mix"), then the separate ones.
    pub names: Vec<String>,
}

pub fn tracks_now() -> TrackPreview {
    let now = run_ms();
    let recent: Vec<Heard> = HEARD.read().iter().filter(|h| now.saturating_sub(h.seen_ms) <= 120_000).cloned().collect();
    let mut names = vec!["Mix".to_string()];
    for p in 0..PARTS {
        if recent.iter().any(|h| h.part == p) {
            names.push(part_name_in(&recent, p, i64::MIN / 4, i64::MAX / 4));
        }
    }
    TrackPreview { on: separate(), names }
}

/// What the tracks of a clip saved now would be called (Settings).
#[tauri::command]
pub fn record_tracks_now() -> TrackPreview {
    tracks_now()
}

/// One recorded stream's level (the source meters), ten times a second.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamLevel {
    pub key: String,
    pub label: String,
    pub mic: bool,
    pub db: f32,
}

pub static STREAM_LEVELS: parking_lot::RwLock<Vec<StreamLevel>> = parking_lot::RwLock::new(Vec::new());

pub fn stream_levels() -> Vec<StreamLevel> {
    STREAM_LEVELS.read().clone()
}

/// A linear peak in dBFS (-100 = silence).
pub fn db_of(peak: f32) -> f32 {
    if peak <= 0.00001 {
        -100.0
    } else {
        (20.0 * peak.log10()).max(-100.0)
    }
}

/// One output in the sources picker, with its level now.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputSource {
    pub id: String,
    pub name: String,
    /// Windows' default output (the console role, where games play).
    pub is_default: bool,
    pub db: f32,
    /// A sound router reads it (a virtual cable): its sound reaches the
    /// speakers again through the router.
    pub router_input: bool,
}

/// One app that has sound, in the sources picker.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSource {
    pub exe: String,
    /// As people say it ("Valorant").
    pub name: String,
    pub db: f32,
    /// The outputs its sound is on now (ids).
    pub outputs: Vec<String>,
}

/// What can be recorded right now: the outputs (with levels), the apps
/// with sound, the mics, whether per-app sound works, and a running router.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcesView {
    pub outputs: Vec<OutputSource>,
    pub apps: Vec<AppSource>,
    pub mics: Vec<AudioDevice>,
    pub per_app: bool,
    /// A sound router that runs (Voicemeeter...), as people say it.
    pub router: Option<String>,
    /// The outputs the router plays on now (ids): their sound is the router's copy.
    pub router_outputs: Vec<String>,
}

/// The sources picker's view (read-only: sessions, meters, device names).
#[tauri::command]
pub async fn record_sources_view() -> SourcesView {
    tauri::async_runtime::spawn_blocking(imp::sources_view).await.unwrap_or(SourcesView { outputs: vec![], apps: vec![], mics: vec![], per_app: true, router: None, router_outputs: vec![] })
}

/// Each recorded stream's level now (the meters beside the sources).
#[tauri::command]
pub fn record_stream_levels() -> Vec<StreamLevel> {
    stream_levels()
}

/// An app that plays on an output nothing records.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Elsewhere {
    /// As people say it ("Valorant").
    pub app: String,
    pub exe: String,
    pub device_id: String,
    /// Short device name ("VB3").
    pub device: String,
}

/// One stream recorded right now (Settings lists them under "The next clip gets").
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceLine {
    pub key: String,
    pub label: String,
    pub mic: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: u32 = 2;
// The clip limiter (voice.rs) is timed for 48 kHz interleaved stereo.
const _: () = assert!(SAMPLE_RATE == 48_000 && CHANNELS == 2 && crate::media::voice::RATE as u32 == SAMPLE_RATE);
pub const AAC_BYTES_PER_SECOND: u32 = 24_000; // 192 kbit/s stereo

// ---------------------------------------------------------------------------
// The sound's format (Settings > Recording > Sound). Applied when the engine
// starts, like APP_AUDIO; a running encoder never changes, so one file never
// mixes two formats. The rate stays 48 kHz: the whole pipeline (capture
// resampling, the limiter, video timing) is built on it and 44.1 kHz would
// only add a resampler for no gain in an MP4.
// ---------------------------------------------------------------------------

/// The bit rates (kbit/s) the Windows AAC encoder accepts at 48 kHz.
pub const AAC_KBPS: [u32; 4] = [96, 128, 160, 192];

/// A requested bit rate as one the encoder takes: the nearest allowed one at
/// or above it (192 for anything above the list and for 0, the default).
pub fn snap_aac_kbps(kbps: u32) -> u32 {
    if kbps == 0 {
        return 192;
    }
    AAC_KBPS.iter().copied().find(|k| *k >= kbps).unwrap_or(192)
}

/// kbit/s to the encoder's bytes per second.
/// The byte rates the Windows AAC encoder accepts for an output type (its
/// documentation: 12000, 16000, 20000 and 24000 for 1 or 2 channels, each
/// times 6 for 6 channels; the default is 12000). Every option the settings
/// offer is one of them by construction: see `aac_bytes_for`.
pub const AAC_VALID_BYTES: [u32; 4] = [12_000, 16_000, 20_000, 24_000];

/// The bytes per second for `kbps` and `channels` (1 or 2; 6 is multiplied by 6).
pub fn aac_bytes_for(kbps: u32, channels: u32) -> u32 {
    aac_bytes_for_kbps(kbps) * if channels == 6 { 6 } else { 1 }
}

pub fn aac_bytes_for_kbps(kbps: u32) -> u32 {
    snap_aac_kbps(kbps) * 125
}

static WANT_KBPS: AtomicU32 = AtomicU32::new(192);
static WANT_MONO: AtomicBool = AtomicBool::new(false);
/// Bytes per second and channels of the encoder that was made last (0 = none yet).
static ACTIVE_BPS: AtomicU32 = AtomicU32::new(0);
static ACTIVE_CH: AtomicU32 = AtomicU32::new(0);

/// What the next sound encoder is made with (the engine calls it before it
/// starts the sound thread).
pub fn set_format(kbps: u32, mono: bool) {
    WANT_KBPS.store(snap_aac_kbps(kbps), Ordering::Release);
    WANT_MONO.store(mono, Ordering::Release);
    ACTIVE_CH.store(0, Ordering::Release);
}

fn wanted_format() -> (u32, u32) {
    let ch = if WANT_MONO.load(Ordering::Acquire) { 1 } else { 2 };
    (aac_bytes_for(WANT_KBPS.load(Ordering::Acquire), ch), ch)
}

/// Bytes per second and channels of the encoder that is running (what the
/// file header says); the wanted ones until an encoder exists.
pub fn active_format() -> (u32, u16) {
    let ch = ACTIVE_CH.load(Ordering::Acquire);
    if ch != 0 {
        (ACTIVE_BPS.load(Ordering::Acquire), ch as u16)
    } else {
        let (b, c) = wanted_format();
        (b, c as u16)
    }
}

/// Stereo interleaved PCM to mono (the average of both sides).
pub fn downmix_mono(stereo: &[i16], out: &mut Vec<i16>) {
    out.clear();
    out.extend(stereo.chunks_exact(2).map(|p| ((p[0] as i32 + p[1] as i32) / 2) as i16));
}

pub fn enumerate_audio_devices() -> Vec<AudioDevice> {
    imp::enumerate_audio_devices()
}

// ---------------------------------------------------------------------------
// What each source is doing ("what the next clip gets")
// ---------------------------------------------------------------------------

/// One source of the clip's sound, as the next clip gets it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceHealth {
    /// Sound from this source is wanted in clips (Settings).
    pub wanted: bool,
    /// "off" (not wanted), "starting", "ok", "waiting" (per-app sound: the
    /// app is not running), "muted" (in clips, or in Windows), "failed"
    /// (wanted, but nothing is recorded), "silent" (open, but the sound
    /// plays somewhere Lastshot doesn't listen).
    pub state: &'static str,
    /// The device it records from, as Windows names it.
    pub device: Option<String>,
    /// Whose sound (per-app sound): "Only Valorant" / "Everything except Discord".
    pub scope: Option<String>,
    /// What the user should know, in plain words (None when all is well).
    pub note: Option<String>,
    /// PC sound: an app playing on an output nothing records (the fix buttons use it).
    pub elsewhere: Option<Elsewhere>,
}

impl SourceHealth {
    pub const OFF: Self = Self { wanted: false, state: "off", device: None, scope: None, note: None, elsewhere: None };
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioHealth {
    pub pc: SourceHealth,
    pub mic: SourceHealth,
    /// Every stream recorded right now (apps, outputs, mics).
    pub sources: Vec<SourceLine>,
}

/// Written by the audio thread once a second; read by the engine's stats.
pub static HEALTH: parking_lot::RwLock<AudioHealth> =
    parking_lot::RwLock::new(AudioHealth { pc: SourceHealth::OFF, mic: SourceHealth::OFF, sources: Vec::new() });

pub fn health() -> AudioHealth {
    HEALTH.read().clone()
}

/// What one source looked like this second (the audio thread's facts).
#[derive(Debug, Clone, Default)]
pub struct Facts {
    pub wanted: bool,
    /// The device (or process stream) is open and delivering.
    pub open: bool,
    pub device: Option<String>,
    pub scope: Option<String>,
    /// Why it could not be opened, in plain words.
    pub failure: Option<String>,
    /// Per-app sound "Only X" while X is not running: X's name.
    pub waiting_for: Option<String>,
    /// The clip volume (permille, 0-1000).
    pub gain: u32,
    /// Muted in clips from the control bar (mic only).
    pub muted_in_clips: bool,
    /// Windows has this device muted (mic only).
    pub windows_muted: bool,
    /// Seconds in a row without any sound (PC sound only).
    pub silent_secs: u32,
    /// An app that plays on an output nothing records, and that output.
    pub elsewhere: Option<(String, String)>,
    /// Something else the user should know (double sound, an unplugged
    /// output, older Windows), in plain words.
    pub extra: Option<String>,
}

/// Seconds of PC-sound silence before the "plays elsewhere" check runs.
pub const SILENT_CHECK_SECS: u32 = 10;

/// An exe as people say it: "VALORANT-Win64-Shipping.exe" -> "Valorant".
pub fn app_name(exe: &str) -> String {
    let e = exe.trim();
    let mut base = e.strip_suffix(".exe").or_else(|| e.strip_suffix(".EXE")).unwrap_or(e);
    // Anti-cheat tails come last ("..-Win64-Shipping_EAC"): strip until none is left.
    let tails = ["_EAC", "_BE", "_x64", "_x86", "-Win64-Shipping", "-Win32-Shipping", "-WinGDK-Shipping", "-Shipping"];
    while let Some(t) = tails.iter().find(|t| base.len() > t.len() && base.is_char_boundary(base.len() - t.len()) && base[base.len() - t.len()..].eq_ignore_ascii_case(t)) {
        base = &base[..base.len() - t.len()];
    }
    if base.len() > 3 && base.chars().all(|c| !c.is_lowercase()) && base.chars().any(|c| c.is_alphabetic()) {
        let lower = base.to_lowercase();
        let mut c = lower.chars();
        return c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default();
    }
    let mut c = base.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// What a source's facts mean for the clip: the state shown in Settings and
/// Home, and the mark kept for the clip's self-check.
pub fn judge(pc: bool, f: &Facts) -> (SourceHealth, u8) {
    use super::selfcheck::mark;
    let mut h = SourceHealth { wanted: f.wanted, state: "ok", device: f.device.clone(), scope: f.scope.clone(), note: None, elsewhere: None };
    if !f.wanted {
        return (SourceHealth::OFF, mark::OFF);
    }
    let what = if pc { "PC sound" } else { "Mic" };
    if let Some(app) = &f.waiting_for {
        h.state = "waiting";
        h.note = Some(if app.contains(" and ") {
            format!("Waiting for {app}: you record only their sound, and none of them is running.")
        } else {
            format!("Waiting for {}: you record only its sound, and it isn't running.", app_name(app))
        });
        return (h, mark::WAITING);
    }
    if !f.open {
        h.state = "failed";
        h.note = Some(f.failure.clone().unwrap_or_else(|| format!("{what} is not recorded right now; Lastshot keeps trying.")));
        return (h, mark::MISSING);
    }
    if f.muted_in_clips {
        h.state = "muted";
        h.note = Some("Muted in clips from the control bar.".into());
        return (h, mark::MUTED_CLIP);
    }
    if f.gain == 0 {
        h.state = "muted";
        h.note = Some(format!("{what} volume in clips is 0%."));
        return (h, mark::MUTED_CLIP);
    }
    if f.windows_muted {
        h.state = "muted";
        h.note = Some("Windows has this mic muted (the mic shortcut, a headset button or Windows' sound settings), so clips get no voice.".into());
        return (h, mark::MUTED_WINDOWS);
    }
    if pc {
        if let Some((app, dev)) = &f.elsewhere {
            h.state = "silent";
            // One calm line that stays the same while it holds (no growing
            // counter); the fix is a button inside Lastshot (record that
            // output too, or every output), never a change to Windows.
            let short = |d: &str| d.split(" (").next().unwrap_or(d).trim().to_string();
            h.note = Some(format!("{} plays on {}, which isn't recorded.", app_name(app), short(dev)));
            return (h, mark::OK);
        }
    }
    if let Some(n) = &f.extra {
        h.state = "note";
        h.note = Some(n.clone());
    }
    (h, mark::OK)
}

/// A device error in plain words (the HRESULTs WASAPI gives).
pub fn plain_failure(pc: bool, code: u32, name: &str, detail: &str) -> String {
    match code {
        0x8007_0490 if pc => "No output device is connected to Windows.".into(),
        0x8007_0490 => format!("{name} is not connected."),
        0x8889_0004 => format!("{name} was unplugged or turned off."),
        0x8889_000A => format!("{name} is used by another app in exclusive mode."),
        0x8007_0005 if !pc => "Windows doesn't let desktop apps use the microphone (Settings › Privacy & security › Microphone).".into(),
        0x8889_0010 => "The Windows Audio service is not running.".into(),
        _ => format!("{name} could not be opened ({detail})."),
    }
}

/// The one-line text the old `audio_error` field carries (the toast and the
/// deck banner read it): every source that is wanted and not recorded.
pub fn error_line(h: &AudioHealth) -> Option<String> {
    let parts: Vec<String> = [("PC sound", &h.pc), ("Microphone", &h.mic)]
        .iter()
        .filter(|(_, s)| s.state == "failed")
        .map(|(n, s)| format!("{n}: {}", s.note.as_deref().unwrap_or("not recorded")))
        .collect();
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// Where the sound thread is (logged when a stop takes too long).
pub static AUDIO_AT: super::recorder::Breadcrumb = super::recorder::Breadcrumb::new();

pub struct AudioCapture {
    stop: Arc<AtomicBool>,
    handles: Vec<std::thread::JoinHandle<()>>,
}

impl AudioCapture {
    /// `status` is the engine's shared audio-error slot: the thread writes the
    /// reason it cannot capture (endpoint busy, AAC missing...) so the UI can
    /// show *why* clips come out without audio instead of guessing.
    ///
    /// `privacy_gate` is the engine's gate flag: while it is set the ring has
    /// been cleared and capture is paused, so the audio thread must not push
    /// either. It used to ignore the gate, which let audio accumulate against
    /// an empty video queue for as long as the user stayed alt-tabbed.
    #[allow(clippy::too_many_arguments)]
    pub fn start(
        system: bool,
        mic: bool,
        game_gain: Arc<AtomicU32>,
        mic_gain: Arc<AtomicU32>,
        mic_device: Arc<parking_lot::RwLock<Option<String>>>,
        ring: Arc<Mutex<RollingRingBuffer>>,
        generation: Arc<AtomicU32>,
        status: Arc<Mutex<Option<String>>>,
        clock: Arc<QpcClock>,
        performance_mode: bool,
        privacy_gate: Arc<AtomicBool>,
    ) -> Result<Self, RecorderError> {
        let stop = Arc::new(AtomicBool::new(false));
        let mut handles = Vec::new();
        {
            let starting = |on: bool| if on { SourceHealth { wanted: true, state: "starting", ..SourceHealth::OFF } } else { SourceHealth::OFF };
            *HEALTH.write() = AudioHealth { pc: starting(system), mic: starting(mic), sources: Vec::new() };
        }

        if system || mic {
            let stop_c = Arc::clone(&stop);
            let gg_c = Arc::clone(&game_gain);
            let mg_c = Arc::clone(&mic_gain);
            let md_c = Arc::clone(&mic_device);
            let ring_c = Arc::clone(&ring);
            let gen_c = Arc::clone(&generation);
            let status_c = Arc::clone(&status);
            let clock_c = Arc::clone(&clock);
            let gate_c = Arc::clone(&privacy_gate);
            let h = std::thread::Builder::new()
                .name("lastshot-audio".into())
                .spawn(move || {
                    imp::run(
                        system,
                        mic,
                        gg_c,
                        mg_c,
                        md_c,
                        stop_c,
                        ring_c,
                        gen_c,
                        status_c,
                        clock_c,
                        performance_mode,
                        gate_c,
                    );
                })
                .map_err(|e| RecorderError::Other(format!("audio thread: {e}")))?;
            handles.push(h);
        }

        Ok(Self { stop, handles })
    }

    /// Stops the sound threads, waiting up to `wait` for them; returns the
    /// ones still running then (the engine keeps them and joins them later).
    pub fn stop_within(self, wait: std::time::Duration) -> Vec<std::thread::JoinHandle<()>> {
        self.stop.store(true, Ordering::Release);
        *HEALTH.write() = AudioHealth { pc: SourceHealth::OFF, mic: SourceHealth::OFF, sources: Vec::new() };
        let deadline = std::time::Instant::now() + wait;
        let mut stuck = Vec::new();
        for h in self.handles {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if let Err(h) = super::recorder::join_within(h, left) {
                stuck.push(h);
            }
        }
        stuck
    }
}

/// The last failure logged per device ("loopback", "microphone", "aac").
static LAST_WARN: parking_lot::Mutex<Vec<(&'static str, String)>> = parking_lot::Mutex::new(Vec::new());

/// Logs a device or encoder failure when it changes, not on every retry
/// (the retry runs every second); `None` says it works again (logged once).
/// Returns whether a line was written.
#[cfg_attr(any(not(windows), feature = "headless-sim"), allow(dead_code))]
fn warn_changed(key: &'static str, msg: Option<&str>) -> bool {
    let mut l = LAST_WARN.lock();
    let at = l.iter().position(|(k, _)| *k == key);
    match (msg, at) {
        (Some(m), Some(i)) if l[i].1 == m => false,
        (Some(m), _) => {
            log::warn!("[lastshot::audio] {}", m.replace('\n', " "));
            match at {
                Some(i) => l[i].1 = m.to_string(),
                None => l.push((key, m.to_string())),
            }
            true
        }
        (None, Some(i)) => {
            l.remove(i);
            log::info!("[lastshot::audio] {key} works again");
            true
        }
        (None, None) => false,
    }
}

/// How long to wait before trying a failed encoder again: 1 s for the first
/// three tries, then 10 s, then a minute.
#[cfg_attr(any(not(windows), feature = "headless-sim"), allow(dead_code))]
fn retry_after(fails: u32) -> std::time::Duration {
    std::time::Duration::from_secs(match fails {
        0..=2 => 1,
        3..=5 => 10,
        _ => 60,
    })
}

// ---------------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------------

#[cfg(all(windows, not(feature = "headless-sim")))]
mod imp {
    use super::*;
    use windows::Win32::Media::Audio::*;
    use windows::Win32::Media::MediaFoundation::*;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL, THREAD_PRIORITY_NORMAL,
    };

    use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

    const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: windows::core::GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 14,
    };

    #[allow(dead_code)]
    pub(super) fn enumerate_audio_devices() -> Vec<AudioDevice> {
        let mut devices = Vec::new();
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let enumerator: IMMDeviceEnumerator = match CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) {
                Ok(e) => e,
                Err(_) => return devices,
            };

            let default_id = enumerator
                .GetDefaultAudioEndpoint(eCapture, eConsole)
                .ok()
                .and_then(|d| d.GetId().ok())
                .map(|pw| pw.to_string().unwrap_or_default());

            let collection = match enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE) {
                Ok(c) => c,
                Err(_) => return devices,
            };

            let count = collection.GetCount().unwrap_or(0);
            for i in 0..count {
                if let Ok(device) = collection.Item(i) {
                    let id = match device.GetId() {
                        Ok(pw) => pw.to_string().unwrap_or_default(),
                        Err(_) => continue,
                    };
                    let name = device
                        .OpenPropertyStore(windows::Win32::System::Com::STGM(0))
                        .ok()
                        .and_then(|store| store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME).ok())
                        .map(|pv| pv.to_string())
                        .unwrap_or_else(|| "Unknown Microphone".to_string());

                    let is_default = default_id.as_deref() == Some(&id);
                    devices.push(AudioDevice {
                        id,
                        name,
                        is_default,
                    });
                }
            }
        }
        devices
    }

    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: windows::core::GUID =
        windows::core::GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

    pub(super) struct Endpoint {
        pub(super) client: IAudioClient,
        pub(super) capture: IAudioCaptureClient,
        pub(super) channels: u32,
        pub(super) rate: u32,
        pub(super) float: bool,
        pub(super) bits: u32,
        pub(super) resample_phase: f64,
        pub(super) temp_stereo: Vec<f32>,
        /// The device this stream reads (an output for loopback, the mic for
        /// microphones; "" for per-app sound).
        pub(super) device_id: String,
        /// The device's name as Windows shows it ("" for per-app sound).
        pub(super) name: String,
        /// Microphones: the endpoint's volume, to read Windows' mute (read only).
        pub(super) volume: Option<windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume>,
    }

    /// The id of Windows' default output device right now.
    /// Windows' default microphone (console role, as open_endpoint picks it).
    pub(super) unsafe fn default_capture_id(enumerator: &IMMDeviceEnumerator) -> Option<String> {
        let d = enumerator
            .GetDefaultAudioEndpoint(eCapture, eConsole)
            .or_else(|_| enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications))
            .ok()?;
        let id = d.GetId().ok()?;
        let s = id.to_string().ok();
        CoTaskMemFree(Some(id.0 as *const std::ffi::c_void));
        s
    }

    pub(super) unsafe fn default_render_id(enumerator: &IMMDeviceEnumerator) -> Option<String> {
        let d = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
        let id = d.GetId().ok()?;
        let s = id.to_string().ok();
        CoTaskMemFree(Some(id.0 as *const std::ffi::c_void));
        s
    }

    /// A device's name as Windows shows it.
    pub(super) unsafe fn device_name(device: &IMMDevice) -> String {
        device
            .OpenPropertyStore(windows::Win32::System::Com::STGM(0))
            .ok()
            .and_then(|store| store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME).ok())
            .map(|pv| pv.to_string())
            .unwrap_or_else(|| "an unnamed device".to_string())
    }

    /// A process-loopback stream as an endpoint (48 kHz stereo float).
    unsafe fn process_endpoint(pid: u32, include: bool, name: String) -> windows::core::Result<Endpoint> {
        let (client, capture) = super::super::procaudio::open(pid, include)?;
        Ok(Endpoint {
            client,
            capture,
            channels: 2,
            rate: 48_000,
            float: true,
            bits: 32,
            resample_phase: 0.0,
            temp_stereo: Vec::new(),
            device_id: String::new(),
            name,
            volume: None,
        })
    }

    /// Opens a stream: an output's loopback (`loopback`, the output `device_id`
    /// or Windows' default when None) or a microphone (the picked one, or
    /// Windows' default for None / "default").
    pub(super) unsafe fn open_endpoint(loopback: bool, device_id: Option<&str>) -> windows::core::Result<Endpoint> {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let picked = device_id.filter(|s| !s.is_empty() && *s != "default");
        let device = if let Some(id) = picked {
            // The device the user picked, and only that one. A mic used to
            // fall back to Windows' default mic without a word when the picked
            // one was gone, so a clip could carry the room through a laptop or
            // webcam mic the user never chose. Now the clip and Settings say
            // the picked device is missing.
            let hstring = windows::core::HSTRING::from(id);
            let d = enumerator.GetDevice(&hstring)?;
            if d.GetState().map(|s| s != DEVICE_STATE_ACTIVE).unwrap_or(true) {
                return Err(windows::core::Error::new(windows::core::HRESULT(0x8889_0004u32 as i32), "not connected"));
            }
            d
        } else if loopback {
            enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?
        } else {
            enumerator
                .GetDefaultAudioEndpoint(eCapture, eConsole)
                .or_else(|_| enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications))?
        };
        let name = device_name(&device);
        let id = device.GetId().ok().and_then(|p| {
            let s = p.to_string().ok();
            CoTaskMemFree(Some(p.0 as *const std::ffi::c_void));
            s
        });
        let device_id = id.unwrap_or_default();
        if loopback {
            // Said once per device, so a clip without sound can be traced
            // to the device that was listened to.
            log::info!("[lastshot::audio] system sound from \"{name}\" (output loopback)");
        } else {
            log::info!("[lastshot::audio] microphone \"{name}\"");
        }
        let volume = if loopback {
            None
        } else {
            device.Activate::<windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume>(CLSCTX_ALL, None).ok()
        };
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
        let mix = client.GetMixFormat()?;
        let wf = &*mix;

        let flags = if loopback {
            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
        } else {
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
        };
        // 200 ms of room: the audio thread drains every ~10 ms, and a longer
        // buffer costs nothing in a capture (nobody hears it) while it rides
        // out a slow moment without losing sound.
        const BUFFER_HNS: i64 = 2_000_000;

        // The loopback gets a hidden session of its own: on the default
        // session it showed in Windows' mixers as a second, silent "Lastshot"
        // echoing everything a moment late. The mic keeps its flags.
        let mut client = client;
        if loopback {
            let guid = windows::core::GUID::from_u128(crate::audio_self::fresh_session_guid());
            let hidden = flags | crate::audio_self::HIDDEN_SESSION_FLAGS;
            match client.Initialize(AUDCLNT_SHAREMODE_SHARED, hidden, BUFFER_HNS, 0, mix, Some(&guid)) {
                Ok(()) => crate::audio_self::note_stream(crate::audio_self::OwnStream::PcSound, true, ""),
                Err(e) => {
                    crate::audio_self::note_stream(crate::audio_self::OwnStream::PcSound, false, &e.to_string());
                    client = device.Activate(CLSCTX_ALL, None)?;
                    client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, BUFFER_HNS, 0, mix, None)?;
                }
            }
        } else {
            client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, BUFFER_HNS, 0, mix, None)?;
        }

        let capture: IAudioCaptureClient = client.GetService()?;
        let channels = wf.nChannels as u32;
        let rate = wf.nSamplesPerSec;
        let bits = wf.wBitsPerSample as u32;

        // Determine sample encoding (mix format is virtually always 32-bit float).
        let float = if wf.wFormatTag == 0xFFFE {
            let ext = mix as *const WAVEFORMATEXTENSIBLE;
            let subformat = unsafe { std::ptr::addr_of!((*ext).SubFormat).read_unaligned() };
            subformat == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
        } else {
            wf.wFormatTag == 3
        };

        client.Start()?;
        CoTaskMemFree(Some(mix as *const std::ffi::c_void));

        Ok(Endpoint {
            client,
            capture,
            channels,
            rate,
            float,
            bits,
            resample_phase: 0.0,
            temp_stereo: Vec::new(),
            device_id,
            name,
            volume,
        })
    }

    /// The picked mic's name, also when it is not connected ("" if unknown).
    unsafe fn mic_name(enumerator: Option<&IMMDeviceEnumerator>, id: Option<&str>) -> String {
        let Some(en) = enumerator else { return String::new() };
        let dev = match id.filter(|s| !s.is_empty() && *s != "default") {
            Some(id) => en.GetDevice(&windows::core::HSTRING::from(id)).ok(),
            None => en.GetDefaultAudioEndpoint(eCapture, eConsole).ok(),
        };
        dev.map(|d| device_name(&d)).unwrap_or_default()
    }

    /// The HRESULT of an open error, for `plain_failure`.
    fn code_of(e: &windows::core::Error) -> u32 {
        e.code().0 as u32
    }

    /// Resamples stereo interleaved float buffer from `in_rate` to `out_rate`.
    fn resample_stereo(
        src: &[f32],
        in_rate: u32,
        out_rate: u32,
        phase: &mut f64,
        out: &mut Vec<f32>,
    ) {
        if in_rate == out_rate || src.is_empty() {
            out.extend_from_slice(src);
            return;
        }
        let in_frames = src.len() / 2;
        if in_frames <= 1 {
            return;
        }
        let ratio = in_rate as f64 / out_rate as f64;
        let mut p = *phase;
        while p < (in_frames - 1) as f64 {
            let idx = p as usize;
            let frac = (p - idx as f64) as f32;
            let i0 = idx * 2;
            let i1 = (idx + 1) * 2;
            let l0 = src[i0];
            let r0 = src[i0 + 1];
            let l1 = src[i1];
            let r1 = src[i1 + 1];
            out.push(l0 + (l1 - l0) * frac);
            out.push(r0 + (r1 - r0) * frac);
            p += ratio;
        }
        *phase = (p - in_frames as f64).max(0.0);
    }

    /// Drains every packet waiting on `ep` into the mixer under `key`, each
    /// placed at the time Windows stamped on it. `origin_hns` is the engine
    /// clock's origin in the same 100 ns QPC units WASAPI stamps with.
    /// False when the stream broke (device gone, app closed).
    unsafe fn drain_endpoint(ep: &mut Endpoint, key: &str, mixer: &mut crate::media::mixer::Mixer, origin_hns: i64, scratch: &mut Vec<f32>) -> bool {
        loop {
            let packet = match ep.capture.GetNextPacketSize() {
                Ok(p) => p,
                Err(e) => {
                    log::warn!("[lastshot::audio] {key}: GetNextPacketSize failed (device reset, unplugged or the app closed): {e}");
                    return false;
                }
            };
            if packet == 0 {
                return true;
            }
            let mut data: *mut u8 = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            let mut dev_pos = 0u64;
            let mut qpc = 0u64;
            if let Err(e) = ep.capture.GetBuffer(
                &mut data,
                &mut frames,
                &mut flags,
                Some(&mut dev_pos),
                Some(&mut qpc),
            ) {
                log::warn!("[lastshot::audio] {key}: GetBuffer failed: {e}");
                return false;
            }
            let at = (qpc != 0).then(|| crate::media::mixer::frame_of_hns(qpc as i64 - origin_hns));

            let silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0;
            let n = frames as usize * ep.channels as usize;
            let frames_channels = frames as usize * CHANNELS as usize;
            scratch.clear();
            ep.temp_stereo.clear();
            let dst: &mut Vec<f32> = if ep.rate == SAMPLE_RATE { scratch } else { &mut ep.temp_stereo };
            if silent || data.is_null() {
                dst.resize(frames_channels, 0.0);
            } else if ep.float {
                let src = std::slice::from_raw_parts(data as *const f32, n);
                downmix(src, ep.channels, dst);
            } else if ep.bits == 16 {
                let src = std::slice::from_raw_parts(data as *const i16, n);
                let tmp: Vec<f32> = src.iter().map(|s| *s as f32 / 32768.0).collect();
                downmix(&tmp, ep.channels, dst);
            } else {
                dst.resize(frames_channels, 0.0);
            }
            if ep.rate != SAMPLE_RATE {
                resample_stereo(&ep.temp_stereo, ep.rate, SAMPLE_RATE, &mut ep.resample_phase, scratch);
            }
            let _ = ep.capture.ReleaseBuffer(frames);
            mixer.push(key, at, scratch);
        }
    }

    /// Any channel layout ➜ interleaved stereo.
    fn downmix(src: &[f32], channels: u32, out: &mut Vec<f32>) {
        match channels {
            1 => {
                for s in src {
                    out.push(*s);
                    out.push(*s);
                }
            }
            2 => out.extend_from_slice(src),
            n => {
                let n = n as usize;
                for frame in src.chunks_exact(n) {
                    // L = FL + 0.707*C + 0.707*SL, R = FR + 0.707*C + 0.707*SR
                    let c = frame.get(2).copied().unwrap_or(0.0) * 0.707;
                    let l = frame[0] + c + frame.get(4).copied().unwrap_or(0.0) * 0.707;
                    let r = frame[1] + c + frame.get(5).copied().unwrap_or(0.0) * 0.707;
                    // No clamp: the clip's limiter keeps the ceiling
                    // without flattening the peaks.
                    out.push(l);
                    out.push(r);
                }
            }
        }
    }

    /// Media Foundation AAC encoder MFT wrapper (PCM16 stereo 48 k ➜ AAC-LC).
    struct AacEncoder {
        transform: IMFTransform,
        /// 1 or 2: what this encoder was made with.
        channels: u32,
    }

    impl AacEncoder {
        unsafe fn new() -> windows::core::Result<Self> {
            let transform: IMFTransform = CoCreateInstance(
                &AACMFTEncoder,
                None,
                windows::Win32::System::Com::CLSCTX_INPROC_SERVER,
            )?;
            let (aac_bps, channels) = wanted_format();

            let in_type = MFCreateMediaType()?;
            in_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
            in_type.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
            in_type.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, SAMPLE_RATE)?;
            in_type.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels)?;
            in_type.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
            in_type.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, channels * 2)?;
            in_type.SetUINT32(
                &MF_MT_AUDIO_AVG_BYTES_PER_SECOND,
                SAMPLE_RATE * channels * 2,
            )?;

            let out_type = MFCreateMediaType()?;
            out_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
            out_type.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC)?;
            out_type.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, SAMPLE_RATE)?;
            out_type.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels)?;
            out_type.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
            out_type.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, aac_bps)?;
            out_type.SetUINT32(&MF_MT_AAC_PAYLOAD_TYPE, 0)?;
            out_type.SetUINT32(&MF_MT_AAC_AUDIO_PROFILE_LEVEL_INDICATION, 0x29)?;

            transform.SetOutputType(0, &out_type, 0)?;
            transform.SetInputType(0, &in_type, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;

            ACTIVE_BPS.store(aac_bps, Ordering::Release);
            ACTIVE_CH.store(channels, Ordering::Release);
            Ok(Self { transform, channels })
        }

        unsafe fn encode(
            &self,
            pcm: &[i16],
            pts_hns: i64,
            mut sink: impl FnMut(&[u8], i64, i64),
        ) -> windows::core::Result<()> {
            let bytes = pcm.len() * 2;
            let buffer = MFCreateMemoryBuffer(bytes as u32)?;
            let mut ptr: *mut u8 = std::ptr::null_mut();
            buffer.Lock(&mut ptr, None, None)?;
            std::ptr::copy_nonoverlapping(pcm.as_ptr() as *const u8, ptr, bytes);
            buffer.Unlock()?;
            buffer.SetCurrentLength(bytes as u32)?;

            let duration = (pcm.len() as i64 / self.channels as i64) * HNS_PER_SECOND
                / SAMPLE_RATE as i64;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime(pts_hns)?;
            sample.SetSampleDuration(duration)?;
            self.transform.ProcessInput(0, &sample, 0)?;

            loop {
                let mut status = 0u32;
                let info = self.transform.GetOutputStreamInfo(0)?;
                let out_buffer = MFCreateMemoryBuffer(info.cbSize.max(4096))?;
                let out_sample = MFCreateSample()?;
                out_sample.AddBuffer(&out_buffer)?;

                let mut out = [MFT_OUTPUT_DATA_BUFFER {
                    dwStreamID: 0,
                    pSample: std::mem::ManuallyDrop::new(Some(out_sample.clone())),
                    dwStatus: 0,
                    pEvents: std::mem::ManuallyDrop::new(None),
                }];

                let result = self.transform.ProcessOutput(0, &mut out, &mut status);
                // windows-rs never drops `ManuallyDrop` fields, so give back the
                // reference lent to the MFT on *every* path. Returning early on
                // NEED_MORE_INPUT (the normal end of this loop) used to leak one
                // IMFSample plus a >= 4 KB IMFMediaBuffer per AAC frame: ~47 per
                // second while the buffer is armed, hundreds of MB per hour.
                // `out_sample` keeps its own reference for the reads below.
                drop(std::mem::ManuallyDrop::take(&mut out[0].pSample));
                drop(std::mem::ManuallyDrop::take(&mut out[0].pEvents));
                match result {
                    Ok(()) => {}
                    Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(()),
                    Err(e) => return Err(e),
                }

                let t = out_sample.GetSampleTime().unwrap_or(pts_hns);
                let d = out_sample.GetSampleDuration().unwrap_or(duration);
                let contiguous = out_sample.ConvertToContiguousBuffer()?;
                let mut p: *mut u8 = std::ptr::null_mut();
                let mut cur = 0u32;
                contiguous.Lock(&mut p, None, Some(&mut cur))?;
                let payload = std::slice::from_raw_parts(p, cur as usize);
                if !payload.is_empty() {
                    sink(payload, t, d);
                }
                let _ = contiguous.Unlock();
            }
        }
    }

    /// How long Windows' AAC encoder takes for `n` frames of a tone (the
    /// cost of one more track: tests measure it, nothing else calls it).
    #[cfg(test)]
    pub(crate) fn time_aac_frames(n: usize) -> Option<std::time::Duration> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let _ = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
            let enc = AacEncoder::new().ok()?;
            let ch = enc.channels as usize;
            let pcm: Vec<i16> = (0..1024 * ch).map(|i| ((i / ch) as f32 * 0.0575).sin()).map(|v| (v * 8000.0) as i16).collect();
            let t = std::time::Instant::now();
            for i in 0..n {
                enc.encode(&pcm, i as i64 * 213_333, |_, _, _| {}).ok()?;
            }
            Some(t.elapsed())
        }
    }

    /// A failed open in plain words (logged once per new reason, not every
    /// second). `name` names the device or app; `pc` picks the wording.
    fn reported_failure(key: &str, pc: bool, name: &str, e: &windows::core::Error) -> String {
        use crate::errors::{kind_of_hresult, tagged, Kind};
        let plain = plain_failure(pc, code_of(e), name, &e.message());
        // The kind gives the app's fix button (EC1: a blocked mic offers the privacy page).
        let kind = match kind_of_hresult(e.code().0 as u32) {
            Some(Kind::AccessDenied) if !pc => Kind::AccessDenied,
            _ => Kind::DeviceLost,
        };
        let what = if pc { "PC sound" } else { "microphone" };
        let msg = tagged(&format!("{plain} Lastshot keeps trying."), kind, &format!("{what} unavailable ({key}): {e}"));
        // Retried every second: one log line per change, not 3600 an hour.
        let slot: &'static str = if pc { "loopback" } else { "microphone" };
        super::warn_changed(slot, Some(&msg));
        msg
    }

    /// A stream opened on the planner thread, handed to the audio thread.
    /// Both threads are in the multithreaded apartment, where WASAPI's
    /// objects may be used from any thread.
    struct SendEp(Endpoint);
    unsafe impl Send for SendEp {}

    enum ToAudio {
        /// `part`: the separate track it also feeds and the name it is heard
        /// as there; `in_mix` false: a side stream, only on its track.
        Open { key: String, group: crate::media::mixer::Group, label: String, ep: SendEp, part: Option<(usize, String)>, in_mix: bool },
        Close(String),
    }

    /// What the planner found this second (the audio thread's health reads it).
    #[derive(Default, Clone)]
    struct PlanFacts {
        /// What PC sound records, as one short line ("Every output").
        pc_label: Option<String>,
        /// Streams PC sound wants open right now.
        pc_wanted: usize,
        pc_failure: Option<String>,
        /// Plain lines about the plan (double sound, fall back, unplugged...).
        pc_notes: Vec<String>,
        /// Chosen apps not running (Apps mode), when none of them runs.
        waiting_for: Option<String>,
        elsewhere: Option<super::Elsewhere>,
        mic_wanted: usize,
        mic_failure: Option<String>,
        /// Names of the mics recorded (or wanted).
        mic_names: Vec<String>,
    }

    /// Process loopback works on this PC: 0 not tried, 1 yes, 2 no.
    static PER_APP: AtomicU32 = AtomicU32::new(0);

    unsafe fn per_app_works() -> bool {
        match PER_APP.load(Ordering::Acquire) {
            1 => true,
            2 => false,
            _ => {
                let ok = match super::super::procaudio::open(std::process::id(), false) {
                    Ok((client, _capture)) => {
                        let _ = client.Stop();
                        true
                    }
                    Err(e) => {
                        log::warn!("[lastshot::audio] per-app sound (process loopback) is not available here ({e}); recording outputs instead");
                        false
                    }
                };
                PER_APP.store(if ok { 1 } else { 2 }, Ordering::Release);
                super::super::procaudio::BROKEN.store(!ok, Ordering::Relaxed);
                ok
            }
        }
    }

    pub(super) fn sources_view() -> SourcesView {
        use super::super::procaudio;
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let enumerator: Option<IMMDeviceEnumerator> = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok() };
        let default_id = enumerator.as_ref().and_then(|e| unsafe { default_render_id(e) });
        let peaks = crate::audio_guard::win::endpoint_peaks(true);
        let outputs: Vec<OutputSource> = crate::audio_routing::endpoints::list_endpoints(true)
            .into_iter()
            .map(|e| OutputSource {
                is_default: default_id.as_deref() == Some(e.id.as_str()),
                db: db_of(peaks.iter().find(|(id, _)| *id == e.id).map(|p| p.1).unwrap_or(0.0)),
                router_input: procaudio::is_router_input(&e.name),
                id: e.id,
                name: e.name,
            })
            .collect();
        let mut apps: Vec<AppSource> = Vec::new();
        let mut router = None;
        let mut router_outputs: Vec<String> = Vec::new();
        for s in crate::audio_guard::win::settled(crate::audio_guard::win::sessions(true)).into_iter().filter(|s| s.render) {
            if procaudio::is_router(&s.exe) {
                router.get_or_insert_with(|| app_name(&s.exe));
                if !s.device_id.is_empty() && !router_outputs.contains(&s.device_id) {
                    router_outputs.push(s.device_id.clone());
                }
                continue;
            }
            let peak = if s.mute { 0.0 } else { s.peak };
            match apps.iter_mut().find(|a| a.exe.eq_ignore_ascii_case(&s.exe)) {
                Some(a) => {
                    a.db = a.db.max(db_of(peak));
                    if !s.device_id.is_empty() && !a.outputs.contains(&s.device_id) {
                        a.outputs.push(s.device_id.clone());
                    }
                }
                None => apps.push(AppSource { name: app_name(&s.exe), db: db_of(peak), outputs: if s.device_id.is_empty() { vec![] } else { vec![s.device_id.clone()] }, exe: s.exe }),
            }
        }
        if router.is_none() {
            let procs = procaudio::snapshot();
            router = procaudio::ROUTERS.iter().find(|r| !procaudio::tops_of(&procs, r).is_empty()).map(|r| app_name(r));
        }
        apps.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        let per_app = unsafe { per_app_works() };
        SourcesView { outputs, apps, mics: enumerate_audio_devices(), per_app, router, router_outputs }
    }

    fn lane_key(l: &super::super::procaudio::Lane) -> String {
        use super::super::procaudio::Lane;
        match l {
            Lane::Exclude { pid } => format!("x:{pid}"),
            Lane::Include { pid, .. } => format!("p:{pid}"),
            Lane::Endpoint { id } => format!("d:{id}"),
        }
    }

    /// A side stream's key (one app beside a mixed stream, separate tracks only).
    fn side_key(l: &super::super::procaudio::Lane) -> String {
        format!("s{}", lane_key(l))
    }

    /// The short words for a device name: "VB3 (VB-Audio Voicemeeter VAIO)" ->
    /// "VB3". A generic head ("Speakers", "Headphones") keeps its brand, as
    /// the Settings picker shows it (lib/recordSources.ts shortDevice).
    pub(super) fn short(d: &str) -> String {
        let head = d.split(" (").next().unwrap_or(d).trim();
        if head.is_empty() {
            return d.to_string();
        }
        let generic = ["speaker", "speakers", "headphone", "headphones", "headset", "headset earphone", "microphone", "line", "digital audio"];
        let h = head.to_lowercase();
        if generic.contains(&h.as_str()) || h.starts_with("realtek") {
            return d.trim().to_string();
        }
        head.to_string()
    }

    fn join_names(names: &[String]) -> String {
        match names.len() {
            0 => String::new(),
            1 => names[0].clone(),
            2 => format!("{} and {}", names[0], names[1]),
            _ => format!("{} and {} more", names[..2].join(", "), names.len() - 2),
        }
    }

    /// The planner: every second (and at once when a choice changes) it
    /// reads the processes, the sound sessions and the outputs, works out the
    /// streams PC sound and the mics need, opens the new ones and closes the
    /// old ones. Opening can take a moment (Windows activates process
    /// loopback asynchronously), so it never runs on the audio thread.
    #[allow(clippy::too_many_arguments)]
    fn planner(
        system: bool,
        mic: bool,
        synth: bool,
        mic_device: Arc<parking_lot::RwLock<Option<String>>>,
        open_keys: Arc<Mutex<Vec<String>>>,
        tx: std::sync::mpsc::Sender<ToAudio>,
        facts: Arc<Mutex<PlanFacts>>,
        stop: Arc<AtomicBool>,
    ) {
        use super::super::procaudio::{self, AppAudio, Lane};
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let own = std::process::id();
        let mut last_choice = String::new();
        let mut last_tick = std::time::Instant::now() - std::time::Duration::from_secs(5);
        // Mic keys -> the device each resolved to (a mic on "Windows default"
        // re-opens when the default changes).
        let mut mic_resolved: Vec<(String, String)> = Vec::new();
        // An app sounding on an output that is not recorded: since when, and
        // when it was last seen (the line stays calm: shown after 2 s, kept 15 s).
        let mut elsewhere_seen: Option<(super::Elsewhere, std::time::Instant, std::time::Instant)> = None;
        let mut fails: std::collections::HashMap<String, (u32, std::time::Instant)> = std::collections::HashMap::new();
        // Which track each app's sound goes on, by pid (reading whether an
        // exe is a game opens its path once, not every second).
        let mut parts_by_pid: std::collections::HashMap<u32, (String, usize)> = std::collections::HashMap::new();
        while !stop.load(Ordering::Acquire) {
            let split = super::separate();
            let choice = format!(
                "{:?}|{:?}|{:?}|{}|{}",
                *super::APP_AUDIO.read(),
                *super::MIC_IDS.read(),
                *mic_device.read(),
                super::OWN_SOUND.load(Ordering::Acquire),
                split
            );
            let changed = choice != last_choice;
            if !changed && last_tick.elapsed() < std::time::Duration::from_secs(1) {
                std::thread::sleep(std::time::Duration::from_millis(100));
                continue;
            }
            if changed {
                fails.clear();
                elsewhere_seen = None;
            }
            last_choice = choice;
            last_tick = std::time::Instant::now();
            let mut f = PlanFacts::default();
            let open_now = open_keys.lock().clone();
            let enumerator: Option<IMMDeviceEnumerator> = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok() };
            // A failed open is tried again after 1 s, then 5 s, then 30 s.
            let may_try = |fails: &std::collections::HashMap<String, (u32, std::time::Instant)>, key: &str| {
                fails.get(key).map_or(true, |(n, at)| at.elapsed() >= std::time::Duration::from_secs(match n {
                    0..=2 => 1,
                    3..=5 => 5,
                    _ => 30,
                }))
            };

            if system && !synth {
                let mode = super::APP_AUDIO.read().normalized();
                let own_sound = super::OWN_SOUND.load(Ordering::Acquire);
                let procs = procaudio::snapshot();
                let all_sessions = crate::audio_guard::win::settled(crate::audio_guard::win::sessions(true));
                let mut sessions: Vec<procaudio::Sess> = all_sessions
                    .iter()
                    .filter(|s| s.render && !s.device_id.is_empty())
                    .map(|s| procaudio::Sess { pid: s.pid, device_id: s.device_id.clone() })
                    .collect();
                let default_id = enumerator.as_ref().and_then(|e| unsafe { default_render_id(e) });
                if own_sound {
                    // Lastshot's own sessions are hidden from the session list.
                    sessions.push(procaudio::Sess { pid: own, device_id: default_id.clone().unwrap_or_default() });
                }
                let outputs: Vec<(String, String)> = crate::audio_routing::endpoints::list_endpoints(true).into_iter().map(|e| (e.id, e.name)).collect();
                let name_of = |id: &str| outputs.iter().find(|(o, _)| o == id).map(|(_, n)| n.clone());
                // Separate tracks need per-app sound even for the default output.
                let needs_per_app = !matches!(mode, AppAudio::DefaultOutput) || split;
                let per_app = needs_per_app && unsafe { per_app_works() };
                let world = procaudio::World {
                    procs: &procs,
                    sessions: &sessions,
                    outputs: &outputs,
                    default_output: default_id.as_deref(),
                    own_pid: own,
                    own_sound,
                    per_app,
                    split,
                };
                let plan = procaudio::plan(&mode, &world);
                let wanted: Vec<(String, Lane)> = plan.lanes.iter().map(|l| (lane_key(l), l.clone())).collect();
                let sides: Vec<(String, Lane)> = plan.side.iter().map(|l| (side_key(l), l.clone())).collect();
                f.pc_wanted = wanted.len();
                parts_by_pid.retain(|pid, _| procs.iter().any(|p| p.pid == *pid));
                let mut part_for = |pid: u32, exe: &str| -> usize {
                    match parts_by_pid.get(&pid) {
                        Some((e, p)) if e.eq_ignore_ascii_case(exe) => *p,
                        _ => {
                            let p = super::part_of(pid, exe);
                            parts_by_pid.insert(pid, (exe.to_string(), p));
                            p
                        }
                    }
                };

                // What it records, in one line.
                let default_name = default_id.as_deref().and_then(name_of).map(|n| short(&n));
                f.pc_label = Some(match (&mode, plan.fell_back) {
                    (AppAudio::DefaultOutput, _) | (AppAudio::All, true) => format!("Windows default output{}", default_name.as_deref().map(|n| format!(" ({n})")).unwrap_or_default()),
                    (AppAudio::All, false) => match &plan.router_left_out {
                        Some(r) => format!("Every output, without {}'s copy", app_name(r)),
                        None => "Every output".to_string(),
                    },
                    (AppAudio::Outputs { ids }, _) => join_names(&ids.iter().map(|id| name_of(id).map(|n| short(&n)).unwrap_or_else(|| "an unplugged output".into())).collect::<Vec<_>>()),
                    (AppAudio::Apps { exes }, _) => format!("Only {}", join_names(&exes.iter().map(|e| app_name(e)).collect::<Vec<_>>())),
                    (AppAudio::AllExcept { exes }, _) => format!("Every app except {}", join_names(&exes.iter().map(|e| app_name(e)).collect::<Vec<_>>())),
                    _ => "PC sound".to_string(),
                });

                // What the user should know about the plan, in plain words.
                if plan.fell_back {
                    f.pc_notes.push(match &mode {
                        AppAudio::Outputs { .. } => "This Windows can't record app by app, so each output is recorded as it is.".into(),
                        AppAudio::Apps { .. } => "This Windows can't record app by app (it needs Windows 10 2004 or Windows 11), so the Windows default output is recorded instead.".into(),
                        AppAudio::AllExcept { exes } => format!("This Windows can't record app by app, so the Windows default output is recorded, {} included.", join_names(&exes.iter().map(|e| app_name(e)).collect::<Vec<_>>())),
                        _ => "This Windows can't record app by app, so only the Windows default output is recorded.".into(),
                    });
                }
                if let Some((a, b)) = &plan.double {
                    f.pc_notes.push(format!("{} also reaches {} through your sound router, so that sound is in clips twice. Pick one of them.", short(a), short(b)));
                }
                if !plan.missing_outputs.is_empty() {
                    f.pc_notes.push(format!("Not connected now: {}. Recorded again when it's back.", join_names(&plan.missing_outputs.iter().map(|id| name_of(id).map(|n| short(&n)).unwrap_or_else(|| "an output you picked".into())).collect::<Vec<_>>())));
                }
                if !plan.not_split.is_empty() {
                    f.pc_notes.push(format!("{}'s own sounds aren't recorded: an app you left out runs inside it.", join_names(&plan.not_split.iter().map(|e| app_name(e)).collect::<Vec<_>>())));
                }
                if let AppAudio::Apps { exes } = &mode {
                    if !exes.is_empty() && plan.waiting_apps.len() == exes.len() {
                        f.waiting_for = Some(join_names(&exes.iter().map(|e| app_name(e)).collect::<Vec<_>>()));
                    }
                }

                // An app sounding on an output nothing records (default-only
                // or chosen outputs): said once, calmly, with the fix.
                let recorded_outputs: Option<Vec<String>> = match (&mode, plan.fell_back) {
                    (AppAudio::DefaultOutput, _) | (_, true) => Some(plan.lanes.iter().filter_map(|l| if let Lane::Endpoint { id } = l { Some(id.clone()) } else { None }).collect()),
                    (AppAudio::Outputs { ids }, _) => Some(ids.clone()),
                    _ => None,
                };
                let now = std::time::Instant::now();
                let found = recorded_outputs.and_then(|rec| {
                    all_sessions
                        .iter()
                        .filter(|s| s.render && !s.mute && s.peak > 0.003 && !s.device_id.is_empty() && !rec.contains(&s.device_id) && !procaudio::is_router(&s.exe))
                        .max_by(|a, b| a.peak.total_cmp(&b.peak))
                        .map(|s| super::Elsewhere {
                            app: app_name(&s.exe),
                            exe: s.exe.clone(),
                            device_id: s.device_id.clone(),
                            device: name_of(&s.device_id).map(|n| short(&n)).unwrap_or_else(|| "another output".into()),
                        })
                });
                elsewhere_seen = match (found, elsewhere_seen.take()) {
                    (Some(e), Some((old, since, _))) if old.exe == e.exe && old.device_id == e.device_id => Some((old, since, now)),
                    (Some(e), Some((old, since, seen))) if seen.elapsed() < std::time::Duration::from_secs(15) && since.elapsed() >= std::time::Duration::from_secs(2) => {
                        // Another app now: keep the line already shown until it settles.
                        let _ = e;
                        Some((old, since, seen))
                    }
                    (Some(e), _) => Some((e, now, now)),
                    (None, Some((old, since, seen))) if seen.elapsed() < std::time::Duration::from_secs(15) => Some((old, since, seen)),
                    (None, _) => None,
                };
                f.elsewhere = elsewhere_seen.as_ref().filter(|(_, since, _)| since.elapsed() >= std::time::Duration::from_secs(2)).map(|(e, ..)| e.clone());

                // Close what is no longer wanted, open what is missing.
                for k in open_now.iter().filter(|k| !k.starts_with("m:") && !k.starts_with("synth")) {
                    if !wanted.iter().chain(sides.iter()).any(|(w, _)| w == k) {
                        let _ = tx.send(ToAudio::Close(k.clone()));
                    }
                }
                let mut opened_any = open_now.iter().any(|k| wanted.iter().any(|(w, _)| w == k));
                let mut last_err: Option<String> = None;
                for (key, lane) in &wanted {
                    if open_now.contains(key) || !may_try(&fails, key) {
                        continue;
                    }
                    let (opened, label) = match lane {
                        Lane::Exclude { pid } => (unsafe { process_endpoint(*pid, false, "Every app".into()) }, "Every app".to_string()),
                        Lane::Include { pid, exe } => (unsafe { process_endpoint(*pid, true, app_name(exe)) }, app_name(exe)),
                        Lane::Endpoint { id } => {
                            let label = name_of(id).map(|n| short(&n)).unwrap_or_else(|| "Output".into());
                            (unsafe { open_endpoint(true, Some(id)) }, label)
                        }
                    };
                    match opened {
                        Ok(ep) => {
                            fails.remove(key);
                            opened_any = true;
                            // An app's own stream is its track too; a mixed
                            // stream is one only when nothing splits it
                            // (no per-app sound here): "PC sound".
                            let part = match lane {
                                Lane::Include { pid, exe } => Some((part_for(*pid, exe), label.clone())),
                                Lane::Endpoint { .. } if !per_app => Some((super::PART_OTHER, "PC sound".to_string())),
                                _ => None,
                            };
                            let _ = tx.send(ToAudio::Open { key: key.clone(), group: crate::media::mixer::Group::Pc, label, ep: SendEp(ep), part, in_mix: true });
                        }
                        Err(e) => {
                            let n = fails.get(key).map(|x| x.0).unwrap_or(0) + 1;
                            fails.insert(key.clone(), (n, std::time::Instant::now()));
                            let name = match lane {
                                Lane::Endpoint { .. } => label.clone(),
                                Lane::Include { .. } => label.clone(),
                                Lane::Exclude { .. } => "Every-app sound".to_string(),
                            };
                            last_err = Some(reported_failure(key, true, &name, &e));
                        }
                    }
                }
                // Side streams (separate tracks): one per app beside a mixed
                // stream. A failure here only costs that app its own track
                // (its sound is in the mix), so it is logged, never shown.
                for (key, lane) in &sides {
                    if open_now.contains(key) || !may_try(&fails, key) {
                        continue;
                    }
                    let Lane::Include { pid, exe } = lane else { continue };
                    let name = app_name(exe);
                    match unsafe { process_endpoint(*pid, true, name.clone()) } {
                        Ok(ep) => {
                            fails.remove(key);
                            let part = Some((part_for(*pid, exe), name.clone()));
                            let _ = tx.send(ToAudio::Open { key: key.clone(), group: crate::media::mixer::Group::Pc, label: name, ep: SendEp(ep), part, in_mix: false });
                        }
                        Err(e) => {
                            let n = fails.get(key).map(|x| x.0).unwrap_or(0) + 1;
                            if n == 1 {
                                log::info!("[lastshot::audio] {name} on its own track: not available ({e}); it stays in the mix");
                            }
                            fails.insert(key.clone(), (n, std::time::Instant::now()));
                        }
                    }
                }
                if opened_any || wanted.is_empty() {
                    super::warn_changed("loopback", None);
                } else {
                    f.pc_failure = last_err.or_else(|| {
                        // Still waiting for a retry: keep the last reason.
                        facts.lock().pc_failure.clone()
                    });
                }
            }

            if mic && !synth {
                let ids: Vec<String> = {
                    let list = super::MIC_IDS.read().clone();
                    if list.is_empty() {
                        vec![mic_device.read().clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "default".into())]
                    } else {
                        list
                    }
                };
                let default_cap = enumerator.as_ref().and_then(|e| unsafe { default_capture_id(e) });
                // "Windows default" and the mic it points at, both ticked: one
                // stream, or the voice would be in clips twice.
                let ids: Vec<String> = if ids.len() > 1 && default_cap.as_ref().is_some_and(|d| ids.contains(d)) {
                    ids.into_iter().filter(|id| id != "default").collect()
                } else {
                    ids
                };
                f.mic_wanted = ids.len();
                let mut opened_any = false;
                let mut last_err: Option<String> = None;
                let wanted_keys: Vec<String> = ids.iter().map(|id| format!("m:{id}")).collect();
                for k in open_now.iter().filter(|k| k.starts_with("m:")) {
                    if !wanted_keys.contains(k) {
                        let _ = tx.send(ToAudio::Close(k.clone()));
                        mic_resolved.retain(|(m, _)| m != k);
                    }
                }
                for id in &ids {
                    let key = format!("m:{id}");
                    let resolved = if id == "default" { default_cap.clone().unwrap_or_default() } else { id.clone() };
                    let name = unsafe { mic_name(enumerator.as_ref(), Some(id)) };
                    f.mic_names.push(if name.is_empty() { "Microphone".into() } else { name.clone() });
                    if open_now.contains(&key) {
                        // "Windows default" follows the default mic.
                        if mic_resolved.iter().any(|(k, r)| *k == key && *r != resolved && !resolved.is_empty()) {
                            log::info!("[lastshot::audio] Windows' default microphone changed; following it");
                            let _ = tx.send(ToAudio::Close(key.clone()));
                            mic_resolved.retain(|(k, _)| *k != key);
                        } else {
                            opened_any = true;
                        }
                        continue;
                    }
                    if !may_try(&fails, &key) {
                        continue;
                    }
                    match unsafe { open_endpoint(false, Some(id)) } {
                        Ok(ep) => {
                            fails.remove(&key);
                            opened_any = true;
                            mic_resolved.retain(|(k, _)| *k != key);
                            mic_resolved.push((key.clone(), ep.device_id.clone()));
                            let label = if ep.name.is_empty() { "Microphone".to_string() } else { short(&ep.name) };
                            let _ = tx.send(ToAudio::Open { key, group: crate::media::mixer::Group::Mic, label, ep: SendEp(ep), part: None, in_mix: true });
                        }
                        Err(e) => {
                            let n = fails.get(&key).map(|x| x.0).unwrap_or(0) + 1;
                            fails.insert(key.clone(), (n, std::time::Instant::now()));
                            let shown = if !name.is_empty() {
                                name.clone()
                            } else if id != "default" {
                                "The microphone you picked".into()
                            } else {
                                "The default microphone".into()
                            };
                            last_err = Some(reported_failure(&key, false, &shown, &e));
                        }
                    }
                }
                if opened_any {
                    super::warn_changed("microphone", None);
                } else {
                    f.mic_failure = last_err.or_else(|| facts.lock().mic_failure.clone());
                }
            }
            *facts.lock() = f;
        }
        unsafe { CoUninitialize() };
    }

    pub(super) fn run(
        system: bool,
        mic: bool,
        game_gain: Arc<AtomicU32>,
        mic_gain: Arc<AtomicU32>,
        mic_device: Arc<parking_lot::RwLock<Option<String>>>,
        stop: Arc<AtomicBool>,
        ring: Arc<Mutex<RollingRingBuffer>>,
        generation: Arc<AtomicU32>,
        status: Arc<Mutex<Option<String>>>,
        clock: Arc<QpcClock>,
        performance_mode: bool,
        privacy_gate: Arc<AtomicBool>,
    ) {
        use crate::media::mixer::{self, Group, Mixer, Pulled};
        unsafe {
            // Game Mode uses NORMAL priority and a 10 ms poll: the loop drains
            // up to 200 ms of audio, so it does not need to outrank the game.
            // Outside Game Mode, above-normal keeps capture reliable.
            let priority = if performance_mode {
                THREAD_PRIORITY_NORMAL
            } else {
                THREAD_PRIORITY_ABOVE_NORMAL
            };
            let _ = SetThreadPriority(GetCurrentThread(), priority);

            let poll_ms: u64 = if performance_mode { 10 } else { 8 };

            AUDIO_AT.set("starting Media Foundation");
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            if MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_err() {
                *status.lock() = Some("Media Foundation failed to start".into());
                let failed = |on: bool| {
                    if on {
                        SourceHealth { wanted: true, state: "failed", note: Some("Windows' Media Foundation (needed for the sound in clips) did not start. Turn the replay off and on; if it stays, install the Media Feature Pack.".into()), ..SourceHealth::OFF }
                    } else {
                        SourceHealth::OFF
                    }
                };
                *HEALTH.write() = AudioHealth { pc: failed(system), mic: failed(mic), sources: Vec::new() };
                CoUninitialize();
                return;
            }

            // Test copies: a made-up sound instead of the PC's audio (see
            // `recorder::synthetic_source`): a quiet 440 Hz tone with a 1 kHz
            // beep in the first tenth of every second of the engine clock,
            // where the test picture flashes.
            let synth = crate::media::recorder::synthetic_source();
            #[cfg(test)]
            let synth = synth || super::TEST_SYNTH.load(Ordering::Relaxed);

            // The planner opens and closes the streams; this thread only
            // drains, mixes and encodes.
            let open_keys: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
            let facts: Arc<Mutex<PlanFacts>> = Arc::new(Mutex::new(PlanFacts::default()));
            let (tx, rx) = std::sync::mpsc::channel::<ToAudio>();
            let planner_handle = {
                let (ok, fc, st, md) = (Arc::clone(&open_keys), Arc::clone(&facts), Arc::clone(&stop), Arc::clone(&mic_device));
                std::thread::Builder::new()
                    .name("lastshot-audio-plan".into())
                    .spawn(move || planner(system, mic, synth, md, ok, tx, fc, st))
                    .ok()
            };

            let origin_hns = (clock.origin_qpc() as i128 * HNS_PER_SECOND as i128 / clock.freq().max(1) as i128) as i64;
            let mut mixer = Mixer::new(mixer::frame_of_hns(clock.now_hns()));
            // Streams: key, label, group, endpoint.
            let mut streams: Vec<(String, String, Group, Endpoint)> = Vec::new();
            // Every mixer stream's separate track (part, the name it is heard
            // as) and whether it is in the mix; side streams are not sources.
            let mut stream_parts: Vec<(String, Option<(usize, String)>, bool)> = Vec::new();
            let mut scratch: Vec<f32> = Vec::with_capacity(4096);
            let mut pulled = Pulled::default();
            // The loudest system sound and mic sample of the current second,
            // for the saved clip's own check (selfcheck.rs) and the health.
            let mut second_peak = 0.0f32;
            let mut mic_second_peak = 0.0f32;
            let mut second_started = clock.now_hns();
            let mut pc_silent_secs: u32 = 0;
            let mut encode_errors: u32 = 0;
            // The Windows mic mute is read every 3 s (COM reads kept off the per-loop path).
            let mut mute_read: Option<(std::time::Instant, bool)> = None;
            let mut limiter = crate::media::voice::Limiter::new();
            let mut encoder: Option<AacEncoder> = None;
            let mut aac_fails = 0u32;
            let mut aac_next = std::time::Instant::now();
            let mut aac_failure: Option<String> = None;
            let mut levels_at = std::time::Instant::now();
            let mut stream_peaks: Vec<(String, f32)> = Vec::new();

            // AAC-LC frames are 1024 samples per channel; feed the MFT in exact multiples.
            const FRAME_SAMPLES: usize = 1024 * CHANNELS as usize;
            let mut mixed_pending: Vec<f32> = Vec::with_capacity(FRAME_SAMPLES * 8);
            // Timeline frame of mixed_pending[0] (the encoder's next PTS).
            let mut pending_frame: i64 = mixer.pos();
            // The timeline frame after the last one fed to the limiter. The
            // limiter holds back its look-ahead, so mixed_pending ends a
            // little before this: continuity is judged here, not there.
            let mut fed_end: i64 = mixer.pos();
            // Separate tracks: one encoder per kind of sound, fed the same
            // frames on the same grid as the mix (pending_frame), so every
            // track lines up with the mix to the sample.
            let mut parts_live = false;
            let mut part_enc: [Option<AacEncoder>; super::PARTS] = Default::default();
            let mut part_enc_next = std::time::Instant::now();
            let mut part_pending: [Vec<f32>; super::PARTS] = Default::default();
            // Consecutive all-zero frames per track: past a few, the track
            // writes a 6-byte silent frame instead of a full-rate one.
            let mut part_zero: [u32; super::PARTS] = [0; super::PARTS];
            // The timeline frame each track's next packet starts at.
            let mut part_next: [i64; super::PARTS] = [i64::MIN; super::PARTS];
            let mut part_pcm = Vec::<i16>::with_capacity(FRAME_SAMPLES);
            let mut part_mono = Vec::<i16>::with_capacity(FRAME_SAMPLES / 2);
            let mut batch: Vec<EncodedPacket> = Vec::with_capacity(8);
            let mut pcm = Vec::<i16>::with_capacity(FRAME_SAMPLES);
            let mut mono_pcm = Vec::<i16>::with_capacity(FRAME_SAMPLES / 2);
            let mut voice = crate::media::voice::VoiceChain::new();

            let synth_t0 = clock.now_hns();
            let mut synth_done: i64 = 0;
            let mut synth_voice: Vec<f32> = Vec::new();
            let mut synth_mic: Vec<f32> = Vec::new();
            // The made-up sound has a game, a voice chat and a mic of its own
            // (440, 660 and 880 Hz), so test copies get every track.
            if synth && system {
                for (key, part, name) in [("synth", super::PART_GAME, "Test game"), ("synth-voice", super::PART_VOICE, "Test voice chat")] {
                    mixer.add(key, Group::Pc);
                    mixer.set_part(key, Some(part), true);
                    stream_parts.push((key.to_string(), Some((part, name.to_string())), true));
                }
            }
            if synth && mic {
                mixer.add("synth-mic", Group::Mic);
                stream_parts.push(("synth-mic".to_string(), None, true));
            }

            while !stop.load(Ordering::Acquire) {
                // Streams the planner opened or closed.
                while let Ok(msg) = rx.try_recv() {
                    match msg {
                        ToAudio::Open { key, group, label, ep, part, in_mix } => {
                            streams.retain(|(k, ..)| *k != key);
                            mixer.remove(&key);
                            mixer.add(&key, group);
                            mixer.set_part(&key, part.as_ref().map(|p| p.0), in_mix);
                            stream_parts.retain(|(k, ..)| *k != key);
                            stream_parts.push((key.clone(), part, in_mix));
                            streams.push((key.clone(), label, group, ep.0));
                            let mut ok = open_keys.lock();
                            if !ok.contains(&key) {
                                ok.push(key);
                            }
                        }
                        ToAudio::Close(key) => {
                            if let Some(i) = streams.iter().position(|(k, ..)| *k == key) {
                                let (_, _, _, ep) = streams.remove(i);
                                let _ = ep.client.Stop();
                            }
                            mixer.remove(&key);
                            stream_parts.retain(|(k, ..)| *k != key);
                            open_keys.lock().retain(|k| *k != key);
                        }
                    }
                }

                // The encoder runs whenever sound is wanted, even before a
                // device opens (it then writes silence): recordings always get
                // a sound track that starts with the video. A missing encoder
                // is retried after 1 s three times, then every 10 s, then every minute.
                if encoder.is_none() && (system || mic) && std::time::Instant::now() >= aac_next {
                    AUDIO_AT.set("starting the sound encoder");
                    match AacEncoder::new() {
                        Ok(e) => {
                            encoder = Some(e);
                            aac_fails = 0;
                            aac_failure = None;
                            super::warn_changed("aac", None);
                            // Start the sound at the mix's position now.
                            mixed_pending.clear();
                            limiter.reset();
                            pending_frame = mixer.pos();
                            fed_end = pending_frame;
                            part_pending.iter_mut().for_each(Vec::clear);
                        }
                        Err(e) => {
                            aac_fails += 1;
                            aac_next = std::time::Instant::now() + super::retry_after(aac_fails);
                            let msg = crate::errors::tagged(
                                "The sound encoder (AAC) did not start, so clips are saved without sound. Lastshot keeps trying.",
                                crate::errors::Kind::Encoder,
                                &format!("AAC encoder unavailable: {e}"),
                            );
                            super::warn_changed("aac", Some(&msg));
                            aac_failure = Some(msg);
                        }
                    }
                }

                AUDIO_AT.set("capturing sound");
                // Drain every stream into the mixer; a broken one is dropped
                // (the planner opens it again within a second).
                let mut broken: Vec<String> = Vec::new();
                for (key, _, _, ep) in streams.iter_mut() {
                    if !drain_endpoint(ep, key, &mut mixer, origin_hns, &mut scratch) {
                        broken.push(key.clone());
                    }
                }
                for key in broken {
                    streams.retain(|(k, ..)| *k != key);
                    stream_parts.retain(|(k, ..)| *k != key);
                    mixer.remove(&key);
                    open_keys.lock().retain(|k| *k != key);
                }
                if synth {
                    let due = (clock.now_hns() - synth_t0) * SAMPLE_RATE as i64 / HNS_PER_SECOND;
                    let first = synth_done;
                    scratch.clear();
                    synth_voice.clear();
                    synth_mic.clear();
                    while synth_done < due {
                        let t_hns = synth_t0 + synth_done * HNS_PER_SECOND / SAMPLE_RATE as i64;
                        let t = synth_done as f32 / SAMPLE_RATE as f32;
                        let beep = t_hns.rem_euclid(HNS_PER_SECOND) < HNS_PER_SECOND / 10;
                        let v = if beep {
                            0.5 * (std::f32::consts::TAU * 1000.0 * t).sin()
                        } else {
                            0.05 * (std::f32::consts::TAU * 440.0 * t).sin()
                        };
                        scratch.push(v);
                        scratch.push(v);
                        let voice_v = 0.05 * (std::f32::consts::TAU * 660.0 * t).sin();
                        synth_voice.push(voice_v);
                        synth_voice.push(voice_v);
                        let mic_v = 0.05 * (std::f32::consts::TAU * 880.0 * t).sin();
                        synth_mic.push(mic_v);
                        synth_mic.push(mic_v);
                        synth_done += 1;
                    }
                    let at = mixer::frame_of_hns(synth_t0 + first * HNS_PER_SECOND / SAMPLE_RATE as i64);
                    if system {
                        mixer.push("synth", Some(at), &scratch);
                        mixer.push("synth-voice", Some(at), &synth_voice);
                    }
                    if mic {
                        mixer.push("synth-mic", Some(at), &synth_mic);
                    }
                }

                // Mix everything up to a little behind the clock: every
                // stream's packets for that moment are in by then.
                let game_permille = game_gain.load(Ordering::Acquire);
                let mic_permille = mic_gain.load(Ordering::Acquire);
                let until = mixer::frame_of_hns(clock.now_hns()) - mixer::DELAY_FRAMES;
                let before = mixer.pos();
                mixer.pull(until, game_permille as f32 * 0.001, mic_permille as f32 * 0.001, &mut pulled);
                // Separate tracks turned on or off: the part encoders start or
                // go. Turned on, each track starts where the mix's queue starts.
                let want_parts = super::separate() && encoder.is_some();
                if want_parts != parts_live {
                    parts_live = want_parts;
                    part_enc = Default::default();
                    part_next = [i64::MIN; super::PARTS];
                    part_zero = [0; super::PARTS];
                    let lead = ((fed_end - pending_frame).max(0) * 2) as usize;
                    for p in part_pending.iter_mut() {
                        p.clear();
                        p.resize(lead, 0.0);
                    }
                    part_enc_next = std::time::Instant::now();
                }
                if parts_live && part_enc.iter().any(Option::is_none) && std::time::Instant::now() >= part_enc_next {
                    for slot in part_enc.iter_mut().filter(|e| e.is_none()) {
                        match AacEncoder::new() {
                            Ok(e) => *slot = Some(e),
                            Err(e) => {
                                // The track writes silence until it starts (the mix is fine).
                                log::warn!("[lastshot::audio] a separate track's encoder did not start: {e}");
                                part_enc_next = std::time::Instant::now() + std::time::Duration::from_secs(10);
                                break;
                            }
                        }
                    }
                }
                if pulled.frames > 0 {
                    if pulled.start != before || pulled.start != fed_end {
                        // The mix jumped (sleep, a stall): start the sound again there.
                        mixed_pending.clear();
                        limiter.reset();
                        pending_frame = pulled.start;
                        part_pending.iter_mut().for_each(Vec::clear);
                    }
                    fed_end = pulled.start + pulled.frames as i64;
                    if crate::media::voice::clean_voice() && mic {
                        voice.process(&mut pulled.mic);
                    }
                    if system {
                        crate::media::voice::meter_game(&pulled.pc);
                        second_peak = pulled.pc.iter().fold(second_peak, |m, s| m.max(s.abs()));
                    }
                    if mic {
                        crate::media::voice::meter_mic(&pulled.mic);
                        mic_second_peak = pulled.mic.iter().fold(mic_second_peak, |m, s| m.max(s.abs()));
                    }
                    let mixed_start = mixed_pending.len();
                    crate::media::voice::mix_into(&mut limiter, &pulled.pc, &pulled.mic, &mut mixed_pending);
                    if mixed_pending.len() > mixed_start {
                        crate::media::voice::meter_clip(&mixed_pending[mixed_start..]);
                    }
                    if parts_live {
                        // Each track gets exactly what it adds to the mix (same
                        // volume, the mic after its clean-up), without the limiter.
                        for (k, dst) in part_pending.iter_mut().enumerate() {
                            let src: &[f32] = if k == super::PART_MIC { &pulled.mic } else { &pulled.parts[k] };
                            if src.is_empty() {
                                dst.resize(dst.len() + pulled.frames * 2, 0.0);
                            } else {
                                dst.extend_from_slice(src);
                            }
                        }
                        if mic && pulled.mic.iter().any(|s| s.abs() >= crate::media::selfcheck::SILENT_PEAK) {
                            super::note_heard(super::PART_MIC, "Mic", mixer::hns_of_frame(pulled.start));
                        }
                    }
                }
                // Each stream's level for the source meters, ten times a second.
                if levels_at.elapsed() >= std::time::Duration::from_millis(100) {
                    levels_at = std::time::Instant::now();
                    let heard_at = clock.now_hns();
                    for (k, p) in mixer.take_peaks() {
                        // Who is heard on which track names the tracks of the clip.
                        if p >= crate::media::selfcheck::SILENT_PEAK {
                            if let Some((_, Some((part, name)), _)) = stream_parts.iter().find(|(sk, ..)| *sk == k) {
                                super::note_heard(*part, name, heard_at);
                            }
                        }
                        match stream_peaks.iter_mut().find(|(sk, _)| *sk == k) {
                            Some(e) => e.1 = e.1.max(p),
                            None => stream_peaks.push((k, p)),
                        }
                    }
                    let is_side = |k: &str| stream_parts.iter().any(|(sk, _, in_mix)| sk == k && !*in_mix);
                    let lines: Vec<super::StreamLevel> = streams
                        .iter()
                        .filter(|s| !is_side(&s.0))
                        .map(|(k, label, g, _)| super::StreamLevel {
                            key: k.clone(),
                            label: label.clone(),
                            mic: *g == Group::Mic,
                            db: super::db_of(stream_peaks.iter().find(|(sk, _)| sk == k).map(|x| x.1).unwrap_or(0.0)),
                        })
                        .collect();
                    *super::STREAM_LEVELS.write() = lines;
                    stream_peaks.clear();
                }

                {
                    let now = clock.now_hns();
                    if now - second_started >= HNS_PER_SECOND {
                        // What each source did this second: the health
                        // (Settings, Home) and the clip's own check. A
                        // second without the device open counts as silent
                        // and missing: that is what the clip holds.
                        use crate::media::selfcheck::SILENT_PEAK;
                        let pf = facts.lock().clone();
                        let side = |k: &str| stream_parts.iter().any(|(sk, _, in_mix)| sk == k && !*in_mix);
                        let pc_streams = streams.iter().filter(|s| s.2 == Group::Pc && !side(&s.0)).count();
                        let mic_streams = streams.iter().filter(|s| s.2 == Group::Mic).count();
                        let pc_open = encoder.is_some() && (synth && system || pc_streams > 0 || pf.pc_wanted == 0 && pf.pc_failure.is_none());
                        let mic_open = encoder.is_some() && (synth && mic || mic_streams > 0);
                        if pc_open && second_peak < SILENT_PEAK {
                            pc_silent_secs = pc_silent_secs.saturating_add(1);
                        } else {
                            pc_silent_secs = 0;
                        }
                        let enc_failure = (encode_errors > 0).then(|| format!("Windows' sound encoder failed {encode_errors} times in the last second; this part of the clip has no sound."));
                        let pc_failure = aac_failure.clone().or_else(|| pf.pc_failure.clone());
                        let mic_failure = aac_failure.clone().or_else(|| pf.mic_failure.clone());
                        let pc_facts = Facts {
                            wanted: system,
                            open: pc_open && encode_errors == 0,
                            device: if synth { Some("Test sound".into()) } else { pf.pc_label.clone() },
                            scope: None,
                            failure: enc_failure.clone().or_else(|| pc_failure.as_deref().map(|f| crate::errors::plain(f).to_string())),
                            waiting_for: pf.waiting_for.clone().filter(|_| pc_streams == 0),
                            gain: game_permille,
                            silent_secs: pc_silent_secs,
                            elsewhere: pf.elsewhere.as_ref().map(|e| (e.app.clone(), e.device.clone())),
                            extra: pf.pc_notes.first().cloned(),
                            ..Default::default()
                        };
                        let windows_muted = match streams.iter().find(|s| s.2 == Group::Mic).and_then(|s| s.3.volume.as_ref()) {
                            None => {
                                mute_read = None;
                                false
                            }
                            Some(v) => match mute_read {
                                Some((at, m)) if at.elapsed() < std::time::Duration::from_secs(3) => m,
                                _ => {
                                    let m = v.GetMute().ok().is_some_and(|b| b.as_bool());
                                    mute_read = Some((std::time::Instant::now(), m));
                                    m
                                }
                            },
                        };
                        let mic_label = if pf.mic_names.is_empty() { None } else { Some(join_names(&pf.mic_names.iter().map(|n| short(n)).collect::<Vec<_>>())) };
                        let mic_facts = Facts {
                            wanted: mic,
                            open: mic_open && encode_errors == 0,
                            device: if synth { Some("Test sound".into()) } else { mic_label },
                            failure: enc_failure.or_else(|| mic_failure.as_deref().map(|f| crate::errors::plain(f).to_string())),
                            gain: mic_permille,
                            muted_in_clips: crate::media::voice::mic_muted_in_clips(),
                            windows_muted,
                            extra: (mic_streams > 0 && mic_streams < pf.mic_wanted).then(|| match pf.mic_failure.as_deref() {
                                Some(f) => format!("{} of {} mics recorded. {}", mic_streams, pf.mic_wanted, crate::errors::plain(f)),
                                None => format!("{} of {} mics recorded.", mic_streams, pf.mic_wanted),
                            }),
                            ..Default::default()
                        };
                        let (mut pc_h, pc_mark) = judge(true, &pc_facts);
                        let (mic_h, mic_mark) = judge(false, &mic_facts);
                        pc_h.elsewhere = pf.elsewhere.clone().filter(|_| pc_h.state == "silent");
                        for (pc, h, m) in [(true, &pc_h, pc_mark), (false, &mic_h, mic_mark)] {
                            if m == crate::media::selfcheck::mark::MISSING {
                                if let Some(n) = &h.note {
                                    crate::media::selfcheck::note_reason(pc, n);
                                }
                            }
                        }
                        let sources = streams.iter().filter(|s| !side(&s.0)).map(|(k, label, g, _)| super::SourceLine { key: k.clone(), label: label.clone(), mic: *g == Group::Mic }).collect();
                        let h = AudioHealth { pc: pc_h, mic: mic_h, sources };
                        // The engine's one-line status: the tagged failure (EC1 kinds,
                        // so the toast offers the right fix), else the plain line.
                        *status.lock() = match (h.pc.state == "failed", h.mic.state == "failed") {
                            (true, _) if pc_failure.is_some() && encode_errors == 0 => pc_failure.clone(),
                            (false, true) if mic_failure.is_some() && encode_errors == 0 => mic_failure.clone(),
                            _ => error_line(&h),
                        };
                        if !stop.load(Ordering::Acquire) {
                            *HEALTH.write() = h;
                        }
                        crate::media::selfcheck::note_sound(crate::media::selfcheck::SoundSample {
                            pts_hns: now,
                            peak: second_peak,
                            mic_peak: mic_second_peak,
                            pc: pc_mark,
                            mic: mic_mark,
                        });
                        second_peak = 0.0;
                        mic_second_peak = 0.0;
                        encode_errors = 0;
                        second_started = now;
                    }
                }

                // Never let the queue run away (an encoder that stalls).
                if mixed_pending.len() > FRAME_SAMPLES * 32 {
                    let cut = (mixed_pending.len() - FRAME_SAMPLES * 32) / 2 * 2;
                    mixed_pending.drain(..cut);
                    pending_frame += (cut / 2) as i64;
                    for p in part_pending.iter_mut() {
                        p.drain(..cut.min(p.len()));
                    }
                }

                let Some(enc) = encoder.as_ref() else {
                    // No encoder yet: nothing is kept, and the sound starts
                    // at the mix's position once one exists.
                    mixed_pending.clear();
                    pending_frame = mixer.pos();
                    fed_end = pending_frame;
                    part_pending.iter_mut().for_each(Vec::clear);
                    std::thread::sleep(std::time::Duration::from_millis(poll_ms));
                    continue;
                };

                while mixed_pending.len() >= FRAME_SAMPLES {
                    pcm.clear();
                    pcm.extend(
                        mixed_pending
                            .drain(..FRAME_SAMPLES)
                            .map(|s| (s.clamp(-1.0, 1.0) * 32767.0) as i16),
                    );

                    let frame_at = pending_frame;
                    let pts = mixer::hns_of_frame(pending_frame);
                    pending_frame += 1024;
                    // The same 1024 frames of every separate track (each queue
                    // starts at pending_frame too, and runs at least as far).
                    let mut part_frames: [Option<Vec<f32>>; super::PARTS] = Default::default();
                    if parts_live {
                        for (k, q) in part_pending.iter_mut().enumerate() {
                            if q.len() >= FRAME_SAMPLES {
                                part_frames[k] = Some(q.drain(..FRAME_SAMPLES).collect());
                            } else {
                                q.clear();
                            }
                        }
                    }

                    // Privacy mode: the engine cleared the ring and stopped
                    // feeding video. Pushing audio into an empty ring used to
                    // accumulate ~86 MB/hour of orphaned packets. Keep the PTS
                    // advancing so the timeline stays live when the gate lifts.
                    // The extra output's taps (media::tap) still get sound
                    // while the replay is paused, and the ring gets nothing;
                    // silence while the pause is for privacy (no desktop
                    // sound reaches a tap the replay would not record).
                    let gated = privacy_gate.load(Ordering::Acquire);
                    if gated {
                        // Nothing reaches the ring: the tracks start again
                        // where the replay does.
                        part_next = [i64::MIN; super::PARTS];
                        if !crate::media::tap::wants_audio() {
                            continue;
                        }
                        if crate::media::tap::private() {
                            pcm.iter_mut().for_each(|s| *s = 0);
                        }
                    }

                    let gen = generation.load(Ordering::Acquire);
                    let ring_ref = &ring;
                    // A failed frame is a gap in the clip's sound: counted,
                    // and said in the health (it used to be dropped silently).
                    // Mono: both sides averaged into one channel, same 1024 samples per frame.
                    let to_encode: &[i16] = if enc.channels == 1 {
                        downmix_mono(&pcm, &mut mono_pcm);
                        &mono_pcm
                    } else {
                        &pcm
                    };
                    let batch_ref = &mut batch;
                    let r = enc.encode(to_encode, pts, |payload, t, d| {
                        let pkt = EncodedPacket {
                            track: TrackKind::Audio,
                            data: Arc::from(payload),
                            pts_hns: t,
                            duration_hns: d,
                            keyframe: true,
                            generation: gen, atrack: 0,
                        };
                        crate::media::tap::emit(crate::media::tap::Source::Audio, &pkt);
                        if !gated {
                            batch_ref.push(pkt);
                        }
                    });
                    if !gated && parts_live {
                        for k in 0..super::PARTS {
                            let Some(frame) = part_frames[k].take() else { continue };
                            part_pcm.clear();
                            part_pcm.extend(frame.iter().map(|s| (s.clamp(-1.0, 1.0) * 32767.0) as i16));
                            let zero = part_pcm.iter().all(|s| *s == 0);
                            part_zero[k] = if zero { part_zero[k].saturating_add(1) } else { 0 };
                            // A jump (sleep, a stall, the replay paused) is left
                            // as the mix leaves it, never minutes of filler.
                            if part_next[k] == i64::MIN || frame_at - part_next[k] > 2 * mixer::RATE || part_next[k] > frame_at + 4096 {
                                part_next[k] = frame_at;
                            }
                            let atrack = (k + 1) as u8;
                            let silent_packet = |at: i64| EncodedPacket {
                                track: TrackKind::Audio,
                                data: Arc::from(crate::media::container::codec::silent_aac(enc.channels as u16)),
                                pts_hns: mixer::hns_of_frame(at),
                                duration_hns: mixer::hns_of_frame(at + 1024) - mixer::hns_of_frame(at),
                                keyframe: true,
                                generation: gen,
                                atrack,
                            };
                            match part_enc[k].as_ref() {
                                // Real sound (or the first silent frames, which
                                // let the encoder fade out cleanly): encoded.
                                Some(pe) if part_zero[k] <= 4 => {
                                    let input: &[i16] = if pe.channels == 1 {
                                        downmix_mono(&part_pcm, &mut part_mono);
                                        &part_mono
                                    } else {
                                        &part_pcm
                                    };
                                    let next = &mut part_next[k];
                                    let out = &mut batch;
                                    let r = pe.encode(input, pts, |payload, t, d| {
                                        let at = mixer::frame_of_hns(t + 5);
                                        // A frame the encoder held back from
                                        // before a silent stretch is already
                                        // covered by silent frames.
                                        if at + 512 < *next {
                                            return;
                                        }
                                        while *next + 512 < at {
                                            out.push(silent_packet(*next));
                                            *next += 1024;
                                        }
                                        out.push(EncodedPacket { track: TrackKind::Audio, data: Arc::from(payload), pts_hns: t, duration_hns: d, keyframe: true, generation: gen, atrack });
                                        *next = at + 1024;
                                    });
                                    if let Err(e) = r {
                                        log::warn!("[lastshot::audio] a separate track's frame failed: {e}");
                                    }
                                }
                                // Silence (or no encoder): a tiny silent frame
                                // for every frame up to this one.
                                _ => {
                                    while part_next[k] <= frame_at {
                                        batch.push(silent_packet(part_next[k]));
                                        part_next[k] += 1024;
                                    }
                                }
                            }
                        }
                    }
                    if !batch.is_empty() {
                        // The mix and its tracks go in together, so a reader
                        // never sees one track ahead of the others.
                        let mut r = ring_ref.lock();
                        for p in batch.drain(..) {
                            r.push(p);
                        }
                    }
                    if let Err(e) = r {
                        if encode_errors == 0 {
                            log::warn!("[lastshot::audio] AAC encode failed: {e}");
                        }
                        // A gap in the clip's sound only when the replay
                        // records (a paused replay keeps nothing anyway).
                        if !gated {
                            encode_errors += 1;
                        }
                    }
                }

                std::thread::sleep(std::time::Duration::from_millis(poll_ms));
            }

            AUDIO_AT.set("stopping the sound devices");
            for (_, _, _, ep) in &streams {
                let _ = ep.client.Stop();
            }
            *super::STREAM_LEVELS.write() = Vec::new();
            AUDIO_AT.set("waiting for the sound planner");
            if let Some(h) = planner_handle {
                // The planner checks `stop` every 100 ms; an open in progress
                // gives up within 5 s.
                let _ = super::super::recorder::join_within(h, std::time::Duration::from_secs(6));
            }
            // Streams the planner opened after the last drain.
            while let Ok(msg) = rx.try_recv() {
                if let ToAudio::Open { ep, .. } = msg {
                    let _ = ep.0.client.Stop();
                }
            }
            AUDIO_AT.set("closing the sound encoder and devices");
            // Release every COM object before COM goes: after the last
            // CoUninitialize the AAC encoder's DLL can be unloaded, and
            // releasing it then crashes the app (seen in engine restarts).
            drop(encoder);
            drop(part_enc);
            drop(streams);
            AUDIO_AT.set("shutting down Media Foundation (sound)");
            let _ = MFShutdown();
            CoUninitialize();
            AUDIO_AT.set("ended");
        }
    }

    /// Hot-path timings for the release opt-level check (ignored by default).
    #[cfg(test)]
    mod bench {
        use super::*;
        use crate::bench_util::{bench, Lcg};

        #[test]
        #[ignore]
        fn bench_audio_resample_downmix() {
            let mut r = Lcg(11);
            // 10 ms of the usual device formats.
            let s441: Vec<f32> = (0..441 * 2).map(|_| r.f() * 0.3).collect();
            let s96: Vec<f32> = (0..960 * 2).map(|_| r.f() * 0.3).collect();
            let mut out: Vec<f32> = Vec::with_capacity(4096);
            let mut ph = 0.0f64;
            bench("resample_44k1_to_48k_10ms", 20, 2000, || {
                out.clear();
                resample_stereo(&s441, 44_100, 48_000, &mut ph, &mut out);
                std::hint::black_box(&out);
            });
            let mut ph = 0.0f64;
            bench("resample_96k_to_48k_10ms", 20, 2000, || {
                out.clear();
                resample_stereo(&s96, 96_000, 48_000, &mut ph, &mut out);
                std::hint::black_box(&out);
            });
            for ch in [1u32, 2, 6, 8] {
                let src: Vec<f32> = (0..480 * ch as usize).map(|_| r.f() * 0.3).collect();
                bench(&format!("downmix_{ch}ch_10ms"), 50, 2000, || {
                    out.clear();
                    downmix(&src, ch, &mut out);
                    std::hint::black_box(&out);
                });
            }
            // The i16 -> f32 convert the 16-bit endpoints do first.
            let i16s: Vec<i16> = (0..480 * 2).map(|_| (r.f() * 9000.0) as i16).collect();
            bench("i16_to_f32_collect_10ms", 50, 2000, || {
                let tmp: Vec<f32> = i16s.iter().map(|s| *s as f32 / 32768.0).collect();
                std::hint::black_box(&tmp);
            });
            let st: Vec<i16> = (0..480 * 2).map(|_| (r.f() * 9000.0) as i16).collect();
            bench("mono_downmix_i16_10ms", 50, 2000, || {
                let mut o: Vec<i16> = Vec::with_capacity(480);
                downmix_mono(&st, &mut o);
                std::hint::black_box(&o);
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Non-Windows stub
// ---------------------------------------------------------------------------

#[cfg(any(not(windows), feature = "headless-sim"))]
mod imp {
    use super::*;

    pub(super) fn sources_view() -> SourcesView {
        SourcesView { outputs: vec![], apps: vec![], mics: enumerate_audio_devices(), per_app: true, router: None, router_outputs: vec![] }
    }

    pub(super) fn enumerate_audio_devices() -> Vec<AudioDevice> {
        vec![
            AudioDevice {
                id: "default".into(),
                name: "Default Microphone (Simulated)".into(),
                is_default: true,
            },
            AudioDevice {
                id: "headset_mic".into(),
                name: "Headset Microphone (Simulated)".into(),
                is_default: false,
            },
        ]
    }

    pub(super) fn run(
        _system: bool,
        _mic: bool,
        _game_gain: Arc<AtomicU32>,
        _mic_gain: Arc<AtomicU32>,
        _mic_device: Arc<parking_lot::RwLock<Option<String>>>,
        stop: Arc<AtomicBool>,
        ring: Arc<Mutex<RollingRingBuffer>>,
        generation: Arc<AtomicU32>,
        _status: Arc<Mutex<Option<String>>>,
        _clock: Arc<QpcClock>,
        _performance_mode: bool,
        privacy_gate: Arc<AtomicBool>,
    ) {
        // The simulated engine records what it is asked to.
        {
            let sim = |on: bool| if on { SourceHealth { wanted: true, state: "ok", device: Some("Simulated".into()), ..SourceHealth::OFF } } else { SourceHealth::OFF };
            *HEALTH.write() = AudioHealth { pc: sim(_system), mic: sim(_mic), sources: Vec::new() };
        }
        // 21.3 ms AAC frames of silence keep the muxer path exercised.
        let frame_hns = 1024 * HNS_PER_SECOND / SAMPLE_RATE as i64;
        let mut pts = 0i64;
        while !stop.load(Ordering::Acquire) {
            // Mirror the Windows path: nothing enters the ring while privacy
            // mode has the capture paused.
            let gated = privacy_gate.load(Ordering::Acquire);
            if !gated || crate::media::tap::wants_audio() {
                let pkt = EncodedPacket {
                    track: TrackKind::Audio,
                    data: Arc::from(vec![0u8; 384].into_boxed_slice()),
                    pts_hns: pts,
                    duration_hns: frame_hns,
                    keyframe: true,
                    generation: generation.load(Ordering::Acquire), atrack: 0,
                };
                crate::media::tap::emit(crate::media::tap::Source::Audio, &pkt);
                if !gated {
                    ring.lock().push(pkt);
                }
            }
            pts += frame_hns;
            std::thread::sleep(std::time::Duration::from_millis(21));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bit_rates_snap_to_what_the_encoder_takes() {
        assert_eq!(snap_aac_kbps(0), 192);
        assert_eq!(snap_aac_kbps(64), 96);
        assert_eq!(snap_aac_kbps(96), 96);
        assert_eq!(snap_aac_kbps(100), 128);
        assert_eq!(snap_aac_kbps(160), 160);
        assert_eq!(snap_aac_kbps(192), 192);
        assert_eq!(snap_aac_kbps(320), 192);
        assert_eq!(aac_bytes_for_kbps(192), AAC_BYTES_PER_SECOND);
        assert_eq!(aac_bytes_for_kbps(96), 12_000);
        // Every allowed rate is one of the encoder's four byte rates.
        for k in AAC_KBPS {
            assert!([12_000, 16_000, 20_000, 24_000].contains(&aac_bytes_for_kbps(k)));
        }
    }

    #[test]
    fn every_option_is_a_byte_rate_the_encoder_documents_for_mono_and_stereo() {
        for ch in [1u32, 2] {
            for k in AAC_KBPS {
                assert!(AAC_VALID_BYTES.contains(&aac_bytes_for(k, ch)), "{k} kbit/s at {ch} channel(s)");
            }
            // Whatever is typed, it ends on a valid rate.
            for k in [0u32, 1, 95, 97, 129, 161, 193, 100_000] {
                assert!(AAC_VALID_BYTES.contains(&aac_bytes_for(k, ch)));
            }
        }
        // 6 channels (not offered): the same list times 6.
        assert_eq!(aac_bytes_for(192, 6), 144_000);
        assert_eq!(aac_bytes_for(96, 6), 72_000);
        // The four options are four different rates.
        let mut v: Vec<u32> = AAC_KBPS.iter().map(|k| aac_bytes_for(*k, 1)).collect();
        v.dedup();
        assert_eq!(v.len(), 4);
    }

    #[test]
    fn the_format_follows_the_settings_until_an_encoder_exists() {
        set_format(128, true);
        assert_eq!(active_format(), (16_000, 1));
        set_format(0, false);
        assert_eq!(active_format(), (24_000, 2));
    }

    #[test]
    fn mono_is_the_average_of_both_sides() {
        let mut out = Vec::new();
        downmix_mono(&[100, 300, -50, 50, i16::MAX, i16::MAX], &mut out);
        assert_eq!(out, vec![200, 0, i16::MAX]);
        // A frame of 1024 stereo samples becomes 1024 mono ones.
        let stereo = vec![0i16; 2048];
        downmix_mono(&stereo, &mut out);
        assert_eq!(out.len(), 1024);
    }

    /// Opens every real microphone on the PC it runs on, so it is never run
    /// by default (cargo test on the user's PC must not touch their devices:
    /// opening a mic shows Windows' "mic in use" and can wake a headset).
    /// Run by hand with `cargo test -- --ignored test_enum_mic`.
    #[test]
    fn a_failing_device_logs_once_per_change() {
        // A key of its own: the real loop may run in other tests.
        assert!(warn_changed("test-dev", Some("busy")));
        for _ in 0..100 {
            assert!(!warn_changed("test-dev", Some("busy")));
        }
        assert!(warn_changed("test-dev", Some("unplugged")));
        assert!(warn_changed("test-dev", None));
        assert!(!warn_changed("test-dev", None));
        assert_eq!(retry_after(1), std::time::Duration::from_secs(1));
        assert_eq!(retry_after(4), std::time::Duration::from_secs(10));
        assert_eq!(retry_after(50), std::time::Duration::from_secs(60));
    }

    #[test]
    #[cfg(all(windows, not(feature = "headless-sim")))]
    #[ignore]
    fn test_enum_mic() {
        let devices = imp::enumerate_audio_devices();
        println!("Enumerated audio devices: {:#?}", devices);
        unsafe {
            for dev in &devices {
                let ep = imp::open_endpoint(false, Some(&dev.id));
                match ep {
                    Ok(e) => println!("Successfully opened {}: channels={}, rate={}, float={}, bits={}", dev.name, e.channels, e.rate, e.float, e.bits),
                    Err(err) => println!("Failed to open {}: {:?}", dev.name, err),
                }
            }
        }
    }

    fn facts() -> Facts {
        Facts { wanted: true, open: true, device: Some("Speakers".into()), gain: 1000, ..Default::default() }
    }

    #[test]
    fn a_healthy_source_says_nothing() {
        let (h, m) = judge(true, &facts());
        assert_eq!((h.state, m, h.note), ("ok", crate::media::selfcheck::mark::OK, None));
        assert_eq!(judge(false, &Facts::default()).0, SourceHealth::OFF);
    }

    #[test]
    fn every_reason_a_source_is_missing_is_said() {
        use crate::media::selfcheck::mark;
        let failed = Facts { open: false, failure: Some("Arctis Mic was unplugged or turned off.".into()), ..facts() };
        let (h, m) = judge(false, &failed);
        assert_eq!((h.state, m), ("failed", mark::MISSING));
        assert!(h.note.unwrap().contains("unplugged"));
        let waiting = Facts { open: false, waiting_for: Some("valorant.exe".into()), ..facts() };
        let (h, m) = judge(true, &waiting);
        assert_eq!((h.state, m), ("waiting", mark::WAITING));
        assert!(h.note.unwrap().contains("Valorant"));
        let bar = Facts { muted_in_clips: true, ..facts() };
        assert_eq!(judge(false, &bar).1, mark::MUTED_CLIP);
        let zero = Facts { gain: 0, ..facts() };
        let (h, m) = judge(true, &zero);
        assert_eq!((h.state, m), ("muted", mark::MUTED_CLIP));
        assert!(h.note.unwrap().contains("0%"));
        let win = Facts { windows_muted: true, ..facts() };
        assert_eq!(judge(false, &win).1, mark::MUTED_WINDOWS);
    }

    #[test]
    fn silence_is_only_a_problem_when_the_sound_plays_elsewhere() {
        let quiet = Facts { silent_secs: 30, ..facts() };
        assert_eq!(judge(true, &quiet).0.state, "ok", "a quiet game is legitimate");
        let elsewhere = Facts { elsewhere: Some(("valorant.exe".into(), "Arctis".into())), ..quiet };
        let (h, m) = judge(true, &elsewhere);
        assert_eq!(h.state, "silent");
        // The clip itself still holds what was there: silence, not a gap.
        assert_eq!(m, crate::media::selfcheck::mark::OK);
        let n = h.note.unwrap();
        assert_eq!(n, "Valorant plays on Arctis, which isn't recorded.");
        // The same words a minute later: nothing counts up.
        let later = Facts { silent_secs: 661, ..elsewhere.clone() };
        assert_eq!(judge(true, &later).0.note.unwrap(), n);
        assert!(!n.contains(" s:") && !n.contains("Windows default"), "{n}");
    }

    #[test]
    fn a_plan_note_is_said_calmly_and_several_waiting_apps_read_as_people_say_them() {
        let doubled = Facts { extra: Some("VB1 also reaches Headphones through your sound router, so that sound is in clips twice. Pick one of them.".into()), ..facts() };
        let (h, m) = judge(true, &doubled);
        assert_eq!((h.state, m), ("note", crate::media::selfcheck::mark::OK));
        let waiting = Facts { open: true, waiting_for: Some("Valorant and Discord".into()), ..facts() };
        let n = judge(true, &waiting).0.note.unwrap();
        assert!(n.starts_with("Waiting for Valorant and Discord: you record only their sound"), "{n}");
        assert_eq!(db_of(1.0), 0.0);
        assert_eq!(db_of(0.0), -100.0);
    }

    #[test]
    fn apps_are_named_as_people_say_them() {
        assert_eq!(app_name("VALORANT-Win64-Shipping.exe"), "Valorant");
        assert_eq!(app_name("Discord.exe"), "Discord");
        assert_eq!(app_name("cs2.exe"), "Cs2");
        assert_eq!(app_name("RobloxPlayerBeta.exe"), "RobloxPlayerBeta");
        assert_eq!(app_name("FortniteClient-Win64-Shipping_EAC.exe"), "FortniteClient");
    }

    #[test]
    fn device_errors_read_plainly() {
        assert_eq!(plain_failure(false, 0x8889_0004, "Arctis Mic", "x"), "Arctis Mic was unplugged or turned off.");
        assert!(plain_failure(false, 0x8007_0005, "Mic", "x").contains("Privacy"));
        assert_eq!(plain_failure(true, 0x8007_0490, "Out", "x"), "No output device is connected to Windows.");
        assert!(plain_failure(true, 0x1234, "Out", "boom").contains("boom"));
        let h = AudioHealth {
            pc: SourceHealth { wanted: true, state: "ok", ..SourceHealth::OFF },
            mic: SourceHealth { wanted: true, state: "failed", note: Some("Arctis Mic is not connected.".into()), ..SourceHealth::OFF },
            sources: vec![],
        };
        assert_eq!(error_line(&h).as_deref(), Some("Microphone: Arctis Mic is not connected."));
        assert_eq!(error_line(&AudioHealth { pc: SourceHealth::OFF, mic: SourceHealth::OFF, sources: vec![] }), None);
    }
}
