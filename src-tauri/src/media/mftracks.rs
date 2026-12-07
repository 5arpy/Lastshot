//! Which Media Foundation stream is which sound track of a file.
//!
//! Windows' MP4 reader lists a file's streams in an order of its own and
//! numbers them its own way: measured on a clip with the picture, a mix and
//! three tracks (track IDs 1 to 5 in that order), Media Foundation listed the
//! mic first, then the voice chat, the game, the mix and the picture last, with
//! stream identifiers 1 to 5 in that order. So "the first sound stream" by
//! index is a clip's mic, not its mix, and no attribute says which track a
//! stream is.
//!
//! These helpers give the sound streams in the file's own track order: each
//! stream's first frame sizes are matched against the file's tracks as
//! Lastshot's own MP4/MKV reader lists them (AAC frame sizes follow the sound,
//! so they tell tracks apart; Media Foundation hands the same frames over).
//! A file Lastshot cannot read, or one sound track, keeps Windows' order.
//! Track 1 (a Lastshot clip's mix, the one every player starts with) is then
//! what the editor, trim and share read, and "track 3" is the file's third.

#![cfg(all(windows, not(feature = "headless-sim")))]

use std::path::Path;

use windows::core::PCWSTR;
use windows::Win32::Media::MediaFoundation::*;

/// How many frames of each track are compared (about 5 s: tracks silent at first differ later).
const SIG: usize = 256;

/// The sound streams of a reader (stream indices), in Windows' order.
unsafe fn mf_sounds(r: &IMFSourceReader) -> Vec<u32> {
    let mut out = Vec::new();
    for i in 0..32u32 {
        let Ok(t) = r.GetNativeMediaType(i, 0) else { continue };
        if t.GetGUID(&MF_MT_MAJOR_TYPE).ok() == Some(MFMediaType_Audio) {
            out.push(i);
        }
    }
    out
}

/// The first frame sizes of every sound track, in the file's order (Lastshot's own reader).
fn file_signatures(path: &Path) -> Option<Vec<Vec<u32>>> {
    use crate::media::container::{mkv, mp4};
    let mut head = [0u8; 64];
    let n = std::io::Read::read(&mut std::fs::File::open(path).ok()?, &mut head).ok()?;
    let tracks = if mkv::is_mkv(&head[..n]) { mkv::read(path).ok()?.tracks } else { mp4::read_with(path, false).ok()?.tracks };
    Some(tracks.iter().filter(|t| !t.config.is_video() && !t.samples.is_empty()).map(|t| t.samples.iter().take(SIG).map(|s| s.size).collect()).collect())
}

/// The first frame sizes of each of `streams`, as Media Foundation hands them over.
unsafe fn mf_signatures(path: &Path, streams: &[u32]) -> Option<Vec<Vec<u32>>> {
    let src: Vec<u16> = path.as_os_str().encode_wide_z();
    let r = MFCreateSourceReaderFromURL(PCWSTR(src.as_ptr()), None::<&IMFAttributes>).ok()?;
    r.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).ok()?;
    for &s in streams {
        r.SetStreamSelection(s, true).ok()?;
    }
    let mut sigs: Vec<Vec<u32>> = vec![Vec::new(); streams.len()];
    let mut ended = vec![false; streams.len()];
    // Enough reads for every stream to give its frames (they come interleaved by time).
    for _ in 0..SIG * streams.len() * 4 {
        let mut idx = 0u32;
        let mut flags = 0u32;
        let mut sample: Option<IMFSample> = None;
        r.ReadSample(MF_SOURCE_READER_ANY_STREAM.0 as u32, 0, Some(&mut idx), Some(&mut flags), None, Some(&mut sample)).ok()?;
        let Some(k) = streams.iter().position(|s| *s == idx) else { continue };
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            ended[k] = true;
        }
        if let Some(s) = sample {
            if sigs[k].len() < SIG {
                sigs[k].push(s.GetTotalLength().ok()?);
            }
            if sigs[k].len() >= SIG {
                ended[k] = true;
                let _ = r.SetStreamSelection(idx, false);
            }
        }
        if ended.iter().all(|e| *e) {
            break;
        }
    }
    Some(sigs)
}

trait WideZ {
    fn encode_wide_z(&self) -> Vec<u16>;
}
impl WideZ for std::ffi::OsStr {
    fn encode_wide_z(&self) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        self.encode_wide().chain(std::iter::once(0)).collect()
    }
}

/// The sound streams of `r` (opened on `path`), in the file's track order.
pub(crate) unsafe fn sound_streams(path: &Path, r: &IMFSourceReader) -> Vec<u32> {
    let mf = mf_sounds(r);
    if mf.len() < 2 {
        return mf;
    }
    let Some(file) = file_signatures(path) else { return mf };
    if file.len() != mf.len() {
        return mf;
    }
    let Some(theirs) = mf_signatures(path, &mf) else { return mf };
    let mut out: Vec<u32> = Vec::with_capacity(mf.len());
    for sig in &file {
        let hit = mf.iter().zip(&theirs).find(|(i, s)| !out.contains(i) && !s.is_empty() && s.as_slice() == sig.as_slice());
        match hit {
            Some((i, _)) => out.push(*i),
            None => return mf,
        }
    }
    out
}

/// The file's first sound track (a Lastshot clip's mix), as a stream index of `r`.
pub(crate) unsafe fn first_sound(path: &Path, r: &IMFSourceReader) -> Option<u32> {
    sound_streams(path, r).first().copied()
}
