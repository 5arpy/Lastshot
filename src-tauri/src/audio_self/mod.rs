//! Lastshot's own audio sessions in Windows: one "Lastshot" in every mixer.
//!
//! Every Lastshot window is a WebView2, and Chromium plays a page's sound
//! from the runtime's audio-service process (`msedgewebview2.exe`), so
//! Windows lists Lastshot's real sound as "Microsoft Edge WebView2"
//! (MicrosoftEdge/WebView2Feedback #2236). Lastshot itself (lastshot.exe)
//! only captures: the replay's desktop-sound loopback, whose session meter
//! echoes everything a moment later and plays nothing (the silent, delayed
//! second "Lastshot").
//!
//! This module:
//! - renames every session of Lastshot's process tree "Lastshot", with
//!   Lastshot's icon and one grouping GUID (one control in SndVol), on every
//!   output and again whenever a session or output appears;
//! - gives the capture streams and the chimes hidden sessions of their own
//!   (`HIDDEN_SESSION_FLAGS` + a fresh session GUID), so they never show;
//! - keeps one Lastshot volume and mute: saved in the settings, applied to
//!   each new Lastshot session (so Lastshot never starts muted because
//!   another WebView2 app was muted, WebView2Feedback #5667), and taken over
//!   when the user moves Lastshot's slider in Windows' mixer;
//! - plays Lastshot's chimes on Lastshot's output at Lastshot's volume;
//! - reports all of it (and Windows' per-app routes on Lastshot's processes)
//!   read-only, and resets those routes on the user's own click.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

#[cfg(windows)]
mod win;

/// The name every Lastshot session gets in Windows' mixers.
pub const DISPLAY_NAME: &str = "Lastshot";

/// One grouping GUID for every Lastshot session: SndVol shows one control.
/// ("lastshot" + "group" in hex, fixed for good: Windows may remember it.)
pub const GROUP_GUID: u128 = 0x6c617374_7368_6f74_8001_67726f757021;

/// The event context Lastshot passes to its own Set* calls, so its own
/// changes are told apart from the user's in the session events.
pub const CONTEXT_GUID: u128 = 0x6c617374_7368_6f74_8002_73656c667331;

/// The chimes' own render session (process-specific: only lastshot.exe's).
/// Fixed, so Windows keeps one remembered entry for it, not one per chime.
pub const CHIME_SESSION_GUID: u128 = 0x6c617374_7368_6f74_8003_6368696d6531;

/// Session flags for every stream Lastshot itself opens (capture loopbacks,
/// chimes): hidden in the mixers, gone as soon as the stream is released,
/// and hidden again should Windows ever keep it after it expired.
/// DISPLAY_HIDE | EXPIREWHENUNOWNED | DISPLAY_HIDEWHENEXPIRED.
pub const HIDDEN_SESSION_FLAGS: u32 = 0x2000_0000 | 0x1000_0000 | 0x4000_0000;

/// Lastshot's own sound: one volume and mute for all of Lastshot, and the
/// output Lastshot plays on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LastshotSound {
    /// 0..1, Windows' session volume scale.
    pub volume: f32,
    pub mute: bool,
    /// Lastshot's output: an endpoint id as IMMDevice::GetId (and the Audio
    /// tab's device list) gives it; empty = Windows' default (follows it).
    pub output: String,
    /// That output's name when it was picked (said when it is unplugged).
    pub output_name: String,
}

impl Default for LastshotSound {
    fn default() -> Self {
        Self { volume: 1.0, mute: false, output: String::new(), output_name: String::new() }
    }
}

impl LastshotSound {
    /// A volume from anywhere (settings file, a command, Windows) made safe.
    pub fn clean_volume(v: f32) -> Option<f32> {
        v.is_finite().then(|| v.clamp(0.0, 1.0))
    }

    /// The gain a chime plays at.
    pub fn gain(&self) -> f32 {
        chime_gain(self.volume, self.mute)
    }
}

/// Volume x mute; anything odd plays at full volume rather than not at all
/// (a broken settings file must not silence the save chime for good).
pub fn chime_gain(volume: f32, mute: bool) -> f32 {
    if mute {
        return 0.0;
    }
    LastshotSound::clean_volume(volume).unwrap_or(1.0)
}

static SOUND: Mutex<Option<LastshotSound>> = Mutex::new(None);

/// Lastshot's sound as it is now.
pub fn sound() -> LastshotSound {
    SOUND.lock().map(|s| s.clone().unwrap_or_default()).unwrap_or_default()
}

fn set_sound(s: LastshotSound) {
    if let Ok(mut g) = SOUND.lock() {
        *g = Some(s);
    }
}

/// A test copy (LASTSHOT_TEST_INSTANCE) never opens a render stream and never
/// changes a Windows route.
pub fn test_copy() -> bool {
    crate::startup::is_test_instance()
}

// ---------------------------------------------------------------------------
// Who is Lastshot: this process and every process it started (the WebView2
// browser, its renderers, its audio service), however deep.
// ---------------------------------------------------------------------------

/// One process from a snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub exe: String,
}

/// Every pid in `root`'s process tree (root included). `started(pid)` gives a
/// process's start time (0 = unknown): a child must not be older than its
/// parent, so a process whose parent pid was reused by Lastshot (its real
/// parent died long ago) is not taken for Lastshot's.
pub fn tree_of(procs: &[Proc], root: u32, started: impl Fn(u32) -> u64) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for p in procs {
        if p.pid != p.ppid && p.pid != 0 {
            children.entry(p.ppid).or_default().push(p.pid);
        }
    }
    let mut out = HashSet::new();
    if !procs.iter().any(|p| p.pid == root) {
        return out;
    }
    out.insert(root);
    let mut queue = VecDeque::from([root]);
    while let Some(parent) = queue.pop_front() {
        let Some(kids) = children.get(&parent) else { continue };
        let parent_t = started(parent);
        for &kid in kids {
            if out.contains(&kid) {
                continue;
            }
            let kid_t = started(kid);
            if parent_t != 0 && kid_t != 0 && kid_t < parent_t {
                continue; // the pid was reused: not our child
            }
            out.insert(kid);
            queue.push_back(kid);
        }
    }
    out
}

struct OwnCache {
    at: Option<Instant>,
    pids: Option<HashSet<u32>>,
}

static OWN: Mutex<OwnCache> = Mutex::new(OwnCache { at: None, pids: None });

/// Lastshot's processes now (this one and all it started). Cached for a
/// second: the Audio tab asks for every row.
pub fn own_pids() -> HashSet<u32> {
    if let Ok(c) = OWN.lock() {
        if c.at.is_some_and(|t| t.elapsed() < Duration::from_secs(1)) {
            return c.pids.clone().unwrap_or_default();
        }
    }
    own_pids_fresh()
}

/// Same, from a new snapshot.
pub fn own_pids_fresh() -> HashSet<u32> {
    let pids = snapshot_own();
    if let Ok(mut c) = OWN.lock() {
        c.at = Some(Instant::now());
        c.pids = Some(pids.clone());
    }
    pids
}

/// True when `pid` is Lastshot or one of the processes Lastshot started.
pub fn is_own(pid: u32) -> bool {
    pid != 0 && own_pids().contains(&pid)
}

/// Alias named in the shape's seam.
pub fn is_own_session(pid: u32) -> bool {
    is_own(pid)
}

#[cfg(windows)]
fn snapshot_own() -> HashSet<u32> {
    let procs: Vec<Proc> = crate::audio_routing::app_output::raw_processes()
        .into_iter()
        .map(|p| Proc { pid: p.pid, ppid: p.ppid, exe: p.exe })
        .collect();
    tree_of(&procs, std::process::id(), |pid| crate::audio_guard::win::identity(pid).1)
}

#[cfg(not(windows))]
fn snapshot_own() -> HashSet<u32> {
    HashSet::from([std::process::id()])
}

// ---------------------------------------------------------------------------
// Lastshot's own streams (loopbacks, chimes): opened hidden, and what
// happened when they were, for the report.
// ---------------------------------------------------------------------------

/// Which of Lastshot's own streams.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OwnStream {
    /// The replay/recording "PC sound" (loopback of the default output).
    PcSound,
    /// "Only <app>" / "Everything except <app>" (process loopback).
    AppSound,
    /// Save and start chimes.
    Chime,
}

/// How that stream opened last.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamNote {
    pub stream: OwnStream,
    /// Opened with the hidden-session flags.
    pub hidden: bool,
    /// Why it is not hidden (Windows' error), or why it did not open.
    pub detail: String,
}

static NOTES: Mutex<Vec<StreamNote>> = Mutex::new(Vec::new());

/// Records how one of Lastshot's own streams opened.
pub fn note_stream(stream: OwnStream, hidden: bool, detail: &str) {
    if let Ok(mut n) = NOTES.lock() {
        let changed = !n.iter().any(|x| x.stream == stream && x.hidden == hidden && x.detail == detail);
        n.retain(|x| x.stream != stream);
        n.push(StreamNote { stream, hidden, detail: detail.to_string() });
        if changed && !hidden {
            log::warn!("[lastshot::audio_self] {stream:?} opened without the hidden flag: {detail}");
        }
    }
}

fn stream_notes() -> Vec<StreamNote> {
    NOTES.lock().map(|n| n.clone()).unwrap_or_default()
}

/// A new session GUID for one of Lastshot's own capture streams. Never
/// GUID_NULL: a stream on GUID_NULL joins the process's default session,
/// which may already exist (and then Windows ignores the hide flag).
/// Capture sessions are not remembered by Windows, so a new one per open
/// leaves nothing behind.
pub fn fresh_session_guid() -> u128 {
    #[cfg(windows)]
    {
        if let Ok(g) = unsafe { windows::Win32::System::Com::CoCreateGuid() } {
            let v = g.to_u128();
            if v != 0 {
                return v;
            }
        }
    }
    // No COM GUID: process id, time and a counter are unique enough within one PC.
    use std::sync::atomic::AtomicU64;
    static N: AtomicU64 = AtomicU64::new(1);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let n = N.fetch_add(1, Ordering::Relaxed);
    ((std::process::id() as u128) << 96) | ((t as u128) << 32) | (n as u128 & 0xffff_ffff) | 1
}

// ---------------------------------------------------------------------------
// Chimes
// ---------------------------------------------------------------------------

/// A parsed PCM WAV (16-bit).
#[derive(Debug, Clone, PartialEq)]
pub struct Pcm {
    pub rate: u32,
    pub channels: u16,
    pub samples: Vec<i16>,
}

/// Reads a 16-bit PCM WAV (the chimes Lastshot makes itself). None for any
/// other or broken file.
pub fn parse_wav(b: &[u8]) -> Option<Pcm> {
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return None;
    }
    let mut i = 12;
    let (mut fmt, mut data) = (None, None);
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = u32::from_le_bytes(b[i + 4..i + 8].try_into().ok()?) as usize;
        let body = b.get(i + 8..(i + 8).checked_add(len)?.min(b.len()))?;
        match id {
            b"fmt " if body.len() >= 16 => fmt = Some(body),
            b"data" => data = Some(body),
            _ => {}
        }
        i = i + 8 + len + (len & 1);
    }
    let (fmt, data) = (fmt?, data?);
    let tag = u16::from_le_bytes([fmt[0], fmt[1]]);
    let channels = u16::from_le_bytes([fmt[2], fmt[3]]);
    let rate = u32::from_le_bytes(fmt[4..8].try_into().ok()?);
    let bits = u16::from_le_bytes([fmt[14], fmt[15]]);
    if tag != 1 || bits != 16 || channels == 0 || channels > 8 || !(8_000..=192_000).contains(&rate) {
        return None;
    }
    let samples = data.chunks_exact(2).map(|s| i16::from_le_bytes([s[0], s[1]])).collect();
    Some(Pcm { rate, channels, samples })
}

/// Samples at `gain` (0..1), rounded, never wrapping.
pub fn apply_gain(samples: &[i16], gain: f32) -> Vec<i16> {
    let g = if gain.is_finite() { gain.clamp(0.0, 1.0) } else { 1.0 };
    samples.iter().map(|&s| (s as f32 * g).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16).collect()
}

/// Plays one of Lastshot's sounds (a 16-bit PCM WAV) on Lastshot's output at
/// Lastshot's volume, in a hidden session of lastshot.exe. Returns at once;
/// a muted Lastshot or a test copy plays nothing (and opens no stream).
pub fn chime(wav: &'static [u8]) {
    if test_copy() {
        return;
    }
    if sound().gain() <= 0.0 {
        return;
    }
    #[cfg(windows)]
    win::chime(wav);
    #[cfg(not(windows))]
    let _ = wav;
}

// ---------------------------------------------------------------------------
// Report (read only)
// ---------------------------------------------------------------------------

/// One Windows audio session of Lastshot's.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub pid: u32,
    /// The process's exe file name (lastshot.exe, msedgewebview2.exe).
    pub exe: String,
    /// This process is lastshot.exe itself (its own capture/chime streams),
    /// not one of its windows.
    pub lastshot_process: bool,
    pub endpoint: String,
    pub endpoint_id: String,
    /// What the mixers show ("" = Windows picks: the exe's name).
    pub display_name: String,
    pub icon_path: String,
    /// Grouped with the other Lastshot sessions (one control).
    pub grouped: bool,
    /// Named, iconed and grouped as Lastshot.
    pub named: bool,
    /// Hidden in the mixers: known for lastshot.exe's own streams (from how
    /// they were opened); None for the windows' sound (Windows has no way to
    /// read the flag back, and those must show).
    pub hidden: Option<bool>,
    /// "active", "inactive" or "expired".
    pub state: String,
    pub volume: f32,
    pub mute: bool,
}

/// Windows' remembered per-app output (and microphone) for one exe path that
/// runs Lastshot's processes.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteInfo {
    pub exe: String,
    pub exe_path: String,
    pub pids: Vec<u32>,
    /// "lastshot" (lastshot.exe) or "windowRuntime" (the shared runtime the
    /// windows run on: a route here also moves other apps built on it).
    pub kind: String,
    /// Remembered output id, None = follows Windows' default.
    pub output: Option<String>,
    pub output_name: String,
    pub mic: Option<String>,
    pub mic_name: String,
    /// Other running apps that share this exe path (and so this route).
    pub shared_with: Vec<String>,
    /// Reading the route failed (Windows' words).
    pub error: String,
}

impl RouteInfo {
    /// A route Lastshot should not have: anything remembered at all.
    pub fn stale(&self) -> bool {
        self.output.is_some() || self.mic.is_some()
    }
}

/// Everything about Lastshot's own sound in Windows.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfReport {
    pub sound: LastshotSound,
    /// The session watcher runs (sessions are renamed as they appear).
    pub watching: bool,
    pub own_pids: Vec<u32>,
    pub sessions: Vec<SessionInfo>,
    pub streams: Vec<StreamNote>,
    pub routes: Vec<RouteInfo>,
    /// Old Audio-tab rules that named the shared runtime (moved aside).
    pub retired_rules: Vec<crate::audio_routing::AppOutputRule>,
    /// Any route above is stale (offer "Reset").
    pub stale_routes: bool,
    /// Visible Lastshot sessions that are not named Lastshot yet.
    pub unnamed: u32,
}

impl SelfReport {
    pub fn finish(mut self) -> Self {
        self.stale_routes = self.routes.iter().any(RouteInfo::stale);
        self.unnamed = self.sessions.iter().filter(|s| !s.lastshot_process && s.state != "expired" && !s.named).count() as u32;
        self.own_pids.sort_unstable();
        self.sessions.sort_by(|a, b| (a.lastshot_process, &a.endpoint, a.pid).cmp(&(b.lastshot_process, &b.endpoint, b.pid)));
        self
    }
}

/// What "Reset" did, per route.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetResult {
    pub cleared: Vec<String>,
    pub failed: Vec<String>,
}

// ---------------------------------------------------------------------------
// Lifecycle and commands
// ---------------------------------------------------------------------------

static STARTED: AtomicBool = AtomicBool::new(false);

/// Starts watching Lastshot's sessions (renames, volume, events).
pub fn init(app: &tauri::AppHandle) {
    use tauri::Manager;
    let saved = app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().lastshot_sound.clone()).unwrap_or_default();
    let mut saved = saved;
    saved.volume = LastshotSound::clean_volume(saved.volume).unwrap_or(1.0);
    set_sound(saved);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    #[cfg(windows)]
    win::start(app.clone());
}

/// Puts the remembered volume of the shared runtime back as it was before
/// Lastshot changed it (Windows keeps one volume per exe: other apps on the
/// runtime would inherit Lastshot's). Waits at most `wait`.
pub fn shutdown(wait: Duration) {
    #[cfg(windows)]
    win::stop(wait);
    #[cfg(not(windows))]
    let _ = wait;
}

/// Saves Lastshot's sound in the settings (and the live copy).
fn persist(app: &tauri::AppHandle, s: &LastshotSound) -> Result<(), String> {
    use tauri::Manager;
    set_sound(s.clone());
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return Ok(()) };
    let mut all = state.settings.read().clone();
    if all.lastshot_sound == *s {
        return Ok(());
    }
    all.lastshot_sound = s.clone();
    all.save()?;
    *state.settings.write() = all;
    Ok(())
}

/// The event every window hears when Lastshot's sound changes (from the
/// Audio tab, the hub or Windows' mixer).
pub const EVENT: &str = "lastshot://own-sound";

fn announce(app: &tauri::AppHandle, s: &LastshotSound) {
    use tauri::Emitter;
    let _ = app.emit(EVENT, s);
}

/// Lastshot's volume, mute and output.
#[tauri::command]
pub fn lastshot_sound_get() -> LastshotSound {
    sound()
}

/// Sets Lastshot's volume (0..1) and/or mute (all of Lastshot's sessions in
/// Windows) and/or output ("" = Windows' default). Returns what it is now.
#[tauri::command]
pub async fn lastshot_sound_set(
    app: tauri::AppHandle,
    volume: Option<f32>,
    mute: Option<bool>,
    output: Option<String>,
    output_name: Option<String>,
) -> Result<LastshotSound, String> {
    let mut s = sound();
    if let Some(v) = volume {
        s.volume = LastshotSound::clean_volume(v).ok_or("That volume is not a number")?;
    }
    if let Some(m) = mute {
        s.mute = m;
    }
    if let Some(o) = output {
        let o = o.trim();
        s.output = if o.eq_ignore_ascii_case("default") { String::new() } else { o.to_string() };
        s.output_name = if s.output.is_empty() { String::new() } else { output_name.unwrap_or_default().trim().to_string() };
    }
    persist(&app, &s)?;
    #[cfg(windows)]
    win::apply_now();
    announce(&app, &s);
    Ok(s)
}

/// Lastshot's sessions, streams and remembered routes (read only).
#[tauri::command]
pub async fn audio_self_report(app: tauri::AppHandle) -> Result<SelfReport, String> {
    use tauri::Manager;
    let retired = app
        .try_state::<crate::commands::AppState>()
        .map(|s| s.settings.read().app_outputs_retired.iter().filter(|r| crate::audio_routing::owner::is_shared_host(&r.exe)).cloned().collect())
        .unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || report(retired)).await.map_err(|e| e.to_string())
}

fn report(retired: Vec<crate::audio_routing::AppOutputRule>) -> SelfReport {
    #[cfg(windows)]
    let r = win::report();
    #[cfg(not(windows))]
    let r = SelfReport::default();
    SelfReport { sound: sound(), streams: stream_notes(), retired_rules: retired, ..r }.finish()
}

/// Clears Windows' remembered per-app output and microphone on lastshot.exe
/// and on the runtime Lastshot's windows run on (the old rules left them
/// there). The user's own click; a test copy refuses.
#[tauri::command]
pub async fn reset_stale_routes() -> Result<ResetResult, String> {
    if test_copy() || crate::audio_routing::blocked() {
        return Err("A test copy never changes Windows' sound settings".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(win::reset_routes).await.map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    Ok(ResetResult::default())
}

#[cfg(test)]
mod tests;
