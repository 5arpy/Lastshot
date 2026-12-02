//! Text subtitle tracks inside a video file (soft subtitles), for the Viewer.
//!
//! * MKV / WebM: S_TEXT/UTF8, S_TEXT/ASS, S_TEXT/SSA, S_TEXT/WEBVTT. Only the
//!   subtitle blocks are read; video and audio payloads are seeked over, so a
//!   4 GB file is walked in a blink (the cost is the number of blocks).
//! * MP4 / MOV: tx3g (mov_text) tracks, through the sample tables.
//!
//! Picture subtitles (PGS, VobSub, DVB, MP4 `mp4s`) are listed with
//! `image: true` and no cues. Tracks stored compressed (old mkvmerge zlib
//! header compression) are left out: no inflate code is bundled.

use super::mkv::{self, Src};
use super::{bad, mp4};
use serde::Serialize;
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SubCue {
    pub start: f64,
    pub end: f64,
    pub text: String,
    pub italic: bool,
    /// ASS tracks: `Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text` with the override tags, for the styled renderer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct EmbeddedTrack {
    /// 0-based among the subtitle tracks of the file.
    pub index: usize,
    /// ISO 639 code as stored ("eng"); empty when unknown ("und" is dropped).
    pub language: String,
    pub name: String,
    pub default: bool,
    pub forced: bool,
    /// Picture subtitles: listed, not readable (cues stay empty).
    pub image: bool,
    pub codec: String,
    pub cues: Vec<SubCue>,
    /// ASS / SSA tracks: the script header (CodecPrivate: [Script Info], styles).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub header: String,
}

/// All subtitle tracks of a video file; an empty list for other formats.
pub fn read(path: &Path) -> io::Result<Vec<EmbeddedTrack>> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    let mut head = [0u8; 12];
    let n = f.read(&mut head)?;
    f.seek(SeekFrom::Start(0))?;
    if mkv::is_mkv(&head[..n]) {
        return read_mkv(f, len);
    }
    if n >= 12 && matches!(&head[4..8], b"ftyp" | b"moov" | b"free" | b"mdat" | b"wide") {
        return read_mp4(f, len);
    }
    Ok(Vec::new())
}

/// A font stored as an MKV attachment: where its bytes are in the file (the Viewer reads them by range and loads them for that video only).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AttachedFont {
    pub name: String,
    pub offset: u64,
    pub len: u64,
}

const ATTACHMENTS_ID: u32 = 0x1941_A469;
const ATTACHED_FILE: u32 = 0x61A7;
const FILE_NAME: u32 = 0x466E;
const FILE_DATA: u32 = 0x465C;

/// The fonts attached to an MKV (empty for other files). Clusters are seeked over.
pub fn fonts(path: &Path) -> io::Result<Vec<AttachedFont>> {
    let f = File::open(path)?;
    let len = f.metadata()?.len();
    let mut s = Src { r: BufReader::with_capacity(32 << 10, f), pos: 0, len };
    let mut head = [0u8; 4];
    if s.read(&mut head).is_err() || !mkv::is_mkv(&head) {
        return Ok(Vec::new());
    }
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
    let mut out = Vec::new();
    let _: io::Result<()> = (|| {
        while s.pos < seg_end && s.pos < s.len {
            let id = s.id()?;
            let Some(size) = s.size()? else { return Ok(()) };
            match id {
                ATTACHMENTS_ID => {
                    let end = s.pos.saturating_add(size).min(s.len);
                    while s.pos < end {
                        let cid = s.id()?;
                        let cn = s.known_size()?;
                        let ce = s.pos.saturating_add(cn).min(end);
                        if cid == ATTACHED_FILE {
                            let (mut name, mut off, mut flen) = (String::new(), 0u64, 0u64);
                            while s.pos < ce {
                                let id2 = s.id()?;
                                let n2 = s.known_size()?;
                                match id2 {
                                    FILE_NAME => name = mkv::string(&s.bytes(n2, 4096)?),
                                    FILE_DATA => {
                                        off = s.pos;
                                        flen = n2;
                                        s.skip(n2)?;
                                    }
                                    _ => s.skip(n2)?,
                                }
                            }
                            let l = name.to_ascii_lowercase();
                            if flen > 0 && flen <= 48 << 20 && (l.ends_with(".ttf") || l.ends_with(".otf") || l.ends_with(".ttc")) && out.len() < 96 {
                                out.push(AttachedFont { name, offset: off, len: flen });
                            }
                        } else {
                            s.skip(cn)?;
                        }
                        if s.pos < ce {
                            s.skip(ce - s.pos)?;
                        }
                    }
                    if !out.is_empty() {
                        return Ok(());
                    }
                }
                CLUSTER if !out.is_empty() => return Ok(()),
                _ => s.skip(size)?,
            }
        }
        Ok(())
    })();
    Ok(out)
}

// -------------------------------------------------------------- text cleaning

/// ASS/SSA text: override tags dropped, `\N` a line break, `\h` a space.
/// Returns (text, italic); None for vector drawings.
fn clean_ass(raw: &str) -> Option<(String, bool)> {
    let mut italic = false;
    let mut out = String::new();
    let mut rest = raw;
    while let Some(i) = rest.find('{') {
        out.push_str(&rest[..i]);
        match rest[i..].find('}') {
            Some(j) => {
                let tag = &rest[i + 1..i + j];
                if tag.contains("\\i1") {
                    italic = true;
                }
                if let Some(k) = tag.find("\\p") {
                    if tag[k + 2..].chars().next().is_some_and(|c| ('1'..='9').contains(&c)) {
                        return None;
                    }
                }
                rest = &rest[i + j + 1..];
            }
            None => {
                out.push_str(&rest[i..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    Some((finish(&out.replace("\\N", "\n").replace("\\n", "\n").replace("\\h", " ")), italic))
}

/// Plain / WebVTT text: simple tags dropped, entities decoded.
fn clean_plain(raw: &str) -> (String, bool) {
    let italic = raw.trim_start().starts_with("<i>");
    let mut out = String::new();
    let mut in_tag = false;
    for c in raw.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    let out = out.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");
    (finish(&out), italic)
}

fn finish(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n").split('\n').map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
}

fn lang_clean(l: &str) -> String {
    let l = l.trim_matches('\0').trim();
    if l.eq_ignore_ascii_case("und") {
        String::new()
    } else {
        l.to_string()
    }
}

// ----------------------------------------------------------------------- MKV

const TRACKS: u32 = 0x1654_AE6B;
const INFO: u32 = 0x1549_A966;
const CLUSTER: u32 = 0x1F43_B675;
const SEGMENT: u32 = 0x1853_8067;
const EBML: u32 = 0x1A45_DFA3;
const TRACK_ENTRY: u32 = 0xAE;
const TRACK_NUMBER: u32 = 0xD7;
const TRACK_TYPE: u32 = 0x83;
const CODEC_ID: u32 = 0x86;
const LANGUAGE: u32 = 0x22_B59C;
const LANGUAGE_BCP47: u32 = 0x22_B59D;
const NAME: u32 = 0x536E;
const CODEC_PRIVATE: u32 = 0x63A2;
const FLAG_DEFAULT: u32 = 0x88;
const FLAG_FORCED: u32 = 0x55AA;
const CONTENT_ENCODINGS: u32 = 0x6D80;
const TIMESTAMP_SCALE: u32 = 0x2A_D7B1;
const TIMESTAMP: u32 = 0xE7;
const SIMPLE_BLOCK: u32 = 0xA3;
const BLOCK_GROUP: u32 = 0xA0;
const BLOCK: u32 = 0xA1;
const BLOCK_DURATION: u32 = 0x9B;

#[derive(PartialEq, Clone, Copy)]
enum Kind {
    Utf8,
    Ass,
    Vtt,
}

struct MTrack {
    number: u64,
    kind: Option<Kind>,
    out: EmbeddedTrack,
}

fn mkv_tracks(data: &[u8]) -> Vec<MTrack> {
    let mut v = Vec::new();
    for (id, e) in mkv::elems(data) {
        if id != TRACK_ENTRY {
            continue;
        }
        let (mut number, mut ttype, mut codec, mut lang, mut bcp, mut name) = (0, 0, String::new(), String::new(), String::new(), String::new());
        let (mut default, mut forced, mut encoded) = (true, false, false);
        let mut private = String::new();
        for (id, x) in mkv::elems(e) {
            match id {
                TRACK_NUMBER => number = mkv::uint(x).unwrap_or(0),
                TRACK_TYPE => ttype = mkv::uint(x).unwrap_or(0),
                CODEC_ID => codec = mkv::string(x),
                LANGUAGE => lang = mkv::string(x),
                LANGUAGE_BCP47 => bcp = mkv::string(x),
                NAME => name = mkv::string(x),
                CODEC_PRIVATE => private = String::from_utf8_lossy(x).to_string(),
                FLAG_DEFAULT => default = mkv::uint(x).unwrap_or(1) != 0,
                FLAG_FORCED => forced = mkv::uint(x).unwrap_or(0) != 0,
                CONTENT_ENCODINGS => encoded = true,
                _ => {}
            }
        }
        if ttype != 17 {
            continue;
        }
        let kind = match codec.as_str() {
            "S_TEXT/UTF8" | "S_TEXT/ASCII" => Some(Kind::Utf8),
            "S_TEXT/ASS" | "S_TEXT/SSA" => Some(Kind::Ass),
            "S_TEXT/WEBVTT" => Some(Kind::Vtt),
            _ => None,
        };
        let image = matches!(codec.as_str(), "S_HDMV/PGS" | "S_VOBSUB" | "S_DVBSUB" | "S_HDMV/TEXTST");
        if kind.is_none() && !image {
            continue;
        }
        if encoded && kind.is_some() {
            continue; // compressed blocks: not readable here
        }
        let language = if !bcp.is_empty() { lang_clean(&bcp) } else { lang_clean(&lang) };
        let index = v.len();
        v.push(MTrack { number, kind, out: EmbeddedTrack { index, language, name, default, forced, image, codec, cues: Vec::new(), header: if kind == Some(Kind::Ass) { private } else { String::new() } } });
    }
    v
}

fn read_mkv(f: File, len: u64) -> io::Result<Vec<EmbeddedTrack>> {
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
    let mut scale = 1_000_000u64;
    let mut tracks: Option<Vec<MTrack>> = None;
    let mut pending: Option<u32> = None;
    // A damaged or cut file keeps what was read before the break.
    let _: io::Result<()> = (|| {
        while s.pos < seg_end {
            let id = match pending.take() {
                Some(id) => id,
                None if s.pos >= s.len => return Ok(()),
                None => s.id()?,
            };
            let size = s.size()?;
            match id {
                INFO | TRACKS => {
                    let n = size.ok_or_else(|| bad("unknown-size header"))?;
                    let data = s.bytes(n, 64 << 20)?;
                    if id == INFO {
                        for (id, v) in mkv::elems(&data) {
                            if id == TIMESTAMP_SCALE {
                                scale = mkv::uint(v).filter(|&x| x > 0).unwrap_or(scale);
                            }
                        }
                    } else if tracks.is_none() {
                        tracks = Some(mkv_tracks(&data));
                    }
                }
                CLUSTER => {
                    // No readable subtitle track: nothing more to find.
                    if tracks.as_ref().map_or(true, |t| t.iter().all(|t| t.kind.is_none())) {
                        return Ok(());
                    }
                    pending = cluster(&mut s, size, seg_end, scale, tracks.as_mut().expect("checked")).map_err(|e| e)?;
                }
                EBML | SEGMENT => return Ok(()),
                _ => s.skip(size.ok_or_else(|| bad("unknown size"))?)?,
            }
        }
        Ok(())
    })();
    Ok(tracks
        .unwrap_or_default()
        .into_iter()
        .map(|mut t| {
            t.out.cues.sort_by(|a, b| a.start.total_cmp(&b.start));
            t.out
        })
        .collect())
}

/// One Cluster. An unknown-size Cluster ends where a top-level element starts;
/// that ID goes back to the Segment loop.
fn cluster<R: Read + Seek>(s: &mut Src<R>, size: Option<u64>, seg_end: u64, scale: u64, tracks: &mut [MTrack]) -> io::Result<Option<u32>> {
    let end = size.map_or(seg_end, |n| s.pos.saturating_add(n).min(seg_end));
    let mut ts = 0i64;
    while s.pos < end {
        if size.is_none() && s.pos >= s.len {
            return Ok(None);
        }
        let id = s.id()?;
        if size.is_none() && mkv::TOP_LEVEL.contains(&id) {
            return Ok(Some(id));
        }
        let n = s.known_size()?;
        let child_end = s.pos.checked_add(n).filter(|&e| e <= end && e <= s.len).ok_or_else(|| bad("element runs past its Cluster"))?;
        match id {
            TIMESTAMP => ts = s.uint(n)? as i64,
            SIMPLE_BLOCK => {
                if let Some((t, data, rel)) = block(s, child_end, tracks)? {
                    push(&mut tracks[t], &data, ts + rel, None, scale);
                }
            }
            BLOCK_GROUP => {
                let mut found = None;
                let mut dur = None;
                while s.pos < child_end {
                    let cid = s.id()?;
                    let cn = s.known_size()?;
                    let ce = s.pos.checked_add(cn).filter(|&e| e <= child_end).ok_or_else(|| bad("element runs past its BlockGroup"))?;
                    match cid {
                        BLOCK => found = block(s, ce, tracks)?,
                        BLOCK_DURATION => dur = Some(s.uint(cn)?),
                        _ => s.skip(cn)?,
                    }
                }
                if let Some((t, data, rel)) = found {
                    push(&mut tracks[t], &data, ts + rel, dur, scale);
                }
            }
            _ => s.skip(n)?,
        }
        if s.pos < child_end {
            s.skip(child_end - s.pos)?;
        }
    }
    Ok(None)
}

fn secs(ticks: i64, scale: u64) -> f64 {
    ticks as f64 * scale as f64 / 1e9
}

/// A Block / SimpleBlock: peeks the track, reads the payload only for a
/// readable subtitle track (index, payload, relative time), seeks past it
/// otherwise.
fn block<R: Read + Seek>(s: &mut Src<R>, end: u64, tracks: &[MTrack]) -> io::Result<Option<(usize, Vec<u8>, i64)>> {
    let track = s.vint()?.0;
    let mut h = [0u8; 3];
    s.read(&mut h)?;
    let rel = i16::from_be_bytes([h[0], h[1]]) as i64;
    let laced = (h[2] >> 1) & 3 != 0;
    let hit = tracks.iter().position(|t| t.number == track && t.kind.is_some());
    let left = end.checked_sub(s.pos).ok_or_else(|| bad("broken block"))?;
    match hit {
        Some(i) if !laced && left <= 1 << 20 => Ok(Some((i, s.bytes(left, 1 << 20)?, rel))),
        _ => {
            s.skip(left)?;
            Ok(None)
        }
    }
}

fn push(t: &mut MTrack, data: &[u8], ticks: i64, dur: Option<u64>, scale: u64) {
    let raw = String::from_utf8_lossy(data);
    let start = secs(ticks, scale).max(0.0);
    let end = start + dur.map_or(3.0, |d| secs(d as i64, scale));
    let mut keep = None;
    let (text, italic) = match t.kind {
        Some(Kind::Ass) => {
            // ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text
            let body = raw.splitn(9, ',').nth(8).unwrap_or("");
            match clean_ass(body) {
                Some(x) => {
                    keep = raw.split_once(',').map(|(_, r)| r.trim_end_matches(&['\r', '\n'][..]).to_string());
                    x
                }
                None => return,
            }
        }
        _ => clean_plain(&raw),
    };
    if !text.is_empty() && end > start {
        t.out.cues.push(SubCue { start, end, text, italic, raw: keep });
    }
}

// ----------------------------------------------------------------------- MP4

fn read_mp4(mut f: File, len: u64) -> io::Result<Vec<EmbeddedTrack>> {
    // Top level: find moov, seek over everything else (mdat is the big one).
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
    let Some(moov) = moov else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    let chap_ids: Vec<u32> = mp4::children(&moov)
        .filter(|(t, _)| t == b"trak")
        .filter_map(|(_, trak)| mp4::child(trak, b"tref").and_then(|r| mp4::child(r, b"chap")))
        .flat_map(|c| (0..c.len() / 4).filter_map(move |i| be32(c, i * 4)))
        .collect();
    for (t, trak) in mp4::children(&moov) {
        if &t != b"trak" {
            continue;
        }
        let id = mp4::child(trak, b"tkhd").and_then(|k| if k.first() == Some(&1) { be32(k, 20) } else { be32(k, 12) }).unwrap_or(0);
        if chap_ids.contains(&id) {
            continue; // a chapter title track is not a subtitle
        }
        if let Some(track) = mp4_track(&mut f, trak, out.len(), false)? {
            out.push(track);
        }
    }
    Ok(out)
}

fn be32(d: &[u8], at: usize) -> Option<u32> {
    d.get(at..at + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}

fn table(b: &[u8], fields: usize) -> Vec<u32> {
    let n = be32(b, 4).unwrap_or(0) as usize;
    (0..n.saturating_mul(fields)).map_while(|i| be32(b, 8 + i * 4)).collect()
}

/// The titles of a QuickTime chapter track (a text track the `tref/chap` of another track points at).
pub(super) fn chapter_cues(f: &mut File, trak: &[u8]) -> io::Result<Option<Vec<SubCue>>> {
    Ok(mp4_track(f, trak, 0, true)?.map(|t| t.cues))
}

fn mp4_track(f: &mut File, trak: &[u8], index: usize, chapters: bool) -> io::Result<Option<EmbeddedTrack>> {
    let Some(mdia) = mp4::child(trak, b"mdia") else { return Ok(None) };
    let hdlr = mp4::child(mdia, b"hdlr").unwrap_or(&[]);
    if !matches!(hdlr.get(8..12), Some(b"sbtl" | b"text" | b"subt" | b"subp")) {
        return Ok(None);
    }
    let Some(stbl) = mp4::child(mdia, b"minf").and_then(|m| mp4::child(m, b"stbl")) else { return Ok(None) };
    let Some(stsd) = mp4::child(stbl, b"stsd") else { return Ok(None) };
    let fmt: [u8; 4] = stsd.get(12..16).and_then(|s| s.try_into().ok()).unwrap_or([0; 4]);
    let text = &fmt == b"tx3g" || (chapters && &fmt == b"text");
    let image = &fmt == b"mp4s" || &fmt == b"subp";
    if !text && !image {
        return Ok(None);
    }
    let mdhd = mp4::child(mdia, b"mdhd").unwrap_or(&[]);
    let v1 = mdhd.first() == Some(&1);
    let (timescale, lang) = if v1 { (be32(mdhd, 20).unwrap_or(1000), mdhd.get(32..34)) } else { (be32(mdhd, 12).unwrap_or(1000), mdhd.get(20..22)) };
    let language = lang
        .map(|l| {
            let c = u16::from_be_bytes([l[0], l[1]]);
            [(c >> 10) & 31, (c >> 5) & 31, c & 31].iter().map(|&x| (x as u8 + 0x60) as char).collect::<String>()
        })
        .filter(|l| l.chars().all(|c| c.is_ascii_lowercase()))
        .map(|l| lang_clean(&l))
        .unwrap_or_default();
    let tkhd = mp4::child(trak, b"tkhd").unwrap_or(&[]);
    let default = tkhd.get(3).map_or(true, |f| f & 1 != 0);
    // The handler name is usually a tool's boilerplate ("SubtitleHandler"): not a real name.
    let name = String::from_utf8_lossy(hdlr.get(24..).unwrap_or(&[])).trim_matches(|c: char| c == '\0' || c.is_control()).to_string();
    let name = if name.to_ascii_lowercase().contains("handler") || name.eq_ignore_ascii_case("subtitle") { String::new() } else { name };
    let mut tr = EmbeddedTrack { index, language, name, default, forced: false, image, codec: String::from_utf8_lossy(&fmt).to_string(), cues: Vec::new(), header: String::new() };
    if image {
        return Ok(Some(tr));
    }

    let sizes: Vec<u32> = match mp4::child(stbl, b"stsz") {
        Some(b) => {
            let fixed = be32(b, 4).unwrap_or(0);
            let n = be32(b, 8).unwrap_or(0) as usize;
            if fixed != 0 {
                vec![fixed; n.min(5_000_000)]
            } else {
                (0..n).map_while(|i| be32(b, 12 + i * 4)).collect()
            }
        }
        None => Vec::new(),
    };
    let stts = mp4::child(stbl, b"stts").map(|b| table(b, 2)).unwrap_or_default();
    let stsc = mp4::child(stbl, b"stsc").map(|b| table(b, 3)).unwrap_or_default();
    let offsets: Vec<u64> = if let Some(b) = mp4::child(stbl, b"stco") {
        table(b, 1).into_iter().map(u64::from).collect()
    } else if let Some(b) = mp4::child(stbl, b"co64") {
        let n = be32(b, 4).unwrap_or(0) as usize;
        (0..n).map_while(|i| b.get(8 + i * 8..16 + i * 8).map(|s| u64::from_be_bytes(s.try_into().expect("8")))).collect()
    } else {
        Vec::new()
    };
    let mut durs = stts.chunks(2).filter(|c| c.len() == 2).flat_map(|c| std::iter::repeat(c[1]).take(c[0] as usize));
    let mut dts = 0u64;
    let mut s = 0usize;
    let ts = timescale.max(1) as f64;
    for (ci, &off) in offsets.iter().enumerate() {
        let no = ci as u32 + 1;
        let spc = stsc.chunks(3).filter(|e| e.len() == 3).take_while(|e| e[0] <= no).last().map_or(0, |e| e[1]);
        let mut o = off;
        for _ in 0..spc {
            if s >= sizes.len() {
                break;
            }
            let d = durs.next().unwrap_or(0) as u64;
            let size = sizes[s] as usize;
            if (2..=1 << 20).contains(&size) {
                f.seek(SeekFrom::Start(o))?;
                let mut b = vec![0; size];
                if f.read_exact(&mut b).is_ok() {
                    let n = u16::from_be_bytes([b[0], b[1]]) as usize;
                    if n > 0 && 2 + n <= b.len() {
                        let (text, italic) = clean_plain(&String::from_utf8_lossy(&b[2..2 + n]));
                        if !text.is_empty() {
                            tr.cues.push(SubCue { start: dts as f64 / ts, end: (dts + d) as f64 / ts, text, italic, raw: None });
                        }
                    }
                }
            }
            o += size as u64;
            dts += d;
            s += 1;
        }
    }
    Ok(Some(tr))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::container::testdata;
    use std::process::Command;

    #[test]
    fn ass_blocks_keep_their_styling_line() {
        let mut t = MTrack { number: 1, kind: Some(Kind::Ass), out: EmbeddedTrack { index: 0, language: String::new(), name: String::new(), default: true, forced: false, image: false, codec: "S_TEXT/ASS".into(), cues: Vec::new(), header: String::new() } };
        push(&mut t, b"7,0,Sign,,0,0,0,,{\\an8\\pos(10,20)}Top, left", 1000, Some(2000), 1_000_000);
        let c = &t.out.cues[0];
        assert_eq!(c.text, "Top, left");
        assert_eq!(c.raw.as_deref(), Some("0,Sign,,0,0,0,,{\\an8\\pos(10,20)}Top, left"));
    }

    #[test]
    fn text_cleaning() {
        let (t, i) = clean_ass("{\\i1}Hello{\\i0}\\Nworld\\hok").unwrap();
        assert_eq!(t, "Hello\nworld ok");
        assert!(i);
        assert!(clean_ass("{\\p1}m 0 0 l 10 10{\\p0}").is_none());
        assert_eq!(clean_plain("<i>a</i> &amp; b").0, "a & b");
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join("lastshot-softsubs-test");
        std::fs::create_dir_all(&d).unwrap();
        d.join(name)
    }

    fn run(ff: &Path, args: &[&str], out: &Path) -> bool {
        Command::new(ff).args(["-y", "-v", "error"]).args(args).arg(out).status().map(|s| s.success()).unwrap_or(false)
    }

    /// An MKV and an MP4 made with ffmpeg: skipped when no ffmpeg is installed.
    #[test]
    fn reads_attached_fonts() {
        let Some(ff) = testdata::ffmpeg() else { return };
        let font = Path::new("C:/Windows/Fonts/arial.ttf");
        if !font.exists() {
            return;
        }
        let mkv = tmp("fonts.mkv");
        assert!(run(
            &ff,
            &["-f", "lavfi", "-i", "color=c=black:s=64x64:d=2:r=10", "-attach", font.to_str().unwrap(), "-metadata:s:t", "mimetype=font/ttf", "-c:v", "libx264"],
            &mkv
        ));
        let f = fonts(&mkv).unwrap();
        assert_eq!(f.len(), 1);
        assert!(f[0].name.to_lowercase().ends_with(".ttf"));
        let bytes = std::fs::read(&mkv).unwrap();
        let sl = &bytes[f[0].offset as usize..(f[0].offset + f[0].len) as usize];
        assert_eq!(sl, &std::fs::read(font).unwrap()[..]);
    }

    #[test]
    fn reads_mkv_and_mp4_subtitles() {
        let Some(ff) = testdata::ffmpeg() else { return };
        let a = tmp("a.srt");
        let b = tmp("b.srt");
        std::fs::write(&a, "1\n00:00:01,000 --> 00:00:02,500\nHello <i>there</i>\n\n2\n00:00:03,000 --> 00:00:04,000\nSecond\nline\n").unwrap();
        std::fs::write(&b, "1\n00:00:01,000 --> 00:00:02,000\nHola\n").unwrap();
        let (sa, sb) = (a.to_str().unwrap(), b.to_str().unwrap());
        let mkv = tmp("two.mkv");
        assert!(run(
            &ff,
            &["-f", "lavfi", "-i", "color=c=black:s=64x64:d=5:r=10", "-i", sa, "-i", sb, "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:s", "srt", "-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=spa", "-metadata:s:s:1", "title=Spanish", "-disposition:s:0", "0", "-disposition:s:1", "default"],
            &mkv
        ));
        let t = read(&mkv).unwrap();
        assert_eq!(t.len(), 2);
        assert_eq!(t[0].language, "eng");
        assert!(!t[0].default);
        assert_eq!(t[0].cues.len(), 2);
        assert_eq!(t[0].cues[0].text, "Hello there");
        assert!((t[0].cues[0].start - 1.0).abs() < 0.01 && (t[0].cues[0].end - 2.5).abs() < 0.01);
        assert_eq!(t[0].cues[1].text, "Second\nline");
        assert_eq!(t[1].language, "spa");
        assert_eq!(t[1].name, "Spanish");
        assert!(t[1].default);
        assert_eq!(t[1].cues[0].text, "Hola");

        let mp4 = tmp("one.mp4");
        assert!(run(&ff, &["-f", "lavfi", "-i", "color=c=black:s=64x64:d=5:r=10", "-i", sa, "-map", "0", "-map", "1", "-c:v", "libx264", "-c:s", "mov_text", "-metadata:s:s:0", "language=fra"], &mp4));
        let t = read(&mp4).unwrap();
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].language, "fra");
        assert_eq!(t[0].cues.len(), 2);
        assert_eq!(t[0].cues[1].text, "Second\nline");
        assert!((t[0].cues[1].start - 3.0).abs() < 0.01);

        // A file without subtitles, and a non-video file.
        let plain = tmp("plain.mkv");
        assert!(run(&ff, &["-f", "lavfi", "-i", "color=c=black:s=64x64:d=1:r=10", "-c:v", "libx264"], &plain));
        assert!(read(&plain).unwrap().is_empty());
        assert!(read(&a).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(std::env::temp_dir().join("lastshot-softsubs-test"));
    }
}
