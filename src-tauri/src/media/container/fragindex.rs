//! The fragment table of a fragmented MP4 that carries no index of its own
//! (streaming-site downloads, OBS fragmented recordings, our own recordings
//! cut off by a crash): `ftyp`, a small `moov`, then hundreds of `moof`+`mdat`
//! pairs and no `sidx` or `mfra`.
//!
//! WebView2's demuxer (FFmpeg's mov reader) walks every `moof` of such a file
//! before it shows the first frame: one jump per fragment, each one a new
//! read of the file. On a 23 minute, 700 MB episode with 814 fragments that
//! was more than a minute of loading (measured 2026-12-01). This module reads
//! the same table here, from the `moof` headers only (a few KB per fragment,
//! about 20 ms on an SSD), and writes one `sidx` box per track. The media
//! server (`media_server.rs`) serves the file with those boxes after the
//! `moov`, so the player knows every fragment at once: the first frame comes
//! from the first fragment and a seek jumps straight to the right one.
//!
//! Every byte offset in the file is relative (`default-base-is-moof` or the
//! moof itself), so the inserted bytes move nothing the player reads. A file
//! with absolute offsets (`base-data-offset` in `tfhd`) is left alone.
//!
//! The same table also lets the viewer's pre-render read only the fragments
//! around the playhead (`moofs_between`) instead of the whole file.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use super::mp4::{child, children, Rd};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FragTrack {
    pub id: u32,
    pub timescale: u32,
    pub video: bool,
}

/// One track's part of one `moof`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frag {
    /// Where its `moof` starts in the file.
    pub pos: u64,
    pub track: u32,
    /// Decode time of its first sample, in the track's timescale.
    pub dts: u64,
    /// Sum of its sample durations.
    pub dur: u64,
    /// Starts with a key frame.
    pub key: bool,
    /// How many samples it has.
    pub count: u32,
}

#[derive(Debug, Clone)]
pub struct FragIndex {
    pub len: u64,
    /// Where the first `moof` starts: the `sidx` boxes go right before it.
    pub first_moof: u64,
    /// Where the fragments end (the file's end, or an `mfra` at the end).
    pub end: u64,
    pub tracks: Vec<FragTrack>,
    /// In file order.
    pub frags: Vec<Frag>,
}

/// More fragments than one `sidx` can list: the file is served as it is.
const MAX_REFS: usize = 65_535;
/// What one read takes at a box: a `moof` and the `mdat` header after it fit in it.
const PROBE: usize = 4096;
const MAX_MOOF: u64 = 16 << 20;

fn bad(m: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, m.to_string())
}

/// The fragment table, or `None` when the file is not a fragmented MP4 that
/// needs one (a regular MP4, an MP4 that has its own `sidx`, a moov after the
/// fragments, absolute offsets, too many fragments).
pub fn scan(path: &Path) -> io::Result<Option<FragIndex>> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    scan_file(&mut f, len)
}

fn scan_file(f: &mut File, len: u64) -> io::Result<Option<FragIndex>> {
    let mut pos = 0u64;
    let mut buf = vec![0u8; PROBE];
    let mut tracks: Vec<FragTrack> = Vec::new();
    let mut trex: Vec<(u32, u32, u32)> = Vec::new(); // id, default duration, default flags
    let mut next_dts: Vec<(u32, u64)> = Vec::new();
    let mut frags: Vec<Frag> = Vec::new();
    let mut first_moof = 0u64;
    let mut end = len;
    let mut saw_moov = false;
    let mut first = true;
    while pos + 8 <= len {
        f.seek(SeekFrom::Start(pos))?;
        let n = (len - pos).min(PROBE as u64) as usize;
        f.read_exact(&mut buf[..n])?;
        let mut size = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as u64;
        let t: [u8; 4] = buf[4..8].try_into().expect("4 bytes");
        let mut hdr = 8u64;
        if size == 1 {
            if n < 16 {
                break;
            }
            size = u64::from_be_bytes(buf[8..16].try_into().expect("8 bytes"));
            hdr = 16;
        } else if size == 0 {
            size = len - pos;
        }
        if size < hdr || !t.iter().all(|c| c.is_ascii_graphic() || *c == b' ') {
            break; // garbage or a half-written header: the fragments end here
        }
        if first {
            first = false;
            if !matches!(&t, b"ftyp" | b"styp" | b"moov" | b"free" | b"skip") {
                return Ok(None);
            }
        }
        match &t {
            b"sidx" => return Ok(None), // it has its own index
            b"moov" => {
                if saw_moov || !frags.is_empty() || size > 64 << 20 {
                    return Ok(None);
                }
                saw_moov = true;
                let body = read_body(f, pos, hdr, size, n, &buf)?;
                if child(&body, b"mvex").is_none() {
                    return Ok(None); // a regular MP4: its sample tables are the index
                }
                tracks = parse_tracks(&body)?;
                trex = parse_trex(&body)?;
            }
            b"moof" => {
                if !saw_moov || size > MAX_MOOF {
                    return Ok(None);
                }
                if pos + size > len {
                    break; // a moof cut off by a crash: the fragments end before it
                }
                if frags.is_empty() {
                    first_moof = pos;
                }
                let body = read_body(f, pos, hdr, size, n, &buf)?;
                if !parse_moof(pos, &body, &tracks, &trex, &mut next_dts, &mut frags)? {
                    return Ok(None); // absolute offsets: inserting bytes would break them
                }
            }
            b"mfra" if !frags.is_empty() => {
                end = pos;
            }
            _ => {}
        }
        if pos.saturating_add(size) > len {
            break; // cut off: the last fragment reaches the end of the file
        }
        pos += size;
    }
    if !saw_moov || frags.is_empty() || tracks.is_empty() {
        return Ok(None);
    }
    for t in &tracks {
        if frags.iter().filter(|f| f.track == t.id).count() > MAX_REFS {
            return Ok(None);
        }
    }
    // Only tracks that have fragments get a sidx.
    tracks.retain(|t| frags.iter().any(|f| f.track == t.id));
    Ok(Some(FragIndex { len, first_moof, end, tracks, frags }))
}

fn read_body(f: &mut File, pos: u64, hdr: u64, size: u64, have: usize, buf: &[u8]) -> io::Result<Vec<u8>> {
    let body_len = (size - hdr) as usize;
    if (hdr as usize + body_len) <= have {
        return Ok(buf[hdr as usize..hdr as usize + body_len].to_vec());
    }
    let mut v = vec![0u8; body_len];
    f.seek(SeekFrom::Start(pos + hdr))?;
    f.read_exact(&mut v)?;
    Ok(v)
}

fn parse_tracks(moov: &[u8]) -> io::Result<Vec<FragTrack>> {
    let mut out = Vec::new();
    for (t, trak) in children(moov) {
        if &t != b"trak" {
            continue;
        }
        let tkhd = child(trak, b"tkhd").ok_or_else(|| bad("trak without tkhd"))?;
        let mut r = Rd::new(tkhd);
        let (v, _) = r.full()?;
        r.skip(if v == 1 { 16 } else { 8 })?;
        let id = r.u32()?;
        let mdia = child(trak, b"mdia").ok_or_else(|| bad("trak without mdia"))?;
        let mdhd = child(mdia, b"mdhd").ok_or_else(|| bad("mdia without mdhd"))?;
        let mut r = Rd::new(mdhd);
        let (v, _) = r.full()?;
        r.skip(if v == 1 { 16 } else { 8 })?;
        let timescale = r.u32()?.max(1);
        let video = child(mdia, b"hdlr").and_then(|h| h.get(8..12)).is_some_and(|k| k == b"vide");
        out.push(FragTrack { id, timescale, video });
    }
    Ok(out)
}

fn parse_trex(moov: &[u8]) -> io::Result<Vec<(u32, u32, u32)>> {
    let mut out = Vec::new();
    if let Some(mvex) = child(moov, b"mvex") {
        for (t, b) in children(mvex) {
            if &t == b"trex" {
                let mut r = Rd::new(b);
                r.full()?;
                let id = r.u32()?;
                r.u32()?; // sample description index
                let dur = r.u32()?;
                r.u32()?; // size
                let flags = r.u32()?;
                out.push((id, dur, flags));
            }
        }
    }
    Ok(out)
}

/// Adds the fragments of one `moof`; false when it uses absolute offsets.
fn parse_moof(pos: u64, body: &[u8], tracks: &[FragTrack], trex: &[(u32, u32, u32)], next_dts: &mut Vec<(u32, u64)>, out: &mut Vec<Frag>) -> io::Result<bool> {
    for (t, traf) in children(body) {
        if &t != b"traf" {
            continue;
        }
        let tfhd = child(traf, b"tfhd").ok_or_else(|| bad("traf without tfhd"))?;
        let mut r = Rd::new(tfhd);
        let (_, flags) = r.full()?;
        let id = r.u32()?;
        if flags & 0x1 != 0 {
            return Ok(false);
        }
        if flags & 0x2 != 0 {
            r.u32()?;
        }
        let d = trex.iter().find(|x| x.0 == id).map(|x| (x.1, x.2)).unwrap_or((0, 0));
        let def_dur = if flags & 0x8 != 0 { r.u32()? } else { d.0 };
        if flags & 0x10 != 0 {
            r.u32()?;
        }
        let def_flags = if flags & 0x20 != 0 { r.u32()? } else { d.1 };
        if !tracks.iter().any(|t| t.id == id) {
            continue;
        }
        let dts = match child(traf, b"tfdt") {
            Some(b) => {
                let mut r = Rd::new(b);
                let (v, _) = r.full()?;
                if v == 1 {
                    r.u64()?
                } else {
                    r.u32()? as u64
                }
            }
            None => next_dts.iter().find(|x| x.0 == id).map(|x| x.1).unwrap_or(0),
        };
        let mut dur = 0u64;
        let mut count = 0u32;
        let mut first_flags: Option<u32> = None;
        for (t, trun) in children(traf) {
            if &t != b"trun" {
                continue;
            }
            let mut r = Rd::new(trun);
            let (_, fl) = r.full()?;
            let n = r.u32()?;
            count = count.saturating_add(n);
            if fl & 0x1 != 0 {
                r.u32()?;
            }
            let ff = if fl & 0x4 != 0 { Some(r.u32()?) } else { None };
            for i in 0..n {
                let sd = if fl & 0x100 != 0 { r.u32()? } else { def_dur };
                if fl & 0x200 != 0 {
                    r.u32()?;
                }
                let sf = if fl & 0x400 != 0 { Some(r.u32()?) } else { None };
                if fl & 0x800 != 0 {
                    r.u32()?;
                }
                if first_flags.is_none() && i == 0 {
                    first_flags = Some(ff.or(sf).unwrap_or(def_flags));
                }
                dur += sd as u64;
            }
        }
        match next_dts.iter_mut().find(|x| x.0 == id) {
            Some(x) => x.1 = dts + dur,
            None => next_dts.push((id, dts + dur)),
        }
        let key = first_flags.is_some_and(|f| f & 0x0001_0000 == 0);
        out.push(Frag { pos, track: id, dts, dur, key, count });
    }
    Ok(true)
}

impl FragIndex {
    /// The `sidx` boxes to put at `first_moof`: one per track, the video
    /// track's last (WebView2's demuxer only treats the index as complete
    /// that way, measured 2026-12-01). Each lists that track's fragments as
    /// back-to-back spans from its `moof` to its next one (the other tracks'
    /// fragments in between belong to the span), the last up to `end`.
    pub fn sidx_boxes(&self) -> Vec<u8> {
        let mut order: Vec<&FragTrack> = self.tracks.iter().filter(|t| !t.video).collect();
        order.extend(self.tracks.iter().filter(|t| t.video));
        let per: Vec<Vec<&Frag>> = order.iter().map(|t| self.frags.iter().filter(|f| f.track == t.id).collect()).collect();
        let sizes: Vec<u64> = per.iter().map(|fr| 40 + fr.len() as u64 * 12).collect();
        let mut after: u64 = sizes.iter().sum();
        let mut out = Vec::with_capacity(after as usize);
        for (k, t) in order.iter().enumerate() {
            let fr = &per[k];
            after -= sizes[k];
            out.extend_from_slice(&(sizes[k] as u32).to_be_bytes());
            out.extend_from_slice(b"sidx");
            out.extend_from_slice(&0x0100_0000u32.to_be_bytes()); // version 1
            out.extend_from_slice(&t.id.to_be_bytes());
            out.extend_from_slice(&t.timescale.to_be_bytes());
            out.extend_from_slice(&fr[0].dts.to_be_bytes());
            // From the end of this box to the track's first moof: the later sidx boxes, then the gap.
            out.extend_from_slice(&(after + (fr[0].pos - self.first_moof)).to_be_bytes());
            out.extend_from_slice(&0u16.to_be_bytes());
            out.extend_from_slice(&(fr.len() as u16).to_be_bytes());
            for (i, f) in fr.iter().enumerate() {
                let stop = fr.get(i + 1).map(|n| n.pos).unwrap_or(self.end);
                let span = (stop - f.pos).min(0x7FFF_FFFF) as u32;
                out.extend_from_slice(&span.to_be_bytes());
                out.extend_from_slice(&(f.dur.min(u32::MAX as u64) as u32).to_be_bytes());
                out.extend_from_slice(&(if f.key { 0x9000_0000u32 } else { 0 }).to_be_bytes());
            }
        }
        out
    }

    /// The video track's duration in seconds (first decode time to the end of the last fragment).
    pub fn video_seconds(&self) -> Option<f64> {
        let t = self.tracks.iter().find(|t| t.video)?;
        let fr: Vec<&Frag> = self.frags.iter().filter(|f| f.track == t.id).collect();
        let (a, b) = (fr.first()?, fr.last()?);
        Some((b.dts + b.dur).saturating_sub(a.dts) as f64 / t.timescale as f64)
    }

    /// How many video samples (frames) the fragments hold.
    pub fn video_samples(&self) -> u64 {
        let Some(t) = self.tracks.iter().find(|t| t.video) else { return 0 };
        self.frags.iter().filter(|f| f.track == t.id).map(|f| f.count as u64).sum()
    }

    /// The `moof` positions whose video covers `from`..`to` seconds (from the
    /// key fragment at or before `from`), with the other tracks' moofs in
    /// between. For reading only that part of the file.
    pub fn moofs_between(&self, from: f64, to: f64) -> Vec<u64> {
        let Some(t) = self.tracks.iter().find(|t| t.video) else { return Vec::new() };
        let ts = t.timescale as f64;
        let vid: Vec<&Frag> = self.frags.iter().filter(|f| f.track == t.id).collect();
        let Some(base) = vid.first().map(|f| f.dts) else { return Vec::new() };
        let at = |s: f64| base + (s.max(0.0) * ts) as u64;
        let (a, b) = (at(from), at(to.max(from)));
        // The last key fragment that starts at or before `from`.
        let mut start = 0usize;
        for (i, f) in vid.iter().enumerate() {
            if f.dts > a {
                break;
            }
            if f.key {
                start = i;
            }
        }
        let mut stop = start;
        while stop + 1 < vid.len() && vid[stop + 1].dts <= b {
            stop += 1;
        }
        let (lo, hi) = (vid[start].pos, vid.get(stop + 1).map(|f| f.pos).unwrap_or(u64::MAX));
        let mut out: Vec<u64> = self.frags.iter().filter(|f| f.pos >= lo && f.pos < hi).map(|f| f.pos).collect();
        out.dedup();
        out
    }
}

/// Fragment tables of the files opened lately, by path, size and change time.
type Key = (PathBuf, u64, Option<std::time::SystemTime>);
fn cache() -> &'static Mutex<Vec<(Key, Option<Arc<FragIndex>>)>> {
    static C: OnceLock<Mutex<Vec<(Key, Option<Arc<FragIndex>>)>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(Vec::new()))
}

/// `scan`, remembered for the last 16 files (a file that changed is read again).
pub fn cached(path: &Path) -> Option<Arc<FragIndex>> {
    let meta = std::fs::metadata(path).ok()?;
    let key: Key = (path.to_path_buf(), meta.len(), meta.modified().ok());
    if let Some(hit) = cache().lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(k, _)| *k == key) {
        return hit.1.clone();
    }
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let v = if matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "m4a" | "3gp" | "f4v" | "ismv") { scan(path).ok().flatten().map(Arc::new) } else { None };
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    c.retain(|(k, _)| k.0 != key.0);
    c.push((key, v.clone()));
    if c.len() > 16 {
        c.remove(0);
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::container::mp4::tests::{tmp, write_av};
    use crate::media::container::mp4::Mode;

    #[test]
    fn a_crash_left_recording_gets_a_table_and_a_sidx_per_track() {
        let p = tmp("frag-index.mp4");
        let mut w = write_av(&p, Mode::Hybrid, 4, true);
        w.flush().unwrap();
        drop(w); // never finished: fragmented, no index
        let ix = scan(&p).unwrap().expect("a fragmented file without sidx");
        assert_eq!(ix.tracks.len(), 2);
        assert!(ix.tracks.iter().any(|t| t.video));
        let v = ix.tracks.iter().find(|t| t.video).unwrap();
        let vf: Vec<&Frag> = ix.frags.iter().filter(|f| f.track == v.id).collect();
        assert!(vf.len() >= 2, "{vf:?}");
        assert!(vf[0].key);
        assert!((ix.video_seconds().unwrap() - 4.0).abs() < 0.05, "{:?}", ix.video_seconds());
        assert_eq!(ix.video_samples(), 120);
        // Decode times run on without gaps.
        for w in vf.windows(2) {
            assert_eq!(w[0].dts + w[0].dur, w[1].dts);
        }
        // The sidx boxes: audio first, video last; every span starts on a moof and they end at the file's end.
        let s = ix.sidx_boxes();
        let bytes = std::fs::read(&p).unwrap();
        let mut at = 0usize;
        let mut ids = Vec::new();
        while at < s.len() {
            let size = u32::from_be_bytes(s[at..at + 4].try_into().unwrap()) as usize;
            assert_eq!(&s[at + 4..at + 8], b"sidx");
            ids.push(u32::from_be_bytes(s[at + 12..at + 16].try_into().unwrap()));
            let first_off = u64::from_be_bytes(s[at + 28..at + 36].try_into().unwrap());
            let n = u16::from_be_bytes(s[at + 38..at + 40].try_into().unwrap()) as usize;
            assert_eq!(size, 40 + n * 12);
            // In the served file: the end of this box + first_off is a moof (offsets shifted by the inserted bytes).
            let mut v = (ix.first_moof as usize + at + size) as u64 + first_off;
            for i in 0..n {
                let orig = (v - s.len() as u64) as usize;
                assert_eq!(&bytes[orig + 4..orig + 8], b"moof", "reference {i}");
                v += (u32::from_be_bytes(s[at + 40 + i * 12..at + 44 + i * 12].try_into().unwrap()) & 0x7FFF_FFFF) as u64;
            }
            assert_eq!(v, bytes.len() as u64 + s.len() as u64, "the last span ends at the end of the served file");
            at += size;
        }
        assert_eq!(*ids.last().unwrap(), v.id, "the video sidx comes last");
        // Only the fragments around 2-3 s, from a key fragment.
        let part = ix.moofs_between(2.2, 2.8);
        assert!(!part.is_empty() && part.len() < ix.frags.len());
        let first = ix.frags.iter().find(|f| f.pos == part[0] && f.track == v.id).unwrap();
        assert!(first.key && first.dts as f64 / v.timescale as f64 <= 2.2 + 1e-6);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn regular_and_finished_files_need_no_table() {
        let p = tmp("frag-index-regular.mp4");
        let w = write_av(&p, Mode::Hybrid, 2, true);
        w.finish().unwrap();
        assert!(scan(&p).unwrap().is_none());
        std::fs::write(&p, b"not a video at all, just text").unwrap();
        assert!(scan(&p).unwrap().is_none());
        std::fs::write(&p, b"").unwrap();
        assert!(scan(&p).unwrap().is_none());
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn a_file_cut_off_mid_fragment_still_gets_its_whole_fragments() {
        let p = tmp("frag-index-cut.mp4");
        let mut w = write_av(&p, Mode::Hybrid, 3, true);
        w.flush().unwrap();
        drop(w);
        let len = std::fs::metadata(&p).unwrap().len();
        let f = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
        f.set_len(len - 100).unwrap();
        drop(f);
        let ix = scan(&p).unwrap().expect("still indexed");
        assert_eq!(ix.end, len - 100);
        let _ = std::fs::remove_file(&p);
    }
}
