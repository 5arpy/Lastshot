//! "Faststart": moves the `moov` of a finished MP4 in front of the media data
//! so a browser, Discord's inline preview or a streamed upload can start at
//! the first byte instead of waiting for the end of the file.
//!
//! This is the fallback. The writer normally keeps room for the `moov` in
//! front of the media and writes it there at finish (no copy at all); the
//! copy below only runs when a very long recording outgrew that room, and then
//! only in the background (never while "Saved" waits), on a fixed drive with
//! room to spare.
//!
//! The file is rewritten into a sibling part file (the media bytes are copied
//! untouched, only the chunk offsets in the `moov` shift) and then renamed over
//! the original. A crash at any point leaves the original, which plays as it
//! did before; a half-written part file is never mistaken for a clip.

use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// Clips bigger than this keep their `moov` at the end: copying them would
/// hold the stop (and the disk) for too long.
pub const MAX_FASTSTART_BYTES: u64 = 768 * 1024 * 1024;

#[derive(Clone, Copy)]
struct Top {
    start: u64,
    len: u64,
    kind: [u8; 4],
}

fn scan(f: &mut File, len: u64) -> Option<Vec<Top>> {
    let mut v = Vec::new();
    let mut pos = 0u64;
    while pos < len {
        if len - pos < 8 {
            return None;
        }
        let mut h = [0u8; 16];
        f.seek(SeekFrom::Start(pos)).ok()?;
        let n = (len - pos).min(16) as usize;
        f.read_exact(&mut h[..n]).ok()?;
        let size = u32::from_be_bytes(h[0..4].try_into().ok()?) as u64;
        let kind: [u8; 4] = h[4..8].try_into().ok()?;
        let blen = match size {
            0 => len - pos,
            1 if n >= 16 => u64::from_be_bytes(h[8..16].try_into().ok()?),
            1 => return None,
            s => s,
        };
        if blen < 8 || pos + blen > len {
            return None;
        }
        if kind == *b"moov" && size == 1 {
            return None;
        }
        v.push(Top { start: pos, len: blen, kind });
        pos += blen;
    }
    Some(v)
}

/// Adds `delta` to every chunk offset in `lo..hi`. `false` when a 32-bit
/// `stco` would overflow or go negative (the file is left as it is then).
fn patch(d: &mut [u8], delta: i64, lo: u64, hi: u64) -> bool {
    let mut pos = 0usize;
    while pos + 8 <= d.len() {
        let size = u32::from_be_bytes(d[pos..pos + 4].try_into().unwrap()) as usize;
        if size < 8 || pos + size > d.len() {
            return false;
        }
        let kind: [u8; 4] = d[pos + 4..pos + 8].try_into().unwrap();
        let body = pos + 8;
        let end = pos + size;
        match &kind {
            b"trak" | b"mdia" | b"minf" | b"stbl" => {
                if !patch(&mut d[body..end], delta, lo, hi) {
                    return false;
                }
            }
            b"stco" | b"co64" => {
                if end < body + 8 {
                    return false;
                }
                let n = u32::from_be_bytes(d[body + 4..body + 8].try_into().unwrap()) as usize;
                let wide = &kind == b"co64";
                let w = if wide { 8 } else { 4 };
                if body + 8 + n * w > end {
                    return false;
                }
                for i in 0..n {
                    let o = body + 8 + i * w;
                    let v = if wide {
                        u64::from_be_bytes(d[o..o + 8].try_into().unwrap())
                    } else {
                        u32::from_be_bytes(d[o..o + 4].try_into().unwrap()) as u64
                    };
                    if v < lo || v >= hi {
                        continue;
                    }
                    let nv = v as i128 + delta as i128;
                    if nv < 0 || (!wide && nv > u32::MAX as i128) {
                        return false;
                    }
                    if wide {
                        d[o..o + 8].copy_from_slice(&(nv as u64).to_be_bytes());
                    } else {
                        d[o..o + 4].copy_from_slice(&(nv as u32).to_be_bytes());
                    }
                }
            }
            _ => {}
        }
        pos = end;
    }
    true
}

fn copy_range(src: &mut File, start: u64, len: u64, out: &mut impl Write) -> io::Result<()> {
    src.seek(SeekFrom::Start(start))?;
    let mut left = len;
    let mut buf = vec![0u8; 1 << 20];
    while left > 0 {
        let n = left.min(buf.len() as u64) as usize;
        src.read_exact(&mut buf[..n])?;
        out.write_all(&buf[..n])?;
        left -= n as u64;
    }
    Ok(())
}

/// Free space kept after the copy, so a game or the next recording never meets
/// a full disk because of it.
const SPARE_BYTES: u64 = 256 * 1024 * 1024;

/// A fixed local drive with `need` bytes plus [`SPARE_BYTES`] free.
#[cfg(windows)]
fn room_for_copy(path: &Path, need: u64) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW};
    let full = path.to_string_lossy().into_owned();
    let full = full.trim_start_matches("\\\\?\\");
    let b = full.as_bytes();
    if b.len() < 3 || !b[0].is_ascii_alphabetic() || b[1] != b':' {
        return false; // a share or an odd path: not worth the risk
    }
    let root: Vec<u16> = format!("{}:{}", b[0] as char, "\\").encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        if GetDriveTypeW(PCWSTR(root.as_ptr())) != 3 {
            return false;
        }
        let dir: Vec<u16> = path.parent().unwrap_or(path).as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        let mut avail = 0u64;
        if GetDiskFreeSpaceExW(PCWSTR(dir.as_ptr()), Some(&mut avail), None, None).is_err() {
            return false;
        }
        avail >= need.saturating_add(SPARE_BYTES)
    }
}

#[cfg(not(windows))]
fn room_for_copy(_path: &Path, _need: u64) -> bool {
    true
}

/// The copy for a finished clip whose `moov` is still last, off the caller's
/// thread in Windows' background mode (low I/O priority). Only for a clip
/// named `*.mp4`, so a part file waiting for its rename is never touched.
pub fn faststart_background(path: &Path) {
    if cfg!(test) {
        return; // tests call the copy directly, never two at once
    }
    let is_mp4 = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("mp4"));
    let len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if !is_mp4 || len < 32 || len > MAX_FASTSTART_BYTES || !room_for_copy(path, len) {
        return;
    }
    let path = path.to_path_buf();
    let _ = std::thread::Builder::new().name("faststart".into()).spawn(move || {
        let _bg = crate::bg_work::BgMode::enter();
        match faststart(&path) {
            Ok(true) => log::info!("[lastshot] moov moved to the front of {}", path.display()),
            Ok(false) => {}
            Err(e) => log::warn!("[lastshot] moov-first copy skipped for {}: {e}", path.display()),
        }
    });
}

fn part_path(path: &Path) -> PathBuf {
    let mut n = path.file_name().map(|s| s.to_os_string()).unwrap_or_default();
    n.push(".lastshot-part");
    path.with_file_name(n)
}

/// Pieces of the rewritten file, in order.
enum Piece {
    Bytes(Vec<u8>),
    /// A range of the original (start, length).
    Range(u64, u64),
}

/// What a file looked like when a copy began: the rewrite is dropped if it
/// changed (deleted, renamed, replaced, written to) before the swap.
#[derive(PartialEq)]
struct Identity {
    len: u64,
    modified: Option<std::time::SystemTime>,
    id: Option<String>,
}

fn identity(path: &Path) -> Option<Identity> {
    let m = fs::metadata(path).ok()?;
    Some(Identity { len: m.len(), modified: m.modified().ok(), id: crate::file_id::id_of(path) })
}

/// Rewrites `path` through `plan` into a part file and swaps it in. The path
/// counts as our own output for the whole copy (a copy, drag or share waits
/// for it), and the swap happens only if the file is still the same one at the
/// same path; otherwise the part file is dropped and `Ok(false)` returned.
fn rewrite(path: &Path, plan: impl FnOnce(&mut File, u64) -> io::Result<Option<Vec<Piece>>>) -> io::Result<bool> {
    let _own = crate::media::library::OwnOutput::new(path);
    let before = identity(path);
    let mut src = File::open(path)?;
    let len = src.metadata()?.len();
    let Some(pieces) = plan(&mut src, len)? else { return Ok(false) };

    let times = src.metadata().ok().map(|m| (m.created().ok(), m.modified().ok()));
    let tmp = part_path(path);
    let built = (|| -> io::Result<()> {
        let mut out = BufWriter::with_capacity(1 << 20, File::create(&tmp)?);
        for p in &pieces {
            match p {
                Piece::Bytes(b) => out.write_all(b)?,
                Piece::Range(start, n) => copy_range(&mut src, *start, *n, &mut out)?,
            }
        }
        out.flush()?;
        let f = out.into_inner().map_err(|e| e.into_error())?;
        f.sync_all()?;
        // The clip keeps the creation and modified time it had.
        #[cfg(windows)]
        if let Some((created, modified)) = times {
            use std::os::windows::fs::FileTimesExt;
            let mut t = fs::FileTimes::new();
            if let Some(c) = created {
                t = t.set_created(c);
            }
            if let Some(m) = modified {
                t = t.set_modified(m);
            }
            let _ = f.set_times(t);
        }
        #[cfg(not(windows))]
        let _ = times;
        Ok(())
    })();
    drop(src);
    if let Err(e) = built {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    // Deleted, renamed, moved over or written to while we copied: the part
    // file must not bring an old name back or undo the change.
    if before.is_none() || identity(path) != before {
        let _ = fs::remove_file(&tmp);
        return Ok(false);
    }
    // An indexer or a preview may hold the clip for a moment: three tries.
    let mut renamed = fs::rename(&tmp, path);
    for _ in 0..2 {
        if renamed.is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
        renamed = fs::rename(&tmp, path);
    }
    if let Err(e) = renamed {
        // Still held: the clip stays as it was.
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(true)
}

/// Moves the `moov` to the front. `Ok(true)` when the file was rewritten,
/// `Ok(false)` when it did not need it or is not eligible (already moov-first,
/// fragmented, too big, odd layout, changed meanwhile); the original is
/// untouched in every case except `Ok(true)`.
pub fn faststart(path: &Path) -> io::Result<bool> {
    rewrite(path, |src, len| {
        if len < 32 || len > MAX_FASTSTART_BYTES {
            return Ok(None);
        }
        let Some(top) = scan(src, len) else { return Ok(None) };
        let moovs: Vec<&Top> = top.iter().filter(|t| &t.kind == b"moov").collect();
        let (Some(ftyp), [moov]) = (top.first().filter(|t| &t.kind == b"ftyp"), moovs.as_slice()) else { return Ok(None) };
        let Some(first_mdat) = top.iter().find(|t| &t.kind == b"mdat") else { return Ok(None) };
        if moov.start < first_mdat.start || moov.len > 256 * 1024 * 1024 {
            return Ok(None);
        }
        let mut mv = vec![0u8; moov.len as usize];
        src.seek(SeekFrom::Start(moov.start))?;
        src.read_exact(&mut mv)?;
        // Everything that sat between ftyp and moov moves back by the moov's size.
        if !patch(&mut mv[8..], moov.len as i64, 0, moov.start) {
            return Ok(None);
        }
        let mut v = vec![Piece::Range(ftyp.start, ftyp.len), Piece::Bytes(mv)];
        v.extend(top.iter().skip(1).filter(|t| &t.kind != b"moov").map(|t| Piece::Range(t.start, t.len)));
        Ok(Some(v))
    })
}

/// Unused room kept for the index that is worth giving back (a small file).
pub const SLACK_MIN: u64 = 64 * 1024;
/// Only files below this are compacted: the copy is then tiny and quick, and
/// bigger files lose under 1% to the slack.
pub const COMPACT_MAX_BYTES: u64 = 100 * 1024 * 1024;

/// Gives back the unused room after the `moov` (the `free` box the index was
/// written into): the rest of the file moves up and the chunk offsets with it.
/// `Ok(false)` when there is no slack worth it or the layout is odd.
pub fn compact(path: &Path) -> io::Result<bool> {
    rewrite(path, |src, len| {
        if len < 32 || len > COMPACT_MAX_BYTES {
            return Ok(None);
        }
        let Some(top) = scan(src, len) else { return Ok(None) };
        let moovs: Vec<usize> = top.iter().enumerate().filter(|(_, t)| &t.kind == b"moov").map(|(i, _)| i).collect();
        let [mi] = moovs.as_slice() else { return Ok(None) };
        let moov = top[*mi];
        let Some(slack) = top.get(mi + 1).filter(|t| &t.kind == b"free" && t.len >= SLACK_MIN) else { return Ok(None) };
        if moov.len > 256 * 1024 * 1024 {
            return Ok(None);
        }
        let mut mv = vec![0u8; moov.len as usize];
        src.seek(SeekFrom::Start(moov.start))?;
        src.read_exact(&mut mv)?;
        // Everything after the slack moves up by its length.
        if !patch(&mut mv[8..], -(slack.len as i64), slack.start + slack.len, u64::MAX) {
            return Ok(None);
        }
        let mut v = Vec::new();
        for (i, t) in top.iter().enumerate() {
            if i == *mi {
                v.push(Piece::Bytes(mv.clone()));
            } else if t.start != slack.start {
                v.push(Piece::Range(t.start, t.len));
            }
        }
        Ok(Some(v))
    })
}

/// Background compaction of a small finished clip (see [`compact`]).
pub fn compact_background(path: &Path) {
    if cfg!(test) {
        return;
    }
    let len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("mp4")) || len < 32 || len > COMPACT_MAX_BYTES || !room_for_copy(path, len) {
        return;
    }
    let path = path.to_path_buf();
    let _ = std::thread::Builder::new().name("compact".into()).spawn(move || {
        let _bg = crate::bg_work::BgMode::enter();
        match compact(&path) {
            Ok(true) => log::info!("[lastshot] gave back the unused index room of {}", path.display()),
            Ok(false) => {}
            Err(e) => log::warn!("[lastshot] compacting {} skipped: {e}", path.display()),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::container::mp4::tests::{tmp, write_av, write_av_with};
    use crate::media::container::mp4::{read, Layout, Mode};
    use crate::media::container::testdata;

    fn kinds(p: &Path) -> Vec<[u8; 4]> {
        let mut f = File::open(p).unwrap();
        let len = f.metadata().unwrap().len();
        scan(&mut f, len).unwrap().iter().map(|t| t.kind).collect()
    }

    #[test]
    fn plain_and_hybrid_finish_with_moov_first_and_decode_frame_accurately() {
        for (name, mode) in [("fs-plain.mp4", Mode::Plain), ("fs-hybrid.mp4", Mode::Hybrid)] {
            let p = tmp(name);
            let w = write_av(&p, mode, 3, true);
            let done = w.finish().unwrap();
            let k = kinds(&p);
            let moov = k.iter().position(|k| k == b"moov").unwrap();
            let mdat = k.iter().position(|k| k == b"mdat").unwrap();
            assert!(moov < mdat, "{name}: moov must come first, got {k:?}");
            assert_eq!(std::fs::metadata(&p).unwrap().len(), done.bytes);
            assert!(!part_path(&p).exists());
            let info = read(&p).unwrap();
            assert_eq!(info.layout, Layout::Regular);
            let v = info.video().unwrap();
            assert_eq!(v.samples.len(), 90);
            let bytes = std::fs::read(&p).unwrap();
            for s in &v.samples {
                let d = &bytes[s.offset as usize..(s.offset + s.size as u64) as usize];
                assert!(crate::media::container::codec::lp_nals(d).count() >= 1, "{name}: offset points at the wrong bytes");
            }
            if let Some(pr) = testdata::probe(&p) {
                assert_eq!(pr.packets("h264"), Some(90), "{pr:?}");
                assert!(pr.stderr.trim().is_empty(), "{}", pr.stderr);
            }
            if let Some(e) = testdata::decode_errors(&p) {
                assert!(e.trim().is_empty(), "{name}: {e}");
            }
        }
    }

    /// A reserve too small for the index: the finish appends it at the end as
    /// before, and the fallback copy (run directly here) makes it moov-first,
    /// decodable and frame-accurate.
    #[test]
    fn the_fallback_copy_fixes_an_outgrown_reserve() {
        for (name, mode) in [("fb-plain.mp4", Mode::Plain), ("fb-hybrid.mp4", Mode::Hybrid)] {
            let p = tmp(name);
            let w = write_av_with(&p, mode, 3, true, Some(64));
            w.finish().unwrap();
            let k = kinds(&p);
            let moov = k.iter().position(|k| k == b"moov").unwrap();
            let mdat = k.iter().position(|k| k == b"mdat").unwrap();
            assert!(moov > mdat, "{name}: the reserve should not have fit: {k:?}");
            assert!(faststart(&p).unwrap());
            let k = kinds(&p);
            assert!(k.iter().position(|k| k == b"moov").unwrap() < k.iter().position(|k| k == b"mdat").unwrap(), "{name}: {k:?}");
            assert!(!part_path(&p).exists());
            assert_eq!(read(&p).unwrap().video().unwrap().samples.len(), 90);
            if let Some(pr) = testdata::probe(&p) {
                assert_eq!(pr.packets("h264"), Some(90), "{pr:?}");
                assert!(pr.stderr.trim().is_empty(), "{}", pr.stderr);
            }
            if let Some(e) = testdata::decode_errors(&p) {
                assert!(e.trim().is_empty(), "{name}: {e}");
            }
        }
    }

    /// With room reserved there is no copy at all: the moov is in front
    /// straight from `finish`, the file has the length it was written with, and
    /// ffmpeg decodes every frame.
    #[test]
    fn a_reserved_index_needs_no_copy() {
        for (name, mode) in [("rs-plain.mp4", Mode::Plain), ("rs-hybrid.mp4", Mode::Hybrid)] {
            let p = tmp(name);
            let w = write_av_with(&p, mode, 3, true, Some(16 << 10));
            let done = w.finish().unwrap();
            assert_eq!(std::fs::metadata(&p).unwrap().len(), done.bytes);
            assert!(!faststart(&p).unwrap(), "{name}: nothing left to move");
            let k = kinds(&p);
            assert!(k.iter().position(|k| k == b"moov").unwrap() < k.iter().position(|k| k == b"mdat").unwrap(), "{name}: {k:?}");
            if let Some(pr) = testdata::probe(&p) {
                assert_eq!(pr.packets("h264"), Some(90), "{pr:?}");
                assert!(pr.stderr.trim().is_empty(), "{}", pr.stderr);
            }
            if let Some(e) = testdata::decode_errors(&p) {
                assert!(e.trim().is_empty(), "{name}: {e}");
            }
        }
    }

    /// A short recording keeps no dead space: the unused room after the index
    /// is given back, the offsets follow, and ffmpeg still decodes every frame.
    #[test]
    fn a_small_clip_gives_back_its_unused_index_room() {
        let p = tmp("cp-hybrid.mp4");
        // 200 KB reserved, about 3 KB used.
        write_av_with(&p, Mode::Hybrid, 3, true, Some(200 << 10)).finish().unwrap();
        let before = std::fs::metadata(&p).unwrap().len();
        assert!(compact(&p).unwrap());
        let after = std::fs::metadata(&p).unwrap().len();
        assert!(before - after > 150 << 10, "{before} -> {after}");
        assert!(!part_path(&p).exists());
        let info = read(&p).unwrap();
        assert_eq!(info.layout, Layout::Regular);
        let bytes = std::fs::read(&p).unwrap();
        for s in &info.video().unwrap().samples {
            let d = &bytes[s.offset as usize..(s.offset + s.size as u64) as usize];
            assert!(crate::media::container::codec::lp_nals(d).count() >= 1, "offset points at the wrong bytes");
        }
        if let Some(pr) = testdata::probe(&p) {
            assert_eq!(pr.packets("h264"), Some(90), "{pr:?}");
            assert!(pr.stderr.trim().is_empty(), "{}", pr.stderr);
        }
        if let Some(e) = testdata::decode_errors(&p) {
            assert!(e.trim().is_empty(), "{e}");
        }
        assert!(!compact(&p).unwrap(), "nothing left to give back");
    }

    /// A clip deleted, or replaced, while the copy ran is not brought back.
    #[test]
    fn a_clip_changed_during_the_copy_is_left_alone() {
        let p = tmp("cp-changed.mp4");
        write_av_with(&p, Mode::Plain, 1, false, Some(200 << 10)).finish().unwrap();
        let moved = tmp("cp-changed-moved.mp4");
        let _ = std::fs::remove_file(&moved);
        let r = rewrite(&p, |src, len| {
            let top = scan(src, len).unwrap();
            // The user renames the clip in the middle of the copy.
            std::fs::rename(&p, &moved).unwrap();
            Ok(Some(top.iter().map(|t| Piece::Range(t.start, t.len)).collect()))
        });
        assert!(!r.unwrap());
        assert!(!p.exists(), "the old name must not come back");
        assert!(!part_path(&p).exists());
        assert!(moved.exists());
    }

    #[test]
    fn running_it_twice_and_foreign_files_are_harmless() {
        let p = tmp("fs-twice.mp4");
        write_av(&p, Mode::Plain, 1, false).finish().unwrap();
        assert!(!faststart(&p).unwrap(), "already moov-first");
        let g = tmp("fs-garbage.mp4");
        std::fs::write(&g, vec![7u8; 500]).unwrap();
        assert!(!faststart(&g).unwrap());
        assert_eq!(std::fs::read(&g).unwrap(), vec![7u8; 500]);
    }

    #[test]
    fn a_leftover_part_file_does_not_stop_the_next_one() {
        let p = tmp("fs-leftover.mp4");
        write_av(&p, Mode::Plain, 1, false).finish().unwrap();
        std::fs::write(part_path(&p), b"junk").unwrap();
        let _ = faststart(&p);
        assert!(read(&p).is_ok());
    }
}
