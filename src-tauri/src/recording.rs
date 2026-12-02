//! Screen recording (start / pause / stop, as long as you like) and the small
//! on-screen control bar. The bar is excluded from screen capture, so it never
//! shows up in recordings, replays or screenshots.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::{AppState, EVT_BUFFER_STATE, EVT_ERROR};
use crate::media::library::ClipMetadata;
use crate::media::recorder::RecordingStatus;

pub const EVT_RECORDING: &str = "lastshot://recording";
/// `{ message, level: "info" | "warning" }`: shown as a toast.
pub const EVT_NOTICE: &str = "lastshot://notice";
/// `{ path, progress }` while a file is repaired / converted.
pub const EVT_REPAIR_PROGRESS: &str = "lastshot://repair-progress";
pub const BAR_LABEL: &str = "bar";

// The mic's mute in clips lives in media::voice (the audio thread and an
// engine restart read it there).
/// The picked area of the running recording (None = whole screen).
static AREA: parking_lot::Mutex<Option<Area>> = parking_lot::Mutex::new(None);
/// Moments marked during the running recording (seconds).
static MARKERS: parking_lot::Mutex<Vec<f32>> = parking_lot::Mutex::new(Vec::new());
/// 0-1 while a finished area recording is being cropped.
static FINISHING: parking_lot::Mutex<Option<f32>> = parking_lot::Mutex::new(None);
/// The user hid the bar; it stays away until the next recording starts.
static BAR_HIDDEN: AtomicBool = AtomicBool::new(false);
/// The user asked for the bar (Home / tray) even though the setting is off.
static BAR_WANTED: AtomicBool = AtomicBool::new(false);
static BAR_OPEN: AtomicBool = AtomicBool::new(false);
/// Draw on screen was opened from the bar (it closes with the recording).
static DRAWING: AtomicBool = AtomicBool::new(false);
/// What is happening after stop: "Saving the recording" / "Cutting to the area".
static FINISH_LABEL: parking_lot::Mutex<Option<&'static str>> = parking_lot::Mutex::new(None);
/// The recording that was just saved: shown on the bar for a while with
/// Copy / Open / Show in folder, so a stop never ends in silence (the main
/// window is usually hidden while recording).
static SAVED: parking_lot::Mutex<Option<Saved>> = parking_lot::Mutex::new(None);
/// Bumped whenever the card is set, kept or dismissed (ends older timers).
static SAVED_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// How long the card stays without the mouse on it.
const SAVED_SECONDS: u64 = 12;

/// What the bar shows about the recording that was just saved.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub path: String,
    pub file_name: String,
    pub seconds: f32,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
}

/// Shows the saved card and takes it away again after a while.
fn show_saved(app: &AppHandle, clip: &ClipMetadata) {
    *SAVED.lock() = Some(Saved {
        path: clip.path.clone(),
        file_name: clip.file_name.clone(),
        seconds: clip.duration_seconds,
        bytes: clip.size_bytes,
        width: clip.width,
        height: clip.height,
    });
    end_saved_later(app, SAVED_SECONDS);
}

fn end_saved_later(app: &AppHandle, secs: u64) {
    let gen = SAVED_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
        if SAVED_GEN.load(Ordering::Acquire) == gen && SAVED.lock().take().is_some() {
            sync_bar(&h);
            emit_state(&h);
        }
    });
}

/// The mouse is on the saved card (stay), or left it (go after a while).
#[tauri::command]
pub fn keep_saved_card(app: AppHandle, hold: bool) {
    if SAVED.lock().is_none() {
        return;
    }
    if hold {
        SAVED_GEN.fetch_add(1, Ordering::AcqRel);
    } else {
        end_saved_later(&app, 6);
    }
}

/// Closes the saved card now.
#[tauri::command]
pub fn dismiss_saved_card(app: AppHandle) {
    SAVED_GEN.fetch_add(1, Ordering::AcqRel);
    if SAVED.lock().take().is_some() {
        sync_bar(&app);
        emit_state(&app);
    }
}

/// Seconds left of the countdown before a recording starts.
static COUNTDOWN: parking_lot::Mutex<Option<u32>> = parking_lot::Mutex::new(None);
static COUNTDOWN_CANCEL: AtomicBool = AtomicBool::new(false);
/// A start is under way (countdown or engine start): a second press waits.
static STARTING: AtomicBool = AtomicBool::new(false);

/// Part of the screen a recording keeps.
#[derive(Clone, Debug)]
pub struct Area {
    /// The area as fractions of the engine's screen: only used when the
    /// live cut cannot run and the file is cut after the stop instead.
    /// None when that stand-in is not possible (another screen).
    pub crop: Option<crate::media::shrink::Crop>,
    /// "1280×720"
    pub label: String,
    /// The area on the desktop (x, y, w, h in pixels): where the frame and
    /// the bar go.
    pub desk: (i32, i32, i32, i32),
    /// The live cut: the area in its screen's pixels. None once the file
    /// has to be cut after the stop.
    pub live: Option<crate::media::recorder::AreaSpec>,
    /// Draw the frame around it (not for a whole screen).
    pub frame: bool,
}
/// Serialises start/stop so a double hotkey press cannot race.
pub(crate) static BUSY: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
/// The longest anyone waits for BUSY. Every holder is bounded (a stop gives
/// up on a dead drive after `REC_STOP_WAIT`), so this is never reached in
/// normal use; it only keeps a caller from hanging behind a stuck one.
pub(crate) const BUSY_WAIT: std::time::Duration = std::time::Duration::from_secs(20);
/// What a start or a source change says when the recorder stays busy.
const BUSY_MSG: &str = "The recorder is still finishing the last recording. Try again in a moment.";
/// A settings change needs the engine restarted. Whoever takes BUSY first
/// does it (the restart task, or a recording that starts right away), so a
/// recording never runs on the old engine and is never cut off by the restart.
static RESTART_PENDING: AtomicBool = AtomicBool::new(false);

/// What Apply answers while a screen recording runs.
pub const APPLIES_AFTER_RECORDING: &str = "Applies when the recording stops: the recording keeps running with the old settings.";

/// The engine restarts with the current settings as soon as the running
/// recording stops (`stop` checks it).
pub(crate) fn restart_when_recording_stops() {
    RESTART_PENDING.store(true, Ordering::Release);
}

/// Restarts the running engine with the current settings, in the background
/// but ordered with recording start/stop.
pub(crate) fn restart_engine_soon(app: &AppHandle) {
    RESTART_PENDING.store(true, Ordering::Release);
    let h = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Never blocked for good behind a stuck stop; a recording start that
        // comes first applies the settings itself (RESTART_PENDING).
        let mut guard = None;
        for _ in 0..3 {
            guard = BUSY.try_lock_for(BUSY_WAIT);
            if guard.is_some() || !RESTART_PENDING.load(Ordering::Acquire) {
                break;
            }
        }
        let Some(_guard) = guard else {
            if RESTART_PENDING.load(Ordering::Acquire) {
                log::warn!("[lastshot] restart with new settings: the recorder stayed busy; the next start or stop applies them");
            }
            return;
        };
        if !RESTART_PENDING.swap(false, Ordering::AcqRel) {
            return; // a recording start already did it
        }
        let state = h.state::<AppState>();
        let engine = Arc::clone(&state.engine);
        if !engine.is_running() {
            return;
        }
        if engine.recording_status().is_some() {
            // Never cut a recording off: applied when it stops.
            RESTART_PENDING.store(true, Ordering::Release);
            return;
        }
        let cfg = state.settings.read().to_recorder_config();
        // The replay keeps its history over the restart (B-24).
        if let Err(e) = engine.restart(cfg) {
            // R-044: said, not only logged. The replay is still wanted, so
            // the supervisor keeps trying (and says so if it gives up).
            log::warn!("[lastshot] restart with new settings: {e}");
            notice(
                &h,
                crate::errors::reword(&e.to_string(), |e| format!("Replay off: the recorder could not start with the new settings. {e} Lastshot keeps trying; if it stays off, change the setting back.")),
                "warning",
            );
        }
        let _ = h.emit(EVT_BUFFER_STATE, engine.stats());
    });
}

/// Everything the control bar and the Home page show.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BarState {
    pub recording: Option<RecordingStatus>,
    pub mic_muted: bool,
    pub mic_on: bool,
    pub replay_on: bool,
    pub hotkey_record: String,
    pub hotkey_pause: String,
    pub hotkey_save: String,
    pub hotkey_snip: String,
    /// Optional keys (empty = none) for Mark and the recording's mic mute.
    pub hotkey_mark: String,
    pub hotkey_rec_mic: String,
    /// The key that collapses the bar to a tiny button and back.
    pub hotkey_bars: String,
    /// Seconds left before a counted-down recording starts.
    pub countdown: Option<u32>,
    /// Size of the recorded area ("1280×720"), None for the whole screen.
    pub area: Option<String>,
    /// The bar sits at the recorded area (its short layout).
    pub at_area: bool,
    /// The recording that was just saved (the bar offers Copy / Open / Folder).
    pub saved: Option<Saved>,
    /// How many moments were marked so far.
    pub markers: usize,
    /// Marks of the live replay still inside its buffer.
    pub replay_marks: usize,
    /// Size of the recording file so far, bytes.
    pub bytes: u64,
    /// 0-1 while a stopped recording is being finished (saved / cut to the area).
    pub finishing: Option<f32>,
    /// What the finishing step is, for the bar and the notice in the window.
    pub finishing_label: Option<String>,
    /// The bar window is open.
    pub bar_open: bool,
    /// Draw on screen is open over the recorded screen.
    pub drawing: bool,
    /// The recorded area can be moved by dragging its frame (false = locked,
    /// or nothing to move: a whole screen, or a cut made after the stop).
    pub area_movable: bool,
    pub area_locked: bool,
}

fn bar_state(state: &AppState) -> BarState {
    let s = state.settings.read();
    let recording = state.engine.recording_status();
    let bytes = recording.as_ref().map(|r| r.bytes).unwrap_or(0);
    // One look at the area. A lock taken inside the struct below lives to
    // its end, so a second one there would wait for itself forever.
    let (area_label, area_live) = {
        let a = AREA.lock();
        (a.as_ref().map(|a| a.label.clone()), a.as_ref().is_some_and(|a| a.live.is_some() && a.frame))
    };
    BarState {
        area: recording.as_ref().and(area_label),
        at_area: BAR_AT.lock().is_some(),
        saved: if recording.is_none() { SAVED.lock().clone() } else { None },
        markers: if recording.is_some() { MARKERS.lock().len() } else { 0 },
        replay_marks: crate::marks::live_count(state.settings.read().buffer_seconds as f32, state.engine.mark_clock_hns()),
        bytes,
        finishing: *FINISHING.lock(),
        finishing_label: FINISH_LABEL.lock().map(str::to_string),
        bar_open: BAR_OPEN.load(Ordering::Relaxed),
        drawing: DRAWING.load(Ordering::Relaxed) && crate::present::is_open(),
        area_movable: recording.is_some() && area_live,
        area_locked: crate::area_frame::locked(),
        recording,
        mic_muted: crate::media::voice::mic_muted_in_clips(),
        mic_on: s.capture_microphone,
        replay_on: state.engine.is_running(),
        hotkey_record: s.hotkey_record.clone(),
        hotkey_pause: s.hotkey_pause.clone(),
        hotkey_save: s.hotkey_save.clone(),
        hotkey_snip: s.hotkey_snip.clone(),
        hotkey_mark: s.hotkey_mark.clone(),
        hotkey_rec_mic: s.hotkey_rec_mic.clone(),
        hotkey_bars: s.snip_keys.bars.clone(),
        countdown: *COUNTDOWN.lock(),
    }
}

pub fn emit_state(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        let _ = app.emit(EVT_RECORDING, bar_state(&state));
    }
}

/// Starts recording the whole screen, turning the capture engine on first if needed.
pub async fn start(app: &AppHandle) -> Result<RecordingStatus, String> {
    start_with(app, None).await
}

/// Makes `source` what the engine captures (saved in Settings), restarting
/// a running engine with it. The replay keeps its history (the old source's
/// part is saved as its own clip by a Save right after).
pub async fn set_source(app: &AppHandle, source: crate::media::CaptureSource) -> Result<(), String> {
    let state = app.state::<AppState>();
    if state.settings.read().capture_source == source {
        return Ok(());
    }
    if state.engine.recording_status().is_some() {
        return Err("Stop the recording before changing what to record.".into());
    }
    let cfg = {
        let mut s = state.settings.write();
        s.capture_source = source;
        let _ = s.save();
        s.to_recorder_config()
    };
    let engine = Arc::clone(&state.engine);
    if engine.is_running() {
        let h = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let Some(_guard) = BUSY.try_lock_for(BUSY_WAIT) else {
                return Err(BUSY_MSG.to_string());
            };
            RESTART_PENDING.store(false, Ordering::Release);
            // The replay of the old source stays saveable as its own clip.
            let r = engine.restart(cfg).map(|_| ()).map_err(|e| e.to_string());
            let _ = h.emit(EVT_BUFFER_STATE, engine.stats());
            r
        })
        .await
        .map_err(|e| format!("engine task failed: {e}"))??;
    }
    let _ = app.emit("lastshot://settings-changed", ());
    Ok(())
}

/// Records `source` (full screen or one window / app).
pub async fn start_source(app: &AppHandle, source: crate::media::CaptureSource) -> Result<RecordingStatus, String> {
    set_source(app, source).await?;
    start_with(app, None).await
}

/// Starts recording; with `area`, only that part of the screen is kept.
/// With a countdown set, it starts when the countdown ends (a second press
/// or Cancel stops the countdown).
pub async fn start_with(app: &AppHandle, area: Option<Area>) -> Result<RecordingStatus, String> {
    if STARTING.swap(true, Ordering::AcqRel) {
        return Err("A recording is already starting.".into());
    }
    // The frame and the bar are at the area from the first moment (through
    // the countdown too), so it is clear what will be recorded.
    if let Some(a) = area.as_ref() {
        *AREA.lock() = Some(a.clone());
        if a.frame {
            crate::area_frame::show(app, a.desk);
        }
        sync_bar(app);
    }
    let r = start_inner(app, area).await;
    if r.is_err() && AREA.lock().take().is_some() {
        crate::area_frame::hide(app);
    }
    STARTING.store(false, Ordering::Release);
    if COUNTDOWN.lock().take().is_some() {
        sync_bar(app);
    }
    emit_state(app);
    r
}

async fn start_inner(app: &AppHandle, area: Option<Area>) -> Result<RecordingStatus, String> {
    let state = app.state::<AppState>();
    let mut area = area;
    if state.engine.recording_status().is_some() {
        return Err("Already recording".into());
    }
    // No room on the drive: say so now, not after a countdown and a
    // recording that stops at once.
    {
        let (reserve, dir) = {
            let s = state.settings.read();
            let rec = s.recording_dir.trim().to_string();
            (s.record_options().reserve_bytes, if rec.is_empty() { state.output_dir() } else { PathBuf::from(rec) })
        };
        let _ = std::fs::create_dir_all(&dir);
        let free = crate::media::recorder::free_space_within(&dir, std::time::Duration::from_secs(2));
        if let Some(free) = free.filter(|&f| reserve > 0 && f <= reserve) {
            use crate::media::recorder::gb;
            return Err(format!(
                "Not enough free space: the drive has {} free and Lastshot keeps {} free. Free some space, or keep less free in Settings › Screen recording.",
                gb(free),
                gb(reserve)
            ));
        }
    }
    let countdown = state.settings.read().record_countdown.min(60);
    if countdown > 0 {
        let screen = countdown_screen(app, area.as_ref());
        run_countdown(app, countdown, screen).await?;
    }
    let engine = Arc::clone(&state.engine);
    let out = state.output_dir();
    let (rec_dir, template, if_exists, opts, cfg) = {
        let s = state.settings.read();
        (
            s.recording_dir.trim().to_string(),
            s.record_file_name.clone(),
            s.record_if_exists.clone(),
            s.record_options(),
            s.to_recorder_config(),
        )
    };
    let (app_name, game) = crate::commands::resolve_app_and_folder(&state, None);
    let base = if rec_dir.is_empty() { out } else { std::path::PathBuf::from(rec_dir) };
    // A template with folders ({game}/{date}) is the user's own layout: no
    // game folder is added on top of it.
    let own_layout = template.contains(['/', '\\']);
    let dir = match &game {
        Some(g) if !own_layout => base.join(g),
        _ => base,
    };
    // FAT32 drives (USB sticks) can't hold a file over 4 GB: split before that.
    let opts = if crate::media::recorder::is_fat32(&dir) { crate::media::recorder::fat32_options(opts) } else { opts };
    let h = app.clone();
    let now = chrono::Local::now();
    let mut live = area.as_ref().and_then(|a| a.live.clone());
    let fractions = area.as_ref().and_then(|a| a.crop);
    let t_start = std::time::Instant::now();
    let (status, live) = tauri::async_runtime::spawn_blocking(move || {
        let Some(_guard) = BUSY.try_lock_for(BUSY_WAIT) else {
            return Err(BUSY_MSG.to_string());
        };
        // Settings changed a moment ago: restart now, before recording (the
        // replay keeps its history).
        if RESTART_PENDING.swap(false, Ordering::AcqRel) && engine.is_running() {
            engine.restart(cfg.clone()).map_err(|e| e.to_string())?;
            let _ = h.emit(EVT_BUFFER_STATE, engine.stats());
        }
        if !engine.is_running() {
            engine.start(cfg.clone()).map_err(|e| e.to_string())?;
            let _ = h.emit(EVT_BUFFER_STATE, engine.stats());
        }
        // A freshly started engine needs a moment for its first frames.
        let mut last = String::new();
        let mut path: Option<PathBuf> = None;
        for _ in 0..40 {
            let stats = engine.stats();
            if stats.width == 0 {
                last = "The recorder is still starting. Try again in a second.".into();
                std::thread::sleep(std::time::Duration::from_millis(100));
                continue;
            }
            // Test copies record a made-up picture of another size: the
            // area keeps its place in it.
            if let (true, Some(l), Some(c)) = (crate::media::recorder::synthetic_source(), live.as_mut(), fractions) {
                let (sw, sh) = (stats.width as f32, stats.height as f32);
                *l = crate::media::recorder::AreaSpec {
                    monitor: 0,
                    x: (c.x * sw) as u32 & !1,
                    y: (c.y * sh) as u32 & !1,
                    w: ((c.w * sw) as u32).max(2),
                    h: ((c.h * sh) as u32).max(2),
                };
            }
            if path.is_none() {
                let (width, height) = match live.as_ref() {
                    Some(l) => l.encoded_size(),
                    None => (stats.width, stats.height),
                };
                let parts = NameParts {
                    app: &app_name,
                    when: now,
                    width,
                    height,
                    fps: if stats.target_fps > 0 { stats.target_fps } else { cfg.target_fps },
                    codec: &stats.encoder.codec,
                };
                let name = render_file_name(&template, &parts).or_else(|_| {
                    render_file_name(crate::settings::DEFAULT_RECORD_FILE_NAME, &parts)
                })?;
                path = Some(pick_path(&dir, &name, opts.format.extension(), &if_exists)?);
            }
            let p = path.clone().expect("picked above");
            journal_add(&p);
            let started = match live.clone() {
                Some(l) => engine.start_recording_area(p.clone(), opts.clone(), l),
                None => engine.start_recording(p.clone(), opts.clone()),
            };
            match started {
                Ok(s) => return Ok((s, live)),
                Err(e) => {
                    journal_remove(&p);
                    last = e.to_string();
                    if last.contains("starting") {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        continue;
                    }
                    if live.is_some() && fractions.is_some() {
                        // The live cut is not possible here: record the
                        // screen and cut the file after the stop.
                        log::warn!("[lastshot] area recording: no live cut ({last}); the file is cut after the stop");
                        live = None;
                        path = None;
                        continue;
                    }
                    break;
                }
            }
        }
        Err(last)
    })
    .await
    .map_err(|e| format!("recording task failed: {e}"))??;
    log::info!("[lastshot] recording started in {} ms", t_start.elapsed().as_millis());
    if let Some(a) = area.as_mut() {
        a.live = live;
    }
    *AREA.lock() = area;
    SAVED.lock().take();
    MARKERS.lock().clear();
    BAR_HIDDEN.store(false, Ordering::Relaxed);
    sync_bar(app);
    emit_state(app);
    watch(app, status.path.clone());
    Ok(status)
}

/// A stop is under way. A second press, or the recording ending by itself
/// at the same moment, is that same stop, not an error.
static STOPPING: AtomicBool = AtomicBool::new(false);
/// What a second stop during a stop answers (callers stay quiet on it).
pub const STOP_IN_PROGRESS: &str = "The recording is being saved.";

/// Holds STOPPING for one stop or discard and clears it however that ends
/// (a dropped future or a panic included), so the record key never stays dead.
struct Stopping;

impl Stopping {
    fn begin() -> Result<Stopping, String> {
        if STOPPING.swap(true, Ordering::AcqRel) {
            return Err(STOP_IN_PROGRESS.into());
        }
        Ok(Stopping)
    }
}

impl Drop for Stopping {
    fn drop(&mut self) {
        STOPPING.store(false, Ordering::Release);
    }
}

/// Finishes the recording and adds it to Clips.
pub async fn stop(app: &AppHandle) -> Result<ClipMetadata, String> {
    let stopping = Stopping::begin()?;
    let r = stop_inner(app).await;
    drop(stopping);
    // "Finishing recording..." goes when no saved or failed card replaced it.
    crate::save_card::end_busy(app);
    *FINISHING.lock() = None;
    *FINISH_LABEL.lock() = None;
    // Notifications held back while the screen was being filmed.
    crate::toast::show_held(app);
    if let Ok(clip) = r.as_ref() {
        show_saved(app, clip);
        open_folder_after(app, &clip.path);
    }
    BAR_WANTED.store(false, Ordering::Relaxed);
    sync_bar(app);
    emit_state(app);
    // Settings that changed during the recording apply now (the replay
    // keeps its history over the restart).
    if RESTART_PENDING.load(Ordering::Acquire) {
        restart_engine_soon(app);
    }
    r
}

/// "Open folder after stopping": Explorer with the file selected, but never
/// while a full-screen app is in front (it would take the focus from a game).
fn open_folder_after(app: &AppHandle, path: &str) {
    let on = app.try_state::<AppState>().is_some_and(|s| s.settings.read().record_open_folder);
    if !on || crate::frames::front().is_some_and(|f| f.kind.is_some()) {
        return;
    }
    let _ = crate::commands::reveal_clip_in_folder(app.clone(), path.to_string());
}

/// The recording is being finished (saved, converted or cut to its area).
pub fn stopping() -> bool {
    STOPPING.load(Ordering::Acquire)
}

async fn stop_inner(app: &AppHandle) -> Result<ClipMetadata, String> {
    use crate::media::recorder::{RecorderError, REC_STOP_WAIT};
    let state = app.state::<AppState>();
    let engine = Arc::clone(&state.engine);
    close_drawing(app);
    crate::area_frame::hide(app);
    // Shown in the bar and in the window until the clip is in Clips.
    *FINISHING.lock() = Some(0.0);
    *FINISH_LABEL.lock() = Some("Saving the recording");
    emit_state(app);
    // A long recording takes a moment to finish: after 1 s the save card says
    // so where the saved card will show (it replaces it). Honest: no fake
    // progress, just that it is being finished.
    FINISH_TOLD.store(false, Ordering::Release);
    {
        let h = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
            if stopping() && !FINISH_TOLD.load(Ordering::Acquire) {
                crate::save_card::busy(&h, "Finishing recording\u{2026}", "It is saved in a moment; the card changes when it is.");
            }
        });
    }
    let rec_path = engine.recording_status().map(|r| PathBuf::from(r.path));
    let paths_before = engine.recording_paths();
    let late_app = app.clone();
    let late: crate::media::recorder::LateFinish = Box::new(move |r| finish_late(&late_app, r));
    let write = tauri::async_runtime::spawn_blocking(move || {
        // Bounded both ways: the wait for BUSY (a start stuck on a drive)
        // and the stop itself (a drive that stopped answering).
        let Some(_guard) = BUSY.try_lock_for(BUSY_WAIT) else {
            return Err(RecorderError::Other(BUSY_MSG.into()));
        };
        engine.stop_recording_within(REC_STOP_WAIT, Some(late))
    })
    .await
    .map_err(|e| format!("recording task failed: {e}"))?;
    let write = match write {
        Ok(w) => w,
        // Still on the drive and journaled: added when the drive answers,
        // repaired at the next start otherwise (R-005).
        Err(e @ RecorderError::Stalled { .. }) => {
            AREA.lock().take();
            return Err(e.to_string());
        }
        Err(e) => {
            AREA.lock().take();
            MARKERS.lock().clear();
            let e = e.to_string();
            return match rec_path.as_ref() {
                // Something reached the disk: it is kept and stays listed,
                // so the next start repairs it (R-008).
                Some(p) if std::fs::metadata(p).is_ok_and(|m| m.len() > 0) => {
                    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                    // Parts after the first are listed too: all are repaired at the next start.
                    let more = engine_parts_note(&paths_before);
                    Err(format!("The recording could not be finished ({e}). {name}{more} is kept and is repaired at the next start."))
                }
                Some(p) => {
                    journal_remove(p);
                    Err(e)
                }
                None => Err(e),
            };
        }
    };
    let _ = &rec_path;
    let write = finish_all(app, write).await?;
    let area = AREA.lock().take();
    let markers = std::mem::take(&mut *MARKERS.lock());
    // Cut live: the file is already final. Only when that could not run is
    // the whole-screen file cut down now.
    let late_crop = area.and_then(|a| if a.live.is_none() { a.crop } else { None });
    if late_crop.is_some() {
        *FINISH_LABEL.lock() = Some("Cutting the recording to the area");
    }
    sync_bar(app);
    let write = match late_crop {
        Some(c) => crop_to_area(app, write, c).await?,
        None => write,
    };
    if !markers.is_empty() {
        // A mark goes on the file (part) its time falls in.
        let files: Vec<&crate::media::recorder::ClipWriteResult> = write.earlier.iter().chain(std::iter::once(&write)).collect();
        let durations: Vec<f32> = files.iter().map(|f| f.duration_seconds).collect();
        for (f, marks) in files.iter().zip(split_marks(&markers, &durations)) {
            if marks.is_empty() {
                continue;
            }
            if let Err(e) = state.clip_meta.lock().set_markers(&f.path, marks) {
                // R-037: the clip is saved; only its marks are not.
                log::warn!("[lastshot] markers of {}: {e}", f.path);
                notice(app, format!("The recording is saved, but its marks could not be saved ({e})."), "warning");
            }
        }
    }
    // From here the saved card says it: "Finishing..." must not come after it.
    FINISH_TOLD.store(true, Ordering::Release);
    Ok(publish_recording(app, &write))
}

/// The saved card of the recording being stopped has been told (or is about
/// to be): the "Finishing recording..." card is not shown any more.
static FINISH_TOLD: AtomicBool = AtomicBool::new(false);

/// " and the later parts" when the recording wrote more than one file.
fn engine_parts_note(paths: &[PathBuf]) -> &'static str {
    if paths.len() > 1 {
        " and the parts after it"
    } else {
        ""
    }
}

/// Finishes the newest file and every earlier part (a display change or a
/// split made more than one). A file leaves the journal only once it is
/// finished; one that cannot be finished stays listed for the repair at the
/// next start.
async fn finish_all(
    app: &AppHandle,
    mut write: crate::media::recorder::ClipWriteResult,
) -> Result<crate::media::recorder::ClipWriteResult, String> {
    let earlier = std::mem::take(&mut write.earlier);
    let mut done = Vec::new();
    for e in earlier {
        let p = PathBuf::from(&e.path);
        match finish_file(app, e).await {
            Ok(w) => {
                journal_remove(&p);
                done.push(w);
            }
            Err(err) => {
                log::warn!("[lastshot] an earlier part of the recording: {err}");
                if !p.exists() {
                    journal_remove(&p);
                }
            }
        }
    }
    let main = PathBuf::from(&write.path);
    let r = finish_file(app, write).await;
    match r.as_ref() {
        Ok(_) => journal_remove(&main),
        Err(_) if !main.exists() => journal_remove(&main),
        Err(_) => {}
    }
    let mut w = r?;
    w.earlier = done;
    Ok(w)
}

/// The marks (seconds from the start of the recording) split over the files it
/// became, each relative to its own file; the last file takes the rest.
pub fn split_marks(marks: &[f32], durations: &[f32]) -> Vec<Vec<f32>> {
    let mut out = vec![Vec::new(); durations.len()];
    if durations.is_empty() {
        return out;
    }
    for &m in marks {
        let (mut start, mut at) = (0.0f32, durations.len() - 1);
        for (i, d) in durations.iter().enumerate() {
            if m < start + d || i == durations.len() - 1 {
                at = i;
                break;
            }
            start += d;
        }
        out[at].push((m - start).max(0.0));
    }
    out
}

/// Adds a finished recording to Clips (its game folder from where it is).
fn publish_recording(app: &AppHandle, write: &crate::media::recorder::ClipWriteResult) -> ClipMetadata {
    let state = app.state::<AppState>();
    let out = state.output_dir();
    let rec = state.settings.read().recording_dir.trim().to_string();
    let game = game_folder_of(Path::new(&write.path), &out, &rec);
    let mut clip = crate::hotkeys::publish_saved_clip(app, write, game, "recording", false, false);
    clip.markers = state.clip_meta.lock().get(&write.path).markers;
    clip
}

/// The game a recording belongs to: the first folder under the recordings
/// folder (`Game/2026-11-17/clip.mp4` -> Game), none for a file directly in it.
fn game_folder_of(file: &Path, out: &Path, rec: &str) -> Option<String> {
    let bases = [if rec.is_empty() { None } else { Some(PathBuf::from(rec)) }, Some(out.to_path_buf())];
    for base in bases.iter().flatten() {
        if let Ok(rel) = file.strip_prefix(base) {
            return rel.parent().and_then(crate::media::library::game_in_rel);
        }
    }
    // Somewhere else: the folder it is in, like before.
    file.parent().filter(|p| *p != out).and_then(|p| p.file_name()).map(|n| n.to_string_lossy().to_string())
}

/// A recording whose stop timed out has ended after all (the drive
/// answered again): it is finished like a normal stop and added to Clips;
/// a failure leaves it listed for the repair at the next start.
fn finish_late(app: &AppHandle, r: crate::media::recorder::RResult<crate::media::recorder::ClipWriteResult>) {
    match r {
        Ok(write) => {
            let name = write.file_name.clone();
            let finished = tauri::async_runtime::block_on(finish_all(app, write));
            if !STOPPING.load(Ordering::Acquire) {
                *FINISHING.lock() = None;
                *FINISH_LABEL.lock() = None;
            }
            match finished {
                Ok(w) => {
                    publish_recording(app, &w);
                    notice(app, format!("{name} is saved after all: the drive answered again."), "info");
                }
                Err(e) => notice(app, format!("{name}: {e}"), "warning"),
            }
            emit_state(app);
        }
        Err(e) => notice(app, format!("The recording that could not be finished ended with an error ({e}). It is repaired at the next start if anything reached the drive."), "warning"),
    }
}

/// Re-encodes a finished recording down to the picked area (on the GPU, at
/// full quality) and replaces the file. If that fails, the full-screen
/// recording is kept and the error is shown.
async fn crop_to_area(
    app: &AppHandle,
    write: crate::media::recorder::ClipWriteResult,
    crop: crate::media::shrink::Crop,
) -> Result<crate::media::recorder::ClipWriteResult, String> {
    use crate::media::shrink::{self, Segment, Target};
    let files = CropFiles::for_recording(Path::new(&write.path));
    // Journaled first: a kill or a crash at any step below is finished or
    // rolled back at the next start, never left as a lost recording.
    let entry = files.journal();
    journal_add_at(&journal_path(), entry.clone());
    *FINISHING.lock() = Some(0.0);
    CROP_RUNNING.store(true, Ordering::Release);
    emit_state(app);
    let h = app.clone();
    let f = files.clone();
    let src_secs = write.duration_seconds;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _scope = shrink::CancelScope::new(CROP_CANCEL_KEY);
        let mut last = -1.0f32;
        shrink::export(
            &[Segment { path: f.src.clone(), start: 0.0, end: None }],
            Some(crop),
            Target::Quality,
            &f.tmp,
            &mut |p| {
                if p - last >= 0.03 {
                    last = p;
                    *FINISHING.lock() = Some(p);
                    emit_state(&h);
                }
            },
        )
        .map_err(|e| e.to_string())?;
        swap_in_crop(
            &f,
            &|p: &Path| {
                let probe = crate::media::library::probe(p).map_err(|e| e.to_string())?;
                crop_looks_whole(src_secs, probe.duration_seconds, probe.width, probe.height)?;
                Ok(probe)
            },
            &|p: &Path| std::fs::remove_file(p).map_err(|e| e.to_string()),
        )
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    CROP_RUNNING.store(false, Ordering::Release);
    *FINISHING.lock() = Some(1.0);
    let out = match result {
        Ok(probe) => crate::media::recorder::ClipWriteResult {
            path: files.out.to_string_lossy().to_string(),
            file_name: files.out.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            size_bytes: std::fs::metadata(&files.out).map(|m| m.len()).unwrap_or(0),
            duration_seconds: probe.duration_seconds,
            width: probe.width,
            height: probe.height,
            fps: probe.fps,
            has_audio: probe.has_audio,
            ..write
        },
        // The recording sits under its .bak name: keep the journal entry (the
        // next start puts it back) and publish no clip that points at a
        // missing file.
        Err(e) if e.starts_with(CROP_STRANDED) => return Err(e[CROP_STRANDED.len()..].to_string()),
        Err(e) => {
            let _ = std::fs::remove_file(&files.tmp);
            if e == shrink::CANCELLED {
                notice(app, "Cut to the area cancelled: the whole screen is kept.", "info");
            } else {
                notice(app, format!("Kept the whole screen: cutting the recording to the area failed ({e})."), "warning");
            }
            write
        }
    };
    journal_remove_at(&journal_path(), &entry);
    Ok(out)
}

/// The cancel key of the cut to the area (one runs at a time).
const CROP_CANCEL_KEY: &str = "lastshot-area-crop";
/// A cut to the area is running (the bar offers Cancel; the record key cancels it).
static CROP_RUNNING: AtomicBool = AtomicBool::new(false);

/// Stops a running cut to the area; the whole-screen recording is kept.
#[tauri::command]
pub fn cancel_area_crop() -> bool {
    CROP_RUNNING.load(Ordering::Acquire) && crate::media::shrink::cancel(CROP_CANCEL_KEY)
}

/// The files of one cut to the area.
#[derive(Clone, Debug)]
struct CropFiles {
    /// The whole-screen recording.
    src: PathBuf,
    /// The cut, while it is written (never listed as a clip).
    tmp: PathBuf,
    /// Where the recording waits while the cut takes its place.
    bak: PathBuf,
    /// The cut's final name: the recording's own, as an MP4.
    out: PathBuf,
}

impl CropFiles {
    fn for_recording(src: &Path) -> Self {
        let dir = src.parent().map(Path::to_path_buf).unwrap_or_default();
        let stem = src.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Recording".into());
        let name = src.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        // The cut is an MP4: an MKV recording's cut is "name.mp4" next to it
        // (an MP4 under an .mkv name would not open everywhere).
        let mut out = src.with_extension("mp4");
        let mut n = 2;
        while out != src && out.exists() {
            out = dir.join(format!("{stem} {n}.mp4"));
            n += 1;
        }
        CropFiles { src: src.to_path_buf(), tmp: dir.join(format!("{stem}_area.mp4.partial")), bak: dir.join(format!("{name}.bak")), out }
    }
    fn journal(&self) -> Journal {
        let s = |p: &Path| p.to_string_lossy().to_string();
        Journal::Crop { src: s(&self.src), tmp: s(&self.tmp), bak: s(&self.bak), out: s(&self.out) }
    }
}

/// The cut is whole: as long as the recording (within a second, or 3% of
/// a long one) and a real picture.
fn crop_looks_whole(src_secs: f32, secs: f32, w: u32, h: u32) -> Result<(), String> {
    if w == 0 || h == 0 {
        return Err("the cut has no picture".into());
    }
    let slack = (src_secs * 0.03).max(1.0);
    if src_secs > 0.0 && secs + slack < src_secs {
        return Err(format!("the cut is {} long, the recording {}", fmt_secs(secs as f64), fmt_secs(src_secs as f64)));
    }
    Ok(())
}

/// Puts a finished cut in the recording's place. The recording is never
/// removed before the cut is checked and in place: it moves aside to
/// `bak`, the cut is renamed in, and only then does `bak` go. A step that
/// fails puts everything back (B-01, R-035).
fn swap_in_crop<T>(
    f: &CropFiles,
    verify: &dyn Fn(&Path) -> Result<T, String>,
    drop_backup: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<T, String> {
    swap_in_crop_with(f, verify, drop_backup, &|a: &Path, b: &Path| std::fs::rename(a, b))
}

fn swap_in_crop_with<T>(
    f: &CropFiles,
    verify: &dyn Fn(&Path) -> Result<T, String>,
    drop_backup: &dyn Fn(&Path) -> Result<(), String>,
    mv: &dyn Fn(&Path, &Path) -> std::io::Result<()>,
) -> Result<T, String> {
    let checked = verify(&f.tmp)?;
    mv(&f.src, &f.bak).map_err(|e| format!("the recording could not be moved aside: {e}"))?;
    if let Err(e) = mv(&f.tmp, &f.out) {
        // Put the recording back; an antivirus or a share can hold it for a
        // moment, so try a few times.
        let mut back = mv(&f.bak, &f.src);
        for _ in 0..5 {
            if back.is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
            back = mv(&f.bak, &f.src);
        }
        if let Err(b) = back {
            log::error!("[lastshot] area cut: putting {} back failed: {b}", f.src.display());
            return Err(format!(
                "{CROP_STRANDED}Cutting the recording to its area failed ({e}) and it could not be put back yet ({b}). It is safe as {}; Lastshot puts it back at the next start.",
                f.bak.display()
            ));
        }
        return Err(format!("the cut could not take the recording's place: {e}"));
    }
    if let Err(e) = drop_backup(&f.bak) {
        log::warn!("[lastshot] area cut: the whole-screen copy {} stays: {e}", f.bak.display());
    }
    Ok(checked)
}

/// Starts the error of a cut that failed with the recording still moved
/// aside: its journal entry stays so the next start puts it back.
const CROP_STRANDED: &str = "stranded: ";

/// At start-up: finishes or rolls back a cut to the area that a kill or a
/// crash interrupted. Returns what to tell the user, if anything.
fn recover_crop(f: &CropFiles, drop_backup: &dyn Fn(&Path) -> Result<(), String>) -> Option<String> {
    let name = f.src.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let kept = format!("Cutting {name} to its area did not finish, so the whole screen is kept.");
    if f.bak.exists() {
        if f.out.exists() {
            // The cut was in place; only the whole-screen copy was left.
            let _ = std::fs::remove_file(&f.tmp);
            if let Err(e) = drop_backup(&f.bak) {
                log::warn!("[lastshot] area cut: {} stays: {e}", f.bak.display());
            }
            return None;
        }
        // Moved aside, the cut not yet in: put the recording back.
        let _ = std::fs::remove_file(&f.tmp);
        return match std::fs::rename(&f.bak, &f.src) {
            Ok(()) => Some(kept),
            Err(e) => Some(format!("Cutting {name} to its area did not finish. The whole screen is kept as {} ({e}).", f.bak.display())),
        };
    }
    if f.tmp.exists() {
        let _ = std::fs::remove_file(&f.tmp);
        if f.src.exists() {
            return Some(kept);
        }
    }
    None
}

/// The Recycle Bin, or a plain delete on a drive that has none.
fn recycle_or_delete(p: &Path) -> Result<(), String> {
    match crate::library_ops::recycle(&[p.to_string_lossy().to_string()]) {
        Err(e) if e.starts_with(crate::library_ops::NO_BIN_ERR) => std::fs::remove_file(p).map_err(|e| e.to_string()),
        r => r,
    }
}

/// Stops the recording and moves it to the Recycle Bin (B-22, B-23): a
/// discard or a re-snip by mistake can be brought back from there. On a
/// drive without a Recycle Bin it is deleted (the bar asks twice first).
pub async fn discard(app: &AppHandle) -> Result<(), String> {
    use crate::media::recorder::{RecorderError, REC_STOP_WAIT};
    let stopping = Stopping::begin()?;
    let state = app.state::<AppState>();
    let engine = Arc::clone(&state.engine);
    let rec_path = engine.recording_status().map(|r| PathBuf::from(r.path));
    // A recording that ends only later (a stalled drive) goes too, then.
    let late: crate::media::recorder::LateFinish = Box::new(|r| {
        if let Ok(w) = r {
            let p = PathBuf::from(&w.path);
            if let Err(e) = recycle_or_delete(&p) {
                log::warn!("[lastshot] discarding {}: {e}", p.display());
            }
            journal_remove(&p);
        }
    });
    let write = tauri::async_runtime::spawn_blocking(move || {
        let Some(_guard) = BUSY.try_lock_for(BUSY_WAIT) else {
            return Err(RecorderError::Other(BUSY_MSG.into()));
        };
        engine.stop_recording_within(REC_STOP_WAIT, Some(late))
    })
    .await
    .map_err(|e| format!("recording task failed: {e}"));
    drop(stopping);
    crate::area_frame::hide(app);
    AREA.lock().take();
    MARKERS.lock().clear();
    close_drawing(app);
    BAR_WANTED.store(false, Ordering::Relaxed);
    let r = match write {
        Err(e) => Err(e),
        Ok(Ok(w)) => {
            let p = PathBuf::from(&w.path);
            let r = tauri::async_runtime::spawn_blocking(move || recycle_or_delete(&p)).await.map_err(|e| e.to_string()).and_then(|r| r);
            match r {
                Ok(()) => {
                    if let Some(p) = rec_path.as_ref() {
                        journal_remove(p);
                    }
                    notice(app, format!("{} is in the Recycle Bin.", w.file_name), "info");
                    Ok(())
                }
                Err(e) => Err(format!("The recording stopped but could not be thrown away ({e}). It is kept as {}.", w.file_name)),
            }
        }
        // Nothing was recorded: nothing to throw away either.
        Ok(Err(e)) if e.to_string().starts_with("Nothing was recorded") => {
            if let Some(p) = rec_path.as_ref() {
                journal_remove(p);
            }
            Ok(())
        }
        Ok(Err(e @ RecorderError::Stalled { .. })) => Err(e.to_string()),
        Ok(Err(e)) => Err(e.to_string()),
    };
    sync_bar(app);
    emit_state(app);
    crate::toast::show_held(app);
    r
}

#[tauri::command]
pub async fn discard_recording(app: AppHandle) -> Result<(), String> {
    discard(&app).await
}

/// Marks this moment of the running recording; the editor shows the marks.
#[tauri::command]
pub fn add_marker(app: AppHandle, state: State<'_, AppState>) -> Result<usize, String> {
    let _ = &state;
    // The button says it itself: the count of the recording, else of the replay.
    crate::marks::press(&app, false).ok_or_else(|| "Nothing to mark: turn on Instant replay or start a recording first.".to_string())
}

/// Adds a mark `pre` seconds before now to the running recording; its count
/// (None when not recording).
pub fn mark_recording(app: &AppHandle, pre: f32) -> Option<usize> {
    let state = app.try_state::<AppState>()?;
    let at = (state.engine.recording_status()?.seconds - pre).max(0.0);
    let n = {
        let mut m = MARKERS.lock();
        if !m.last().is_some_and(|l| (at - l).abs() < 0.5) {
            m.push(at);
        }
        m.len()
    };
    emit_state(app);
    Some(n)
}

/// Takes the last mark off the running recording.
pub fn unmark_recording(app: &AppHandle) -> bool {
    let gone = MARKERS.lock().pop().is_some();
    if gone {
        emit_state(app);
    }
    gone
}

/// Takes back the last mark (replay and recording).
#[tauri::command]
pub fn undo_mark(app: AppHandle) -> Option<String> {
    crate::marks::undo(&app, false)
}

/// The frame was dragged: the recorded area follows (live, same size).
/// `x`, `y`: the area's new top left on the desktop. Returns where it is
/// now (kept inside its screen), or None when this area cannot move.
pub fn move_area_to(app: &AppHandle, x: i32, y: i32, screen: crate::snip_geo::MonRect) -> Option<(i32, i32)> {
    let state = app.try_state::<AppState>()?;
    let mut slot = AREA.lock();
    let a = slot.as_mut()?;
    let spec = a.live.as_mut()?;
    let (w, h) = (a.desk.2, a.desk.3);
    let x = x.clamp(screen.x, (screen.right() - w).max(screen.x));
    let y = y.clamp(screen.y, (screen.bottom() - h).max(screen.y));
    let (dx, dy) = (x - a.desk.0, y - a.desk.1);
    if dx == 0 && dy == 0 {
        return Some((x, y));
    }
    let sx = (spec.x as i32 + dx).max(0) as u32;
    let sy = (spec.y as i32 + dy).max(0) as u32;
    spec.x = sx;
    spec.y = sy;
    a.desk = (x, y, w, h);
    drop(slot);
    state.engine.move_area(sx, sy);
    Some((x, y))
}

/// The frame was let go after a drag: the bar follows if it sits in a
/// corner the area now covers, and everyone hears the new place.
pub fn area_moved(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(BAR_LABEL) {
        place_bar(app, &w, false);
    }
    emit_state(app);
}

/// Re-snip: the area recording is thrown away and the snip opens on Record
/// with the same area selected, to move or resize it and start again.
#[tauri::command]
pub async fn resnip_recording(app: AppHandle) -> Result<(), String> {
    discard(&app).await?;
    // Let the frame and the bar go before the screen is frozen.
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    crate::snip::begin_with(app, false, "resnip");
    Ok(())
}

/// Locks the frame (clicks go through it) or lets it be dragged again.
#[tauri::command]
pub fn set_area_locked(app: AppHandle, locked: bool) {
    crate::area_frame::set_locked(&app, locked);
    emit_state(&app);
}

/// Hides the bar until the next recording starts.
#[tauri::command]
pub fn hide_bar(app: AppHandle) {
    BAR_HIDDEN.store(true, Ordering::Relaxed);
    BAR_WANTED.store(false, Ordering::Relaxed);
    if let Some(w) = app.get_webview_window(BAR_LABEL) {
        let _ = w.close();
    }
    BAR_OPEN.store(false, Ordering::Relaxed);
    emit_state(&app);
}

/// The tray's "Show the control bar": shown, and whole when it was the tiny
/// button, so its lock (a locked frame's only unlock, CAP-075) is in reach.
pub fn bring_bar(app: &AppHandle) {
    show_bar(app.clone());
    if BAR_MODE.load(Ordering::Relaxed) == BAR_MINI {
        let _ = set_bar_mode(app.clone(), BAR_BEFORE_MINI.load(Ordering::Relaxed));
    }
}

/// Brings the bar back (after it was hidden, or when the setting is off).
#[tauri::command]
pub fn show_bar(app: AppHandle) {
    BAR_HIDDEN.store(false, Ordering::Relaxed);
    BAR_WANTED.store(true, Ordering::Relaxed);
    sync_bar(&app);
}

/// Shrinks the bar to a small pill (timer + expand) or back to full size,
/// keeping its centre where it is.
#[tauri::command]
pub fn set_bar_compact(app: AppHandle, compact: bool) -> Result<(), String> {
    set_bar_mode(app, if compact { BAR_COMPACT } else { BAR_FULL })
}

/// How much of the bar shows: everything, the timer only, or one tiny button.
pub const BAR_FULL: u8 = 0;
pub const BAR_COMPACT: u8 = 1;
pub const BAR_MINI: u8 = 2;
static BAR_MODE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(BAR_FULL);
/// The mode the tiny button goes back to.
static BAR_BEFORE_MINI: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(BAR_FULL);
static BAR_LOCKED: AtomicBool = AtomicBool::new(false);
pub const EVT_BAR_MODE: &str = "lastshot://bar-mode";

#[derive(Clone, Serialize)]
pub struct BarMode {
    pub mode: u8,
    pub locked: bool,
}

fn bar_mode_now() -> BarMode {
    BarMode { mode: BAR_MODE.load(Ordering::Relaxed), locked: BAR_LOCKED.load(Ordering::Relaxed) }
}

/// What the bar's page shows now (it asks when it opens).
#[tauri::command]
pub fn get_bar_mode() -> BarMode {
    bar_mode_now()
}

/// The bar's size in logical pixels for a mode.
fn bar_dims(mode: u8, at_area: bool) -> (f64, f64) {
    match mode {
        BAR_MINI => (BAR_MINI_W, BAR_MINI_H),
        BAR_COMPACT => (BAR_COMPACT_W, BAR_H),
        _ if at_area => (BAR_AREA_W, BAR_H),
        _ => (BAR_W, BAR_H),
    }
}

/// Shows less or more of the bar (full, timer only, one tiny button), keeping
/// its centre where it is and the whole bar on its screen. Remembered.
#[tauri::command]
pub fn set_bar_mode(app: AppHandle, mode: u8) -> Result<(), String> {
    let mode = mode.min(BAR_MINI);
    let old = BAR_MODE.swap(mode, Ordering::Relaxed);
    if mode == BAR_MINI && old != BAR_MINI {
        BAR_BEFORE_MINI.store(old, Ordering::Relaxed);
    }
    let saved = bar_mode_now();
    with_places(|p| (p.mini, p.locked) = (mode == BAR_MINI, saved.locked));
    let _ = app.emit(EVT_BAR_MODE, saved);
    let Some(w) = app.get_webview_window(BAR_LABEL) else { return Ok(()) };
    let scale = w.scale_factor().map_err(|e| e.to_string())?;
    let pos = w.outer_position().map_err(|e| e.to_string())?;
    let size = w.outer_size().map_err(|e| e.to_string())?;
    let (nw, nh) = bar_dims(mode, BAR_AT.lock().is_some());
    let (npx, nhpx) = ((nw * scale).round() as i32, (nh * scale).round() as i32);
    let cx = pos.x + size.width as i32 / 2;
    let cy = pos.y + size.height as i32 / 2;
    let want = (cx - npx / 2, cy - nhpx / 2);
    let at = match work_area_of((pos.x, pos.y, size.width as i32, size.height as i32)) {
        Some(work) => crate::floating::clamp_into(want, (npx, nhpx), work),
        None => want,
    };
    w.set_size(tauri::LogicalSize::new(nw, nh)).map_err(|e| e.to_string())?;
    set_bar_at(&w, at.0, at.1);
    Ok(())
}

/// Locks the bar where it is (no accidental drag), or unlocks it.
#[tauri::command]
pub fn set_bar_locked(app: AppHandle, locked: bool) {
    BAR_LOCKED.store(locked, Ordering::Relaxed);
    with_places(|p| p.locked = locked);
    let _ = app.emit(EVT_BAR_MODE, bar_mode_now());
}

/// The collapse key: the bar shrinks to a tiny button, and back to what it
/// was. With no bar on screen it brings the bar up (the same key, both ways).
/// Takes no focus: it is a global key, pressed over a game.
pub fn toggle_bar_collapsed(app: &AppHandle) {
    toggle_bar_collapsed_cmd(app.clone());
}

/// Whether the recording bar is on screen now, and if so whether it is collapsed.
pub fn bar_mini_state(app: &AppHandle) -> Option<bool> {
    let w = app.get_webview_window(BAR_LABEL)?;
    w.is_visible().unwrap_or(false).then(|| BAR_MODE.load(Ordering::Relaxed) == BAR_MINI)
}

/// The collapse key (global) sets the recording bar to collapsed (`mini`) or back.
pub fn set_bar_mini(app: &AppHandle, mini: bool) {
    if bar_mini_state(app).is_some_and(|now| now != mini) {
        toggle_bar_collapsed_cmd(app.clone());
    }
}

/// The tiny button's click: back to the bar as it was.
#[tauri::command]
pub fn toggle_bar_collapsed_cmd(app: AppHandle) {
    let app = &app;
    if app.get_webview_window(BAR_LABEL).is_none() {
        show_bar(app.clone());
        return;
    }
    let next = if BAR_MODE.load(Ordering::Relaxed) == BAR_MINI { BAR_BEFORE_MINI.load(Ordering::Relaxed) } else { BAR_MINI };
    let _ = set_bar_mode(app.clone(), next);
}

const BAR_W: f64 = 692.0;
const BAR_H: f64 = 46.0;
const BAR_COMPACT_W: f64 = 150.0;
const BAR_MINI_W: f64 = 40.0;
const BAR_MINI_H: f64 = 34.0;
/// The bar's short layout, at a recorded area.
const BAR_AREA_W: f64 = 616.0;

/// The area the bar was last put at (None = its usual place).
static BAR_AT: parking_lot::Mutex<Option<(i32, i32, i32, i32)>> = parking_lot::Mutex::new(None);

/// Where the bar goes for a recorded `area`: centred under it; above it
/// when there is no room below; inside its bottom edge when the area fills
/// the screen's height. Always whole on the screen's work area. Pixels.
#[cfg_attr(not(test), allow(dead_code))]
pub fn bar_place(area: (i32, i32, i32, i32), work: (i32, i32, i32, i32), bar: (i32, i32), gap: i32) -> (i32, i32) {
    let (ax, ay, aw, ah) = area;
    let (wx, wy, ww, wh) = work;
    let (bw, bh) = bar;
    let x = (ax + (aw - bw) / 2).clamp(wx, (wx + ww - bw).max(wx));
    let below = ay + ah + gap;
    let above = ay - gap - bh;
    let y = if below + bh <= wy + wh {
        below
    } else if above >= wy {
        above
    } else {
        (ay + ah - gap - bh).clamp(wy, (wy + wh - bh).max(wy))
    };
    (x, y)
}

/// Where the bar goes by default: a corner of the screen's work area, top
/// right first, else the first corner that keeps it off the recorded `area`
/// (top left, bottom right, bottom left). It never sits under the frame or
/// in the picture's middle. Pixels.
pub fn corner_place(area: Option<(i32, i32, i32, i32)>, work: (i32, i32, i32, i32), bar: (i32, i32), gap: i32) -> (i32, i32) {
    let (wx, wy, ww, wh) = work;
    let (bw, bh) = bar;
    let left = wx + gap;
    let right = (wx + ww - bw - gap).max(wx);
    let top = wy + gap;
    let bottom = (wy + wh - bh - gap).max(wy);
    let corners = [(right, top), (left, top), (right, bottom), (left, bottom)];
    let clear = |(x, y): (i32, i32)| match area {
        None => true,
        Some((ax, ay, aw, ah)) => x + bw + gap <= ax || x >= ax + aw + gap || y + bh + gap <= ay || y >= ay + ah + gap,
    };
    corners.iter().copied().find(|c| clear(*c)).unwrap_or(corners[0])
}

/// Where the bar goes by default while the whole screen is recorded: the
/// bottom middle of the work area (CAP-067). The top right holds a maximised
/// app's caption buttons, the top its tabs; the bottom middle covers least.
pub fn screen_place(work: (i32, i32, i32, i32), bar: (i32, i32), gap: i32) -> (i32, i32) {
    let (wx, wy, ww, wh) = work;
    (wx + ((ww - bar.0) / 2).max(0), (wy + wh - bar.1 - gap).max(wy))
}

/// Where the user put the bar, per monitor (desktop pixels, top left), and
/// whether it is collapsed or locked: kept across recordings and restarts.
/// In the one store (`floating::with_kind("record")`); whether its mode and lock were read yet.
static BAR_PLACES_READ: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// The last place Lastshot itself put the bar, and when (a move to it is
/// not the user's).
static BAR_SET: parking_lot::Mutex<Option<((i32, i32), std::time::Instant)>> = parking_lot::Mutex::new(None);

/// Reads (once) and changes what is remembered about the bar: the one
/// store every floating bar uses (`floating.json`, kind "record"; the older
/// `bar_position.json` moves in once).
fn with_places<R>(f: impl FnOnce(&mut crate::floating::Places) -> R) -> R {
    crate::floating::with_kind("record", |p| {
        if !BAR_PLACES_READ.swap(true, Ordering::AcqRel) {
            BAR_MODE.store(if p.mini { BAR_MINI } else { BAR_FULL }, Ordering::Relaxed);
            BAR_LOCKED.store(p.locked, Ordering::Relaxed);
        }
        f(p)
    })
}

/// Settings › Reset every bar's place: the recording bar reads its (now empty) places again.
pub fn places_reset() {
    BAR_PLACES_READ.store(false, Ordering::Release);
    BAR_MODE.store(BAR_FULL, Ordering::Relaxed);
    BAR_LOCKED.store(false, Ordering::Relaxed);
}

/// The monitor (x, y, w, h) a desktop point is on.
fn monitor_at(app: &AppHandle, x: i32, y: i32) -> Option<(i32, i32, u32, u32)> {
    let m = app.monitor_from_point(x as f64, y as f64).ok().flatten()?;
    Some((m.position().x, m.position().y, m.size().width, m.size().height))
}

/// The bar window moved. A move Lastshot did not make is the user's drag:
/// remembered for that monitor, so the bar opens there from now on.
pub fn on_bar_moved(app: &AppHandle, x: i32, y: i32) {
    if crate::startup::test_offscreen() || x <= -20000 || BAR_LOCKED.load(Ordering::Relaxed) {
        return;
    }
    if let Some((at, when)) = *BAR_SET.lock() {
        if at == (x, y) || when.elapsed() < std::time::Duration::from_millis(400) {
            return;
        }
    }
    // Only a place that is on a screen.
    let Some(mon) = monitor_at(app, x + 20, y + 10) else { return };
    with_places(|p| p.moved(mon, (x, y)));
}

/// Puts the bar back in its corner (its menu, a double-click on its grip).
#[tauri::command]
pub fn reset_bar_position(app: AppHandle) {
    if let Some(w) = app.get_webview_window(BAR_LABEL) {
        if let Ok(p) = w.outer_position() {
            if let Some(mon) = monitor_at(&app, p.x + 20, p.y + 10) {
                with_places(|pl| pl.reset(mon));
            }
        }
        place_bar(&app, &w, true);
    }
}

fn set_bar_at(win: &tauri::WebviewWindow, x: i32, y: i32) {
    *BAR_SET.lock() = Some(((x, y), std::time::Instant::now()));
    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
}

/// The work area (no taskbar) of the screen a rectangle is on, pixels.
#[cfg(windows)]
fn work_area_of(r: (i32, i32, i32, i32)) -> Option<(i32, i32, i32, i32)> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    let rc = RECT { left: r.0, top: r.1, right: r.0 + r.2, bottom: r.1 + r.3 };
    let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    unsafe {
        let mon = MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST);
        GetMonitorInfoW(mon, &mut mi).as_bool().then(|| {
            let w = mi.rcWork;
            (w.left, w.top, w.right - w.left, w.bottom - w.top)
        })
    }
}

#[cfg(not(windows))]
fn work_area_of(_r: (i32, i32, i32, i32)) -> Option<(i32, i32, i32, i32)> {
    None
}

/// Puts the bar where the user last dragged it, else in a corner of the
/// recorded screen, clear of a recorded area (short layout at an area).
/// Only moves it when the area changes, so a bar the user dragged stays put.
fn place_bar(app: &AppHandle, win: &tauri::WebviewWindow, fresh: bool) {
    // Reads what is remembered (the mode too) before it is used.
    with_places(|_| ());
    let area = AREA.lock().as_ref().map(|a| a.desk);
    {
        let mut at = BAR_AT.lock();
        // The saved card shows where the bar was (it does not jump away at the stop).
        if (*at == area || (area.is_none() && SAVED.lock().is_some())) && !fresh {
            return;
        }
        *at = area;
    }
    let offscreen = crate::startup::test_offscreen();
    let mode = BAR_MODE.load(Ordering::Relaxed);
    // The saved card needs the whole bar.
    let mode = if SAVED.lock().is_some() && mode == BAR_MINI { BAR_FULL } else { mode };
    match area {
        Some(desk) => {
            let mon = monitor_at(app, desk.0 + desk.2 / 2, desk.1 + desk.3 / 2);
            let scale = app
                .monitor_from_point((desk.0 + desk.2 / 2) as f64, (desk.1 + desk.3 / 2) as f64)
                .ok()
                .flatten()
                .map(|m| m.scale_factor())
                .unwrap_or(1.0);
            let (lw, lh) = bar_dims(mode, true);
            let (bw, bh) = ((lw * scale).round() as i32, (lh * scale).round() as i32);
            let work = work_area_of(desk).unwrap_or((desk.0 - bw, desk.1 - 4 * bh, desk.2 + 2 * bw, desk.3 + 8 * bh));
            let user = mon.and_then(|m| with_places(|p| p.place_on(m)));
            let (x, y) = user.unwrap_or_else(|| corner_place(Some(desk), work, (bw, bh), (12.0 * scale).round() as i32));
            let (x, y) = if offscreen { (-30000, 500) } else { crate::floating::clamp_into((x, y), (bw, bh), work) };
            // Twice: landing on a screen with another scaling resizes it.
            for _ in 0..2 {
                set_bar_at(win, x, y);
                let _ = win.set_size(tauri::PhysicalSize::new(bw as u32, bh as u32));
            }
        }
        None => {
            let (lw, lh) = bar_dims(mode, false);
            let _ = win.set_size(tauri::LogicalSize::new(lw, lh));
            // The screen Lastshot records (CAP-068), not simply the primary one.
            let recorded = recorded_monitor(&app.state::<AppState>())
                .and_then(|(x, y, w, h, _)| app.monitor_from_point((x + w as i32 / 2) as f64, (y + h as i32 / 2) as f64).ok().flatten());
            let m = recorded.or_else(|| win.primary_monitor().ok().flatten());
            if offscreen {
                set_bar_at(win, -30000, 500);
            } else if let Some(m) = m {
                let scale = m.scale_factor();
                let (bw, bh) = ((lw * scale).round() as i32, (lh * scale).round() as i32);
                let mr = (m.position().x, m.position().y, m.size().width as i32, m.size().height as i32);
                let work = work_area_of(mr).unwrap_or(mr);
                let user = with_places(|p| p.place_on((mr.0, mr.1, mr.2 as u32, mr.3 as u32)));
                let (x, y) = match user {
                    Some(u) => crate::floating::clamp_into(u, (bw, bh), work),
                    None => screen_place(work, (bw, bh), (12.0 * scale).round() as i32),
                };
                set_bar_at(win, x, y);
            }
        }
    }
}

/// The monitor Lastshot records (Settings › Screen), as (x, y, w, h) physical pixels.
pub fn recorded_monitor(state: &AppState) -> Option<(i32, i32, u32, u32, String)> {
    let wanted = state.settings.read().monitor_index;
    let monitors = crate::media::recorder::enumerate_monitors();
    monitors
        .iter()
        .find(|m| m.index == wanted)
        .or_else(|| monitors.iter().find(|m| m.primary))
        .or(monitors.first())
        .map(|m| (m.x, m.y, m.width, m.height, m.name.clone()))
}

/// Opens or closes Draw on screen over the recorded screen. Its drawings
/// (and its toolbar) ARE in the recording; the bar is not. Same tools and
/// keys as Draw on screen from the snip bar.
#[tauri::command]
pub async fn set_drawing(app: AppHandle, on: bool) -> Result<(), String> {
    if !on {
        close_drawing(&app);
        emit_state(&app);
        return Ok(());
    }
    // Over the screen the recording is on (an area may be on another one
    // than the replay's).
    let desk = AREA.lock().as_ref().map(|a| a.desk);
    let on_area = desk.and_then(|d| {
        let m = app.monitor_from_point((d.0 + d.2 / 2) as f64, (d.1 + d.3 / 2) as f64).ok().flatten()?;
        Some((m.position().x, m.position().y, m.size().width, m.size().height))
    });
    let (x, y, w, h) = match on_area {
        Some(r) => r,
        None => recorded_monitor(&app.state::<AppState>()).map(|(x, y, w, h, _)| (x, y, w, h)).ok_or("no screen found")?,
    };
    let monitors = vec![crate::snip_geo::MonRect::new(0, 0, w as i32, h as i32)];
    let a = app.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    // Windows are built on the main thread, queued from here (see sync_bar).
    let _ = app.run_on_main_thread(move || {
        let _ = tx.send(crate::present::open(&a, (x, y, w, h), monitors, 0));
    });
    rx.await.map_err(|e| e.to_string())??;
    DRAWING.store(true, Ordering::Relaxed);
    emit_state(&app);
    Ok(())
}

/// A screenshot from the bar. While an area is recorded it is that area as
/// it is right now, saved and copied at once (no overlay, nothing in the
/// recording); otherwise the usual snip opens. Returns what was saved.
#[tauri::command]
pub async fn snap_recording(app: AppHandle) -> Result<Option<crate::snip::SnipDone>, String> {
    let state = app.state::<AppState>();
    let live = state.engine.recording_status().is_some() && AREA.lock().as_ref().is_some_and(|a| a.live.is_some());
    if !live {
        crate::snip::begin(app.clone());
        return Ok(None);
    }
    let engine = Arc::clone(&state.engine);
    let shot = tauri::async_runtime::spawn_blocking(move || engine.area_shot().map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())??;
    let done = crate::snip::deliver_bgra(&app, shot.bgra, shot.width, shot.height).await?;
    Ok(Some(done))
}

/// Closes Draw on screen if the bar opened it (not one the user opened from
/// the snip bar).
fn close_drawing(app: &AppHandle) {
    if DRAWING.swap(false, Ordering::Relaxed) {
        crate::present::present_close(app.clone());
    }
}

/// Marks this moment from the hotkey (the replay and the recording).
pub fn mark_now(app: &AppHandle) {
    crate::marks::press(app, true);
}

/// Mutes or unmutes the microphone in the recording (the hotkey).
pub fn toggle_rec_mic(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        set_mic_muted(app.clone(), state, !crate::media::voice::mic_muted_in_clips());
    }
}

/// Keeps a helper window (control bar, snip overlay, frames) out of Alt+Tab
/// and the taskbar, so switching away from Lastshot never lands on it.
///
/// tao gives every window without an owner WS_EX_APPWINDOW and writes the
/// whole extended style again whenever the window is shown, hidden, put on
/// top or made click-through, which used to undo a one-off change: a shown
/// helper window (or a frame, which never had it) was an Alt+Tab target that
/// cannot be seen or take the focus, so the first Alt+Tab seemed to do
/// nothing. A window subclass now keeps WS_EX_TOOLWINDOW on and
/// WS_EX_APPWINDOW off through every later style change.
pub fn hide_from_alt_tab(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        let h = hwnd.0 as isize;
        let apply = move || unsafe { alt_tab::keep_tool_window(h) };
        // A subclass must be set on the window's own thread.
        if win.run_on_main_thread(apply).is_err() {
            unsafe { alt_tab::keep_tool_window(h) };
        }
    }
    #[cfg(not(windows))]
    let _ = win;
}

/// The part of the desktop a running recording's own things take up: the
/// recorded area and the control bar (None when neither is there).
pub fn occupied(app: &AppHandle) -> Option<crate::snip_geo::MonRect> {
    use crate::snip_geo::MonRect;
    let area = AREA.lock().as_ref().map(|a| MonRect::new(a.desk.0, a.desk.1, a.desk.2, a.desk.3));
    let bar = app
        .get_webview_window(BAR_LABEL)
        .filter(|w| w.is_visible().unwrap_or(false))
        .and_then(|w| Some((w.outer_position().ok()?, w.outer_size().ok()?)))
        .map(|(p, s)| MonRect::new(p.x, p.y, s.width as i32, s.height as i32));
    match (area, bar) {
        (Some(a), Some(b)) => Some(a.union(&b)),
        (a, b) => a.or(b),
    }
}

/// Keeps a full-screen overlay window under the control bar, so the bar's
/// Stop is always reachable while drawing.
pub fn keep_below_bar(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        let h = hwnd.0 as isize;
        let apply = move || unsafe { alt_tab::keep_below_bar(h) };
        if win.run_on_main_thread(apply).is_err() {
            unsafe { alt_tab::keep_below_bar(h) };
        }
    }
    #[cfg(not(windows))]
    let _ = win;
}

#[cfg(windows)]
pub(crate) mod alt_tab {
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, STYLESTRUCT, WM_STYLECHANGING, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    };

    const SUBCLASS_ID: usize = 0x4C53_5457; // "LSTW"
    const BELOW_BAR_ID: usize = 0x4C53_4242; // "LSBB"

    /// The control bar's window (0 = none). Draw on screen stays under it.
    pub static BAR_HWND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

    /// Keeps a full-screen overlay (Draw on screen) right under the control
    /// bar whenever Windows reorders it (a click on the drawing brings it to
    /// the front of the always-on-top windows, which used to bury the bar
    /// and its Stop button).
    unsafe extern "system" fn below_bar(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, _data: usize) -> LRESULT {
        use windows::Win32::UI::WindowsAndMessaging::{IsWindowVisible, SWP_NOZORDER, WINDOWPOS, WM_WINDOWPOSCHANGING};
        if msg == WM_WINDOWPOSCHANGING && lparam.0 != 0 {
            let bar = HWND(BAR_HWND.load(std::sync::atomic::Ordering::Relaxed) as _);
            if !bar.0.is_null() && bar != hwnd && IsWindowVisible(bar).as_bool() {
                let wp = &mut *(lparam.0 as *mut WINDOWPOS);
                wp.hwndInsertAfter = bar;
                wp.flags &= !SWP_NOZORDER;
            }
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// # Safety
    /// `h` must be a window of this process; call on its thread.
    pub unsafe fn keep_below_bar(h: isize) {
        let _ = SetWindowSubclass(HWND(h as _), Some(below_bar), BELOW_BAR_ID, 0);
    }

    /// The extended style a helper window must keep.
    pub fn tool_style(ex: u32) -> u32 {
        (ex | WS_EX_TOOLWINDOW.0) & !WS_EX_APPWINDOW.0
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, _data: usize) -> LRESULT {
        if msg == WM_STYLECHANGING && wparam.0 as i32 == GWL_EXSTYLE.0 && lparam.0 != 0 {
            let ss = &mut *(lparam.0 as *mut STYLESTRUCT);
            ss.styleNew = tool_style(ss.styleNew);
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// # Safety
    /// `h` must be a window of this process; call on its thread.
    pub unsafe fn keep_tool_window(h: isize) {
        let hwnd = HWND(h as _);
        let _ = SetWindowSubclass(hwnd, Some(proc), SUBCLASS_ID, 0);
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let want = tool_style(ex);
        if want != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want as isize);
        }
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn tool_windows_never_keep_the_app_window_bit() {
            assert_eq!(super::tool_style(0x0004_0000 | 0x0800_0000), 0x0000_0080 | 0x0800_0000);
            assert_eq!(super::tool_style(0x80), 0x80);
        }
    }
}

/// Hotkey / tray: start when idle, stop when recording, cancel a countdown.
pub fn toggle(app: AppHandle) {
    if COUNTDOWN.lock().is_some() {
        COUNTDOWN_CANCEL.store(true, Ordering::Release);
        return;
    }
    // The record key while a recording is cut to its area is its Cancel
    // (the whole screen is kept, R-036); while one is being saved it is the
    // same stop pressed twice, and it says so instead of starting a second
    // recording over the first one's finishing.
    if stopping() {
        if cancel_area_crop() {
            log::info!("[lastshot] the record key cancelled the cut to the area");
        } else if FINISHING.lock().is_some() {
            notice(&app, "The last recording is still being saved. Press again in a moment to record.", "info");
        }
        return;
    }
    tauri::async_runtime::spawn(async move {
        let recording = app
            .try_state::<AppState>()
            .and_then(|s| s.engine.recording_status())
            .is_some();
        let r = if recording {
            stop(&app).await.map(|_| ())
        } else {
            start(&app).await.map(|_| ())
        };
        match r {
            Err(e) if e == COUNTDOWN_CANCELLED || e == STOP_IN_PROGRESS || e.starts_with("A recording is already starting") => {}
            Err(e) => {
                // A recording that could not be finished is never silent, also
                // over a game (the error sound, the red card or a notification).
                if recording {
                    crate::save_card::failed(&app, "Recording not finished", &e);
                }
                let _ = app.emit(EVT_ERROR, e);
            }
            Ok(()) => {}
        }
    });
}

#[tauri::command]
pub async fn start_recording(app: AppHandle) -> Result<RecordingStatus, String> {
    start(&app).await
}

#[tauri::command]
pub async fn stop_recording(app: AppHandle) -> Result<ClipMetadata, String> {
    stop(&app).await
}

#[tauri::command]
pub fn pause_recording(app: AppHandle, state: State<'_, AppState>, paused: bool) -> Result<(), String> {
    if !state.engine.set_recording_paused(paused) {
        return Err("Not recording".into());
    }
    crate::area_frame::set_paused(&app, paused);
    emit_state(&app);
    Ok(())
}

#[tauri::command]
pub fn get_bar_state(state: State<'_, AppState>) -> BarState {
    bar_state(&state)
}

/// Mutes the microphone in replays and recordings until unmuted (the saved
/// volume setting is kept).
#[tauri::command]
pub fn set_mic_muted(app: AppHandle, state: State<'_, AppState>, muted: bool) {
    crate::media::voice::set_mic_muted_in_clips(muted);
    let (game, mic) = {
        let s = state.settings.read();
        (s.game_volume, s.mic_volume)
    };
    state.engine.set_audio_volumes(game, if muted { 0 } else { mic });
    emit_state(&app);
}

/// Keeps the saved mic volume from overriding a mute.
pub fn effective_mic_volume(volume: u32) -> u32 {
    crate::media::voice::effective_mic_volume(volume)
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    crate::startup::show_main(&app);
}

// ------------------------------------------------------------- control bar

/// Shows or hides the bar for the "Control bar" setting and the current
/// recording state.
pub fn sync_bar(app: &AppHandle) {
    // Studio layers follow recording too.
    crate::ext::studio_sync(app);
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let mode = state.settings.read().control_bar.clone();
    let recording = state.engine.recording_status().is_some();
    let busy = recording || FINISHING.lock().is_some() || COUNTDOWN.lock().is_some();
    // The saved card keeps the bar a little longer (unless the bar is off altogether).
    let saved = SAVED.lock().is_some() && app.get_webview_window(BAR_LABEL).is_some();
    let want = (match mode.as_str() {
        "always" => true,
        "recording" => busy,
        _ => false,
    // An area recording always has its bar (Stop is on it), whatever the setting.
    // It stays through the stop (the area is forgotten before the file is
    // done) so the saved card has a bar to show on.
    } || (busy && (BAR_WANTED.load(Ordering::Relaxed) || AREA.lock().is_some() || BAR_AT.lock().is_some()))
        || saved)
        && !BAR_HIDDEN.load(Ordering::Relaxed);
    let h = app.clone();
    // Always queue it from a worker thread: called from a sync command (which
    // runs on the main thread), `run_on_main_thread` would build the window
    // right there, and building a webview inside a command deadlocks on Windows.
    tauri::async_runtime::spawn(async move {
        let h2 = h.clone();
        let _ = h.run_on_main_thread(move || {
            if want {
                if let Err(e) = open_bar(&h2) {
                    log::warn!("[lastshot] control bar: {e}");
                }
            } else if let Some(w) = h2.get_webview_window(BAR_LABEL) {
                let _ = w.close();
                BAR_AT.lock().take();
            }
            // Closing is asynchronous: the window still exists right after
            // close(), so go by what was asked.
            BAR_OPEN.store(want && h2.get_webview_window(BAR_LABEL).is_some(), Ordering::Relaxed);
            emit_state(&h2);
        });
    });
}

/// The control bar is a topmost window: over a full-screen game it would
/// keep the game composed (no independent flip, more latency) for the whole
/// recording. While an app fills the bar's screen, the bar is hidden (the
/// record key still stops); it comes back, without the activation, when the
/// app leaves the front. Runs while the bar's window exists.
/// Set when the bar was opened over a full-screen app and never shown.
static BAR_HELD: AtomicBool = AtomicBool::new(false);

fn watch_bar_over_games(app: &AppHandle) {
    static WATCHING: AtomicBool = AtomicBool::new(false);
    if WATCHING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut hidden = false;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            let Some(w) = app.get_webview_window(BAR_LABEL) else { break };
            if BAR_HELD.swap(false, Ordering::AcqRel) {
                hidden = true;
            }
            #[cfg(windows)]
            {
                use windows::Win32::Foundation::{HWND, RECT};
                use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsWindowVisible, ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE};
                let Ok(h) = w.hwnd() else { break };
                let h = HWND(h.0 as _);
                let mut r = RECT::default();
                let _ = unsafe { GetWindowRect(h, &mut r) };
                let (cx, cy) = ((r.left + r.right) / 2, (r.top + r.bottom) / 2);
                let over = crate::frames::front().and_then(|f| f.kind.map(|k| (f.monitor, k))).filter(|(m, _)| cx >= m.0 && cx < m.2 && cy >= m.1 && cy < m.3);
                // Shown again by a placement meanwhile: hidden again.
                let visible = unsafe { IsWindowVisible(h) }.as_bool();
                if let Some((_, k)) = over.filter(|_| visible) {
                    log::info!("[lastshot] control bar hidden: a full-screen app is in front on its screen ({})", k.name());
                    let _ = unsafe { ShowWindow(h, SW_HIDE) };
                    hidden = true;
                } else if over.is_none() && hidden {
                    log::info!("[lastshot] control bar back: no full-screen app in front on its screen");
                    let _ = unsafe { ShowWindow(h, SW_SHOWNOACTIVATE) };
                    hidden = false;
                }
            }
            #[cfg(not(windows))]
            let _ = (&w, &mut hidden);
        }
        WATCHING.store(false, Ordering::Release);
    });
}

fn open_bar(app: &AppHandle) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(BAR_LABEL) {
        place_bar(app, &w, false);
        return Ok(());
    }
    let (bw, bh) = (BAR_W, BAR_H);
    let win = tauri::WebviewWindowBuilder::new(app, BAR_LABEL, tauri::WebviewUrl::default())
        .title("Lastshot controls")
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .focused(false)
        .visible(false)
        .inner_size(bw, bh)
        .background_color(tauri::window::Color(24, 26, 32, 255))
        .build()?;
    hide_from_alt_tab(&win);
    place_bar(app, &win, true);
    watch_bar_over_games(app);
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            ShowWindow, SW_SHOWNOACTIVATE,
        };
        let h = HWND(hwnd.0 as _);
        unsafe {
            // Never in a capture; shown without taking focus from a game.
            crate::floating::exclude_hwnd(h.0 as isize);
            // Over a full-screen app on its screen it is not shown at all
            // (the watcher shows it once the app leaves the front).
            let mut r = windows::Win32::Foundation::RECT::default();
            let _ = windows::Win32::UI::WindowsAndMessaging::GetWindowRect(h, &mut r);
            let (cx, cy) = ((r.left + r.right) / 2, (r.top + r.bottom) / 2);
            let over = crate::frames::front().filter(|f| f.kind.is_some()).filter(|f| cx >= f.monitor.0 && cx < f.monitor.2 && cy >= f.monitor.1 && cy < f.monitor.3);
            if let Some(f) = over {
                log::info!("[lastshot] control bar held: {} fills its screen ({})", f.what, f.kind.map(|k| k.name()).unwrap_or(""));
                BAR_HELD.store(true, Ordering::Release);
            } else {
                let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
            }
        }
        alt_tab::BAR_HWND.store(hwnd.0 as isize, Ordering::Relaxed);
        return Ok(());
    }
    win.show()
}


/// Records the whole screen or one window / app (Home, Studio).
#[tauri::command]
pub async fn start_recording_source(
    app: AppHandle,
    source: crate::media::CaptureSource,
) -> Result<RecordingStatus, String> {
    start_source(&app, source).await
}

/// Changes what Lastshot captures without starting a recording.
#[tauri::command]
pub async fn set_capture_source(app: AppHandle, source: crate::media::CaptureSource) -> Result<(), String> {
    set_source(&app, source).await
}

// ------------------------------------------------------------- notices

#[derive(Clone, Serialize)]
struct Notice {
    message: String,
    level: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<NoticeAction>,
}

/// A notice's one button: puts settings back (`patch`, the app's own
/// camelCase names), through the same path as the Settings page.
#[derive(Clone, Serialize)]
struct NoticeAction {
    label: String,
    patch: serde_json::Value,
}

/// A toast in the main window ("info" or "warning").
pub fn notice(app: &AppHandle, message: impl Into<String>, level: &'static str) {
    let message = message.into();
    log::info!("[lastshot] notice: {message}");
    let _ = app.emit(EVT_NOTICE, Notice { message, level, action: None });
}

/// `notice` with a button that changes settings ("Keep top right").
pub fn notice_with_setting(app: &AppHandle, message: impl Into<String>, level: &'static str, label: &str, patch: serde_json::Value) {
    let message = message.into();
    log::info!("[lastshot] notice: {message} [{label}]");
    let _ = app.emit(EVT_NOTICE, Notice { message, level, action: Some(NoticeAction { label: label.to_string(), patch }) });
}

// ------------------------------------------------------------- countdown

const COUNTDOWN_CANCELLED: &str = "Countdown cancelled";

/// The screen being recorded (left, top, right, bottom), where the countdown
/// number goes: the area's screen, or the one Lastshot records.
fn countdown_screen(app: &AppHandle, area: Option<&Area>) -> Option<(i32, i32, i32, i32)> {
    if let Some(a) = area {
        let m = app.monitor_from_point((a.desk.0 + a.desk.2 / 2) as f64, (a.desk.1 + a.desk.3 / 2) as f64).ok().flatten()?;
        let (p, s) = (m.position(), m.size());
        return Some((p.x, p.y, p.x + s.width as i32, p.y + s.height as i32));
    }
    recorded_monitor(&app.state::<AppState>()).map(|(x, y, w, h, _)| (x, y, x + w as i32, y + h as i32))
}

/// Counts down in the bar, on Home and, when no full-screen app is in front
/// on that screen, as a big number on the screen being recorded (left out of
/// the recording, never focused); Err when cancelled.
async fn run_countdown(app: &AppHandle, secs: u32, screen: Option<(i32, i32, i32, i32)>) -> Result<(), String> {
    COUNTDOWN_CANCEL.store(false, Ordering::Release);
    *COUNTDOWN.lock() = Some(secs);
    BAR_HIDDEN.store(false, Ordering::Relaxed);
    sync_bar(app);
    let h = app.clone();
    let r = tauri::async_runtime::spawn_blocking(move || {
        for left in (1..=secs).rev() {
            *COUNTDOWN.lock() = Some(left);
            emit_state(&h);
            if let Some(sc) = screen {
                // Any window covering that screen, in front or not: no overlay over a game.
                if !crate::countdown_overlay::game_covers(sc) {
                    crate::countdown_overlay::show(&h, sc, left);
                } else {
                    crate::countdown_overlay::hide(&h);
                }
            }
            for _ in 0..10 {
                if COUNTDOWN_CANCEL.load(Ordering::Acquire) {
                    return Err(COUNTDOWN_CANCELLED.to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
        Ok(())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    *COUNTDOWN.lock() = None;
    crate::countdown_overlay::hide(app);
    if r.is_err() {
        sync_bar(app);
        emit_state(app);
    }
    r
}

#[tauri::command]
pub fn cancel_record_countdown() {
    if COUNTDOWN.lock().is_some() {
        COUNTDOWN_CANCEL.store(true, Ordering::Release);
    }
}

// ------------------------------------------------------------- pause

/// Hotkey / bar: pause a running recording, or resume a paused one.
pub fn toggle_pause(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    if let Some(r) = state.engine.recording_status() {
        state.engine.set_recording_paused(!r.paused);
        crate::area_frame::set_paused(app, !r.paused);
        emit_state(app);
    }
}

#[tauri::command]
pub fn toggle_pause_recording(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if state.engine.recording_status().is_none() {
        return Err("Not recording".into());
    }
    toggle_pause(&app);
    Ok(())
}

// ------------------------------------------------------------- file names

/// What the file name tokens are filled from.
pub struct NameParts<'a> {
    pub app: &'a str,
    pub when: chrono::DateTime<chrono::Local>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub codec: &'a str,
}

pub const FILE_NAME_TOKENS: [&str; 13] =
    ["app", "game", "date", "time", "year", "month", "day", "hour", "minute", "second", "res", "fps", "codec"];

/// The deepest layout a name may make: folders, then the file.
const MAX_NAME_PARTS: usize = 6;
/// A path longer than this fails in many Windows apps (MAX_PATH is 260).
const MAX_PATH_CHARS: usize = 240;
/// Windows' classic path limit, less the terminating character.
const MAX_WIN_PATH: usize = 259;

/// The file name (without extension) a template gives, or why it can't be
/// one: `{app} Recording {date} {time}` -> `Roblox Recording 2026-11-17 20-15-03`.
/// A slash in the template makes a subfolder: `{game}/{date}/{time}` ->
/// `Roblox/2026-11-17/20-15-03` (always with `/`; every part is a valid
/// Windows name and none can climb out of the recordings folder).
pub fn render_file_name(template: &str, p: &NameParts) -> Result<String, String> {
    let parts: Vec<&str> = template.split(['/', '\\']).collect();
    if parts.len() > 1 {
        if parts.len() > MAX_NAME_PARTS {
            return Err(format!("At most {} folders deep.", MAX_NAME_PARTS - 1));
        }
        if parts[0].trim().is_empty() {
            return Err("Start with a folder name, not a slash.".into());
        }
        if parts[..parts.len() - 1].iter().any(|s| s.trim().is_empty()) {
            return Err("A folder in the name is empty (two slashes in a row).".into());
        }
        if parts[parts.len() - 1].trim().is_empty() {
            return Err("The file name is empty: nothing after the last slash.".into());
        }
    }
    let mut out = Vec::with_capacity(parts.len());
    for part in parts {
        out.push(render_part(part, p)?);
    }
    let name = out.join("/");
    if name.chars().count() > MAX_PATH_CHARS {
        return Err(format!("The name is too long ({MAX_PATH_CHARS} characters at most with its folders)."));
    }
    Ok(name)
}

/// One part of a template (a folder or the file name) with its tokens filled in.
fn render_part(template: &str, p: &NameParts) -> Result<String, String> {
    let mut out = String::new();
    let mut rest = template;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let j = after.find('}').ok_or("A { has no closing }.")?;
        let token = after[..j].trim().to_ascii_lowercase();
        let v = match token.as_str() {
            "app" | "game" => crate::appname::sanitize(p.app),
            "date" => p.when.format("%Y-%m-%d").to_string(),
            "time" => p.when.format("%H-%M-%S").to_string(),
            "year" => p.when.format("%Y").to_string(),
            "month" => p.when.format("%m").to_string(),
            "day" => p.when.format("%d").to_string(),
            "hour" => p.when.format("%H").to_string(),
            "minute" => p.when.format("%M").to_string(),
            "second" => p.when.format("%S").to_string(),
            "res" => format!("{}x{}", p.width, p.height),
            "fps" => p.fps.to_string(),
            "codec" => p.codec.replace('.', ""),
            _ => {
                let list: Vec<String> = FILE_NAME_TOKENS.iter().map(|t| format!("{{{t}}}")).collect();
                return Err(format!("Unknown name part {{{token}}}. These work: {}.", list.join(" ")));
            }
        };
        out.push_str(&v);
        rest = &after[j + 1..];
    }
    if rest.contains('}') {
        return Err("A } has no opening {.".into());
    }
    out.push_str(rest);
    let name = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let name = name.trim_end_matches(['.', ' ']).to_string();
    if name.is_empty() {
        return Err("The file name is empty.".into());
    }
    if name.chars().all(|c| c == '.') {
        return Err("A folder can't be . or .. .".into());
    }
    if name.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_control()) {
        return Err("A file name can't contain : * ? \" < > |".into());
    }
    let upper = name.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("");
    if ["CON", "PRN", "AUX", "NUL"].contains(&stem)
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit())
    {
        return Err(format!("Windows keeps the name {name} for itself."));
    }
    if name.chars().count() > 180 {
        return Err("A name is too long (180 characters at most).".into());
    }
    Ok(name)
}

fn sample_parts() -> NameParts<'static> {
    NameParts { app: "Roblox", when: chrono::Local::now(), width: 1920, height: 1080, fps: 60, codec: "H.264" }
}

/// Settings check: the template makes a valid file name.
pub fn check_file_name_template(template: &str) -> Result<(), String> {
    render_file_name(template, &sample_parts()).map(|_| ())
}

/// The file name a template gives right now (Settings preview).
#[tauri::command]
pub fn preview_record_file_name(state: State<'_, AppState>, template: String) -> Result<String, String> {
    let (app_name, game) = crate::commands::resolve_app_and_folder(&state, None);
    let stats = state.engine.stats();
    let out = state.output_dir();
    let s = state.settings.read();
    let parts = NameParts {
        app: &app_name,
        when: chrono::Local::now(),
        width: if stats.width > 0 { stats.width } else { 1920 },
        height: if stats.height > 0 { stats.height } else { 1080 },
        fps: if stats.target_fps > 0 { stats.target_fps } else { s.target_fps },
        codec: if stats.width > 0 { stats.encoder.codec.as_str() } else { s.codec.as_str() },
    };
    let t = if template.trim().is_empty() { crate::settings::DEFAULT_RECORD_FILE_NAME } else { template.trim() };
    let name = render_file_name(t, &parts)?;
    // The whole path it would get: the recordings folder, the game folder
    // unless the template has folders of its own, then the name.
    let rec = s.recording_dir.trim();
    let base = if rec.is_empty() { out } else { PathBuf::from(rec) };
    let base = match &game {
        Some(g) if !t.contains(['/', '\\']) => base.join(g),
        _ => base,
    };
    let path = base.join(format!("{name}.{}", s.recording_format.extension()));
    Ok(path.to_string_lossy().replace('/', "\\"))
}

/// Where a new recording goes: `name.ext`, or with " 2", " 3"... when that
/// exists; with "overwrite", the old file goes to the Recycle Bin first.
fn pick_path(dir: &Path, name: &str, ext: &str, if_exists: &str) -> Result<PathBuf, String> {
    pick_path_with(dir, name, ext, if_exists, |p| crate::library_ops::recycle(&[p.to_string()]).map(|_| ()))
}

/// "If the name is taken: overwrite" moves the old file to the Recycle Bin.
/// On a drive without one (USB, NAS, mapped share) the old file is replaced
/// for good: the user chose "overwrite" for this name in Settings (the same
/// consent as Windows' "Replace the file"), the file is Lastshot's own earlier
/// recording of that name, and a recording starting from a hotkey (often in a
/// game) cannot stop to ask. Anything else that goes wrong (locked, denied)
/// falls back to "name 2" so the recording still starts.
fn pick_path_with(dir: &Path, name: &str, ext: &str, if_exists: &str, recycle: impl Fn(&str) -> Result<(), String>) -> Result<PathBuf, String> {
    let first = dir.join(format!("{name}.{ext}"));
    // The whole path counts, with room for " (part 99)", ".partial" and a " 2": over 260
    // characters it fails in Explorer and many apps.
    let room = first.to_string_lossy().chars().count() + " (part 99)".len() + ".partial".len();
    if room > MAX_WIN_PATH {
        return Err(format!(
            "The path would be too long ({} characters of {MAX_WIN_PATH}): {}. Use a shorter folder or file name in Settings.",
            room,
            first.display()
        ));
    }
    // The name may carry subfolders ({game}/{date}): they are made here.
    let folder = first.parent().unwrap_or(dir);
    std::fs::create_dir_all(folder).map_err(|e| format!("Can't make the folder {}: {e}", folder.display()))?;
    if !first.exists() {
        return Ok(first);
    }
    if if_exists == "overwrite" && first.is_file() {
        match recycle(&first.to_string_lossy()) {
            Err(e) if e.starts_with(crate::library_ops::NO_BIN_ERR) => {
                if std::fs::remove_file(&first).is_ok() {
                    log::info!("[lastshot] replaced {} (overwrite; that drive has no Recycle Bin)", first.display());
                }
            }
            Err(e) => log::info!("[lastshot] could not overwrite {}: {e}; using a new name", first.display()),
            Ok(()) => {}
        }
        if !first.exists() {
            return Ok(first);
        }
    }
    let mut n = 2;
    loop {
        let p = dir.join(format!("{name} {n}.{ext}"));
        if !p.exists() {
            return Ok(p);
        }
        n += 1;
    }
}

// ------------------------------------------------------------- journal

/// Recordings being written. A recording still listed at start-up was cut
/// off (crash, power cut, kill) and gets repaired.
fn journal_path() -> PathBuf {
    crate::paths::app_file("recordings-in-progress.txt")
}

static JOURNAL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// One line of the journal. Old journals (one path per line) read as
/// recordings with no tries yet. Tabs never appear in Windows file names.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Journal {
    /// A recording being written (or one whose stop did not finish).
    /// `tries`: start-ups that began repairing it; a repair that crashes
    /// Lastshot is not retried for ever.
    Rec { path: String, tries: u32 },
    /// A whole-screen recording being cut to its area: `src` is the
    /// recording, `tmp` the cut being written, `bak` where `src` waits while
    /// the cut takes its place, `out` the cut's final name.
    Crop { src: String, tmp: String, bak: String, out: String },
}

impl Journal {
    fn rec(path: &Path) -> Self {
        Journal::Rec { path: path.to_string_lossy().to_string(), tries: 0 }
    }
    /// The same entry (a recording's tries do not count).
    fn same(&self, other: &Journal) -> bool {
        match (self, other) {
            (Journal::Rec { path: a, .. }, Journal::Rec { path: b, .. }) => a == b,
            (a, b) => a == b,
        }
    }
    fn parse(line: &str) -> Option<Journal> {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            return None;
        }
        let f: Vec<&str> = line.split('\t').collect();
        match f.as_slice() {
            ["crop", src, tmp, bak, out] => Some(Journal::Crop {
                src: src.to_string(),
                tmp: tmp.to_string(),
                bak: bak.to_string(),
                out: out.to_string(),
            }),
            [path] => Some(Journal::Rec { path: path.trim().to_string(), tries: 0 }),
            [path, tries] => Some(Journal::Rec { path: path.trim().to_string(), tries: tries.trim().parse().unwrap_or(0) }),
            _ => None,
        }
    }
    fn line(&self) -> String {
        match self {
            Journal::Rec { path, tries: 0 } => path.clone(),
            Journal::Rec { path, tries } => format!("{path}\t{tries}"),
            Journal::Crop { src, tmp, bak, out } => format!("crop\t{src}\t{tmp}\t{bak}\t{out}"),
        }
    }
}

fn journal_read_at(p: &Path) -> Vec<Journal> {
    std::fs::read_to_string(p).map(|t| t.lines().filter_map(Journal::parse).collect()).unwrap_or_default()
}

/// Writes the whole list to a temporary file and renames it over the
/// journal, so a crash mid-write leaves the old list or the new one, never
/// half of one (R-042).
fn journal_write_at(p: &Path, list: &[Journal]) {
    if list.is_empty() {
        let _ = std::fs::remove_file(p);
        return;
    }
    if let Some(d) = p.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let tmp = p.with_extension("txt.tmp");
    let text: String = list.iter().map(|e| e.line() + "\n").collect();
    let ok = std::fs::write(&tmp, text.as_bytes()).is_ok() && std::fs::rename(&tmp, p).is_ok();
    if !ok {
        let _ = std::fs::remove_file(&tmp);
        // Better a plain write than no journal at all.
        if let Err(e) = std::fs::write(p, text.as_bytes()) {
            log::warn!("[lastshot] the recordings journal could not be written: {e}");
        }
    }
}

fn journal_add_at(p: &Path, e: Journal) {
    let _g = JOURNAL.lock();
    let mut list = journal_read_at(p);
    if !list.iter().any(|x| x.same(&e)) {
        list.push(e);
        journal_write_at(p, &list);
    }
}

fn journal_remove_at(p: &Path, e: &Journal) {
    let _g = JOURNAL.lock();
    let list = journal_read_at(p);
    let kept: Vec<Journal> = list.iter().filter(|x| !x.same(e)).cloned().collect();
    if kept.len() != list.len() {
        journal_write_at(p, &kept);
    }
}

pub(crate) fn journal_add(path: &Path) {
    journal_add_at(&journal_path(), Journal::rec(path));
}

pub(crate) fn journal_remove(path: &Path) {
    journal_remove_at(&journal_path(), &Journal::rec(path));
}

/// Start-ups that may try to repair one cut-off recording: a repair that
/// takes Lastshot down with it is not tried a fourth time.
const REPAIR_TRIES: u32 = 3;

/// At start-up, the entries to look at now. Every recording's try count
/// goes up and is written back BEFORE any repair starts, and nothing is
/// removed here: each entry goes only once it is handled, so a crash during
/// a repair leaves the rest (and that one) for the next start (B-29).
fn journal_take_for_recovery(p: &Path) -> Vec<Journal> {
    let _g = JOURNAL.lock();
    let list: Vec<Journal> = journal_read_at(p)
        .into_iter()
        .map(|e| match e {
            Journal::Rec { path, tries } => Journal::Rec { path, tries: tries + 1 },
            c => c,
        })
        .collect();
    if !list.is_empty() {
        journal_write_at(p, &list);
    }
    list
}

/// What happened to one cut-off recording, in the user's words.
#[derive(Debug, PartialEq, Eq)]
enum Recovered {
    /// Nothing to say (the file is gone, or it was fine).
    Quiet,
    Repaired(String),
    Warn(String),
}

/// Repairs one cut-off recording (`tries`: this is the n-th start-up that tries).
fn recover_one(path: &Path, tries: u32, remux_mkv: bool) -> Recovered {
    use crate::media::container::remux::{self, Need};
    if !path.exists() {
        return Recovered::Quiet;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if tries > REPAIR_TRIES {
        return Recovered::Warn(format!(
            "{name} was cut off and repairing it failed {REPAIR_TRIES} times, so Lastshot stopped trying. The file is kept: right-click it in Clips > Repair."
        ));
    }
    let d = match remux::diagnose(path) {
        Ok(d) => d,
        // R-039: the file stays; say so instead of only logging it.
        Err(e) => {
            log::warn!("[lastshot] cut-off recording {}: {e}", path.display());
            return Recovered::Warn(format!("{name} was cut off and could not be read ({e}). The file is kept."));
        }
    };
    let r = match d.need {
        Need::RepairInPlace => remux::fix(path, &mut |_| {}),
        Need::Remux if d.container == "mkv" && remux_mkv => remux::fix(path, &mut |_| {}),
        // R-040: an MKV plays as it is; say it was cut off.
        Need::Remux if d.container == "mkv" => {
            return Recovered::Warn(format!(
                "{name} was cut off (Lastshot or Windows closed while recording). It plays as it is, up to {}.",
                fmt_secs(d.seconds)
            ))
        }
        Need::Unfixable => return Recovered::Warn(format!("{name} was cut off before anything could be saved.")),
        Need::Nothing | Need::Remux => return Recovered::Quiet,
    };
    match r {
        Ok(f) => Recovered::Repaired(format!(
            "{name} was cut off (Lastshot or Windows closed while recording) and has been repaired: {} saved.",
            fmt_secs(f.seconds)
        )),
        Err(e) => Recovered::Warn(format!("{name} was cut off and could not be repaired ({e}). It is kept and may still play.")),
    }
}

/// At start-up: finishes what the last run left half done. Cut-off
/// recordings are repaired (they play already; this adds the normal index
/// so every app and editor reads them), a cut to the area that did not
/// finish is rolled back or completed, and unfinished replay saves
/// (`.partial`) are cleared away.
pub fn recover_unfinished(app: &AppHandle) {
    let h = app.clone();
    std::thread::spawn(move || {
        let dirs = h.try_state::<AppState>().map(|s| {
            let st = s.settings.read();
            let mut d = vec![s.output_dir()];
            let rec = st.recording_dir.trim();
            if !rec.is_empty() {
                d.push(PathBuf::from(rec));
            }
            d
        });
        let journal = journal_path();
        let list = journal_take_for_recovery(&journal);
        let stale = dirs.map(|d| sweep_partials(&d, &recycle_partials)).unwrap_or(0);
        if stale > 0 {
            log::info!("[lastshot] moved {stale} unfinished save(s) left by the last run to the Recycle Bin");
        }
        if list.is_empty() {
            return;
        }
        // Let the window come up so the notice is seen.
        std::thread::sleep(std::time::Duration::from_secs(3));
        let remux_mkv = h.try_state::<AppState>().map(|s| s.settings.read().remux_mkv).unwrap_or(true);
        let mut fixed = 0;
        for e in list {
            match &e {
                Journal::Rec { path, tries } => match recover_one(Path::new(path), *tries, remux_mkv) {
                    Recovered::Quiet => {}
                    Recovered::Repaired(m) => {
                        fixed += 1;
                        notice(&h, m, "info");
                    }
                    Recovered::Warn(m) => notice(&h, m, "warning"),
                },
                Journal::Crop { src, tmp, bak, out } => {
                    let r = recover_crop(
                        &CropFiles { src: src.into(), tmp: tmp.into(), bak: bak.into(), out: out.into() },
                        &|p: &Path| std::fs::remove_file(p).map_err(|e| e.to_string()),
                    );
                    if let Some(m) = r {
                        notice(&h, m, "info");
                    }
                    fixed += 1;
                }
            }
            // Handled (well or with a notice): off the list.
            journal_remove_at(&journal, &e);
        }
        if fixed > 0 {
            crate::library_feed::rescan();
        }
    });
}

/// Replay saves are written to `<name>.mp4.partial` and renamed when whole
/// (R-009); one left behind by a kill or a crash is not a clip. Looks in the
/// clip folders and one level of game folders, and hands what it finds to
/// `throw_away` (the Recycle Bin). Only Lastshot's own names, only files
/// untouched for a while, and only files nobody has open (a second copy of
/// Lastshot saving slowly into the same folder keeps its file). Returns how
/// many went.
fn sweep_partials(dirs: &[PathBuf], throw_away: &dyn Fn(&[PathBuf]) -> usize) -> usize {
    let mut found = Vec::new();
    let look = |d: &Path, found: &mut Vec<PathBuf>| {
        let Ok(rd) = std::fs::read_dir(d) else { return };
        for e in rd.flatten() {
            let p = e.path();
            if is_partial(&p) && partial_is_abandoned(&p) {
                found.push(p);
            }
        }
    };
    for d in dirs {
        look(d, &mut found);
        if let Ok(rd) = std::fs::read_dir(d) {
            for e in rd.flatten() {
                if e.file_type().is_ok_and(|t| t.is_dir()) {
                    look(&e.path(), &mut found);
                }
            }
        }
    }
    if found.is_empty() {
        return 0;
    }
    throw_away(&found)
}

/// Larger leftovers stay where they are: Windows asks before deleting a file
/// too big for the Recycle Bin, and nothing may pop up at start-up.
const SWEEP_MAX_BYTES: u64 = 2 << 30;

/// Untouched for a while (the file's own time, not the folder listing's,
/// which can lag while a file is open) and openable by nobody else.
fn partial_is_abandoned(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else { return false };
    let old = m
        .modified()
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age >= std::time::Duration::from_secs(10));
    if !m.is_file() || !old || m.len() > SWEEP_MAX_BYTES {
        return false;
    }
    let mut o = std::fs::OpenOptions::new();
    o.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        o.share_mode(0);
    }
    o.open(p).is_ok()
}

/// To the Recycle Bin; on a drive without one they stay (never deleted for good).
fn recycle_partials(paths: &[PathBuf]) -> usize {
    let list: Vec<String> = paths.iter().map(|p| p.to_string_lossy().to_string()).collect();
    match crate::library_ops::recycle(&list) {
        Ok(()) => list.len(),
        Err(e) if e.starts_with(crate::library_ops::NO_BIN_ERR) => {
            let kept = e.lines().count().saturating_sub(1);
            list.len().saturating_sub(kept)
        }
        Err(e) => {
            log::warn!("[lastshot] unfinished saves left by the last run: {e}");
            0
        }
    }
}

/// One of Lastshot's own unfinished saves: a replay Save
/// (`<app> YYYY-MM-DD HH-MM-SS[ (earlier[ N])][_N].mp4.partial`) or a cut to
/// the area (`<recording>_area.mp4.partial`).
fn is_partial(p: &Path) -> bool {
    let Some(name) = p.file_name().map(|n| n.to_string_lossy().to_string()) else { return false };
    let Some(stem) = strip_suffix_ci(&name, ".mp4.partial") else { return false };
    let stem = strip_suffix_ci(stem, "_area").unwrap_or(stem);
    let stem = strip_counter(stem);
    let stem = strip_earlier(stem);
    let b = stem.as_bytes();
    if b.len() < 21 || b[b.len() - 20] != b' ' {
        return false;
    }
    is_stamp_bytes(&b[b.len() - 19..])
}

fn strip_suffix_ci<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
    let cut = s.len().checked_sub(suffix.len())?;
    (s.is_char_boundary(cut) && s[cut..].eq_ignore_ascii_case(suffix)).then(|| &s[..cut])
}

/// `name_2` -> `name` (unique_clip_path's counter).
fn strip_counter(s: &str) -> &str {
    match s.rsplit_once('_') {
        Some((a, n)) if !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()) => a,
        _ => s,
    }
}

/// `name (earlier)` / `name (earlier 2)` -> `name`.
fn strip_earlier(s: &str) -> &str {
    let Some(head) = s.strip_suffix(')') else { return s };
    let Some((a, inner)) = head.rsplit_once(" (") else { return s };
    let ok = inner == "earlier" || inner.strip_prefix("earlier ").is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()));
    if ok { a } else { s }
}

/// `YYYY-MM-DD HH-MM-SS`
fn is_stamp_bytes(b: &[u8]) -> bool {
    b.len() == 19
        && b.iter().enumerate().all(|(i, &c)| match i {
            4 | 7 | 13 | 16 => c == b'-',
            10 => c == b' ',
            _ => c.is_ascii_digit(),
        })
}

fn fmt_secs(s: f64) -> String {
    let s = s.max(0.0).round() as u64;
    if s >= 3600 {
        format!("{}:{:02}:{:02}", s / 3600, (s / 60) % 60, s % 60)
    } else {
        format!("{}:{:02}", s / 60, s % 60)
    }
}

// ------------------------------------------------------------- after stop

/// Makes the stopped file final: finishes an MP4 the writer could not
/// finish (disk full at the very end), and converts an MKV to MP4 when
/// asked (the MKV goes once the MP4 checks out).
async fn finish_file(
    app: &AppHandle,
    write: crate::media::recorder::ClipWriteResult,
) -> Result<crate::media::recorder::ClipWriteResult, String> {
    use crate::media::container::{mkv, mp4, remux};
    let path = PathBuf::from(&write.path);
    let is_mkv = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("mkv"));
    let remux_mkv = app.try_state::<AppState>().map(|s| s.settings.read().remux_mkv).unwrap_or(true);
    if !is_mkv {
        let p = path.clone();
        let usable = tauri::async_runtime::spawn_blocking(move || match remux::diagnose(&p) {
            Ok(d) if d.need == remux::Need::RepairInPlace => {
                if let Err(e) = remux::repair_in_place(&p) {
                    log::warn!("[lastshot] finishing {}: {e}", p.display());
                }
                true
            }
            // Cut off before the first second reached the disk.
            Ok(d) if d.need == remux::Need::Unfixable => {
                let _ = std::fs::remove_file(&p);
                false
            }
            _ => true,
        })
        .await
        .unwrap_or(true);
        if !usable {
            return Err("Nothing was recorded: the file could not be written.".into());
        }
        return Ok(crate::media::recorder::ClipWriteResult {
            size_bytes: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(write.size_bytes),
            ..write
        });
    }
    if !remux_mkv {
        return Ok(write);
    }
    *FINISH_LABEL.lock() = Some("Converting the recording to MP4");
    *FINISHING.lock() = Some(0.0);
    emit_state(app);
    let h = app.clone();
    let src = path.clone();
    let r = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
        let dst = remux::remux_target(&src, true);
        let mut last = -1.0f32;
        remux::remux_to_mp4(&src, &dst, &mut |p| {
            if p - last >= 0.05 {
                last = p;
                *FINISHING.lock() = Some(p);
                emit_state(&h);
            }
        })
        .map_err(|e| e.to_string())?;
        // Only drop the MKV once the MP4 holds every frame.
        let a = mkv::read(&src).map_err(|e| e.to_string())?;
        let b = mp4::read(&dst).map_err(|e| e.to_string())?;
        let frames = |t: &[crate::media::container::TrackData]| t.iter().map(|t| t.samples.len()).sum::<usize>();
        if frames(&a.tracks) != frames(&b.tracks) {
            return Err(format!("the MP4 has {} frames, the MKV {}", frames(&b.tracks), frames(&a.tracks)));
        }
        std::fs::remove_file(&src).map_err(|e| e.to_string())?;
        Ok(dst)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    *FINISHING.lock() = Some(1.0);
    Ok(match r {
        Ok(dst) => crate::media::recorder::ClipWriteResult {
            path: dst.to_string_lossy().to_string(),
            file_name: dst.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            size_bytes: std::fs::metadata(&dst).map(|m| m.len()).unwrap_or(0),
            ..write
        },
        Err(e) => {
            notice(app, format!("Kept the MKV: converting it to MP4 failed ({e}). Right-click it in Clips to try again."), "warning");
            write
        }
    })
}

// ------------------------------------------------------------- watcher

/// Saves a recording that stopped by itself (time or size limit, full disk,
/// drive removed, display change) the way a stop does, and says why. Also
/// keeps the bar's notice and time left fresh.
fn watch(app: &AppHandle, path: String) {
    let h = app.clone();
    std::thread::Builder::new()
        .name("lastshot-rec-watch".into())
        .spawn(move || {
            let mut last_notice: Option<String> = None;
            let mut ticks = 0u32;
            loop {
                std::thread::sleep(std::time::Duration::from_millis(500));
                let Some(state) = h.try_state::<AppState>() else {
                    return;
                };
                let Some(status) = state.engine.recording_status() else {
                    return;
                };
                if status.path != path {
                    return;
                }
                if status.active {
                    ticks += 1;
                    if status.notice != last_notice || (status.seconds_left.is_some() && ticks % 4 == 0) {
                        if let (Some(n), None) = (status.notice.as_ref(), last_notice.as_ref()) {
                            notice(&h, n.clone(), "warning");
                        }
                        last_notice = status.notice.clone();
                        emit_state(&h);
                    }
                    continue;
                }
                let reason = status.ended.clone();
                let r = tauri::async_runtime::block_on(stop(&h));
                match (r, reason) {
                    (Ok(_), Some(why)) => {
                        let level = if why.starts_with("Stopped at") { "info" } else { "warning" };
                        notice(&h, format!("{why} Saved to Clips."), level);
                    }
                    (Ok(_), None) => {}
                    (Err(e), _) if e == STOP_IN_PROGRESS => {}
                    (Err(e), _) => {
                        let _ = h.emit(EVT_ERROR, e);
                    }
                }
                return;
            }
        })
        .ok();
}

// ------------------------------------------------------------- repair

/// What a video file needs (Clips › right-click › Repair / convert to MP4).
#[tauri::command]
pub async fn diagnose_clip(path: String) -> Result<crate::media::container::remux::Diagnosis, String> {
    tauri::async_runtime::spawn_blocking(move || crate::media::container::remux::diagnose(Path::new(&path)).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Clone, Serialize)]
struct RepairProgress {
    path: String,
    progress: f32,
}

/// Repairs a cut-off recording in place, or converts MKV / fragmented /
/// broken MP4 to a normal MP4 next to it.
#[tauri::command]
pub async fn repair_clip(app: AppHandle, path: String) -> Result<crate::media::container::remux::FixResult, String> {
    // Every file of the running recording, parts included: finalising one
    // under its writer would corrupt it.
    if app.state::<AppState>().engine.recording_paths().iter().any(|p| p.to_string_lossy().eq_ignore_ascii_case(&path)) {
        return Err("This file is still being recorded.".into());
    }
    let h = app.clone();
    let r = tauri::async_runtime::spawn_blocking(move || {
        let mut last = -1.0f32;
        let p = path.clone();
        crate::media::container::remux::fix(Path::new(&path), &mut |f| {
            if f - last >= 0.02 || f >= 1.0 {
                last = f;
                let _ = h.emit(EVT_REPAIR_PROGRESS, RepairProgress { path: p.clone(), progress: f });
            }
        })
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    crate::library_feed::touched(&[r.path.clone()]);
    Ok(r)
}

/// Which encoders this PC has, per codec (Settings labels).
#[tauri::command]
pub async fn encoder_caps() -> Result<crate::media::recorder::EncoderCaps, String> {
    tauri::async_runtime::spawn_blocking(crate::media::recorder::encoder_caps).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod overwrite_tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-pick-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn overwrite_on_a_drive_without_a_bin_replaces_the_old_recording() {
        let d = dir("nobin");
        std::fs::write(d.join("Game.mp4"), b"old").unwrap();
        let p = pick_path_with(&d, "Game", "mp4", "overwrite", |p| Err(format!("{}\n{p}", crate::library_ops::NO_BIN_ERR))).unwrap();
        assert_eq!(p, d.join("Game.mp4"));
        assert!(!p.exists(), "the old file is gone, the recording starts under its name");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn overwrite_that_fails_otherwise_picks_name_2() {
        let d = dir("locked");
        std::fs::write(d.join("Game.mp4"), b"old").unwrap();
        let p = pick_path_with(&d, "Game", "mp4", "overwrite", |_| Err("in use".into())).unwrap();
        assert_eq!(p, d.join("Game 2.mp4"));
        assert!(d.join("Game.mp4").exists());
        let p = pick_path_with(&d, "Game", "mp4", "number", |_| unreachable!()).unwrap();
        assert_eq!(p, d.join("Game 2.mp4"));
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod name_tests {
    use super::*;
    use chrono::TimeZone;

    fn parts() -> NameParts<'static> {
        NameParts {
            app: "Roblox",
            when: chrono::Local.with_ymd_and_hms(2026, 11, 17, 20, 15, 3).unwrap(),
            width: 2560,
            height: 1440,
            fps: 144,
            codec: "H.264",
        }
    }

    #[test]
    fn the_bar_sits_under_the_area_or_where_there_is_room() {
        let work = (0, 0, 1920, 1040);
        // Under it, centred.
        assert_eq!(bar_place((400, 200, 800, 400), work, (404, 46), 10), (598, 610));
        // The corner: top right, unless the area is there.
        assert_eq!(corner_place(None, work, (404, 46), 12), (1920 - 404 - 12, 12));
        // The whole screen: bottom middle, above the taskbar.
        assert_eq!(screen_place(work, (404, 46), 12), ((1920 - 404) / 2, work.1 + work.3 - 46 - 12));
        assert_eq!(corner_place(Some((400, 200, 800, 400)), work, (404, 46), 12), (1504, 12));
        assert_eq!(corner_place(Some((1200, 0, 720, 500)), work, (404, 46), 12), (12, 12));
        assert_eq!(corner_place(Some((0, 0, 1920, 600)), work, (404, 46), 12), (1504, work.3 - 46 - 12));
        // An area over the whole screen: top right anyway (the bar is not in captures).
        assert_eq!(corner_place(Some((0, 0, 1920, 1040)), work, (404, 46), 12), (1504, 12));
        // No room below: above it.
        assert_eq!(bar_place((400, 600, 800, 430), work, (404, 46), 10), (598, 544));
        // The area fills the height: inside its bottom edge.
        assert_eq!(bar_place((400, 0, 800, 1040), work, (404, 46), 10), (598, 984));
        // A small area at the left edge: the bar stays whole on the screen.
        assert_eq!(bar_place((0, 100, 120, 80), work, (404, 46), 10), (0, 190));
        // A second screen left of the main one.
        assert_eq!(bar_place((-1000, 100, 300, 200), (-1280, 0, 1280, 984), (404, 46), 10), (-1052, 310));
    }

    #[test]
    fn the_default_template_gives_todays_names() {
        let n = render_file_name(crate::settings::DEFAULT_RECORD_FILE_NAME, &parts()).unwrap();
        assert_eq!(n, crate::appname::file_stem("Roblox", Some("Recording"), parts().when));
        assert_eq!(n, "Roblox Recording 2026-11-17 20-15-03");
    }

    #[test]
    fn every_token_fills_in() {
        let n = render_file_name("{year}{month}{day}_{hour}{minute}{second} {RES} {fps}fps {codec} {app}", &parts()).unwrap();
        assert_eq!(n, "20261117_201503 2560x1440 144fps H264 Roblox");
    }

    #[test]
    fn bad_templates_say_why() {
        assert!(render_file_name("{nope}", &parts()).unwrap_err().contains("{app}"));
        assert!(render_file_name("a {date", &parts()).is_err());
        assert!(render_file_name("a } b", &parts()).is_err());
        assert!(render_file_name("a:b", &parts()).unwrap_err().contains("can't contain"));
        assert!(render_file_name("C:/x", &parts()).unwrap_err().contains("can't contain"));
        assert!(render_file_name("  ", &parts()).is_err());
        assert!(render_file_name("CON", &parts()).is_err());
        assert!(render_file_name(&"x".repeat(200), &parts()).is_err());
        // Spaces from empty parts collapse; trailing dots go.
        assert_eq!(render_file_name("clip  {app}..", &parts()).unwrap(), "clip Roblox");
    }

    #[test]
    fn slashes_make_subfolders_and_cannot_climb_out() {
        let p = parts();
        assert_eq!(render_file_name("{game}/{date}/{time}", &p).unwrap(), "Roblox/2026-11-17/20-15-03");
        assert_eq!(render_file_name("{app}\\Clips \\ {date}", &p).unwrap(), "Roblox/Clips/2026-11-17");
        for bad in ["/x", "\\x", "a//b", "a/", "a/../b", "../a", "a/./b", "a/b/c/d/e/f/g", "a/CON/b", "a/b:c"] {
            assert!(render_file_name(bad, &p).is_err(), "{bad}");
        }
        // A game name with slashes in it stays one folder name.
        let mut q = parts();
        q.app = "AC/DC: Live";
        assert_eq!(render_file_name("{game}/x", &q).unwrap(), "AC DC Live/x");
        assert!(render_file_name(&format!("{}/x", "a".repeat(250)), &p).is_err());
    }

    #[test]
    fn the_whole_path_has_to_fit() {
        let long = std::env::temp_dir().join("x".repeat(200));
        let e = pick_path(&long, &"n".repeat(60), "mp4", "number").unwrap_err();
        assert!(e.contains("too long"), "{e}");
        assert!(!long.exists(), "no folder is made for a path that cannot be used");
    }

    #[test]
    fn marks_go_on_the_part_they_belong_to() {
        let parts = split_marks(&[1.0, 9.0, 10.5, 25.0], &[10.0, 10.0, 5.0]);
        assert_eq!(parts, vec![vec![1.0, 9.0], vec![0.5], vec![5.0]]);
        assert_eq!(split_marks(&[3.0], &[10.0]), vec![vec![3.0]]);
    }

    #[test]
    fn a_subfolder_name_is_made_and_numbered_inside_it() {
        let dir = std::env::temp_dir().join(format!("lastshot-subnames-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let a = pick_path(&dir, "Roblox/2026-11-17/clip", "mp4", "number").unwrap();
        assert_eq!(a, dir.join("Roblox/2026-11-17/clip.mp4"));
        assert!(dir.join("Roblox").join("2026-11-17").is_dir());
        std::fs::write(&a, b"x").unwrap();
        let b = pick_path(&dir, "Roblox/2026-11-17/clip", "mp4", "number").unwrap();
        assert_eq!(b, dir.join("Roblox/2026-11-17/clip 2.mp4"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_game_is_the_first_folder_under_the_recordings_folder() {
        let out = Path::new(r"C:\Clips");
        assert_eq!(game_folder_of(Path::new(r"C:\Clips\Game\2026-11-17\a.mp4"), out, "").as_deref(), Some("Game"));
        assert_eq!(game_folder_of(Path::new(r"C:\Clips\Game\a.mp4"), out, "").as_deref(), Some("Game"));
        assert_eq!(game_folder_of(Path::new(r"C:\Clips\a.mp4"), out, ""), None);
        assert_eq!(game_folder_of(Path::new(r"D:\Rec\G\x\a.mp4"), out, r"D:\Rec").as_deref(), Some("G"));
        assert_eq!(game_folder_of(Path::new(r"E:\Other\a.mp4"), out, "").as_deref(), Some("Other"));
    }

    #[test]
    fn existing_files_get_a_number() {
        let dir = std::env::temp_dir().join(format!("lastshot-names-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let a = pick_path(&dir, "Clip", "mp4", "number").unwrap();
        std::fs::write(&a, b"x").unwrap();
        let b = pick_path(&dir, "Clip", "mp4", "number").unwrap();
        assert_eq!(b.file_name().unwrap(), "Clip 2.mp4");
        std::fs::write(&b, b"x").unwrap();
        assert_eq!(pick_path(&dir, "Clip", "mp4", "number").unwrap().file_name().unwrap(), "Clip 3.mp4");
        // Another container is another file.
        assert_eq!(pick_path(&dir, "Clip", "mkv", "number").unwrap().file_name().unwrap(), "Clip.mkv");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// No recording is ever lost: the journal, the cut to the area and the
/// start-up clean-up, each with a forced failure (R1). Real files in %TEMP%.
#[cfg(test)]
mod never_lose_tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-rec-r1-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn rec(p: &str) -> Journal {
        Journal::Rec { path: p.into(), tries: 0 }
    }

    #[test]
    fn the_journal_keeps_every_entry_until_it_is_handled() {
        let d = dir("journal");
        let j = d.join("recordings-in-progress.txt");
        // An old journal: one path per line.
        std::fs::write(&j, "C:\\clips\\a.mp4\nC:\\clips\\b.mkv\n\n").unwrap();
        journal_add_at(&j, Journal::Crop { src: "s".into(), tmp: "t".into(), bak: "b".into(), out: "o".into() });
        journal_add_at(&j, rec("C:\\clips\\a.mp4")); // no duplicate
        assert_eq!(journal_read_at(&j).len(), 3);
        // Start-up: the tries go up and are on disk BEFORE any repair runs.
        let list = journal_take_for_recovery(&j);
        assert_eq!(list[0], Journal::Rec { path: "C:\\clips\\a.mp4".into(), tries: 1 });
        assert_eq!(journal_read_at(&j), list, "nothing is removed up front (B-29)");
        // A crash now (during the repair of a.mp4) loses nothing: the next
        // start sees all three again, a.mp4 with a second try.
        let again = journal_take_for_recovery(&j);
        assert_eq!(again[0], Journal::Rec { path: "C:\\clips\\a.mp4".into(), tries: 2 });
        assert_eq!(again.len(), 3);
        // Handled one by one.
        journal_remove_at(&j, &again[0]);
        assert_eq!(journal_read_at(&j).len(), 2);
        assert!(!journal_read_at(&j).iter().any(|e| e.same(&rec("C:\\clips\\a.mp4"))));
        journal_remove_at(&j, &again[1]);
        journal_remove_at(&j, &again[2]);
        assert!(!j.exists(), "an empty journal is no file");
        // Written through a temporary file: none is left behind.
        journal_add_at(&j, rec("x"));
        assert!(!j.with_extension("txt.tmp").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_repair_that_keeps_failing_is_given_up_and_the_file_kept() {
        let d = dir("tries");
        let p = d.join("cut off.mp4");
        std::fs::write(&p, b"not a video at all").unwrap();
        match recover_one(&p, REPAIR_TRIES + 1, true) {
            Recovered::Warn(m) => assert!(m.contains("stopped trying") && m.contains("kept"), "{m}"),
            other => panic!("{other:?}"),
        }
        // A file that cannot be read is kept and said (R-039).
        match recover_one(&p, 1, true) {
            Recovered::Warn(m) => assert!(m.contains("cut off.mp4"), "{m}"),
            other => panic!("{other:?}"),
        }
        assert!(p.exists());
        assert_eq!(recover_one(&d.join("gone.mp4"), 1, true), Recovered::Quiet);
        let _ = std::fs::remove_dir_all(&d);
    }

    fn crop_files(d: &Path, src: &str) -> CropFiles {
        let f = CropFiles::for_recording(&d.join(src));
        std::fs::write(&f.src, b"whole screen").unwrap();
        std::fs::write(&f.tmp, b"the cut").unwrap();
        f
    }

    fn ok(_: &Path) -> Result<(), String> {
        Ok(())
    }
    fn rm(p: &Path) -> Result<(), String> {
        std::fs::remove_file(p).map_err(|e| e.to_string())
    }

    #[test]
    fn the_cut_to_the_area_replaces_the_recording_only_when_it_is_in_place() {
        let d = dir("crop");
        // Works: the cut has the recording's name, nothing else is left.
        let f = crop_files(&d, "Game Recording.mp4");
        assert_eq!(f.out, f.src);
        assert!(f.tmp.to_string_lossy().ends_with("_area.mp4.partial"));
        swap_in_crop(&f, &|_| Ok(()), &rm).unwrap();
        assert_eq!(std::fs::read(&f.out).unwrap(), b"the cut");
        assert!(!f.bak.exists() && !f.tmp.exists());

        // The check fails (a short cut): the recording is untouched (B-01).
        let f = crop_files(&d, "Short.mp4");
        let e = swap_in_crop::<()>(&f, &|_| Err("the cut is 0:03 long, the recording 1:00".into()), &rm).unwrap_err();
        assert!(e.contains("0:03"));
        assert_eq!(std::fs::read(&f.src).unwrap(), b"whole screen");

        // The rename of the cut fails after the recording moved aside: the
        // recording goes back (R-035: it used to be deleted first).
        let f = crop_files(&d, "Rename fails.mp4");
        let e = swap_in_crop(&f, &|p| std::fs::remove_file(p).map_err(|e| e.to_string()), &rm).unwrap_err();
        assert!(e.contains("could not take the recording's place"), "{e}");
        assert_eq!(std::fs::read(&f.src).unwrap(), b"whole screen");
        assert!(!f.bak.exists());

        // Both renames fail (something takes the recording's name while it is
        // aside): the error says where it is and marks it stranded, so the
        // journal entry stays and no clip points at the missing name; the
        // next start puts it back.
        let f = crop_files(&d, "Both fail.mp4");
        let tries = std::sync::atomic::AtomicUsize::new(0);
        let only_aside = |a: &Path, b: &Path| -> std::io::Result<()> {
            if a == f.src.as_path() {
                return std::fs::rename(a, b);
            }
            tries.fetch_add(1, Ordering::Relaxed);
            Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
        };
        let e = swap_in_crop_with(&f, &|_| Ok(()), &rm, &only_aside).unwrap_err();
        assert!(e.starts_with(CROP_STRANDED), "{e}");
        assert!(e.contains(&f.bak.display().to_string()), "the notice says where it is: {e}");
        assert!(tries.load(Ordering::Relaxed) > 2, "putting it back is retried");
        assert_eq!(std::fs::read(&f.bak).unwrap(), b"whole screen");
        assert!(recover_crop(&f, &ok).unwrap().contains("whole screen is kept"));
        assert_eq!(std::fs::read(&f.src).unwrap(), b"whole screen");

        // An MKV recording: the cut is an MP4 next to it, not MP4 bytes under .mkv.
        let f = crop_files(&d, "Game.mkv");
        assert_eq!(f.out, d.join("Game.mp4"));
        swap_in_crop(&f, &|_| Ok(()), &rm).unwrap();
        assert!(!d.join("Game.mkv").exists());
        assert_eq!(std::fs::read(d.join("Game.mp4")).unwrap(), b"the cut");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_cut_interrupted_at_any_step_is_finished_or_rolled_back_at_start() {
        let d = dir("crop-recover");
        // Killed during the cut: the partial cut goes, the recording stays.
        let f = crop_files(&d, "a.mp4");
        assert!(recover_crop(&f, &ok).unwrap().contains("whole screen is kept"));
        assert!(!f.tmp.exists());
        assert_eq!(std::fs::read(&f.src).unwrap(), b"whole screen");
        // Killed after the recording moved aside: it is put back.
        let f = crop_files(&d, "b.mp4");
        std::fs::rename(&f.src, &f.bak).unwrap();
        assert!(recover_crop(&f, &ok).unwrap().contains("whole screen is kept"));
        assert_eq!(std::fs::read(&f.src).unwrap(), b"whole screen");
        assert!(!f.bak.exists() && !f.tmp.exists());
        // Killed after the cut was in place: only the old copy goes.
        let f = crop_files(&d, "c.mp4");
        std::fs::rename(&f.src, &f.bak).unwrap();
        std::fs::rename(&f.tmp, &f.out).unwrap();
        assert_eq!(recover_crop(&f, &rm), None);
        assert_eq!(std::fs::read(&f.out).unwrap(), b"the cut");
        assert!(!f.bak.exists());
        // Finished: nothing to do.
        assert_eq!(recover_crop(&f, &rm), None);
        assert!(f.out.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_cut_is_whole_when_it_is_as_long_as_the_recording() {
        assert!(crop_looks_whole(60.0, 59.6, 1280, 720).is_ok());
        assert!(crop_looks_whole(600.0, 590.0, 1280, 720).is_ok());
        assert!(crop_looks_whole(60.0, 30.0, 1280, 720).is_err());
        assert!(crop_looks_whole(60.0, 60.0, 0, 0).is_err());
    }

    #[test]
    fn start_up_clears_only_lastshots_own_abandoned_saves() {
        let d = dir("partials");
        let game = d.join("Valorant");
        std::fs::create_dir_all(&game).unwrap();
        let old = game.join("Valorant 2026-11-28 20-15-03 (earlier)_2.mp4.partial");
        let cut = d.join("Desktop Recording 2026-11-28 20-15-03_area.mp4.partial");
        let fresh = d.join("Desktop 2026-11-28 20-16-00.mp4.partial");
        let open = d.join("Desktop 2026-11-28 20-17-00.mp4.partial");
        let foreign = d.join("setup.exe.partial");
        let foreign_mp4 = d.join("Valorant 2026.mp4.partial");
        let clip = d.join("Desktop 2026-11-28 20-15-03.mp4");
        for p in [&old, &cut, &fresh, &open, &foreign, &foreign_mp4, &clip] {
            std::fs::write(p, b"x").unwrap();
        }
        let a_while_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        for p in [&old, &cut, &open, &foreign, &foreign_mp4, &clip] {
            std::fs::File::options().write(true).open(p).unwrap().set_modified(a_while_ago).unwrap();
        }
        // A second running copy still writing (std's default sharing).
        let held = std::fs::File::options().write(true).open(&open).unwrap();
        let went = std::sync::Mutex::new(Vec::new());
        let n = sweep_partials(&[d.clone()], &|ps: &[PathBuf]| {
            went.lock().unwrap().extend_from_slice(ps);
            ps.len()
        });
        drop(held);
        let mut went = went.into_inner().unwrap();
        went.sort();
        let mut want = vec![old.clone(), cut.clone()];
        want.sort();
        assert_eq!(n, 2);
        assert_eq!(went, want, "only Lastshot's own saves cut off by a kill go (to the Recycle Bin)");
        for p in [&fresh, &open, &foreign, &foreign_mp4, &clip] {
            assert!(p.exists(), "{} stays", p.display());
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
