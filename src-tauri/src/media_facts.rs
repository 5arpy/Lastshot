//! Facts the Files+View lists show for any file, read cheaply from its header:
//! the length of a video or song and the size of a picture or video, plus the
//! file's own created time. A few KB per file (MP4/MOV moov header, the first
//! 512 KB of an MKV/WebM, a WAV/FLAC/MP3 header, a picture header); nothing is
//! decoded. Unknown formats just have no length (the viewer measures it on play).

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

#[derive(serde::Serialize, Debug, Default, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Facts {
    pub path: String,
    /// Seconds, when the header says.
    pub length: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// The file's created time (ms since 1970), for a "Created" column.
    pub created_ms: Option<i64>,
}

// Every index below is checked: a damaged or crafted file must never panic
// (release builds abort on a panic, which would close the app).
fn at<const N: usize>(b: &[u8], i: usize) -> Option<[u8; N]> {
    b.get(i..i.checked_add(N)?)?.try_into().ok()
}
fn be32(b: &[u8], i: usize) -> Option<u32> {
    at::<4>(b, i).map(u32::from_be_bytes)
}
fn be64(b: &[u8], i: usize) -> Option<u64> {
    at::<8>(b, i).map(u64::from_be_bytes)
}
fn le16(b: &[u8], i: usize) -> Option<u32> {
    at::<2>(b, i).map(|x| u16::from_le_bytes(x) as u32)
}
fn le32(b: &[u8], i: usize) -> Option<u32> {
    at::<4>(b, i).map(u32::from_le_bytes)
}

// ------------------------------------------------------------------ MP4 / MOV

/// One box header at `i` of `b` (`rest` bytes left from `i`): (type, header length, box size).
fn box_head(h: &[u8], rest: u64) -> Option<([u8; 4], u64, u64)> {
    let small = be32(h, 0)?;
    let kind = at::<4>(h, 4)?;
    let (head, size) = match small {
        1 => (16u64, be64(h, 8)?),
        0 => (8, rest),
        s => (8, s as u64),
    };
    // A box shorter than its header or longer than what is left: the walk stops there.
    (size >= head && size <= rest).then_some((kind, head, size))
}

/// Children of an MP4 box body: (type, body).
fn boxes(b: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < b.len() && out.len() < 4096 {
        let rest = (b.len() - i) as u64;
        let Some((kind, head, size)) = box_head(&b[i..], rest) else { break };
        // size <= rest <= b.len() - i, so both ends are in the slice.
        let (s, e) = (i + head as usize, i + size as usize);
        out.push((kind, &b[s..e]));
        i = e;
    }
    out
}

fn parse_mvhd(body: &[u8], f: &mut Facts) {
    let v = body.first().copied().unwrap_or(0);
    let (ts, dur) = if v == 1 { (be32(body, 20), be64(body, 24)) } else { (be32(body, 12), be32(body, 16).map(u64::from)) };
    if let (Some(ts), Some(d)) = (ts, dur) {
        if ts > 0 && d > 0 && d != u32::MAX as u64 && d != u64::MAX {
            f.length = Some(d as f64 / ts as f64);
        }
    }
}
fn parse_tkhd(tk: &[u8], f: &mut Facts) {
    let off = if tk.first() == Some(&1) { 88 } else { 76 };
    let (w, h) = (be32(tk, off).unwrap_or(0) >> 16, be32(tk, off + 4).unwrap_or(0) >> 16);
    if w > 0 && h > 0 && f.width.is_none() {
        f.width = Some(w);
        f.height = Some(h);
    }
}

/// Length (mvhd) and the first video track's size (tkhd) from a moov body.
pub fn parse_moov(moov: &[u8], f: &mut Facts) {
    for (kind, body) in boxes(moov) {
        match &kind {
            b"mvhd" => parse_mvhd(body, f),
            b"trak" if f.width.is_none() => {
                for (k, tk) in boxes(body) {
                    if &k == b"tkhd" {
                        parse_tkhd(tk, f);
                    }
                }
            }
            _ => {}
        }
    }
}

/// Reads up to `buf.len()` bytes (a short file gives fewer).
fn read_some(file: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match file.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

/// The child boxes of `from..to` by seeking: (type, body start, body end). Only headers are read.
fn child_boxes(file: &mut File, from: u64, to: u64, max: usize) -> std::io::Result<Vec<([u8; 4], u64, u64)>> {
    let mut out = Vec::new();
    let mut pos = from;
    while out.len() < max {
        match pos.checked_add(8) {
            Some(e) if e <= to => {}
            _ => break,
        }
        file.seek(SeekFrom::Start(pos))?;
        let mut h = [0u8; 16];
        let n = read_some(file, &mut h)?;
        if n < 8 {
            break;
        }
        let Some((kind, head, size)) = box_head(&h[..n], to - pos) else { break };
        out.push((kind, pos + head, pos + size));
        pos += size; // size <= to - pos: no overflow
    }
    Ok(out)
}

/// Reads at most `cap` bytes of `start..end`.
fn read_range(file: &mut File, start: u64, end: u64, cap: usize) -> std::io::Result<Vec<u8>> {
    let n = end.saturating_sub(start).min(cap as u64) as usize;
    let mut buf = vec![0u8; n];
    file.seek(SeekFrom::Start(start))?;
    let got = read_some(file, &mut buf)?;
    buf.truncate(got);
    Ok(buf)
}

/// MP4 / MOV: walks the boxes by seeking (mdat can be gigabytes; a long
/// recording's moov holds megabytes of tables) and reads only the mvhd and
/// tkhd bodies, a few hundred bytes.
fn read_mp4(file: &mut File, len: u64, f: &mut Facts) -> std::io::Result<()> {
    for (kind, s, e) in child_boxes(file, 0, len, 64)? {
        if &kind != b"moov" {
            continue;
        }
        for (k, ms, me) in child_boxes(file, s, e, 256)? {
            match &k {
                b"mvhd" => parse_mvhd(&read_range(file, ms, me, 256)?, f),
                b"trak" if f.width.is_none() => {
                    for (tk, ts, te) in child_boxes(file, ms, me, 64)? {
                        if &tk == b"tkhd" {
                            parse_tkhd(&read_range(file, ts, te, 256)?, f);
                        }
                    }
                }
                _ => {}
            }
        }
        break;
    }
    Ok(())
}

// ------------------------------------------------------------------ Matroska / WebM

/// An EBML id (marker kept) at `i`: (id, bytes used).
fn ebml_id(b: &[u8], i: usize) -> Option<(u32, usize)> {
    let first = *b.get(i)?;
    let n = first.leading_zeros() as usize + 1;
    if n > 4 {
        return None;
    }
    let x = b.get(i..i.checked_add(n)?)?;
    Some((x.iter().fold(0u32, |a, &c| (a << 8) | c as u32), n))
}
/// An EBML size (marker removed) at `i`: (size or None for "unknown", bytes used).
fn ebml_size(b: &[u8], i: usize) -> Option<(Option<u64>, usize)> {
    let first = *b.get(i)?;
    let n = first.leading_zeros() as usize + 1;
    if n > 8 {
        return None;
    }
    let x = b.get(i..i.checked_add(n)?)?;
    let mut v = (first as u64) & ((1u64 << (8 - n)) - 1);
    let mut all_ones = v == (1u64 << (8 - n)) - 1;
    for &c in &x[1..] {
        v = (v << 8) | c as u64;
        all_ones &= c == 0xFF;
    }
    Some((if all_ones { None } else { Some(v) }, n))
}
fn ebml_uint(b: &[u8]) -> u64 {
    // At most 8 bytes count (a longer "integer" is damage).
    b.iter().rev().take(8).rev().fold(0, |a, &c| (a << 8) | c as u64)
}

/// Walks EBML elements in `b[from..to]`; `visit(id, body_start, body_end)` returns true to go inside.
fn ebml_walk(b: &[u8], from: usize, to: usize, depth: u32, visit: &mut dyn FnMut(u32, usize, usize) -> bool) {
    let to = to.min(b.len());
    let mut i = from;
    let mut steps = 0u32;
    while i < to && steps < 100_000 {
        steps += 1;
        let Some((id, n)) = ebml_id(b, i) else { return };
        let Some((size, m)) = ebml_size(b, i + n) else { return };
        let start = i + n + m;
        if start > to {
            return;
        }
        let end = size.map(|s| (start as u64).saturating_add(s).min(to as u64) as usize).unwrap_or(to);
        if visit(id, start, end) && depth < 6 {
            ebml_walk(b, start, end, depth + 1, visit);
        }
        if size.is_none() {
            // An element of unknown size (a live Segment or Cluster) runs to the end.
            if !matches!(id, 0x18538067) {
                return;
            }
        }
        i = end;
    }
}

pub fn parse_mkv(b: &[u8], f: &mut Facts) {
    let mut scale = 1_000_000u64;
    let mut dur: Option<f64> = None;
    let mut stop = false;
    ebml_walk(b, 0, b.len(), 0, &mut |id, s, e| {
        if stop {
            return false;
        }
        match id {
            0x18538067 | 0x1549A966 | 0x1654AE6B | 0xAE | 0xE0 => true, // Segment, Info, Tracks, TrackEntry, Video
            0x2AD7B1 => {
                scale = ebml_uint(&b[s..e]).max(1);
                false
            }
            0x4489 => {
                let x = &b[s..e];
                dur = match x.len() {
                    4 => Some(f32::from_be_bytes([x[0], x[1], x[2], x[3]]) as f64),
                    8 => Some(f64::from_be_bytes([x[0], x[1], x[2], x[3], x[4], x[5], x[6], x[7]])),
                    _ => None,
                };
                false
            }
            0xB0 if f.width.is_none() => {
                f.width = Some(ebml_uint(&b[s..e]) as u32);
                false
            }
            0xBA if f.height.is_none() => {
                f.height = Some(ebml_uint(&b[s..e]) as u32);
                false
            }
            0x1F43B675 => {
                stop = true; // the first Cluster: the header is over
                false
            }
            _ => false,
        }
    });
    if let Some(d) = dur {
        let secs = d * scale as f64 / 1e9;
        if secs.is_finite() && secs > 0.0 {
            f.length = Some(secs);
        }
    }
}

// ------------------------------------------------------------------ sound

pub fn parse_wav(b: &[u8], len: u64, f: &mut Facts) {
    if b.get(0..4) != Some(b"RIFF") || b.get(8..12) != Some(b"WAVE") {
        return;
    }
    let mut i = 12;
    let mut rate = 0u32;
    while i + 8 <= b.len() {
        let size = le32(b, i + 4).unwrap_or(0) as usize;
        match &b[i..i + 4] {
            b"fmt " => rate = le32(b, i + 16).unwrap_or(0),
            b"data" => {
                if rate > 0 {
                    // A "data" size of 0 or past the end (a cut recording): what is there.
                    let data = if size == 0 || (i as u64 + 8 + size as u64) > len { len.saturating_sub(i as u64 + 8) } else { size as u64 };
                    f.length = Some(data as f64 / rate as f64);
                }
                return;
            }
            _ => {}
        }
        match i.checked_add(8).and_then(|x| x.checked_add(size)).and_then(|x| x.checked_add(size & 1)) {
            Some(n) => i = n,
            None => return,
        }
    }
}

pub fn parse_flac(b: &[u8], f: &mut Facts) {
    if b.get(0..4) != Some(b"fLaC") || b.get(4).map(|t| t & 0x7F) != Some(0) {
        return;
    }
    let s = 8; // STREAMINFO body
    let Some(x) = b.get(s..s + 18) else { return };
    let rate = ((x[10] as u32) << 12) | ((x[11] as u32) << 4) | ((x[12] as u32) >> 4);
    let total = (((x[13] & 0x0F) as u64) << 32) | be32(x, 14).unwrap_or(0) as u64;
    if rate > 0 && total > 0 {
        f.length = Some(total as f64 / rate as f64);
    }
}

pub fn parse_mp3(b: &[u8], len: u64, f: &mut Facts) {
    let mut i = 0usize;
    if b.get(0..3) == Some(b"ID3") && b.len() > 10 {
        let sz = b[6..10].iter().fold(0usize, |a, &c| (a << 7) | (c & 0x7F) as usize);
        i = 10 + sz;
    }
    // The first frame header (sync 11 bits).
    while i + 4 <= b.len() && !(b[i] == 0xFF && b[i + 1] & 0xE0 == 0xE0) {
        i += 1;
        if i > 64 * 1024 {
            return;
        }
    }
    let Some(h) = b.get(i..i + 4) else { return };
    let ver = (h[1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    let layer = (h[1] >> 1) & 3; // 1 = layer III
    let br_i = (h[2] >> 4) as usize;
    let sr_i = ((h[2] >> 2) & 3) as usize;
    if layer != 1 || br_i == 0 || br_i == 15 || sr_i == 3 || ver == 1 {
        return;
    }
    const BR1: [u32; 15] = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    const BR2: [u32; 15] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
    const SR: [u32; 3] = [44100, 48000, 32000];
    let sr = SR[sr_i] >> if ver == 3 { 0 } else if ver == 2 { 1 } else { 2 };
    let kbps = if ver == 3 { BR1[br_i] } else { BR2[br_i] };
    let spf = if ver == 3 { 1152 } else { 576 };
    // A Xing / Info header (VBR) says how many frames there are.
    let mono = (h[3] >> 6) == 3;
    let side = if ver == 3 { if mono { 17 } else { 32 } } else if mono { 9 } else { 17 };
    let x = i + 4 + side;
    if matches!(b.get(x..x + 4), Some(b"Xing") | Some(b"Info")) && b.get(x + 7).map(|fl| fl & 1) == Some(1) {
        if let Some(frames) = be32(b, x + 8) {
            f.length = Some(frames as f64 * spf as f64 / sr as f64);
            return;
        }
    }
    if kbps > 0 {
        f.length = Some((len.saturating_sub(i as u64)) as f64 * 8.0 / (kbps as f64 * 1000.0));
    }
}

// ------------------------------------------------------------------ pictures

pub fn parse_picture(b: &[u8], f: &mut Facts) {
    let set = |f: &mut Facts, w: u32, h: u32| {
        if w > 0 && h > 0 {
            f.width = Some(w);
            f.height = Some(h);
        }
    };
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        set(f, be32(b, 16).unwrap_or(0), be32(b, 20).unwrap_or(0));
    } else if b.starts_with(b"GIF8") {
        set(f, le16(b, 6).unwrap_or(0), le16(b, 8).unwrap_or(0));
    } else if b.starts_with(b"BM") {
        set(f, le32(b, 18).unwrap_or(0), (le32(b, 22).unwrap_or(0) as i32).unsigned_abs());
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        match b.get(12..16) {
            Some(b"VP8X") => {
                let w = 1 + (b.get(24..27).map(|x| x[0] as u32 | (x[1] as u32) << 8 | (x[2] as u32) << 16).unwrap_or(0));
                let h = 1 + (b.get(27..30).map(|x| x[0] as u32 | (x[1] as u32) << 8 | (x[2] as u32) << 16).unwrap_or(0));
                set(f, w, h);
            }
            Some(b"VP8 ") => set(f, le16(b, 26).unwrap_or(0) & 0x3FFF, le16(b, 28).unwrap_or(0) & 0x3FFF),
            Some(b"VP8L") => {
                if let Some(x) = b.get(21..25) {
                    let v = u32::from_le_bytes([x[0], x[1], x[2], x[3]]);
                    set(f, (v & 0x3FFF) + 1, ((v >> 14) & 0x3FFF) + 1);
                }
            }
            _ => {}
        }
    } else if b.starts_with(&[0xFF, 0xD8]) {
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xFF {
                i += 1;
                continue;
            }
            let m = b[i + 1];
            if m == 0xD8 || m == 0x01 || (0xD0..=0xD7).contains(&m) || m == 0xFF {
                i += if m == 0xFF { 1 } else { 2 };
                continue;
            }
            let seg = ((b[i + 2] as usize) << 8) | b[i + 3] as usize;
            if (0xC0..=0xCF).contains(&m) && !matches!(m, 0xC4 | 0xC8 | 0xCC) {
                let h = ((b[i + 5] as u32) << 8) | b[i + 6] as u32;
                let w = ((b[i + 7] as u32) << 8) | b[i + 8] as u32;
                set(f, w, h);
                return;
            }
            i += 2 + seg;
        }
    }
}

// ------------------------------------------------------------------ the reader

fn ext(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// Everything this module knows about one file (an unreadable file gives just the path).
/// Cloud placeholders (OneDrive Files On-Demand and the like) and offline
/// files: reading their header would download them, so they are left alone
/// (File Explorer does the same).
const OFFLINE: u32 = 0x1000; // FILE_ATTRIBUTE_OFFLINE
const RECALL_ON_OPEN: u32 = 0x40000; // FILE_ATTRIBUTE_RECALL_ON_OPEN
const RECALL_ON_DATA_ACCESS: u32 = 0x400000; // FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
pub fn is_placeholder(attrs: u32) -> bool {
    attrs & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0
}

pub fn facts_of(path: &str) -> Facts {
    let mut f = Facts { path: path.to_string(), ..Default::default() };
    let p = Path::new(path);
    // The attributes first (no download, no open): placeholders keep only their dates.
    let Ok(meta) = std::fs::metadata(p) else { return f };
    if meta.is_dir() {
        return f;
    }
    f.created_ms = meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if is_placeholder(meta.file_attributes()) {
            return f;
        }
    }
    let Ok(mut file) = File::open(p) else { return f };
    let len = meta.len();
    let e = ext(p);
    let head = |file: &mut File, n: usize| -> Vec<u8> {
        let mut b = vec![0u8; (n as u64).min(len) as usize];
        let got = read_some(file, &mut b).unwrap_or(0);
        b.truncate(got);
        b
    };
    match e.as_str() {
        "mp4" | "m4v" | "mov" | "m4a" | "3gp" => {
            let _ = read_mp4(&mut file, len, &mut f);
            // A fragmented MP4 (a recording cut off, a streaming download): its moov has no length; the fragments'
            // headers have it (read once and kept, the player uses the same table). The list showed no length.
            if f.length.is_none() {
                if let Some(s) = crate::media::container::fragindex::cached(p).and_then(|ix| ix.video_seconds()).filter(|s| *s > 0.0) {
                    f.length = Some(s);
                }
            }
        }
        "mkv" | "webm" | "mka" => parse_mkv(&head(&mut file, 512 * 1024), &mut f),
        "wav" => parse_wav(&head(&mut file, 64 * 1024), len, &mut f),
        "flac" => parse_flac(&head(&mut file, 64), &mut f),
        "mp3" => {
            // A big ID3 tag (cover art) comes first: skip it and read from the first frame.
            let tag = head(&mut file, 10);
            let skip = if tag.get(0..3) == Some(b"ID3") && tag.len() == 10 { 10 + tag[6..10].iter().fold(0u64, |a, &c| (a << 7) | (c & 0x7F) as u64) } else { 0 };
            if skip < len {
                if let Ok(b) = read_range(&mut file, skip, len, 128 * 1024) {
                    parse_mp3(&b, len - skip, &mut f);
                }
            }
        }
        "png" | "gif" | "bmp" | "webp" | "jpg" | "jpeg" | "jfif" => parse_picture(&head(&mut file, 256 * 1024), &mut f),
        _ => {}
    }
    f
}

/// How long one batch may take: a slow or unreachable network share must not
/// hold back the lists (the rest of the batch is asked again later).
const BATCH_TIME: std::time::Duration = std::time::Duration::from_secs(3);

/// Facts for many files (one call per batch of visible rows; at most 400).
/// Read on a worker thread; what is not read within `BATCH_TIME` is left out
/// (the list leaves those cells empty and asks again when they come back on screen).
#[tauri::command]
pub async fn media_facts(paths: Vec<String>) -> Vec<Facts> {
    tauri::async_runtime::spawn_blocking(move || facts_within(paths, BATCH_TIME)).await.unwrap_or_default()
}

/// One header-reading job for the long-lived worker.
struct Job {
    paths: Vec<String>,
    tx: std::sync::mpsc::Sender<Facts>,
    /// Set by the caller when it gives up; the worker stops after the current file.
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

type JobQueue = std::sync::Arc<std::sync::Mutex<std::sync::mpsc::Receiver<Job>>>;

struct Pool {
    tx: std::sync::mpsc::Sender<Job>,
    rx: JobQueue,
    workers: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

/// More than this many workers only exist while one is stuck on a dead share.
const MAX_WORKERS: usize = 4;

fn pool() -> &'static Pool {
    static POOL: std::sync::OnceLock<Pool> = std::sync::OnceLock::new();
    POOL.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel();
        let p = Pool { tx, rx: std::sync::Arc::new(std::sync::Mutex::new(rx)), workers: std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0)) };
        spawn_worker(&p);
        p
    })
}

fn spawn_worker(p: &Pool) {
    use std::sync::atomic::Ordering::SeqCst;
    if p.workers.fetch_add(1, SeqCst) >= MAX_WORKERS {
        p.workers.fetch_sub(1, SeqCst);
        return;
    }
    let rx = p.rx.clone();
    let workers = p.workers.clone();
    let spawned = std::thread::Builder::new().name("media-facts".into()).spawn(move || {
        // One long-lived thread in background mode for its whole life (it is
        // not a pool thread that gets reused), so a game always goes first.
        let _bg = crate::bg_work::BgMode::enter();
        loop {
            let job = match rx.lock().unwrap_or_else(|e| e.into_inner()).recv() {
                Ok(j) => j,
                Err(_) => break,
            };
            for p in job.paths.iter().take(400) {
                if job.cancel.load(SeqCst) {
                    break;
                }
                // The list gave up waiting: stop after this file.
                if job.tx.send(facts_of(p)).is_err() {
                    break;
                }
            }
            // More than one worker only exists while another was stuck: leave
            // as soon as there is a second, so one remains.
            let n = workers.load(SeqCst);
            if n > 1 && workers.compare_exchange(n, n - 1, SeqCst, SeqCst).is_ok() {
                break;
            }
        }
    });
    if spawned.is_err() {
        p.workers.fetch_sub(1, SeqCst);
    }
}

pub fn facts_within(paths: Vec<String>, limit: std::time::Duration) -> Vec<Facts> {
    use std::sync::atomic::Ordering::SeqCst;
    let p = pool();
    let (tx, rx) = std::sync::mpsc::channel();
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let _ = p.tx.send(Job { paths, tx, cancel: cancel.clone() });
    let deadline = std::time::Instant::now() + limit;
    let mut out = Vec::new();
    let mut finished = false;
    loop {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(left) {
            Ok(f) => out.push(f),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                finished = true;
                break;
            }
            Err(_) => break, // out of time
        }
    }
    if !finished {
        cancel.store(true, SeqCst);
        // The batch ran out of time: a file may be stuck on a dead share. Start
        // one more worker so later batches are not held behind it; it leaves
        // again once the stuck one is free.
        if p.workers.load(SeqCst) < MAX_WORKERS {
            spawn_worker(p);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fragmented_mp4_has_its_length() {
        use crate::media::container::mp4::tests::{tmp, write_av};
        use crate::media::container::mp4::Mode;
        let p = tmp("facts-frag-length.mp4");
        let mut w = write_av(&p, Mode::Hybrid, 3, true);
        w.flush().unwrap();
        drop(w);
        let f = facts_of(&p.display().to_string());
        let _ = std::fs::remove_file(&p);
        let l = f.length.expect("a length");
        assert!((l - 3.0).abs() < 0.2, "length {l}");
    }

    fn mp4_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(kind);
        v.extend_from_slice(body);
        v
    }

    #[test]
    fn mp4_length_and_size_from_the_moov() {
        let mut mvhd = vec![0u8; 100];
        mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&12_500u32.to_be_bytes());
        let mut tkhd = vec![0u8; 84];
        tkhd[76..80].copy_from_slice(&(1920u32 << 16).to_be_bytes());
        tkhd[80..84].copy_from_slice(&(1080u32 << 16).to_be_bytes());
        let trak = mp4_box(b"trak", &mp4_box(b"tkhd", &tkhd));
        let moov = mp4_box(b"moov", &[mp4_box(b"mvhd", &mvhd), trak].concat());
        let file = [mp4_box(b"ftyp", b"isom0000"), mp4_box(b"mdat", &[0u8; 4096]), moov].concat();
        let d = std::env::temp_dir().join(format!("lastshot-facts-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join("a.mp4");
        std::fs::write(&p, &file).unwrap();
        let f = facts_of(&p.to_string_lossy());
        assert_eq!(f.length, Some(12.5));
        assert_eq!((f.width, f.height), (Some(1920), Some(1080)));
        assert!(f.created_ms.is_some());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn mkv_duration_and_pixels() {
        // Segment(unknown size) > Info > TimecodeScale 1e6, Duration 3500.0 (f64 ms); Tracks > TrackEntry > Video > 1280 x 720.
        let mut info = vec![0x2A, 0xD7, 0xB1, 0x83, 0x0F, 0x42, 0x40];
        info.extend_from_slice(&[0x44, 0x89, 0x88]);
        info.extend_from_slice(&3500.0f64.to_be_bytes());
        let mut seg = vec![0x15, 0x49, 0xA9, 0x66, 0x80 | info.len() as u8];
        seg.extend_from_slice(&info);
        let video = [0xB0, 0x82, 0x05, 0x00, 0xBA, 0x82, 0x02, 0xD0];
        let mut entry = vec![0xE0, 0x80 | video.len() as u8];
        entry.extend_from_slice(&video);
        let mut tracks_body = vec![0xAE, 0x80 | entry.len() as u8];
        tracks_body.extend_from_slice(&entry);
        seg.extend_from_slice(&[0x16, 0x54, 0xAE, 0x6B, 0x80 | tracks_body.len() as u8]);
        seg.extend_from_slice(&tracks_body);
        seg.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        let mut b = vec![0x1A, 0x45, 0xDF, 0xA3, 0x80];
        b.extend_from_slice(&[0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        b.extend_from_slice(&seg);
        let mut f = Facts::default();
        parse_mkv(&b, &mut f);
        assert_eq!(f.length, Some(3.5));
        assert_eq!((f.width, f.height), (Some(1280), Some(720)));
    }

    #[test]
    fn wav_flac_and_mp3_lengths() {
        let mut w = b"RIFF\0\0\0\0WAVEfmt ".to_vec();
        w.extend_from_slice(&16u32.to_le_bytes());
        let mut fmt = vec![0u8; 16];
        fmt[8..12].copy_from_slice(&192_000u32.to_le_bytes()); // 48 kHz stereo 16-bit
        w.extend_from_slice(&fmt);
        w.extend_from_slice(b"data");
        w.extend_from_slice(&384_000u32.to_le_bytes());
        let mut f = Facts::default();
        parse_wav(&w, w.len() as u64 + 384_000, &mut f);
        assert_eq!(f.length, Some(2.0));

        let mut fl = b"fLaC\x00\x00\x00\x22".to_vec();
        let mut si = [0u8; 34];
        // 44100 Hz = 0x0AC44 in 20 bits at byte 10; 441000 samples (10 s).
        si[10] = 0x0A;
        si[11] = 0xC4;
        si[12] = 0x40;
        si[14..18].copy_from_slice(&441_000u32.to_be_bytes());
        fl.extend_from_slice(&si);
        let mut f = Facts::default();
        parse_flac(&fl, &mut f);
        assert_eq!(f.length, Some(10.0));

        // CBR 128 kbps MPEG1 layer III 44.1 kHz: 160 000 bytes = 10 s.
        let mut m = vec![0xFF, 0xFB, 0x90, 0x00];
        m.resize(64, 0);
        let mut f = Facts::default();
        parse_mp3(&m, 160_000, &mut f);
        assert_eq!(f.length, Some(10.0));
    }

    #[test]
    fn picture_sizes() {
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        png.extend_from_slice(&640u32.to_be_bytes());
        png.extend_from_slice(&480u32.to_be_bytes());
        let mut f = Facts::default();
        parse_picture(&png, &mut f);
        assert_eq!((f.width, f.height), (Some(640), Some(480)));

        let jpg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x02, 0xD0, 0x05, 0x00, 0x03, 0, 0, 0, 0, 0, 0];
        let mut f = Facts::default();
        parse_picture(&jpg, &mut f);
        assert_eq!((f.width, f.height), (Some(1280), Some(720)));

        let gif = b"GIF89a\x20\x00\x10\x00";
        let mut f = Facts::default();
        parse_picture(gif, &mut f);
        assert_eq!((f.width, f.height), (Some(32), Some(16)));
    }

    #[test]
    fn crafted_box_sizes_never_panic() {
        // A child box at offset 16 with a 64-bit size near u64::MAX (wrapped `i + size` before).
        let mut moov = mp4_box(b"mvhd", &[0u8; 8]);
        let mut evil = 1u32.to_be_bytes().to_vec();
        evil.extend_from_slice(b"trak");
        evil.extend_from_slice(&(u64::MAX - 7).to_be_bytes());
        evil.extend_from_slice(&[0u8; 32]);
        moov.extend_from_slice(&evil);
        let mut f = Facts::default();
        parse_moov(&moov, &mut f);
        assert!(boxes(&moov).len() <= 1);
        // Sizes 2..7 (shorter than the header), size = len + 1, a 64-bit size of 8.
        for bad in [2u32, 7, 41, 1] {
            let mut b = bad.to_be_bytes().to_vec();
            b.extend_from_slice(b"moov");
            b.extend_from_slice(&8u64.to_be_bytes());
            b.extend_from_slice(&[0u8; 16]);
            let mut f = Facts::default();
            parse_moov(&b, &mut f);
        }
        // The same crafted boxes as a file on disk (the seeking reader).
        let d = std::env::temp_dir().join(format!("lastshot-facts-evil-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join("evil.mp4");
        let mut top = 1u32.to_be_bytes().to_vec();
        top.extend_from_slice(b"moov");
        top.extend_from_slice(&u64::MAX.to_be_bytes());
        top.extend_from_slice(&evil);
        std::fs::write(&p, [mp4_box(b"ftyp", b"isom"), top].concat()).unwrap();
        let f = facts_of(&p.to_string_lossy());
        assert_eq!(f.length, None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn random_bytes_never_panic() {
        // A small fuzz loop (xorshift, fixed seed): every parser over random and half-valid headers.
        let mut s = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = || {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            s
        };
        let prefixes: [&[u8]; 8] = [b"", b"RIFF\0\0\0\0WAVE", b"fLaC", b"ID3\x03\0\0\x7F\x7F\x7F\x7F", b"\x89PNG\r\n\x1a\n", b"\xFF\xD8", b"RIFF\0\0\0\0WEBPVP8X", b"\x1A\x45\xDF\xA3"];
        for round in 0..4000 {
            let n = (next() % 600) as usize;
            let mut b: Vec<u8> = prefixes[round % prefixes.len()].to_vec();
            b.extend((0..n).map(|_| next() as u8));
            // Sprinkle box-like headers with extreme sizes.
            if round % 3 == 0 && b.len() > 24 {
                let at = (next() as usize) % (b.len() - 16);
                b[at..at + 4].copy_from_slice(&[0, 0, 0, 1]);
                b[at + 8..at + 16].copy_from_slice(&(u64::MAX - (next() % 64)).to_be_bytes());
            }
            let mut f = Facts::default();
            parse_moov(&b, &mut f);
            parse_mkv(&b, &mut f);
            parse_wav(&b, next() % (1 << 40), &mut f);
            parse_flac(&b, &mut f);
            parse_mp3(&b, next() % (1 << 40), &mut f);
            parse_picture(&b, &mut f);
        }
    }

    #[test]
    fn placeholders_are_not_read() {
        assert!(is_placeholder(0x400000 | 0x20));
        assert!(is_placeholder(0x1000));
        assert!(!is_placeholder(0x20 | 0x80));
    }

    #[test]
    fn a_batch_stops_at_its_time_limit() {
        let many: Vec<String> = (0..50).map(|i| format!("Z:\\nothing\\{i}.mp4")).collect();
        let got = facts_within(many, std::time::Duration::from_millis(0));
        assert!(got.len() <= 50);
        let got = facts_within(vec!["Z:\\nothing\\a.mp4".into()], std::time::Duration::from_secs(5));
        assert_eq!(got.len(), 1);
    }

    #[test]
    fn junk_and_missing_files_give_no_facts() {
        let mut f = Facts::default();
        parse_mkv(&[0xFF; 64], &mut f);
        parse_wav(b"nope", 4, &mut f);
        parse_mp3(&[0u8; 32], 32, &mut f);
        assert_eq!(f, Facts::default());
        assert_eq!(facts_of("Z:\\no\\such\\file.mp4").length, None);
    }
}
