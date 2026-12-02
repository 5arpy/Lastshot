//! The viewer's text files: subtitles (.srt / .vtt / .ass) and playlists
//! (.m3u / .m3u8). Reading decodes UTF-8, UTF-8 with a BOM, UTF-16 and, as a
//! last resort, the old single-byte Windows text (each byte as Latin-1), so a
//! subtitle from any era shows its letters. Writing is only for playlists.

use std::path::Path;

const MAX_READ: u64 = 4 * 1024 * 1024;
const READ_EXTS: [&str; 6] = ["srt", "vtt", "ass", "ssa", "m3u", "m3u8"];
const WRITE_EXTS: [&str; 2] = ["m3u", "m3u8"];

fn ext_of(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// Windows-1252 for one byte: ASCII and Latin-1 as they are, 0x80 to 0x9F as the printable
/// characters Windows shows there (curly quotes, dashes, the euro sign), not C1 controls.
fn cp1252(c: u8) -> char {
    const HIGH: [char; 32] = [
        '\u{20AC}', '\u{81}', '\u{201A}', '\u{192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}', '\u{2C6}', '\u{2030}', '\u{160}', '\u{2039}', '\u{152}', '\u{8D}', '\u{17D}', '\u{8F}',
        '\u{90}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}', '\u{2DC}', '\u{2122}', '\u{161}', '\u{203A}', '\u{153}', '\u{9D}', '\u{17E}', '\u{178}',
    ];
    if (0x80..=0x9F).contains(&c) {
        HIGH[(c - 0x80) as usize]
    } else {
        c as char
    }
}

/// Bytes of a text file as a string, whatever encoding it was saved in.
pub fn decode_text(b: &[u8]) -> String {
    if let Some(rest) = b.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    let utf16 = |rest: &[u8], le: bool| -> String {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
            .collect();
        String::from_utf16_lossy(&units)
    };
    if let Some(rest) = b.strip_prefix(&[0xFF, 0xFE]) {
        return utf16(rest, true);
    }
    if let Some(rest) = b.strip_prefix(&[0xFE, 0xFF]) {
        return utf16(rest, false);
    }
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => b.iter().map(|&c| cp1252(c)).collect(),
    }
}

/// Reads a subtitle or playlist file (up to 4 MB).
#[tauri::command]
pub async fn viewer_read_text(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if !READ_EXTS.contains(&ext_of(p).as_str()) {
            return Err("Only subtitle and playlist files can be read here.".to_string());
        }
        let meta = std::fs::metadata(p).map_err(|e| e.to_string())?;
        if meta.len() > MAX_READ {
            return Err("That file is too large to be a subtitle or playlist.".to_string());
        }
        Ok(decode_text(&std::fs::read(p).map_err(|e| e.to_string())?))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Writes to a temp file next to `p`, then renames it over `p`: a crash or a full disk
/// leaves the old playlist whole instead of a cut-off one.
fn write_atomic(p: &Path, bytes: &[u8]) -> Result<(), String> {
    let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = p.with_file_name(format!(".{name}.lastshot-tmp"));
    if let Err(e) = std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, p)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

/// Is this file really an MPEG transport stream (a video), not a TypeScript source file?
/// Over 1 MB, and the sync byte 0x47 at the start and again one packet (188 bytes) later;
/// M2TS files carry a 4-byte stamp first, so the second sync is checked at 192 too.
pub fn is_real_mpegts(p: &Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(p) else { return false };
    let Ok(meta) = f.metadata() else { return false };
    if meta.len() <= 1024 * 1024 {
        return false;
    }
    let mut b = [0u8; 193];
    if f.read_exact(&mut b).is_err() {
        return false;
    }
    (b[0] == 0x47 && b[188] == 0x47) || (b[4] == 0x47 && b[192] == 0x47)
}

/// Of these `.ts` paths, which are real MPEG-TS videos (same order).
#[tauri::command]
pub async fn viewer_real_ts(paths: Vec<String>) -> Vec<bool> {
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| is_real_mpegts(Path::new(p))).collect())
        .await
        .unwrap_or_default()
}

/// Writes a playlist (.m3u / .m3u8) the user chose in the save dialog.
#[tauri::command]
pub async fn viewer_write_text(path: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = Path::new(&path);
        if !WRITE_EXTS.contains(&ext_of(p).as_str()) {
            return Err("Only playlists (.m3u, .m3u8) can be saved here.".to_string());
        }
        write_atomic(p, text.as_bytes())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ------------------------------------------------------------------ prepared frames

/// Kinds of files the viewer may read frames out of (only media, never other files).
const MEDIA_EXTS: [&str; 6] = ["mp4", "m4v", "mov", "mkv", "webm", "mka"];

/// The video track's samples, for the viewer's GPU decoder (prepared frames):
/// the codec, its config record and, per sample in decode order, the
/// presentation time in seconds, the size, whether it is a key frame and its
/// offset in the file.
#[derive(serde::Serialize, Debug)]
pub struct VideoIndex {
    pub codec: &'static str,
    /// base64 of the avcC / hvcC / av1C record.
    pub config: String,
    pub width: u32,
    pub height: u32,
    pub samples: Vec<(f64, u32, u8, u64)>,
    /// Only a part of the clip (a fragmented file read around the place asked for).
    pub partial: bool,
}

pub fn video_index(p: &Path) -> Result<VideoIndex, String> {
    video_index_part(p, None)
}

/// The same for only `from`..`to` seconds when the file is a fragmented MP4 without an index:
/// only the fragments there are read (from the key fragment before `from`), never the whole
/// file. `partial` then says the table is that part, not the whole clip.
pub fn video_index_part(p: &Path, part: Option<(f64, f64)>) -> Result<VideoIndex, String> {
    use crate::media::container::{mkv, mp4, CodecId, TrackData};
    use base64::Engine;
    if !MEDIA_EXTS.contains(&ext_of(p).as_str()) {
        return Err("Only video files have frames to prepare.".to_string());
    }
    let mut head = [0u8; 16];
    {
        use std::io::Read;
        let mut f = std::fs::File::open(p).map_err(|e| e.to_string())?;
        let _ = f.read(&mut head).map_err(|e| e.to_string())?;
    }
    let mut partial = false;
    let frag = if mkv::is_mkv(&head) { None } else { crate::media::container::fragindex::cached(p) };
    let tracks: Vec<TrackData> = if mkv::is_mkv(&head) {
        mkv::read(p).map_err(|e| e.to_string())?.tracks
    } else if let (Some(ix), Some((from, to))) = (frag, part) {
        partial = true;
        mp4::read_fragments(p, &ix.moofs_between(from, to + 0.5)).map_err(|e| e.to_string())?
    } else {
        mp4::read(p).map_err(|e| e.to_string())?.tracks
    };
    let t = tracks.into_iter().find(|t| t.config.is_video()).ok_or("This file has no video the GPU decoder can read.")?;
    let codec = match t.config.codec {
        CodecId::H264 => "h264",
        CodecId::Hevc => "hevc",
        CodecId::Av1 => "av1",
        CodecId::Aac => return Err("No video track.".to_string()),
    };
    let ts = t.config.timescale.max(1) as f64;
    let samples = t
        .samples
        .iter()
        .map(|s| (((s.dts + s.cts as i64) as f64 / ts * 1e6).round() / 1e6, s.size, s.key as u8, s.offset))
        .collect();
    Ok(VideoIndex {
        codec,
        config: base64::engine::general_purpose::STANDARD.encode(&t.config.config),
        width: t.config.width,
        height: t.config.height,
        samples,
        partial,
    })
}

#[tauri::command]
pub async fn viewer_video_index(path: String, from: Option<f64>, to: Option<f64>) -> Result<VideoIndex, String> {
    let part = from.zip(to).filter(|(a, b)| a.is_finite() && b.is_finite() && b >= a);
    tauri::async_runtime::spawn_blocking(move || video_index_part(Path::new(&path), part)).await.map_err(|e| e.to_string())?
}

/// At most this much in one read (the viewer reads a few seconds of samples at a time).
const MAX_SPAN: u64 = 64 * 1024 * 1024;

pub fn read_span(p: &Path, offset: u64, len: u64) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};
    if !MEDIA_EXTS.contains(&ext_of(p).as_str()) {
        return Err("Only video files can be read here.".to_string());
    }
    if len > MAX_SPAN {
        return Err("Too much at once.".to_string());
    }
    let mut f = std::fs::File::open(p).map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(len as usize);
    f.take(len).read_to_end(&mut out).map_err(|e| e.to_string())?;
    Ok(out)
}

/// Memory the viewer may plan prepared frames with: (available physical bytes, total physical bytes).
#[tauri::command]
pub fn viewer_free_memory() -> (u64, u64) {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        if GlobalMemoryStatusEx(&mut m).is_ok() {
            return (m.ullAvailPhys, m.ullTotalPhys);
        }
    }
    (0, 0)
}

/// Bytes of a video file (the samples the viewer's GPU decoder asks for), as raw binary.
#[tauri::command]
pub async fn viewer_read_span(path: String, offset: u64, len: u64) -> Result<tauri::ipc::Response, String> {
    let b = tauri::async_runtime::spawn_blocking(move || read_span(Path::new(&path), offset, len)).await.map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_utf8_bom_and_utf16() {
        assert_eq!(decode_text(b"\xEF\xBB\xBFhi"), "hi");
        assert_eq!(decode_text(&[0xFF, 0xFE, b'h', 0, b'i', 0]), "hi");
        assert_eq!(decode_text(&[0xFE, 0xFF, 0, b'h', 0, b'i']), "hi");
        assert_eq!(decode_text("héllo".as_bytes()), "héllo");
    }

    #[test]
    fn old_windows_text_keeps_curly_quotes_and_dashes() {
        // 0x93 0x94 are curly quotes, 0x96 an en dash, 0x80 the euro sign, 0xE9 stays e-acute.
        assert_eq!(decode_text(&[0x93, b'a', 0x94, 0x96, 0x80, 0xE9]), "\u{201C}a\u{201D}\u{2013}\u{20AC}\u{e9}");
    }

    #[test]
    fn old_single_byte_text_keeps_its_letters() {
        // 0xE9 is "é" in Windows-1252 / Latin-1 and not valid UTF-8 on its own.
        assert_eq!(decode_text(&[b'c', b'a', b'f', 0xE9]), "café");
    }

    #[test]
    fn atomic_write_replaces_and_leaves_no_temp() {
        let d = std::env::temp_dir().join(format!("lastshot-vio-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("a.m3u8");
        write_atomic(&f, b"one").unwrap();
        write_atomic(&f, b"two").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "two");
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_a_real_transport_stream_counts_as_ts() {
        let d = std::env::temp_dir().join(format!("lastshot-ts-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let mut real = vec![0u8; 2 * 1024 * 1024];
        real[0] = 0x47;
        real[188] = 0x47;
        std::fs::write(d.join("real.ts"), &real).unwrap();
        let mut src = vec![b' '; 2 * 1024 * 1024];
        src[..6].copy_from_slice(b"import");
        std::fs::write(d.join("src.ts"), &src).unwrap();
        std::fs::write(d.join("small.ts"), [0x47u8; 400]).unwrap();
        assert!(is_real_mpegts(&d.join("real.ts")));
        assert!(!is_real_mpegts(&d.join("src.ts")));
        assert!(!is_real_mpegts(&d.join("small.ts")));
        assert!(!is_real_mpegts(&d.join("missing.ts")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn only_text_kinds_are_touched() {
        assert!(READ_EXTS.contains(&ext_of(Path::new("a/b.SRT")).as_str()));
        assert!(!READ_EXTS.contains(&ext_of(Path::new("a/b.exe")).as_str()));
        assert!(!WRITE_EXTS.contains(&ext_of(Path::new("a/b.srt")).as_str()));
    }
    #[test]
    fn video_index_lists_samples_and_spans_read_them() {
        use crate::media::container::mp4::{Mode, Mp4Writer};
        use crate::media::container::testdata::H264Stream;
        use crate::media::container::{codec, CodecId, TrackConfig};
        let d = std::env::temp_dir().join(format!("lastshot-vidx-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join("a.mp4");
        let s = H264Stream::new(64, 48);
        let tracks = vec![TrackConfig::video(CodecId::H264, 30_000, 64, 48, codec::video_config(CodecId::H264, &s.header(), &[]).unwrap())];
        let mut w = Mp4Writer::create(&p, Mode::Plain, tracks).unwrap();
        for i in 0..60u32 {
            let (au, key) = s.frame(i, 30);
            w.write_sample(0, i as i64 * 1000, 0, key, 1000, |b| {
                codec::append_sample(CodecId::H264, &au, b);
            })
            .unwrap();
        }
        w.finish().unwrap();
        let idx = video_index(&p).unwrap();
        assert_eq!(idx.codec, "h264");
        assert_eq!((idx.width, idx.height), (64, 48));
        assert_eq!(idx.samples.len(), 60);
        assert_eq!(idx.samples[0].2, 1, "the first frame is a key frame");
        assert_eq!(idx.samples[30].2, 1);
        assert_eq!(idx.samples[1].2, 0);
        assert!((idx.samples[3].0 - 0.1).abs() < 1e-6, "presentation times in seconds");
        // A sample read back is the length-prefixed access unit the decoder wants.
        let (_, size, _, off) = idx.samples[1];
        let b = read_span(&p, off, size as u64).unwrap();
        assert_eq!(b.len(), size as usize);
        let nal = u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize;
        assert!(nal + 4 <= b.len());
        // Only video files, and never a huge read.
        assert!(read_span(&d.join("x.txt"), 0, 4).is_err());
        assert!(read_span(&p, 0, MAX_SPAN + 1).is_err());
        assert!(video_index(&d.join("x.exe")).is_err());
        assert!(!idx.partial);
        // A fragmented file (a recording cut off by a crash): only the part asked for is read.
        let fp = d.join("frag.mp4");
        let mut w = crate::media::container::mp4::tests::write_av(&fp, Mode::Hybrid, 6, true);
        w.flush().unwrap();
        drop(w);
        let whole = video_index(&fp).unwrap();
        let part = video_index_part(&fp, Some((3.0, 3.5))).unwrap();
        assert!(part.partial && !whole.partial);
        assert!(part.samples.len() < whole.samples.len() && part.samples.len() >= 15, "{} of {}", part.samples.len(), whole.samples.len());
        assert!(part.samples[0].2 == 1 && part.samples[0].0 <= 3.0 + 1e-6, "starts on a key frame at or before 3 s");
        assert!(part.samples.iter().any(|s| (s.0 - 3.5).abs() < 0.05), "reaches 3.5 s");
        for s in &part.samples {
            assert!(whole.samples.contains(s), "the same samples as the whole table");
        }
        let _ = std::fs::remove_dir_all(&d);
    }
}
