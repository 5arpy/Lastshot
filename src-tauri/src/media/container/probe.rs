//! What is inside a video file, for the Viewer's info panel, chapter list and audio-track menu.
//!
//! * MKV / WebM: Info, Tracks and Chapters. Clusters (the media) are seeked over.
//! * MP4 / MOV: moov only: tracks from the sample entries and tables, chapters from the Nero
//!   `chpl` box or a QuickTime chapter track (`tref/chap`).
//!
//! Nothing here decodes anything and nothing is copied: a 4 GB file is read in a blink.

use super::mkv::{self, Src};
use super::subtitles;
use super::{bad, mp4};
use serde::Serialize;
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub start: f64,
    pub end: f64,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaTrack {
    /// "video", "audio" or "subtitle".
    pub kind: String,
    /// 0-based among the tracks of the same kind.
    pub index: usize,
    pub codec: String,
    pub language: String,
    pub name: String,
    pub default: bool,
    pub width: u32,
    pub height: u32,
    /// Frames per second (video), 0 when unknown.
    pub fps: f64,
    pub channels: u32,
    pub sample_rate: u32,
    /// Position among the audio tracks Lastshot can put into an MP4 by itself (AAC), for the
    /// audio-track switch; None for other codecs.
    pub remux_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    /// "mkv" or "mp4".
    pub container: String,
    pub duration: f64,
    pub tracks: Vec<MediaTrack>,
    pub chapters: Vec<Chapter>,
}

impl MediaInfo {
    /// The first video track's frame rate (0 = unknown).
    pub fn fps(&self) -> f64 {
        self.tracks.iter().find(|t| t.kind == "video").map_or(0.0, |t| t.fps)
    }
}

/// Reads a file's tracks and chapters; an empty result for other formats.
pub fn read(path: &Path) -> io::Result<MediaInfo> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    let mut head = [0u8; 12];
    let n = f.read(&mut head)?;
    f.seek(SeekFrom::Start(0))?;
    let mut info = if mkv::is_mkv(&head[..n]) {
        read_mkv(f, len)?
    } else if n >= 12 && matches!(&head[4..8], b"ftyp" | b"moov" | b"free" | b"mdat" | b"wide") {
        read_mp4(f, len)?
    } else {
        return Ok(MediaInfo::default());
    };
    // A fragmented MP4 (streaming downloads): the moov has no samples, so its length and frame
    // rate come from the fragments (read from their headers only, and kept for the player).
    let no_fps = info.tracks.iter().any(|t| t.kind == "video" && !(t.fps > 0.0));
    if info.container == "mp4" && (!(info.duration > 0.0) || no_fps) {
        if let Some(ix) = super::fragindex::cached(path) {
            if let Some(secs) = ix.video_seconds().filter(|s| *s > 0.0) {
                if !(info.duration > 0.0) {
                    info.duration = secs;
                }
                let n = ix.video_samples();
                if let Some(t) = info.tracks.iter_mut().find(|t| t.kind == "video" && !(t.fps > 0.0)) {
                    if n > 1 {
                        t.fps = n as f64 / secs;
                    }
                }
            }
        }
    }
    let mut k = 0;
    for t in info.tracks.iter_mut().filter(|t| t.kind == "audio") {
        if matches!(t.codec.as_str(), "AAC") {
            t.remux_index = Some(k);
            k += 1;
        }
    }
    Ok(info)
}

/// Chapters with the last one ending at `duration`, and nothing smaller than a tick left.
fn tidy(mut v: Vec<Chapter>, duration: f64) -> Vec<Chapter> {
    v.sort_by(|a, b| a.start.total_cmp(&b.start));
    v.dedup_by(|b, a| (a.start - b.start).abs() < 0.001);
    for i in 0..v.len() {
        let next = v.get(i + 1).map_or(duration, |n| n.start);
        if v[i].end <= v[i].start || v[i].end > next + 0.001 && next > v[i].start {
            v[i].end = next.max(v[i].start);
        }
        if v[i].title.trim().is_empty() {
            v[i].title = format!("Chapter {}", i + 1);
        }
    }
    v
}

// ----------------------------------------------------------------------- MKV

const SEGMENT: u32 = 0x1853_8067;
const INFO: u32 = 0x1549_A966;
const TRACKS: u32 = 0x1654_AE6B;
const CHAPTERS: u32 = 0x1043_A770;
const CLUSTER: u32 = 0x1F43_B675;
const EBML: u32 = 0x1A45_DFA3;
const TIMESTAMP_SCALE: u32 = 0x2A_D7B1;
const DURATION: u32 = 0x4489;
const TRACK_ENTRY: u32 = 0xAE;
const TRACK_TYPE: u32 = 0x83;
const CODEC_ID: u32 = 0x86;
const LANGUAGE: u32 = 0x22_B59C;
const LANGUAGE_BCP47: u32 = 0x22_B59D;
const NAME: u32 = 0x536E;
const FLAG_DEFAULT: u32 = 0x88;
const DEFAULT_DURATION: u32 = 0x23_E383;
const VIDEO: u32 = 0xE0;
const PIXEL_W: u32 = 0xB0;
const PIXEL_H: u32 = 0xBA;
const AUDIO: u32 = 0xE1;
const SAMPLING: u32 = 0xB5;
const CHANNELS: u32 = 0x9F;
const EDITION: u32 = 0x45B9;
const EDITION_HIDDEN: u32 = 0x45BD;
const ATOM: u32 = 0xB6;
const TIME_START: u32 = 0x91;
const TIME_END: u32 = 0x92;
const ATOM_HIDDEN: u32 = 0x98;
const DISPLAY: u32 = 0x80;
const CHAP_STRING: u32 = 0x85;

fn codec_label(id: &str) -> String {
    match id {
        "V_MPEG4/ISO/AVC" => "H.264",
        "V_MPEGH/ISO/HEVC" => "HEVC",
        "V_AV1" => "AV1",
        "V_VP8" => "VP8",
        "V_VP9" => "VP9",
        "V_MPEG2" => "MPEG-2",
        "A_AAC" | "A_AAC/MPEG4/LC" | "A_AAC/MPEG2/LC" => "AAC",
        "A_OPUS" => "Opus",
        "A_VORBIS" => "Vorbis",
        "A_AC3" => "AC-3",
        "A_EAC3" => "E-AC-3",
        "A_DTS" | "A_DTS/EXPRESS" => "DTS",
        "A_FLAC" => "FLAC",
        "A_MPEG/L3" => "MP3",
        "A_TRUEHD" => "TrueHD",
        "S_TEXT/UTF8" => "SRT",
        "S_TEXT/ASS" | "S_TEXT/SSA" => "ASS",
        "S_TEXT/WEBVTT" => "WebVTT",
        "S_HDMV/PGS" => "PGS",
        "S_VOBSUB" => "VobSub",
        other => other,
    }
    .to_string()
}

fn lang(l: &str) -> String {
    let l = l.trim();
    if l.eq_ignore_ascii_case("und") || l.is_empty() {
        String::new()
    } else {
        l.to_string()
    }
}

fn mkv_tracks(data: &[u8]) -> Vec<MediaTrack> {
    let mut out: Vec<MediaTrack> = Vec::new();
    let (mut nv, mut na, mut ns) = (0, 0, 0);
    for (id, e) in mkv::elems(data) {
        if id != TRACK_ENTRY {
            continue;
        }
        let mut t = MediaTrack { default: true, ..Default::default() };
        let (mut ttype, mut codec, mut l, mut bcp, mut dd) = (0, String::new(), String::new(), String::new(), 0u64);
        for (id, x) in mkv::elems(e) {
            match id {
                TRACK_TYPE => ttype = mkv::uint(x).unwrap_or(0),
                CODEC_ID => codec = mkv::string(x),
                LANGUAGE => l = mkv::string(x),
                LANGUAGE_BCP47 => bcp = mkv::string(x),
                NAME => t.name = mkv::string(x),
                FLAG_DEFAULT => t.default = mkv::uint(x).unwrap_or(1) != 0,
                DEFAULT_DURATION => dd = mkv::uint(x).unwrap_or(0),
                VIDEO => {
                    for (id, v) in mkv::elems(x) {
                        match id {
                            PIXEL_W => t.width = mkv::uint(v).unwrap_or(0) as u32,
                            PIXEL_H => t.height = mkv::uint(v).unwrap_or(0) as u32,
                            _ => {}
                        }
                    }
                }
                AUDIO => {
                    for (id, v) in mkv::elems(x) {
                        match id {
                            SAMPLING => t.sample_rate = mkv::float(v).unwrap_or(0.0) as u32,
                            CHANNELS => t.channels = mkv::uint(v).unwrap_or(0) as u32,
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        t.kind = match ttype {
            1 => "video",
            2 => "audio",
            17 => "subtitle",
            _ => continue,
        }
        .to_string();
        t.index = match ttype {
            1 => { let i = nv; nv += 1; i },
            2 => { let i = na; na += 1; i },
            _ => { let i = ns; ns += 1; i },
        };
        t.codec = codec_label(&codec);
        t.language = lang(if bcp.is_empty() { &l } else { &bcp });
        if ttype == 1 && dd > 0 {
            t.fps = 1e9 / dd as f64;
        }
        out.push(t);
    }
    out
}

fn mkv_chapters(data: &[u8]) -> Vec<Chapter> {
    // The first visible edition (the one players show).
    let ed = mkv::elems(data).filter(|(id, _)| *id == EDITION).find(|(_, e)| !mkv::elems(e).any(|(id, v)| id == EDITION_HIDDEN && mkv::uint(v).unwrap_or(0) != 0));
    let Some((_, ed)) = ed else { return Vec::new() };
    let mut v = Vec::new();
    atoms(ed, &mut v);
    v
}

fn atoms(d: &[u8], out: &mut Vec<Chapter>) {
    for (id, a) in mkv::elems(d) {
        if id != ATOM {
            continue;
        }
        let (mut s, mut e, mut hidden, mut title) = (0u64, 0u64, false, String::new());
        for (id, x) in mkv::elems(a) {
            match id {
                TIME_START => s = mkv::uint(x).unwrap_or(0),
                TIME_END => e = mkv::uint(x).unwrap_or(0),
                ATOM_HIDDEN => hidden = mkv::uint(x).unwrap_or(0) != 0,
                DISPLAY if title.is_empty() => {
                    title = mkv::elems(x).find(|(id, _)| *id == CHAP_STRING).map(|(_, v)| mkv::string(v)).unwrap_or_default();
                }
                _ => {}
            }
        }
        if !hidden {
            out.push(Chapter { start: s as f64 / 1e9, end: e as f64 / 1e9, title });
        }
        atoms(a, out); // nested chapters
    }
}

fn read_mkv(f: File, len: u64) -> io::Result<MediaInfo> {
    let mut s = Src { r: BufReader::with_capacity(32 << 10, f), pos: 0, len };
    let mut magic = [0u8; 4];
    s.read(&mut magic)?;
    let n = s.known_size()?;
    s.skip(n)?;
    let seg_end = loop {
        let id = s.id()?;
        let size = s.size()?;
        if id == SEGMENT {
            break size.map_or(u64::MAX, |n| s.pos.saturating_add(n));
        }
        s.skip(size.ok_or_else(|| bad("unknown size before the Segment"))?)?;
    };
    let mut info = MediaInfo { container: "mkv".into(), ..Default::default() };
    let mut scale = 1_000_000u64;
    let mut dur_raw = 0f64;
    let mut chapters = Vec::new();
    // A damaged or cut file keeps what was read before the break.
    let _: io::Result<()> = (|| {
        while s.pos < seg_end && s.pos < s.len {
            let id = s.id()?;
            let size = s.size()?;
            match id {
                INFO | TRACKS | CHAPTERS => {
                    let n = size.ok_or_else(|| bad("unknown-size header"))?;
                    let data = s.bytes(n, 64 << 20)?;
                    match id {
                        INFO => {
                            for (id, v) in mkv::elems(&data) {
                                match id {
                                    TIMESTAMP_SCALE => scale = mkv::uint(v).filter(|&x| x > 0).unwrap_or(scale),
                                    DURATION => dur_raw = mkv::float(v).unwrap_or(0.0),
                                    _ => {}
                                }
                            }
                        }
                        TRACKS => info.tracks = mkv_tracks(&data),
                        _ => chapters = mkv_chapters(&data),
                    }
                }
                EBML | SEGMENT => return Ok(()),
                // Clusters are seeked over; an unknown-size one cannot be, so the walk ends there.
                CLUSTER if size.is_none() => return Ok(()),
                _ => s.skip(size.ok_or_else(|| bad("unknown size"))?)?,
            }
        }
        Ok(())
    })();
    info.duration = dur_raw * scale as f64 / 1e9;
    info.chapters = tidy(chapters, info.duration);
    Ok(info)
}

// ----------------------------------------------------------------------- MP4

fn be32(d: &[u8], at: usize) -> Option<u32> {
    d.get(at..at + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}
fn be16(d: &[u8], at: usize) -> Option<u32> {
    d.get(at..at + 2).map(|s| u16::from_be_bytes([s[0], s[1]]) as u32)
}

fn read_mp4(mut f: File, len: u64) -> io::Result<MediaInfo> {
    let mut pos = 0u64;
    let mut moov: Option<Vec<u8>> = None;
    while pos + 8 <= len {
        f.seek(SeekFrom::Start(pos))?;
        let mut h = [0u8; 16];
        f.read_exact(&mut h[..8])?;
        let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
        let mut hdr = 8;
        if size == 1 {
            f.read_exact(&mut h[8..16])?;
            size = u64::from_be_bytes(h[8..16].try_into().expect("8"));
            hdr = 16;
        } else if size == 0 {
            size = len - pos;
        }
        if size < hdr {
            break;
        }
        if &h[4..8] == b"moov" {
            let n = size - hdr;
            if n > 256 << 20 || pos + size > len {
                return Err(bad("moov too large or cut"));
            }
            let mut b = vec![0; n as usize];
            f.read_exact(&mut b)?;
            moov = Some(b);
            break;
        }
        pos += size;
    }
    let mut info = MediaInfo { container: "mp4".into(), ..Default::default() };
    let Some(moov) = moov else { return Ok(info) };
    if let Some(mvhd) = mp4::child(&moov, b"mvhd") {
        let v1 = mvhd.first() == Some(&1);
        let (ts, d) = if v1 {
            (be32(mvhd, 20).unwrap_or(1) as f64, mvhd.get(24..32).map_or(0.0, |s| u64::from_be_bytes(s.try_into().expect("8")) as f64))
        } else {
            (be32(mvhd, 12).unwrap_or(1) as f64, be32(mvhd, 16).unwrap_or(0) as f64)
        };
        info.duration = d / ts.max(1.0);
    }
    let (mut nv, mut na, mut ns) = (0, 0, 0);
    let mut chap_ids: Vec<u32> = Vec::new();
    let mut traks: Vec<(u32, &[u8])> = Vec::new();
    for (t, trak) in mp4::children(&moov) {
        if &t != b"trak" {
            continue;
        }
        let id = mp4::child(trak, b"tkhd").and_then(|k| if k.first() == Some(&1) { be32(k, 20) } else { be32(k, 12) }).unwrap_or(0);
        traks.push((id, trak));
        if let Some(c) = mp4::child(trak, b"tref").and_then(|r| mp4::child(r, b"chap")) {
            chap_ids.extend((0..c.len() / 4).filter_map(|i| be32(c, i * 4)));
        }
    }
    for (id, trak) in &traks {
        if chap_ids.contains(id) {
            continue; // a chapter title track is not a subtitle
        }
        let Some(mdia) = mp4::child(trak, b"mdia") else { continue };
        let hdlr = mp4::child(mdia, b"hdlr").unwrap_or(&[]);
        let kind = match hdlr.get(8..12) {
            Some(b"vide") => "video",
            Some(b"soun") => "audio",
            Some(b"sbtl" | b"subt" | b"text" | b"subp") => "subtitle",
            _ => continue,
        };
        let Some(stbl) = mp4::child(mdia, b"minf").and_then(|m| mp4::child(m, b"stbl")) else { continue };
        let stsd = mp4::child(stbl, b"stsd").unwrap_or(&[]);
        let fmt: [u8; 4] = stsd.get(12..16).and_then(|s| s.try_into().ok()).unwrap_or([0; 4]);
        let mut t = MediaTrack { kind: kind.into(), default: true, ..Default::default() };
        t.index = match kind {
            "video" => { let i = nv; nv += 1; i },
            "audio" => { let i = na; na += 1; i },
            _ => { let i = ns; ns += 1; i },
        };
        t.codec = match &fmt {
            b"avc1" | b"avc3" => "H.264".into(),
            b"hvc1" | b"hev1" => "HEVC".into(),
            b"av01" => "AV1".into(),
            b"vp09" => "VP9".into(),
            b"mp4a" => "AAC".into(),
            b"ac-3" => "AC-3".into(),
            b"ec-3" => "E-AC-3".into(),
            b"Opus" => "Opus".into(),
            b"fLaC" => "FLAC".into(),
            b"tx3g" => "Timed text".into(),
            other => String::from_utf8_lossy(other).trim().to_string(),
        };
        let entry = stsd.get(16..).unwrap_or(&[]);
        match kind {
            "video" => {
                t.width = be16(entry, 8 + 16).unwrap_or(0);
                t.height = be16(entry, 8 + 18).unwrap_or(0);
            }
            "audio" => {
                t.channels = be16(entry, 8 + 8).unwrap_or(0);
                t.sample_rate = be16(entry, 8 + 16).unwrap_or(0);
            }
            _ => {}
        }
        let mdhd = mp4::child(mdia, b"mdhd").unwrap_or(&[]);
        let v1 = mdhd.first() == Some(&1);
        let ts = if v1 { be32(mdhd, 20) } else { be32(mdhd, 12) }.unwrap_or(1).max(1) as f64;
        let l = if v1 { mdhd.get(32..34) } else { mdhd.get(20..22) };
        t.language = l
            .map(|l| {
                let c = u16::from_be_bytes([l[0], l[1]]);
                [(c >> 10) & 31, (c >> 5) & 31, c & 31].iter().map(|&x| (x as u8 + 0x60) as char).collect::<String>()
            })
            .filter(|l| l.chars().all(|c| c.is_ascii_lowercase()))
            .map(|l| lang(&l))
            .unwrap_or_default();
        // Its own name (a clip's "Mix", "Valorant", "Discord"; ffmpeg's title), as the remux reader sees it.
        t.name = mp4::track_name(trak, hdlr).unwrap_or_default();
        let tkhd = mp4::child(trak, b"tkhd").unwrap_or(&[]);
        t.default = tkhd.get(3).map_or(true, |f| f & 1 != 0);
        if kind == "video" {
            // Frames over the track's own length: right for constant and variable rates alike.
            let mut samples = 0u64;
            let mut dur = 0u64;
            if let Some(stts) = mp4::child(stbl, b"stts") {
                let n = be32(stts, 4).unwrap_or(0) as usize;
                for i in 0..n {
                    let (Some(c), Some(d)) = (be32(stts, 8 + i * 8), be32(stts, 12 + i * 8)) else { break };
                    samples += c as u64;
                    dur += c as u64 * d as u64;
                }
            }
            if samples > 1 && dur > 0 {
                t.fps = samples as f64 / (dur as f64 / ts);
            }
        }
        info.tracks.push(t);
    }

    // Chapters: Nero chpl in udta, else a QuickTime chapter track.
    let mut chapters = Vec::new();
    if let Some(chpl) = mp4::child(&moov, b"udta").and_then(|u| mp4::child(u, b"chpl")) {
        let n = *chpl.get(8).unwrap_or(&0) as usize;
        let mut at = 9;
        for _ in 0..n {
            let Some(s) = chpl.get(at..at + 8) else { break };
            let start = u64::from_be_bytes(s.try_into().expect("8")) as f64 / 1e7;
            let tl = *chpl.get(at + 8).unwrap_or(&0) as usize;
            let title = chpl.get(at + 9..at + 9 + tl).map(|b| String::from_utf8_lossy(b).to_string()).unwrap_or_default();
            chapters.push(Chapter { start, end: 0.0, title });
            at += 9 + tl;
        }
    } else if let Some(&cid) = chap_ids.first() {
        if let Some((_, trak)) = traks.iter().find(|(id, _)| *id == cid) {
            if let Some(t) = subtitles::chapter_cues(&mut f, trak)? {
                chapters = t.into_iter().map(|c| Chapter { start: c.start, end: c.end, title: c.text }).collect();
            }
        }
    }
    info.chapters = tidy(chapters, info.duration);
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::container::testdata;
    use std::process::Command;

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join("lastshot-probe-test");
        std::fs::create_dir_all(&d).unwrap();
        d.join(name)
    }

    fn run(ff: &Path, args: &[&str], out: &Path) -> bool {
        Command::new(ff).args(["-y", "-v", "error"]).args(args).arg(out).status().map(|s| s.success()).unwrap_or(false)
    }

    #[test]
    fn tidy_fills_ends_and_titles() {
        let v = tidy(vec![Chapter { start: 10.0, end: 0.0, title: String::new() }, Chapter { start: 0.0, end: 0.0, title: "Intro".into() }], 30.0);
        assert_eq!(v[0].title, "Intro");
        assert_eq!(v[0].end, 10.0);
        assert_eq!(v[1].title, "Chapter 2");
        assert_eq!(v[1].end, 30.0);
    }

    /// Chapters, two audio tracks and the frame rate, in an MKV and an MP4 made with ffmpeg.
    #[test]
    fn reads_chapters_tracks_and_fps() {
        let Some(ff) = testdata::ffmpeg() else { return };
        let meta = tmp("chapters.ffmetadata");
        std::fs::write(
            &meta,
            ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=2000\ntitle=Start\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=2000\nEND=5000\ntitle=Second part\n",
        )
        .unwrap();
        let m = meta.to_str().unwrap();
        for (name, extra) in [("c.mkv", &["-c:a", "aac"][..]), ("c.mp4", &["-c:a", "aac"][..])] {
            let out = tmp(name);
            let mut args = vec![
                "-f", "lavfi", "-i", "color=c=black:s=64x64:d=5:r=30", "-f", "lavfi", "-i", "sine=f=440:d=5", "-f", "lavfi", "-i", "sine=f=880:d=5", "-i", m, "-map", "0", "-map", "1", "-map", "2", "-map_metadata", "3", "-map_chapters", "3", "-c:v", "libx264",
                "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=fra",
            ];
            args.extend_from_slice(extra);
            assert!(run(&ff, &args, &out), "ffmpeg made {name}");
            let i = read(&out).unwrap();
            assert_eq!(i.chapters.len(), 2, "{name}: {:?}", i.chapters);
            assert_eq!(i.chapters[0].title, "Start");
            assert!((i.chapters[1].start - 2.0).abs() < 0.01 && (i.chapters[1].end - 5.0).abs() < 0.05, "{name}: {:?}", i.chapters);
            assert_eq!(i.chapters[1].title, "Second part");
            let a: Vec<_> = i.tracks.iter().filter(|t| t.kind == "audio").collect();
            assert_eq!(a.len(), 2, "{name}");
            assert_eq!(a[0].language, "eng");
            assert_eq!(a[1].language, "fra");
            assert_eq!(a[1].remux_index, Some(1));
            assert_eq!(a[0].codec, "AAC");
            let v = i.tracks.iter().find(|t| t.kind == "video").unwrap();
            assert!((i.fps() - 30.0).abs() < 0.5, "{name} fps {}", i.fps());
            assert_eq!((v.width, v.height), (64, 64), "{name}");
            assert!((i.duration - 5.0).abs() < 0.2, "{name} duration {}", i.duration);
        }
        // The audio-track switch: a copy with only the second sound track, picture kept.
        let src = tmp("c.mkv");
        let dst = tmp("only-second.mp4");
        let secs = crate::media::container::remux::remux_pick(&src, &dst, Some(1), &mut |_| {}).unwrap();
        assert!((secs - 5.0).abs() < 0.3);
        let r = read(&dst).unwrap();
        assert_eq!(r.tracks.iter().filter(|t| t.kind == "audio").count(), 1);
        assert_eq!(r.tracks.iter().filter(|t| t.kind == "video").count(), 1);
        assert!(crate::media::container::remux::remux_pick(&src, &dst, Some(5), &mut |_| {}).is_err());
        // No chapters, no trouble; a non-video file is empty.
        let plain = tmp("plain.mkv");
        assert!(run(&ff, &["-f", "lavfi", "-i", "color=c=black:s=64x64:d=1:r=25", "-c:v", "libx264"], &plain));
        let p = read(&plain).unwrap();
        assert!(p.chapters.is_empty());
        assert!((p.fps() - 25.0).abs() < 0.5);
        assert!(read(&meta).unwrap().tracks.is_empty());
        let _ = std::fs::remove_dir_all(std::env::temp_dir().join("lastshot-probe-test"));
    }
}
