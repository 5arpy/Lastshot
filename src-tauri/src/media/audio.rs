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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
}

impl SourceHealth {
    pub const OFF: Self = Self { wanted: false, state: "off", device: None, scope: None, note: None };
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioHealth {
    pub pc: SourceHealth,
    pub mic: SourceHealth,
}

/// Written by the audio thread once a second; read by the engine's stats.
pub static HEALTH: parking_lot::RwLock<AudioHealth> =
    parking_lot::RwLock::new(AudioHealth { pc: SourceHealth::OFF, mic: SourceHealth::OFF });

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
    /// While silent: an app that plays on another output, and that output.
    pub elsewhere: Option<(String, String)>,
}

/// Seconds of PC-sound silence before the "plays elsewhere" check runs.
pub const SILENT_CHECK_SECS: u32 = 10;

fn app_name(exe: &str) -> String {
    let e = exe.trim();
    let base = e.strip_suffix(".exe").or_else(|| e.strip_suffix(".EXE")).unwrap_or(e);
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
    let mut h = SourceHealth { wanted: f.wanted, state: "ok", device: f.device.clone(), scope: f.scope.clone(), note: None };
    if !f.wanted {
        return (SourceHealth::OFF, mark::OFF);
    }
    let what = if pc { "PC sound" } else { "Mic" };
    if let Some(app) = &f.waiting_for {
        h.state = "waiting";
        h.note = Some(format!("Waiting for {}: you record only its sound, and it isn't running.", app_name(app)));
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
    if pc && f.silent_secs >= SILENT_CHECK_SECS {
        if let Some((app, dev)) = &f.elsewhere {
            h.state = "silent";
            h.note = Some(format!(
                "No PC sound for {} s: {} plays on {}, and Lastshot records {}. Make that the Windows default, or send {} to it on the Audio page.",
                f.silent_secs,
                app_name(app),
                dev,
                f.device.as_deref().unwrap_or("the Windows default output"),
                app_name(app),
            ));
            return (h, mark::OK);
        }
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
            *HEALTH.write() = AudioHealth { pc: starting(system), mic: starting(mic) };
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
        *HEALTH.write() = AudioHealth { pc: SourceHealth::OFF, mic: SourceHealth::OFF };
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
        /// Per-app sound: the process this stream follows (0 = none, i.e.
        /// plain loopback). Re-checked every second so the stream follows
        /// the app when it restarts or starts after the recording.
        pub(super) target_pid: u32,
        /// The output device this loopback listens to ("" for per-app sound
        /// and microphones). Checked against Windows' default every second.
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

    /// The pid per-app sound should follow right now (0 = none).
    pub(super) fn wanted_pid() -> u32 {
        use super::super::procaudio::{self, AppAudio};
        match &*super::APP_AUDIO.read() {
            AppAudio::All => 0,
            AppAudio::Only { exe } | AppAudio::Except { exe } => procaudio::pids_of(exe).first().copied().unwrap_or(0),
        }
    }

    pub(super) unsafe fn open_endpoint(loopback: bool, device_id: Option<&str>) -> windows::core::Result<Endpoint> {
        if loopback {
            use super::super::procaudio::{self, AppAudio};
            let mode = super::APP_AUDIO.read().clone();
            let target = match &mode {
                AppAudio::All => None,
                AppAudio::Only { exe } => Some((exe.clone(), true)),
                AppAudio::Except { exe } => Some((exe.clone(), false)),
            };
            if let Some((exe, include)) = target {
                match procaudio::pids_of(&exe).first() {
                    Some(&pid) => {
                        let (client, capture) = procaudio::open(pid, include)?;
                        return Ok(Endpoint {
                            client,
                            capture,
                            channels: 2,
                            rate: 48_000,
                            float: true,
                            bits: 32,
                            resample_phase: 0.0,
                            temp_stereo: Vec::new(),
                            target_pid: pid,
                            device_id: String::new(),
                            name: String::new(),
                            volume: None,
                        });
                    }
                    // "Only <app>" while the app is not running: no sound
                    // yet (the audio thread retries and picks it up).
                    None if include => {
                        return Err(windows::core::Error::new(
                            windows::core::HRESULT(0x8007_0490u32 as i32),
                            format!("{exe} is not running"),
                        ));
                    }
                    // "Everything except <app>" with the app closed: everything.
                    None => {}
                }
            }
        }
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let device = if loopback {
            enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?
        } else if let Some(id) = device_id.filter(|s| !s.is_empty() && *s != "default") {
            // The mic the user picked, and only that one. It used to fall
            // back to Windows' default mic without a word when the picked
            // one was gone, so a clip could carry the room through a laptop
            // or webcam mic the user never chose. Now the clip and Settings
            // say the picked mic is missing; Windows' default is one click away.
            let hstring = windows::core::HSTRING::from(id);
            let d = enumerator.GetDevice(&hstring)?;
            if d.GetState().map(|s| s != DEVICE_STATE_ACTIVE).unwrap_or(true) {
                return Err(windows::core::Error::new(windows::core::HRESULT(0x8889_0004u32 as i32), "not connected"));
            }
            d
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
        // Kept for both: the run loop follows Windows' default output, and a
        // mic left on "Windows default" follows the default mic (a headset
        // that becomes the default must not leave clips on the old mic).
        let device_id = if loopback {
            // Said once per device, so a clip without sound can be traced
            // to the device that was listened to.
            log::info!("[lastshot::audio] system sound from \"{name}\" (Windows' default output)");
            id.unwrap_or_default()
        } else {
            log::info!("[lastshot::audio] microphone \"{name}\"");
            id.unwrap_or_default()
        };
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

        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            flags,
            20_0000, // 20 ms buffer in 100 ns units
            0,
            mix,
            None,
        )?;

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
            target_pid: 0,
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

    /// While PC sound is silent: an app that plays on another output than
    /// the one Lastshot records, with that output's name. Read only; runs
    /// on its own short thread (it walks every device's sessions), never on
    /// the audio thread.
    fn probe_elsewhere(listened: String, slot: Arc<Mutex<Option<(String, String)>>>, busy: Arc<AtomicBool>) {
        let busy_c = Arc::clone(&busy);
        let spawned = std::thread::Builder::new().name("lastshot-audio-probe".into()).spawn(move || {
            let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            let me = std::process::id();
            let found = crate::audio_guard::win::sessions(true)
                .into_iter()
                .filter(|s| s.render && s.pid != me && !s.mute && s.peak > 0.001 && !s.device_id.is_empty() && s.device_id != listened)
                .max_by(|a, b| a.peak.total_cmp(&b.peak))
                .map(|s| {
                    let dev = crate::audio_routing::endpoints::list_endpoints(true)
                        .into_iter()
                        .find(|e| e.id == s.device_id)
                        .map(|e| e.name)
                        .unwrap_or_else(|| "another output".into());
                    (s.exe, dev)
                });
            *slot.lock() = found;
            busy_c.store(false, Ordering::Release);
            unsafe { CoUninitialize() };
        });
        if spawned.is_err() {
            busy.store(false, Ordering::Release);
        }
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

    unsafe fn drain_endpoint(ep: &mut Endpoint, out: &mut Vec<f32>, qpc_first: &mut Option<i64>) -> bool {
        loop {
            let packet = match ep.capture.GetNextPacketSize() {
                Ok(p) => p,
                Err(e) => {
                    log::warn!("[lastshot::audio] GetNextPacketSize failed (device may be reset/disconnected): {e}");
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
                log::warn!("[lastshot::audio] GetBuffer failed: {e}");
                return false;
            }
            if qpc_first.is_none() && qpc != 0 {
                *qpc_first = Some(qpc as i64);
            }

            let silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0;
            let n = frames as usize * ep.channels as usize;
            let frames_channels = frames as usize * CHANNELS as usize;

            if ep.rate == SAMPLE_RATE {
                if silent || data.is_null() {
                    out.resize(out.len() + frames_channels, 0.0);
                } else if ep.float {
                    let src = std::slice::from_raw_parts(data as *const f32, n);
                    downmix(src, ep.channels, out);
                } else if ep.bits == 16 {
                    let src = std::slice::from_raw_parts(data as *const i16, n);
                    let tmp: Vec<f32> = src.iter().map(|s| *s as f32 / 32768.0).collect();
                    downmix(&tmp, ep.channels, out);
                } else {
                    out.resize(out.len() + frames_channels, 0.0);
                }
            } else {
                ep.temp_stereo.clear();
                if silent || data.is_null() {
                    ep.temp_stereo.resize(frames_channels, 0.0);
                } else if ep.float {
                    let src = std::slice::from_raw_parts(data as *const f32, n);
                    downmix(src, ep.channels, &mut ep.temp_stereo);
                } else if ep.bits == 16 {
                    let src = std::slice::from_raw_parts(data as *const i16, n);
                    let tmp: Vec<f32> = src.iter().map(|s| *s as f32 / 32768.0).collect();
                    downmix(&tmp, ep.channels, &mut ep.temp_stereo);
                } else {
                    ep.temp_stereo.resize(frames_channels, 0.0);
                }
                resample_stereo(&ep.temp_stereo, ep.rate, SAMPLE_RATE, &mut ep.resample_phase, out);
            }
            let _ = ep.capture.ReleaseBuffer(frames);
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

    /// Opens an endpoint; on failure, the reason in plain words (logged once
    /// per new reason, not every second).
    unsafe fn open_reported(
        loopback: bool,
        device_id: Option<&str>,
        enumerator: Option<&IMMDeviceEnumerator>,
    ) -> Result<Endpoint, String> {
        let key = if loopback { "loopback" } else { "microphone" };
        match open_endpoint(loopback, device_id) {
            Ok(ep) => {
                super::warn_changed(key, None);
                Ok(ep)
            }
            Err(e) => {
                use crate::errors::{kind_of_hresult, tagged, Kind};
                let name = if loopback {
                    "The Windows default output".to_string()
                } else {
                    let n = mic_name(enumerator, device_id);
                    if n.is_empty() {
                        if device_id.is_some_and(|s| !s.is_empty() && s != "default") { "The microphone you picked".into() } else { "The default microphone".into() }
                    } else {
                        n
                    }
                };
                // The plain reason names the device (AU1); the kind gives the
                // app's fix button (EC1: a blocked mic offers the privacy page).
                let plain = plain_failure(loopback, code_of(&e), &name, &e.message());
                let kind = match kind_of_hresult(e.code().0 as u32) {
                    Some(Kind::AccessDenied) if !loopback => Kind::AccessDenied,
                    _ => Kind::DeviceLost,
                };
                let what = if loopback { "system audio loopback" } else { "microphone" };
                let msg = tagged(&format!("{plain} Lastshot keeps trying."), kind, &format!("{what} unavailable: {e}"));
                // Retried every second: one log line per change, not 3600 an hour.
                super::warn_changed(key, Some(&msg));
                Err(msg)
            }
        }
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
        unsafe {
            // Game Mode uses NORMAL priority and a 10 ms poll: the loop drains
            // up to ~340 ms of audio, so it does not need to outrank the game.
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
                *HEALTH.write() = AudioHealth { pc: failed(system), mic: failed(mic) };
                CoUninitialize();
                return;
            }

            let mut loopback: Option<Endpoint> = None;
            let mut microphone: Option<Endpoint> = None;
            let mut enumerator: Option<IMMDeviceEnumerator> = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok();
            // The loudest system sound and mic sample of the current second,
            // for the saved clip's own check (selfcheck.rs) and the health.
            let mut second_peak = 0.0f32;
            let mut mic_second_peak = 0.0f32;
            let mut second_started = clock.now_hns();
            // Why each source could not be opened (plain words), and the
            // last reason logged (so the log says each new reason once).
            let mut pc_failure: Option<String> = None;
            let mut mic_failure: Option<String> = None;
            let mut pc_silent_secs: u32 = 0;
            let elsewhere: Arc<Mutex<Option<(String, String)>>> = Arc::new(Mutex::new(None));
            let probe_busy = Arc::new(AtomicBool::new(false));
            let mut encode_errors: u32 = 0;
            // COM reads for the health, kept off the per-second path: the
            // Windows mic mute is read every 3 s, a missing mic's name once
            // per picked id (and again after 30 s).
            let mut mute_read: Option<(std::time::Instant, bool)> = None;
            let mut name_read: Option<(Option<String>, std::time::Instant, String)> = None;
            let mut limiter = crate::media::voice::Limiter::new();
            let mut encoder: Option<AacEncoder> = None;
            let mut aac_fails = 0u32;
            let mut aac_next = std::time::Instant::now();
            // First attempt right away (not after a second).
            let mut last_attempt = std::time::Instant::now() - std::time::Duration::from_secs(2);
            let mut current_mic_id = mic_device.read().clone();

            // AAC-LC frames are 1024 samples per channel; feed the MFT in exact multiples.
            const FRAME_SAMPLES: usize = 1024 * CHANNELS as usize;
            let frame_duration_hns: i64 = (1024 * HNS_PER_SECOND) / SAMPLE_RATE as i64;

            let mut sys_pending: Vec<f32> = Vec::with_capacity(FRAME_SAMPLES * 8);
            let mut mic_pending: Vec<f32> = Vec::with_capacity(FRAME_SAMPLES * 8);
            let mut mixed_pending: Vec<f32> = Vec::with_capacity(FRAME_SAMPLES * 8);
            let mut pcm = Vec::<i16>::with_capacity(FRAME_SAMPLES);
            let mut mono_pcm = Vec::<i16>::with_capacity(FRAME_SAMPLES / 2);
            let mut qpc_first: Option<i64> = None;
            let mut voice = crate::media::voice::VoiceChain::new();

            // Audio PTS matches clock time directly.
            let mut next_pts = clock.now_hns();

            // Test copies: a made-up sound instead of the PC's audio (see
            // `recorder::synthetic_source`): a quiet 440 Hz tone with a 1 kHz
            // beep in the first tenth of every second of the engine clock,
            // where the test picture flashes.
            let synth = crate::media::recorder::synthetic_source();
            let synth_t0 = clock.now_hns();
            let mut synth_done: i64 = 0;

            while !stop.load(Ordering::Acquire) {
                // If the selected microphone device changes live, switch immediately.
                let requested_mic_id = mic_device.read().clone();
                if requested_mic_id != current_mic_id {
                    current_mic_id = requested_mic_id;
                    if let Some(ep) = microphone.take() {
                        let _ = ep.client.Stop();
                    }
                    last_attempt = std::time::Instant::now() - std::time::Duration::from_secs(2);
                }

                // (Re)open endpoints every second if closed or invalidated.
                if last_attempt.elapsed() >= std::time::Duration::from_secs(1) {
                    last_attempt = std::time::Instant::now();
                    AUDIO_AT.set("opening the sound devices");
                    // Per-app sound: the app (re)started or closed -> reopen
                    // so the stream follows it (or stops leaking it).
                    if !matches!(*super::APP_AUDIO.read(), super::super::procaudio::AppAudio::All) {
                        if let Some(ep) = loopback.as_ref() {
                            if wanted_pid() != ep.target_pid {
                                let _ = ep.client.Stop();
                                loopback = None;
                            }
                        }
                    }
                    // The default output device changed (headphones plugged
                    // in, a switch in the sound menu, Voicemeeter): listen to
                    // the new one, or the clip stays silent while the game
                    // plays on it.
                    if let Some(ep) = loopback.as_ref() {
                        if ep.target_pid == 0 && !ep.device_id.is_empty() {
                            if enumerator.is_none() {
                                enumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok();
                            }
                            let now_default = enumerator.as_ref().and_then(|e| default_render_id(e));
                            if now_default.is_some_and(|d| d != ep.device_id) {
                                log::info!("[lastshot::audio] Windows' default output device changed; following it");
                                let _ = ep.client.Stop();
                                loopback = None;
                            }
                        }
                    }
                    // A mic left on "Windows default" follows the default mic.
                    let follows_default = current_mic_id.as_deref().map_or(true, |s| s.is_empty() || s == "default");
                    if let Some(ep) = microphone.as_ref().filter(|ep| follows_default && !ep.device_id.is_empty()) {
                        let now_default = enumerator.as_ref().and_then(|e| default_capture_id(e));
                        if now_default.is_some_and(|d| d != ep.device_id) {
                            log::info!("[lastshot::audio] Windows' default microphone changed; following it");
                            let _ = ep.client.Stop();
                            microphone = None;
                            name_read = None;
                            mute_read = None;
                        }
                    }
                    // "Only <app>" while the app is not running: nothing to
                    // open yet; the health says "waiting", not "failed".
                    let waiting = matches!(&*super::APP_AUDIO.read(), super::super::procaudio::AppAudio::Only { .. }) && wanted_pid() == 0;
                    if system && loopback.is_none() && !synth && !waiting {
                        match open_reported(true, None, enumerator.as_ref()) {
                            Ok(ep) => {
                                loopback = Some(ep);
                                pc_failure = None;
                            }
                            Err(why) => pc_failure = Some(why),
                        }
                    }
                    if mic && microphone.is_none() && !synth {
                        match open_reported(false, current_mic_id.as_deref(), enumerator.as_ref()) {
                            Ok(ep) => {
                                microphone = Some(ep);
                                mic_failure = None;
                            }
                            Err(why) => mic_failure = Some(why),
                        }
                    }
                    // The encoder runs whenever sound is wanted, even before a
                    // device opens (it then writes silence): recordings always
                    // get a sound track that starts with the video.
                    // A missing encoder does not come back by itself: after a
                    // few tries it is retried every 10 s, then every minute.
                    if encoder.is_none() && (system || mic) && std::time::Instant::now() >= aac_next {
                        match AacEncoder::new() {
                            Ok(e) => {
                                encoder = Some(e);
                                aac_fails = 0;
                                super::warn_changed("aac", None);
                                pc_failure = None;
                                mic_failure = None;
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
                                pc_failure = Some(msg.clone());
                                mic_failure = Some(msg);
                            }
                        }
                    }
                }

                AUDIO_AT.set("capturing sound");
                if loopback.is_none() && microphone.is_none() && encoder.is_none() {
                    // Nothing captured yet (device busy). Keep next_pts tracking live wall-clock
                    // so when devices arrive, audio does not start at t=0.
                    next_pts = clock.now_hns();
                    std::thread::sleep(std::time::Duration::from_millis(poll_ms));
                    continue;
                }

                let sys_start_idx = sys_pending.len();
                if let Some(ep) = loopback.as_mut() {
                    if !drain_endpoint(ep, &mut sys_pending, &mut qpc_first) {
                        loopback = None;
                    }
                }
                let mic_start_idx = mic_pending.len();
                if let Some(ep) = microphone.as_mut() {
                    if !drain_endpoint(ep, &mut mic_pending, &mut qpc_first) {
                        microphone = None;
                    }
                }
                if synth {
                    let due = (clock.now_hns() - synth_t0) * SAMPLE_RATE as i64 / HNS_PER_SECOND;
                    let out = if system { &mut sys_pending } else { &mut mic_pending };
                    while synth_done < due {
                        let t_hns = synth_t0 + synth_done * HNS_PER_SECOND / SAMPLE_RATE as i64;
                        let t = synth_done as f32 / SAMPLE_RATE as f32;
                        let beep = t_hns.rem_euclid(HNS_PER_SECOND) < HNS_PER_SECOND / 10;
                        let v = if beep {
                            0.5 * (std::f32::consts::TAU * 1000.0 * t).sin()
                        } else {
                            0.05 * (std::f32::consts::TAU * 440.0 * t).sin()
                        };
                        out.push(v);
                        out.push(v);
                        synth_done += 1;
                    }
                }

                // Apply live volume gains to newly drained samples. A plain
                // gain, no clamp: the limiter on the mix keeps the ceiling.
                let game_permille = game_gain.load(Ordering::Acquire);
                let mic_permille = mic_gain.load(Ordering::Acquire);
                let gg = game_permille as f32 * 0.001;
                let mg = mic_permille as f32 * 0.001;
                if gg != 1.0 && sys_pending.len() > sys_start_idx {
                    for s in sys_pending.iter_mut().skip(sys_start_idx) {
                        *s *= gg;
                    }
                }
                if mg != 1.0 && mic_pending.len() > mic_start_idx {
                    for s in mic_pending.iter_mut().skip(mic_start_idx) {
                        *s *= mg;
                    }
                }
                if mic_pending.len() > mic_start_idx {
                    if crate::media::voice::clean_voice() {
                        voice.process(&mut mic_pending[mic_start_idx..]);
                    }
                    crate::media::voice::meter_mic(&mic_pending[mic_start_idx..]);
                    for s in &mic_pending[mic_start_idx..] {
                        mic_second_peak = mic_second_peak.max(s.abs());
                    }
                }
                if sys_pending.len() > sys_start_idx {
                    crate::media::voice::meter_game(&sys_pending[sys_start_idx..]);
                    for s in &sys_pending[sys_start_idx..] {
                        second_peak = second_peak.max(s.abs());
                    }
                }
                {
                    let now = clock.now_hns();
                    if now - second_started >= HNS_PER_SECOND {
                        // What each source did this second: the health
                        // (Settings, Home) and the clip's own check. A
                        // second without the device open counts as silent
                        // and missing: that is what the clip holds.
                        use crate::media::selfcheck::SILENT_PEAK;
                        let pc_open = (loopback.is_some() || (synth && system)) && encoder.is_some();
                        let mic_open = (microphone.is_some() || (synth && mic)) && encoder.is_some();
                        if pc_open && second_peak < SILENT_PEAK {
                            pc_silent_secs = pc_silent_secs.saturating_add(1);
                        } else {
                            pc_silent_secs = 0;
                            *elsewhere.lock() = None;
                        }
                        // Silent for a while: is the sound playing elsewhere?
                        // Checked at 10 s, then every 15 s (all-apps mode only;
                        // per-app sound has no device to compare).
                        let listened = loopback.as_ref().filter(|ep| ep.target_pid == 0).map(|ep| ep.device_id.clone());
                        if let Some(listened) = listened.filter(|_| pc_silent_secs >= SILENT_CHECK_SECS && (pc_silent_secs - SILENT_CHECK_SECS) % 15 == 0) {
                            if !probe_busy.swap(true, Ordering::AcqRel) {
                                probe_elsewhere(listened, Arc::clone(&elsewhere), Arc::clone(&probe_busy));
                            }
                        }
                        let scope = match &*super::APP_AUDIO.read() {
                            super::super::procaudio::AppAudio::All => None,
                            super::super::procaudio::AppAudio::Only { exe } => Some(format!("Only {}", app_name(exe))),
                            super::super::procaudio::AppAudio::Except { exe } => Some(format!("Everything except {}", app_name(exe))),
                        };
                        let waiting_for = match &*super::APP_AUDIO.read() {
                            super::super::procaudio::AppAudio::Only { exe } if loopback.is_none() && wanted_pid() == 0 => Some(exe.clone()),
                            _ => None,
                        };
                        let enc_failure = (encode_errors > 0).then(|| format!("Windows' sound encoder failed {encode_errors} times in the last second; this part of the clip has no sound."));
                        let pc_facts = Facts {
                            wanted: system,
                            open: pc_open && encode_errors == 0,
                            device: loopback.as_ref().map(|ep| ep.name.clone()).filter(|n| !n.is_empty()),
                            scope,
                            failure: enc_failure.clone().or_else(|| pc_failure.as_deref().map(|f| crate::errors::plain(f).to_string())),
                            waiting_for,
                            gain: game_permille,
                            silent_secs: pc_silent_secs,
                            elsewhere: elsewhere.lock().clone(),
                            ..Default::default()
                        };
                        let windows_muted = match microphone.as_ref().and_then(|ep| ep.volume.as_ref()) {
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
                        let mic_device = match microphone.as_ref() {
                            Some(ep) => Some(ep.name.clone()),
                            None if mic => {
                                let fresh = name_read.as_ref().is_some_and(|(id, at, _)| *id == current_mic_id && at.elapsed() < std::time::Duration::from_secs(30));
                                if !fresh {
                                    name_read = Some((current_mic_id.clone(), std::time::Instant::now(), mic_name(enumerator.as_ref(), current_mic_id.as_deref())));
                                }
                                name_read.as_ref().map(|n| n.2.clone()).filter(|n| !n.is_empty())
                            }
                            None => None,
                        };
                        let mic_facts = Facts {
                            wanted: mic,
                            open: mic_open && encode_errors == 0,
                            device: mic_device,
                            failure: enc_failure.or_else(|| mic_failure.as_deref().map(|f| crate::errors::plain(f).to_string())),
                            gain: mic_permille,
                            muted_in_clips: crate::media::voice::mic_muted_in_clips(),
                            windows_muted,
                            ..Default::default()
                        };
                        let (pc_h, pc_mark) = judge(true, &pc_facts);
                        let (mic_h, mic_mark) = judge(false, &mic_facts);
                        for (pc, h, m) in [(true, &pc_h, pc_mark), (false, &mic_h, mic_mark)] {
                            if m == crate::media::selfcheck::mark::MISSING {
                                if let Some(n) = &h.note {
                                    crate::media::selfcheck::note_reason(pc, n);
                                }
                            }
                        }
                        let h = AudioHealth { pc: pc_h, mic: mic_h };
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

                // Mix available samples into mixed_pending, through the
                // limiter (a plain sum: no -3 dB pad, so the game is exactly
                // as loud in a clip with the mic on as without it).
                // - If one source has samples but the other is silent/empty, pad the silent one
                //   with silence so neither the game audio nor the mic is EVER starved or dropped!
                let mixed_start = mixed_pending.len();
                if system && mic {
                    let common = sys_pending.len().min(mic_pending.len());
                    crate::media::voice::mix_into(&mut limiter, &sys_pending[..common], &mic_pending[..common], &mut mixed_pending);
                    sys_pending.drain(..common);
                    mic_pending.drain(..common);

                    // If mic has excess samples (e.g. game is quiet / loopback gave 0 packets):
                    // Mix mic over silence so the mic is never dropped!
                    if sys_pending.is_empty() && mic_pending.len() >= FRAME_SAMPLES {
                        let take = (mic_pending.len() / FRAME_SAMPLES) * FRAME_SAMPLES;
                        limiter.push_all(&mic_pending[..take], &mut mixed_pending);
                        mic_pending.drain(..take);
                    }
                    // If system has excess samples (e.g. user is not speaking into mic):
                    if mic_pending.is_empty() && sys_pending.len() >= FRAME_SAMPLES {
                        let take = (sys_pending.len() / FRAME_SAMPLES) * FRAME_SAMPLES;
                        limiter.push_all(&sys_pending[..take], &mut mixed_pending);
                        sys_pending.drain(..take);
                    }
                } else if system {
                    limiter.push_all(&sys_pending, &mut mixed_pending);
                    sys_pending.clear();
                } else if mic {
                    limiter.push_all(&mic_pending, &mut mixed_pending);
                    mic_pending.clear();
                }

                let now_hns = clock.now_hns();

                // If elapsed time has outpaced audio samples (e.g. the game is silent so
                // loopback produced 0 packets, and nobody is speaking into the mic):
                // Inject silence so audio PTS NEVER freezes and stays in sync with video!
                // The silence goes through the limiter too, so the order of
                // what is in its look-ahead is kept.
                if now_hns > next_pts + frame_duration_hns && mixed_pending.len() < FRAME_SAMPLES {
                    // Detect massive sleep/wake jump (> 2 seconds behind):
                    if now_hns - next_pts > HNS_PER_SECOND * 2 {
                        next_pts = now_hns;
                        mixed_pending.clear();
                        limiter.reset();
                    } else {
                        let silence = [0.0f32; FRAME_SAMPLES];
                        let mut guard = 0;
                        while now_hns > next_pts + frame_duration_hns && mixed_pending.len() < FRAME_SAMPLES * 4 && guard < 8 {
                            limiter.push_all(&silence, &mut mixed_pending);
                            guard += 1;
                        }
                    }
                }
                if mixed_pending.len() > mixed_start {
                    crate::media::voice::meter_clip(&mixed_pending[mixed_start.min(mixed_pending.len())..]);
                }

                // Cap the queues so runaway buffers cannot grow indefinitely
                if sys_pending.len() > FRAME_SAMPLES * 16 {
                    sys_pending.drain(..sys_pending.len() - FRAME_SAMPLES * 16);
                }
                if mic_pending.len() > FRAME_SAMPLES * 16 {
                    mic_pending.drain(..mic_pending.len() - FRAME_SAMPLES * 16);
                }
                if mixed_pending.len() > FRAME_SAMPLES * 32 {
                    mixed_pending.drain(..mixed_pending.len() - FRAME_SAMPLES * 32);
                }

                let Some(enc) = encoder.as_ref() else {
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

                    let pts = next_pts;
                    next_pts += frame_duration_hns;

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
                    let r = enc.encode(to_encode, pts, |payload, t, d| {
                        let pkt = EncodedPacket {
                            track: TrackKind::Audio,
                            data: Arc::from(payload),
                            pts_hns: t,
                            duration_hns: d,
                            keyframe: true,
                            generation: gen,
                        };
                        crate::media::tap::emit(crate::media::tap::Source::Audio, &pkt);
                        if !gated {
                            ring_ref.lock().push(pkt);
                        }
                    });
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
            if let Some(ep) = loopback.as_ref() {
                let _ = ep.client.Stop();
            }
            if let Some(ep) = microphone.as_ref() {
                let _ = ep.client.Stop();
            }
            AUDIO_AT.set("closing the sound encoder and devices");
            // Release every COM object before COM goes: after the last
            // CoUninitialize the AAC encoder's DLL can be unloaded, and
            // releasing it then crashes the app (seen in engine restarts).
            drop(encoder);
            drop(loopback);
            drop(microphone);
            drop(enumerator);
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
            *HEALTH.write() = AudioHealth { pc: sim(_system), mic: sim(_mic) };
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
                    generation: generation.load(Ordering::Acquire),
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
        assert!(n.contains("Valorant plays on Arctis") && n.contains("records Speakers"), "{n}");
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
        };
        assert_eq!(error_line(&h).as_deref(), Some("Microphone: Arctis Mic is not connected."));
        assert_eq!(error_line(&AudioHealth { pc: SourceHealth::OFF, mic: SourceHealth::OFF }), None);
    }
}
