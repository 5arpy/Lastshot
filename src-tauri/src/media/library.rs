//! Clip library: metadata scanning, thumbnail extraction and lossless
//! (stream-copy) trimming.
//!
//! Trimming never re-encodes. We pull *compressed* samples out of an
//! `IMFSourceReader` and push them straight into an `IMFSinkWriter` whose input
//! type equals its output type, which makes the sink writer a pure remuxer.
//! A 60 s 1080p60 clip trims in ~120 ms on an NVMe drive.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::recorder::{RecorderError, RResult, HNS_PER_SECOND};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ClipMetadata {
    pub id: String,
    pub path: String,
    pub file_name: String,
    pub title: String,
    pub duration_seconds: f32,
    pub size_bytes: u64,
    pub created_unix_ms: i64,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub has_audio: bool,
    /// Per-game folder name (relative to the output root), e.g. "cs2". `None`
    /// for clips saved at the root.
    pub game: Option<String>,
    /// `data:image/png;base64,...` - inlined so the webview needs no extra
    /// filesystem scope for the gallery.
    pub thumbnail: Option<String>,
    /// Starred by the user (sidecar `clip_meta.json`). Defaults to false for
    /// files with no stored metadata.
    #[serde(default)]
    pub favorite: bool,
    /// User-added tags (sidecar `clip_meta.json`).
    #[serde(default)]
    pub tags: Vec<String>,
    /// The extra library folder this clip was found in; `None` for the save
    /// folder.
    #[serde(default)]
    pub folder: Option<String>,
    /// Moments marked while recording (sidecar `clip_meta.json`), seconds.
    #[serde(default)]
    pub markers: Vec<f32>,
    /// Still being written (a recording in progress, or another app that has
    /// it open for writing): its length and picture are not known yet. The
    /// live library feed sends it again when the file is done.
    #[serde(default)]
    pub writing: bool,
    /// What the clip's own check found about its sound, kept with the clip
    /// (sidecar `clip_meta.json`): a few words for the card ("No mic",
    /// "Mic gap") and the sentence behind them. None = as the user wanted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrimResult {
    pub path: String,
    pub file_name: String,
    pub duration_seconds: f32,
    pub size_bytes: u64,
    pub elapsed_ms: f32,
    /// Stream copy can only cut on key frames; this is where we actually cut.
    pub snapped_start_seconds: f32,
}

pub fn scan_directory(dir: &Path, with_thumbnails: bool) -> RResult<Vec<ClipMetadata>> {
    scan_directory_impl(dir, with_thumbnails, &ProbeCache::path())
}

/// The save folder plus the extra library folders, as one list (newest
/// first). Missing extra folders (an unplugged drive) are skipped, never
/// created; a clip reachable from two roots is listed once.
pub fn scan_library(
    save_dir: &Path,
    extra: &[std::path::PathBuf],
    with_thumbnails: bool,
) -> RResult<Vec<ClipMetadata>> {
    scan_library_impl(save_dir, extra, with_thumbnails, &ProbeCache::path())
}

fn scan_library_impl(
    save_dir: &Path,
    extra: &[std::path::PathBuf],
    with_thumbnails: bool,
    cache_path: &Path,
) -> RResult<Vec<ClipMetadata>> {
    let mut cache = ProbeCache::load_from(cache_path);
    let (clips, dirty) = scan_library_with(save_dir, extra, with_thumbnails, &mut cache)?;
    if dirty {
        cache.save_to(cache_path);
    }
    Ok(clips)
}

/// The library scan with a probe cache the caller keeps (the live library
/// feed holds it in memory). Returns the clips (newest first) and whether the
/// cache changed.
pub(crate) fn scan_library_with(
    save_dir: &Path,
    extra: &[std::path::PathBuf],
    with_thumbnails: bool,
    cache: &mut ProbeCache,
) -> RResult<(Vec<ClipMetadata>, bool)> {
    if !save_dir.exists() {
        std::fs::create_dir_all(save_dir)?;
    }
    let mut clips = Vec::new();
    let mut dirty = false;
    let mut seen = std::collections::HashSet::new();
    scan_into(save_dir, save_dir, 0, with_thumbnails, &mut clips, cache, &mut seen, &mut dirty)?;
    let mut listed: std::collections::HashSet<String> =
        clips.iter().map(|c| c.path.to_lowercase()).collect();
    for root in extra {
        if !root.is_dir() {
            continue;
        }
        let mut found = Vec::new();
        if let Err(e) =
            scan_into(root, root, 0, with_thumbnails, &mut found, cache, &mut seen, &mut dirty)
        {
            log::warn!("[lastshot] could not scan {}: {e}", root.display());
            continue;
        }
        let label = root.to_string_lossy().to_string();
        for mut c in found {
            if listed.insert(c.path.to_lowercase()) {
                c.folder = Some(label.clone());
                clips.push(c);
            }
        }
    }
    // Only prune cache entries whose file is really gone, so an unplugged
    // drive does not throw away its probe results.
    let before = cache.entries.len();
    cache
        .entries
        .retain(|k, _| seen.contains(k) || Path::new(k).exists());
    if cache.entries.len() != before {
        dirty = true;
    }
    clips.sort_by(|a, b| b.created_unix_ms.cmp(&a.created_unix_ms));
    Ok((clips, dirty))
}

/// Shared scan core with an injectable cache file path: `scan_directory` uses
/// the default AppData location, while the unit tests point it at a temp file
/// so the real machine's cache is never touched.
fn scan_directory_impl(
    dir: &Path,
    with_thumbnails: bool,
    cache_path: &Path,
) -> RResult<Vec<ClipMetadata>> {
    if !dir.exists() {
        std::fs::create_dir_all(dir)?;
        return Ok(Vec::new());
    }
    let mut cache = ProbeCache::load_from(cache_path);
    let mut clips = Vec::new();
    let mut dirty = false;
    let mut seen = std::collections::HashSet::new();
    scan_into(dir, dir, 0, with_thumbnails, &mut clips, &mut cache, &mut seen, &mut dirty)?;
    // Drop cache entries for clips that no longer exist (deleted or moved) so
    // the cache file never grows without bound across hundreds of sessions.
    let before = cache.entries.len();
    cache.entries.retain(|k, _| seen.contains(k));
    if cache.entries.len() != before {
        dirty = true;
    }
    if dirty {
        cache.save_to(cache_path);
    }
    clips.sort_by(|a, b| b.created_unix_ms.cmp(&a.created_unix_ms));
    Ok(clips)
}

/// How many folder levels under a library root hold clips: the root, its
/// per-game folders and what a recording name template can add ({game}/{year}/{month}/{day}). The Folders list (`library_dirs`) shows the
/// same depth, so a folder that is listed never hides its clips from All
/// clips, Recent, Starred and Home.
pub const SCAN_DEPTH: u32 = 5;

/// File kinds the library lists as clips.
pub fn is_clip_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "mp4" | "mkv" | "mov"))
        .unwrap_or(false)
}

/// Files our own recorder or exporter has open right now. A copy, drag or
/// share of one of them waits ("still being saved"), whatever the folder
/// watcher has noticed yet; nothing else ever blocks a clip.
static OWN_OUTPUTS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

fn own_key(path: &Path) -> String {
    path.to_string_lossy().replace('/', "\\").to_lowercase()
}

/// Held while one of our writers has its file open (released on drop, also on
/// an error return or a panic).
pub struct OwnOutput(String);

impl OwnOutput {
    pub fn new(path: &Path) -> Self {
        let k = own_key(path);
        OWN_OUTPUTS.lock().unwrap_or_else(|e| e.into_inner()).push(k.clone());
        OwnOutput(k)
    }
}

impl Drop for OwnOutput {
    fn drop(&mut self) {
        let mut v = OWN_OUTPUTS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = v.iter().position(|x| *x == self.0) {
            v.swap_remove(i);
        }
    }
}

/// Our own recorder or exporter has this file open.
pub fn is_own_output(path: &Path) -> bool {
    let k = own_key(path);
    OWN_OUTPUTS.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|x| *x == k)
}

/// Whether another program (or our recorder) has `path` open for writing,
/// so it is still being made. Cheap: one open that only shares reading.
#[cfg(windows)]
pub fn being_written(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 1;
    match std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(path) {
        Ok(_) => false,
        Err(e) => e.raw_os_error() == Some(32),
    }
}

#[cfg(not(windows))]
pub fn being_written(_path: &Path) -> bool {
    false
}

/// Recursive scan (`SCAN_DEPTH` levels). `game` is derived from the folder
/// name relative to the output root, so clips saved by the per-game
/// organisation keep their tag across restarts without any sidecar files.
#[allow(clippy::too_many_arguments)]
fn scan_into(
    root: &Path,
    dir: &Path,
    depth: u32,
    with_thumbnails: bool,
    out: &mut Vec<ClipMetadata>,
    cache: &mut ProbeCache,
    seen: &mut std::collections::HashSet<String>,
    dirty: &mut bool,
) -> RResult<()> {
    for entry in std::fs::read_dir(dir)? {
        let Ok(entry) = entry else { continue };
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else { continue };
        if file_type.is_dir() {
            if depth < SCAN_DEPTH {
                // A folder that cannot be read (no permission) skips only itself.
                let _ = scan_into(root, &path, depth + 1, with_thumbnails, out, cache, seen, dirty);
            }
            continue;
        }
        if !file_type.is_file() || !is_clip_file(&path) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        // An output a running share or export has reserved is not a clip yet.
        if super::shrink::is_pending_output(&path) {
            continue;
        }
        seen.insert(path.to_string_lossy().to_string());
        let mut clip = clip_entry(root, &path, &meta, cache, dirty, None);
        if with_thumbnails && !clip.writing {
            clip.thumbnail = extract_thumbnail(&path, (clip.duration_seconds * 0.25).clamp(0.2, 8.0)).ok();
        }
        out.push(clip);
    }
    Ok(())
}

/// One clip's library entry from its file: the probe comes from the cache
/// when the size and time are unchanged, from `known` (a clip we just wrote),
/// or from a fresh probe. A file still being written is not probed (its
/// length is unknown until it is done) and is marked `writing`.
pub(crate) fn clip_entry(
    root: &Path,
    path: &Path,
    meta: &std::fs::Metadata,
    cache: &mut ProbeCache,
    dirty: &mut bool,
    known: Option<&ProbeResult>,
) -> ClipMetadata {
    let created_unix_ms = meta
        .created()
        .or_else(|_| meta.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let file_name = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let key = path.to_string_lossy().to_string();
    let mod_ms = modified_ms(meta);
    let size = meta.len();
    let mut writing = false;
    let probe = match cache.entries.get(&key) {
        Some(c) if c.size_bytes == size && c.modified_ms == mod_ms && mod_ms != 0 => c.probe.clone(),
        _ => {
            if let Some(p) = known.filter(|p| p.duration_seconds > 0.0) {
                cache.entries.insert(key.clone(), CachedProbe { size_bytes: size, modified_ms: mod_ms, probe: p.clone() });
                *dirty = true;
                p.clone()
            } else if being_written(path) {
                // Never cache the half-written file's zero length.
                writing = true;
                ProbeResult::default()
            } else {
                let p = probe(path).unwrap_or_default();
                cache.entries.insert(key.clone(), CachedProbe { size_bytes: size, modified_ms: mod_ms, probe: p.clone() });
                *dirty = true;
                p
            }
        }
    };
    ClipMetadata {
        id: format!("{:x}", fnv1a(key.as_bytes()) ^ created_unix_ms as u64),
        path: key,
        title: pretty_title(&file_name),
        game: game_for(root, path, &file_name),
        file_name,
        duration_seconds: probe.duration_seconds,
        size_bytes: size,
        created_unix_ms,
        width: probe.width,
        height: probe.height,
        fps: probe.fps,
        has_audio: probe.has_audio,
        thumbnail: None,
        favorite: false,
        tags: Vec::new(),
        folder: None,
        markers: Vec::new(),
        writing,
        sound_badge: None,
        sound_note: None,
    }
}

/// Per-game tag = the folder name relative to the library root, else the
/// app in the file name (`Roblox 2026-11-16 20-15-03.mp4`).
fn game_for(root: &Path, path: &Path, file_name: &str) -> Option<String> {
    path.parent()
        .and_then(|p| p.strip_prefix(root).ok())
        .and_then(game_in_rel)
        .or_else(|| crate::appname::parse_file_name(file_name).app.filter(|a| a != "Desktop"))
}

/// A folder named like a date or a time (`2026-11-17`, `2026`, `11`, `20-15-03`).
fn date_like(name: &str) -> bool {
    name.chars().any(|c| c.is_ascii_digit()) && name.chars().all(|c| c.is_ascii_digit() || matches!(c, '-' | '_' | '.' | ' '))
}

/// The one game rule: of the folders between the library root and a clip, the
/// first one that is not a date is the game (`Roblox6-11-17` and
/// `2026-11-17\Roblox` are both Roblox); none when there are no such folders.
pub fn game_in_rel(rel: &Path) -> Option<String> {
    rel.components().map(|c| c.as_os_str().to_string_lossy().to_string()).find(|c| !c.is_empty() && !date_like(c))
}

pub fn delete_clip(path: &Path) -> RResult<()> {
    std::fs::remove_file(path)?;
    Ok(())
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x1000_0000_01b3);
    }
    h
}

pub(crate) fn pretty_title(file_name: &str) -> String {
    // New names are already readable: "Roblox 2026-11-16 20-15-03".
    let parsed = crate::appname::parse_file_name(file_name);
    if parsed.app.is_some() && parsed.stamp.is_some() {
        return file_name.rsplit_once('.').map(|(a, _)| a).unwrap_or(file_name).to_string();
    }
    file_name
        .trim_end_matches(".mp4")
        .replace("Lastshot_Recording_", "Recording ")
        .replace("Lastshot_", "Clip ")
        .replace("ClipFlow_", "Clip ")
        .replace('_', " ")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeResult {
    pub duration_seconds: f32,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub has_audio: bool,
}

// ---------------------------------------------------------------------------
// Persistent probe cache
// ---------------------------------------------------------------------------
//
// Probing a clip opens a Media Foundation source reader (tens of ms per file).
// With thousands of clips the gallery scan would take minutes on every launch.
// The cache keyed on (size, mtime) makes rescanning O(files) of stat calls and
// only re-probes clips that actually changed on disk. The file lives in AppData
// next to `clip_meta.json`, never inside the user's clips folder.

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct CachedProbe {
    size_bytes: u64,
    modified_ms: i64,
    probe: ProbeResult,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct ProbeCache {
    entries: std::collections::HashMap<String, CachedProbe>,
}

impl ProbeCache {
    /// The cache file in AppData.
    pub(crate) fn load() -> Self {
        Self::load_from(&Self::path())
    }

    pub(crate) fn save(&self) {
        self.save_to(&Self::path())
    }

    /// Forgets one file (it was deleted or renamed away).
    pub(crate) fn forget(&mut self, path: &str) -> bool {
        self.entries.remove(path).is_some()
    }

    /// A file was renamed or moved: its probe goes with it (same bytes).
    pub(crate) fn rename(&mut self, from: &str, to: &str) -> bool {
        match self.entries.remove(from) {
            Some(e) => {
                self.entries.insert(to.to_string(), e);
                true
            }
            None => false,
        }
    }

    fn path() -> PathBuf {
        crate::paths::app_file("probe_cache.json")
    }

    fn load_from(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    fn save_to(&self, path: &Path) {
        let Ok(json) = serde_json::to_string(self) else {
            return;
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        // Atomic-ish write: a crash mid-write must never leave a truncated
        // cache behind (the next launch would just fall back to re-probing).
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, &json).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

/// Modified-time in ms, or 0 when the FS cannot report it (forces a re-probe,
/// which is always correct, just slower).
fn modified_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Default for ProbeResult {
    fn default() -> Self {
        Self {
            duration_seconds: 0.0,
            width: 0,
            height: 0,
            fps: 0,
            has_audio: false,
        }
    }
}

pub fn suggested_trim_path(source: &Path) -> PathBuf {
    suggested_trim_path_in(source.parent().unwrap_or_else(|| Path::new(".")), source)
}

/// Like `suggested_trim_path`, but in `dir`.
pub fn suggested_trim_path_in(dir: &Path, source: &Path) -> PathBuf {
    let stem = source
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "clip".into());
    let mut candidate = dir.join(format!("{stem}_trim.mp4"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem}_trim{n}.mp4"));
        n += 1;
    }
    candidate
}

// ===========================================================================
//                        WINDOWS IMPLEMENTATION
// ===========================================================================

#[cfg(all(windows, not(feature = "headless-sim")))]
mod imp {
    use super::*;
    use windows::core::PCWSTR;
    use windows::Win32::Media::MediaFoundation::*;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    struct Mf;
    impl Mf {
        fn enter() -> RResult<Self> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)
                    .map_err(|e| RecorderError::Win(e.message().to_string()))?;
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

    fn wide(p: &Path) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        p.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn err(e: windows::core::Error) -> RecorderError {
        RecorderError::Win(format!("{} (0x{:08X})", e.message(), e.code().0 as u32))
    }

    unsafe fn open_reader(path: &Path, compressed: bool) -> RResult<IMFSourceReader> {
        let mut attrs: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut attrs, 4).map_err(err)?;
        let attrs = attrs.ok_or_else(|| RecorderError::Other("reader attrs".into()))?;
        if !compressed {
            attrs
                .SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)
                .map_err(err)?;
        }
        attrs
            .SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)
            .map_err(err)?;
        let w = wide(path);
        MFCreateSourceReaderFromURL(PCWSTR(w.as_ptr()), &attrs).map_err(err)
    }

    pub(super) fn probe(path: &Path) -> RResult<ProbeResult> {
        let _mf = Mf::enter()?;
        unsafe {
            let reader = open_reader(path, true)?;
            let mut out = ProbeResult::default();

            if let Ok(v) = reader.GetPresentationAttribute(
                MF_SOURCE_READER_MEDIASOURCE.0 as u32,
                &MF_PD_DURATION,
            ) {
                if let Ok(hval) = windows::Win32::System::Com::StructuredStorage::PropVariantToInt64(&v) {
                    out.duration_seconds = hval as f32 / HNS_PER_SECOND as f32;
                }
            }

            if let Ok(t) = reader.GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32, 0)
            {
                if let Ok(size) = t.GetUINT64(&MF_MT_FRAME_SIZE) {
                    out.width = (size >> 32) as u32;
                    out.height = (size & 0xFFFF_FFFF) as u32;
                }
                if let Ok(rate) = t.GetUINT64(&MF_MT_FRAME_RATE) {
                    let num = (rate >> 32) as u32;
                    let den = (rate & 0xFFFF_FFFF) as u32;
                    out.fps = if den == 0 { num } else { (num as f64 / den as f64).round() as u32 }; // 30000/1001 is 30, not 29
                }
            }
            out.has_audio = reader
                .GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32, 0)
                .is_ok();
            Ok(out)
        }
    }

    pub(super) fn extract_frame_png(
        path: &Path,
        at_seconds: f32,
        max_width: u32,
    ) -> RResult<String> {
        let _mf = Mf::enter()?;
        unsafe {
            let reader = open_reader(path, false)?;

            reader
                .SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)
                .map_err(err)?;
            reader
                .SetStreamSelection(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32, true)
                .map_err(err)?;

            let rgb = MFCreateMediaType().map_err(err)?;
            rgb.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).map_err(err)?;
            rgb.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32).map_err(err)?;
            reader
                .SetCurrentMediaType(
                    MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                    None,
                    &rgb,
                )
                .map_err(err)?;

            // Seek (key-frame accurate is fine for a thumbnail).
            let pos = (at_seconds as f64 * HNS_PER_SECOND as f64) as i64;
            let var = windows::core::PROPVARIANT::from(pos);
            let _ = reader.SetCurrentPosition(&windows::core::GUID::zeroed(), &var);

            let current = reader
                .GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                .map_err(err)?;
            let size = current.GetUINT64(&MF_MT_FRAME_SIZE).map_err(err)?;
            let w = (size >> 32) as u32;
            let h = (size & 0xFFFF_FFFF) as u32;
            if w == 0 || h == 0 {
                return Err(RecorderError::Other("thumbnail: zero frame size".into()));
            }

            // Pull frames until we get a real one (first reads can be empty).
            let mut sample: Option<IMFSample> = None;
            for _ in 0..24 {
                let mut stream_index = 0u32;
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut s: Option<IMFSample> = None;
                reader
                    .ReadSample(
                        MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                        0,
                        Some(&mut stream_index),
                        Some(&mut flags),
                        Some(&mut ts),
                        Some(&mut s),
                    )
                    .map_err(err)?;
                if (flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32) != 0 {
                    break;
                }
                if s.is_some() {
                    sample = s;
                    break;
                }
            }

            let sample = sample.ok_or_else(|| RecorderError::Other("thumbnail: no frame".into()))?;
            let buffer = sample.ConvertToContiguousBuffer().map_err(err)?;
            let mut ptr: *mut u8 = std::ptr::null_mut();
            let mut len = 0u32;
            buffer.Lock(&mut ptr, None, Some(&mut len)).map_err(err)?;
            let src = std::slice::from_raw_parts(ptr, len as usize);

            // Box-filter downscale (<= max_width px wide; 0 = native size) and
            // swap BGRA ➜ RGB.
            let target_w = if max_width == 0 { w } else { max_width.min(w) };
            let target_h = ((target_w as f32) * h as f32 / w as f32).round().max(1.0) as u32;
            let mut rgb_buf = vec![0u8; (target_w * target_h * 3) as usize];
            let stride = (w * 4) as usize;
            for y in 0..target_h {
                let sy = (y as u64 * h as u64 / target_h as u64) as usize;
                for x in 0..target_w {
                    let sx = (x as u64 * w as u64 / target_w as u64) as usize;
                    let si = sy * stride + sx * 4;
                    if si + 2 < src.len() {
                        let di = ((y * target_w + x) * 3) as usize;
                        rgb_buf[di] = src[si + 2];
                        rgb_buf[di + 1] = src[si + 1];
                        rgb_buf[di + 2] = src[si];
                    }
                }
            }
            let _ = buffer.Unlock();

            let mut png = Vec::new();
            {
                let encoder = image::codecs::png::PngEncoder::new_with_quality(
                    &mut png,
                    image::codecs::png::CompressionType::Fast,
                    image::codecs::png::FilterType::Adaptive,
                );
                image::ImageEncoder::write_image(
                    encoder,
                    &rgb_buf,
                    target_w,
                    target_h,
                    image::ExtendedColorType::Rgb8,
                )
                .map_err(|e| RecorderError::Other(format!("png encode: {e}")))?;
            }

            use base64::Engine;
            Ok(format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&png)
            ))
        }
    }

    /// Key-frame accurate stream copy - no decode, no encode.
    pub(super) fn trim(
        source: &Path,
        dest: &Path,
        start: f32,
        end: f32,
    ) -> RResult<(f32, f32)> {
        let _mf = Mf::enter()?;
        unsafe {
            let reader = open_reader(source, true)?;
            let mut video_stream_idx = None;
            let mut audio_stream_idx = None;
            for i in 0..16 {
                if let Ok(st) = reader.GetNativeMediaType(i, 0) {
                    if let Ok(major) = st.GetGUID(&MF_MT_MAJOR_TYPE) {
                        if major == MFMediaType_Video && video_stream_idx.is_none() {
                            video_stream_idx = Some(i);
                        } else if major == MFMediaType_Audio && audio_stream_idx.is_none() {
                            audio_stream_idx = Some(i);
                        }
                    }
                }
            }
            // The file's first sound track (a clip's mix), not Windows' first stream.
            if audio_stream_idx.is_some() {
                audio_stream_idx = crate::media::mftracks::first_sound(source, &reader).or(audio_stream_idx);
            }
            let video_stream_idx =
                video_stream_idx.ok_or_else(|| RecorderError::Other("no video stream".into()))?;

            reader
                .SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)
                .map_err(err)?;
            reader
                .SetStreamSelection(video_stream_idx, true)
                .map_err(err)?;

            let video_type = reader
                .GetNativeMediaType(video_stream_idx, 0)
                .map_err(err)?;

            let audio_type = if let Some(idx) = audio_stream_idx {
                let _ = reader.SetStreamSelection(idx, true);
                reader.GetNativeMediaType(idx, 0).ok()
            } else {
                None
            };

            // ---- sink ----
            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 4).map_err(err)?;
            let attrs = attrs.ok_or_else(|| RecorderError::Other("sink attrs".into()))?;
            attrs
                .SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4)
                .map_err(err)?;
            let _ = attrs.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1);

            let w = wide(dest);
            let writer =
                MFCreateSinkWriterFromURL(PCWSTR(w.as_ptr()), None, &attrs).map_err(err)?;

            let v_out = writer.AddStream(&video_type).map_err(err)?;
            writer
                .SetInputMediaType(v_out, &video_type, None)
                .map_err(err)?; // identical ⇒ pass-through

            let a_out = match audio_type.as_ref() {
                Some(t) => {
                    let s = writer.AddStream(t).map_err(err)?;
                    writer.SetInputMediaType(s, t, None).map_err(err)?;
                    Some(s)
                }
                None => None,
            };

            writer.BeginWriting().map_err(err)?;

            // ---- seek: MF snaps backwards to the closest key frame ----
            let start_hns = (start.max(0.0) as f64 * HNS_PER_SECOND as f64) as i64;
            let end_hns = (end.max(0.0) as f64 * HNS_PER_SECOND as f64) as i64;
            let var = windows::core::PROPVARIANT::from(start_hns);
            reader
                .SetCurrentPosition(&windows::core::GUID::zeroed(), &var)
                .map_err(err)?;

            let mut base: Option<i64> = None;
            let mut snapped = start;
            let mut last_end = start_hns;

            loop {
                let mut stream_index = 0u32;
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample: Option<IMFSample> = None;
                reader
                    .ReadSample(
                        MF_SOURCE_READER_ANY_STREAM.0 as u32,
                        0,
                        Some(&mut stream_index),
                        Some(&mut flags),
                        Some(&mut ts),
                        Some(&mut sample),
                    )
                    .map_err(err)?;

                if (flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32) != 0 {
                    break;
                }
                let Some(sample) = sample else { continue };
                if ts > end_hns {
                    break;
                }

                if base.is_none() {
                    base = Some(ts);
                    snapped = ts as f32 / HNS_PER_SECOND as f32;
                }
                let rebased = (ts - base.unwrap()).max(0);
                sample.SetSampleTime(rebased).map_err(err)?;
                last_end = ts + sample.GetSampleDuration().unwrap_or(0);

                let target = if stream_index == video_stream_idx {
                    Some(v_out)
                } else if Some(stream_index) == audio_stream_idx {
                    a_out
                } else {
                    None
                };
                if let Some(t) = target {
                    writer.WriteSample(t, &sample).map_err(err)?;
                }
            }

            writer.Finalize().map_err(err)?;
            let duration = (last_end - base.unwrap_or(start_hns)).max(0) as f32
                / HNS_PER_SECOND as f32;
            Ok((duration, snapped))
        }
    }
}

// ===========================================================================
//                          NON-WINDOWS FALLBACK
// ===========================================================================

#[cfg(any(not(windows), feature = "headless-sim"))]
mod imp {
    use super::*;

    pub(super) fn probe(path: &Path) -> RResult<ProbeResult> {
        let len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        Ok(ProbeResult {
            // 12 Mbit/s nominal ⇒ good enough for the simulated pipeline.
            duration_seconds: (len as f32 * 8.0 / 12_000_000.0).max(0.5),
            width: 1920,
            height: 1080,
            fps: 60,
            has_audio: true,
        })
    }

    pub(super) fn extract_frame_png(
        _path: &Path,
        _at: f32,
        _max_width: u32,
    ) -> RResult<String> {
        Err(RecorderError::Other("frame extraction requires Windows".into()))
    }

    /// Cutting a byte fraction of an MP4 gives a file that does not play, so the
    /// simulation build refuses instead of writing a broken clip.
    pub(super) fn trim(_source: &Path, _dest: &Path, _start: f32, _end: f32) -> RResult<(f32, f32)> {
        Err(RecorderError::Other("Trimming a clip requires Windows".into()))
    }
}

// ---------------------------------------------------------------------------
// Public dispatch
// ---------------------------------------------------------------------------

pub fn probe(path: &Path) -> RResult<ProbeResult> {
    let mut r = imp::probe(path)?;
    // The container's own frame rate beats the system reader's (it said 15 for a 30 fps MKV).
    #[cfg(not(feature = "headless-sim"))]
    if let Ok(info) = crate::media::container::probe::read(path) {
        let f = info.fps();
        if (1.0..1000.0).contains(&f) {
            r.fps = f.round() as u32;
        }
        // A fragmented MP4 (no length in its moov): the system reader says 0, the fragments know (the list showed 0:00).
        if !(r.duration_seconds > 0.0) && info.duration > 0.0 {
            r.duration_seconds = info.duration as f32;
        }
    }
    Ok(r)
}

/// Small (~<=400 px) PNG for the gallery cards.
pub fn extract_thumbnail(path: &Path, at_seconds: f32) -> RResult<String> {
    extract_frame_png(path, at_seconds, 400)
}

/// PNG at any requested width (`0` = native resolution). Used by the trimmer's
/// snapshot button.
pub fn extract_frame_png(path: &Path, at_seconds: f32, max_width: u32) -> RResult<String> {
    imp::extract_frame_png(path, at_seconds, max_width)
}

/// A key-frame cut with no re-encode that keeps every sound track (Trim, Split, Save part).
pub fn trim_stream_copy(
    source: &Path,
    dest: &Path,
    start: f32,
    end: f32,
) -> RResult<TrimResult> {
    trim_with(source, dest, start, end, false)
}

/// The cut a share sends: the mix only unless "Keep the tracks when sharing" is on.
pub fn trim_for_share(source: &Path, dest: &Path, start: f32, end: f32) -> RResult<TrimResult> {
    trim_with(source, dest, start, end, !crate::media::audio::share_tracks())
}

/// A whole clip as a share sends it: None when the file itself can go (one sound track, or the
/// tracks are kept); else a copy with the mix only in `dest` (no re-encode) and its size.
pub fn share_whole(source: &Path, dest: &Path) -> RResult<Option<u64>> {
    if crate::media::audio::share_tracks() || crate::media::container::remux::sound_tracks(source) < 2 {
        return Ok(None);
    }
    crate::media::container::remux::remux_pick(source, dest, Some(0), &mut |_| {}).map_err(|e| RecorderError::Io(e.to_string()))?;
    Ok(Some(std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0)))
}

/// A key-frame cut; a file with several sound tracks (a clip with separate tracks) is cut by
/// Lastshot's own MP4 code, which keeps them all (or only the mix) with their names.
pub fn trim_with(source: &Path, dest: &Path, start: f32, end: f32, mix_only: bool) -> RResult<TrimResult> {
    if end <= start {
        return Err(RecorderError::Other(
            "trim end must be greater than trim start".into(),
        ));
    }
    if !source.exists() {
        return Err(RecorderError::Io(format!(
            "source clip not found: {}",
            source.display()
        )));
    }
    let t0 = std::time::Instant::now();
    let (duration, snapped) = if crate::media::container::remux::sound_tracks(source) >= 2 {
        let (d, s) = crate::media::container::remux::cut(source, dest, start as f64, end as f64, mix_only).map_err(|e| RecorderError::Io(e.to_string()))?;
        (d as f32, s as f32)
    } else {
        imp::trim(source, dest, start, end)?
    };
    let size_bytes = std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);

    Ok(TrimResult {
        path: dest.to_string_lossy().to_string(),
        file_name: dest
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        duration_seconds: duration,
        size_bytes,
        elapsed_ms: t0.elapsed().as_secs_f32() * 1000.0,
        snapped_start_seconds: snapped,
    })
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::{scan_directory_impl, suggested_trim_path, ProbeCache};

    /// A recording cut off before its end (fragments, no length in the moov): the list showed 0:00 for it.
    #[cfg(windows)]
    #[test]
    fn a_fragmented_file_has_its_length() {
        use crate::media::container::mp4::tests::{tmp, write_av};
        use crate::media::container::mp4::Mode;
        let p = tmp("library-frag-length.mp4");
        let mut w = write_av(&p, Mode::Hybrid, 3, true);
        w.flush().unwrap();
        drop(w);
        let r = super::probe(&p).expect("probed");
        let _ = std::fs::remove_file(&p);
        assert!((r.duration_seconds - 3.0).abs() < 0.2, "length {}", r.duration_seconds);
    }

    #[test]
    fn titles_for_old_and_new_names() {
        use super::pretty_title;
        assert_eq!(pretty_title("Roblox 2026-11-16 20-15-03.mp4"), "Roblox 2026-11-16 20-15-03");
        assert_eq!(pretty_title("Roblox Recording 2026-11-16 20-15-03_2.mp4"), "Roblox Recording 2026-11-16 20-15-03_2");
        assert_eq!(pretty_title("Lastshot_2026-11-16_20-15-03.mp4"), "Clip 2026-11-16 20-15-03");
        assert_eq!(pretty_title("Lastshot_Recording_2026-11-16_20-15-03.mp4"), "Recording 2026-11-16 20-15-03");
        assert_eq!(pretty_title("my_clip.mp4"), "my clip");
    }

    /// Unique temp dir per test process so parallel runs never collide.
    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lastshot-lib-test-{}-{tag}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn suggests_basename_trim_mp4_when_free() {
        let dir = temp_dir("free");
        let src = dir.join("clutch.mp4");
        std::fs::write(&src, b"x").unwrap();
        let got = suggested_trim_path(&src);
        assert_eq!(got, dir.join("clutch_trim.mp4"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn never_reuses_an_existing_trim_file() {
        let dir = temp_dir("collision");
        let src = dir.join("clutch.mp4");
        std::fs::write(&src, b"x").unwrap();

        // Simulate an existing trim from a previous edit.
        std::fs::write(dir.join("clutch_trim.mp4"), b"x").unwrap();
        assert_eq!(
            suggested_trim_path(&src),
            dir.join("clutch_trim2.mp4")
        );

        // Both slots taken -> keeps bumping.
        std::fs::write(dir.join("clutch_trim2.mp4"), b"x").unwrap();
        assert_eq!(
            suggested_trim_path(&src),
            dir.join("clutch_trim3.mp4")
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn split_halves_get_distinct_names() {
        // The split flow calls suggested_trim_path twice back-to-back; the
        // first result existing on disk must force the second to differ, so
        // part A can never overwrite part B.
        let dir = temp_dir("split");
        let src = dir.join("match.mp4");
        std::fs::write(&src, b"x").unwrap();

        let part_a = suggested_trim_path(&src);
        std::fs::write(&part_a, b"x").unwrap(); // part A lands on disk
        let part_b = suggested_trim_path(&src);
        assert_ne!(part_a, part_b);
        assert_eq!(part_a, dir.join("match_trim.mp4"));
        assert_eq!(part_b, dir.join("match_trim2.mp4"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn handles_sources_without_parent_or_stem() {
        // A bare relative file name still gets a sane sibling path.
        let got = suggested_trim_path(Path::new("bare.mp4"));
        assert_eq!(got, PathBuf::from("bare_trim.mp4"));
    }

    // ------------------------------------------------------------- probe cache
    // The cache tests exercise the full scan against real temp files with an
    // injected cache path. The video bytes are garbage on purpose: the cache
    // keys on (size, mtime) and a probe failure just yields default metadata,
    // so the hit/miss/prune/atomic-save mechanics are what is under test.
    // The `mod_ms == 0` re-probe branch (filesystems that cannot report an
    // mtime) is deliberately not tested — it is impossible to force
    // `modified()` to fail on a real file.

    fn write_fake_clip(dir: &Path, name: &str, bytes: usize) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, vec![0u8; bytes]).unwrap();
        p
    }

    fn cache_path(dir: &Path) -> PathBuf {
        dir.join("probe_cache.json")
    }

    fn key_of(path: &Path) -> String {
        path.to_string_lossy().to_string()
    }

    #[test]
    fn cache_miss_writes_and_persists_entries() {
        let dir = temp_dir("miss");
        write_fake_clip(&dir, "a.mp4", 1000);
        write_fake_clip(&dir, "b.mp4", 2000);

        let clips = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();
        assert_eq!(clips.len(), 2);

        // Every clip was probed (miss) and the cache was persisted for reuse.
        let cache = ProbeCache::load_from(&cache_path(&dir));
        assert_eq!(cache.entries.len(), 2);
        assert!(cache.entries.contains_key(&key_of(&dir.join("a.mp4"))));
        assert!(cache.entries.contains_key(&key_of(&dir.join("b.mp4"))));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unchanged_scan_hits_cache_without_rewriting_it() {
        let dir = temp_dir("hit");
        write_fake_clip(&dir, "a.mp4", 1000);
        let _ = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();

        let before = std::fs::metadata(cache_path(&dir))
            .unwrap()
            .modified()
            .unwrap();
        let clips = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();
        let after = std::fs::metadata(cache_path(&dir))
            .unwrap()
            .modified()
            .unwrap();

        assert_eq!(clips.len(), 1);
        // Full hit -> nothing dirty -> the cache file is not rewritten.
        // (mtime comparison assumes NTFS-class granularity, i.e. the Windows
        // target; on a coarse-granularity FS a rewrite within the same window
        // would false-pass, so this is a proxy for "file untouched".)
        assert_eq!(before, after);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn changed_file_reprobes_and_updates_its_entry() {
        let dir = temp_dir("reprobe");
        let p = write_fake_clip(&dir, "a.mp4", 1000);
        let _ = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();

        // Grow the file -> (size, mtime) mismatch -> cache miss -> re-probe
        // and persist the fresh entry.
        std::fs::write(&p, vec![0u8; 5000]).unwrap();
        let clips = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();
        assert_eq!(clips.len(), 1);
        // Mirrors the real file size only (comes from `meta.len()`, not the
        // cache) — the cache assertion below is the one that proves the
        // re-probe happened and the stale entry was replaced.
        assert_eq!(clips[0].size_bytes, 5000);

        let cache = ProbeCache::load_from(&cache_path(&dir));
        assert_eq!(cache.entries[&key_of(&p)].size_bytes, 5000);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn deleted_clips_are_pruned_from_the_cache() {
        let dir = temp_dir("prune");
        write_fake_clip(&dir, "keep.mp4", 1000);
        let gone = write_fake_clip(&dir, "gone.mp4", 2000);
        let _ = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();
        assert!(ProbeCache::load_from(&cache_path(&dir))
            .entries
            .contains_key(&key_of(&gone)));

        std::fs::remove_file(&gone).unwrap();
        let clips = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();
        assert_eq!(clips.len(), 1);
        assert!(!ProbeCache::load_from(&cache_path(&dir))
            .entries
            .contains_key(&key_of(&gone)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn save_is_atomic_and_leaves_no_temp_file() {
        let dir = temp_dir("atomic");
        write_fake_clip(&dir, "a.mp4", 1000);
        let _ = scan_directory_impl(&dir, false, &cache_path(&dir)).unwrap();

        let cp = cache_path(&dir);
        assert!(cp.exists());
        // The rename path is the atomic one: no .tmp may be left behind.
        assert!(!cp.with_extension("json.tmp").exists());
        // And what was saved round-trips back into the same entries.
        let cache = ProbeCache::load_from(&cp);
        assert_eq!(cache.entries.len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod game_rule_tests {
    use super::*;

    #[test]
    fn the_game_is_the_first_folder_that_is_not_a_date() {
        assert_eq!(game_in_rel(Path::new("Roblox")).as_deref(), Some("Roblox"));
        assert_eq!(game_in_rel(Path::new("Roblox/2026-11-17")).as_deref(), Some("Roblox"));
        assert_eq!(game_in_rel(Path::new("2026-11-17/Roblox")).as_deref(), Some("Roblox"));
        assert_eq!(game_in_rel(Path::new("Valorant/2026/11/17")).as_deref(), Some("Valorant"));
        assert_eq!(game_in_rel(Path::new("2026-11-17")), None);
        assert_eq!(game_in_rel(Path::new("")), None);
    }
}
