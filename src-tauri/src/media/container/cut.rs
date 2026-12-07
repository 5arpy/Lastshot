//! The viewer's lossless cut: keeps the chosen parts of a recording and joins
//! them into one new MP4 without decoding a single frame.
//!
//! Works on anything the container readers know: a normal MP4, a fragmented
//! one (a recording that never finished: 735 MB, no index), MKV. Only the
//! sample tables are read (a fragmented file's `moof` headers), then only the
//! kept bytes are copied, in one pass.
//!
//! A part starts at the key frame at or before its in point (a decoder can
//! only start there); [`Cut::starts`] says where each part really starts so
//! the viewer can show it before and after saving. Sound follows the picture
//! on one clock per part, so the parts stay in sync after the join.
//!
//! Turning is lossless too: [`set_rotation`] writes the turn into the video
//! track's header (the matrix every player reads), so no pixel changes.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use super::mp4::{self, Mode, Mp4Writer};
use super::{bad, mkv, remux, TrackConfig, TrackData};

/// What a cut wrote.
#[derive(Debug, Clone, PartialEq)]
pub struct Cut {
    /// Seconds of the result (the longest track).
    pub seconds: f64,
    /// Where each kept part really starts in the source (its key frame), in seconds.
    pub starts: Vec<f64>,
    pub bytes: u64,
}

/// Every track of `src` that an MP4 can carry, video first, with decode times
/// in order. `skipped` names the tracks left out (a codec we cannot carry).
pub fn read_tracks(src: &Path) -> io::Result<(Vec<TrackData>, Vec<String>)> {
    let h = remux::head(src)?;
    let (mut tracks, skipped) = if mkv::is_mkv(&h) {
        let info = mkv::read(src)?;
        let mut t = info.tracks;
        for tr in &mut t {
            if tr.config.is_video() {
                remux::derive_dts(&mut tr.samples);
                remux::regrid_video(tr);
            } else {
                remux::regrid_aac(tr);
            }
        }
        (t, info.skipped)
    } else {
        let info = mp4::read_with(src, false)?;
        (info.tracks, info.skipped)
    };
    tracks.retain(|t| !t.samples.is_empty());
    tracks.sort_by_key(|t| !t.config.is_video());
    for t in &mut tracks {
        mp4::fix_durations(&mut t.samples);
    }
    Ok((tracks, skipped))
}

/// The key frames of the first video track (presentation times, seconds) and
/// the length of the file. A file without video has no key frames.
pub fn keyframes(src: &Path) -> io::Result<(Vec<f64>, f64)> {
    let (tracks, _) = read_tracks(src)?;
    let dur = tracks.iter().map(|t| t.duration_seconds()).fold(0.0, f64::max);
    let Some(v) = tracks.iter().find(|t| t.config.is_video()) else {
        return Ok((Vec::new(), dur));
    };
    let ts = v.config.timescale.max(1) as f64;
    // The same zero as the cut (the earliest decode time of any track).
    let zero = tracks
        .iter()
        .filter_map(|t| t.samples.first().map(|s| s.dts as f64 / t.config.timescale.max(1) as f64))
        .fold(f64::INFINITY, f64::min);
    let zero = if zero.is_finite() { zero } else { 0.0 };
    let mut k: Vec<f64> = v.samples.iter().filter(|s| s.key).map(|s| ((s.dts + s.cts as i64) as f64 / ts - zero).max(0.0)).collect();
    k.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Ok((k, dur))
}

/// A file the system reader cannot be trusted to seek and cut: a fragmented
/// MP4 (a recording that never finished) or an MKV. The exact route copies
/// the parts out losslessly first and re-encodes those.
pub fn needs_own_reader(path: &Path) -> bool {
    let Ok(h) = remux::head(path) else { return false };
    if mkv::is_mkv(&h) {
        return true;
    }
    let Ok(mut f) = File::open(path) else { return false };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    boxes(&mut f, 0, len).map(|b| b.iter().any(|x| &x.0 == b"moof")).unwrap_or(false)
}

/// One sample of the result: where its bytes are in the source and its new times.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Out {
    pub offset: u64,
    pub size: u32,
    pub dts: i64,
    pub cts: i32,
    pub dur: u32,
    pub key: bool,
}

/// The pure part: which samples of `tracks` each range keeps and their new
/// decode times on one joined timeline (per track, in its own ticks). Times
/// in `ranges` are seconds from the start of the file (the first sample).
/// Returns the samples per track and each part's real start (seconds).
pub(crate) fn plan(tracks: &[TrackData], ranges: &[(f64, f64)]) -> (Vec<Vec<Out>>, Vec<f64>) {
    let mut out: Vec<Vec<Out>> = vec![Vec::new(); tracks.len()];
    let mut starts = Vec::new();
    // The file's own zero: the earliest decode time of any track.
    let zero: f64 = tracks
        .iter()
        .filter_map(|t| t.samples.first().map(|s| s.dts as f64 / t.config.timescale.max(1) as f64))
        .fold(f64::INFINITY, f64::min);
    let zero = if zero.is_finite() { zero } else { 0.0 };
    let video = tracks.iter().position(|t| t.config.is_video());
    // Seconds of output written so far (the next part starts here).
    let mut at = 0.0f64;
    const EPS: f64 = 1e-4;
    for &(a0, b0) in ranges {
        if !(b0 > a0) {
            continue;
        }
        let (a, b) = (a0 + zero, b0 + zero);
        // The part's clock: the key frame's decode time (video), else the in point.
        let (reference, start, mut end) = match video {
            Some(vi) => {
                let v = &tracks[vi];
                let ts = v.config.timescale.max(1) as f64;
                let pts = |i: usize| (v.samples[i].dts + v.samples[i].cts as i64) as f64 / ts;
                let n = v.samples.len();
                // The last key frame at or before the in point (the first one when the in point is before it).
                let k = (0..n).filter(|&i| v.samples[i].key && pts(i) <= a + EPS).last().or_else(|| (0..n).find(|&i| v.samples[i].key));
                let Some(k) = k else { continue };
                // Every frame from there that is shown before the out point (in decode order: what they need comes with them).
                let Some(j) = (k..n).filter(|&i| pts(i) < b - EPS).last() else { continue };
                if pts(k) >= b - EPS {
                    continue;
                }
                // Nothing shown at or after the in point (a part past the end): nothing to keep.
                if !(k..=j).any(|i| pts(i) + v.samples[i].duration as f64 / ts > a + EPS) {
                    continue;
                }
                let r = v.samples[k].dts;
                let mut end = 0.0f64;
                for s in &v.samples[k..=j] {
                    let dts = at_ticks(at, ts) + (s.dts - r);
                    out[vi].push(Out { offset: s.offset, size: s.size, dts, cts: s.cts, dur: s.duration, key: s.key });
                    end = end.max((s.dts + s.cts.max(0) as i64 + s.duration as i64) as f64 / ts);
                }
                (r as f64 / ts, pts(k), end)
            }
            None => (a, a, a),
        };
        // Sound on the same clock: from the part's clock start to the out point.
        // The part is as long as its picture (the next part's picture follows it
        // with no gap); a sound frame that would overlap the one before is moved
        // later by under one frame, never earlier, so sound stays in order.
        let video_end = end;
        let stop = if video.is_some() { b.min(video_end) } else { b };
        for (ti, t) in tracks.iter().enumerate() {
            if Some(ti) == video || t.config.is_video() {
                continue;
            }
            let ts = t.config.timescale.max(1) as f64;
            for s in &t.samples {
                let time = s.dts as f64 / ts;
                if time + EPS < reference || time >= stop - EPS {
                    continue;
                }
                let mut dts = at_ticks(at, ts) + ((time - reference) * ts).round() as i64;
                if let Some(last) = out[ti].last() {
                    dts = dts.max(last.dts + last.dur as i64);
                }
                out[ti].push(Out { offset: s.offset, size: s.size, dts, cts: 0, dur: s.duration, key: s.key });
                if video.is_none() {
                    end = end.max(time + s.duration as f64 / ts);
                }
            }
        }
        let end = if video.is_some() { video_end } else { end };
        starts.push(start - zero);
        at += (end - reference).max(1e-3);
    }
    (out, starts)
}

fn at_ticks(at: f64, ts: f64) -> i64 {
    (at * ts).round() as i64
}

/// Keeps `ranges` (seconds from the start, in order) of `src` and writes them
/// joined into `dst` (an MP4). `sound_only` keeps only the sound (an `.m4a`).
/// `dst` is written under a part name and renamed when whole; it is removed on
/// failure. `progress` gets 0..1.
pub fn cut(src: &Path, dst: &Path, ranges: &[(f64, f64)], sound_only: bool, progress: &mut dyn FnMut(f32)) -> io::Result<Cut> {
    let (mut tracks, skipped) = read_tracks(src)?;
    if sound_only {
        tracks.retain(|t| !t.config.is_video());
        if tracks.is_empty() {
            return Err(bad("this file has no sound Lastshot can save without re-encoding"));
        }
    }
    if tracks.is_empty() {
        return Err(bad(if skipped.is_empty() { "no video or sound in this file".to_string() } else { format!("Lastshot cannot cut {} without re-encoding: use Exact", skipped.join(", ")) }));
    }
    let (samples, starts) = plan(&tracks, ranges);
    let keep: Vec<usize> = (0..tracks.len()).filter(|&i| !samples[i].is_empty()).collect();
    if keep.is_empty() {
        return Err(bad("the parts are empty"));
    }
    let configs: Vec<TrackConfig> = keep.iter().map(|&i| tracks[i].config.clone()).collect();
    let lists: Vec<&Vec<Out>> = keep.iter().map(|&i| &samples[i]).collect();
    let total: usize = lists.iter().map(|l| l.len()).sum();
    let mut name = dst.file_name().map(|s| s.to_os_string()).unwrap_or_default();
    name.push(".lastshot-cut");
    let part = dst.with_file_name(name);
    let r = (|| -> io::Result<Cut> {
        let mut w = Mp4Writer::create_with(&part, Mode::Plain, configs.clone(), Some(mp4::moov_reserve_for(total as u64)))?;
        let mut input = File::open(src)?;
        let mut idx = vec![0usize; lists.len()];
        let (mut done, mut last) = (0usize, 0usize);
        let mut err: Option<io::Error> = None;
        loop {
            let next = (0..lists.len()).filter(|&i| idx[i] < lists[i].len()).min_by(|&x, &y| {
                let tx = lists[x][idx[x]].dts as f64 / configs[x].timescale.max(1) as f64;
                let ty = lists[y][idx[y]].dts as f64 / configs[y].timescale.max(1) as f64;
                tx.partial_cmp(&ty).unwrap_or(std::cmp::Ordering::Equal)
            });
            let Some(i) = next else { break };
            let s = lists[i][idx[i]];
            idx[i] += 1;
            w.write_sample(i, s.dts, s.cts, s.key, s.dur, |b| {
                let at = b.len();
                b.resize(at + s.size as usize, 0);
                if let Err(e) = input.seek(SeekFrom::Start(s.offset)).and_then(|_| input.read_exact(&mut b[at..])) {
                    b.truncate(at);
                    err = Some(e);
                }
            })?;
            if let Some(e) = err.take() {
                return Err(e);
            }
            done += 1;
            if done - last >= total / 100 + 1 {
                last = done;
                progress(done as f32 / total as f32);
                if crate::media::shrink::is_cancelled() {
                    return Err(io::Error::new(io::ErrorKind::Interrupted, crate::media::shrink::CANCELLED));
                }
            }
        }
        let fin = w.finish()?;
        Ok(Cut { seconds: fin.seconds, starts: starts.clone(), bytes: fin.bytes })
    })();
    match r {
        Ok(c) => {
            if let Err(e) = std::fs::rename(&part, dst) {
                let _ = std::fs::remove_file(&part);
                return Err(e);
            }
            progress(1.0);
            Ok(c)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            Err(e)
        }
    }
}

// ------------------------------------------------------------------ turning

/// Box headers at `from..to` of an open file: (type, start, header length, size).
fn boxes(f: &mut File, from: u64, to: u64) -> io::Result<Vec<([u8; 4], u64, u64, u64)>> {
    let mut v = Vec::new();
    let mut pos = from;
    while pos + 8 <= to {
        f.seek(SeekFrom::Start(pos))?;
        let mut h = [0u8; 16];
        let n = f.read(&mut h)?;
        if n < 8 {
            break;
        }
        let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
        let kind = [h[4], h[5], h[6], h[7]];
        let mut head = 8;
        if size == 1 && n >= 16 {
            size = u64::from_be_bytes([h[8], h[9], h[10], h[11], h[12], h[13], h[14], h[15]]);
            head = 16;
        } else if size == 0 {
            size = to - pos;
        }
        if size < head || pos + size > to {
            break;
        }
        v.push((kind, pos, head, size));
        pos += size;
    }
    Ok(v)
}

/// The track-header matrix for a clockwise turn (16.16 and 2.30 fixed point,
/// as the MP4 spec and every player read it), with the shift that keeps the
/// turned picture in place.
pub fn rotation_matrix(degrees: u32, w: u32, h: u32) -> [i32; 9] {
    let one = 0x0001_0000i32;
    let (w, h) = ((w as i32) << 16, (h as i32) << 16);
    match degrees % 360 {
        90 => [0, one, 0, -one, 0, 0, h, 0, 0x4000_0000],
        180 => [-one, 0, 0, 0, -one, 0, w, h, 0x4000_0000],
        270 => [0, -one, 0, one, 0, 0, 0, w, 0x4000_0000],
        _ => [one, 0, 0, 0, one, 0, 0, 0, 0x4000_0000],
    }
}

/// Writes a clockwise turn of 0, 90, 180 or 270 degrees into the video
/// track's header of the MP4 at `path`, in place (36 bytes; nothing else
/// moves). Returns false when the file has no video track header.
pub fn set_rotation(path: &Path, degrees: u32) -> io::Result<bool> {
    let mut f = OpenOptions::new().read(true).write(true).open(path)?;
    let len = f.metadata()?.len();
    let Some(&(_, moov, mh, msize)) = boxes(&mut f, 0, len)?.iter().find(|b| &b.0 == b"moov") else {
        return Ok(false);
    };
    for (kind, trak, th, tsize) in boxes(&mut f, moov + mh, moov + msize)? {
        if &kind != b"trak" {
            continue;
        }
        let inner = boxes(&mut f, trak + th, trak + tsize)?;
        // A video track: its media handler says "vide".
        let Some(&(_, mdia, dh, dsize)) = inner.iter().find(|b| &b.0 == b"mdia") else { continue };
        let is_video = boxes(&mut f, mdia + dh, mdia + dsize)?.iter().any(|&(k, at, hl, _)| {
            if &k != b"hdlr" {
                return false;
            }
            let mut t = [0u8; 4];
            f.seek(SeekFrom::Start(at + hl + 8)).and_then(|_| f.read_exact(&mut t)).is_ok() && &t == b"vide"
        });
        if !is_video {
            continue;
        }
        let Some(&(_, tkhd, hl, _)) = inner.iter().find(|b| &b.0 == b"tkhd") else { continue };
        f.seek(SeekFrom::Start(tkhd + hl))?;
        let mut ver = [0u8; 1];
        f.read_exact(&mut ver)?;
        // version, flags; times and ids; then reserved(8) layer alt volume reserved(8): the matrix.
        let matrix_at = tkhd + hl + 4 + if ver[0] == 1 { 32 } else { 20 } + 8 + 8;
        f.seek(SeekFrom::Start(matrix_at + 36))?;
        let mut wh = [0u8; 8];
        f.read_exact(&mut wh)?;
        let w = u32::from_be_bytes([wh[0], wh[1], wh[2], wh[3]]) >> 16;
        let h = u32::from_be_bytes([wh[4], wh[5], wh[6], wh[7]]) >> 16;
        let m = rotation_matrix(degrees, w, h);
        let mut bytes = Vec::with_capacity(36);
        for v in m {
            bytes.extend_from_slice(&v.to_be_bytes());
        }
        f.seek(SeekFrom::Start(matrix_at))?;
        f.write_all(&bytes)?;
        f.sync_data()?;
        return Ok(true);
    }
    Ok(false)
}

/// The clockwise turn written in the video track's header (0 when none or not an MP4).
pub fn rotation(path: &Path) -> io::Result<u32> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    let Some(&(_, moov, mh, msize)) = boxes(&mut f, 0, len)?.iter().find(|b| &b.0 == b"moov") else {
        return Ok(0);
    };
    for (kind, trak, th, tsize) in boxes(&mut f, moov + mh, moov + msize)? {
        if &kind != b"trak" {
            continue;
        }
        let inner = boxes(&mut f, trak + th, trak + tsize)?;
        let Some(&(_, tkhd, hl, _)) = inner.iter().find(|b| &b.0 == b"tkhd") else { continue };
        f.seek(SeekFrom::Start(tkhd + hl))?;
        let mut ver = [0u8; 1];
        f.read_exact(&mut ver)?;
        let matrix_at = tkhd + hl + 4 + if ver[0] == 1 { 32 } else { 20 } + 16;
        f.seek(SeekFrom::Start(matrix_at + 36))?;
        let mut wh = [0u8; 8];
        f.read_exact(&mut wh)?;
        if wh == [0u8; 8] {
            continue; // a sound track (no picture size)
        }
        f.seek(SeekFrom::Start(matrix_at))?;
        let mut m = [0u8; 8];
        f.read_exact(&mut m)?;
        let a = i32::from_be_bytes([m[0], m[1], m[2], m[3]]);
        let b = i32::from_be_bytes([m[4], m[5], m[6], m[7]]);
        return Ok(match (a.signum(), b.signum()) {
            (0, 1) => 90,
            (-1, 0) => 180,
            (0, -1) => 270,
            _ => 0,
        });
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::container::mp4::tests::{tmp, write_av};
    use crate::media::container::testdata;

    fn sample_file(name: &str, secs: u32, finish: bool) -> std::path::PathBuf {
        let p = tmp(name);
        let _ = std::fs::remove_file(&p);
        let w = write_av(&p, if finish { Mode::Plain } else { Mode::Hybrid }, secs, true);
        if finish {
            w.finish().unwrap();
        } else {
            // A recording that never finished: fragments, no index.
            drop(w);
        }
        p
    }

    fn video_secs(p: &Path) -> f64 {
        let (t, _) = read_tracks(p).unwrap();
        t.iter().find(|t| t.config.is_video()).unwrap().duration_seconds()
    }

    #[test]
    fn a_part_starts_at_the_key_frame_before_its_in_point_and_ends_at_its_out_point() {
        // 6 s at 30 fps, a key frame every second.
        let src = sample_file("cut-src.mp4", 6, true);
        let dst = tmp("cut-one.mp4");
        let c = cut(&src, &dst, &[(1.5, 3.2)], false, &mut |_| {}).unwrap();
        assert!((c.starts[0] - 1.0).abs() < 1e-6, "starts at the key frame at 1 s: {:?}", c.starts);
        let v = video_secs(&dst);
        // 1.0 to 3.2: 66 frames (the last shown before 3.2 is frame 95, 3.1667 s).
        assert!((v - 2.2).abs() < 1.0 / 30.0 + 1e-6, "video length {v}");
        let (t, _) = read_tracks(&dst).unwrap();
        assert_eq!(t[0].samples.len(), 66);
        assert!(t[0].samples[0].key, "a part begins with a key frame");
        assert_eq!(t.len(), 2, "the sound comes along");
        if let Some(e) = testdata::decode_errors(&dst) {
            assert!(e.trim().is_empty(), "ffmpeg decodes it cleanly: {e}");
        }
    }

    #[test]
    fn several_parts_join_in_order_with_their_sound_in_sync() {
        let src = sample_file("cut-src2.mp4", 6, true);
        let dst = tmp("cut-two.mp4");
        let c = cut(&src, &dst, &[(0.0, 1.0), (3.0, 4.5)], false, &mut |_| {}).unwrap();
        assert_eq!(c.starts.len(), 2);
        assert!((c.starts[1] - 3.0).abs() < 1e-6);
        let (t, _) = read_tracks(&dst).unwrap();
        assert_eq!(t[0].samples.len(), 30 + 45);
        // The second part's key frame sits right after the first part (1 s in).
        let k2 = t[0].samples.iter().filter(|s| s.key).nth(1).unwrap();
        assert_eq!(k2.dts, 30_000, "the join is seamless (1 s at 30000 ticks)");
        // Sound at the second part's start is within one AAC frame of the picture (the first
        // part's last frame starts at 0.98 s; the next one is the second part's first).
        let a = &t[1];
        let near = a.samples.iter().map(|s| s.dts as f64 / 48_000.0).filter(|x| *x >= 0.99).fold(f64::INFINITY, f64::min);
        assert!((near - 1.0).abs() < 0.03, "sound restarts with the picture: {near}");
        assert!((c.seconds - 2.5).abs() < 0.05, "2.5 s in all: {}", c.seconds);
        if let Some(e) = testdata::decode_errors(&dst) {
            assert!(e.trim().is_empty(), "ffmpeg decodes the join cleanly: {e}");
        }
    }

    #[test]
    fn a_recording_that_never_finished_is_cut_too() {
        let src = sample_file("cut-frag.mp4", 5, false);
        let dst = tmp("cut-frag-out.mp4");
        let c = cut(&src, &dst, &[(2.0, 4.0)], false, &mut |_| {}).unwrap();
        assert!((c.starts[0] - 2.0).abs() < 1e-6);
        assert!((video_secs(&dst) - 2.0).abs() < 0.04);
    }

    #[test]
    fn sound_only_writes_just_the_sound() {
        let src = sample_file("cut-src3.mp4", 4, true);
        let dst = tmp("cut-sound.m4a");
        cut(&src, &dst, &[(0.5, 2.5)], true, &mut |_| {}).unwrap();
        let (t, _) = read_tracks(&dst).unwrap();
        assert_eq!(t.len(), 1);
        assert!(!t[0].config.is_video());
        let secs = t[0].duration_seconds();
        assert!((secs - 2.0).abs() < 0.05, "two seconds of sound: {secs}");
    }

    #[test]
    fn a_failed_cut_leaves_nothing_behind() {
        let src = tmp("cut-missing.mp4");
        let _ = std::fs::remove_file(&src);
        let dst = tmp("cut-missing-out.mp4");
        assert!(cut(&src, &dst, &[(0.0, 1.0)], false, &mut |_| {}).is_err());
        assert!(!dst.exists());
        let src = sample_file("cut-src4.mp4", 2, true);
        assert!(cut(&src, &dst, &[(5.0, 6.0)], false, &mut |_| {}).is_err(), "parts past the end are empty");
        assert!(!dst.exists());
    }

    #[test]
    fn key_frames_are_listed_once_a_second() {
        let src = sample_file("cut-src5.mp4", 3, true);
        let (k, d) = keyframes(&src).unwrap();
        assert_eq!(k, vec![0.0, 1.0, 2.0]);
        assert!((d - 3.0).abs() < 0.05);
    }

    #[test]
    fn turning_writes_the_matrix_in_place_and_reads_back() {
        let src = sample_file("cut-turn.mp4", 1, true);
        let before = std::fs::read(&src).unwrap();
        assert_eq!(rotation(&src).unwrap(), 0);
        assert!(set_rotation(&src, 90).unwrap());
        assert_eq!(rotation(&src).unwrap(), 90);
        let after = std::fs::read(&src).unwrap();
        assert_eq!(before.len(), after.len(), "nothing moves");
        assert_eq!(before.iter().zip(&after).filter(|(a, b)| a != b).count() <= 36, true);
        assert!(set_rotation(&src, 270).unwrap());
        assert_eq!(rotation(&src).unwrap(), 270);
        assert!(set_rotation(&src, 0).unwrap());
        assert_eq!(rotation(&src).unwrap(), 0);
        assert_eq!(std::fs::read(&src).unwrap(), before, "turning back gives the same bytes");
    }
}
