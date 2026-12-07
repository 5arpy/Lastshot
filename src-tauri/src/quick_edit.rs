//! The viewer's quick edit: keeps the parts of a clip the user chose and
//! saves them as a new clip, over the clip itself (safely, with Undo), or for
//! sharing, in one call.
//!
//! - **Lossless** (the default): the container cutter copies the kept parts
//!   without decoding (`media::container::cut`), so a minute of 1440p is
//!   saved in about the time it takes to copy the bytes, fragmented
//!   recordings and MKVs included. A part starts at its key frame; the
//!   viewer shows where before saving. A quarter turn is lossless too (the
//!   track header's matrix).
//! - **Exact** (asked for, or needed for crop, speed or a volume change):
//!   the editor's renderer (`media::compose`) encodes the parts frame-exact.
//!   A source the system reader cannot seek well (fragmented, MKV) is first
//!   copied out losslessly around each part, then encoded from there.
//!
//! Overwrite never loses the clip: the new file is written beside it and
//! checked, the original is renamed to a hidden `<name>.lastshot-original`
//! beside it (same drive, one rename), the new one takes the name. A journal
//! in the app data lists each swap: Undo puts the original back; at the next
//! start a swap a crash cut short is rolled back and finished ones send the
//! kept original to the Recycle Bin.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::commands::AppState;
use crate::editor::{ExportDone, ExportProgress, EVT_EXPORT_PROGRESS};
use crate::media::compose::{self, AudioItem, Project};
use crate::media::container::cut;
use crate::media::shrink::{self, ShrinkResult};

/// What the viewer asks for.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickArgs {
    /// Names the job: progress events and `cancel_shrink(key)`.
    pub key: String,
    /// The clip.
    pub path: String,
    /// The kept parts, seconds from the start, in play order.
    pub parts: Vec<[f64; 2]>,
    /// Frame-exact (re-encoded) instead of from the key frame.
    #[serde(default)]
    pub exact: bool,
    /// Part of the picture to keep, fractions of the source frame (before the turn).
    #[serde(default)]
    pub crop: Option<QuickCrop>,
    /// Clockwise quarter turns on top of the clip's own: 0, 90, 180, 270.
    #[serde(default)]
    pub turn: u32,
    /// 1 = as is; 0.25..4.
    #[serde(default = "one")]
    pub speed: f64,
    /// Sound volume baked in (1 = as is, up to 8; limited, never clipped).
    #[serde(default = "one32")]
    pub gain: f32,
    /// Only the sound, as an .m4a.
    #[serde(default)]
    pub sound_only: bool,
    /// "clips" (a new clip beside it), "replace" (over the clip, with Undo),
    /// "share" (fits the share size, copied to the clipboard), "send" (fits,
    /// not copied: the caller sends it on, e.g. to Discord).
    pub dest: String,
    /// File-name stem for a new clip (unset: `<clip>_edit`).
    #[serde(default)]
    pub name: Option<String>,
}

fn one() -> f64 {
    1.0
}
fn one32() -> f32 {
    1.0
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub struct QuickCrop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl QuickCrop {
    /// The crop when it changes anything (inside the frame, at least 2 % wide).
    fn real(self) -> Option<QuickCrop> {
        let fin = |v: f64, d: f64| if v.is_finite() { v } else { d };
        let x = fin(self.x, 0.0).clamp(0.0, 1.0);
        let y = fin(self.y, 0.0).clamp(0.0, 1.0);
        let w = fin(self.w, 1.0).clamp(0.0, 1.0 - x);
        let h = fin(self.h, 1.0).clamp(0.0, 1.0 - y);
        if w < 0.02 || h < 0.02 || (w > 0.999 && h > 0.999) {
            return None;
        }
        Some(QuickCrop { x, y, w, h })
    }

    /// The crop is drawn on the frame as shown (the file's own turn applied);
    /// the renderer crops the stored frame before turning it.
    pub fn on_stored(self, rotation: u32) -> QuickCrop {
        let QuickCrop { x, y, w, h } = self;
        match rotation % 360 {
            90 => QuickCrop { x: y, y: 1.0 - x - w, w: h, h: w },
            180 => QuickCrop { x: 1.0 - x - w, y: 1.0 - y - h, w, h },
            270 => QuickCrop { x: 1.0 - y - h, y: x, w: h, h: w },
            _ => self,
        }
    }
}

/// The finished save.
#[derive(Debug, Serialize)]
pub struct QuickDone {
    #[serde(flatten)]
    pub done: ExportDone,
    /// Where each part really starts in the source, seconds (lossless: its key frame).
    pub starts: Vec<f64>,
    /// Hand this to `quick_edit_undo` to put the original back (overwrite only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undo: Option<String>,
    /// The clip's path before an overwrite that changed its name (an MKV became an MP4).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaced: Option<String>,
}

/// The kept parts as clean ranges: inside `0..duration`, in order, no
/// overlaps (touching or overlapping parts join), none shorter than 50 ms.
pub fn kept(parts: &[[f64; 2]], duration: f64) -> Vec<(f64, f64)> {
    let end = if duration.is_finite() && duration > 0.0 { duration } else { f64::INFINITY };
    let mut v: Vec<(f64, f64)> = parts
        .iter()
        .filter(|p| p[0].is_finite() && p[1].is_finite())
        .map(|p| (p[0].min(p[1]).max(0.0), p[0].max(p[1]).min(end)))
        .filter(|(a, b)| b - a >= 0.05)
        .collect();
    v.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut out: Vec<(f64, f64)> = Vec::with_capacity(v.len());
    for (a, b) in v {
        match out.last_mut() {
            Some(last) if a <= last.1 + 1e-3 => last.1 = last.1.max(b),
            _ => out.push((a, b)),
        }
    }
    out
}

/// Whether the save can copy the parts as they are (no crop, speed or volume change, not asked for exact).
pub fn lossless(a: &QuickArgs) -> bool {
    !a.exact && a.crop.and_then(QuickCrop::real).is_none() && (a.speed - 1.0).abs() < 1e-3 && (a.gain - 1.0).abs() < 1e-3
}

/// The speed, kept to 0.25..4 (1 when it is not a number).
fn speed_of(a: &QuickArgs) -> f64 {
    if a.speed.is_finite() && a.speed > 0.0 { a.speed.clamp(0.25, 4.0) } else { 1.0 }
}

/// What the renderer needs to know about the source.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Source {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub has_audio: bool,
    /// The clip's own turn (its track matrix), clockwise degrees.
    pub rotation: u32,
}

/// One piece to encode: a file, where in it the part starts, and how long the part is (source seconds).
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub path: PathBuf,
    pub src_in: f64,
    pub len: f64,
}

/// The renderer's job for the pieces: the picture cropped and turned, the
/// speed and the volume applied, one piece after the other.
pub fn project(pieces: &[Piece], src: Source, a: &QuickArgs, target_mb: Option<f64>) -> Project {
    let speed = speed_of(a);
    let crop = a.crop.and_then(QuickCrop::real).map(|c| c.on_stored(src.rotation));
    let turn = (src.rotation + a.turn) % 360;
    let (cw, ch) = match crop {
        Some(c) => (src.width as f64 * c.w, src.height as f64 * c.h),
        None => (src.width as f64, src.height as f64),
    };
    let (w, h) = if turn % 180 == 90 { (ch, cw) } else { (cw, ch) };
    let even = |v: f64| ((v.round() as u32).clamp(16, 7680)) & !1;
    let (w, h) = (even(w), even(h).min(4320));
    let gain = if a.gain.is_finite() { a.gain.clamp(0.0, compose::MAX_VOLUME) } else { 1.0 };
    let mut video = Vec::new();
    let mut audio = Vec::new();
    let mut t = 0.0;
    for p in pieces {
        let d = p.len / speed;
        video.push(serde_json::json!({
            "path": p.path, "start": t, "duration": d, "srcIn": p.src_in,
            "crop": crop.map(|c| serde_json::json!({"x": c.x, "y": c.y, "w": c.w, "h": c.h})),
            "rot90": turn, "rate": speed, "fill": true,
        }));
        if src.has_audio {
            audio.push(serde_json::json!({
                "path": p.path, "start": t, "duration": d, "srcIn": p.src_in,
                "volume": gain, "rate": speed, "pitch": false,
            }));
        }
        t += d;
    }
    let job = serde_json::json!({
        "width": w, "height": h, "fps": src.fps.clamp(1, 120),
        "video": video, "audio": audio, "targetMb": target_mb, "quality": "high",
    });
    serde_json::from_value(job).expect("a quick-edit job is a valid project")
}

/// The sound pieces of `project`, for a sound-only save.
fn sound_items(p: &Project) -> (Vec<AudioItem>, f64) {
    (p.audio.clone(), p.duration())
}

// ------------------------------------------------------------------ overwrite

/// One overwrite, as the journal keeps it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Swap {
    pub token: String,
    /// The clip as it was named.
    pub source: PathBuf,
    /// Where the new file went (the same as `source`, or `<stem>.mp4` for an MKV).
    pub target: PathBuf,
    /// The original, kept beside it until Undo or the next start.
    pub backup: PathBuf,
    /// Set once the new file has its name (before that, a crash is rolled back).
    #[serde(default)]
    pub done: bool,
}

/// The journal of overwrites (app data).
pub fn journal() -> PathBuf {
    crate::paths::app_file("quick-edit-originals.json")
}

static JOURNAL: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

fn read_journal(at: &Path) -> Vec<Swap> {
    crate::paths::load_state(at, |s| serde_json::from_str::<Vec<Swap>>(s).ok()).unwrap_or_default()
}

fn write_journal(at: &Path, rows: &[Swap]) -> std::io::Result<()> {
    if rows.is_empty() {
        let _ = std::fs::remove_file(at);
        let _ = std::fs::remove_file(crate::paths::backup_of(at));
        return Ok(());
    }
    crate::paths::save_state(at, serde_json::to_string_pretty(rows).unwrap_or_default().as_bytes())
}

fn edit_journal<R>(at: &Path, f: impl FnOnce(&mut Vec<Swap>) -> R) -> std::io::Result<R> {
    let _g = JOURNAL.lock();
    let mut rows = read_journal(at);
    let r = f(&mut rows);
    write_journal(at, &rows)?;
    Ok(r)
}

/// `<name>.lastshot-original` beside `source` (`-2`, `-3` ... when taken).
fn backup_path(source: &Path) -> PathBuf {
    let name = source.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "clip".into());
    let mut p = source.with_file_name(format!("{name}.lastshot-original"));
    let mut n = 2;
    while p.exists() {
        p = source.with_file_name(format!("{name}.lastshot-original-{n}"));
        n += 1;
    }
    p
}

/// A rename that waits a moment for a player that is letting go of the file.
fn rename_patiently(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last = None;
    for i in 0..8 {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(50 + 50 * i));
            }
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

#[cfg(windows)]
fn set_hidden(p: &Path, hidden: bool) {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NORMAL};
    unsafe {
        let _ = SetFileAttributesW(&HSTRING::from(p.as_os_str()), if hidden { FILE_ATTRIBUTE_HIDDEN } else { FILE_ATTRIBUTE_NORMAL });
    }
}
#[cfg(not(windows))]
fn set_hidden(_p: &Path, _hidden: bool) {}

/// The checked new file `made` takes the clip's place: `source` is kept as a
/// hidden backup beside it, `made` is renamed to `target`. On any failure the
/// clip is as it was and `made` is left where it is (the caller keeps it as
/// a new clip). Returns the journal row.
pub fn swap(source: &Path, made: &Path, target: &Path, at: &Path) -> Result<Swap, String> {
    check_made(made)?;
    if target != source && target.exists() {
        return Err(format!("“{}” already exists, so the clip was not replaced.", target.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()));
    }
    let token = format!("{}-{}", chrono::Local::now().format("%Y%m%d%H%M%S%3f"), std::process::id());
    let mut row = Swap { token, source: source.to_path_buf(), target: target.to_path_buf(), backup: backup_path(source), done: false };
    // Listed before anything moves: a crash from here on is rolled back at the next start.
    edit_journal(at, |rows| rows.push(row.clone())).map_err(|e| format!("Lastshot could not note the overwrite ({e}), so the clip was not replaced."))?;
    let unlist = |row: &Swap| {
        let _ = edit_journal(at, |rows| rows.retain(|r| r.token != row.token));
    };
    if let Err(e) = rename_patiently(source, &row.backup) {
        unlist(&row);
        return Err(crate::errors::reword(&crate::errors::explain_io(&e, Some(source)), |s| format!("The clip could not be replaced: {s}")));
    }
    if let Err(e) = rename_patiently(made, target) {
        // Put the original back at once; the new file stays where it was.
        let back = rename_patiently(&row.backup, source);
        if back.is_ok() {
            unlist(&row);
        }
        return Err(crate::errors::reword(&crate::errors::explain_io(&e, Some(target)), |s| format!("The clip could not be replaced: {s}")));
    }
    set_hidden(&row.backup, true);
    row.done = true;
    let _ = edit_journal(at, |rows| {
        if let Some(r) = rows.iter_mut().find(|r| r.token == row.token) {
            r.done = true;
        }
    });
    Ok(row)
}

/// A made file is fit to take a clip's place: it reads back and has a picture or sound of some length.
fn check_made(made: &Path) -> Result<(), String> {
    let bad = |why: &str| Err(format!("The new file did not check out ({why}), so the clip was not replaced."));
    match cut::read_tracks(made) {
        Ok((tracks, _)) => {
            let secs = tracks.iter().map(|t| t.duration_seconds()).fold(0.0, f64::max);
            if tracks.is_empty() || !(secs > 0.04) {
                return bad("it is empty");
            }
            Ok(())
        }
        Err(e) => bad(&e.to_string()),
    }
}

/// Puts the original of overwrite `token` back; the new file goes to the
/// Recycle Bin (or, on a drive without one, stays beside it as `<stem>_edit`).
/// Returns the clip's path.
pub fn undo(token: &str, at: &Path) -> Result<Swap, String> {
    let row = {
        let _g = JOURNAL.lock();
        read_journal(at).into_iter().find(|r| r.token == token)
    };
    let row = row.ok_or("That overwrite can no longer be undone (Lastshot restarted since; the original is in the Recycle Bin).")?;
    if !row.backup.exists() {
        let _ = edit_journal(at, |rows| rows.retain(|r| r.token != token));
        return Err("The original is no longer beside the clip, so the overwrite cannot be undone.".into());
    }
    if row.target.exists() {
        let t = row.target.to_string_lossy().to_string();
        if crate::library_ops::recycle(std::slice::from_ref(&t)).is_err() || row.target.exists() {
            let stem = row.target.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "clip".into());
            let dir = row.target.parent().map(Path::to_path_buf).unwrap_or_default();
            let mut keep = dir.join(format!("{stem}_edit.mp4"));
            let mut n = 2;
            while keep.exists() {
                keep = dir.join(format!("{stem}_edit_{n}.mp4"));
                n += 1;
            }
            rename_patiently(&row.target, &keep).map_err(|e| crate::errors::explain_io(&e, Some(&row.target)))?;
        }
    }
    rename_patiently(&row.backup, &row.source).map_err(|e| crate::errors::explain_io(&e, Some(&row.source)))?;
    set_hidden(&row.source, false);
    let _ = edit_journal(at, |rows| rows.retain(|r| r.token != token));
    Ok(row)
}

/// At start-up: a swap a crash cut short is rolled back (the original gets
/// its name again); a finished one sends the kept original to the Recycle
/// Bin (`throw_away`). Rows whose original cannot be thrown away (no bin)
/// are dropped from the journal; the hidden file stays, never deleted.
pub fn sweep(at: &Path, throw_away: &dyn Fn(&[String])) -> usize {
    let rows = {
        let _g = JOURNAL.lock();
        let rows = read_journal(at);
        let _ = write_journal(at, &[]);
        rows
    };
    let mut n = 0;
    for r in rows {
        if !r.backup.exists() {
            continue;
        }
        if !r.source.exists() && (!r.done || !r.target.exists()) {
            if std::fs::rename(&r.backup, &r.source).is_ok() {
                set_hidden(&r.source, false);
                log::warn!("[lastshot] an overwrite of {} was cut short: the original is back", r.source.display());
                n += 1;
            }
            continue;
        }
        set_hidden(&r.backup, false);
        throw_away(&[r.backup.to_string_lossy().to_string()]);
        n += 1;
    }
    n
}

// ------------------------------------------------------------------ the save

/// `dir/<stem>.<ext>` or `<stem>_2.<ext>` ..., claimed at once (`create_new`).
fn reserve(dir: &Path, stem: &str, ext: &str) -> std::io::Result<PathBuf> {
    let mut n = 1;
    loop {
        let p = if n == 1 { dir.join(format!("{stem}.{ext}")) } else { dir.join(format!("{stem}_{n}.{ext}")) };
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 500 => n += 1,
            Err(e) => return Err(e),
        }
    }
}

fn clean_stem(name: Option<&str>, source: &Path) -> String {
    let raw = name.map(str::to_string).unwrap_or_else(|| {
        format!("{}_edit", source.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "clip".into()))
    });
    let s: String = raw.chars().map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }).take(100).collect();
    let s = s.trim().trim_end_matches(['.', ' ']).to_string();
    if s.is_empty() { "clip_edit".into() } else { s }
}

fn file_result(path: &Path, size: u64, secs: f64, src: Source) -> ShrinkResult {
    ShrinkResult {
        path: path.to_string_lossy().to_string(),
        file_name: path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        size_bytes: size,
        duration_seconds: secs as f32,
        width: src.width,
        height: src.height,
        fps: src.fps,
        video_kbps: 0,
        elapsed_ms: 0.0,
        attempts: 0,
        engine: String::new(),
    }
}

/// Copies each part out losslessly into its own temp file (for a source the
/// renderer cannot seek well) and returns the pieces to encode from them.
fn plain_pieces(src: &Path, ranges: &[(f64, f64)], temps: &mut Vec<PathBuf>, report: &mut dyn FnMut(f32)) -> Result<Vec<Piece>, String> {
    let dir = crate::paths::share_temp_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let n = ranges.len().max(1) as f32;
    for (i, &(a, b)) in ranges.iter().enumerate() {
        let tmp = dir.join(format!("quick-edit-{}-{}-{i}.mp4", std::process::id(), chrono::Local::now().format("%H%M%S%3f")));
        temps.push(tmp.clone());
        let c = cut::cut(src, &tmp, &[(a, b)], false, &mut |p| report((i as f32 + p) / n)).map_err(|e| e.to_string())?;
        let start = c.starts.first().copied().unwrap_or(a);
        out.push(Piece { path: tmp, src_in: (a - start).max(0.0), len: b - a });
    }
    Ok(out)
}

/// The renderer's output as a `ShrinkResult`.
fn rendered(r: compose::RenderResult) -> ShrinkResult {
    let p = PathBuf::from(&r.path);
    ShrinkResult {
        file_name: p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
        path: r.path,
        size_bytes: r.size_bytes,
        duration_seconds: r.duration_seconds as f32,
        width: r.width,
        height: r.height,
        fps: r.fps,
        video_kbps: r.video_kbps,
        elapsed_ms: 0.0,
        attempts: shrink::pass(),
        engine: String::new(),
    }
}

/// The work of one save (blocking): writes `dest` and says how.
/// `limit`: the share size in bytes (a lossless cut over it is encoded to fit).
fn make(a: &QuickArgs, src_path: &Path, ranges: &[(f64, f64)], src: Source, dest: &Path, limit: Option<u64>, report: &mut dyn FnMut(f32)) -> Result<(ShrinkResult, String, Option<String>, Vec<f64>), String> {
    let mut note = None;
    if lossless(a) {
        let c = cut::cut(src_path, dest, ranges, a.sound_only, report);
        match c {
            Ok(c) => {
                if !a.sound_only {
                    let turn = (src.rotation + a.turn) % 360;
                    if turn != 0 {
                        cut::set_rotation(dest, turn).map_err(|e| e.to_string())?;
                    }
                }
                let (w, h) = if (src.rotation + a.turn) % 180 == 90 { (src.height, src.width) } else { (src.width, src.height) };
                let file = file_result(dest, c.bytes, c.seconds, Source { width: w, height: h, ..src });
                match limit {
                    Some(l) if c.bytes > l => {
                        note = Some("The cut did not fit the share size as it is, so it was made smaller to fit, which takes longer.".to_string());
                    }
                    _ => return Ok((file, "copy".into(), None, c.starts)),
                }
            }
            Err(e) if e.to_string() == shrink::CANCELLED || shrink::is_cancelled() => return Err(shrink::CANCELLED.into()),
            Err(e) => {
                log::warn!("[lastshot] quick edit: lossless cut of {} failed ({e}); encoding", src_path.display());
                note = Some(format!("A lossless cut was not possible ({e}), so it was encoded, which takes longer."));
            }
        }
        if shrink::is_cancelled() {
            return Err(shrink::CANCELLED.into());
        }
        let _ = std::fs::File::create(dest);
    }
    // Exact: the renderer, from plain copies of the parts when the source needs them.
    let mut temps = Vec::new();
    let result = (|| {
        let own = cut::needs_own_reader(src_path);
        let (pieces, base) = if own {
            let mut pre = |p: f32| report(p * 0.25);
            (plain_pieces(src_path, ranges, &mut temps, &mut pre)?, 0.25f32)
        } else {
            (ranges.iter().map(|&(s, e)| Piece { path: src_path.to_path_buf(), src_in: s, len: e - s }).collect(), 0.0)
        };
        if shrink::is_cancelled() {
            return Err(shrink::CANCELLED.to_string());
        }
        let mut rest = |p: f32| report(base + p * (1.0 - base));
        // A plain copy of an MP4 keeps the clip's matrix; an MKV has none.
        let src_r = if own { Source { rotation: cut::rotation(&pieces[0].path).unwrap_or(0), ..src } } else { src };
        let mut p = project(&pieces, src_r, a, None);
        if a.sound_only {
            let (items, secs) = sound_items(&p);
            compose::export_audio(&items, secs, dest, &mut rest).map_err(|e| e.to_string())?;
            let size = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
            return Ok((file_result(dest, size, secs, src), "render".to_string(), Vec::new()));
        }
        let (r, over) = crate::editor::render_fit(&mut p, dest, limit, &mut rest)?;
        if over.is_some() {
            note = over;
        }
        Ok((rendered(r), "render".to_string(), Vec::new()))
    })();
    for t in temps {
        let _ = std::fs::remove_file(t);
    }
    let (file, how, starts) = result?;
    let starts = if starts.is_empty() { ranges.iter().map(|r| r.0).collect() } else { starts };
    Ok((file, if note.is_some() && how == "render" && lossless(a) { "shrink".into() } else { how }, note, starts))
}

/// The clip's facts for the save.
fn source_facts(path: &Path) -> Result<(Source, f64), String> {
    let probe = crate::media::library::probe(path).map_err(|e| crate::errors::reword(&e.to_string(), |s| format!("Lastshot cannot read this clip: {s}")))?;
    let rotation = cut::rotation(path).unwrap_or(0);
    Ok((Source { width: probe.width, height: probe.height, fps: probe.fps.max(1), has_audio: probe.has_audio, rotation }, probe.duration_seconds as f64))
}

/// Saves the kept parts. Progress: `lastshot://editor-export` ({key, progress, pass}); stop with `cancel_shrink(key)`.
#[tauri::command]
pub async fn quick_edit_save(app: AppHandle, state: State<'_, AppState>, args: QuickArgs) -> Result<QuickDone, String> {
    let src_path = PathBuf::from(&args.path);
    if !src_path.is_file() {
        return Err(crate::errors::explain_io(&std::io::Error::from(std::io::ErrorKind::NotFound), Some(&src_path)));
    }
    let share = matches!(args.dest.as_str(), "share" | "send");
    let replace = args.dest == "replace";
    if !share && !replace && args.dest != "clips" {
        return Err(format!("unknown place {}", args.dest));
    }
    if replace && args.sound_only {
        return Err("Sound only is saved as a new file, never over the clip.".into());
    }
    let limit = share.then(|| (state.settings.read().share_size_mb.clamp(1.0, 2000.0) as f64 * 1_048_576.0) as u64);
    let dir = if share { crate::paths::share_temp_dir() } else { state.edit_dir_for(&src_path) };
    let h = app.clone();
    let t0 = std::time::Instant::now();
    let a = args.clone();
    let job = tauri::async_runtime::spawn_blocking(move || -> Result<(ShrinkResult, String, Option<String>, Vec<f64>, Source, shrink::Reserved), String> {
        let _low = crate::bg_work::LowPriority::enter();
        let (src, duration) = source_facts(&src_path)?;
        let ranges = kept(&a.parts, duration);
        if ranges.is_empty() {
            return Err("Nothing is kept: every part is removed.".into());
        }
        let ext = if a.sound_only { "m4a" } else { "mp4" };
        let dest = if replace {
            // Written beside the clip (same drive: the swap is a rename), hidden from the library.
            let target = src_path.with_extension("mp4");
            crate::editor::reserve_part(&target, &crate::editor::parts_list()).map_err(|e| crate::errors::explain_io(&e, Some(&target)))?
        } else {
            std::fs::create_dir_all(&dir).map_err(|e| crate::errors::explain_io(&e, Some(&dir)))?;
            reserve(&dir, &clean_stem(a.name.as_deref(), &src_path), ext).map_err(|e| crate::errors::explain_io(&e, Some(&dir)))?
        };
        let mut reserved = shrink::Reserved::new(dest.clone());
        let _scope = shrink::CancelScope::new(&a.key);
        shrink::reset_pass();
        let mut last = -1.0f32;
        let key = a.key.clone();
        let mut report = |progress: f32| {
            if shrink::should_report(last, progress, 0.01) {
                last = progress;
                let _ = h.emit(EVT_EXPORT_PROGRESS, ExportProgress { key: key.clone(), progress, pass: shrink::pass() });
            }
        };
        let made = make(&a, &src_path, &ranges, src, &dest, limit, &mut report);
        match &made {
            Ok(_) if replace => reserved.settle(Ok(None)),
            Ok((f, ..)) => reserved.settle(Ok(Some(Path::new(&f.path)))),
            Err(_) => reserved.settle(Err(())),
        }
        let (file, how, note, starts) = made?;
        report(1.0);
        Ok((file, how, note, starts, src, reserved))
    })
    .await
    .map_err(|e| format!("quick edit failed: {e}"))?;
    let (mut file, how, mut note, starts, src, reserved) = job?;
    file.elapsed_ms = t0.elapsed().as_secs_f32() * 1000.0;
    let over = note.as_deref().is_some_and(|n| n.starts_with("It came out at"));

    if replace {
        let source = PathBuf::from(&args.path);
        let target = source.with_extension("mp4");
        let made = reserved.path().to_path_buf();
        let at = journal();
        let (s2, m2, t2) = (source.clone(), made.clone(), target.clone());
        let swapped = tauri::async_runtime::spawn_blocking(move || swap(&s2, &m2, &t2, &at)).await.map_err(|e| e.to_string())?;
        crate::editor::note_part(&crate::editor::parts_list(), &made, false);
        drop(reserved);
        match swapped {
            Ok(row) => {
                file.path = target.to_string_lossy().to_string();
                file.file_name = target.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                if target != source {
                    crate::library_feed::renamed(source.clone(), target.clone());
                }
                crate::library_feed::touched(&[target.clone()]);
                let replaced = (target != source).then(|| source.to_string_lossy().to_string());
                return Ok(QuickDone { done: ExportDone { file, route: how, note, copy_warning: None, clip: None, over }, starts, undo: Some(row.token), replaced });
            }
            Err(why) => {
                // The clip is as it was: keep the new file as a new clip and say so.
                let stem = clean_stem(args.name.as_deref(), &source);
                let dir = state.edit_dir_for(&source);
                let keep = reserve(&dir, &stem, "mp4").map_err(|_| format!("{why} The new file is kept as “{}”.", made.display()))?;
                if rename_patiently(&made, &keep).is_err() {
                    let _ = std::fs::remove_file(&keep);
                    return Err(format!("{why} The new file is kept as “{}”.", made.display()));
                }
                file.path = keep.to_string_lossy().to_string();
                file.file_name = keep.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                note = Some(format!("{why} It was saved as a new clip instead."));
            }
        }
    } else {
        drop(reserved);
    }
    if args.dest == "send" {
        return Ok(QuickDone { done: ExportDone { file, route: how, note, copy_warning: None, clip: None, over }, starts, undo: None, replaced: None });
    }
    if args.dest == "share" {
        let p = PathBuf::from(&file.path);
        let r = tauri::async_runtime::spawn_blocking(move || crate::commands::clipboard::copy_files(&[p])).await.map_err(|e| e.to_string()).and_then(|r| r);
        let copy_warning = r.err().map(|e| format!("The file is ready, but it could not be copied: {e}"));
        return Ok(QuickDone { done: ExportDone { file, route: how, note, copy_warning, clip: None, over }, starts, undo: None, replaced: None });
    }
    // A new clip: into Clips like every saved clip (a sound file is just listed).
    let p = PathBuf::from(&file.path);
    if args.sound_only {
        crate::library_feed::touched(&[p]);
        return Ok(QuickDone { done: ExportDone { file, route: how, note, copy_warning: None, clip: None, over }, starts, undo: None, replaced: None });
    }
    let write = crate::media::recorder::ClipWriteResult {
        path: file.path.clone(),
        file_name: file.file_name.clone(),
        duration_seconds: file.duration_seconds,
        size_bytes: file.size_bytes,
        flush_ms: file.elapsed_ms,
        width: file.width,
        height: file.height,
        fps: file.fps,
        has_audio: src.has_audio,
        warning: None,
        ..Default::default()
    };
    let clip = crate::hotkeys::publish_saved_clip(&app, &write, None, "editor", false, false);
    Ok(QuickDone { done: ExportDone { file, route: how, note, copy_warning: None, clip: Some(clip), over }, starts, undo: None, replaced: None })
}

/// Puts the original of an overwrite back. Returns the clip's path.
#[tauri::command]
pub async fn quick_edit_undo(token: String) -> Result<String, String> {
    let row = tauri::async_runtime::spawn_blocking(move || undo(&token, &journal())).await.map_err(|e| e.to_string())??;
    if row.target != row.source {
        crate::library_feed::renamed(row.target.clone(), row.source.clone());
    }
    crate::library_feed::touched(&[row.source.clone()]);
    Ok(row.source.to_string_lossy().to_string())
}

/// Where a lossless cut of the clip can start (its key frames) and whether it can be cut losslessly at all.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    pub keys: Vec<f64>,
    pub duration: f64,
    pub lossless: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

#[tauri::command]
pub async fn cut_keyframes(path: String) -> Result<KeyInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        match cut::read_tracks(&p) {
            Ok((tracks, skipped)) if !tracks.is_empty() => {
                let (keys, duration) = cut::keyframes(&p).map_err(|e| e.to_string())?;
                let why = (!skipped.is_empty()).then(|| format!("{} is left out of a lossless cut", skipped.join(", ")));
                Ok(KeyInfo { keys, duration, lossless: true, why })
            }
            Ok(_) => Ok(KeyInfo { keys: Vec::new(), duration: 0.0, lossless: false, why: Some("no video or sound Lastshot can copy".into()) }),
            Err(e) => {
                let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
                let known = matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "m4a" | "mkv" | "webm");
                let why = if known { format!("this file could not be read for a lossless cut ({e})") } else { "only MP4, MOV, M4A and MKV cut losslessly, so this file is encoded".to_string() };
                Ok(KeyInfo { keys: Vec::new(), duration: 0.0, lossless: false, why: Some(why) })
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(parts: &[[f64; 2]]) -> QuickArgs {
        QuickArgs {
            key: "k".into(),
            path: "x.mp4".into(),
            parts: parts.to_vec(),
            exact: false,
            crop: None,
            turn: 0,
            speed: 1.0,
            gain: 1.0,
            sound_only: false,
            dest: "clips".into(),
            name: None,
        }
    }

    #[test]
    fn kept_parts_are_clean_ranges_in_order() {
        assert_eq!(kept(&[[3.0, 4.0], [0.0, 1.0]], 10.0), vec![(0.0, 1.0), (3.0, 4.0)]);
        assert_eq!(kept(&[[0.0, 2.0], [1.5, 3.0], [3.0, 3.5]], 10.0), vec![(0.0, 3.5)], "touching and overlapping parts join");
        assert_eq!(kept(&[[-1.0, 2.0], [9.0, 20.0]], 10.0), vec![(0.0, 2.0), (9.0, 10.0)], "inside the clip");
        assert_eq!(kept(&[[5.0, 4.0]], 10.0), vec![(4.0, 5.0)], "a part dragged backwards");
        assert!(kept(&[[2.0, 2.01], [f64::NAN, 3.0]], 10.0).is_empty(), "too short or not a number");
    }

    #[test]
    fn only_a_plain_cut_is_lossless() {
        let mut a = args(&[[0.0, 1.0]]);
        assert!(lossless(&a));
        a.turn = 90;
        assert!(lossless(&a), "a quarter turn is lossless");
        a.crop = Some(QuickCrop { x: 0.0, y: 0.0, w: 1.0, h: 1.0 });
        assert!(lossless(&a), "a crop of the whole frame changes nothing");
        a.crop = Some(QuickCrop { x: 0.2, y: 0.0, w: 0.5, h: 1.0 });
        assert!(!lossless(&a));
        let mut b = args(&[[0.0, 1.0]]);
        b.speed = 0.5;
        assert!(!lossless(&b));
        let mut c = args(&[[0.0, 1.0]]);
        c.gain = 4.0;
        assert!(!lossless(&c));
        let mut d = args(&[[0.0, 1.0]]);
        d.exact = true;
        assert!(!lossless(&d));
    }

    #[test]
    fn the_job_crops_turns_and_slows_the_parts() {
        let mut a = args(&[[1.0, 3.0], [5.0, 6.0]]);
        a.crop = Some(QuickCrop { x: 0.5 - 0.158, y: 0.0, w: 0.316, h: 1.0 });
        a.speed = 0.5;
        a.gain = 6.0;
        let src = Source { width: 1920, height: 1080, fps: 60, has_audio: true, rotation: 0 };
        let pieces = vec![Piece { path: "x.mp4".into(), src_in: 1.0, len: 2.0 }, Piece { path: "x.mp4".into(), src_in: 5.0, len: 1.0 }];
        let p = project(&pieces, src, &a, None);
        assert_eq!((p.width, p.height, p.fps), (606, 1080, 60), "a 9:16-ish crop of 1080p");
        assert_eq!(p.video.len(), 2);
        assert_eq!((p.video[1].start, p.video[1].duration, p.video[1].src_in, p.video[1].rate), (4.0, 2.0, 5.0, 0.5));
        assert!((p.duration() - 6.0).abs() < 1e-9, "3 s of parts at half speed");
        assert_eq!(p.audio.len(), 2);
        assert_eq!(p.audio[0].volume, 6.0);
        a.turn = 90;
        a.crop = None;
        let p = project(&pieces, src, &a, None);
        assert_eq!((p.width, p.height), (1080, 1920), "turned upright");
        let p = project(&pieces, Source { rotation: 270, ..src }, &a, None);
        assert_eq!((p.width, p.height), (1920, 1080), "the clip's own turn counts too");
        let p = project(&pieces, Source { has_audio: false, ..src }, &a, Some(9.0));
        assert!(p.audio.is_empty());
        assert_eq!(p.target_mb, Some(9.0));
    }

    #[test]
    fn a_crop_drawn_on_a_turned_clip_lands_on_the_stored_frame() {
        // The left third of a phone clip shown upright (stored landscape, turned 90).
        let shown = QuickCrop { x: 0.0, y: 0.0, w: 1.0 / 3.0, h: 1.0 };
        let close = |a: QuickCrop, b: (f64, f64, f64, f64)| (a.x - b.0).abs() < 1e-9 && (a.y - b.1).abs() < 1e-9 && (a.w - b.2).abs() < 1e-9 && (a.h - b.3).abs() < 1e-9;
        assert!(close(shown.on_stored(0), (0.0, 0.0, 1.0 / 3.0, 1.0)));
        // Shown left = stored bottom when the stored frame is turned clockwise to show it.
        assert!(close(shown.on_stored(90), (0.0, 2.0 / 3.0, 1.0, 1.0 / 3.0)));
        assert!(close(shown.on_stored(180), (2.0 / 3.0, 0.0, 1.0 / 3.0, 1.0)));
        assert!(close(shown.on_stored(270), (0.0, 0.0, 1.0, 1.0 / 3.0)));
        // A corner box goes round with the turn and keeps its size.
        let c = QuickCrop { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
        assert!(close(c.on_stored(90), (0.2, 0.6, 0.4, 0.3)));
        assert!(close(c.on_stored(270), (0.4, 0.1, 0.4, 0.3)));
    }

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-quick-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// A real little MP4 (no sound needed for the swap checks).
    fn clip(path: &Path, secs: u32) {
        use crate::media::container::mp4::tests::write_av;
        use crate::media::container::mp4::Mode;
        let mut w = write_av(path, Mode::Plain, secs, false);
        w.finish().unwrap();
    }

    #[test]
    fn overwrite_keeps_the_original_until_undo_and_undo_brings_it_back() {
        let d = dir("swap");
        let src = d.join("clip.mp4");
        clip(&src, 3);
        let original = std::fs::read(&src).unwrap();
        let made = d.join("clip.lastshot-part.mp4");
        cut::cut(&src, &made, &[(0.0, 1.0)], false, &mut |_| {}).unwrap();
        let at = d.join("journal.json");
        let row = swap(&src, &made, &src, &at).unwrap();
        assert!(row.done && row.backup.exists() && !made.exists());
        assert_eq!(std::fs::read(&row.backup).unwrap(), original, "the original is kept byte for byte");
        let (t, _) = cut::read_tracks(&src).unwrap();
        assert!((t[0].duration_seconds() - 1.0).abs() < 0.05, "the clip is the cut");
        assert_eq!(read_journal(&at).len(), 1);
        // Undo: the original back exactly (the cut goes to the Recycle Bin, or beside it on a drive without one).
        let back = undo(&row.token, &at).unwrap();
        assert_eq!(std::fs::read(&back.source).unwrap(), original);
        assert!(!row.backup.exists());
        assert!(read_journal(&at).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_failed_overwrite_leaves_the_clip_as_it_was() {
        let d = dir("fail");
        let src = d.join("clip.mp4");
        clip(&src, 2);
        let original = std::fs::read(&src).unwrap();
        let at = d.join("journal.json");
        // A broken made file is refused before anything moves.
        let junk = d.join("junk.mp4");
        std::fs::write(&junk, b"not a video").unwrap();
        assert!(swap(&src, &junk, &src, &at).is_err());
        assert_eq!(std::fs::read(&src).unwrap(), original);
        assert!(read_journal(&at).is_empty());
        // The clip held open by another program (no delete sharing): it cannot move, nothing changes.
        let made = d.join("clip.lastshot-part.mp4");
        cut::cut(&src, &made, &[(0.0, 1.0)], false, &mut |_| {}).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let hold = std::fs::OpenOptions::new().read(true).share_mode(1).open(&src).unwrap();
            assert!(swap(&src, &made, &src, &at).is_err());
            drop(hold);
            assert_eq!(std::fs::read(&src).unwrap(), original, "the clip is untouched");
            assert!(made.exists(), "the new file is kept for the caller");
            assert!(read_journal(&at).is_empty());
            // The clip, the junk and the new file: no backup and no journal left lying around.
            assert_eq!(std::fs::read_dir(&d).unwrap().count(), 3, "no backup left lying around");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_swap_cut_short_by_a_crash_is_rolled_back_at_the_next_start() {
        let d = dir("crash");
        let src = d.join("clip.mp4");
        clip(&src, 2);
        let original = std::fs::read(&src).unwrap();
        let at = d.join("journal.json");
        // The crash came after the original was moved and before the new file had its name.
        let backup = backup_path(&src);
        std::fs::rename(&src, &backup).unwrap();
        write_journal(&at, &[Swap { token: "t".into(), source: src.clone(), target: src.clone(), backup: backup.clone(), done: false }]).unwrap();
        let thrown = std::cell::RefCell::new(Vec::new());
        assert_eq!(sweep(&at, &|p| thrown.borrow_mut().extend_from_slice(p)), 1);
        assert_eq!(std::fs::read(&src).unwrap(), original, "the original has its name again");
        assert!(thrown.borrow().is_empty());
        // A finished swap: the kept original goes to the bin at the next start.
        let made = d.join("clip.lastshot-part.mp4");
        cut::cut(&src, &made, &[(0.0, 1.0)], false, &mut |_| {}).unwrap();
        let row = swap(&src, &made, &src, &at).unwrap();
        assert_eq!(sweep(&at, &|p| thrown.borrow_mut().extend_from_slice(p)), 1);
        assert_eq!(thrown.borrow().as_slice(), &[row.backup.to_string_lossy().to_string()]);
        assert!(read_journal(&at).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }
}
