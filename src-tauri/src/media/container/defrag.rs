//! A fragmented MP4 served as a regular one: a full `moov` built from the
//! fragments' own tables (no media bytes move or are copied).
//!
//! Why (measured on the real exe 2026-12-06, a 735 MB never-finished 1080p60
//! recording): with only `sidx` boxes, WebView2's demuxer reads the sample
//! tables of the fragments one by one as it needs them, and a seek after some
//! of them were read lands in the wrong fragment while `currentTime` says the
//! target. A paused bar click at 45 s showed the frame of 22.7 s, at 100 s the
//! frame of 52 s; a second seek to the same time kept the wrong frame. A
//! regular MP4 of the same video (one `moov` with every sample) seeks exactly.
//!
//! So the media server replaces the file's small `moov` with one that lists
//! every sample of every fragment (`stts`, `ctts`, `stss`, `stsz`, `stsc`,
//! `co64`, no `mvex`): the player sees a regular MP4 whose samples sit where
//! they are in the file (offsets moved by the size difference of the `moov`).
//! The `moof` boxes (and an `mfra` at the end) are served renamed `free`: FFmpeg
//! reads on past the `moov` to the first `mdat`, and a `moof` whose track has
//! no `trex` any more fails the whole file ("open context failed", seen on the
//! real exe 2026-12-06). A 3 minute 60 fps
//! file gets about 60 KB of `moov`; the build reads only the `moof` headers.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

use super::fragindex::FragIndex;
use super::mp4::{child, children, Rd};

/// One sample as the fragments say.
#[derive(Debug, Clone, Copy)]
struct S {
    offset: u64,
    size: u32,
    dur: u32,
    cts: i32,
    key: bool,
}

/// The size of the `mdat` header served after the new `moov` (64-bit size: the rest of a big file).
const MDAT_HEAD: u64 = 16;

/// The served layout: the original `moov` at `pos` (`old_len` bytes) is replaced by `moov` (the new `moov` and,
/// right after it, an `mdat` header whose body is the rest of the file).
#[derive(Debug, Clone)]
pub struct Rebuilt {
    pub pos: u64,
    pub old_len: u64,
    pub moov: Vec<u8>,
    /// Where in the file a box type is served as `free` (the type field of every `moof`, and of an `mfra`).
    pub frees: Vec<u64>,
}

fn bad(m: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, m.to_string())
}

fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(body.len() + 8);
    v.extend_from_slice(&((body.len() + 8) as u32).to_be_bytes());
    v.extend_from_slice(kind);
    v.extend_from_slice(body);
    v
}

fn full(kind: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(body.len() + 4);
    b.extend_from_slice(&(((version as u32) << 24) | (flags & 0xFF_FFFF)).to_be_bytes());
    b.extend_from_slice(body);
    bx(kind, &b)
}

/// The `moov` to serve instead of the file's own, or `None` when the file is better served with `sidx` boxes
/// (a track that does not start at 0, samples before the `moov`, nothing to list).
pub fn rebuild(path: &Path, ix: &FragIndex) -> io::Result<Option<Rebuilt>> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    if len != ix.len {
        return Ok(None);
    }
    // The moov: a top-level box before the first moof.
    let mut pos = 0u64;
    let mut head = [0u8; 16];
    let mut found: Option<(u64, u64, u64)> = None;
    while pos + 8 <= ix.first_moof {
        f.seek(SeekFrom::Start(pos))?;
        f.read_exact(&mut head)?;
        let mut size = u32::from_be_bytes(head[0..4].try_into().expect("4")) as u64;
        let mut hdr = 8;
        if size == 1 {
            size = u64::from_be_bytes(head[8..16].try_into().expect("8"));
            hdr = 16;
        }
        if size < hdr {
            break;
        }
        if &head[4..8] == b"moov" {
            found = Some((pos, size, hdr));
            break;
        }
        pos += size;
    }
    let Some((mpos, msize, mhdr)) = found else { return Ok(None) };
    if msize > 64 << 20 {
        return Ok(None);
    }
    let mut moov = vec![0u8; (msize - mhdr) as usize];
    f.seek(SeekFrom::Start(mpos + mhdr))?;
    f.read_exact(&mut moov)?;

    // trex defaults per track: (id, duration, size, flags).
    let mut trex: Vec<(u32, u32, u32, u32)> = Vec::new();
    if let Some(mvex) = child(&moov, b"mvex") {
        for (t, b) in children(mvex) {
            if &t == b"trex" {
                let mut r = Rd::new(b);
                r.full()?;
                let id = r.u32()?;
                r.u32()?;
                trex.push((id, r.u32()?, r.u32()?, r.u32()?));
            }
        }
    }
    // Every sample of every fragment.
    let mut tracks: Vec<(u32, Vec<S>)> = ix.tracks.iter().map(|t| (t.id, Vec::new())).collect();
    let mut moofs: Vec<u64> = ix.frags.iter().map(|x| x.pos).collect();
    moofs.dedup();
    // Where each track starts (sound often starts a little after the picture): an empty edit keeps that time.
    let starts: Vec<(u32, u64)> = ix.tracks.iter().map(|t| (t.id, ix.frags.iter().find(|x| x.track == t.id).map(|x| x.dts).unwrap_or(0))).collect();
    for &m in &moofs {
        f.seek(SeekFrom::Start(m))?;
        f.read_exact(&mut head[..8])?;
        let size = u32::from_be_bytes(head[0..4].try_into().expect("4")) as u64;
        if &head[4..8] != b"moof" || size < 8 || size > 16 << 20 {
            return Err(bad("not a moof"));
        }
        let mut body = vec![0u8; (size - 8) as usize];
        f.read_exact(&mut body)?;
        read_moof(m, &body, &trex, &mut tracks)?;
    }
    // A file cut off mid-write: a track ends at its first sample past the end of the file.
    for (_, s) in tracks.iter_mut() {
        if let Some(cut) = s.iter().position(|x| x.offset + x.size as u64 > len) {
            s.truncate(cut);
        }
    }
    let end_of_moov = mpos + msize;
    if tracks.iter().all(|(_, s)| s.is_empty()) || tracks.iter().any(|(_, s)| s.iter().any(|x| x.offset < end_of_moov)) {
        return Ok(None);
    }
    // The new moov is built twice: its size moves every sample offset (co64 keeps the size fixed per entry).
    let Some(first) = build_moov(&moov, &tracks, &starts, 0)? else { return Ok(None) };
    // Then one `mdat` header that holds the rest of the file (every fragment, as plain bytes up to the end): FFmpeg
    // stops reading the file's boxes at an `mdat` that ends where the file ends. Without it, it walked every
    // fragment's two boxes on open (328 range requests for a 735 MB file, 1.2 to 3.8 s to the first frame).
    let delta = first.len() as i64 + MDAT_HEAD as i64 - msize as i64;
    let Some(mut out) = build_moov(&moov, &tracks, &starts, delta)? else { return Ok(None) };
    debug_assert_eq!(out.len(), first.len());
    out.extend_from_slice(&1u32.to_be_bytes());
    out.extend_from_slice(b"mdat");
    out.extend_from_slice(&(MDAT_HEAD + (len - end_of_moov)).to_be_bytes());
    let mut frees: Vec<u64> = moofs.iter().map(|m| m + 4).collect();
    if ix.end + 8 <= len {
        f.seek(SeekFrom::Start(ix.end))?;
        f.read_exact(&mut head[..8])?;
        if &head[4..8] == b"mfra" {
            frees.push(ix.end + 4);
        }
    }
    Ok(Some(Rebuilt { pos: mpos, old_len: msize, moov: out, frees }))
}

fn read_moof(moof: u64, body: &[u8], trex: &[(u32, u32, u32, u32)], tracks: &mut [(u32, Vec<S>)]) -> io::Result<()> {
    let mut prev_end = moof;
    let mut first_traf = true;
    for (t, traf) in children(body) {
        if &t != b"traf" {
            continue;
        }
        let tfhd = child(traf, b"tfhd").ok_or_else(|| bad("traf without tfhd"))?;
        let mut r = Rd::new(tfhd);
        let (_, fl) = r.full()?;
        let id = r.u32()?;
        if fl & 0x1 != 0 {
            return Err(bad("absolute offsets"));
        }
        if fl & 0x2 != 0 {
            r.u32()?;
        }
        let d = trex.iter().find(|x| x.0 == id).map(|x| (x.1, x.2, x.3)).unwrap_or((0, 0, 0));
        let def_dur = if fl & 0x8 != 0 { r.u32()? } else { d.0 };
        let def_size = if fl & 0x10 != 0 { r.u32()? } else { d.1 };
        let def_flags = if fl & 0x20 != 0 { r.u32()? } else { d.2 };
        let base = if fl & 0x2_0000 != 0 || first_traf { moof } else { prev_end };
        first_traf = false;
        let mut at = base;
        let list = tracks.iter_mut().find(|x| x.0 == id).map(|x| &mut x.1);
        let mut got: Vec<S> = Vec::new();
        for (t, trun) in children(traf) {
            if &t != b"trun" {
                continue;
            }
            let mut r = Rd::new(trun);
            let (v, tf) = r.full()?;
            let n = r.u32()?;
            if tf & 0x1 != 0 {
                at = (base as i64 + r.u32()? as i32 as i64) as u64;
            }
            let ff = if tf & 0x4 != 0 { Some(r.u32()?) } else { None };
            for i in 0..n {
                let dur = if tf & 0x100 != 0 { r.u32()? } else { def_dur };
                let size = if tf & 0x200 != 0 { r.u32()? } else { def_size };
                let sf = if tf & 0x400 != 0 { r.u32()? } else if i == 0 && ff.is_some() { ff.unwrap_or(0) } else { def_flags };
                let cts = if tf & 0x800 != 0 {
                    let c = r.u32()?;
                    if v == 0 { c.min(i32::MAX as u32) as i32 } else { c as i32 }
                } else {
                    0
                };
                got.push(S { offset: at, size, dur, cts, key: sf & 0x1_0000 == 0 });
                at += size as u64;
            }
        }
        prev_end = at;
        if let Some(l) = list {
            l.extend(got);
        }
    }
    Ok(())
}

fn patch_duration(b: &[u8], kind: &[u8; 4], dur: u64) -> Vec<u8> {
    // mvhd/mdhd: version, flags, created, modified, timescale, duration; tkhd: ..., track id, reserved, duration.
    let mut v = b.to_vec();
    let ver = v.first().copied().unwrap_or(0);
    let at = match (kind, ver) {
        (b"tkhd", 1) => 4 + 8 + 8 + 4 + 4,
        (b"tkhd", _) => 4 + 4 + 4 + 4 + 4,
        (_, 1) => 4 + 8 + 8 + 4,
        _ => 4 + 4 + 4 + 4,
    };
    if ver == 1 && v.len() >= at + 8 {
        v[at..at + 8].copy_from_slice(&dur.to_be_bytes());
    } else if v.len() >= at + 4 {
        v[at..at + 4].copy_from_slice(&(dur.min(u32::MAX as u64) as u32).to_be_bytes());
    }
    bx(kind, &v)
}

fn timescale_of(b: &[u8]) -> u32 {
    let mut r = Rd::new(b);
    let Ok((v, _)) = r.full() else { return 1 };
    if r.skip(if v == 1 { 16 } else { 8 }).is_err() {
        return 1;
    }
    r.u32().unwrap_or(1).max(1)
}

fn track_id(trak: &[u8]) -> Option<u32> {
    let tkhd = child(trak, b"tkhd")?;
    let mut r = Rd::new(tkhd);
    let (v, _) = r.full().ok()?;
    r.skip(if v == 1 { 16 } else { 8 }).ok()?;
    r.u32().ok()
}

fn build_moov(moov: &[u8], tracks: &[(u32, Vec<S>)], starts: &[(u32, u64)], delta: i64) -> io::Result<Option<Vec<u8>>> {
    let movie_ts = child(moov, b"mvhd").map(timescale_of).unwrap_or(1000);
    let mut body = Vec::new();
    let mut movie_dur = 0u64;
    let mut traks = Vec::new();
    for (t, b) in children(moov) {
        if &t != b"trak" {
            continue;
        }
        let id = track_id(b);
        let samples = id.and_then(|id| tracks.iter().find(|x| x.0 == id)).map(|x| x.1.as_slice()).unwrap_or(&[]);
        let ts = child(b, b"mdia").and_then(|m| child(m, b"mdhd")).map(timescale_of).unwrap_or(1);
        let media_dur: u64 = samples.iter().map(|s| s.dur as u64).sum();
        let mdur = media_dur * movie_ts as u64 / ts as u64;
        let start = id.and_then(|id| starts.iter().find(|x| x.0 == id)).map(|x| x.1).unwrap_or(0);
        let lead = (start as u128 * movie_ts as u128 / ts as u128) as u64;
        // A track that has its own edit list and does not start at 0: the two would have to be combined; served with sidx instead.
        if start > 0 && child(b, b"edts").is_some() {
            return Ok(None);
        }
        movie_dur = movie_dur.max(lead + mdur);
        traks.push(build_trak(b, samples, media_dur, mdur, lead, delta)?);
    }
    for (t, b) in children(moov) {
        match &t {
            b"mvhd" => body.extend(patch_duration(b, b"mvhd", movie_dur)),
            b"mvex" => {}
            b"trak" => body.extend(traks.remove(0)),
            _ => body.extend(bx(&t, b)),
        }
    }
    Ok(Some(bx(b"moov", &body)))
}

fn build_trak(trak: &[u8], s: &[S], media_dur: u64, movie_dur: u64, lead: u64, delta: i64) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    for (t, b) in children(trak) {
        match &t {
            b"tkhd" => {
                out.extend(patch_duration(b, b"tkhd", lead + movie_dur));
                if lead > 0 {
                    // elst: nothing for `lead` (movie time), then the media from its start.
                    let mut e = 2u32.to_be_bytes().to_vec();
                    for (d, m) in [(lead as u32, -1i32), (movie_dur.min(u32::MAX as u64) as u32, 0)] {
                        e.extend(d.to_be_bytes());
                        e.extend(m.to_be_bytes());
                        e.extend(0x0001_0000u32.to_be_bytes());
                    }
                    out.extend(bx(b"edts", &full(b"elst", 0, 0, &e)));
                }
            }
            b"mdia" => {
                let mut m = Vec::new();
                for (t2, b2) in children(b) {
                    match &t2 {
                        b"mdhd" => m.extend(patch_duration(b2, b"mdhd", media_dur)),
                        b"minf" => {
                            let mut n = Vec::new();
                            for (t3, b3) in children(b2) {
                                if &t3 == b"stbl" {
                                    n.extend(build_stbl(b3, s, delta)?);
                                } else {
                                    n.extend(bx(&t3, b3));
                                }
                            }
                            m.extend(bx(b"minf", &n));
                        }
                        _ => m.extend(bx(&t2, b2)),
                    }
                }
                out.extend(bx(b"mdia", &m));
            }
            _ => out.extend(bx(&t, b)),
        }
    }
    Ok(bx(b"trak", &out))
}

fn build_stbl(stbl: &[u8], s: &[S], delta: i64) -> io::Result<Vec<u8>> {
    let stsd = child(stbl, b"stsd").ok_or_else(|| bad("stbl without stsd"))?;
    let mut o = bx(b"stsd", stsd);
    // stts: runs of equal durations.
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for x in s {
        match runs.last_mut() {
            Some(r) if r.1 == x.dur => r.0 += 1,
            _ => runs.push((1, x.dur)),
        }
    }
    let mut b = (runs.len() as u32).to_be_bytes().to_vec();
    for r in &runs {
            b.extend(r.0.to_be_bytes());
            b.extend(r.1.to_be_bytes());
        }
    o.extend(full(b"stts", 0, 0, &b));
    // ctts: only when a sample shows at another time than it decodes (signed offsets: version 1).
    if s.iter().any(|x| x.cts != 0) {
        let mut runs: Vec<(u32, i32)> = Vec::new();
        for x in s {
            match runs.last_mut() {
                Some(r) if r.1 == x.cts => r.0 += 1,
                _ => runs.push((1, x.cts)),
            }
        }
        let mut b = (runs.len() as u32).to_be_bytes().to_vec();
        for r in &runs {
            b.extend(r.0.to_be_bytes());
            b.extend(r.1.to_be_bytes());
        }
        o.extend(full(b"ctts", 1, 0, &b));
    }
    // stss: only when not every sample is a key frame (no stss = all are).
    if s.iter().any(|x| !x.key) {
        let keys: Vec<u32> = s.iter().enumerate().filter(|(_, x)| x.key).map(|(i, _)| i as u32 + 1).collect();
        let mut b = (keys.len() as u32).to_be_bytes().to_vec();
        keys.iter().for_each(|k| b.extend(k.to_be_bytes()));
        o.extend(full(b"stss", 0, 0, &b));
    }
    // stsz: every size.
    let mut b = 0u32.to_be_bytes().to_vec();
    b.extend((s.len() as u32).to_be_bytes());
    s.iter().for_each(|x| b.extend(x.size.to_be_bytes()));
    o.extend(full(b"stsz", 0, 0, &b));
    // Chunks: runs of samples that follow each other in the file (one per fragment's data, as a rule).
    // A sample that starts where the chunk so far ends joins it.
    let mut merged: Vec<(u64, u32, u64)> = Vec::new(); // start, count, end
    for x in s {
        match merged.last_mut() {
            Some(c) if c.2 == x.offset => {
                c.1 += 1;
                c.2 += x.size as u64;
            }
            _ => merged.push((x.offset, 1, x.offset + x.size as u64)),
        }
    }
    let mut sc: Vec<(u32, u32)> = Vec::new(); // first chunk (1-based), samples per chunk
    for (k, c) in merged.iter().enumerate() {
        if sc.last().is_none_or(|l| l.1 != c.1) {
            sc.push((k as u32 + 1, c.1));
        }
    }
    let mut b = (sc.len() as u32).to_be_bytes().to_vec();
    for e in &sc {
        b.extend(e.0.to_be_bytes());
        b.extend(e.1.to_be_bytes());
        b.extend(1u32.to_be_bytes());
    }
    o.extend(full(b"stsc", 0, 0, &b));
    let mut b = (merged.len() as u32).to_be_bytes().to_vec();
    merged.iter().for_each(|c| b.extend(((c.0 as i64 + delta) as u64).to_be_bytes()));
    o.extend(full(b"co64", 0, 0, &b));
    Ok(bx(b"stbl", &o))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::container::mp4::tests::{tmp, write_av};
    use crate::media::container::mp4::Mode;

    #[test]
    fn a_fragmented_recording_gets_a_full_moov() {
        let p = tmp("defrag-rec.mp4");
        let mut w = write_av(&p, Mode::Hybrid, 3, true);
        w.flush().unwrap();
        drop(w);
        let ix = super::super::fragindex::scan(&p).unwrap().expect("fragmented");
        let firsts: Vec<(u32, u64)> = ix.tracks.iter().map(|t| (t.id, ix.frags.iter().find(|f| f.track == t.id).map(|f| f.dts).unwrap_or(9))).collect();
        let r = rebuild(&p, &ix).unwrap();
        assert!(r.is_some(), "first decode times {firsts:?}");
        let _ = std::fs::remove_file(&p);
    }
}
