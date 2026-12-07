//! Every Tauri IPC handler lives here. Each one returns `Result<T, String>` so
//! the frontend gets a plain, user-presentable message instead of an HRESULT.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::clipmeta::{ClipMetaEntry, ClipMetaStore};
use crate::foreground::ForegroundGame;
use crate::media::library::{self, ClipMetadata, TrimResult};
use crate::media::recorder::{
    enumerate_monitors, CaptureEngine, ClipWriteResult, Codec, EngineStats, MonitorInfo,
};
use crate::settings::{CaptureProfile, ProfileMapEntry, Settings};

// ---------------------------------------------------------------------------
// Shared application state
// ---------------------------------------------------------------------------

pub struct AppState {
    pub engine: Arc<CaptureEngine>,
    pub settings: RwLock<Settings>,
    /// Favourites + custom tags, persisted to `clip_meta.json` in AppData.
    pub clip_meta: Mutex<ClipMetaStore>,
}

impl AppState {
    pub fn new() -> Self {
        let mut settings = Settings::load();
        settings.seed_default_profiles();
        let _ = settings.save(); // persist the stock profiles once
        crate::media::voice::set_clean_voice(settings.clean_voice);
        crate::media::ring_budget::set_shorten(settings.adaptive_eco);
        Self {
            engine: Arc::new(CaptureEngine::new()),
            settings: RwLock::new(settings),
            clip_meta: Mutex::new(ClipMetaStore::load()),
        }
    }

    pub fn output_dir(&self) -> PathBuf {
        PathBuf::from(self.settings.read().output_dir.clone())
    }

    /// Where new files made from `source` (trims, splits, edits) go: next to
    /// it inside the save folder, or the save folder itself for a clip from
    /// an extra library folder (Lastshot never writes into those).
    pub fn edit_dir_for(&self, source: &Path) -> PathBuf {
        edit_dir(&self.output_dir(), source)
    }
}

fn edit_dir(out: &Path, source: &Path) -> PathBuf {
    match source.parent() {
        Some(p) if p.starts_with(out) => p.to_path_buf(),
        _ => out.to_path_buf(),
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// Event payloads
// ---------------------------------------------------------------------------

pub const EVT_CLIP_SAVED: &str = "lastshot://clip-saved";
pub const EVT_STATS: &str = "lastshot://stats";
pub const EVT_ERROR: &str = "lastshot://error";
pub const EVT_HOTKEY: &str = "lastshot://hotkey";
pub const EVT_BUFFER_STATE: &str = "lastshot://buffer-state";
/// Every window hears the settings whenever they change (payload: Settings).
pub const EVT_SETTINGS: &str = "lastshot://settings";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipSavedPayload {
    pub clip: ClipMetadata,
    pub flush_ms: f32,
    pub triggered_by: String,
    /// Whether the frontend should open the trimmer automatically. The Rust
    /// side decides so the hotkey path never raises the deck mid-game (that
    /// would steal focus from a fullscreen-exclusive game).
    #[serde(default)]
    pub open_trimmer: bool,
    /// The clip's own check found a problem (black picture, no sound).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// What a save key with its own length saved ("the last 30 s"); none for the main key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub length: Option<String>,
    /// The engine played the save chime already (the window plays none).
    #[serde(default)]
    pub chimed: bool,
}

// ---------------------------------------------------------------------------
// Buffer lifecycle
// ---------------------------------------------------------------------------

/// Initialises DXGI Desktop Duplication + the hardware encoder and starts
/// filling the in-memory ring buffer.
#[tauri::command]
pub async fn start_replay_buffer(
    state: State<'_, AppState>,
    app: AppHandle,
    buffer_seconds: u32,
    target_fps: u32,
) -> Result<EngineStats, String> {
    let cfg = {
        let mut s = state.settings.write();
        s.buffer_seconds = buffer_seconds.clamp(5, crate::settings::MAX_BUFFER_SECONDS);
        s.target_fps = target_fps.clamp(24, 240);
        let _ = s.save();
        s.to_recorder_config()
    };
    std::fs::create_dir_all(&cfg.output_dir).map_err(|e| e.to_string())?;
    // `to_recorder_config()` already applied the Game Mode caps. Do not
    // overwrite `cfg.target_fps` here: the old code copied the raw UI value and
    // silently bypassed the 60 FPS cap on ARM / APPLY & RESTART.

    let engine = Arc::clone(&state.engine);
    let stats = tauri::async_runtime::spawn_blocking(move || engine.start(cfg))
        .await
        .map_err(|e| format!("engine task panicked: {e}"))?
        .map_err(|e| e.to_string())?;

    crate::guard::want_replay(true);
    let _ = app.emit(EVT_BUFFER_STATE, &stats);
    Ok(stats)
}

/// Applies the engine settings now (Settings > Apply). The engine restarts,
/// but the replay keeps its history: a Save right after saves the part from
/// before the restart as its own clip (B-24). A running screen recording is
/// never stopped for it: the restart waits until the recording stops, and
/// the answer says so.
#[tauri::command]
pub async fn restart_replay_buffer(
    state: State<'_, AppState>,
    app: AppHandle,
    buffer_seconds: u32,
    target_fps: u32,
) -> Result<EngineStats, String> {
    let cfg = {
        let mut s = state.settings.write();
        s.buffer_seconds = buffer_seconds.clamp(5, crate::settings::MAX_BUFFER_SECONDS);
        s.target_fps = target_fps.clamp(24, 240);
        let _ = s.save();
        s.to_recorder_config()
    };
    if state.engine.recording_status().is_some() || crate::recording::stopping() {
        // Never cuts a recording off (LESSONS 36): applied when it stops.
        crate::recording::restart_when_recording_stops();
        return Err(crate::recording::APPLIES_AFTER_RECORDING.into());
    }
    std::fs::create_dir_all(&cfg.output_dir).map_err(|e| e.to_string())?;
    let engine = Arc::clone(&state.engine);
    let stats = tauri::async_runtime::spawn_blocking(move || {
        let Some(_g) = crate::recording::BUSY.try_lock_for(crate::recording::BUSY_WAIT) else {
            return Err("The recorder is still finishing the last recording. Try again in a moment.".to_string());
        };
        engine.restart(cfg).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("engine task panicked: {e}"))?;
    // Wanted either way: a restart that failed is retried by the supervisor.
    crate::guard::want_replay(true);
    let _ = app.emit(EVT_BUFFER_STATE, state.engine.stats());
    stats
}

#[tauri::command]
pub async fn stop_replay_buffer(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<EngineStats, String> {
    // The user turned it off: nothing starts it again.
    crate::guard::want_replay(false);
    // A running screen recording is finished and added to Clips first.
    if state.engine.recording_status().is_some() {
        crate::recording::stop(&app).await?;
    }
    crate::hotkeys::save_pending_now(&app);
    let engine = Arc::clone(&state.engine);
    let stats = tauri::async_runtime::spawn_blocking(move || {
        engine.stop();
        engine.stats()
    })
    .await
    .map_err(|e| format!("engine task panicked: {e}"))?;

    let _ = app.emit(EVT_BUFFER_STATE, &stats);
    Ok(stats)
}

#[tauri::command]
pub fn get_engine_stats(state: State<'_, AppState>) -> Result<EngineStats, String> {
    Ok(state.engine.stats())
}

/// Debug: the recorder's counters (rebuilds per cause, encoder opens and the
/// encoders left alone with why, replay memory against its ceiling, dropped
/// frames, the guard step). The same numbers go to the log every 10 min.
#[tauri::command]
pub fn recorder_counters(state: State<'_, AppState>) -> serde_json::Value {
    state.engine.counters()
}

/// Settings' "Show me": the save card as a save would show it, with the
/// current corner, size and time (no sound).
#[tauri::command]
pub fn preview_save_card(app: tauri::AppHandle, corner: Option<String>, size: Option<String>, opacity: Option<u32>) -> bool {
    crate::save_card::preview(&app, corner, size, opacity)
}

/// Settings' Esc after "Show me": the preview goes at once.
#[tauri::command]
pub fn hide_save_card(app: tauri::AppHandle) {
    crate::save_card::hide(&app);
}

/// The games Settings suggests for "Never show over these games": the
/// per-game folders of the clips and recordings folders (no scan of files).
#[tauri::command]
pub fn notice_games(state: State<'_, AppState>) -> Vec<String> {
    let (out, rec, shots) = {
        let s = state.settings.read();
        (s.output_dir.clone(), s.recording_dir.clone(), s.screenshots_dir())
    };
    let mut names: Vec<String> = Vec::new();
    for dir in [out, rec] {
        let Ok(rd) = std::fs::read_dir(dir.trim()) else { continue };
        for e in rd.flatten().take(500) {
            if !e.file_type().is_ok_and(|t| t.is_dir()) || e.path() == shots {
                continue;
            }
            let n = e.file_name().to_string_lossy().to_string();
            if n.starts_with('.') || n.eq_ignore_ascii_case("Desktop") || n.eq_ignore_ascii_case("Screenshots") || names.iter().any(|x| x.eq_ignore_ascii_case(&n)) {
                continue;
            }
            names.push(n);
        }
    }
    names.sort_by_key(|n| n.to_lowercase());
    names
}

#[tauri::command]
pub fn set_buffer_seconds(state: State<'_, AppState>, seconds: u32) -> Result<(), String> {
    // Live-only apply: the engine's rolling window changes without touching the
    // persisted setting — persisting is `update_settings`' job. Adaptive ECO
    // mode relies on this: it shrinks the ring on battery/RAM pressure and
    // restores it afterwards without clobbering the user's configured value.
    state.engine.set_buffer_seconds(seconds.clamp(5, crate::settings::MAX_BUFFER_SECONDS));
    Ok(())
}

// ---------------------------------------------------------------------------
// The Alt+C path
// ---------------------------------------------------------------------------

/// Sanitises a user-supplied name into a safe file stem.
///
/// Windows forbids `\ / : * ? " < > |` in file names, and a bare `.`/`..`
/// would escape the output folder. This was duplicated in three places
/// (`game_folder_name`, `rename_clip`, `save_png_snapshot`) with slightly
/// different rules; one shared helper keeps them consistent.
pub fn sanitize_file_stem(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .filter(|c| !c.is_control())
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Resolves the per-game subfolder for the next flush: the game in the
/// foreground, or `game_override` when the caller already knows the game (the
/// auto-save-on-game-exit flow). Returns `None` when per-game organisation is
/// off or no game applies — the clip then lands in the output root.
pub fn resolve_game_folder(state: &AppState, game_override: Option<&str>) -> Option<String> {
    resolve_app_and_folder(state, game_override).1
}

/// The app a save is named after (`Roblox`), and the per-game folder it goes
/// to (`None` = the save folder itself: per-game folders off, or nothing but
/// the desktop was in use). A window source is named after its app; a full
/// screen save after the app in the foreground (or the last one played in
/// the last few seconds when Lastshot or the desktop has focus).
pub fn resolve_app_and_folder(state: &AppState, game_override: Option<&str>) -> (String, Option<String>) {
    let (organize, source) = {
        let s = state.settings.read();
        (s.organize_by_game, s.capture_source.clone())
    };
    let app = match (game_override, source) {
        (Some(exe), _) if !crate::appname::is_not_an_app(exe) => crate::appname::display_name(exe, None),
        (_, crate::media::CaptureSource::Window { hwnd, exe, .. }) => crate::appname::window_app(hwnd as isize, &exe),
        _ => crate::appname::foreground_app(),
    };
    let app = crate::appname::sanitize(&app);
    let folder = (organize && app != "Desktop").then(|| app.clone());
    (app, folder)
}

/// Before a replay save: name the clip after the app and route it into the
/// app's folder. Returns the folder (the clip's game tag).
pub fn prepare_save(state: &AppState, game_override: Option<&str>) -> Option<String> {
    let (app, folder) = resolve_app_and_folder(state, game_override);
    state.engine.set_output_subfolder(folder.clone());
    state.engine.set_clip_app(Some(app));
    folder
}

/// The single source of truth for the privacy gate: pause only when the
/// foreground is *positively* our own deck or the desktop. When the query
/// returns `None` (elevated game, protected process, lock screen) we keep
/// recording — breaking Alt+C for an undetected game is worse than a rare
/// ambiguous frame. Mirrored by the deck's `gated` computation in App.tsx.
/// Uses the title-less [`crate::foreground::foreground_exe`] so it is safe on
/// the main thread (no blocking `GetWindowTextW`).
pub fn privacy_should_gate() -> bool {
    match crate::foreground::foreground_exe() {
        Some(e) => crate::hotkeys::is_own_or_desktop(&e),
        None => false,
    }
}

/// When privacy mode is on and the foreground is positively the desktop or
/// our own deck, saving would flush desktop footage (or an empty buffer).
/// Returns the message to surface to the user, or `None` when saving is fine.
pub fn privacy_blocked_message(state: &AppState, game_override: Option<&str>) -> Option<String> {
    let s = state.settings.read();
    if !s.privacy_pause_when_unfocused {
        return None;
    }
    if game_override.is_some() {
        return None; // auto-save tags a game that just lost focus: gameplay
    }
    if privacy_should_gate() {
        Some(
            "Pause outside games is on: nothing is recorded because no game is in front. Put a game in front to turn the replay back on."
                .to_string(),
        )
    } else {
        None
    }
}

/// Flushes the ring buffer to a finalised `.mp4`, then returns its metadata.
/// `max_seconds` lets the UI (or the tray menu) ask for "last 30 s" out of a
/// 120 s buffer without re-configuring the engine. `game_override` is used by
/// the auto-save-on-game-exit flow: the game that just lost focus is tagged
/// even though it is no longer the foreground process at flush time.
#[tauri::command]
pub async fn save_instant_replay(
    state: State<'_, AppState>,
    app: AppHandle,
    max_seconds: Option<f32>,
    triggered_by: Option<String>,
    game_override: Option<String>,
) -> Result<ClipMetadata, String> {
    // Privacy mode: never save desktop content. If no game has focus, the ring
    // is empty anyway — fail with a message instead of a bare "empty buffer".
    if let Some(msg) = privacy_blocked_message(&state, game_override.as_deref()) {
        return Err(msg);
    }
    // Per-game organisation: route the flush into output_dir/<game>/. The
    // subfolder is recomputed on every save so it can never go stale.
    let game_folder = prepare_save(&state, game_override.as_deref());

    let engine = Arc::clone(&state.engine);

    let result: ClipWriteResult = tauri::async_runtime::spawn_blocking(move || {
        engine.flush_to_disk(max_seconds).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("flush task panicked: {e}"))??;

    // Auto-saves must never interrupt the user; only explicit UI saves open
    // the trimmer afterwards.
    let open_trimmer = match triggered_by.as_deref() {
        None | Some("ui") => state.settings.read().open_trimmer_after_save,
        _ => false,
    };
    // Shared with the hotkey and tray paths so every save emits exactly one
    // event and builds identical metadata. The UI path never raises the deck
    // (the user is already looking at it) and never steals focus.
    let clip = crate::hotkeys::publish_saved_clip(
        &app,
        &result,
        game_folder,
        triggered_by.as_deref().unwrap_or("ui"),
        open_trimmer,
        false,
    );

    log::info!(
        "[lastshot] saved {} ({:.1}s, {:.1} MB) in {:.1} ms",
        clip.file_name,
        clip.duration_seconds,
        clip.size_bytes as f32 / 1_048_576.0,
        result.flush_ms
    );

    Ok(clip)
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn get_recorded_clips(
    app: AppHandle,
    state: State<'_, AppState>,
    with_thumbnails: Option<bool>,
) -> Result<Vec<ClipMetadata>, String> {
    let thumbs = with_thumbnails.unwrap_or(false);
    if !thumbs {
        // The live library's list (from memory after the first scan).
        let app = app.clone();
        return tauri::async_runtime::spawn_blocking(move || crate::library_feed::snapshot(&app, false).map(|s| s.clips))
            .await
            .map_err(|e| format!("scan task panicked: {e}"))?;
    }
    let dir = state.output_dir();
    let extra: Vec<std::path::PathBuf> = state.settings.read().scan_folders();
    let mut clips = tauri::async_runtime::spawn_blocking(move || {
        library::scan_library(&dir, &extra, thumbs).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("scan task panicked: {e}"))??;
    // Fold in favourites + tags from the sidecar (memory only), then let the
    // disk decide what is really gone, off the lock and off this thread.
    state.clip_meta.lock().merge_into(&mut clips);
    let live: std::collections::HashSet<String> = clips.iter().map(|c| c.path.clone()).collect();
    let handle = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        crate::clipmeta::prune_after_scan(&handle.state::<AppState>().clip_meta, &live);
    })
    .await;
    Ok(clips)
}

#[tauri::command]
pub async fn get_clip_thumbnail(path: String, at_seconds: Option<f32>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Background work: waits for one of two slots, runs at low priority
        // and leaves background mode before this pool thread is reused.
        crate::bg_work::thumbnail_job(|| {
            library::extract_thumbnail(Path::new(&path), at_seconds.unwrap_or(1.0))
                .map_err(|e| e.to_string())
        })
    })
    .await
    .map_err(|e| format!("thumbnail task panicked: {e}"))?
}

/// Pure split-point policy, shared with the unit tests: validates the clip is
/// long enough to be split in two and clamps the requested playhead so both
/// halves are at least 200 ms long (stream copy can only cut on key frames,
/// so the clamp also gives the encoder room to snap to a real cut point).
fn split_at_seconds(duration_seconds: f32, at_seconds: f32) -> Result<f32, String> {
    if duration_seconds <= 0.4 {
        return Err("clip is too short to split".to_string());
    }
    Ok(at_seconds.clamp(0.2, duration_seconds - 0.2))
}


/// Splits a clip in two at `at_seconds` with two stream-copy trims.
///
/// Both halves run inside ONE blocking task so the Media Foundation sessions
/// (startup/shutdown per trim) never overlap or race — back-to-back separate
/// `trim_clip` invokes were flaky. A short pause between the two sessions
/// lets the first MF instance tear down fully before the second starts.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitResult {
    pub part_a: TrimResult,
    pub part_b: TrimResult,
}

#[tauri::command]
pub async fn split_clip(
    state: State<'_, AppState>,
    source_path: String,
    at_seconds: f32,
) -> Result<SplitResult, String> {
    let dir = state.edit_dir_for(Path::new(&source_path));
    tauri::async_runtime::spawn_blocking(move || {
        let source = PathBuf::from(&source_path);
        if !source.exists() {
            return Err(format!("source clip not found: {source_path}"));
        }
        // Use the probed duration so both halves stay inside the media even if
        // the gallery's cached duration is stale.
        let duration = library::probe(&source).map_err(|e| e.to_string())?.duration_seconds;
        let at = split_at_seconds(duration, at_seconds)?;

        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let part_a = library::trim_stream_copy(
            &source,
            &library::suggested_trim_path_in(&dir, &source),
            0.0,
            at,
        )
        .map_err(|e| e.to_string())?;

        // Beat for the first MF session to fully tear down (rapid
        // MFStartup/MFShutdown churn is a known source of flaky failures).
        std::thread::sleep(std::time::Duration::from_millis(40));

        let dest_b = library::suggested_trim_path_in(&dir, &source);
        let part_b = match library::trim_stream_copy(&source, &dest_b, at, duration) {
            Ok(b) => b,
            Err(e) => {
                // A failed split must not leave stray files — remove the
                // already-written part A and any partial part B so the library
                // stays consistent.
                let _ = std::fs::remove_file(PathBuf::from(&part_a.path));
                let _ = std::fs::remove_file(&dest_b);
                return Err(e.to_string());
            }
        };

        Ok(SplitResult { part_a, part_b })
    })
    .await
    .map_err(|e| format!("split task panicked: {e}"))?
}

/// Lossless key-frame accurate cut. No re-encode, so a 60 s clip trims in
/// roughly the time it takes to copy the bytes.
#[tauri::command]
pub async fn trim_clip(
    state: State<'_, AppState>,
    source_path: String,
    start_time: f32,
    end_time: f32,
    overwrite: Option<bool>,
) -> Result<TrimResult, String> {
    let dir = state.edit_dir_for(Path::new(&source_path));
    tauri::async_runtime::spawn_blocking(move || {
        let source = PathBuf::from(&source_path);
        let overwrite = overwrite.unwrap_or(false);
        let dest = if overwrite {
            source.with_extension("trim.tmp.mp4")
        } else {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            library::suggested_trim_path_in(&dir, &source)
        };

        let mut result = library::trim_stream_copy(&source, &dest, start_time, end_time)
            .map_err(|e| e.to_string())?;

        if overwrite {
            // Never over the clip directly: the original is kept beside it (the
            // viewer's overwrite journal) and goes to the Recycle Bin at the next start.
            if let Err(e) = crate::quick_edit::swap(&source, &dest, &source, &crate::quick_edit::journal()) {
                let _ = std::fs::remove_file(&dest);
                return Err(e);
            }
            result.path = source.to_string_lossy().to_string();
            result.file_name = source
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
        }
        Ok(result)
    })
    .await
    .map_err(|e| format!("trim task panicked: {e}"))?
}

#[tauri::command]
pub async fn delete_clip(path: String) -> Result<(), String> {
    // `async` + spawn_blocking: a non-async command runs on the main thread,
    // and a slow/network path here would freeze the whole WebView.
    // To the Recycle Bin, never deleted for good.
    let p = path.clone();
    let r = tauri::async_runtime::spawn_blocking(move || crate::library_ops::recycle(&[path]))
        .await
        .map_err(|e| format!("delete task panicked: {e}"))?;
    crate::library_feed::touched(&[p]);
    r
}

/// Removes every recorded clip from the output folder. Returns how many were
/// deleted so the UI can toast a precise count.
#[tauri::command]
pub async fn delete_all_clips(state: State<'_, AppState>) -> Result<CleanupResult, String> {
    let dir = state.output_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let clips = library::scan_directory(&dir, false).map_err(|e| e.to_string())?;
        // Never for good: clips on a drive without a Recycle Bin stay (and are counted).
        let all: Vec<String> = clips.into_iter().map(|c| c.path).collect();
        let (victims, kept) = crate::library_ops::partition_by_bin(&all);
        let (moved, failed) = crate::library_ops::recycle_each(&victims);
        crate::library_feed::rescan();
        Ok(CleanupResult { moved, no_bin: kept.len() as u32, failed })
    })
    .await
    .map_err(|e| format!("delete task panicked: {e}"))?
}

#[tauri::command]
pub async fn rename_clip(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    new_name: String,
) -> Result<String, String> {
    let src = PathBuf::from(&path);
    let dest = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
        let stem = sanitize_file_stem(&new_name, "");
        if stem.is_empty() {
            return Err("clip name cannot be empty".into());
        }
        let name = if stem.to_ascii_lowercase().ends_with(".mp4") {
            stem
        } else {
            format!("{stem}.mp4")
        };
        let dest = src
            .parent()
            .ok_or_else(|| "clip has no parent directory".to_string())?
            .join(&name);
        // Never replaces another file (std::fs::rename would): a taken name is an error to fix.
        // The same name in other letter case is fine (Windows names ignore case).
        let same = dest.to_string_lossy().to_lowercase() == src.to_string_lossy().to_lowercase();
        if dest.exists() && !same {
            return Err(format!("There is already something called \"{name}\" here"));
        }
        std::fs::rename(&src, &dest).map_err(|e| e.to_string())?;
        Ok(dest)
    })
    .await
    .map_err(|e| format!("rename task panicked: {e}"))??;

    // Keep favourites/tags attached to the clip across the rename: the sidecar
    // is keyed by path, so the entry moves to the new path.
    let saved = state.clip_meta.lock().migrate(&path, &dest.to_string_lossy());
    crate::clipmeta::report(&app, saved);
    crate::library_feed::renamed(&path, &dest);
    Ok(dest.to_string_lossy().to_string())
}

/// A clip the recorder is still finishing goes nowhere: a paste or a drag now
/// would hand the receiver a half-made file.
pub(crate) fn still_writing_check(paths: &[String]) -> Result<(), String> {
    // Our own writer has it open, or the watcher saw it written and it still
    // is (checked now, not from the last scan). A file another app merely holds
    // never blocks a copy or a drag.
    let busy = |p: &String| {
        let p = std::path::Path::new(p);
        crate::media::library::is_own_output(p) || (crate::library_feed::is_writing(p) && crate::media::library::being_written(p))
    };
    if paths.iter().any(busy) {
        return Err("This clip is still being saved. Try again in a moment.".into());
    }
    Ok(())
}

/// Puts the clip on the clipboard as a CF_HDROP file drop, which is what
/// Discord / Explorer / Slack / Teams paste handlers expect for a video.
#[tauri::command]
pub async fn copy_clip_to_clipboard(path: String) -> Result<(), String> {
    still_writing_check(&[path.clone()])?;
    // Off the UI thread: the file is looked at (a share may not answer) and
    // the clipboard may be held by another program for a moment.
    tauri::async_runtime::spawn_blocking(move || clipboard::copy_files(&[PathBuf::from(path)]))
        .await
        .map_err(|e| format!("copy task failed: {e}"))?
}

/// Puts several clips on the clipboard as one multi-file CF_HDROP drop
/// (batch library management — paste the whole selection into Discord).
#[tauri::command]
pub async fn copy_clips_to_clipboard(paths: Vec<String>) -> Result<(), String> {
    still_writing_check(&paths)?;
    let clips: Vec<PathBuf> = paths.iter().map(PathBuf::from).collect();
    tauri::async_runtime::spawn_blocking(move || clipboard::copy_files(&clips))
        .await
        .map_err(|e| format!("copy task failed: {e}"))?
}

/// Deletes several clips at once (batch library management). Returns how many
/// were actually removed so the UI can toast a precise count.
#[tauri::command]
pub async fn delete_clips(paths: Vec<String>) -> Result<u32, String> {
    // Batch delete of hundreds of files must never block the main thread.
    tauri::async_runtime::spawn_blocking(move || {
        // To the Recycle Bin, never deleted for good.
        let there: Vec<String> = paths.into_iter().filter(|p| Path::new(p).exists()).collect();
        let r = crate::library_ops::recycle(&there);
        crate::library_feed::touched(&there);
        r?;
        Ok(there.len() as u32)
    })
    .await
    .map_err(|e| format!("delete task panicked: {e}"))?
}

/// Stars / unstars many clips in one sidecar persist. Returns how many
/// entries actually changed.
#[tauri::command]
pub async fn set_clips_favorite(
    app: AppHandle,
    paths: Vec<String>,
    favorite: bool,
) -> Result<u32, String> {
    meta_job(app, move |state| {
        let n = state.clip_meta.lock().set_favorite_many(&paths, favorite)?;
        crate::library_feed::meta_changed(&paths);
        Ok(n)
    })
    .await
}

/// Runs a stars-and-tags change on a blocking thread: it writes the store
/// to disk (a flushed write that an antivirus scan can hold up), which must
/// never happen on the UI thread.
async fn meta_job<T: Send + 'static>(app: AppHandle, f: impl FnOnce(&AppState) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || f(&app.state::<AppState>()))
        .await
        .map_err(|e| format!("metadata task failed: {e}"))?
}

/// Adds one tag to many clips (dedup + caps, single persist). Returns how
/// many clips actually gained the tag.
#[tauri::command]
pub async fn add_clips_tag(
    app: AppHandle,
    paths: Vec<String>,
    tag: String,
) -> Result<u32, String> {
    meta_job(app, move |state| {
        let n = state.clip_meta.lock().add_tag_many(&paths, &tag)?;
        crate::library_feed::meta_changed(&paths);
        Ok(n)
    })
    .await
}

/// Removes one tag from many clips (single persist). Returns how many clips
/// actually lost the tag.
#[tauri::command]
pub async fn remove_clips_tag(
    app: AppHandle,
    paths: Vec<String>,
    tag: String,
) -> Result<u32, String> {
    meta_job(app, move |state| {
        let n = state.clip_meta.lock().remove_tag_many(&paths, &tag)?;
        crate::library_feed::meta_changed(&paths);
        Ok(n)
    })
    .await
}

/// Moves an exported file to the place the user picked in the save dialog
/// (copy then remove when it is on another drive). Returns the final path.
#[tauri::command]
pub fn export_file_to(src: String, dest: String) -> Result<String, String> {
    let (s, d) = (std::path::PathBuf::from(&src), std::path::PathBuf::from(&dest));
    if let Some(dir) = d.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    if s == d {
        return Ok(dest);
    }
    if d.exists() {
        std::fs::remove_file(&d).map_err(|e| e.to_string())?;
    }
    if std::fs::rename(&s, &d).is_err() {
        std::fs::copy(&s, &d).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&s);
    }
    Ok(dest)
}

#[tauri::command]
pub fn reveal_clip_in_folder(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let p = std::path::Path::new(&path);
    if !p.exists() {
        // Gone (moved, deleted, a drive that is off): open what is left, and say so.
        return match p.parent().filter(|d| d.is_dir()) {
            Some(dir) => {
                let _ = app.opener().open_path(dir.to_string_lossy().to_string(), None::<&str>);
                Err("That file is not there any more. Its folder is open.".into())
            }
            None => Err("That file and its folder are not there any more.".into()),
        };
    }
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_output_folder(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = state.output_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_clip_external(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Manual "check for updates" — just opens the GitHub Releases page. No
/// background updater, no telemetry: Lastshot stays true to its privacy model.
#[tauri::command]
pub fn open_releases_page(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(
            "https://github.com/5arpy/Lastshot/releases",
            None::<&str>,
        )
        .map_err(|e| e.to_string())
}

/// The few links About offers. Only these names open, never a URL the page
/// passes in.
#[tauri::command]
pub fn open_about_link(app: AppHandle, which: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let url = match which.as_str() {
        "repo" => "https://github.com/5arpy/Lastshot",
        "issues" => "https://github.com/5arpy/Lastshot/issues/new/choose",
        "notices" => "https://github.com/5arpy/Lastshot/blob/main/THIRD-PARTY-NOTICES.md",
        "licence" => "https://github.com/5arpy/Lastshot/blob/main/LICENSE",
        _ => return Err("unknown link".into()),
    };
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Decodes one frame of a clip (hardware accelerated) into a full-resolution
/// PNG data URL — powers the "snapshot" button in the trimmer without ever
/// touching the webview's canvas (which asset-protocol media would taint).
#[tauri::command]
pub async fn extract_png_frame(
    path: String,
    at_seconds: Option<f32>,
    max_width: Option<u32>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        library::extract_frame_png(
            Path::new(&path),
            at_seconds.unwrap_or(0.0),
            max_width.unwrap_or(0),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("snapshot task panicked: {e}"))?
}

/// Writes a PNG (base64 data URL) into the Lastshot output folder. Only accepts
/// valid PNG bytes so the webview can never write arbitrary files.
#[tauri::command]
pub async fn save_png_snapshot(
    state: State<'_, AppState>,
    png_base64: String,
    base_name: String,
) -> Result<String, String> {
    let dir = state.output_dir();
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        use base64::Engine;
        let raw = png_base64.trim_start_matches("data:image/png;base64,");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(raw)
            .map_err(|e| format!("invalid png data: {e}"))?;
        if bytes.len() < 8 || bytes[..8] != [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
            return Err("payload is not a PNG image".into());
        }
        let stem = sanitize_file_stem(&base_name, "snapshot");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        // Never overwrite a previous snapshot: the name is taken with `create_new`
        // (two shots in the same moment cannot pick the same one), then the
        // picture is written whole (temp file + rename), so a crash or a full
        // disk never leaves a cut-off PNG.
        let mut path = dir.join(format!("{stem}.png"));
        let mut n = 2u32;
        loop {
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(_) => break,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 10_000 => {
                    path = dir.join(format!("{stem}_{n}.png"));
                    n += 1;
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        if let Err(e) = crate::paths::write_atomic(&path, &bytes) {
            let _ = std::fs::remove_file(&path);
            return Err(e.to_string());
        }
        Ok(path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("snapshot task panicked: {e}"))?
}

// ---------------------------------------------------------------------------
// Settings / system
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Result<Settings, String> {
    Ok(state.settings.read().clone())
}

/// Discord channels as saved: names trimmed (a blank one gets a plain name),
/// links cleaned to `https://host/api/.../webhooks/<id>/<token>[?thread_id=N]`, links that are
/// not Discord webhooks and repeats dropped, at most 20.
pub(crate) fn clean_discord_channels(list: Vec<crate::settings::DiscordChannel>) -> Vec<crate::settings::DiscordChannel> {
    let mut out: Vec<crate::settings::DiscordChannel> = Vec::new();
    for c in list {
        let Ok((host, path)) = crate::discord_send::validate_webhook(&c.url) else { continue };
        let url = format!("https://{host}{path}");
        if out.iter().any(|o| o.url == url) {
            continue;
        }
        let name: String = c.name.trim().chars().take(80).collect();
        let name = if name.is_empty() { "Discord channel".to_string() } else { name };
        out.push(crate::settings::DiscordChannel { name, url });
        if out.len() == 20 {
            break;
        }
    }
    out
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub buffer_seconds: Option<u32>,
    pub target_fps: Option<u32>,
    pub bitrate_kbps: Option<u32>,
    pub codec: Option<Codec>,
    pub monitor_index: Option<u32>,
    pub capture_source: Option<crate::media::CaptureSource>,
    pub app_audio: Option<crate::media::procaudio::AppAudio>,
    pub capture_cursor: Option<bool>,
    pub display_method: Option<crate::media::recorder::DisplayMethod>,
    pub capture_system_audio: Option<bool>,
    pub capture_microphone: Option<bool>,
    pub output_dir: Option<String>,
    pub open_trimmer_after_save: Option<bool>,
    pub minimize_to_tray: Option<bool>,
    pub keep_window_warm: Option<bool>,
    pub media_double_click: Option<String>,
    pub modules: Option<Vec<String>>,
    pub start_modules: Option<Vec<String>>,
    pub autostart_buffer: Option<bool>,
    pub play_save_sound: Option<bool>,
    pub notify_sound: Option<bool>,
    pub notify_info: Option<bool>,
    pub show_ui_in_captures: Option<bool>,
    pub clip_warn: Option<String>,
    pub idle_hub_minutes: Option<u32>,
    pub resource_guard: Option<bool>,
    pub resource_guard_mode: Option<String>,
    pub replay_ram_limit_mb: Option<u32>,
    pub audio_kbps: Option<u32>,
    pub audio_mono: Option<bool>,
    pub hotkey_save: Option<String>,
    pub hotkey_toggle: Option<String>,
    pub always_on_top: Option<bool>,
    pub auto_switch_profiles: Option<bool>,
    pub launch_at_startup: Option<bool>,
    pub auto_cleanup_days: Option<u32>,
    pub cleanup_max_gb: Option<f32>,
    pub organize_by_game: Option<bool>,
    pub autosave_on_game_exit: Option<bool>,
    pub save_card: Option<String>,
    pub save_card_size: Option<String>,
    pub save_card_seconds: Option<f32>,
    pub marks_preroll: Option<f32>,
    pub marks_save_clip: Option<bool>,
    pub marks_chime: Option<bool>,
    pub save_card_corner: Option<String>,
    pub save_card_opacity: Option<u32>,
    pub save_card_off: Option<Vec<String>>,
    pub save_card_never_games: Option<Vec<String>>,
    pub replay_store: Option<String>,
    pub performance_mode: Option<bool>,
    pub privacy_pause_when_unfocused: Option<bool>,
    pub discord_presence: Option<bool>,
    pub discord_show_game: Option<bool>,
    pub discord_show_button: Option<bool>,
    pub discord_show_idle: Option<bool>,
    pub discord_second_card: Option<bool>,
    /// Per game card settings (T67): hide, its own line, its own name.
    pub discord_game_cards: Option<Vec<crate::settings::GameCard>>,
    /// "Away" after N minutes idle (T69); 0 = off; at most a day.
    pub discord_away_minutes: Option<u32>,
    /// What the card does while away: hide or away (Keep and Automatic count as hide).
    pub discord_away_mode: Option<crate::settings::AwayMode>,
    /// Notifications wait while Discord streams the screen (T71).
    pub discord_hide_toasts_streaming: Option<bool>,
    pub discord_games: Option<Vec<String>>,
    pub discord_not_games: Option<Vec<String>>,
    pub discord_learned: Option<Vec<String>>,
    pub game_volume: Option<u32>,
    pub mic_volume: Option<u32>,
    pub mic_device_id: Option<String>,
    pub mic_device_ids: Option<Vec<String>>,
    pub record_own_sound: Option<bool>,
    pub separate_tracks: Option<bool>,
    pub share_tracks: Option<bool>,
    pub clean_voice: Option<bool>,
    pub adaptive_eco: Option<bool>,
    pub eco_battery_threshold_pct: Option<u32>,
    pub eco_ram_free_gbs: Option<u32>,
    pub check_updates_on_startup: Option<bool>,
    pub update_track: Option<String>,
    pub share_size_mb: Option<f32>,
    pub discord_channels: Option<Vec<crate::settings::DiscordChannel>>,
    pub hotkey_snip: Option<String>,
    pub snip_save_to_folder: Option<bool>,
    pub library_folders: Option<Vec<String>>,
    pub hotkey_record: Option<String>,
    pub control_bar: Option<String>,
    pub studio_layers: Option<String>,
    pub explorer_open_with: Option<bool>,
    pub register_file_types: Option<bool>,
    pub open_outside_in: Option<String>,
    pub reuse_viewer_window: Option<bool>,
    pub screenshot_dir: Option<String>,
    pub screenshot_format: Option<String>,
    pub screenshot_quality: Option<u8>,
    pub screenshot_copy: Option<bool>,
    pub screenshot_copy_path: Option<bool>,
    pub screenshot_name: Option<String>,
    pub screenshot_after: Option<String>,
    pub snip_after_area: Option<String>,
    pub snip_after_last: Option<String>,
    pub snip_after_window: Option<String>,
    pub snip_window_shadow: Option<bool>,
    pub snip_resize: Option<String>,
    pub snip_pointer: Option<bool>,
    pub snip_delay_secs: Option<u32>,
    pub recording_dir: Option<String>,
    pub recording_format: Option<crate::media::container::stream::Format>,
    pub remux_mkv: Option<bool>,
    pub rate_control: Option<crate::media::recorder::RateControl>,
    pub cqp_level: Option<u32>,
    pub keyframe_seconds: Option<f32>,
    pub encoder_preset: Option<crate::media::recorder::EncoderPreset>,
    pub encoder_backend: Option<crate::media::recorder::EncoderBackend>,
    pub hotkey_pause: Option<String>,
    pub hotkey_mark: Option<String>,
    pub hotkey_unmark: Option<String>,
    pub hotkey_rec_mic: Option<String>,
    pub hotkey_last_open: Option<String>,
    pub hotkey_last_delete: Option<String>,
    pub hotkey_card_hide: Option<String>,
    pub record_countdown: Option<u32>,
    pub record_max_minutes: Option<f32>,
    pub record_max_gb: Option<f32>,
    pub record_split: Option<bool>,
    pub record_quality: Option<String>,
    pub record_open_folder: Option<bool>,
    pub record_file_name: Option<String>,
    pub record_if_exists: Option<String>,
    pub disk_reserve_mb: Option<u32>,
    pub streamer_mode: Option<bool>,
    pub wheel_policy: Option<String>,
    /// In-app shortcut rebindings (the whole map).
    pub shortcuts: Option<std::collections::BTreeMap<String, String>>,
    pub ui_scale: Option<f64>,
    /// "hub" or "shot": what the hub key opens (snip.rs reads it).
    pub hub_opens: Option<String>,
    /// "auto", "all", "cursor" or "monitor:N".
    pub snip_scope: Option<String>,
    pub snip_keep_ready: Option<bool>,
    pub warm_loading: Option<bool>,
    pub warm_skip: Option<Vec<String>>,
    /// Minutes before an unused tab is unloaded: 0 (never) or 1 to 240.
    pub tab_unload_minutes: Option<u32>,
}

/// What the hub key opens: "hub" or "shot"; an old file's "bar" (the removed
/// quick bar) means the hub. None = nobody knows it.
fn hub_opens_value(v: &str) -> Option<&'static str> {
    match v {
        "hub" | "bar" => Some("hub"),
        "shot" => Some("shot"),
        _ => None,
    }
}

/// "auto", "all", "cursor" or "monitor:N" (N a number).
fn valid_snip_scope(v: &str) -> bool {
    matches!(v, "auto" | "all" | "cursor")
        || v.strip_prefix("monitor:").map_or(false, |n| !n.is_empty() && n.len() < 4 && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Live volume while a slider is dragged: the engine gain moves, nothing is
/// saved (the slider release sends one `update_settings`).
#[tauri::command]
pub fn preview_audio_volumes(state: State<'_, AppState>, game: Option<u32>, mic: Option<u32>) {
    let (g, m) = {
        let s = state.settings.read();
        (game.unwrap_or(s.game_volume).min(100), mic.unwrap_or(s.mic_volume).min(100))
    };
    state.engine.set_audio_volumes(g, crate::recording::effective_mic_volume(m));
}

#[tauri::command]
pub fn update_settings(
    state: State<'_, AppState>,
    app: AppHandle,
    patch: SettingsPatch,
) -> Result<Settings, String> {
    // Commit-on-success: the whole patch is applied to a *clone* and only
    // written back once every fallible step succeeded. The old code mutated
    // the live settings as it went, so a failure halfway through (folder
    // creation, autostart registry, disk full on save) left memory and
    // `settings.json` disagreeing — e.g. the hotkey re-registered with the OS
    // but the new combo never persisted, so it silently reverted on restart.
    let mut s = state.settings.read().clone();
    // What the engine runs now, to restart it when the patch changes that.
    let before = s.clone();

    // Hotkeys must be re-registered with the OS before we persist them — if
    // another app owns the combo the whole patch fails and nothing is written.
    // Conflicts are rejected up front so one combo can never drive both actions.
    {
        // The settings as they would be, read through the one key table.
        let mut eff = s.clone();
        if let Some(v) = &patch.hotkey_save { eff.hotkey_save = v.clone(); }
        if let Some(v) = &patch.hotkey_toggle { eff.hotkey_toggle = v.clone(); }
        if let Some(v) = &patch.hotkey_snip { eff.hotkey_snip = v.clone(); }
        if let Some(v) = &patch.hotkey_record { eff.hotkey_record = v.clone(); }
        if let Some(v) = &patch.hotkey_pause { eff.hotkey_pause = v.clone(); }
        if let Some(v) = &patch.hotkey_mark { eff.hotkey_mark = v.clone(); }
        if let Some(v) = &patch.hotkey_unmark { eff.hotkey_unmark = v.clone(); }
        if let Some(v) = &patch.hotkey_rec_mic { eff.hotkey_rec_mic = v.clone(); }
        if let Some(v) = &patch.hotkey_last_open { eff.hotkey_last_open = v.clone(); }
        if let Some(v) = &patch.hotkey_last_delete { eff.hotkey_last_delete = v.clone(); }
        if let Some(v) = &patch.hotkey_card_hide { eff.hotkey_card_hide = v.clone(); }
        const OWN: [&str; 11] = ["save", "toggle", "snip", "record", "pause", "mark", "unmark", "recmic", "lastopen", "lastdelete", "cardhide"];
        let table = eff.key_table();
        let keys: Vec<_> = table.iter().filter(|k| OWN.contains(&k.id)).collect();
        for (i, a) in keys.iter().enumerate() {
            for b in keys.iter().skip(i + 1) {
                if !a.accel.is_empty() && a.accel.eq_ignore_ascii_case(&b.accel) {
                    return Err(format!("'{}' is used twice: {} and {}", a.accel, a.name, b.name));
                }
            }
        }
        // ...nor any other Windows-wide shortcut (the mic, the sound keys, frames, screenshots).
        let own_names: Vec<&str> = keys.iter().map(|k| k.name).collect();
        for changed in [&patch.hotkey_save, &patch.hotkey_toggle, &patch.hotkey_snip, &patch.hotkey_record, &patch.hotkey_pause, &patch.hotkey_mark, &patch.hotkey_unmark, &patch.hotkey_rec_mic, &patch.hotkey_last_open, &patch.hotkey_last_delete, &patch.hotkey_card_hide].into_iter().flatten().filter(|k| !k.is_empty()) {
            // (The seven above are checked against each other already.)
            let other = crate::hotkeys::used_by(&app, changed, "main").filter(|n| !own_names.contains(n));
            if let Some(name) = other {
                return Err(format!("'{changed}' is already the shortcut for {name}"));
            }
        }
    }
    if let Some(v) = patch.hotkey_save.clone() {
        crate::hotkeys::rebind(&app, &s.hotkey_save, &v)?;
        s.hotkey_save = v;
    }
    if let Some(v) = patch.hotkey_toggle.clone() {
        crate::hotkeys::rebind(&app, &s.hotkey_toggle, &v)?;
        s.hotkey_toggle = v;
    }
    if let Some(v) = patch.hotkey_snip.clone() {
        crate::hotkeys::rebind(&app, &s.hotkey_snip, &v)?;
        s.hotkey_snip = v;
    }
    if let Some(v) = patch.hotkey_record.clone() {
        crate::hotkeys::rebind(&app, &s.hotkey_record, &v)?;
        s.hotkey_record = v;
    }
    if let Some(v) = patch.hotkey_pause.as_ref() {
        let v = v.trim().to_string();
        crate::hotkey_guard::set(&app, "pause", &v)?;
        s.hotkey_pause = v;
    }
    if let Some(v) = patch.hotkey_mark.as_ref() {
        let v = v.trim().to_string();
        crate::hotkey_guard::set(&app, "mark", &v)?;
        s.hotkey_mark = v;
    }
    if let Some(v) = patch.hotkey_unmark.as_ref() {
        let v = v.trim().to_string();
        crate::hotkey_guard::set(&app, "unmark", &v)?;
        s.hotkey_unmark = v;
    }
    if let Some(v) = patch.hotkey_rec_mic.as_ref() {
        let v = v.trim().to_string();
        crate::hotkey_guard::set(&app, "recmic", &v)?;
        s.hotkey_rec_mic = v;
    }
    if let Some(v) = patch.hotkey_last_open.as_ref() {
        let v = v.trim().to_string();
        crate::hotkey_guard::set(&app, "lastopen", &v)?;
        s.hotkey_last_open = v;
    }
    if let Some(v) = patch.hotkey_last_delete.as_ref() {
        let v = v.trim().to_string();
        crate::hotkey_guard::set(&app, "lastdelete", &v)?;
        s.hotkey_last_delete = v;
    }
    if let Some(v) = patch.hotkey_card_hide.as_ref() {
        let v = v.trim().to_string();
        crate::hotkey_guard::set(&app, "cardhide", &v)?;
        s.hotkey_card_hide = v;
    }
    if let Some(v) = patch.recording_format {
        s.recording_format = v;
    }
    if let Some(v) = patch.remux_mkv {
        s.remux_mkv = v;
    }
    if let Some(v) = patch.rate_control {
        s.rate_control = v;
    }
    if let Some(v) = patch.cqp_level {
        s.cqp_level = v.clamp(1, 51);
    }
    if let Some(v) = patch.keyframe_seconds {
        if !v.is_finite() {
            return Err("The key frame interval must be a number".into());
        }
        s.keyframe_seconds = v.clamp(0.25, 10.0);
    }
    if let Some(v) = patch.encoder_preset {
        s.encoder_preset = v;
    }
    if let Some(v) = patch.encoder_backend {
        s.encoder_backend = v;
    }
    if let Some(v) = patch.record_countdown {
        s.record_countdown = v.min(60);
    }
    if let Some(v) = patch.record_max_minutes {
        s.record_max_minutes = if v.is_finite() { v.clamp(0.0, 100_000.0) } else { 0.0 };
    }
    if let Some(v) = patch.record_split {
        s.record_split = v;
    }
    if let Some(v) = patch.record_quality.as_deref() {
        if matches!(v, "small" | "balanced" | "max" | "custom") {
            s.record_quality = v.to_string();
        }
    }
    if let Some(v) = patch.record_open_folder {
        s.record_open_folder = v;
    }
    if let Some(v) = patch.record_max_gb {
        s.record_max_gb = if v.is_finite() { v.clamp(0.0, 100_000.0) } else { 0.0 };
    }
    if let Some(v) = patch.record_file_name.as_ref() {
        let v = v.trim();
        let v = if v.is_empty() { crate::settings::DEFAULT_RECORD_FILE_NAME } else { v };
        crate::recording::check_file_name_template(v)?;
        s.record_file_name = v.to_string();
    }
    if let Some(v) = patch.record_if_exists.as_ref() {
        if !["number", "overwrite"].contains(&v.as_str()) {
            return Err(format!("unknown choice {v}"));
        }
        s.record_if_exists = v.clone();
    }
    if let Some(v) = patch.disk_reserve_mb {
        s.disk_reserve_mb = v.clamp(100, 1_000_000);
    }
    if let Some(v) = patch.control_bar.clone() {
        if !["recording", "always", "off"].contains(&v.as_str()) {
            return Err(format!("unknown control bar mode {v}"));
        }
        s.control_bar = v;
    }
    if let Some(v) = patch.studio_layers.clone() {
        if !["recording", "always", "off"].contains(&v.as_str()) {
            return Err(format!("unknown layers mode {v}"));
        }
        s.studio_layers = v;
    }
    if let Some(v) = patch.screenshot_dir.as_ref() {
        s.screenshot_dir = v.trim().to_string();
    }
    if let Some(v) = patch.screenshot_format.as_ref() {
        if !["png", "jpg"].contains(&v.as_str()) {
            return Err(format!("unknown screenshot format {v}"));
        }
        s.screenshot_format = v.clone();
    }
    if let Some(v) = patch.screenshot_quality {
        s.screenshot_quality = v.clamp(50, 100);
    }
    if let Some(v) = patch.snip_delay_secs {
        s.snip_delay_secs = v.clamp(1, 60);
    }
    if let Some(v) = patch.snip_pointer {
        s.snip_pointer = v;
    }
    if let Some(v) = patch.screenshot_copy {
        s.screenshot_copy = v;
    }
    if let Some(v) = patch.screenshot_copy_path {
        s.screenshot_copy_path = v;
    }
    if let Some(v) = patch.screenshot_after.as_ref() {
        s.screenshot_after = if v == "pin" { "pin".into() } else { String::new() };
    }
    for (v, slot) in [
        (patch.snip_after_area.as_ref(), &mut s.snip_after_area),
        (patch.snip_after_last.as_ref(), &mut s.snip_after_last),
        (patch.snip_after_window.as_ref(), &mut s.snip_after_window),
    ] {
        if let Some(v) = v {
            *slot = if matches!(v.as_str(), "copy" | "save" | "pin" | "markup" | "ask") { v.clone() } else { String::new() };
        }
    }
    if let Some(v) = patch.snip_window_shadow {
        s.snip_window_shadow = v;
    }
    if let Some(v) = patch.snip_resize.as_ref() {
        s.snip_resize = crate::snip_name::clean_resize(v);
    }
    if let Some(v) = patch.screenshot_name.as_ref() {
        s.screenshot_name = v.trim().chars().take(120).collect();
    }
    if let Some(v) = patch.recording_dir.as_ref() {
        s.recording_dir = v.trim().to_string();
    }
    if let Some(v) = patch.shortcuts.as_ref() {
        s.shortcuts = v
            .iter()
            .filter(|(k, v)| k.len() <= 200 && v.len() <= 200 && k.contains(':'))
            .take(500)
            .map(|(k, v)| (k.clone(), v.trim().to_string()))
            .collect();
    }
    if let Some(v) = patch.ui_scale {
        if !v.is_finite() {
            return Err("UI scale must be a number".into());
        }
        s.ui_scale = crate::shell::clamp_scale(v);
    }
    if let Some(v) = patch.streamer_mode {
        s.streamer_mode = v;
    }
    // Anything but the three known choices keeps what was there (an old or hand-edited file).
    if let Some(v) = patch.wheel_policy {
        if matches!(v.as_str(), "volume" | "all" | "never") {
            s.wheel_policy = v;
        }
    }
    // An old or hand-edited file (Settings > Import sends it whole) must not
    // fail as a whole over one of these: "bar" (the removed quick bar) means
    // the hub, a number out of range is clamped, and a value nobody knows is
    // skipped (logged; the setting keeps its value).
    if let Some(v) = patch.hub_opens.as_ref() {
        match hub_opens_value(v) {
            Some(k) => s.hub_opens = k.into(),
            None => log::warn!("[settings] hubOpens '{v}' is unknown: kept {}", s.hub_opens),
        }
    }
    if let Some(v) = patch.snip_scope.as_ref() {
        if valid_snip_scope(v) {
            s.snip_scope = v.clone();
        } else {
            log::warn!("[settings] snipScope '{v}' is unknown: kept {}", s.snip_scope);
        }
    }
    if let Some(v) = patch.warm_loading {
        s.warm_loading = v;
    }
    if let Some(v) = patch.warm_skip.clone() {
        s.warm_skip = v.into_iter().filter(|x| matches!(x.as_str(), "hub" | "chunks")).collect();
    }
    let keep_ready_before = s.snip_keep_ready;
    if let Some(v) = patch.snip_keep_ready {
        s.snip_keep_ready = v;
    }
    if let Some(v) = patch.tab_unload_minutes {
        s.tab_unload_minutes = v.min(240);
    }
    if let Some(v) = patch.explorer_open_with {
        crate::files::set_explorer_verb(v)?;
        s.explorer_open_with = v;
        // The right-click entry and the Open with list are written together.
        if s.register_file_types {
            let _ = crate::assoc::apply(true, v);
        }
    }
    if let Some(v) = patch.register_file_types {
        crate::assoc::apply(v, s.explorer_open_with)?;
        s.register_file_types = v;
    }
    if let Some(v) = patch.reuse_viewer_window {
        s.reuse_viewer_window = v;
    }
    if let Some(v) = patch.open_outside_in {
        s.open_outside_in = if v == "tab" { "tab".into() } else { "window".into() };
    }

    if let Some(v) = patch.buffer_seconds {
        s.buffer_seconds = v.clamp(5, crate::settings::MAX_BUFFER_SECONDS);
    }
    if let Some(v) = patch.target_fps {
        s.target_fps = v.clamp(24, 240);
    }
    if let Some(v) = patch.bitrate_kbps {
        s.bitrate_kbps = v.clamp(1_000, 150_000);
    }
    if let Some(v) = patch.codec {
        s.codec = v;
    }
    if let Some(v) = patch.monitor_index {
        s.monitor_index = v;
    }
    // What PC sound records is applied live (the sound planner switches its
    // streams within 100 ms), so it neither restarts the engine nor needs a
    // running recording stopped.
    let source_changed = patch.capture_source.as_ref().map(|v| *v != s.capture_source).unwrap_or(false)
        || patch.capture_cursor.map(|v| v != s.capture_cursor).unwrap_or(false)
        || patch.display_method.map(|v| v != s.display_method).unwrap_or(false);
    if source_changed && state.engine.recording_status().is_some() {
        return Err("Stop the recording before changing what to record.".into());
    }
    if let Some(v) = patch.capture_source.clone() {
        s.capture_source = v;
    }
    if let Some(v) = patch.app_audio.clone() {
        s.app_audio = v;
    }
    if let Some(v) = patch.capture_cursor {
        s.capture_cursor = v;
    }
    if let Some(v) = patch.display_method {
        s.display_method = v;
    }
    if let Some(v) = patch.capture_system_audio {
        s.capture_system_audio = v;
    }
    if let Some(v) = patch.capture_microphone {
        s.capture_microphone = v;
    }
    if let Some(v) = patch.output_dir.clone() {
        std::fs::create_dir_all(&v).map_err(|e| e.to_string())?;
        s.output_dir = v;
    }
    if let Some(v) = patch.open_trimmer_after_save {
        s.open_trimmer_after_save = v;
    }
    if let Some(v) = patch.minimize_to_tray {
        s.minimize_to_tray = v;
    }
    if let Some(v) = patch.keep_window_warm {
        s.keep_window_warm = v;
    }
    if let Some(v) = patch.media_double_click {
        // One of the four choices; anything else keeps the old one.
        if matches!(v.as_str(), "none" | "fullscreen" | "playpause" | "zoom") {
            s.media_double_click = v;
        }
    }
    if let Some(v) = patch.modules {
        s.modules = Some(v.into_iter().filter(|m| !m.is_empty() && m.len() < 32).take(32).collect());
    }
    if let Some(v) = patch.start_modules {
        s.start_modules = Some(v.into_iter().filter(|m| crate::shell::HEAVY.contains(&m.as_str())).collect());
    }
    if let Some(v) = patch.autostart_buffer {
        s.autostart_buffer = v;
    }
    if let Some(v) = patch.play_save_sound {
        s.play_save_sound = v;
    }
    if let Some(v) = patch.notify_sound {
        s.notify_sound = v;
    }
    if let Some(v) = patch.save_card {
        if matches!(v.as_str(), "auto" | "always" | "off") {
            s.save_card = v;
        }
    }
    if let Some(v) = patch.save_card_size {
        if matches!(v.as_str(), "small" | "normal" | "large") {
            s.save_card_size = v;
        }
    }
    if let Some(v) = patch.marks_preroll.filter(|v| v.is_finite()) {
        s.marks_preroll = v.clamp(0.0, 30.0);
    }
    if let Some(v) = patch.marks_save_clip {
        s.marks_save_clip = v;
    }
    if let Some(v) = patch.marks_chime {
        s.marks_chime = v;
    }
    if let Some(v) = patch.save_card_seconds {
        if v.is_finite() {
            s.save_card_seconds = v.clamp(1.0, 10.0);
        }
    }
    if let Some(v) = patch.save_card_corner {
        if matches!(v.as_str(), "top-right" | "top-left" | "top-middle" | "bottom-left" | "bottom-right" | "bottom-middle") {
            s.save_card_corner = v;
        }
    }
    if let Some(v) = patch.save_card_opacity {
        s.save_card_opacity = v.clamp(30, 100);
    }
    if let Some(v) = patch.save_card_off {
        let mut v: Vec<String> = v.into_iter().filter(|k| matches!(k.as_str(), "clip" | "recording" | "screenshot" | "mark")).collect();
        v.sort();
        v.dedup();
        s.save_card_off = v;
    }
    if let Some(v) = patch.save_card_never_games {
        let mut out: Vec<String> = Vec::new();
        for g in v.into_iter().map(|g| g.trim().chars().take(120).collect::<String>()).filter(|g| !g.is_empty()) {
            if !out.iter().any(|o| o.eq_ignore_ascii_case(&g)) {
                out.push(g);
            }
        }
        out.truncate(100);
        s.save_card_never_games = out;
    }
    if let Some(v) = patch.replay_store.clone() {
        if matches!(v.as_str(), "auto" | "memory" | "disk") {
            s.replay_store = v;
        }
    }
    if let Some(v) = patch.notify_info {
        s.notify_info = v;
    }
    if let Some(v) = patch.show_ui_in_captures {
        s.show_ui_in_captures = v;
        crate::floating::set_shown(&app, v);
    }
    if let Some(v) = patch.idle_hub_minutes {
        if matches!(v, 0 | 1 | 2 | 5) {
            s.idle_hub_minutes = v;
        }
    }
    if let Some(v) = patch.clip_warn {
        if matches!(v.as_str(), "both" | "app" | "off") {
            s.clip_warn = v;
        }
    }
    if let Some(v) = patch.resource_guard_mode {
        s.resource_guard_mode = if v == "warn" { "warn".into() } else { "protect".into() };
    }
    if let Some(v) = patch.audio_kbps {
        s.audio_kbps = crate::media::audio::snap_aac_kbps(v);
    }
    if let Some(v) = patch.audio_mono {
        s.audio_mono = v;
    }
    if let Some(v) = patch.replay_ram_limit_mb {
        // 0 = automatic; a typed limit of at least 256 MB.
        s.replay_ram_limit_mb = if v == 0 { 0 } else { v.clamp(256, 1 << 20) };
    }
    if let Some(v) = patch.resource_guard {
        s.resource_guard = v;
    }
    if let Some(v) = patch.always_on_top {
        s.always_on_top = v;
    }
    if let Some(v) = patch.auto_switch_profiles {
        s.auto_switch_profiles = v;
    }
    if let Some(v) = patch.launch_at_startup {
        // Registry Run key lives with the OS; keep it in sync with the setting
        // so a corrupt settings.json can never leave an unwanted autostart.
        s.launch_at_startup = v;
        use tauri_plugin_autostart::ManagerExt;
        if std::env::var_os("LASTSHOT_TEST_INSTANCE").is_some() {
            // A test copy never touches the real Run key.
        } else if v {
            if let Err(e) = app.autolaunch().enable() {
                return Err(format!("could not enable launch at startup: {e}"));
            }
        } else if let Err(e) = app.autolaunch().disable() {
            return Err(format!("could not disable launch at startup: {e}"));
        }
        if std::env::var_os("LASTSHOT_TEST_INSTANCE").is_none() {
            std::thread::spawn(move || {
                crate::startup::sync_task(v);
            });
        }
    }
    if let Some(v) = patch.auto_cleanup_days {
        s.auto_cleanup_days = v;
    }
    if let Some(v) = patch.cleanup_max_gb {
        s.cleanup_max_gb = if v.is_finite() { v.clamp(0.0, 100_000.0) } else { 0.0 };
    }
    if let Some(v) = patch.organize_by_game {
        s.organize_by_game = v;
    }
    if let Some(v) = patch.autosave_on_game_exit {
        s.autosave_on_game_exit = v;
    }
    if let Some(v) = patch.performance_mode {
        s.performance_mode = v;
        // Capture caps (1080p/60 + encoder tuning) are read when the engine
        // starts. The deck offers APPLY & RESTART for an immediate switch.
    }
    if let Some(v) = patch.privacy_pause_when_unfocused {
        s.privacy_pause_when_unfocused = v;
    }
    if let Some(v) = patch.discord_presence {
        s.discord_presence = v;
    }
    if let Some(v) = patch.discord_show_game {
        s.discord_show_game = v;
    }
    if let Some(v) = patch.discord_show_button {
        s.discord_show_button = v;
    }
    if let Some(v) = patch.discord_show_idle {
        s.discord_show_idle = v;
    }
    if let Some(v) = patch.discord_second_card {
        s.discord_second_card = v;
    }
    if let Some(v) = patch.discord_game_cards.clone() {
        s.discord_game_cards = crate::settings::GameCard::clean_all(v);
    }
    if let Some(v) = patch.discord_away_minutes {
        s.discord_away_minutes = v.min(24 * 60);
    }
    if let Some(v) = patch.discord_away_mode {
        s.discord_away_mode = if v == crate::settings::AwayMode::Away { v } else { crate::settings::AwayMode::Hide };
    }
    if let Some(v) = patch.discord_hide_toasts_streaming {
        s.discord_hide_toasts_streaming = v;
    }
    if let Some(v) = patch.discord_games.clone() {
        s.discord_games = crate::game_detect::exe_list(v);
    }
    if let Some(v) = patch.discord_not_games.clone() {
        s.discord_not_games = crate::game_detect::exe_list(v);
        // Not a game wins: off the learned list too.
        let not = s.discord_not_games.clone();
        s.discord_learned.retain(|e| !not.contains(e));
    }
    if let Some(v) = patch.discord_learned.clone() {
        s.discord_learned = crate::game_detect::exe_list(v);
    }
    if let Some(v) = patch.game_volume {
        s.game_volume = v.clamp(0, 100);
    }
    if let Some(v) = patch.mic_volume {
        s.mic_volume = v.clamp(0, 100);
    }
    if let Some(v) = patch.mic_device_id.clone() {
        let clean = if v.trim().is_empty() || v == "default" {
            None
        } else {
            Some(v)
        };
        s.mic_device_id = clean;
    }
    if let Some(v) = patch.adaptive_eco {
        s.adaptive_eco = v;
        // Re-evaluate immediately so enabling ECO reacts now, not at the next
        // poll. The deck applies the resulting buffer change itself.
    }
    if let Some(v) = patch.eco_battery_threshold_pct {
        s.eco_battery_threshold_pct = v.clamp(5, 100);
    }
    if let Some(v) = patch.eco_ram_free_gbs {
        s.eco_ram_free_gbs = v.clamp(1, 32);
    }
    if let Some(v) = patch.check_updates_on_startup {
        s.check_updates_on_startup = v;
    }
    if let Some(v) = patch.update_track {
        if !["auto", "stable", "beta"].contains(&v.as_str()) {
            return Err("update track must be auto, stable or beta".into());
        }
        s.update_track = v;
    }
    if let Some(v) = patch.share_size_mb {
        if !v.is_finite() {
            return Err("size limit must be a number".into());
        }
        s.share_size_mb = v.clamp(1.0, 2000.0);
    }
    if let Some(v) = patch.discord_channels {
        s.discord_channels = clean_discord_channels(v);
    }
    if let Some(v) = patch.snip_save_to_folder {
        s.snip_save_to_folder = v;
    }
    if let Some(v) = patch.library_folders.as_ref() {
        let mut seen = std::collections::HashSet::new();
        s.library_folders = v
            .iter()
            .map(|f| f.trim().to_string())
            .filter(|f| !f.is_empty() && seen.insert(f.to_lowercase()))
            .take(20)
            .collect();
    }

    // Persist first: if this fails, nothing below runs and the in-memory
    // settings are untouched.
    s.save()?;

    // ---- live side effects, applied only after the patch is durable ----
    if patch.replay_ram_limit_mb.is_some() {
        state.engine.set_ram_limit_mb(s.replay_ram_limit_mb);
    }
    if patch.adaptive_eco.is_some() {
        crate::media::ring_budget::set_shorten(s.adaptive_eco);
    }
    if patch.buffer_seconds.is_some() {
        state.engine.set_buffer_seconds(s.buffer_seconds);
    }
    if patch.replay_store.is_some() {
        state.engine.set_replay_store(&s.replay_store);
    }
    if let Some(dir) = patch.output_dir {
        // Point the running engine at the new folder so the next Alt+C flush
        // lands where the gallery is scanning — no restart required.
        state.engine.set_output_dir(std::path::PathBuf::from(&dir));
        // The trimmer's <video> loads through the asset: protocol, whose scope
        // is a static glob in tauri.conf.json. Widen it to the new folder or
        // previews break the moment the user moves the library.
        crate::allow_asset_dir(&app, &dir);
    }
    if patch.library_folders.is_some() {
        for dir in &s.library_folders {
            crate::allow_asset_dir(&app, dir);
        }
    }
    if patch.recording_dir.is_some() && !s.recording_dir.is_empty() {
        crate::allow_asset_dir(&app, &s.recording_dir);
    }
    if let Some(v) = patch.always_on_top {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_always_on_top(v);
        }
    }
    if let Some(v) = patch.privacy_pause_when_unfocused {
        // If privacy just turned on while no game is focused, gate the engine
        // immediately instead of waiting for the next foreground poll.
        if v {
            state.engine.set_privacy_gate(privacy_should_gate());
        } else {
            state.engine.set_privacy_gate(false);
        }
    }
    if patch.game_volume.is_some() || patch.mic_volume.is_some() {
        state
            .engine
            .set_audio_volumes(s.game_volume, crate::recording::effective_mic_volume(s.mic_volume));
    }
    if let Some(v) = patch.clean_voice {
        s.clean_voice = v;
        crate::media::voice::set_clean_voice(v);
    }
    if patch.mic_device_id.is_some() {
        state.engine.set_mic_device(s.mic_device_id.clone());
    }
    if let Some(v) = patch.mic_device_ids.clone() {
        let mut clean: Vec<String> = Vec::new();
        for id in v.into_iter().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()) {
            if !clean.contains(&id) {
                clean.push(id);
            }
        }
        s.mic_device_ids = clean;
    }
    if let Some(v) = patch.record_own_sound {
        s.record_own_sound = v;
    }
    if patch.app_audio.is_some() || patch.mic_device_ids.is_some() || patch.record_own_sound.is_some() {
        crate::media::audio::set_sources(s.app_audio.clone(), s.mic_device_ids.clone(), s.record_own_sound);
    }
    if let Some(v) = patch.separate_tracks {
        s.separate_tracks = v;
        crate::media::audio::set_separate(v);
    }
    if let Some(v) = patch.share_tracks {
        s.share_tracks = v;
        crate::media::audio::set_share_tracks(v);
    }

    *state.settings.write() = s.clone();
    if patch.discord_presence.is_some() || patch.discord_show_game.is_some() || patch.discord_show_button.is_some() || patch.discord_show_idle.is_some() || patch.discord_second_card.is_some() || patch.discord_games.is_some() || patch.discord_not_games.is_some() || patch.discord_learned.is_some() || patch.discord_game_cards.is_some() || patch.discord_away_minutes.is_some() || patch.discord_away_mode.is_some() {
        crate::discord::poke();
    }
    // Quiet while streaming turned off mid-stream: what waited shows now.
    if patch.discord_hide_toasts_streaming == Some(false) {
        crate::toast::show_held(&app);
    }
    // Every window (tabs in their own windows too) shows the same settings.
    let _ = app.emit(EVT_SETTINGS, &s);
    if patch.ui_scale.is_some() {
        crate::shell::apply_scale_all(&app, s.ui_scale);
    }
    // A new source takes effect at once: restart a running engine with it
    // (off the main thread; the replay keeps its history). So do the frame
    // rate, quality, codec, Light recording, monitor and sound quality
    // (`engine_changed`): what Home says is what the next clip gets, never
    // "applies after a restart" (user, 2026-12-07). During a screen recording
    // the restart waits until it stops (restart_engine_soon never cuts it).
    if (source_changed || before.engine_changed(&s)) && state.engine.is_running() {
        crate::recording::restart_engine_soon(&app);
    }
    // Only when it really changed (Import and Reset send every key).
    if let Some(v) = patch.snip_keep_ready.filter(|v| *v != keep_ready_before) {
        crate::snip::keep_ready_changed(&app, v);
    }
    // After the write: the bar reads the new mode and hotkey.
    if patch.studio_layers.is_some() || patch.monitor_index.is_some() {
        crate::ext::studio_sync(&app);
    }
    if patch.control_bar.is_some() || patch.hotkey_record.is_some() || patch.hotkey_pause.is_some() || patch.hotkey_mark.is_some() || patch.hotkey_rec_mic.is_some() {
        crate::recording::sync_bar(&app);
        crate::recording::emit_state(&app);
    }
    // Auto profiles, auto-save on exit, privacy pause and ECO run with no
    // window: start their watcher when one was just turned on.
    crate::background::sync(&app);
    Ok(s)
}

/// Battery + RAM snapshot for the adaptive ECO capture mode. Cheap local
/// reads (one syscall each) — safe to poll every few seconds.
#[tauri::command]
pub fn get_power_state() -> Result<crate::power::PowerState, String> {
    crate::power::read_power_state()
}


// ---------------------------------------------------------------------------
// Clip metadata (favourites + tags)
// ---------------------------------------------------------------------------

/// Stars / unstars a clip (persisted in the sidecar store).
#[tauri::command]
pub async fn set_clip_favorite(
    app: AppHandle,
    path: String,
    favorite: bool,
) -> Result<ClipMetaEntry, String> {
    meta_job(app, move |state| {
        if !std::path::Path::new(&path).exists() {
            return Err(format!("clip not found: {path}"));
        }
        let r = state.clip_meta.lock().set_favorite(&path, favorite);
        crate::library_feed::meta_changed(std::slice::from_ref(&path));
        r
    })
    .await
}

/// Replaces the custom tags of a clip (persisted in the sidecar store).
#[tauri::command]
pub async fn set_clip_tags(
    app: AppHandle,
    path: String,
    tags: Vec<String>,
) -> Result<ClipMetaEntry, String> {
    meta_job(app, move |state| {
        if !std::path::Path::new(&path).exists() {
            return Err(format!("clip not found: {path}"));
        }
        let r = state.clip_meta.lock().set_tags(&path, tags);
        crate::library_feed::meta_changed(std::slice::from_ref(&path));
        r
    })
    .await
}

/// Privacy mode: tells the engine whether a game is currently focused. When
/// gated, the ring is cleared and capture stops feeding the encoder.
#[tauri::command]
pub fn set_privacy_gate(state: State<'_, AppState>, gate: bool) -> Result<(), String> {
    state.engine.set_privacy_gate(gate);
    Ok(())
}

/// The unstarred clips in the save location that are older than `days`
/// (path and size). Starred clips are kept forever: that is what starring is for.
async fn old_clip_victims(state: &AppState, days: u32) -> Result<Vec<(String, u64)>, String> {
    let dir = state.output_dir();
    let days = days.max(1);
    let cutoff = chrono::Utc::now() - chrono::Duration::days(days as i64);
    let clips = tauri::async_runtime::spawn_blocking(move || library::scan_directory(&dir, false))
        .await
        .map_err(|e| format!("cleanup task panicked: {e}"))?
        .map_err(|e| e.to_string())?;
    let meta = state.clip_meta.lock();
    Ok(clips
        .into_iter()
        .filter(|c| {
            chrono::DateTime::from_timestamp_millis(c.created_unix_ms).is_some_and(|created| created < cutoff)
                && !meta.get(&c.path).favorite
        })
        .map(|c| (c.path, c.size_bytes))
        .collect())
}

/// What the age cleanup did: moved to the Recycle Bin, kept because their
/// drive has no Recycle Bin (a network or removable drive), and failed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub moved: u32,
    pub no_bin: u32,
    pub failed: u32,
}

/// Moves clips older than `days` in the save location to the Recycle Bin (never
/// deleted for good: a clip on a drive without one is kept). Returns what
/// actually happened, so the UI can say it exactly. Runs off the main thread.
#[tauri::command]
pub async fn cleanup_old_clips(state: State<'_, AppState>, days: u32) -> Result<CleanupResult, String> {
    let all: Vec<String> = old_clip_victims(&state, days).await?.into_iter().map(|v| v.0).collect();
    let (victims, kept) = crate::library_ops::partition_by_bin(&all);
    let no_bin = kept.len() as u32;
    if victims.is_empty() {
        return Ok(CleanupResult { moved: 0, no_bin, failed: 0 });
    }
    let (moved, failed) = tauri::async_runtime::spawn_blocking(move || {
        let r = crate::library_ops::recycle_each(&victims);
        crate::library_feed::touched(&victims);
        r
    })
    .await
    .map_err(|e| format!("cleanup task panicked: {e}"))?;
    Ok(CleanupResult { moved, no_bin, failed })
}

pub static QUIT_ASK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// True once when Tray Quit asked while no page was listening.
#[tauri::command]
pub fn take_quit_ask() -> bool {
    QUIT_ASK.swap(false, std::sync::atomic::Ordering::AcqRel)
}

/// How many clips (and bytes) the age cleanup would move now: shown when the
/// age is picked, before anything runs.
#[tauri::command]
pub async fn preview_old_clips(state: State<'_, AppState>, days: u32) -> Result<(u32, u64), String> {
    let v = old_clip_victims(&state, days).await?;
    Ok((v.len() as u32, v.iter().map(|x| x.1).sum()))
}

/// Opens the Recycle Bin (the cleanup toasts offer it).
#[tauri::command]
pub fn open_recycle_bin(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path("shell:RecycleBinFolder", None::<&str>)
        .map_err(|e| e.to_string())
}

/// The clips to remove so the rest fit in `max_bytes`: oldest first, never a
/// starred one. Each entry: path, created (ms), size, starred.
pub fn over_quota(mut clips: Vec<(String, i64, u64, bool)>, max_bytes: u64) -> Vec<String> {
    let mut total: u64 = clips.iter().map(|c| c.2).sum();
    clips.sort_by_key(|c| c.1);
    let mut out = Vec::new();
    for (path, _, size, starred) in clips {
        if total <= max_bytes {
            break;
        }
        if starred {
            continue;
        }
        total = total.saturating_sub(size);
        out.push(path);
    }
    out
}

/// "Keep clips under N GB": at launch, the oldest unstarred clips in the save
/// location go to the Recycle Bin until the rest fit. Returns how many went.
#[tauri::command]
pub async fn cleanup_over_quota(state: State<'_, AppState>, max_gb: f32) -> Result<u32, String> {
    if !(max_gb.is_finite() && max_gb > 0.0) {
        return Ok(0);
    }
    let dir = state.output_dir();
    let clips = tauri::async_runtime::spawn_blocking(move || library::scan_directory(&dir, false))
        .await
        .map_err(|e| format!("cleanup task panicked: {e}"))?
        .map_err(|e| e.to_string())?;
    let list: Vec<(String, i64, u64, bool)> = {
        let meta = state.clip_meta.lock();
        clips.into_iter().map(|c| { let starred = meta.get(&c.path).favorite; (c.path, c.created_unix_ms, c.size_bytes, starred) }).collect()
    };
    let victims = over_quota(list, (max_gb as f64 * 1e9) as u64);
    if victims.is_empty() {
        return Ok(0);
    }
    // Only to a Recycle Bin: a clip on a drive without one is kept (never deleted for good, never asked in the background).
    let victims: Vec<String> = crate::library_ops::partition_by_bin(&victims).0;
    if victims.is_empty() {
        return Ok(0);
    }
    let (moved, _failed) = tauri::async_runtime::spawn_blocking(move || {
        let r = crate::library_ops::recycle_each(&victims);
        crate::library_feed::touched(&victims);
        r
    })
    .await
    .map_err(|e| format!("cleanup task panicked: {e}"))?;
    Ok(moved)
}

#[cfg(test)]
mod quota_tests {
    use super::over_quota;

    #[test]
    fn oldest_unstarred_go_first_until_the_rest_fit() {
        let gb = 1_000_000_000u64;
        let clips = vec![
            ("new".to_string(), 30, 2 * gb, false),
            ("oldest-starred".to_string(), 10, 2 * gb, true),
            ("old".to_string(), 20, 2 * gb, false),
        ];
        assert_eq!(over_quota(clips.clone(), 4 * gb), vec!["old".to_string()]);
        assert_eq!(over_quota(clips.clone(), 6 * gb), Vec::<String>::new());
        // Starred clips are never removed, even when the rest can't fit.
        assert_eq!(over_quota(clips, gb), vec!["old".to_string(), "new".to_string()]);
    }
}

// ---------------------------------------------------------------------------
// Capture profiles (per-game presets)
// ---------------------------------------------------------------------------

/// The game currently in the foreground, if any. The UI polls this at ~2 Hz
/// to drive profile auto-switching. Runs off the main thread because
/// `GetWindowTextW` sends a cross-process message that can block while a
/// hung foreground app ignores it.
#[tauri::command]
pub async fn get_foreground_game() -> Result<Option<ForegroundGame>, String> {
    tauri::async_runtime::spawn_blocking(crate::foreground::get_foreground_game)
        .await
        .map_err(|e| format!("foreground query panicked: {e}"))
}

/// What the Discord status shows right now (Settings › App › Discord status).
#[tauri::command]
pub fn get_discord_status() -> crate::discord::Status {
    crate::discord::status()
}

/// "Retry" under a refusal in Settings › Discord status (T40): forgets
/// Discord's refusal and sends the card again now, on the game's pid first
/// (paced: never past Discord's 5 per 20 s). The new status follows on the
/// next `get_discord_status`.
#[tauri::command]
pub fn retry_discord() {
    crate::discord::retry()
}

#[tauri::command]
pub fn get_profiles(state: State<'_, AppState>) -> Result<Vec<CaptureProfile>, String> {
    Ok(state.settings.read().profiles.clone())
}

/// Creates or updates a profile (matched by `id`). Returns the full settings
/// so the UI can re-render from a single source of truth.
#[tauri::command]
pub fn save_profile(
    state: State<'_, AppState>,
    profile: CaptureProfile,
) -> Result<Settings, String> {
    let mut s = state.settings.write();
    let id = profile.id.trim().to_ascii_lowercase();
    if id.is_empty() {
        return Err("profile id cannot be empty".into());
    }
    let mut profile = profile;
    profile.id = id.clone();
    if profile.name.trim().is_empty() {
        profile.name = id.clone();
    } else {
        profile.name = profile.name.trim().to_string();
    }
    profile.buffer_seconds = profile.buffer_seconds.clamp(5, crate::settings::MAX_BUFFER_SECONDS);
    profile.target_fps = profile.target_fps.clamp(24, 240);
    profile.bitrate_kbps = profile.bitrate_kbps.clamp(1_000, 150_000);

    if let Some(existing) = s.profiles.iter_mut().find(|p| p.id == id) {
        *existing = profile;
    } else {
        s.profiles.push(profile);
    }
    s.save()?;
    Ok(s.clone())
}

/// Removes a profile and any mappings that pointed at it.
#[tauri::command]
pub fn delete_profile(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<Settings, String> {
    let mut s = state.settings.write();
    let before = s.profiles.len();
    s.profiles.retain(|p| p.id != profile_id);
    if s.profiles.len() == before {
        return Err(format!("profile '{profile_id}' not found"));
    }
    s.profile_map.retain(|m| m.profile_id != profile_id);
    s.save()?;
    Ok(s.clone())
}

/// Replaces the whole exe → profile map. Rows with empty exes or unknown
/// profile ids are dropped; duplicate exes keep the first entry.
#[tauri::command]
pub fn set_profile_map(
    state: State<'_, AppState>,
    map: Vec<ProfileMapEntry>,
) -> Result<Settings, String> {
    let mut s = state.settings.write();
    let mut seen = std::collections::HashSet::new();
    let cleaned: Vec<ProfileMapEntry> = map
        .into_iter()
        .filter_map(|m| {
            let exe = m.exe_name.trim().to_ascii_lowercase();
            if exe.is_empty() || s.profile_by_id(&m.profile_id).is_none() {
                return None;
            }
            if !seen.insert(exe.clone()) {
                return None;
            }
            Some(ProfileMapEntry {
                profile_id: m.profile_id,
                exe_name: exe,
            })
        })
        .collect();
    s.profile_map = cleaned;
    s.save()?;
    Ok(s.clone())
}

/// Applies a profile right now: the buffer window changes live on the running
/// engine, and a new frame rate, bitrate or codec restarts it at once (the
/// replay keeps what it holds; during a recording it waits for the stop).
#[tauri::command]
pub fn apply_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<Settings, String> {
    let (out, restart) = {
        let mut s = state.settings.write();
        let before = s.clone();
        let profile = s
            .profile_by_id(&profile_id)
            .cloned()
            .ok_or_else(|| format!("profile '{profile_id}' not found"))?;
        s.apply_profile_values(&profile);
        state.engine.set_buffer_seconds(s.buffer_seconds);
        s.save()?;
        (s.clone(), before.engine_changed(&s))
    };
    crate::background::set_active_profile(&app, Some(profile_id));
    if restart && state.engine.is_running() {
        crate::recording::restart_engine_soon(&app);
    }
    Ok(out)
}

#[tauri::command]
pub async fn get_monitors() -> Result<Vec<MonitorInfo>, String> {
    // DXGI adapter/output enumeration is a COM walk; it must not run on the
    // main thread (a slow driver would freeze the window).
    tauri::async_runtime::spawn_blocking(enumerate_monitors)
        .await
        .map_err(|e| format!("monitor query panicked: {e}"))
}

#[tauri::command]
pub async fn get_audio_input_devices() -> Result<Vec<crate::media::audio::AudioDevice>, String> {
    // COM enumeration + property-store reads for every capture endpoint.
    tauri::async_runtime::spawn_blocking(crate::media::audio::enumerate_audio_devices)
        .await
        .map_err(|e| format!("audio device query panicked: {e}"))
}

#[tauri::command]
pub fn hide_main_window(app: AppHandle) -> Result<(), String> {
    // Off the IPC call that came from this very window.
    tauri::async_runtime::spawn(async move { crate::startup::close_main_to_tray(&app) });
    Ok(())
}

#[tauri::command]
pub fn quit_app(app: AppHandle, _state: State<'_, AppState>) -> Result<(), String> {
    // Only called after the page asked (App and Settings both do): the same exit as the tray's, which
    // also tells every page to write what it holds first.
    // An update waiting for "when I quit" goes in now.
    crate::updater::apply_on_quit();
    crate::quit_now(&app);
    Ok(())
}

// ---------------------------------------------------------------------------
// Clipboard (CF_HDROP)
// ---------------------------------------------------------------------------

pub(crate) mod clipboard {
    use std::path::PathBuf;

    /// Multi-file CF_HDROP: a double-NUL terminated list of wide paths, each
    /// file its own NUL-terminated string. Discord / Explorer / Teams paste
    /// handlers read exactly this shape.
    /// Opens the clipboard, trying again for about a third of a second: a
    /// clipboard manager or the app that was just pasted into often holds it
    /// for a few milliseconds, and "try again" should not be the user's job.
    #[cfg(all(windows, not(feature = "headless-sim")))]
    pub(crate) fn open_with_retry() -> Result<(), String> {
        use windows::Win32::System::DataExchange::OpenClipboard;
        let mut last = String::new();
        for i in 0..7 {
            match unsafe { OpenClipboard(None) } {
                Ok(()) => return Ok(()),
                Err(e) => last = format!("OpenClipboard: {e}"),
            }
            if i < 6 {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
        Err(last)
    }

    #[cfg(all(windows, not(feature = "headless-sim")))]
    pub fn copy_files(paths: &[PathBuf]) -> Result<(), String> {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::DataExchange::{
            CloseClipboard, EmptyClipboard, SetClipboardData,
        };
        use windows::Win32::Foundation::GlobalFree;
        use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
        use windows::Win32::System::Ole::CF_HDROP;
        use windows::Win32::UI::Shell::DROPFILES;

        for p in paths {
            if !p.exists() {
                return Err(crate::errors::explain_io(&std::io::Error::from(std::io::ErrorKind::NotFound), Some(p)));
            }
        }

        let mut wide: Vec<u16> = Vec::new();
        for p in paths {
            wide.extend(p.as_os_str().encode_wide());
            wide.push(0);
        }
        wide.push(0); // second NUL terminates the whole list

        let header = std::mem::size_of::<DROPFILES>();
        let total = header + wide.len() * 2;

        unsafe {
            let busy = |e: String| crate::errors::tagged("Windows did not let Lastshot put the files on the clipboard (another app may be using it). Try again.", crate::errors::Kind::InUse, &e);
            open_with_retry().map_err(busy)?;
            let result = (|| -> Result<(), String> {
                EmptyClipboard().map_err(|e| format!("EmptyClipboard: {e}"))?;
                let hmem =
                    GlobalAlloc(GMEM_MOVEABLE, total).map_err(|e| format!("GlobalAlloc: {e}"))?;
                let ptr = GlobalLock(hmem);
                if ptr.is_null() {
                    let _ = GlobalFree(hmem);
                    return Err("GlobalLock returned null".into());
                }
                std::ptr::write_bytes(ptr as *mut u8, 0, total);
                let df = ptr as *mut DROPFILES;
                (*df).pFiles = header as u32;
                (*df).fWide = true.into();
                std::ptr::copy_nonoverlapping(
                    wide.as_ptr(),
                    (ptr as *mut u8).add(header) as *mut u16,
                    wide.len(),
                );
                let _ = GlobalUnlock(hmem);
                // On success the clipboard owns the memory; on failure it is ours to free.
                if let Err(e) = SetClipboardData(CF_HDROP.0 as u32, HANDLE(hmem.0)) {
                    let _ = GlobalFree(hmem);
                    return Err(format!("SetClipboardData: {e}"));
                }
                Ok(())
            })();
            let _ = CloseClipboard();
            // Another app holding the clipboard is the usual cause: say so, the API name goes to the details.
            result.map_err(busy)
        }
    }

    #[cfg(any(not(windows), feature = "headless-sim"))]
    pub fn copy_files(paths: &[PathBuf]) -> Result<(), String> {
        for p in paths {
            if !p.exists() {
                return Err(format!("clip not found: {}", p.display()));
            }
        }
        let names: Vec<String> = paths
            .iter()
            .map(|p| p.display().to_string())
            .collect();
        log::info!("[lastshot] (stub) copied {} to clipboard", names.join(", "));
        Ok(())
    }
}

#[tauri::command]
pub fn simulate_device_loss(state: State<'_, AppState>) {
    state.engine.simulate_device_loss();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {

    /// Every saved setting has a field in `SettingsPatch` (or is on the short
    /// list of settings that have their own command). A setting the page
    /// writes but the patch does not read snaps back on the next refresh
    /// (hub_opens, snip_scope, snip_keep_ready and tab_unload_minutes did).
    #[test]
    fn every_setting_has_a_patch_field_or_its_own_command() {
        // Settings with their own command, not part of update_settings.
        const OWN_COMMAND: &[&str] = &[
            "appOutputs", "appOutputsNotice", "appOutputsRetired", "lastshotSound", "audioGuard", "cables", "popoutPlaces", "profileMap", "profiles",
            "quickBarAt", "shell", "snipKeys", "saveKeys", "snipRule", "startModulesRule", "modulesRule",
            // No page writes it and nothing reads it; old files carry it (kept, see settings.rs).
            "snipInFullscreen",
            // Written by the guard itself once it has explained its steps.
            "guardStepsExplained",
            // Written by the load (the corner move) and by the save card's one-time news.
            "saveCardRule",
            // Written by the hub itself once it has said why it cannot show over a game.
            "hubBlindTold",
            // Files' This PC index (Plus): its own command starts, stops and deletes the index.
            "pcIndex",
            // Written by the Discord watcher once, when it clears the old learned list.
            "discordLearnedV",
            // Written by the Discord watcher once, when it moves an old profile onto the away rule (discord.rs).
            "discordAwayV",
        ];
        let src = include_str!("commands.rs");
        // From the struct's name to its first closing brace at line start
        // (spacing around the name or the brace does not matter).
        let start = src.find("pub struct SettingsPatch").expect("SettingsPatch");
        let body = &src[start..];
        let body = &body[body.find('{').expect("struct body")..];
        let body = &body[..body.find("
}").expect("end of struct")];
        let camel = |snake: &str| {
            let mut out = String::new();
            let mut up = false;
            for c in snake.chars() {
                if c == '_' {
                    up = true;
                } else if up {
                    out.push(c.to_ascii_uppercase());
                    up = false;
                } else {
                    out.push(c);
                }
            }
            out
        };
        let patch: Vec<String> = body
            .lines()
            .filter_map(|l| l.trim().strip_prefix("pub "))
            .filter_map(|l| l.split(':').next())
            .map(camel)
            .collect();
        assert!(patch.len() > 50, "the patch field scan broke");
        let v = serde_json::to_value(crate::settings::Settings::default()).unwrap();
        let missing: Vec<&String> = v
            .as_object()
            .unwrap()
            .keys()
            .filter(|k| !patch.contains(k) && !OWN_COMMAND.contains(&k.as_str()))
            .collect();
        assert!(missing.is_empty(), "settings with no SettingsPatch field: {missing:?}");
    }

    #[test]
    fn an_old_files_hub_opens_still_imports() {
        use super::hub_opens_value;
        assert_eq!(hub_opens_value("bar"), Some("hub"));
        assert_eq!(hub_opens_value("hub"), Some("hub"));
        assert_eq!(hub_opens_value("shot"), Some("shot"));
        assert_eq!(hub_opens_value("nonsense"), None);
    }

    #[test]
    fn only_local_drive_letters_have_a_recycle_bin() {
        use crate::library_ops::has_recycle_bin;
        assert!(!has_recycle_bin(r"\\server\share\a.mp4"));
        assert!(!has_recycle_bin("relative.mp4"));
        assert!(!has_recycle_bin(r"\\?\C:\a.mp4"));
    }

    #[test]
    fn snip_scope_values() {
        use super::valid_snip_scope;
        for ok in ["auto", "all", "cursor", "monitor:0", "monitor:12"] {
            assert!(valid_snip_scope(ok), "{ok}");
        }
        for bad in ["", "monitor:", "monitor:x", "monitor:-1", "screen", "monitor:12345"] {
            assert!(!valid_snip_scope(bad), "{bad}");
        }
    }

    #[test]
    fn edits_of_outside_clips_go_to_the_save_folder() {
        use super::edit_dir;
        use std::path::{Path, PathBuf};
        let out = Path::new(r"C:\Videos\Lastshot");
        assert_eq!(
            edit_dir(out, Path::new(r"C:\Videos\Lastshot\cs2\a.mp4")),
            PathBuf::from(r"C:\Videos\Lastshot\cs2")
        );
        assert_eq!(edit_dir(out, Path::new(r"D:\Old\b.mp4")), out.to_path_buf());
        assert_eq!(edit_dir(out, Path::new(r"C:\Videos\LastshotOld\c.mp4")), out.to_path_buf());
    }

    use super::split_at_seconds;

    #[test]
    fn rejects_clips_too_short_to_split() {
        // 0.4 s is the minimum *total* length: it cannot produce two real
        // halves, and everything shorter is rejected too.
        assert!(split_at_seconds(0.4, 0.2).is_err());
        assert!(split_at_seconds(0.3, 0.1).is_err());
        assert!(split_at_seconds(0.0, 0.0).is_err());
    }

    #[test]
    fn passes_through_playheads_inside_the_media() {
        assert_eq!(split_at_seconds(10.0, 5.0).unwrap(), 5.0);
        assert_eq!(split_at_seconds(60.0, 30.0).unwrap(), 30.0);
        assert_eq!(split_at_seconds(10.0, 3.25).unwrap(), 3.25);
    }

    #[test]
    fn clamps_playhead_to_a_minimum_half_length() {
        // At the very start -> pushed to 0.2 s so part A is non-empty.
        assert_eq!(split_at_seconds(10.0, 0.0).unwrap(), 0.2);
        assert_eq!(split_at_seconds(10.0, -5.0).unwrap(), 0.2);
        // At/after the end -> pushed to duration - 0.2 s so part B is non-empty.
        assert_eq!(split_at_seconds(10.0, 9.9).unwrap(), 9.8);
        assert_eq!(split_at_seconds(10.0, 999.0).unwrap(), 9.8);
    }

    #[test]
    fn clamp_keeps_both_halves_inside_the_media() {
        // Whatever the playhead, both halves must be within [0, duration].
        for at in [-100.0, -0.1, 0.0, 0.2, 1.0, 5.0, 9.8, 10.0, 100.0] {
            let cut = split_at_seconds(10.0, at).unwrap();
            assert!(cut >= 0.2, "cut {cut} below 0.2");
            assert!(cut <= 9.8, "cut {cut} above duration - 0.2");
        }
    }
}


/// Windows that can be recorded on their own (front-most first).
#[tauri::command]
pub async fn list_windows() -> Result<Vec<crate::media::wincap::WindowInfo>, String> {
    tauri::async_runtime::spawn_blocking(crate::media::wincap::list_windows)
        .await
        .map_err(|e| e.to_string())
}
