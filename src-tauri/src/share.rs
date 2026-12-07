//! Sharing: shrink a clip under a size limit (optionally straight onto the
//! clipboard, ready to paste into Discord), and drag clips out of the app into
//! other programs. Everything stays on this PC.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::{clipboard, AppState};
use crate::media::shrink::{self, Crop, Segment, ShrinkResult, Target};

pub const EVT_SHRINK_PROGRESS: &str = "lastshot://shrink-progress";

#[derive(Clone, Serialize)]
struct ShrinkProgress {
    path: String,
    progress: f32,
    /// Which encode pass (1 = the first; a size target that overshot is encoded again).
    pass: u32,
}

/// What a share or export hands back: the finished file, plus what the page
/// should say beside it.
#[derive(Serialize)]
pub struct ShareResult {
    #[serde(flatten)]
    pub result: ShrinkResult,
    /// The file is made but could not be put on the clipboard (another
    /// program holds the clipboard). The page shows the file with "Show".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_warning: Option<String>,
    /// Why this took longer than a plain cut (the lossless cut did not fit).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Puts the finished file on the clipboard, off the UI thread (the clipboard
/// can be held by another program for a moment). A failure here never fails
/// the share: the file exists and is returned with the reason.
async fn finish(result: ShrinkResult, note: Option<String>, copy: bool) -> ShareResult {
    let mut copy_warning = None;
    if copy {
        let p = PathBuf::from(&result.path);
        let r = tauri::async_runtime::spawn_blocking(move || clipboard::copy_files(&[p]))
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r);
        if let Err(e) = r {
            log::warn!("[lastshot] share finished but the clipboard copy failed: {e}");
            copy_warning = Some(format!("The file is ready, but it could not be copied: {e}"));
        }
    }
    ShareResult { result, copy_warning, note }
}

/// Re-encodes a clip (or the `start..end` part of it) to fit the size limit
/// from Settings.
///
/// - `copy`: put the result on the clipboard as a file, ready to paste.
/// - `keep`: save it next to the original. Otherwise it goes to a temp folder
///   that is cleaned a day later, so quick shares do not clutter the library.
#[tauri::command]
pub async fn shrink_clip(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    start: Option<f32>,
    end: Option<f32>,
    copy: bool,
    keep: bool,
    limit_mb: Option<f32>,
) -> Result<ShareResult, String> {
    // The Share menu can pick a limit for this one share (10, 20, 50, your own); Settings is the default.
    let target_mb = limit_mb.filter(|v| v.is_finite() && *v >= 1.0).unwrap_or_else(|| state.settings.read().share_size_mb).clamp(1.0, 2000.0);
    let target_bytes = (target_mb as f64 * 1_048_576.0) as u64;
    let source = PathBuf::from(&path);
    let dir = if keep {
        state.edit_dir_for(&source)
    } else {
        crate::paths::share_temp_dir()
    };

    let h = app.clone();
    let p = path.clone();
    let (result, note) = tauri::async_runtime::spawn_blocking(move || {
        // The folder and the name are claimed on this thread: a stalled
        // share must not stall the window, and two shares of one clip
        // started together must not pick the same name.
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let mut reserved = shrink::Reserved::new(shrink::reserve_output_path(&dir, &source, target_bytes).map_err(|e| e.to_string())?);
        let dest = reserved.path().to_path_buf();
        let _scope = shrink::CancelScope::new(&p);
        shrink::reset_pass();
        let mut last = -1.0f32;
        let r = share_part(&source, start.unwrap_or(0.0), end, target_bytes, &dest, &mut |progress| {
            if shrink::should_report(last, progress, 0.02) {
                last = progress;
                let _ = h.emit(EVT_SHRINK_PROGRESS, ShrinkProgress { path: p.clone(), progress, pass: shrink::pass() });
            }
        });
        // The reserved file stays only when it holds the result (also cleaned up on a panic).
        reserved.settle(r.as_ref().map(|(res, _)| Some(std::path::Path::new(&res.path))).map_err(|_| ()));
        r
    })
    .await
    .map_err(|e| format!("shrink task failed: {e}"))??;

    Ok(finish(result, note, copy).await)
}

/// Shares `source[start..end]` under `limit` bytes without re-encoding
/// whatever already fits: the clip itself when it is whole and small
/// enough, a lossless cut when the part fits, a re-encode only otherwise.
/// The second value says why it was slower when the lossless cut did not do.
fn share_part(
    source: &std::path::Path,
    start: f32,
    end: Option<f32>,
    limit: u64,
    dest: &std::path::Path,
    progress: &mut dyn FnMut(f32),
) -> Result<(ShrinkResult, Option<String>), String> {
    let t0 = std::time::Instant::now();
    let probe = crate::media::library::probe(source).map_err(|e| e.to_string())?;
    let bytes = std::fs::metadata(source).map(|m| m.len()).map_err(|e| e.to_string())?;
    let result = |path: &std::path::Path, size: u64, secs: f32| ShrinkResult {
        path: path.to_string_lossy().to_string(),
        file_name: path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        size_bytes: size,
        duration_seconds: secs,
        width: probe.width,
        height: probe.height,
        fps: probe.fps,
        video_kbps: 0,
        elapsed_ms: t0.elapsed().as_secs_f32() * 1000.0,
        attempts: 0,
        engine: String::new(),
    };
    let mut note = None;
    let route = shrink::share_route(bytes, probe.duration_seconds as f64, start as f64, end.map(|e| e as f64), limit);
    // The whole clip with separate tracks: the mix alone goes (smaller, what Discord plays),
    // unless "Keep the tracks when sharing" is on. It may fit where the file with its tracks did not.
    let whole = start <= 0.0 && end.is_none_or(|e| e >= probe.duration_seconds - 0.05);
    if whole && !matches!(route, shrink::ShareRoute::Encode) || matches!(route, shrink::ShareRoute::AsIs) {
        match crate::media::library::share_whole(source, dest) {
            Ok(Some(size)) if size <= limit => {
                progress(1.0);
                return Ok((result(dest, size, probe.duration_seconds), None));
            }
            Ok(Some(_)) => {
                let _ = std::fs::File::create(dest);
            }
            Ok(None) => {}
            Err(e) => log::warn!("[lastshot] share: the mix-only copy failed ({e})"),
        }
    }
    match route {
        shrink::ShareRoute::AsIs => {
            progress(1.0);
            return Ok((result(source, bytes, probe.duration_seconds), None));
        }
        shrink::ShareRoute::Trim => {
            let stop = end.unwrap_or(probe.duration_seconds).min(probe.duration_seconds);
            match crate::media::library::trim_for_share(source, dest, start.max(0.0), stop) {
                Ok(t) if t.size_bytes <= limit => {
                    progress(1.0);
                    return Ok((result(dest, t.size_bytes, t.duration_seconds), None));
                }
                Ok(t) => {
                    log::info!("[lastshot] lossless cut is {} bytes, over {limit}: re-encoding", t.size_bytes);
                    note = Some("The part did not fit as it is, so it was re-encoded to the size limit, which takes longer.".to_string());
                }
                Err(e) => {
                    log::warn!("[lastshot] lossless cut for sharing failed ({e}): re-encoding");
                    note = Some("A quick cut was not possible for this clip, so it was re-encoded, which takes longer.".to_string());
                }
            }
            // Empty again, name kept (it is reserved for this job).
            let _ = std::fs::File::create(dest);
        }
        shrink::ShareRoute::Encode => {}
    }
    shrink::shrink_to_size(source, dest, limit, start, end, progress).map(|r| (r, note)).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentArg {
    path: String,
    start: f32,
    end: Option<f32>,
}

/// `dir/<stem>.mp4`, or `<stem>_2.mp4`, ... if taken. The name is taken for
/// good: an empty file is created with `create_new`, and the encode then
/// writes over it (so two exports started together get two names).
fn unique(dir: &std::path::Path, stem: &str) -> std::io::Result<PathBuf> {
    let mut n = 1;
    loop {
        let p = if n == 1 { dir.join(format!("{stem}.mp4")) } else { dir.join(format!("{stem}_{n}.mp4")) };
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => n += 1,
            Err(e) => return Err(e),
        }
    }
}

/// The clip editor's export: joins `segments` (parts of one clip, or several
/// clips) in order, optionally crops the picture, and re-encodes.
///
/// - `mode: "save"`: full quality, saved as a new clip (next to the original,
///   or in the clips folder when several clips are joined).
/// - `mode: "share"`: fits the size limit from Settings and goes to the temp
///   share folder; `copy` puts it on the clipboard.
///
/// Progress is reported on the shrink-progress channel under `progressKey`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_clip(
    app: AppHandle,
    state: State<'_, AppState>,
    segments: Vec<SegmentArg>,
    crop: Option<Crop>,
    mode: String,
    copy: bool,
    progress_key: Option<String>,
) -> Result<ShareResult, String> {
    let first = segments.first().ok_or("nothing to export")?;
    let first_path = PathBuf::from(&first.path);
    let key = progress_key.unwrap_or_else(|| first.path.clone());
    let joined = segments.iter().any(|s| s.path != first.path);
    let segs: Vec<Segment> = segments
        .iter()
        .map(|s| Segment { path: PathBuf::from(&s.path), start: s.start, end: s.end })
        .collect();

    // Where it goes is decided here (settings only); the folder and the name
    // are claimed on the worker thread, so a slow disk or share never holds
    // up the window, and two exports started together get two names.
    enum Place {
        Share { dir: PathBuf, bytes: u64 },
        Save { dir: PathBuf, stem: String },
    }
    let (target, place) = match mode.as_str() {
        "share" => {
            let mb = state.settings.read().share_size_mb.clamp(1.0, 2000.0);
            let bytes = (mb as f64 * 1_048_576.0) as u64;
            (Target::Size(bytes), Place::Share { dir: crate::paths::share_temp_dir(), bytes })
        }
        "save" => {
            if joined {
                let stem = format!("Lastshot_{}_joined", chrono::Local::now().format("%Y-%m-%d_%H-%M-%S"));
                (Target::Quality, Place::Save { dir: state.output_dir(), stem })
            } else {
                let stem = first_path
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| "clip".into());
                (Target::Quality, Place::Save { dir: state.edit_dir_for(&first_path), stem: format!("{stem}_edit") })
            }
        }
        other => return Err(format!("unknown export mode {other}")),
    };

    // One plain part of one clip for sharing: never re-encode what fits.
    let plain_share = matches!(target, Target::Size(_))
        && segs.len() == 1
        && crop.map_or(true, |c| c.w >= 0.999 && c.h >= 0.999);
    let h = app.clone();
    let (result, note) = tauri::async_runtime::spawn_blocking(move || {
        let mut reserved = shrink::Reserved::new(match place {
            Place::Share { dir, bytes } => {
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                shrink::reserve_output_path(&dir, &first_path, bytes).map_err(|e| e.to_string())?
            }
            Place::Save { dir, stem } => {
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                unique(&dir, &stem).map_err(|e| e.to_string())?
            }
        });
        let dest = reserved.path().to_path_buf();
        let _scope = shrink::CancelScope::new(&key);
        shrink::reset_pass();
        let mut last = -1.0f32;
        let mut report = |progress: f32| {
            if shrink::should_report(last, progress, 0.02) {
                last = progress;
                let _ = h.emit(EVT_SHRINK_PROGRESS, ShrinkProgress { path: key.clone(), progress, pass: shrink::pass() });
            }
        };
        let r = match (plain_share, target) {
            (true, Target::Size(limit)) => share_part(&segs[0].path, segs[0].start, segs[0].end, limit, &dest, &mut report),
            _ => shrink::export(&segs, crop, target, &dest, &mut report).map(|r| (r, None)).map_err(|e| e.to_string()),
        };
        // The reserved file stays only when it holds the result (also cleaned up on a panic).
        reserved.settle(r.as_ref().map(|(res, _)| Some(std::path::Path::new(&res.path))).map_err(|_| ()));
        r
    })
    .await
    .map_err(|e| format!("export task failed: {e}"))??;

    Ok(finish(result, note, copy).await)
}

/// Stops the shrink or export running under `key` (its clip path, or the
/// editor's progress key). The command then fails with "cancelled".
#[tauri::command]
pub fn cancel_shrink(key: String) -> bool {
    shrink::cancel(&key)
}

/// How long a network clip may take to answer before a drag gives up.
const DRAG_CHECK_MS: u64 = 400;

/// Starts a native file drag for one or several clips (all of them go), so they can be dropped into
/// Discord, a browser upload box, Explorer and so on. Call it from the
/// webview's `dragstart` (with `preventDefault`) while the button is held.
#[tauri::command]
pub async fn start_clip_drag(app: AppHandle, paths: Vec<String>) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    crate::commands::still_writing_check(&paths)?;
    let files: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    if files.is_empty() {
        return Err("clip not found".to_string());
    }
    // The drag lives only while the button is held, and every await here can
    // outlast the press. A clip on a local drive is checked in place (a stat
    // is microseconds, so the drag starts in the same turn). Only a network
    // path is looked at off the UI thread, for at most DRAG_CHECK_MS: a share
    // that does not answer would freeze the window, and a drag that late
    // would already be over.
    let local = files.iter().all(|f| !f.starts_with(r"\\"));
    let files = if local {
        if files.iter().any(|f| !f.exists()) {
            return Err("clip not found".to_string());
        }
        files
    } else {
        let check = tauri::async_runtime::spawn_blocking(move || {
            if files.iter().any(|f| !f.exists()) {
                return Err("clip not found".to_string());
            }
            Ok(files)
        });
        match tokio::time::timeout(std::time::Duration::from_millis(DRAG_CHECK_MS), check).await {
            Ok(r) => r.map_err(|e| format!("drag check failed: {e}"))??,
            Err(_) => return Err("The clip's network location is not answering".to_string()),
        }
    };
    #[cfg(all(windows, not(feature = "headless-sim")))]
    {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
        app.run_on_main_thread(move || {
            if let Err(e) = unsafe { drag::run(hwnd, &files) } {
                log::warn!("[lastshot] drag out failed: {e}");
            }
        })
        .map_err(|e| e.to_string())?;
    }
    #[cfg(any(not(windows), feature = "headless-sim"))]
    {
        let _ = (window, files);
    }
    Ok(())
}

#[cfg(all(windows, not(feature = "headless-sim")))]
mod drag {
    use std::path::PathBuf;

    /// Drags every file (a multi-clip drag carries them all, as one CF_HDROP
    /// list like File Explorer's), through the same shell data object the
    /// Files tab uses.
    pub unsafe fn run(hwnd: isize, files: &[PathBuf]) -> windows::core::Result<()> {
        crate::explorer_fs::drag::run(hwnd, files)
    }
}

// ------------------------------------------------------------------ GIF

/// A GIF the page made (frames decoded and encoded there: no encoder is in the exe).
#[derive(Serialize)]
pub struct GifSaved {
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_warning: Option<String>,
}

/// A real, finished GIF (a cut-off or wrong file never gets the .gif name).
pub(crate) fn is_gif(b: &[u8]) -> bool {
    b.len() > 16 && (b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) && b[b.len() - 1] == 0x3B
}

/// `dir/<stem>.gif`, or `<stem> (2).gif`, ... when taken.
pub(crate) fn gif_path(dir: &std::path::Path, stem: &str) -> PathBuf {
    let base = crate::projects::safe_name(stem);
    let mut p = dir.join(format!("{base}.gif"));
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{base} ({n}).gif"));
        n += 1;
    }
    p
}

/// Saves a finished GIF (`data` is base64) next to its clip (`keep`) or in the share temp folder,
/// and puts it on the clipboard when asked (a locked clipboard is a warning, never a failed save).
#[tauri::command]
pub async fn save_gif(state: State<'_, AppState>, data: String, source: Option<String>, stem: String, keep: bool, copy: bool) -> Result<GifSaved, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|e| format!("bad GIF data: {e}"))?;
    if !is_gif(&bytes) {
        return Err("The picture was not a finished GIF, so nothing was saved.".into());
    }
    let dir = match (&source, keep) {
        (Some(s), true) => state.edit_dir_for(std::path::Path::new(s)),
        (None, true) => state.output_dir(),
        _ => crate::paths::share_temp_dir(),
    };
    let size = bytes.len() as u64;
    let path = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = gif_path(&dir, &stem);
        let tmp = path.with_extension("gif.lastshot-tmp");
        std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
        Ok(path)
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut copy_warning = None;
    if copy {
        let p = path.clone();
        let r = tauri::async_runtime::spawn_blocking(move || clipboard::copy_files(&[p])).await.map_err(|e| e.to_string()).and_then(|r| r);
        if let Err(e) = r {
            copy_warning = Some(format!("The GIF is saved, but it could not be copied: {e}"));
        }
    }
    Ok(GifSaved { file_name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), path: path.to_string_lossy().into_owned(), size_bytes: size, copy_warning })
}

#[cfg(test)]
mod gif_tests {
    use super::*;

    #[test]
    fn only_a_finished_gif_is_saved() {
        assert!(is_gif(b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\x00\x00\x00\x00\x3b"));
        // No trailer: cut off.
        assert!(!is_gif(b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"));
        assert!(!is_gif(b"\x89PNG\r\n\x1a\n................."));
        assert!(!is_gif(b""));
    }

    #[test]
    fn names_are_safe_and_never_overwrite() {
        let dir = std::env::temp_dir().join(format!("lastshot-gif-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let a = gif_path(&dir, "ace: clutch/1v5");
        assert_eq!(a.file_name().unwrap().to_string_lossy(), "ace clutch 1v5.gif");
        std::fs::write(&a, b"x").unwrap();
        assert_eq!(gif_path(&dir, "ace: clutch/1v5").file_name().unwrap().to_string_lossy(), "ace clutch 1v5 (2).gif");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
