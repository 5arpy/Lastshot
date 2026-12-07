//! "Shrink to fit": re-encodes a clip so the file stays under a size limit
//! (Discord's free upload cap by default), using only Windows' built-in Media
//! Foundation. No ffmpeg, so the app stays small.
//!
//! The bitrate is derived from the size budget and the clip length. Resolution
//! and frame rate step down when the budget is tight, because a sharp 480p30
//! clip looks better than a blocky 1080p60 one at the same size. If the
//! encoder still overshoots, the export is retried at a lower bitrate.
//!
//! The same engine powers the clip editor: `export` joins any number of
//! segments (cut-outs of one clip, or several clips), optionally crops the
//! picture, and targets either a size limit or high quality.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::recorder::{RecorderError, RResult, HNS_PER_SECOND};

/// AAC in Media Foundation only takes a few fixed bitrates; 96 kbit/s is the
/// smallest and is plenty for game audio.
pub const AUDIO_BPS: u32 = 96_000;
/// AAC bitrate for full-quality exports.
pub const QUALITY_AUDIO_BPS: u32 = 160_000;
/// Share of the size budget the encoder aims for; the rest absorbs MP4
/// overhead and rate-control overshoot.
const BUDGET_FILL: f64 = 0.90;
/// Below this the picture is unwatchable at any resolution.
const MIN_VIDEO_BPS: u32 = 120_000;
/// Bits per pixel per frame that still looks clean for game footage in H.264.
const MIN_BPP: f64 = 0.04;
const MAX_ATTEMPTS: u32 = 4;
/// Heights the size planner steps down through.
const HEIGHTS: [u32; 6] = [1080, 720, 540, 480, 360, 240];

/// The error text of an export stopped by `cancel`.
pub const CANCELLED: &str = "cancelled";

// ---------------------------------------------------------------------------
// Progress. The bar is the real output position over the real output length:
// the picked part (not the whole source), counted on the output timeline.
// A size-target export that overshoots is encoded again; each pass reports
// 0..1 of its own, and `pass()` says which pass it is (the UI labels it and
// restarts its time estimate), so the first pass fills the whole bar instead
// of a quarter of it.
// ---------------------------------------------------------------------------

/// How much of the output is written: `done_hns` of `total_hns` (0.0 to 1.0).
pub fn fraction(done_hns: i64, total_hns: i64) -> f32 {
    (done_hns.max(0) as f64 / total_hns.max(1) as f64).clamp(0.0, 1.0) as f32
}

/// Length of the output in 100 ns units: the sum of the picked parts (never 0).
pub fn output_hns(parts: &[(f32, f32)]) -> i64 {
    parts
        .iter()
        .map(|(start, end)| (((end - start).max(0.0)) as f64 * HNS_PER_SECOND as f64) as i64)
        .sum::<i64>()
        .max(1)
}

/// What a retry pass reports while it runs: it never reaches 1.0 until the
/// export is really finished (the last bit is the file being closed and its
/// size checked).
pub fn pass_progress(p: f32) -> f32 {
    p.clamp(0.0, 0.99)
}

/// Whether to tell the UI about progress `p` after it was told `last`: every
/// `step`, the end, and any restart (a new pass, or the software encoder taking
/// over from the hardware one: `p` went back). Without the restart rule a
/// second pass stayed silent until it passed where the first one stopped.
pub fn should_report(last: f32, p: f32, step: f32) -> bool {
    // The small slack keeps a step of 0.02 a step despite f32 rounding (0.52 - 0.50 is a hair under 0.02).
    p >= 1.0 || p < last || p - last >= step - 1e-4
}

thread_local! {
    static PASS: std::cell::Cell<u32> = const { std::cell::Cell::new(1) };
}

/// Which encode pass this thread's export is on (1 = the first).
pub fn pass() -> u32 {
    PASS.with(|c| c.get())
}

pub(crate) fn set_pass(n: u32) {
    PASS.with(|c| c.set(n));
}

/// Start of a job on a pooled thread: forget the pass of whatever ran there before.
pub fn reset_pass() {
    set_pass(1);
}

/// Stopping a running shrink or export from the jobs list. The command
/// thread runs its work inside `CancelScope::new(key)`; `cancel(key)` raises
/// the flag the encode loop checks between frames.
///
/// Two jobs under one key (two shares of one clip) each have their own flag
/// and one cancel stops both. A cancel that arrives before the job's scope
/// exists (the click came while the job was still being set up) is
/// remembered for two seconds and applies to the scope that registers.
mod cancel_flags {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    /// How long an early cancel waits for its job to register.
    const EARLY: Duration = Duration::from_secs(2);

    #[derive(Default)]
    struct Flags {
        running: HashMap<String, Vec<Arc<AtomicBool>>>,
        early: HashMap<String, Instant>,
    }

    fn flags() -> &'static Mutex<Flags> {
        static F: OnceLock<Mutex<Flags>> = OnceLock::new();
        F.get_or_init(Default::default)
    }
    thread_local! {
        static CURRENT: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
    }

    pub struct CancelScope {
        key: String,
        flag: Arc<AtomicBool>,
    }
    impl CancelScope {
        pub fn new(key: &str) -> Self {
            let flag = Arc::new(AtomicBool::new(false));
            if let Ok(mut f) = flags().lock() {
                f.early.retain(|_, t| t.elapsed() < EARLY);
                if f.early.remove(key).is_some() {
                    flag.store(true, Ordering::Release);
                }
                f.running.entry(key.to_string()).or_default().push(flag.clone());
            }
            CURRENT.with(|c| *c.borrow_mut() = Some(flag.clone()));
            Self { key: key.to_string(), flag }
        }
    }
    impl Drop for CancelScope {
        fn drop(&mut self) {
            CURRENT.with(|c| *c.borrow_mut() = None);
            if let Ok(mut f) = flags().lock() {
                if let Some(v) = f.running.get_mut(&self.key) {
                    v.retain(|x| !Arc::ptr_eq(x, &self.flag));
                    if v.is_empty() {
                        f.running.remove(&self.key);
                    }
                }
            }
        }
    }

    /// Asks the work running under `key` to stop. False when none runs (the
    /// request is kept for two seconds in case the job is still starting).
    pub fn cancel(key: &str) -> bool {
        let Ok(mut f) = flags().lock() else { return false };
        match f.running.get(key) {
            Some(v) if !v.is_empty() => {
                for x in v {
                    x.store(true, Ordering::Release);
                }
                true
            }
            _ => {
                f.early.insert(key.to_string(), Instant::now());
                false
            }
        }
    }

    /// Whether the work on this thread was asked to stop.
    pub fn is_cancelled() -> bool {
        CURRENT.with(|c| c.borrow().as_ref().is_some_and(|f| f.load(Ordering::Acquire)))
    }
}
pub use cancel_flags::{cancel, is_cancelled, CancelScope};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShrinkResult {
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub duration_seconds: f32,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub video_kbps: u32,
    pub elapsed_ms: f32,
    pub attempts: u32,
    /// How it was made: "gpu", "cpu-hw" (CPU decode, GPU encode), "cpu",
    /// or "" when nothing was re-encoded.
    #[serde(default)]
    pub engine: String,
}

/// What the encoder will be asked to do.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShrinkPlan {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub video_bps: u32,
    pub audio_bps: u32,
}

/// Picks bitrate, resolution and frame rate for a size budget.
///
/// Errors when the clip is too long for the budget even at the lowest
/// usable quality, and says how long a clip would fit.
pub fn plan(
    src_w: u32,
    src_h: u32,
    src_fps: u32,
    duration_s: f64,
    target_bytes: u64,
    has_audio: bool,
) -> RResult<ShrinkPlan> {
    plan_squeezed(src_w, src_h, src_fps, duration_s, target_bytes, has_audio, 0)
}

/// `plan`, with `squeeze` extra steps down in resolution (and 15 fps from
/// the second step) for an encoder that cannot get its bitrate low enough
/// (Windows' software H.264 encoder floors out on busy footage).
fn plan_squeezed(
    src_w: u32,
    src_h: u32,
    src_fps: u32,
    duration_s: f64,
    target_bytes: u64,
    has_audio: bool,
    squeeze: u32,
) -> RResult<ShrinkPlan> {
    let duration_s = duration_s.max(0.1);
    let audio_bps = if has_audio { AUDIO_BPS } else { 0 };
    let total_bps = target_bytes as f64 * 8.0 * BUDGET_FILL / duration_s;
    let video_bps = total_bps - audio_bps as f64;
    if video_bps < MIN_VIDEO_BPS as f64 {
        let fits = target_bytes as f64 * 8.0 * BUDGET_FILL / (MIN_VIDEO_BPS + audio_bps) as f64;
        return Err(RecorderError::Other(format!(
            "This clip is too long for {}. Trim it to about {:.0} s or less first, or raise the size limit in Settings.",
            mb_text(target_bytes),
            fits.floor()
        )));
    }
    let video_bps = video_bps as u32;

    let src_fps = src_fps.clamp(1, 240);
    // Under ~2.5 Mbit/s, spending bits on 60 fps makes every frame worse.
    let mut fps = if video_bps < 2_500_000 && src_fps > 30 { 30 } else { src_fps.min(60) };
    if squeeze >= 2 {
        fps = fps.min(15);
    }

    let src_h = src_h.max(2);
    let src_w = src_w.max(2);
    let steps: Vec<u32> = std::iter::once(src_h.min(HEIGHTS[0]))
        .chain(HEIGHTS[1..].iter().copied().filter(|h| *h < src_h.min(HEIGHTS[0])))
        .collect();
    let mut pick = steps.len() - 1;
    for (i, h) in steps.iter().enumerate() {
        let w = scaled_width(src_w, src_h, *h);
        let bpp = video_bps as f64 / (w as f64 * *h as f64 * fps as f64);
        if bpp >= MIN_BPP {
            pick = i;
            break;
        }
    }
    let height = steps[(pick + squeeze as usize).min(steps.len() - 1)];
    let width = scaled_width(src_w, src_h, height);
    Ok(ShrinkPlan {
        width,
        height: height & !1,
        fps,
        video_bps,
        audio_bps,
    })
}

fn scaled_width(src_w: u32, src_h: u32, h: u32) -> u32 {
    let w = (src_w as f64 * h as f64 / src_h as f64).round() as u32;
    (w.max(2)) & !1
}

/// What sharing one plain part of one clip (no crop, no join) needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareRoute {
    /// The whole clip already fits: share the file itself.
    AsIs,
    /// The part fits without re-encoding: cut it losslessly (stream copy).
    Trim,
    /// Too big: re-encode under the limit.
    Encode,
}

/// Never re-encode what already fits. `start..end` of a `clip_secs`-long,
/// `clip_bytes` file against a `limit`. A lossless cut starts at the key
/// frame before `start` (up to `KEY_SLACK_S` more), so the estimate counts
/// that in and keeps a small margin; the caller still checks the real size.
pub fn share_route(clip_bytes: u64, clip_secs: f64, start: f64, end: Option<f64>, limit: u64) -> ShareRoute {
    const KEY_SLACK_S: f64 = 2.0;
    let clip_secs = clip_secs.max(0.1);
    let start = start.max(0.0);
    let end = end.unwrap_or(clip_secs).min(clip_secs);
    let whole = start <= 0.05 && end >= clip_secs - 0.05;
    if whole {
        return if clip_bytes <= limit { ShareRoute::AsIs } else { ShareRoute::Encode };
    }
    let part = (end - start).max(0.0) + KEY_SLACK_S.min(start);
    let estimate = clip_bytes as f64 * part / clip_secs;
    if estimate <= limit as f64 * 0.95 {
        ShareRoute::Trim
    } else {
        ShareRoute::Encode
    }
}

/// "10 MB", "8.5 MB", "500 KB": a size limit in plain words.
pub fn mb_text(bytes: u64) -> String {
    let mb = bytes as f64 / 1_048_576.0;
    if mb >= 10.0 {
        format!("{mb:.0} MB")
    } else if mb >= 1.0 {
        format!("{} MB", format!("{mb:.1}").trim_end_matches(".0"))
    } else {
        format!("{:.0} KB", bytes as f64 / 1024.0)
    }
}

/// `<stem>_10MB.mp4` (or `_10MB2.mp4`, ...) in `dir`.
pub fn output_path(dir: &Path, source: &Path, target_bytes: u64) -> PathBuf {
    output_name(dir, source, target_bytes)
}

/// Like `output_path`, but the name is taken: an empty file is created with
/// `create_new`, so two shares of one clip started together get two names
/// (a plain `exists()` check let both pick the same one). The encode then
/// writes over it; whoever does not use it removes it (`release`).
pub fn reserve_output_path(dir: &Path, source: &Path, target_bytes: u64) -> std::io::Result<PathBuf> {
    // A taken name is skipped; any other error is the caller's to report.
    loop {
        let p = output_name(dir, source, target_bytes);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
}

/// A reserved name is not needed (the clip was shared as is, or the job
/// failed): its empty file goes. A file with content is never touched when
/// `only_if_empty`.
pub fn release(path: &Path, only_if_empty: bool) {
    if !only_if_empty || std::fs::metadata(path).is_ok_and(|m| m.len() == 0) {
        let _ = std::fs::remove_file(path);
    }
}

/// Names reserved by a running share or export. The library skips them, so
/// an empty or half-written output never shows as a clip meanwhile.
static PENDING: parking_lot::Mutex<Vec<String>> = parking_lot::Mutex::new(Vec::new());

fn pending_key(p: &Path) -> String {
    p.to_string_lossy().to_lowercase()
}

/// True while a running share or export holds this output name.
pub fn is_pending_output(p: &Path) -> bool {
    let k = pending_key(p);
    PENDING.lock().iter().any(|x| *x == k)
}

/// The same file, spelled differently (case, `\?\`, relative parts) counts.
fn same_path(a: &Path, b: &Path) -> bool {
    a == b || matches!((std::fs::canonicalize(a), std::fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

enum Fate {
    Remove,
    Keep,
    RemoveIfEmpty,
}

/// A reserved output name that cleans up after itself, also when the job
/// panics: unless the file holds the result it is removed (never an
/// unrelated file). While it lives the library does not list the file.
pub struct Reserved {
    path: PathBuf,
    fate: Fate,
}

impl Reserved {
    pub fn new(path: PathBuf) -> Self {
        PENDING.lock().push(pending_key(&path));
        Self { path, fate: Fate::Remove }
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    /// The job ended: `Ok(Some(path))` made `path`, `Ok(None)` made no file of its
    /// own, `Err` failed (a half-written file goes).
    pub fn settle(&mut self, outcome: Result<Option<&Path>, ()>) {
        self.fate = match outcome {
            Ok(Some(res)) if same_path(res, &self.path) => Fate::Keep,
            // Shared as is, or the result lives elsewhere: remove only an empty file.
            Ok(_) => Fate::RemoveIfEmpty,
            Err(()) => Fate::Remove,
        };
    }
}

impl Drop for Reserved {
    fn drop(&mut self) {
        let k = pending_key(&self.path);
        {
            let mut v = PENDING.lock();
            if let Some(i) = v.iter().position(|x| *x == k) {
                v.swap_remove(i);
            }
        }
        match self.fate {
            Fate::Remove => release(&self.path, false),
            Fate::RemoveIfEmpty => release(&self.path, true),
            // The finished file shows up now: tell the library.
            Fate::Keep => crate::library_feed::touched(&[self.path.as_path()]),
        }
    }
}

/// True for a file name only this app makes as an output reservation
/// (`<stem>_10MB.mp4`, `_10MB2`, `<stem>_edit.mp4`, `_edit_2`, `_joined`).
pub fn is_reserved_name(name: &str) -> bool {
    let Some(stem) = name.to_ascii_lowercase().strip_suffix(".mp4").map(str::to_string) else { return false };
    let t = stem.trim_end_matches(|c: char| c.is_ascii_digit());
    let u = t.strip_suffix('_').unwrap_or(t);
    if u.ends_with("_edit") || u.ends_with("_joined") {
        return true;
    }
    if let Some(x) = t.strip_suffix("mb") {
        let d = x.trim_end_matches(|c: char| c.is_ascii_digit());
        return d.ends_with('_') && d.len() < x.len();
    }
    false
}

/// Zero-byte outputs a crash left behind (own name pattern, idle for a few
/// minutes): to the Recycle Bin, never deleted for good. Returns how many.
pub fn clean_stale_reservations(dirs: &[PathBuf]) -> usize {
    fn walk(dir: &Path, depth: u32, out: &mut Vec<String>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            let Ok(t) = e.file_type() else { continue };
            let p = e.path();
            if t.is_dir() {
                if depth < 3 {
                    walk(&p, depth + 1, out);
                }
            } else if t.is_file() && is_reserved_name(&e.file_name().to_string_lossy()) && !is_pending_output(&p) {
                let stale = e.metadata().ok().is_some_and(|m| {
                    m.len() == 0 && m.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > std::time::Duration::from_secs(180))
                });
                if stale {
                    out.push(p.to_string_lossy().to_string());
                }
            }
        }
    }
    let mut found = Vec::new();
    for d in dirs {
        walk(d, 0, &mut found);
    }
    if found.is_empty() {
        return 0;
    }
    let (moved, _failed) = crate::library_ops::recycle_each(&found);
    moved as usize
}

fn output_name(dir: &Path, source: &Path, target_bytes: u64) -> PathBuf {
    let stem = source
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "clip".into());
    let mb = (target_bytes as f64 / 1_048_576.0).round().max(1.0) as u64;
    let mut candidate = dir.join(format!("{stem}_{mb}MB.mp4"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem}_{mb}MB{n}.mp4"));
        n += 1;
    }
    candidate
}

/// One piece of the output: `path[start..end]` (`end: None` = to the end).
/// Several pieces, from one clip or many, are joined in order.
#[derive(Debug, Clone, Deserialize)]
pub struct Segment {
    pub path: PathBuf,
    pub start: f32,
    pub end: Option<f32>,
}

/// Part of the picture to keep, as fractions (0-1) of the source frame.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Crop {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Crop {
    fn clamped(self) -> Crop {
        let w = self.w.clamp(0.05, 1.0);
        let h = self.h.clamp(0.05, 1.0);
        Crop {
            x: self.x.clamp(0.0, 1.0 - w),
            y: self.y.clamp(0.0, 1.0 - h),
            w,
            h,
        }
    }
    fn is_full(&self) -> bool {
        self.w >= 0.999 && self.h >= 0.999
    }
}

/// What the export aims for.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Target {
    /// Stay under this many bytes (sharing).
    Size(u64),
    /// Keep the source resolution and frame rate at a generous bitrate.
    Quality,
}

/// Frame geometry of an export: the decoder scales every source frame to
/// `read_w x read_h`, then the `plan.width x plan.height` window at
/// `(crop_x, crop_y)` is cut out (no cut when they are equal).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Layout {
    pub plan: ShrinkPlan,
    pub read_w: u32,
    pub read_h: u32,
    pub crop_x: u32,
    pub crop_y: u32,
}

impl Layout {
    pub fn crops(&self) -> bool {
        self.read_w != self.plan.width || self.read_h != self.plan.height
    }
}

/// The crop window of a `w x h` picture in its own pixels: x, y, width,
/// height, all even and inside the picture (the whole picture without a
/// crop). The GPU path cuts exactly this out before scaling.
pub fn crop_px(w: u32, h: u32, crop: Option<Crop>) -> (u32, u32, u32, u32) {
    let (w, h) = (w.max(2), h.max(2));
    let Some(c) = crop.map(Crop::clamped).filter(|c| !c.is_full()) else {
        return (0, 0, w & !1, h & !1);
    };
    let cw = ((w as f64 * c.w as f64).round() as u32).clamp(2, w) & !1;
    let ch = ((h as f64 * c.h as f64).round() as u32).clamp(2, h) & !1;
    let cx = ((w as f64 * c.x as f64).round() as u32).min(w - cw) & !1;
    let cy = ((h as f64 * c.y as f64).round() as u32).min(h - ch) & !1;
    (cx, cy, cw, ch)
}

/// A size: even and at least 2.
fn even(v: f64) -> u32 {
    ((v.round() as u32).max(2)) & !1
}

/// A position: even, may be 0.
fn offset(v: f64) -> u32 {
    (v.round().max(0.0) as u32) & !1
}

/// Bitrate plan for `Target::Quality`: source size and frame rate (60 max),
/// ~0.09 bits per px per frame, which is visually clean for game footage.
pub fn quality_plan(w: u32, h: u32, fps: u32, has_audio: bool) -> ShrinkPlan {
    let fps = fps.clamp(1, 60);
    let w = w.max(2) & !1;
    let h = h.max(2) & !1;
    let bps = (w as f64 * h as f64 * fps as f64 * 0.09).clamp(2_500_000.0, 40_000_000.0) as u32;
    ShrinkPlan {
        width: w,
        height: h,
        fps,
        video_bps: bps,
        audio_bps: if has_audio { QUALITY_AUDIO_BPS } else { 0 },
    }
}

/// Picks the output geometry and bitrate for a source frame, crop and target.
pub fn layout(
    src_w: u32,
    src_h: u32,
    src_fps: u32,
    duration_s: f64,
    crop: Option<Crop>,
    target: Target,
    has_audio: bool,
) -> RResult<Layout> {
    layout_squeezed(src_w, src_h, src_fps, duration_s, crop, target, has_audio, 0)
}

#[allow(clippy::too_many_arguments)]
fn layout_squeezed(
    src_w: u32,
    src_h: u32,
    src_fps: u32,
    duration_s: f64,
    crop: Option<Crop>,
    target: Target,
    has_audio: bool,
    squeeze: u32,
) -> RResult<Layout> {
    let crop = crop.map(Crop::clamped).filter(|c| !c.is_full());
    let (cw, ch) = match crop {
        Some(c) => (even(src_w as f64 * c.w as f64), even(src_h as f64 * c.h as f64)),
        None => (src_w.max(2) & !1, src_h.max(2) & !1),
    };
    let plan = match target {
        Target::Size(bytes) => plan_squeezed(cw, ch, src_fps, duration_s, bytes, has_audio, squeeze)?,
        Target::Quality => quality_plan(cw, ch, src_fps, has_audio),
    };
    Ok(match crop {
        None => Layout { plan, read_w: plan.width, read_h: plan.height, crop_x: 0, crop_y: 0 },
        Some(c) if plan.width == cw && plan.height == ch => {
            // Kept at its own size: cut it straight out of the frame as
            // decoded. Rescaling 1920 to 1918 to make the numbers round
            // softened and shifted the whole picture.
            let read_w = src_w.max(2) & !1;
            let read_h = src_h.max(2) & !1;
            let crop_x = offset(c.x as f64 * src_w as f64).min(read_w - plan.width) & !1;
            let crop_y = offset(c.y as f64 * src_h as f64).min(read_h - plan.height) & !1;
            Layout { plan, read_w, read_h, crop_x, crop_y }
        }
        Some(c) => {
            // Scale the whole frame so the crop window comes out at plan size.
            // Never larger than the source: rounding must not cause an upscale.
            let read_w = even(plan.width as f64 / c.w as f64).min(src_w & !1).max(plan.width);
            let read_h = even(plan.height as f64 / c.h as f64).min(src_h & !1).max(plan.height);
            let crop_x = offset(c.x as f64 * read_w as f64).min(read_w - plan.width) & !1;
            let crop_y = offset(c.y as f64 * read_h as f64).min(read_h - plan.height) & !1;
            Layout { plan, read_w, read_h, crop_x, crop_y }
        }
    })
}

/// Re-encodes `source[start..end]` into `dest` so it is at most
/// `target_bytes`. `progress` gets 0.0-1.0.
pub fn shrink_to_size(
    source: &Path,
    dest: &Path,
    target_bytes: u64,
    start: f32,
    end: Option<f32>,
    progress: &mut dyn FnMut(f32),
) -> RResult<ShrinkResult> {
    let seg = Segment { path: source.to_path_buf(), start, end };
    export(&[seg], None, Target::Size(target_bytes), dest, progress)
}

/// A segment checked against the real file.
pub(crate) struct Resolved {
    pub path: PathBuf,
    pub start: f32,
    pub end: f32,
}

/// Cuts, joins and crops clips into one new MP4.
///
/// The first segment decides the frame size and frame rate; other clips are
/// scaled to match. Audio is kept when every segment has some.
pub fn export(
    segments: &[Segment],
    crop: Option<Crop>,
    target: Target,
    dest: &Path,
    progress: &mut dyn FnMut(f32),
) -> RResult<ShrinkResult> {
    if segments.is_empty() {
        return Err(RecorderError::Other("nothing to export".into()));
    }
    let t0 = std::time::Instant::now();
    let mut resolved = Vec::with_capacity(segments.len());
    let mut first = None;
    let mut has_audio = true;
    for s in segments {
        if !s.path.exists() {
            return Err(RecorderError::Io(format!("clip not found: {}", s.path.display())));
        }
        let probe = super::library::probe(&s.path)?;
        let start = s.start.max(0.0).min((probe.duration_seconds - 0.1).max(0.0));
        let end = s
            .end
            .filter(|e| *e > start)
            .unwrap_or(probe.duration_seconds)
            .min(probe.duration_seconds.max(start + 0.1));
        if end - start < 0.05 {
            continue;
        }
        has_audio &= probe.has_audio;
        if first.is_none() {
            first = Some(probe);
        }
        resolved.push(Resolved { path: s.path.clone(), start, end });
    }
    let first = first.ok_or_else(|| RecorderError::Other("the selection is empty".into()))?;
    let duration: f64 = resolved.iter().map(|r| (r.end - r.start) as f64).sum::<f64>().max(0.1);
    let fps = first.fps.max(1);

    let mut lay = layout(first.width, first.height, fps, duration, crop, target, has_audio)?;
    let mut attempts = 0;
    let mut squeeze = 0;
    set_pass(1);
    loop {
        attempts += 1;
        set_pass(attempts);
        let mut sub = |p: f32| progress(pass_progress(p));
        let engine = imp::encode(&resolved, dest, &lay, crop, &mut sub)?;
        if is_cancelled() {
            let _ = std::fs::remove_file(dest);
            return Err(RecorderError::Other(CANCELLED.into()));
        }
        let size = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
        log::info!(
            "[lastshot] export attempt {attempts} via {engine}: {}x{}@{} at {} kbit/s -> {size} bytes ({target:?})",
            lay.plan.width, lay.plan.height, lay.plan.fps, lay.plan.video_bps / 1000
        );
        let fits = match target {
            Target::Size(limit) => size <= limit,
            Target::Quality => true,
        };
        if fits {
            progress(1.0);
            return Ok(ShrinkResult {
                path: dest.to_string_lossy().to_string(),
                file_name: dest
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default(),
                size_bytes: size,
                duration_seconds: duration as f32,
                width: lay.plan.width,
                height: lay.plan.height,
                fps: lay.plan.fps,
                video_kbps: lay.plan.video_bps / 1000,
                elapsed_ms: t0.elapsed().as_secs_f32() * 1000.0,
                attempts,
                engine: engine.to_string(),
            });
        }
        let Target::Size(limit) = target else { unreachable!() };
        // Overshot: scale the video bitrate by how far over we were, with a
        // little extra margin, and re-plan the resolution for it.
        let next_video = (lay.plan.video_bps as f64 * limit as f64 / size as f64 * 0.93) as u32;
        if attempts >= MAX_ATTEMPTS {
            let _ = std::fs::remove_file(dest);
            return Err(RecorderError::Other(format!(
                "Could not get this under {}. Make it shorter and try again.",
                mb_text(limit)
            )));
        }
        let video = if next_video < MIN_VIDEO_BPS || size > limit * 3 / 2 {
            // Far over: the encoder cannot go that low at this size (the
            // software one floors out on busy footage). Fewer pixels per
            // second instead of fewer bits: a step down halves them or so.
            squeeze += ((size as f64 / limit as f64).log2().ceil() as u32).max(1);
            lay.plan.video_bps
        } else {
            next_video
        };
        let budget = ((video as u64 + lay.plan.audio_bps as u64) as f64 * duration / 8.0 / BUDGET_FILL).ceil() + 1.0;
        lay = layout_squeezed(first.width, first.height, fps, duration, crop, Target::Size(budget as u64), has_audio, squeeze)?;
    }
}

// ===========================================================================
//                     NV12 PLANES IN A DECODED BUFFER
// ===========================================================================

/// Where the planes of a decoded NV12 frame sit in its buffer.
///
/// Decoders and the video processor pad rows (the pitch is often aligned to
/// 16/64/128/256 bytes) and the Y plane's height (1080 -> 1088), so neither
/// "stride = width" nor "UV after width x height" holds in general.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Nv12Planes {
    /// Bytes from one row to the next, in both planes.
    pub pitch: usize,
    /// Offset of the interleaved UV plane from the buffer start.
    pub uv_offset: usize,
}

/// Works out the NV12 planes of a `len`-byte buffer with rows of `pitch`
/// bytes. `alloc_h` is the frame height the media type gives (may already be
/// padded), `pic_h` the rows the picture needs. None when it cannot hold
/// the picture.
pub fn nv12_planes(len: usize, pitch: usize, alloc_h: usize, pic_h: usize) -> Option<Nv12Planes> {
    if pitch == 0 || len == 0 {
        return None;
    }
    let pic_h = pic_h + (pic_h & 1);
    // The type's height, when the buffer is exactly that tall.
    let rows_y = if alloc_h >= pic_h && pitch * alloc_h * 3 / 2 == len {
        alloc_h
    } else {
        // Otherwise the buffer's own size says how tall the Y plane is
        // (two thirds of its rows).
        (len / pitch) * 2 / 3
    };
    if rows_y < pic_h || pitch * rows_y + pitch * pic_h / 2 > len {
        return None;
    }
    Some(Nv12Planes { pitch, uv_offset: pitch * rows_y })
}

/// Copies the `w x h` window at `(x, y)` (even) out of an NV12 frame laid
/// out as `planes` into tight `w`-wide Y and UV planes.
pub fn copy_nv12_window(src: &[u8], planes: Nv12Planes, x: usize, y: usize, w: usize, h: usize, dst_y: &mut [u8], dst_uv: &mut [u8]) {
    let (x, y) = (x & !1, y & !1);
    let p = planes.pitch;
    for r in 0..h {
        let from = (y + r) * p + x;
        dst_y[r * w..r * w + w].copy_from_slice(&src[from..from + w]);
    }
    for r in 0..h / 2 {
        let from = planes.uv_offset + (y / 2 + r) * p + x;
        dst_uv[r * w..r * w + w].copy_from_slice(&src[from..from + w]);
    }
}

#[cfg(all(windows, not(feature = "headless-sim")))]
pub(crate) use imp::read_nv12;

// ===========================================================================
//                        WINDOWS IMPLEMENTATION
// ===========================================================================

#[cfg(all(windows, not(feature = "headless-sim")))]
mod imp {
    use super::*;
    use std::collections::HashMap;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::{HMODULE, RECT, TRUE, FALSE};
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1};
    use windows::Win32::Graphics::Direct3D11::*;
    use windows::Win32::Graphics::Dxgi::Common::*;
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::Media::MediaFoundation::*;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    struct Mf;
    impl Mf {
        fn enter() -> RResult<Self> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).map_err(err)?;
            }
            Ok(Mf)
        }
    }
    impl Drop for Mf {
        fn drop(&mut self) {
            unsafe {
                let _ = MFShutdown();
                CoUninitialize();
            }
        }
    }

    fn err(e: windows::core::Error) -> RecorderError {
        RecorderError::Win(format!("{} (0x{:08X})", e.message(), e.code().0 as u32))
    }

    fn other(s: &str) -> RecorderError {
        RecorderError::Other(s.to_string())
    }

    fn wide(p: &Path) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }

    fn pack(hi: u32, lo: u32) -> u64 {
        ((hi as u64) << 32) | lo as u64
    }

    unsafe fn attrs(n: u32) -> RResult<IMFAttributes> {
        let mut a: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut a, n).map_err(err)?;
        a.ok_or_else(|| other("MF attributes"))
    }

    unsafe fn set_codec_u32(api: &ICodecAPI, key: &windows::core::GUID, value: u32) {
        let v = windows::core::VARIANT::from(value);
        let _ = api.SetValue(key, &v);
    }

    struct Streams {
        video: u32,
        audio: Option<u32>,
    }

    unsafe fn find_streams(path: &Path, reader: &IMFSourceReader) -> RResult<Streams> {
        let mut video = None;
        let mut audio = None;
        for i in 0..16 {
            let Ok(t) = reader.GetNativeMediaType(i, 0) else { continue };
            let Ok(major) = t.GetGUID(&MF_MT_MAJOR_TYPE) else { continue };
            if major == MFMediaType_Video && video.is_none() {
                video = Some(i);
            } else if major == MFMediaType_Audio && audio.is_none() {
                audio = Some(i);
            }
        }
        // Sound: the file's first track (a clip's mix, what Discord should get), not Windows' first stream.
        if audio.is_some() {
            audio = crate::media::mftracks::first_sound(path, reader).or(audio);
        }
        Ok(Streams {
            video: video.ok_or_else(|| other("no video stream"))?,
            audio,
        })
    }

    /// How a pass decodes, resizes and encodes.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Engine {
        /// Everything on the graphics card: hardware decode, crop and scale
        /// in the GPU's video processor, hardware encode, no frame ever
        /// copied to system memory.
        Gpu,
        /// Decode and resize on the CPU, encode on the graphics card.
        CpuHw,
        /// Everything on the CPU (Windows' software H.264 encoder).
        CpuSw,
    }

    impl Engine {
        fn name(self) -> &'static str {
            match self {
                Engine::Gpu => "gpu",
                Engine::CpuHw => "cpu-hw",
                Engine::CpuSw => "cpu",
            }
        }
    }

    /// One encode pass: the GPU pipeline first, then the CPU decoders with
    /// the GPU encoder, then all software. `LASTSHOT_SHRINK_PATH` = gpu,
    /// cpu-hw or cpu pins one (tests, diagnostics).
    pub(super) fn encode(
        segs: &[Resolved],
        dest: &Path,
        lay: &Layout,
        crop: Option<Crop>,
        progress: &mut dyn FnMut(f32),
    ) -> RResult<&'static str> {
        let _mf = Mf::enter()?;
        let order: &[Engine] = match std::env::var("LASTSHOT_SHRINK_PATH").unwrap_or_default().as_str() {
            "gpu" => &[Engine::Gpu],
            "cpu-hw" => &[Engine::CpuHw],
            "cpu" | "cpu-sw" => &[Engine::CpuSw],
            // Tiny pictures fail in the GPU pipeline (0xC00D36BB
            // at 100x60); the CPU decoder path takes them fine.
            _ if lay.plan.width < 160 || lay.plan.height < 128 => &[Engine::CpuHw, Engine::CpuSw],
            _ => &[Engine::Gpu, Engine::CpuHw, Engine::CpuSw],
        };
        let mut last = None;
        for &engine in order {
            let t0 = std::time::Instant::now();
            match unsafe { encode_once(segs, dest, lay, crop, engine, progress) } {
                Ok(stats) => {
                    log::info!(
                        "[lastshot] export ({engine:?}) {}x{}@{} in {:.1} s: {}",
                        lay.plan.width,
                        lay.plan.height,
                        lay.plan.fps,
                        t0.elapsed().as_secs_f32(),
                        stats
                    );
                    return Ok(engine.name());
                }
                Err(e) => {
                    let _ = std::fs::remove_file(dest);
                    if super::is_cancelled() {
                        return Err(other(super::CANCELLED));
                    }
                    log::warn!("[lastshot] export ({engine:?}) failed: {e}");
                    last = Some(e);
                }
            }
        }
        Err(last.unwrap_or_else(|| other("no export path")))
    }

    // ------------------------------------------------------------- GPU

    struct Gpu {
        vdevice: ID3D11VideoDevice,
        vcontext: ID3D11VideoContext,
        manager: IMFDXGIDeviceManager,
    }

    impl Gpu {
        unsafe fn new() -> RResult<Gpu> {
            let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(err)?;
            let device = device.ok_or_else(|| other("no d3d11 device"))?;
            let context = context.ok_or_else(|| other("no d3d11 context"))?;
            // Media Foundation's decoder and encoder threads share it.
            let mt: ID3D11Multithread = device.cast().map_err(err)?;
            let _ = mt.SetMultithreadProtected(TRUE);
            // Behind a game's GPU work if one is running.
            if let Ok(d) = device.cast::<IDXGIDevice>() {
                let _ = d.SetGPUThreadPriority(-2);
            }
            let vdevice: ID3D11VideoDevice = device.cast().map_err(err)?;
            let vcontext: ID3D11VideoContext = context.cast().map_err(err)?;
            let mut token = 0u32;
            let mut manager: Option<IMFDXGIDeviceManager> = None;
            MFCreateDXGIDeviceManager(&mut token, &mut manager).map_err(err)?;
            let manager = manager.ok_or_else(|| other("no dxgi manager"))?;
            manager.ResetDevice(&device, token).map_err(err)?;
            Ok(Gpu { vdevice, vcontext, manager })
        }
    }

    /// The GPU's video processor: one Blt crops, scales and keeps the
    /// colours of a decoded NV12 frame into an encoder-sized NV12 texture.
    struct Vp {
        enumerator: ID3D11VideoProcessorEnumerator,
        processor: ID3D11VideoProcessor,
        in_size: (u32, u32),
        in_views: HashMap<(usize, u32), ID3D11VideoProcessorInputView>,
        out_views: HashMap<usize, ID3D11VideoProcessorOutputView>,
    }

    impl Vp {
        unsafe fn new(gpu: &Gpu, in_w: u32, in_h: u32, out_w: u32, out_h: u32, fps: u32, color: u32) -> RResult<Vp> {
            let desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
                InputWidth: in_w,
                InputHeight: in_h,
                OutputFrameRate: DXGI_RATIONAL { Numerator: fps, Denominator: 1 },
                OutputWidth: out_w,
                OutputHeight: out_h,
                Usage: D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
            };
            let enumerator = gpu.vdevice.CreateVideoProcessorEnumerator(&desc).map_err(err)?;
            let processor = gpu.vdevice.CreateVideoProcessor(&enumerator, 0).map_err(err)?;
            let cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE { _bitfield: color };
            gpu.vcontext.VideoProcessorSetStreamColorSpace(&processor, 0, &cs);
            gpu.vcontext.VideoProcessorSetOutputColorSpace(&processor, &cs);
            gpu.vcontext.VideoProcessorSetStreamFrameFormat(&processor, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
            // No driver "enhancements" (sharpening, denoise): the picture
            // stays what was recorded.
            gpu.vcontext.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, FALSE);
            let full = RECT { left: 0, top: 0, right: out_w as i32, bottom: out_h as i32 };
            gpu.vcontext.VideoProcessorSetStreamDestRect(&processor, 0, TRUE, Some(&full));
            gpu.vcontext.VideoProcessorSetOutputTargetRect(&processor, TRUE, Some(&full));
            Ok(Vp { enumerator, processor, in_size: (in_w, in_h), in_views: HashMap::new(), out_views: HashMap::new() })
        }

        unsafe fn blt(&mut self, gpu: &Gpu, src: &ID3D11Texture2D, slice: u32, dst: &ID3D11Texture2D, rect: RECT) -> RResult<()> {
            let key = (src.as_raw() as usize, slice);
            if !self.in_views.contains_key(&key) {
                if self.in_views.len() > 64 {
                    self.in_views.clear();
                }
                let d = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    FourCC: 0,
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                        Texture2D: D3D11_TEX2D_VPIV { MipSlice: 0, ArraySlice: slice },
                    },
                };
                let mut v = None;
                gpu.vdevice.CreateVideoProcessorInputView(src, &self.enumerator, &d, Some(&mut v)).map_err(err)?;
                self.in_views.insert(key, v.ok_or_else(|| other("no vp input view"))?);
            }
            let okey = dst.as_raw() as usize;
            if !self.out_views.contains_key(&okey) {
                if self.out_views.len() > 64 {
                    self.out_views.clear();
                }
                let d = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 } },
                };
                let mut v = None;
                gpu.vdevice.CreateVideoProcessorOutputView(dst, &self.enumerator, &d, Some(&mut v)).map_err(err)?;
                self.out_views.insert(okey, v.ok_or_else(|| other("no vp output view"))?);
            }
            gpu.vcontext.VideoProcessorSetStreamSourceRect(&self.processor, 0, TRUE, Some(&rect));
            let mut streams = [D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: TRUE,
                OutputIndex: 0,
                InputFrameOrField: 0,
                PastFrames: 0,
                FutureFrames: 0,
                pInputSurface: std::mem::ManuallyDrop::new(Some(self.in_views[&key].clone())),
                ..Default::default()
            }];
            let r = gpu.vcontext.VideoProcessorBlt(&self.processor, &self.out_views[&okey], 0, &streams);
            let _ = std::mem::ManuallyDrop::take(&mut streams[0].pInputSurface);
            r.map_err(err)
        }
    }

    /// The visible picture of a decoded frame: the display aperture when
    /// the type has one (1920x1080 inside a 1920x1088 surface), else the
    /// frame size.
    unsafe fn visible_area(t: &IMFMediaType) -> (u32, u32, u32, u32) {
        let mut area = MFVideoArea::default();
        let size = std::mem::size_of::<MFVideoArea>() as u32;
        let bytes = std::slice::from_raw_parts_mut(&mut area as *mut MFVideoArea as *mut u8, size as usize);
        if t.GetBlob(&MF_MT_MINIMUM_DISPLAY_APERTURE, bytes, None).is_ok() && area.Area.cx > 0 && area.Area.cy > 0 {
            return (
                area.OffsetX.value.max(0) as u32,
                area.OffsetY.value.max(0) as u32,
                area.Area.cx as u32,
                area.Area.cy as u32,
            );
        }
        let fs = t.GetUINT64(&MF_MT_FRAME_SIZE).unwrap_or(0);
        (0, 0, (fs >> 32) as u32, fs as u32)
    }

    /// D3D11 colour space bits for the source's YUV matrix and range, used
    /// for input and output alike so the processor never shifts colours.
    unsafe fn color_bits(t: &IMFMediaType) -> u32 {
        let m = t.GetUINT32(&MF_MT_YUV_MATRIX).unwrap_or(MFVideoTransferMatrix_BT709.0 as u32);
        let bt709 = m != MFVideoTransferMatrix_BT601.0 as u32;
        let full = t.GetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE).unwrap_or(0) == MFNominalRange_0_255.0 as u32;
        (if bt709 { 1 << 2 } else { 0 }) | (if full { 2 << 4 } else { 1 << 4 })
    }

    /// The crop window in the source's own pixels (even, inside the picture).
    fn crop_rect(vis: (u32, u32, u32, u32), crop: Option<Crop>) -> RECT {
        let (ox, oy, w, h) = vis;
        let (cx, cy, cw, ch) = crop_px(w, h, crop);
        RECT { left: (ox + cx) as i32, top: (oy + cy) as i32, right: (ox + cx + cw) as i32, bottom: (oy + cy + ch) as i32 }
    }

    /// Encoder-sized NV12 textures the encoder hands back when done.
    unsafe fn allocator(gpu: &Gpu, t: &IMFMediaType) -> RResult<IMFVideoSampleAllocatorEx> {
        let mut p: *mut core::ffi::c_void = std::ptr::null_mut();
        MFCreateVideoSampleAllocatorEx(&IMFVideoSampleAllocatorEx::IID, &mut p).map_err(err)?;
        let alloc = IMFVideoSampleAllocatorEx::from_raw(p);
        alloc.SetDirectXManager(&gpu.manager).map_err(err)?;
        let a = attrs(2)?;
        a.SetUINT32(&MF_SA_D3D11_BINDFLAGS, (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32)
            .map_err(err)?;
        alloc.InitializeSampleAllocatorEx(4, 24, &a, t).map_err(err)?;
        Ok(alloc)
    }

    unsafe fn next_gpu_sample(alloc: &IMFVideoSampleAllocatorEx) -> RResult<IMFSample> {
        let t0 = std::time::Instant::now();
        loop {
            match alloc.AllocateSample() {
                Ok(s) => return Ok(s),
                Err(e) if e.code() == MF_E_SAMPLEALLOCATOR_EMPTY && t0.elapsed().as_secs() < 20 => {
                    std::thread::sleep(std::time::Duration::from_micros(500));
                }
                Err(e) => return Err(err(e)),
            }
        }
    }

    unsafe fn dxgi_texture(buf: &IMFMediaBuffer) -> RResult<(ID3D11Texture2D, u32)> {
        let d: IMFDXGIBuffer = buf.cast().map_err(|_| other("the decoder gave a frame in system memory"))?;
        let mut p: *mut core::ffi::c_void = std::ptr::null_mut();
        d.GetResource(&ID3D11Texture2D::IID, &mut p).map_err(err)?;
        let tex = ID3D11Texture2D::from_raw(p);
        let slice = d.GetSubresourceIndex().map_err(err)?;
        Ok((tex, slice))
    }

    // ------------------------------------------------------------- sources

    struct Source {
        reader: IMFSourceReader,
        video: u32,
        audio: Option<u32>,
        video_type: IMFMediaType,
        audio_type: Option<IMFMediaType>,
    }

    /// Opens one clip. Video comes out as NV12: on `gpu`, as graphics-card
    /// textures at the clip's own size; otherwise in system memory, already
    /// scaled to the layout's read size. Audio comes out as 16-bit PCM
    /// (`pcm` forces rate and channels so every segment matches the first).
    unsafe fn open_source(
        path: &Path,
        lay: &Layout,
        engine: Engine,
        gpu: Option<&Gpu>,
        want_audio: bool,
        pcm: Option<(u32, u32)>,
    ) -> RResult<Source> {
        let ra = attrs(4)?;
        ra.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1).map_err(err)?;
        if engine != Engine::CpuSw {
            let _ = ra.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);
        }
        if let Some(g) = gpu {
            ra.SetUnknown(&MF_SOURCE_READER_D3D_MANAGER, &g.manager).map_err(err)?;
        }
        let src = wide(path);
        let reader = MFCreateSourceReaderFromURL(PCWSTR(src.as_ptr()), &ra).map_err(err)?;
        let streams = find_streams(path, &reader)?;
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).map_err(err)?;
        reader.SetStreamSelection(streams.video, true).map_err(err)?;

        let nv12 = MFCreateMediaType().map_err(err)?;
        nv12.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
        nv12.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(err)?;
        if gpu.is_none() {
            nv12.SetUINT64(&MF_MT_FRAME_SIZE, pack(lay.read_w, lay.read_h)).map_err(err)?;
        }
        reader.SetCurrentMediaType(streams.video, None, &nv12).map_err(err)?;
        let video_type = reader.GetCurrentMediaType(streams.video).map_err(err)?;

        let audio = if want_audio { streams.audio } else { None };
        let audio_type = match audio {
            Some(idx) => {
                reader.SetStreamSelection(idx, true).map_err(err)?;
                let t = MFCreateMediaType().map_err(err)?;
                t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(err)?;
                t.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM).map_err(err)?;
                t.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).map_err(err)?;
                if let Some((rate, ch)) = pcm {
                    t.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate).map_err(err)?;
                    t.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, ch).map_err(err)?;
                    t.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, ch * 2).map_err(err)?;
                    t.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * ch * 2).map_err(err)?;
                }
                reader.SetCurrentMediaType(idx, None, &t).map_err(|e| {
                    RecorderError::Other(format!(
                        "These clips have different sound formats and cannot be joined ({})",
                        e.message()
                    ))
                })?;
                Some(reader.GetCurrentMediaType(idx).map_err(err)?)
            }
            None => None,
        };
        Ok(Source { reader, video: streams.video, audio, video_type, audio_type })
    }

    /// Copies the `w x h` window at `(x, y)` out of a decoded NV12 buffer
    /// into tight planes (Y, then interleaved UV), reading the buffer's real
    /// pitch (2D buffers) or the type's stride, and the real UV offset.
    pub(crate) unsafe fn read_nv12(
        buf: &IMFMediaBuffer,
        cur: &IMFMediaType,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
    ) -> RResult<(Vec<u8>, Vec<u8>)> {
        let fs = cur.GetUINT64(&MF_MT_FRAME_SIZE).unwrap_or(0);
        let (tw, th) = ((fs >> 32) as usize, (fs & 0xffff_ffff) as usize);
        let (x, y, w, h) = (x as usize, y as usize, w as usize, h as usize);
        let mut out_y = vec![0u8; w * h];
        let mut out_uv = vec![0u8; w * h / 2];
        let need_w = x + w;
        let need_h = y + h;
        if let Ok(b2) = buf.cast::<IMF2DBuffer2>() {
            let mut scan0: *mut u8 = std::ptr::null_mut();
            let mut pitch = 0i32;
            let mut start: *mut u8 = std::ptr::null_mut();
            let mut len = 0u32;
            b2.Lock2DSize(MF2DBuffer_LockFlags_Read, &mut scan0, &mut pitch, &mut start, &mut len)
                .map_err(err)?;
            let off = scan0 as usize - start as usize;
            let r = (|| -> RResult<()> {
                if pitch <= 0 || (pitch as usize) < need_w {
                    return Err(RecorderError::Other(format!("unexpected frame pitch {pitch} for {tw}x{th}")));
                }
                let all = std::slice::from_raw_parts(scan0, len as usize - off);
                let planes = nv12_planes(all.len(), pitch as usize, th, need_h).ok_or_else(|| {
                    RecorderError::Other(crate::errors::tagged("This clip could not be shrunk: the video decoder gave a picture Lastshot does not expect. Try again, or shrink it to another size.", crate::errors::Kind::Encoder, &format!("unexpected frame buffer ({len} bytes, pitch {pitch}, {tw}x{th})")))
                })?;
                copy_nv12_window(all, planes, x, y, w, h, &mut out_y, &mut out_uv);
                Ok(())
            })();
            let _ = b2.Unlock2D();
            r?;
            return Ok((out_y, out_uv));
        }
        let mut src: *mut u8 = std::ptr::null_mut();
        let mut len = 0u32;
        buf.Lock(&mut src, None, Some(&mut len)).map_err(err)?;
        let r = (|| -> RResult<()> {
            let stride = cur.GetUINT32(&MF_MT_DEFAULT_STRIDE).map(|s| (s as i32).unsigned_abs() as usize).unwrap_or(0);
            let pitch = if stride >= need_w { stride } else { tw.max(need_w) };
            let all = std::slice::from_raw_parts(src, len as usize);
            let planes = nv12_planes(all.len(), pitch, th, need_h).ok_or_else(|| {
                RecorderError::Other(crate::errors::tagged("This clip could not be shrunk: the video decoder gave a picture Lastshot does not expect. Try again, or shrink it to another size.", crate::errors::Kind::Encoder, &format!("unexpected frame buffer ({len} bytes, pitch {pitch}, {tw}x{th})")))
            })?;
            copy_nv12_window(all, planes, x, y, w, h, &mut out_y, &mut out_uv);
            Ok(())
        })();
        let _ = buf.Unlock();
        r?;
        Ok((out_y, out_uv))
    }

    /// Plain NV12 at `w x h`, `fps`: what the encoder is fed.
    unsafe fn nv12_type(w: u32, h: u32, fps: u32) -> RResult<IMFMediaType> {
        let t = MFCreateMediaType().map_err(err)?;
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
        t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).map_err(err)?;
        t.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).map_err(err)?;
        t.SetUINT32(&MF_MT_DEFAULT_STRIDE, w).map_err(err)?;
        t.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)).map_err(err)?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(err)?;
        t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(err)?;
        t.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1).map_err(err)?;
        Ok(t)
    }

    /// A system-memory frame for the CPU path: the window of a decoded
    /// frame, copied with its real pitch into an NV12 2D buffer (which
    /// carries its own pitch to the encoder).
    unsafe fn cpu_frame(sample: &IMFSample, cur: &IMFMediaType, lay: &Layout) -> RResult<IMFSample> {
        let (ow, oh) = (lay.plan.width, lay.plan.height);
        let buf = sample.ConvertToContiguousBuffer().map_err(err)?;
        let (y, uv) = read_nv12(&buf, cur, lay.crop_x, lay.crop_y, ow, oh)?;
        let out = MFCreate2DMediaBuffer(ow, oh, MFVideoFormat_NV12.data1, FALSE).map_err(err)?;
        let b2: IMF2DBuffer = out.cast().map_err(err)?;
        let mut scan0: *mut u8 = std::ptr::null_mut();
        let mut pitch = 0i32;
        b2.Lock2D(&mut scan0, &mut pitch).map_err(err)?;
        let (w, h, p) = (ow as usize, oh as usize, pitch.max(0) as usize);
        if p >= w {
            // The 2D buffer's planes: Y rows, then UV rows, same pitch.
            for r in 0..h {
                std::ptr::copy_nonoverlapping(y.as_ptr().add(r * w), scan0.add(r * p), w);
            }
            for r in 0..h / 2 {
                std::ptr::copy_nonoverlapping(uv.as_ptr().add(r * w), scan0.add(p * h + r * p), w);
            }
        }
        let _ = b2.Unlock2D();
        if p < w {
            return Err(other("bad frame pitch"));
        }
        let len = b2.GetContiguousLength().map_err(err)?;
        out.SetCurrentLength(len).map_err(err)?;
        let s = MFCreateSample().map_err(err)?;
        s.AddBuffer(&out).map_err(err)?;
        Ok(s)
    }

    unsafe fn encode_once(
        segs: &[Resolved],
        dest: &Path,
        lay: &Layout,
        crop: Option<Crop>,
        engine: Engine,
        progress: &mut dyn FnMut(f32),
    ) -> RResult<String> {
        let plan = &lay.plan;
        let gpu = if engine == Engine::Gpu { Some(Gpu::new()?) } else { None };
        let want_audio = plan.audio_bps > 0;
        let first = open_source(&segs[0].path, lay, engine, gpu.as_ref(), want_audio, None)?;
        let pcm = first.audio_type.as_ref().map(|t| {
            (
                t.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND).unwrap_or(48_000),
                t.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS).unwrap_or(2),
            )
        });

        // ---- writer: H.264 + AAC in MP4 ----
        let wa = attrs(4)?;
        wa.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4).map_err(err)?;
        let _ = wa.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, (engine != Engine::CpuSw) as u32);
        match gpu.as_ref() {
            // Textures in flight are bounded by the sample pool; the writer
            // waits for the encoder instead of queueing without end.
            Some(g) => wa.SetUnknown(&MF_SINK_WRITER_D3D_MANAGER, &g.manager).map_err(err)?,
            None => {
                let _ = wa.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1);
            }
        }
        let out = wide(dest);
        // Level and colour tags are best effort: a sink that takes them at
        // AddStream and rejects them later (input type, BeginWriting) gets a
        // second try without them.
        let build = |tagged: bool| -> Result<(IMFSinkWriter, u32, Option<u32>, IMFMediaType), RecorderError> {
        let writer = MFCreateSinkWriterFromURL(PCWSTR(out.as_ptr()), None, &wa).map_err(err)?;

        let h264 = MFCreateMediaType().map_err(err)?;
        h264.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
        h264.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).map_err(err)?;
        h264.SetUINT32(&MF_MT_AVG_BITRATE, plan.video_bps).map_err(err)?;
        h264.SetUINT64(&MF_MT_FRAME_SIZE, pack(plan.width, plan.height)).map_err(err)?;
        h264.SetUINT64(&MF_MT_FRAME_RATE, pack(plan.fps, 1)).map_err(err)?;
        h264.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).map_err(err)?;
        h264.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).map_err(err)?;
        let _ = h264.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32);
        // The level only: the colour is the source's own (the processor keeps
        // its matrix and range), which is not known until the first frame.
        if tagged {
            crate::media::h264tags::set(&h264, plan.width, plan.height, plan.fps, plan.video_bps, None);
        }
        let v_out = writer.AddStream(&h264).map_err(err)?;

        let video_in = nv12_type(plan.width, plan.height, plan.fps)?;
        // Rate control goes to the encoder before it starts (some only
        // take it then), and again through ICodecAPI below.
        let gop = (plan.fps * 2).max(1);
        let params = attrs(4)?;
        let _ = params.SetUINT32(&CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR.0 as u32);
        let _ = params.SetUINT32(&CODECAPI_AVEncCommonMeanBitRate, plan.video_bps);
        let _ = params.SetUINT32(&CODECAPI_AVEncMPVGOPSize, gop);
        let _ = params.SetUINT32(&CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        writer.SetInputMediaType(v_out, &video_in, &params).map_err(err)?;

        let mut api_ptr: *mut core::ffi::c_void = std::ptr::null_mut();
        if writer
            .GetServiceForStream(v_out, &windows::core::GUID::zeroed(), &ICodecAPI::IID, &mut api_ptr)
            .is_ok()
            && !api_ptr.is_null()
        {
            let api = ICodecAPI::from_raw(api_ptr);
            set_codec_u32(&api, &CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR.0 as u32);
            set_codec_u32(&api, &CODECAPI_AVEncCommonMeanBitRate, plan.video_bps);
            set_codec_u32(&api, &CODECAPI_AVEncMPVGOPSize, gop);
            // The graphics card's encoder is far faster than decoding the
            // source, so lean to quality: it costs no time here.
            set_codec_u32(&api, &CODECAPI_AVEncCommonQualityVsSpeed, 40);
        }

        let a_out = match first.audio_type.as_ref() {
            Some(pcm_in) => {
                let rate = pcm_in.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND).unwrap_or(48_000);
                let ch = pcm_in.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS).unwrap_or(2).min(2);
                let aac = MFCreateMediaType().map_err(err)?;
                aac.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).map_err(err)?;
                aac.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC).map_err(err)?;
                aac.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).map_err(err)?;
                aac.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate).map_err(err)?;
                aac.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, ch).map_err(err)?;
                aac.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, plan.audio_bps / 8).map_err(err)?;
                let s = writer.AddStream(&aac).map_err(err)?;
                writer.SetInputMediaType(s, pcm_in, None).map_err(err)?;
                Some(s)
            }
            None => None,
        };

        writer.BeginWriting().map_err(err)?;
            Ok((writer, v_out, a_out, video_in))
        };
        let (writer, v_out, a_out, video_in) = match build(true) {
            Ok(x) => x,
            Err(e) => {
                log::warn!("[lastshot] the writer refused the level/colour tags ({e:?}), writing without them");
                build(false)?
            }
        };
        let alloc = match gpu.as_ref() {
            Some(g) => Some(allocator(g, &video_in)?),
            None => None,
        };
        let mut vp: Option<Vp> = None;

        // ---- pump every segment onto one timeline ----
        let total_hns: i64 = output_hns(&segs.iter().map(|s| (s.start, s.end)).collect::<Vec<_>>());
        let frame_hns = HNS_PER_SECOND / plan.fps.max(1) as i64;
        let mut offset: i64 = 0;
        let mut next_frame: i64 = 0;
        let mut last_report = -1i64;
        let mut first = Some(first);
        let (mut t_read, mut t_conv, mut t_write) = (0f64, 0f64, 0f64);
        let mut frames = 0u32;

        for seg in segs {
            let src = match first.take() {
                Some(s) => s,
                None => open_source(&seg.path, lay, engine, gpu.as_ref(), a_out.is_some(), pcm)?,
            };
            let mut cur_type = src.video_type.clone();
            let start_hns = (seg.start as f64 * HNS_PER_SECOND as f64) as i64;
            let end_hns = (seg.end as f64 * HNS_PER_SECOND as f64) as i64;
            if start_hns > 0 {
                let var = windows::core::PROPVARIANT::from(start_hns);
                src.reader.SetCurrentPosition(&windows::core::GUID::zeroed(), &var).map_err(err)?;
            }
            let audio_stream = if a_out.is_some() { src.audio } else { None };
            // A source whose samples start late (a recording whose first
            // frame came seconds after its clock started) must not turn into
            // seconds of nothing at the start of the part: the part then
            // starts at its first sample. Small lead-ins (one frame, an audio
            // packet) keep the cut point, so cuts stay frame-exact.
            const LATE_START_HNS: i64 = 2_500_000; // 0.25 s
            let mut seg_base: Option<i64> = None;
            let mut video_done = false;
            let mut audio_done = audio_stream.is_none();

            while !(video_done && audio_done) {
                let mut stream_index = 0u32;
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample: Option<IMFSample> = None;
                let tr = std::time::Instant::now();
                src.reader
                    .ReadSample(
                        MF_SOURCE_READER_ANY_STREAM.0 as u32,
                        0,
                        Some(&mut stream_index),
                        Some(&mut flags),
                        Some(&mut ts),
                        Some(&mut sample),
                    )
                    .map_err(err)?;
                t_read += tr.elapsed().as_secs_f64();
                let is_video = stream_index == src.video;
                if is_video && flags & MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32 != 0 {
                    cur_type = src.reader.GetCurrentMediaType(src.video).map_err(err)?;
                }
                let finished = (flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32) != 0
                    || (sample.is_some() && ts > end_hns);
                if finished {
                    if is_video {
                        video_done = true;
                    } else {
                        audio_done = true;
                    }
                    // Stop reading a finished stream so ANY_STREAM keeps moving.
                    let _ = src.reader.SetStreamSelection(stream_index, false);
                    continue;
                }
                let Some(sample) = sample else { continue };
                // Decoded frames are exact, so cuts are frame-accurate.
                if ts < start_hns {
                    continue;
                }
                let base = *seg_base.get_or_insert(if ts - start_hns > LATE_START_HNS { ts } else { start_hns });
                if ts < base {
                    continue;
                }
                let out_ts = offset + (ts - base);

                if is_video {
                    // Frame-rate step-down: keep one frame per output slot.
                    if out_ts < next_frame {
                        continue;
                    }
                    next_frame += frame_hns;
                    while next_frame <= out_ts {
                        next_frame += frame_hns;
                    }
                    let tc = std::time::Instant::now();
                    let frame = match (gpu.as_ref(), alloc.as_ref()) {
                        (Some(g), Some(alloc)) => {
                            let buf = sample.GetBufferByIndex(0).map_err(err)?;
                            let (tex, slice) = dxgi_texture(&buf)?;
                            let mut d = D3D11_TEXTURE2D_DESC::default();
                            tex.GetDesc(&mut d);
                            if vp.as_ref().map(|v| v.in_size) != Some((d.Width, d.Height)) {
                                vp = Some(Vp::new(g, d.Width, d.Height, plan.width, plan.height, plan.fps, color_bits(&cur_type))?);
                            }
                            let rect = crop_rect(visible_area(&cur_type), crop);
                            let out = next_gpu_sample(alloc)?;
                            let ob = out.GetBufferByIndex(0).map_err(err)?;
                            let (otex, _) = dxgi_texture(&ob)?;
                            vp.as_mut().expect("made above").blt(g, &tex, slice, &otex, rect)?;
                            if let Ok(b2) = ob.cast::<IMF2DBuffer>() {
                                if let Ok(len) = b2.GetContiguousLength() {
                                    let _ = ob.SetCurrentLength(len);
                                }
                            }
                            out
                        }
                        _ => cpu_frame(&sample, &cur_type, lay)?,
                    };
                    t_conv += tc.elapsed().as_secs_f64();
                    frame.SetSampleTime(out_ts).map_err(err)?;
                    frame.SetSampleDuration(frame_hns).map_err(err)?;
                    let tw = std::time::Instant::now();
                    writer.WriteSample(v_out, &frame).map_err(err)?;
                    t_write += tw.elapsed().as_secs_f64();
                    frames += 1;

                    if super::is_cancelled() {
                        return Err(other(super::CANCELLED));
                    }
                    let pct = (fraction(out_ts, total_hns) * 100.0) as i64;
                    if pct != last_report {
                        last_report = pct;
                        progress(pct as f32 / 100.0);
                    }
                } else if let (Some(a), Some(_)) = (a_out, audio_stream) {
                    sample.SetSampleTime(out_ts).map_err(err)?;
                    let tw = std::time::Instant::now();
                    writer.WriteSample(a, &sample).map_err(err)?;
                    t_write += tw.elapsed().as_secs_f64();
                }
            }
            offset += (end_hns - seg_base.unwrap_or(start_hns)).max(0);
        }

        let tf = std::time::Instant::now();
        writer.Finalize().map_err(err)?;
        drop(vp);
        Ok(format!(
            "{frames} frames; reading {t_read:.2} s, resizing {t_conv:.2} s, writing {t_write:.2} s, finishing {:.2} s",
            tf.elapsed().as_secs_f64()
        ))
    }
}

#[cfg(any(not(windows), feature = "headless-sim"))]
mod imp {
    use super::*;
    pub(super) fn encode(
        _segs: &[Resolved],
        _dest: &Path,
        _lay: &Layout,
        _crop: Option<Crop>,
        _progress: &mut dyn FnMut(f32),
    ) -> RResult<&'static str> {
        Err(RecorderError::Other("exporting requires Windows".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-reserve-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn only_our_reservation_names_match() {
        for n in ["a_10MB.mp4", "a_10MB2.mp4", "a_edit.mp4", "a_edit_2.mp4", "Lastshot_2026_joined.mp4", "A_EDIT.MP4"] {
            assert!(is_reserved_name(n), "{n}");
        }
        for n in ["holiday.mp4", "a_10MB.mkv", "5MB.mp4", "my_mbclip.mp4", "Roblox 2026-11-16 20-15-03.mp4"] {
            assert!(!is_reserved_name(n), "{n}");
        }
    }

    #[test]
    fn a_reserved_file_is_hidden_while_running_and_removed_after_a_failure_or_a_panic() {
        let d = tmp("fail");
        let p = reserve_output_path(&d, &d.join("clip.mp4"), 10_000_000).unwrap();
        let mut r = Reserved::new(p.clone());
        assert!(is_pending_output(&p) && p.exists());
        r.settle(Err(()));
        drop(r);
        assert!(!is_pending_output(&p) && !p.exists());
        // A panic in the job: the guard still runs.
        let p2 = reserve_output_path(&d, &d.join("clip.mp4"), 10_000_000).unwrap();
        let q = p2.clone();
        let _ = std::panic::catch_unwind(move || {
            let _r = Reserved::new(q);
            panic!("boom");
        });
        assert!(!p2.exists() && !is_pending_output(&p2));
    }

    #[test]
    fn a_result_is_kept_and_an_empty_unused_reservation_goes_but_a_full_file_stays() {
        let d = tmp("keep");
        let p = d.join("a_edit.mp4");
        std::fs::write(&p, b"result").unwrap();
        let mut r = Reserved::new(p.clone());
        r.settle(Ok(Some(&p)));
        drop(r);
        assert!(p.exists());
        // Shared as is: the result is another file; the reserved name was empty.
        let e = d.join("b_edit.mp4");
        std::fs::write(&e, b"").unwrap();
        let mut r = Reserved::new(e.clone());
        r.settle(Ok(Some(&d.join("source.mp4"))));
        drop(r);
        assert!(!e.exists());
        // Another path spelling of a finished result must not delete it.
        let f = d.join("c_edit.mp4");
        std::fs::write(&f, b"done").unwrap();
        let mut r = Reserved::new(f.clone());
        r.settle(Ok(Some(&d.join(".").join("c_edit.mp4"))));
        drop(r);
        assert!(f.exists());
    }

    /// A padded NV12 frame like a decoder hands out: `pitch` bytes per row,
    /// `rows` rows of Y (>= h), the UV plane after them. Each byte encodes
    /// its own position so a wrong offset shows at once.
    fn padded_frame(w: usize, h: usize, pitch: usize, rows: usize) -> Vec<u8> {
        let mut b = vec![0xEEu8; pitch * rows * 3 / 2];
        for y in 0..h {
            for x in 0..w {
                b[y * pitch + x] = ((x * 7 + y * 13) % 251) as u8;
            }
        }
        for y in 0..h / 2 {
            for x in 0..w {
                b[pitch * rows + y * pitch + x] = ((x * 3 + y * 29 + 100) % 241) as u8;
            }
        }
        b
    }

    const SEC: i64 = HNS_PER_SECOND;

    #[test]
    fn progress_is_over_the_picked_part_not_the_source() {
        // A 10 minute clip, only 20 s of it picked (30..50): the output is 20 s long,
        // so 10 s written is half the bar, not 10/600.
        let total = output_hns(&[(30.0, 50.0)]);
        assert_eq!(total, 20 * SEC);
        assert!((fraction(10 * SEC, total) - 0.5).abs() < 1e-6);
        assert_eq!(fraction(20 * SEC, total), 1.0);
    }

    #[test]
    fn progress_counts_joined_parts_on_one_timeline() {
        // Two parts, 4 s and 6 s: the output is 10 s; 7 s in is 70 %.
        let total = output_hns(&[(0.0, 4.0), (100.0, 106.0)]);
        assert_eq!(total, 10 * SEC);
        assert!((fraction(7 * SEC, total) - 0.7).abs() < 1e-6);
    }

    #[test]
    fn progress_never_leaves_zero_to_one_and_never_divides_by_zero() {
        assert_eq!(output_hns(&[]), 1);
        assert_eq!(output_hns(&[(5.0, 5.0)]), 1);
        assert_eq!(fraction(-5, 10 * SEC), 0.0);
        assert_eq!(fraction(30 * SEC, 10 * SEC), 1.0);
        assert_eq!(fraction(5, 0), 1.0);
    }

    #[test]
    fn a_pass_fills_the_whole_bar_until_the_export_is_finished() {
        // Before: every pass was squeezed into a quarter of the bar (4 tries), so a
        // clip that fit on the first try showed 25 % and then jumped to 100 %.
        assert_eq!(pass_progress(0.5), 0.5);
        assert_eq!(pass_progress(1.0), 0.99);
        assert_eq!(pass_progress(-1.0), 0.0);
    }

    #[test]
    fn a_restart_is_always_reported() {
        assert!(should_report(-1.0, 0.0, 0.02));
        assert!(!should_report(0.50, 0.51, 0.02));
        assert!(should_report(0.50, 0.52, 0.02));
        // Second pass starts over after the first stopped at 0.99.
        assert!(should_report(0.99, 0.0, 0.02));
        assert!(should_report(0.99, 1.0, 0.02));
    }

    #[test]
    fn the_pass_number_is_kept_per_thread_and_starts_at_one() {
        set_pass(1);
        assert_eq!(pass(), 1);
        set_pass(3);
        assert_eq!(pass(), 3);
        // Another export on another thread starts at 1.
        assert_eq!(std::thread::spawn(pass).join().unwrap(), 1);
        set_pass(1);
    }

    #[test]
    fn nv12_planes_follow_the_real_pitch_and_padding() {
        // 1037-wide picture (even 1036) decoded with a 1088 pitch, rows to 624.
        let (w, h, pitch, rows) = (1036, 612, 1088, 624);
        let buf = padded_frame(w, h, pitch, rows);
        // Type says 1036x612 (the picture), buffer is bigger: the length decides.
        let p = nv12_planes(buf.len(), pitch, 612, h).unwrap();
        assert_eq!(p, Nv12Planes { pitch, uv_offset: pitch * rows });
        // Type already gives the padded height: same answer.
        assert_eq!(nv12_planes(buf.len(), pitch, rows, h).unwrap().uv_offset, pitch * rows);
        // 1080p decoded as 1088 rows with an exact pitch.
        let b2 = padded_frame(1920, 1080, 1920, 1088);
        assert_eq!(nv12_planes(b2.len(), 1920, 1088, 1080).unwrap().uv_offset, 1920 * 1088);
        assert_eq!(nv12_planes(b2.len(), 1920, 1080, 1080).unwrap().uv_offset, 1920 * 1088);
        // Too small for the picture: refused, never read past the end.
        assert!(nv12_planes(1000, 1088, 612, 612).is_none());
        assert!(nv12_planes(buf.len(), 0, 612, 612).is_none());
    }

    #[test]
    fn nv12_window_copy_reads_every_pixel_from_the_right_place() {
        for &(w, h, pitch, rows) in &[(1036usize, 612usize, 1088usize, 624usize), (398, 310, 448, 320), (332, 776, 384, 784), (2, 2, 64, 16), (640, 358, 640, 358)] {
            let buf = padded_frame(w, h, pitch, rows);
            let planes = nv12_planes(buf.len(), pitch, h, h).unwrap();
            // Whole frame and an odd-placed window (rounded to even).
            for &(x, y, ow, oh) in &[(0usize, 0usize, w, h), ((w / 3) | 1, (h / 5) | 1, (w / 2) & !1, (h / 2) & !1)] {
                let (ow, oh) = (ow.max(2), oh.max(2));
                let mut dy = vec![0u8; ow * oh];
                let mut duv = vec![0u8; ow * oh / 2];
                copy_nv12_window(&buf, planes, x, y, ow, oh, &mut dy, &mut duv);
                let (x, y) = (x & !1, y & !1);
                for r in 0..oh {
                    for c in 0..ow {
                        assert_eq!(dy[r * ow + c], (((x + c) * 7 + (y + r) * 13) % 251) as u8, "Y {w}x{h} pitch {pitch} at {c},{r}");
                    }
                }
                for r in 0..oh / 2 {
                    for c in 0..ow {
                        assert_eq!(duv[r * ow + c], (((x + c) * 3 + (y / 2 + r) * 29 + 100) % 241) as u8, "UV {w}x{h} at {c},{r}");
                    }
                }
            }
        }
    }

    #[test]
    fn squeezing_drops_pixels_not_just_bits() {
        let p0 = plan_squeezed(1920, 1080, 60, 120.0, 10_000_000, true, 0).unwrap();
        let p1 = plan_squeezed(1920, 1080, 60, 120.0, 10_000_000, true, 1).unwrap();
        let p2 = plan_squeezed(1920, 1080, 60, 120.0, 10_000_000, true, 2).unwrap();
        let rate = |p: &ShrinkPlan| p.width as u64 * p.height as u64 * p.fps as u64;
        assert!(p1.height < p0.height, "{p0:?} {p1:?}");
        assert!(rate(&p2) * 2 <= rate(&p1), "{p1:?} {p2:?}");
        assert_eq!(p2.fps, 15);
        // Never below the last step, never odd.
        let p9 = plan_squeezed(1920, 1080, 60, 120.0, 10_000_000, true, 9).unwrap();
        assert_eq!(p9.height, 240);
        assert_eq!(p9.width % 2, 0);
        // A tiny source keeps its own size.
        let t = plan_squeezed(100, 60, 30, 5.0, 10_000_000, false, 3).unwrap();
        assert_eq!((t.width, t.height), (100, 60));
    }

    #[test]
    fn size_limits_read_plainly() {
        assert_eq!(mb_text(10 * 1_048_576), "10 MB");
        assert_eq!(mb_text(8_912_896), "8.5 MB");
        assert_eq!(mb_text(1_048_576), "1 MB");
        assert_eq!(mb_text(409_600), "400 KB");
    }

    #[test]
    fn what_already_fits_is_never_re_encoded() {
        use ShareRoute::*;
        let mb = 1_000_000u64;
        // The user's case: a 29 s, 8.3 MB area clip and a 10 MB limit.
        assert_eq!(share_route(8_331_496, 29.2, 0.0, None, 10 * mb), AsIs);
        assert_eq!(share_route(8_331_496, 29.2, 0.0, Some(29.2), 10 * mb), AsIs);
        // Exactly at the limit still fits; one byte over does not.
        assert_eq!(share_route(10 * mb, 30.0, 0.0, None, 10 * mb), AsIs);
        assert_eq!(share_route(10 * mb + 1, 30.0, 0.0, None, 10 * mb), Encode);
        // A part of a big clip that fits: cut losslessly.
        assert_eq!(share_route(60 * mb, 120.0, 30.0, Some(45.0), 10 * mb), Trim);
        // A part that does not fit: re-encode.
        assert_eq!(share_route(60 * mb, 120.0, 0.0, Some(60.0), 10 * mb), Encode);
        // Close to the limit, counting the key-frame slack: re-encode to be safe.
        assert_eq!(share_route(60 * mb, 120.0, 10.0, Some(28.5), 10 * mb), Encode);
        // A part of a small clip always fits.
        assert_eq!(share_route(5 * mb, 60.0, 10.0, Some(20.0), 10 * mb), Trim);
        // The whole clip, too big: re-encode.
        assert_eq!(share_route(61_853_978, 119.2, 0.0, None, 10 * mb), Encode);
    }

    #[test]
    fn short_clip_keeps_full_quality() {
        // 8 s into 10 MB is ~8.9 Mbit/s of video: keep 1080p60.
        let p = plan(1920, 1080, 60, 8.0, 10_000_000, true).unwrap();
        assert_eq!((p.width, p.height, p.fps), (1920, 1080, 60));
        // 15 s is ~4.7 Mbit/s: too thin for 1080p60 game footage, 720p60 looks better.
        let p = plan(1920, 1080, 60, 15.0, 10_000_000, true).unwrap();
        assert_eq!((p.width, p.height, p.fps), (1280, 720, 60));
        assert!(p.video_bps > 4_000_000 && p.video_bps < 5_000_000);
    }

    #[test]
    fn long_clip_steps_down_resolution_and_fps() {
        // 120 s into 10 MB is ~500 kbit/s: 30 fps and well below 1080p.
        let p = plan(1920, 1080, 60, 120.0, 10_000_000, true).unwrap();
        assert_eq!(p.fps, 30);
        assert!(p.height <= 480, "height {}", p.height);
        assert_eq!(p.width % 2, 0);
        assert_eq!(p.height % 2, 0);
        // Total budget stays under the limit.
        let bytes = (p.video_bps + p.audio_bps) as f64 * 120.0 / 8.0;
        assert!(bytes < 10_000_000.0);
    }

    #[test]
    fn too_long_clip_explains_how_long_fits() {
        let e = plan(1920, 1080, 60, 3600.0, 10_000_000, true).unwrap_err();
        let msg = e.to_string();
        assert!(msg.contains("Trim it to about"), "{msg}");
    }

    #[test]
    fn never_upscales_small_sources() {
        let p = plan(1280, 720, 30, 5.0, 50_000_000, false).unwrap();
        assert_eq!((p.width, p.height), (1280, 720));
        assert_eq!(p.audio_bps, 0);
    }

    #[test]
    fn output_path_never_reuses_a_file() {
        let dir = std::env::temp_dir().join(format!("lastshot-shrink-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("clip.mp4");
        let first = output_path(&dir, &src, 10_000_000);
        assert_eq!(first, dir.join("clip_10MB.mp4"));
        std::fs::write(&first, b"x").unwrap();
        assert_eq!(output_path(&dir, &src, 10_000_000), dir.join("clip_10MB2.mp4"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn two_shares_of_one_clip_started_together_get_two_names() {
        let dir = std::env::temp_dir().join(format!("lastshot-shrink-reserve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("clip.mp4");
        let a = reserve_output_path(&dir, &src, 10_000_000).unwrap();
        let b = reserve_output_path(&dir, &src, 10_000_000).unwrap();
        assert_ne!(a, b);
        assert!(a.is_file() && b.is_file(), "both names are taken at once");
        release(&b, false);
        assert!(!b.exists());
        // A reserved file with content is not removed when only empties may go.
        std::fs::write(&a, b"x").unwrap();
        release(&a, true);
        assert!(a.exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_cancel_before_the_job_registers_is_remembered_and_one_cancel_stops_both_jobs() {
        // Early: nothing runs under the key yet.
        assert!(!cancel("rl11-early"));
        let scope = CancelScope::new("rl11-early");
        assert!(is_cancelled(), "the early cancel reaches the scope that registers");
        drop(scope);
        // Two jobs of one key: each has its own flag and both stop.
        let a = CancelScope::new("rl11-two");
        let (tx, rx) = std::sync::mpsc::channel();
        let t = std::thread::spawn(move || {
            let _b = CancelScope::new("rl11-two");
            tx.send(()).unwrap();
            // Wait for the cancel.
            let t0 = std::time::Instant::now();
            while !is_cancelled() && t0.elapsed().as_secs() < 5 {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            is_cancelled()
        });
        rx.recv().unwrap();
        assert!(cancel("rl11-two"));
        assert!(is_cancelled(), "the first job");
        assert!(t.join().unwrap(), "the second job");
        drop(a);
        // Nothing left over: a new job of that key is not cancelled.
        let c = CancelScope::new("rl11-two");
        assert!(!is_cancelled());
        drop(c);
    }

    #[test]
    fn vertical_crop_of_1080p_for_quality() {
        // 9:16 window of a 16:9 frame, centred.
        let w = 1080.0 * 9.0 / 16.0 / 1920.0;
        let crop = Crop { x: (1.0 - w) / 2.0, y: 0.0, w, h: 1.0 };
        let l = layout(1920, 1080, 60, 20.0, Some(crop), Target::Quality, true).unwrap();
        assert_eq!((l.plan.width, l.plan.height, l.plan.fps), (608, 1080, 60));
        assert_eq!((l.read_w, l.read_h), (1920, 1080));
        assert!(l.crop_x % 2 == 0 && l.crop_x + l.plan.width <= l.read_w);
        assert!((655..=657).contains(&l.crop_x), "{}", l.crop_x);
        assert_eq!(l.crop_y, 0);
        assert!(l.crops());
    }

    #[test]
    fn crop_with_size_target_scales_the_read_frame() {
        let crop = Crop { x: 0.5, y: 0.5, w: 0.5, h: 0.5 };
        let l = layout(1920, 1080, 60, 120.0, Some(crop), Target::Size(10_000_000), true).unwrap();
        assert!(l.plan.height < 540);
        assert!(l.read_w >= l.plan.width * 2 - 2 && l.read_h >= l.plan.height * 2 - 2);
        assert!(l.crop_x + l.plan.width <= l.read_w);
        assert!(l.crop_y + l.plan.height <= l.read_h);
    }

    #[test]
    fn full_crop_is_no_crop() {
        let crop = Crop { x: 0.0, y: 0.0, w: 1.0, h: 1.0 };
        let l = layout(1920, 1080, 60, 10.0, Some(crop), Target::Quality, false).unwrap();
        assert!(!l.crops());
        assert_eq!((l.plan.width, l.plan.height), (1920, 1080));
        assert_eq!(l.plan.audio_bps, 0);
    }

    #[test]
    fn quality_keeps_a_generous_bitrate() {
        let p = quality_plan(1920, 1080, 60, true);
        assert!(p.video_bps >= 10_000_000 && p.video_bps <= 14_000_000, "{}", p.video_bps);
        assert_eq!(p.audio_bps, QUALITY_AUDIO_BPS);
        assert_eq!(quality_plan(2560, 1440, 144, false).fps, 60);
    }

    /// Real encode, run by hand:
    /// `LASTSHOT_TEST_CLIP=path\to.mp4 cargo test --release shrink_real -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn shrink_real_clip() {
        let Ok(src) = std::env::var("LASTSHOT_TEST_CLIP") else { return };
        let src = PathBuf::from(src);
        let out_dir = std::env::temp_dir().join("lastshot-shrink-real");
        std::fs::create_dir_all(&out_dir).unwrap();
        let target = std::env::var("LASTSHOT_TEST_MB")
            .ok()
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(10.0);
        let target_bytes = (target * 1_048_576.0) as u64;
        let dest = output_path(&out_dir, &src, target_bytes);
        let mut last = 0.0;
        let r = shrink_to_size(&src, &dest, target_bytes, 0.0, None, &mut |p| last = p).unwrap();
        println!("{r:#?} progress={last}");
        assert!(r.size_bytes <= target_bytes);
        assert!(r.size_bytes > target_bytes / 4, "suspiciously small output");
    }

    /// Real edit export, run by hand: two cut-out parts of LASTSHOT_TEST_CLIP
    /// plus all of LASTSHOT_TEST_CLIP2 (if set), cropped to 9:16.
    #[test]
    #[ignore]
    fn export_real_edit() {
        let Ok(a) = std::env::var("LASTSHOT_TEST_CLIP") else { return };
        let a = PathBuf::from(a);
        let mut segs = vec![
            Segment { path: a.clone(), start: 2.0, end: Some(6.0) },
            Segment { path: a.clone(), start: 20.0, end: Some(25.0) },
        ];
        if let Ok(b) = std::env::var("LASTSHOT_TEST_CLIP2") {
            segs.push(Segment { path: PathBuf::from(b), start: 0.0, end: Some(4.0) });
        }
        let w = 1080.0 * 9.0 / 16.0 / 1920.0;
        let crop = Crop { x: (1.0 - w) / 2.0, y: 0.0, w, h: 1.0 };
        let out_dir = std::env::temp_dir().join("lastshot-shrink-real");
        std::fs::create_dir_all(&out_dir).unwrap();
        let dest = out_dir.join("edit_test.mp4");
        let _ = std::fs::remove_file(&dest);
        let r = export(&segs, Some(crop), Target::Quality, &dest, &mut |_| {}).unwrap();
        println!("{r:#?}");
        let probe = super::super::library::probe(&dest).unwrap();
        println!("probe: {}x{} {} fps {:.2} s audio={}", probe.width, probe.height, probe.fps, probe.duration_seconds, probe.has_audio);
        assert_eq!((probe.width, probe.height), (r.width, r.height));
        let want: f32 = segs.iter().map(|s| s.end.unwrap() - s.start).sum();
        assert!((probe.duration_seconds - want).abs() < 0.5, "{} vs {want}", probe.duration_seconds);
    }
}
