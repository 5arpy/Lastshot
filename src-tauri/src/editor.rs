//! Editor panel: timeline projects rendered to a new clip.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::AppState;
use crate::media::compose::{self, MediaInfo, Project};
use crate::media::library::ClipMetadata;
use crate::media::shrink::{self, Crop, Segment, ShrinkResult, Target};

pub const EVT_RENDER_PROGRESS: &str = "lastshot://render-progress";

/// What a file is (video / audio, length, size, frame rate). Also lets the
/// window play it.
#[tauri::command]
pub async fn media_info(app: AppHandle, path: String) -> Result<MediaInfo, String> {
    let p = PathBuf::from(&path);
    let _ = app.asset_protocol_scope().allow_file(&p);
    tauri::async_runtime::spawn_blocking(move || compose::media_info(&p).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Lets the window show pictures (and play files) picked from anywhere.
#[tauri::command]
/// Gives back the paths that no longer exist, so the editor can flag them.
pub fn allow_media(app: AppHandle, paths: Vec<String>) -> Vec<String> {
    crate::editor_media::allow_paths(&app, &paths);
    crate::editor_media::missing_paths(&paths)
}

/// Text subtitle tracks stored inside a video file (MKV, WebM, MP4), for the Viewer.
#[tauri::command]
pub async fn embedded_subtitles(path: String) -> Result<Vec<crate::media::container::subtitles::EmbeddedTrack>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::media::container::subtitles::read(std::path::Path::new(&path)).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Fonts attached to an MKV (byte ranges inside the file), for styled subtitles of that video only.
#[tauri::command]
pub async fn embedded_fonts(path: String) -> Result<Vec<crate::media::container::subtitles::AttachedFont>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::media::container::subtitles::fonts(std::path::Path::new(&path)).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Tracks and chapters of a video file (MKV, WebM, MP4), for the Viewer's info panel, chapter list and audio menu.
#[tauri::command]
pub async fn viewer_media_info(path: String) -> Result<crate::media::container::probe::MediaInfo, String> {
    tauri::async_runtime::spawn_blocking(move || crate::media::container::probe::read(std::path::Path::new(&path)).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// A copy of the video with only the `pick`-th sound track (stream copy, no re-encode) in the
/// temp folder, for the Viewer's audio-track switch. Made once per file and track; reused after.
#[tauri::command]
pub async fn audio_variant(app: AppHandle, path: String, pick: usize) -> Result<String, String> {
    temp_track_copy(app, path, pick, true).await
}

/// The `pick`-th sound track of a clip alone (no picture, stream copy, about 1.2 MB a
/// minute) in the temp folder: the Viewer plays it beside the video to mute, solo or mix a
/// clip's tracks (the mix, the game, voice chat, the mic). Made once per file and track.
#[tauri::command]
pub async fn sound_track_file(app: AppHandle, path: String, pick: usize) -> Result<String, String> {
    temp_track_copy(app, path, pick, false).await
}

async fn temp_track_copy(app: AppHandle, path: String, pick: usize, video: bool) -> Result<String, String> {
    use std::hash::{Hash, Hasher};
    let src = std::path::PathBuf::from(&path);
    let meta = std::fs::metadata(&src).map_err(|e| e.to_string())?;
    let dir = std::env::temp_dir().join("lastshot-viewer-audio");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (&path, meta.len(), meta.modified().ok(), pick, video).hash(&mut h);
    let dst = dir.join(format!("{:016x}.mp4", h.finish()));
    // Old copies (a week) are swept now and then.
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > std::time::Duration::from_secs(7 * 86400));
            if old && e.path() != dst {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    if !dst.is_file() {
        let (s, d) = (src.clone(), dst.clone());
        tauri::async_runtime::spawn_blocking(move || if video { crate::media::container::remux::remux_pick(&s, &d, Some(pick), &mut |_| {}) } else { crate::media::container::remux::remux_sound(&s, &d, pick, &mut |_| {}) }.map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())??;
    }
    let _ = app.asset_protocol_scope().allow_file(&dst);
    Ok(dst.to_string_lossy().to_string())
}

/// What `render_project` gives back: the new clip (save) or the shared file
/// (share, same shape as `shrink_clip`).
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum RenderOutput {
    Saved(ClipMetadata),
    Shared(ShrinkResult),
}

/// A file-name stem from the editor's suggestion: `<name>_edit_<stamp>`, or
/// `Lastshot_Edit_<stamp>` when nothing usable is left.
pub fn edit_stem(name: Option<&str>, stamp: &str) -> String {
    let clean: String = name
        .unwrap_or("")
        .chars()
        .map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim().trim_matches('.').trim();
    let clean: String = clean.chars().take(80).collect();
    let clean = clean.trim_end_matches(['.', ' ']);
    if clean.is_empty() || clean.chars().all(|c| c == '_') {
        format!("Lastshot_Edit_{stamp}")
    } else {
        format!("{clean}_edit_{stamp}")
    }
}

/// `dir/<stem>.mp4`, or `<stem>_2.mp4`, ... if taken, and the name is taken
/// at once: the empty file is created with `create_new`, so two renders
/// started together cannot pick the same name.
/// Wrap the result in `shrink::Reserved` so the empty or half-written file
/// is hidden from the library and removed when the job does not keep it.
fn reserve_unique(dir: &Path, stem: &str) -> std::io::Result<PathBuf> {
    let mut p = dir.join(format!("{stem}.mp4"));
    let mut n = 2;
    loop {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                p = dir.join(format!("{stem}_{n}.mp4"));
                n += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Renders the timeline. Progress goes out as `lastshot://render-progress`
/// (0-1).
///
/// - `mode: "save"` (default): `<name>_edit_<time>.mp4` in the save folder,
///   added to Clips; returns the clip.
/// - `mode: "share"`: into the temp share folder, aiming at `targetMb` (or
///   the share size from Settings), copied to the clipboard; returns a
///   `ShrinkResult`.
#[tauri::command]
pub async fn render_project(
    app: AppHandle,
    state: State<'_, AppState>,
    project: Project,
    mode: Option<String>,
    name: Option<String>,
) -> Result<RenderOutput, String> {
    let share = match mode.as_deref().unwrap_or("save") {
        "save" => false,
        "share" => true,
        other => return Err(format!("unknown render mode {other}")),
    };
    let mut project = project;
    let dir = if share {
        if !project.target_mb.is_some_and(|mb| mb > 0.0) {
            project.target_mb = Some(state.settings.read().share_size_mb.clamp(1.0, 2000.0) as f64);
        }
        crate::paths::share_temp_dir()
    } else {
        state.output_dir()
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let dest = reserve_unique(&dir, &edit_stem(name.as_deref(), &stamp)).map_err(|e| e.to_string())?;
    // The reserved file hides from the library while it renders and goes unless it holds the result.
    let mut reserved = crate::media::shrink::Reserved::new(dest.clone());
    let h = app.clone();
    let out = dest.clone();
    let t0 = std::time::Instant::now();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut last = -1.0f32;
        compose::render(&project, &out, &mut |p| {
            if crate::media::shrink::should_report(last, p, 0.01) {
                last = p;
                let _ = h.emit(EVT_RENDER_PROGRESS, p);
            }
        })
    })
    .await
    .map_err(|e| e.to_string())?;
    let r = match result {
        Ok(r) => r,
        Err(e) => {
            reserved.settle(Err(()));
            return Err(e.to_string());
        }
    };
    reserved.settle(Ok(Some(std::path::Path::new(&r.path))));
    let file_name = dest.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    if share {
        crate::commands::clipboard::copy_files(std::slice::from_ref(&dest))?;
        return Ok(RenderOutput::Shared(ShrinkResult {
            path: r.path,
            file_name,
            size_bytes: r.size_bytes,
            duration_seconds: r.duration_seconds as f32,
            width: r.width,
            height: r.height,
            fps: r.fps,
            video_kbps: r.video_kbps,
            elapsed_ms: t0.elapsed().as_secs_f32() * 1000.0,
            attempts: 1,
            engine: String::new(),
        }));
    }
    let write = crate::media::recorder::ClipWriteResult {
        path: r.path.clone(),
        file_name,
        duration_seconds: r.duration_seconds as f32,
        size_bytes: r.size_bytes,
        flush_ms: t0.elapsed().as_secs_f32() * 1000.0,
        width: r.width,
        height: r.height,
        fps: r.fps,
        has_audio: crate::media::library::probe(&dest).map(|p| p.has_audio).unwrap_or(false),
        warning: None,
        ..Default::default()
    };
    Ok(RenderOutput::Saved(crate::hotkeys::publish_saved_clip(&app, &write, None, "editor", false, false)))
}

// ------------------------------------------------------------------ export

pub const EVT_EXPORT_PROGRESS: &str = "lastshot://editor-export";

/// Progress of one editor export (`key` names the job).
#[derive(Debug, Clone, Serialize)]
pub struct ExportProgress {
    pub key: String,
    pub progress: f32,
    /// The size-fit pass (2+ when the first try came out too big).
    pub pass: u32,
}

/// What the editor asks for, decided by the editor's export plan:
///
/// - `route: "copy"`: one plain part of one file (`path`, `start..end`), cut
///   without re-encoding; with `targetMb` it is re-encoded only when the
///   cut does not fit.
/// - `route: "segments"`: parts of clips joined (and `crop`), re-encoded.
/// - `route: "render"`: the full `project` (effects, text, speed...).
///
/// `dest`: `"clips"` (a new clip, added to Clips), `"share"` (the temp share
/// folder, then the clipboard), `"send"` (the temp share folder, not the
/// clipboard: the caller sends the file on, e.g. to a Discord channel),
/// `"file"` (exactly `file`; written beside it first and moved in when
/// complete, so a stopped export leaves nothing).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportArgs {
    pub key: String,
    pub route: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub start: Option<f32>,
    #[serde(default)]
    pub end: Option<f32>,
    #[serde(default)]
    pub segments: Option<Vec<Segment>>,
    #[serde(default)]
    pub crop: Option<Crop>,
    #[serde(default)]
    pub project: Option<Project>,
    #[serde(default)]
    pub target_mb: Option<f64>,
    pub dest: String,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

/// The finished export: the file (snake_case, like `ShrinkResult`), how it
/// was made, and the new clip when it went to Clips.
#[derive(Debug, Serialize)]
pub struct ExportDone {
    #[serde(flatten)]
    pub file: ShrinkResult,
    /// "copy" (cut, no re-encode), "segments" or "render" (re-encoded),
    /// "shrink" (cut did not fit, re-encoded to the size), "as-is" (the file itself).
    pub route: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip: Option<ClipMetadata>,
    /// It came out bigger than the size aim (after a second, smaller pass).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub over: bool,
}

/// Where a "file" export is written while it runs: beside the target, so the
/// final move is a rename on the same drive.
pub fn part_path(target: &Path) -> PathBuf {
    part_path_n(target, 1)
}

fn part_path_n(target: &Path, n: u32) -> PathBuf {
    let stem = target.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "export".into());
    if n <= 1 {
        target.with_file_name(format!("{stem}.lastshot-part.mp4"))
    } else {
        target.with_file_name(format!("{stem}.lastshot-part-{n}.mp4"))
    }
}

/// Takes the part name for `target` at once (`create_new`: an existing file of
/// that name is never overwritten, and two exports to one target never share
/// one) and lists it, so a crash's leftover is swept at the next start.
pub fn reserve_part(target: &Path, list: &Path) -> std::io::Result<PathBuf> {
    let mut n = 1;
    loop {
        let p = part_path_n(target, n);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => {
                note_part(list, &p, true);
                return Ok(p);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 50 => n += 1,
            Err(e) => return Err(e),
        }
    }
}

/// The list of part files being written (`export-parts.txt` in the app data).
pub fn parts_list() -> PathBuf {
    crate::paths::app_data_dir().join("export-parts.txt")
}

static PARTS: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Adds `part` to (or takes it off) the list of part files in progress.
pub fn note_part(list: &Path, part: &Path, add: bool) {
    let _g = PARTS.lock();
    let key = part.to_string_lossy().to_string();
    let mut rows: Vec<String> = std::fs::read_to_string(list).unwrap_or_default().lines().filter(|l| !l.trim().is_empty() && !l.eq_ignore_ascii_case(&key)).map(str::to_string).collect();
    if add {
        rows.push(key);
    }
    if rows.is_empty() {
        let _ = std::fs::remove_file(list);
    } else {
        if let Some(d) = list.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = std::fs::write(list, rows.join("\n") + "\n");
    }
}

/// At start-up: part files a crash or power cut left in the user's folders go
/// to the Recycle Bin (never deleted for good); only listed ones, never a
/// file the user made. Returns the paths it handed to `throw_away`.
pub fn sweep_parts(list: &Path, throw_away: &dyn Fn(&[String])) -> Vec<String> {
    let rows: Vec<String> = {
        let _g = PARTS.lock();
        let rows = std::fs::read_to_string(list).unwrap_or_default().lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
        let _ = std::fs::remove_file(list);
        rows
    };
    let left: Vec<String> = rows.into_iter().filter(|p| Path::new(p).is_file() && !shrink::is_pending_output(Path::new(p))).collect();
    if !left.is_empty() {
        throw_away(&left);
    }
    left
}

/// Puts the finished export at `target` in one step: a rename over it
/// (MoveFileEx with REPLACE_EXISTING), so the old file stays until the new
/// one is in place. `made` is the part file, or the source itself when it
/// was the answer as it is (then it is copied to the part file first). On a
/// failure nothing is lost: the old file is as it was, the part file is kept
/// and the message says where the new export is.
pub fn place_export(made: &Path, part: &Path, target: &Path) -> Result<(), String> {
    if made != part {
        if let Err(e) = std::fs::copy(made, part) {
            let _ = std::fs::OpenOptions::new().write(true).truncate(true).open(part);
            return Err(crate::errors::explain_copy(&e, made, part));
        }
    }
    std::fs::rename(part, target).map_err(|e| {
        let why = crate::errors::explain_io(&e, Some(target));
        let at = part.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        crate::errors::reword(&why, |s| format!("{s} The new video is kept beside it as “{at}”; the old file was not changed."))
    })
}

/// A target file the save dialog gave: absolute, .mp4, in a folder that exists.
pub fn check_video_dest(dest: &str) -> Result<PathBuf, String> {
    let d = PathBuf::from(dest);
    if !d.is_absolute() {
        return Err("Pick where to save the video.".into());
    }
    let ext = d.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if ext != "mp4" {
        return Err("The video is saved as an .mp4 file.".into());
    }
    if !d.parent().is_some_and(|p| p.is_dir()) {
        return Err("That folder does not exist.".into());
    }
    Ok(d)
}

type Made = (ShrinkResult, String, Option<String>);

/// `source[start..end]` without re-encoding. With `limit`, a cut that does not
/// fit is re-encoded to the size; `as_is` lets the file itself be the answer
/// when it is whole and fits (a share: nothing is copied).
fn copy_part(source: &Path, start: f32, end: Option<f32>, limit: Option<u64>, dest: &Path, as_is: bool, report: &mut dyn FnMut(f32)) -> Result<Made, String> {
    let probe = crate::media::library::probe(source).map_err(|e| e.to_string())?;
    let bytes = std::fs::metadata(source).map(|m| m.len()).map_err(|e| e.to_string())?;
    let file = |path: &Path, size: u64, secs: f32| ShrinkResult {
        path: path.to_string_lossy().to_string(),
        file_name: path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        size_bytes: size,
        duration_seconds: secs,
        width: probe.width,
        height: probe.height,
        fps: probe.fps,
        video_kbps: 0,
        elapsed_ms: 0.0,
        attempts: 0,
        engine: String::new(),
    };
    let stop = end.unwrap_or(probe.duration_seconds).min(probe.duration_seconds);
    let Some(limit) = limit else {
        let t = crate::media::library::trim_stream_copy(source, dest, start.max(0.0), stop).map_err(|e| e.to_string())?;
        return Ok((file(dest, t.size_bytes, t.duration_seconds), "copy".into(), None));
    };
    let note = match shrink::share_route(bytes, probe.duration_seconds as f64, start as f64, end.map(|e| e as f64), limit) {
        shrink::ShareRoute::AsIs if as_is => match crate::media::library::share_whole(source, dest) {
            // Separate tracks: the mix alone goes, unless "Keep the tracks when sharing" is on.
            Ok(Some(size)) => return Ok((file(dest, size, probe.duration_seconds), "copy".into(), None)),
            _ => return Ok((file(source, bytes, probe.duration_seconds), "as-is".into(), None)),
        },
        shrink::ShareRoute::Encode => None,
        _ => match crate::media::library::trim_for_share(source, dest, start.max(0.0), stop) {
            Ok(t) if t.size_bytes <= limit => return Ok((file(dest, t.size_bytes, t.duration_seconds), "copy".into(), None)),
            Ok(_) => Some("The cut did not fit as it is, so it was made smaller to fit, which takes longer.".to_string()),
            Err(e) => {
                log::warn!("[lastshot] editor export: lossless cut failed ({e}); re-encoding");
                Some("An instant cut was not possible for this clip, so it was rendered, which takes longer.".to_string())
            }
        },
    };
    if shrink::is_cancelled() {
        return Err(shrink::CANCELLED.into());
    }
    shrink::shrink_to_size(source, dest, limit, start, end, report).map(|r| (r, "shrink".into(), note)).map_err(|e| e.to_string())
}

/// One export from the editor, stoppable with `cancel_shrink(key)`.
/// Progress goes out as `lastshot://editor-export` ({key, progress, pass}).
#[tauri::command]
pub async fn editor_export(app: AppHandle, state: State<'_, AppState>, args: ExportArgs) -> Result<ExportDone, String> {
    let limit = args.target_mb.filter(|mb| mb.is_finite() && *mb > 0.0).map(|mb| (mb.clamp(1.0, 4000.0) * 1_048_576.0) as u64);
    let first_source = match args.route.as_str() {
        "copy" => Some(PathBuf::from(args.path.as_deref().ok_or("nothing to export")?)),
        "segments" => Some(args.segments.as_ref().and_then(|s| s.first()).ok_or("nothing to export")?.path.clone()),
        "render" if args.project.is_some() => None,
        "render" => return Err("nothing to export".into()),
        other => return Err(format!("unknown export route {other}")),
    };
    let dest_kind = args.dest.clone();
    let (dir, target_file) = match dest_kind.as_str() {
        "clips" => (
            match (&first_source, args.route.as_str()) {
                (Some(src), "copy") => state.edit_dir_for(src),
                _ => state.output_dir(),
            },
            None,
        ),
        "share" | "send" => (crate::paths::share_temp_dir(), None),
        "file" => {
            let f = check_video_dest(args.file.as_deref().unwrap_or(""))?;
            (f.parent().map(Path::to_path_buf).unwrap_or_default(), Some(f))
        }
        other => return Err(format!("unknown export place {other}")),
    };
    let stamp = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let stem = edit_stem(args.name.as_deref(), &stamp);
    // A send is made like a share (the clip itself when it already fits) but never put on the clipboard.
    let share = dest_kind == "share" || dest_kind == "send";
    let h = app.clone();
    let t0 = std::time::Instant::now();
    let ExportArgs { key, route, path, start, end, segments, crop, project, .. } = args;
    let to_file = target_file.is_some();
    let part_target = target_file.clone();
    let list = parts_list();
    let job = tauri::async_runtime::spawn_blocking(move || -> Result<(Made, shrink::Reserved), String> {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        // The name is taken at once (two exports never share one), hidden from
        // the library while it is written, and removed unless it holds the result.
        let dest = match &part_target {
            Some(t) => reserve_part(t, &list).map_err(|e| crate::errors::explain_io(&e, Some(t)))?,
            None => reserve_unique(&dir, &stem).map_err(|e| crate::errors::explain_io(&e, Some(&dir)))?,
        };
        let mut reserved = shrink::Reserved::new(dest.clone());
        let _scope = shrink::CancelScope::new(&key);
        shrink::reset_pass();
        let mut last = -1.0f32;
        let mut report = |progress: f32| {
            if shrink::should_report(last, progress, 0.01) {
                last = progress;
                let _ = h.emit(EVT_EXPORT_PROGRESS, ExportProgress { key: key.clone(), progress, pass: shrink::pass() });
            }
        };
        let made = match route.as_str() {
            "copy" => copy_part(&PathBuf::from(path.unwrap_or_default()), start.unwrap_or(0.0), end, limit, &dest, share, &mut report),
            "segments" => {
                let target = limit.map_or(Target::Quality, Target::Size);
                shrink::export(&segments.unwrap_or_default(), crop, target, &dest, &mut report)
                    .map(|r| (r, "segments".into(), None))
                    .map_err(|e| e.to_string())
            }
            _ => project.ok_or_else(|| "nothing to export".to_string()).and_then(|mut p| {
                let (r, note) = render_fit(&mut p, &dest, limit, &mut report)?;
                let file_name = dest.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                let file = ShrinkResult {
                    path: r.path,
                    file_name,
                    size_bytes: r.size_bytes,
                    duration_seconds: r.duration_seconds as f32,
                    width: r.width,
                    height: r.height,
                    fps: r.fps,
                    video_kbps: r.video_kbps,
                    elapsed_ms: 0.0,
                    attempts: shrink::pass(),
                    engine: String::new(),
                };
                Ok((file, "render".to_string(), note))
            }),
        };
        // Nothing half-made is left behind (a stopped export included), and a
        // share answered by the file itself leaves no empty copy. A part file
        // is renamed over the chosen file below, while it is still hidden.
        match &made {
            Ok((f, _, _)) if !to_file => reserved.settle(Ok(Some(Path::new(&f.path)))),
            Ok(_) => reserved.settle(Ok(None)),
            Err(_) => reserved.settle(Err(())),
        }
        let made = made?;
        report(1.0);
        Ok((made, reserved))
    })
    .await
    .map_err(|e| format!("export task failed: {e}"))?;
    let ((mut file, how, note), reserved) = job?;
    file.elapsed_ms = t0.elapsed().as_secs_f32() * 1000.0;
    let over = note.as_deref().is_some_and(|n| n.starts_with(OVER));

    if let Some(target) = &target_file {
        let made = PathBuf::from(&file.path);
        let part = reserved.path().to_path_buf();
        let placed = if &made == target { Ok(()) } else { place_export(&made, &part, target) };
        // Off the sweep list either way: in place, or kept for the user (the message names it).
        note_part(&parts_list(), &part, false);
        drop(reserved);
        placed?;
        file.path = target.to_string_lossy().to_string();
        file.file_name = target.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        return Ok(ExportDone { file, route: how, note, copy_warning: None, clip: None, over });
    }
    if dest_kind == "send" {
        return Ok(ExportDone { file, route: how, note, copy_warning: None, clip: None, over });
    }
    if share {
        let p = PathBuf::from(&file.path);
        let r = tauri::async_runtime::spawn_blocking(move || crate::commands::clipboard::copy_files(&[p]))
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r);
        let copy_warning = r.err().map(|e| format!("The file is ready, but it could not be copied: {e}"));
        return Ok(ExportDone { file, route: how, note, copy_warning, clip: None, over });
    }
    let p = PathBuf::from(&file.path);
    let write = crate::media::recorder::ClipWriteResult {
        path: file.path.clone(),
        file_name: file.file_name.clone(),
        duration_seconds: file.duration_seconds,
        size_bytes: file.size_bytes,
        flush_ms: file.elapsed_ms,
        width: file.width,
        height: file.height,
        fps: file.fps,
        has_audio: crate::media::library::probe(&p).map(|i| i.has_audio).unwrap_or(false),
        warning: None,
        ..Default::default()
    };
    let clip = crate::hotkeys::publish_saved_clip(&app, &write, None, "editor", false, false);
    Ok(ExportDone { file, route: how, note, copy_warning: None, clip: Some(clip), over })
}

/// Renders `p` to `dest`; with a size `limit` (bytes) the file is checked and,
/// when the bit-rate guess came out over (short clips, busy pictures), made
/// once more smaller. Still over: a note says by how much.
pub fn render_fit(p: &mut compose::Project, dest: &Path, limit: Option<u64>, report: &mut dyn FnMut(f32)) -> Result<(compose::RenderResult, Option<String>), String> {
    if let Some(b) = limit {
        p.target_mb = Some(b as f64 / 1_048_576.0);
    }
    let mut r = compose::render(p, dest, report).map_err(|e| e.to_string())?;
    let mut note = None;
    if let (Some(b), Some(mb)) = (limit, p.target_mb) {
        if r.size_bytes > b {
            shrink::set_pass(2);
            p.target_mb = Some(mb * smaller_aim(b, r.size_bytes));
            r = compose::render(p, dest, report).map_err(|e| e.to_string())?;
        }
        if r.size_bytes > b {
            note = Some(over_note(r.size_bytes, b));
        }
    }
    Ok((r, note))
}

/// How the size aim of a second pass shrinks after the first came out at
/// `got` for a limit of `limit` bytes (with room for the overshoot to repeat).
fn smaller_aim(limit: u64, got: u64) -> f64 {
    (limit as f64 / got.max(1) as f64 * 0.9).clamp(0.3, 0.95)
}

const OVER: &str = "It came out at";

fn over_note(got: u64, limit: u64) -> String {
    let mb = |b: u64| {
        let v = b as f64 / 1_048_576.0;
        if v < 1.0 { format!("{v:.2} MB") } else if (v - v.round()).abs() < 0.05 { format!("{} MB", v.round()) } else { format!("{v:.1} MB") }
    };
    format!("{OVER} {}, a little over the {} aim. Make it shorter, or pick a smaller size or frame rate.", mb(got), mb(limit))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stems_are_safe_file_names() {
        let s = "2026-11-16_10-00-00";
        assert_eq!(edit_stem(Some("Valorant 2026"), s), "Valorant 2026_edit_2026-11-16_10-00-00");
        assert_eq!(edit_stem(Some("a/b:c*?"), s), "a_b_c___edit_2026-11-16_10-00-00");
        assert_eq!(edit_stem(Some("  ..  "), s), "Lastshot_Edit_2026-11-16_10-00-00");
        assert_eq!(edit_stem(Some("<>"), s), "Lastshot_Edit_2026-11-16_10-00-00");
        assert_eq!(edit_stem(None, s), "Lastshot_Edit_2026-11-16_10-00-00");
        assert_eq!(edit_stem(Some(&"x".repeat(200)), s).len(), 80 + "_edit_".len() + s.len());
    }

    #[test]
    fn file_exports_are_written_beside_the_target() {
        let t = Path::new(r"C:\Videos\My clip.mp4");
        assert_eq!(part_path(t), Path::new(r"C:\Videos\My clip.lastshot-part.mp4"));
        assert!(check_video_dest("clip.mp4").is_err());
        let dir = std::env::temp_dir();
        assert!(check_video_dest(&dir.join("a.mov").to_string_lossy()).is_err());
        assert!(check_video_dest(&dir.join("a.MP4").to_string_lossy()).is_ok());
        assert!(check_video_dest(&dir.join("no-such-folder-xyz").join("a.mp4").to_string_lossy()).is_err());
    }

    #[test]
    fn a_failed_replace_keeps_the_old_file_and_the_new_export() {
        let dir = std::env::temp_dir().join(format!("lastshot-place-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("My clip.mp4");
        let list = dir.join("parts.txt");
        std::fs::write(&target, b"old").unwrap();
        // The name is taken with create_new and listed; a second export gets another one.
        let part = reserve_part(&target, &list).unwrap();
        let part2 = reserve_part(&target, &list).unwrap();
        assert_eq!(part, dir.join("My clip.lastshot-part.mp4"));
        assert_eq!(part2, dir.join("My clip.lastshot-part-2.mp4"));
        std::fs::write(&part, b"new").unwrap();
        {
            // A player holds the old file open with no sharing: the replace fails, nothing is lost.
            use std::os::windows::fs::OpenOptionsExt;
            let _held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&target).unwrap();
            let e = place_export(&part, &part, &target).unwrap_err();
            assert!(e.contains("My clip.lastshot-part.mp4"), "{e}");
        }
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        assert_eq!(std::fs::read(&part).unwrap(), b"new");
        // Free again: one rename replaces it.
        place_export(&part, &part, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert!(!part.exists());
        // An as-is answer (the source itself) is copied beside first, then placed.
        let src = dir.join("source.mp4");
        std::fs::write(&src, b"src").unwrap();
        place_export(&src, &part2, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"src");
        assert!(src.exists());
        // A crash left part 1 listed (it is still on the list) and a fresh one: the sweep takes listed files only.
        let stray = dir.join("My clip.lastshot-part-7.mp4");
        std::fs::write(&stray, b"user's own").unwrap();
        let leftover = reserve_part(&target, &list).unwrap();
        let thrown = std::cell::RefCell::new(Vec::new());
        let got = sweep_parts(&list, &|p| thrown.borrow_mut().extend_from_slice(p));
        assert_eq!(got, vec![leftover.to_string_lossy().to_string()]);
        assert!(!list.exists() && stray.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_size_aim_that_came_out_over_is_retried_smaller_and_said() {
        assert!((smaller_aim(10_000_000, 11_000_000) - 0.818).abs() < 0.01);
        assert_eq!(smaller_aim(10_000_000, 100_000_000), 0.3);
        assert_eq!(over_note(10_901_504, 10_485_760), "It came out at 10.4 MB, a little over the 10 MB aim. Make it shorter, or pick a smaller size or frame rate.");
    }

    #[test]
    fn export_args_parse() {
        let a: ExportArgs = serde_json::from_str(r#"{"key":"k","route":"copy","path":"a.mp4","start":1,"end":3,"targetMb":10,"dest":"share"}"#).unwrap();
        assert_eq!((a.route.as_str(), a.dest.as_str(), a.target_mb), ("copy", "share", Some(10.0)));
        let b: ExportArgs = serde_json::from_str(r#"{"key":"k","route":"segments","segments":[{"path":"a.mp4","start":0,"end":2}],"crop":{"x":0,"y":0,"w":0.5,"h":1},"dest":"clips"}"#).unwrap();
        assert_eq!(b.segments.unwrap().len(), 1);
    }
}
