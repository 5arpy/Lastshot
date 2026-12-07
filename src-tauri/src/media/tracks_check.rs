//! Separate tracks, end to end (`cargo test --lib tracks_check -- --test-threads 1`).
//!
//! The real audio thread runs with the made-up sound of test copies: a game
//! (440 Hz, with a 1 kHz beep in the first tenth of every second), a voice
//! chat (660 Hz) and a mic (880 Hz), beside a real H.264 picture in the same
//! ring. The replay is saved the way Save saves it and read back twice: by our
//! own MP4 reader (track names, which track players start with) and by
//! Windows' own decoder (Media Foundation, as the editor, trim and share read
//! clips), which decodes every track to samples. Then:
//! - the mix is the first sound track and the only one players start with;
//! - the game, the voice chat and the mic each have a track, named after what
//!   was heard on it, holding only their own tone; nothing else is a track;
//! - the beeps of the game track and of the mix fall at the same moment
//!   (in step to well under one video frame);
//! - one more track costs what the measured encoder time says.
//!
//! The finished clip is kept at `%TEMP%\lastshot-tracks-check\three-sources.mp4`
//! for the viewer check in a test copy.

#![cfg(all(test, windows, not(feature = "headless-sim")))]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use windows::core::PCWSTR;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

use super::container::{mp4, testdata::H264Stream};
use super::disk_ring::Held;
use super::recorder::{EncodedPacket, QpcClock, RollingRingBuffer, TrackKind, VideoFormatHeader, HNS_PER_SECOND};

fn wide(p: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

/// Every sound track of the file in the file's track order (Windows lists the
/// streams in an order of its own: `mftracks` maps them back, as the editor,
/// trim and share do), decoded to mono float: (stream index, first sample time
/// in 100 ns, samples).
fn decode_sound(path: &Path) -> Vec<(u32, i64, Vec<f32>)> {
    let mut out = Vec::new();
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let _ = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
        let mut a: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut a, 1).unwrap();
        let a = a.unwrap();
        let src = wide(path);
        let probe = MFCreateSourceReaderFromURL(PCWSTR(src.as_ptr()), &a).unwrap();
        let order = super::mftracks::sound_streams(path, &probe);
        for i in order {
            // A reader of its own per stream: one that read another stream to its end starts there.
            let reader = MFCreateSourceReaderFromURL(PCWSTR(src.as_ptr()), &a).unwrap();
            reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).unwrap();
            {
                let t = MFCreateMediaType().unwrap();
                t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).unwrap();
                t.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_Float).unwrap();
                reader.SetCurrentMediaType(i, None, &t).unwrap();
                reader.SetStreamSelection(i, true).unwrap();
                let cur = reader.GetCurrentMediaType(i).unwrap();
                let ch = cur.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS).unwrap_or(2).max(1) as usize;
                let mut first: Option<i64> = None;
                let mut samples: Vec<f32> = Vec::new();
                loop {
                    let mut flags = 0u32;
                    let mut ts = 0i64;
                    let mut sample: Option<IMFSample> = None;
                    reader.ReadSample(i, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample)).unwrap();
                    if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                        break;
                    }
                    let Some(s) = sample else { continue };
                    first.get_or_insert(ts);
                    let buf = s.ConvertToContiguousBuffer().unwrap();
                    let mut p: *mut u8 = std::ptr::null_mut();
                    let mut len = 0u32;
                    buf.Lock(&mut p, None, Some(&mut len)).unwrap();
                    let f = std::slice::from_raw_parts(p as *const f32, len as usize / 4);
                    samples.extend(f.chunks_exact(ch).map(|fr| fr.iter().sum::<f32>() / ch as f32));
                    let _ = buf.Unlock();
                }
                reader.SetStreamSelection(i, false).unwrap();
                out.push((i, first.unwrap_or(0), samples));
            }
        }
    }
    out
}

/// Power of `freq` in `x` (Goertzel), per sample.
fn power(x: &[f32], freq: f32) -> f32 {
    let w = std::f32::consts::TAU * freq / 48_000.0;
    let c = 2.0 * w.cos();
    let (mut s1, mut s2) = (0.0f32, 0.0f32);
    for v in x {
        let s = v + c * s1 - s2;
        s2 = s1;
        s1 = s;
    }
    (s1 * s1 + s2 * s2 - c * s1 * s2) / x.len().max(1) as f32
}

/// Times (seconds from the file's start) where the 1 kHz beep starts.
/// A 10 ms window (fine enough to keep the 880 Hz mic out of the 1 kHz bin)
/// slid by 1 ms; the onset is where the window first holds about a quarter of a
/// beep, the same point on every track.
fn beeps(first_hns: i64, x: &[f32]) -> Vec<f64> {
    let (win, hop) = (480usize, 48usize);
    let mut out = Vec::new();
    let mut on = false;
    let mut at = 0usize;
    while at + win <= x.len() {
        let loud = power(&x[at..at + win], 1000.0) > 2.0;
        if loud && !on {
            out.push(first_hns as f64 / 1e7 + at as f64 / 48_000.0);
        }
        on = loud;
        at += hop;
    }
    out
}

fn kept_path() -> PathBuf {
    let d = std::env::temp_dir().join("lastshot-tracks-check");
    std::fs::create_dir_all(&d).unwrap();
    d.join("three-sources.mp4")
}

#[test]
fn a_clip_with_three_sources_has_the_mix_and_three_tracks_in_step() {
    super::audio::TEST_SYNTH.store(true, Ordering::Relaxed);
    super::audio::set_separate(true);
    let clock = Arc::new(QpcClock::new());
    let ring = Arc::new(Mutex::new(RollingRingBuffer::new(60, 256)));
    let generation = Arc::new(AtomicU32::new(1));
    let capture = super::audio::AudioCapture::start(
        true,
        true,
        Arc::new(AtomicU32::new(1000)),
        Arc::new(AtomicU32::new(1000)),
        Arc::new(RwLock::new(None)),
        Arc::clone(&ring),
        Arc::clone(&generation),
        Arc::new(Mutex::new(None)),
        Arc::clone(&clock),
        false,
        Arc::new(AtomicBool::new(false)),
    )
    .unwrap();

    // Four seconds of picture at 30 fps, stamped on the engine clock as it runs.
    let stream = H264Stream::new(320, 240);
    let frame = HNS_PER_SECOND / 30;
    std::thread::sleep(std::time::Duration::from_millis(400));
    let t0 = clock.now_hns();
    for i in 0..120u32 {
        let at = t0 + i as i64 * frame;
        while clock.now_hns() < at {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        let (au, key) = stream.frame(i, 30);
        ring.lock().push(EncodedPacket { track: TrackKind::Video, data: Arc::from(au.into_boxed_slice()), pts_hns: at, duration_hns: frame, keyframe: key, generation: 1, atrack: 0 });
    }
    // The sound runs a little behind the clock (the mixer's delay).
    std::thread::sleep(std::time::Duration::from_millis(400));
    assert!(capture.stop_within(std::time::Duration::from_secs(8)).is_empty(), "the audio thread stops");
    super::audio::TEST_SYNTH.store(false, Ordering::Relaxed);

    let (video, audio) = ring.lock().snapshot(None);
    let per_track = |t: u8| audio.iter().filter(|p| p.atrack == t).count();
    let counts: Vec<usize> = (0..5).map(|t| per_track(t as u8)).collect();
    assert!(counts[0] > 100, "the mix has its frames: {counts:?}");
    for t in 1..5 {
        assert!(counts[t].abs_diff(counts[0]) <= 3, "every track runs beside the mix frame for frame: {counts:?}");
    }
    let silent_other = audio.iter().filter(|p| p.atrack == 3).all(|p| super::container::codec::is_silent_aac(&p.data));
    assert!(silent_other, "nothing plays on Other apps: only 6-byte silent frames");

    let header = VideoFormatHeader { width: 320, height: 240, fps_num: 30, fps_den: 1, bitrate: 1_000_000, profile: 66, codec: 0, sequence_header: stream.header() };
    let path = kept_path();
    let _ = std::fs::remove_file(&path);
    let v: Vec<Held> = video.into_iter().map(Held::Mem).collect();
    let a: Vec<Held> = audio.into_iter().map(Held::Mem).collect();
    let t_save = std::time::Instant::now();
    super::recorder::mux_packets_to_mp4(&path, &header, &v, &a).unwrap();
    let save_ms = t_save.elapsed().as_secs_f64() * 1000.0;

    // Our reader: the names and which track players start with.
    let info = mp4::read(&path).unwrap();
    let sounds: Vec<&super::container::TrackData> = info.tracks.iter().filter(|t| !t.config.is_video()).collect();
    let names: Vec<String> = sounds.iter().map(|t| t.config.name.clone().unwrap_or_default()).collect();
    assert_eq!(names, vec!["Mix", "Test game", "Test voice chat", "Mic"], "the mix first, then each source heard, by name; no silent Other apps");
    // The viewer's and editor's track list reads them the same way (its own probe).
    let seen = super::container::probe::read(&path).unwrap();
    let listed: Vec<String> = seen.tracks.iter().filter(|t| t.kind == "audio").map(|t| t.name.clone()).collect();
    assert_eq!(listed, names, "the track list names each track as the file does");
    // Each track of the file holds the packets of its own ring track (byte for byte).
    let raw = std::fs::read(&path).unwrap();
    let holds: Vec<Vec<u8>> = sounds
        .iter()
        .map(|t| {
            let s = t.samples[t.samples.len() / 2];
            let bytes = &raw[s.offset as usize..s.offset as usize + s.size as usize];
            let mut found: Vec<u8> = a.iter().filter(|p| p.with_data(|d| d == bytes).unwrap_or(false)).map(|p| p.atrack()).collect();
            found.dedup();
            found
        })
        .collect();
    eprintln!("HOLDS (ring tracks per file track): {holds:?}");
    assert_eq!(holds, vec![vec![0u8], vec![1], vec![2], vec![4]], "file tracks hold the mix, the game, the voice chat and the mic packets");
    let bytes_per_min: Vec<f64> = sounds
        .iter()
        .map(|t| t.samples.iter().map(|s| s.size as f64).sum::<f64>() / t.duration_seconds().max(0.1) * 60.0 / 1e6)
        .collect();

    // Windows' decoder: every track decodes, each holds its own tone.
    let decoded = decode_sound(&path);
    assert_eq!(decoded.len(), 4, "Media Foundation sees the mix and three tracks");
    let mid = |x: &Vec<f32>| -> Vec<f32> {
        let n = x.len();
        x[n / 4..n / 4 + 24_000.min(n / 2)].to_vec()
    };
    let tones: Vec<[f32; 3]> = decoded.iter().map(|(_, _, x)| {
        let m = mid(x);
        [power(&m, 440.0), power(&m, 660.0), power(&m, 880.0)]
    }).collect();
    eprintln!("TONES (440, 660, 880) per decoded stream: {:?}", decoded.iter().zip(&tones).map(|(d, t)| (d.0, d.1, d.2.len(), *t)).collect::<Vec<_>>());
    let mix = tones[0];
    assert!(mix.iter().all(|p| *p > 1e-5), "the mix holds the game, the voice chat and the mic: {mix:?}");
    for (k, want) in [(1usize, 0usize), (2, 1), (3, 2)] {
        let t = tones[k];
        for (j, p) in t.iter().enumerate() {
            if j == want {
                assert!(*p > 1e-5, "track {k} holds its tone: {t:?}");
            } else {
                assert!(*p < t[want] / 1000.0, "track {k} holds only its own tone (30 dB apart): {t:?}");
            }
        }
    }

    // In step: the game's beeps fall where the mix's do.
    let mix_beeps = beeps(decoded[0].1, &decoded[0].2);
    let game_beeps = beeps(decoded[1].1, &decoded[1].2);
    assert!(mix_beeps.len() >= 2 && mix_beeps.len() == game_beeps.len(), "beeps: mix {mix_beeps:?} game {game_beeps:?}");
    let worst = mix_beeps.iter().zip(&game_beeps).map(|(a, b)| (a - b).abs()).fold(0.0, f64::max);
    assert!(worst < 0.002, "the game track and the mix are in step (worst {:.2} ms, a frame is 16.7 ms)", worst * 1000.0);
    let starts: Vec<i64> = decoded.iter().map(|d| d.1).collect();
    assert!(starts.iter().all(|s| (s - starts[0]).abs() < HNS_PER_SECOND / 1000), "every track starts with the mix: {starts:?}");

    // Trim keeps every track and its name; a share sends the mix alone; the
    // viewer's copy of one track has that track and no picture.
    let dir = path.parent().unwrap();
    let cut = dir.join("cut.mp4");
    let _ = std::fs::remove_file(&cut);
    let (secs, snapped) = super::container::remux::cut(&path, &cut, 1.0, 3.0, false).unwrap();
    assert!(snapped <= 1.0 + 1e-6 && secs > 1.5 && secs < 3.1, "a key-frame cut: {snapped} s on, {secs} s long");
    let cut_names: Vec<String> = mp4::read(&cut).unwrap().tracks.iter().filter(|t| !t.config.is_video()).map(|t| t.config.name.clone().unwrap_or_default()).collect();
    assert_eq!(cut_names, names, "a trimmed clip keeps every track, named");
    let cut_tones = decode_sound(&cut);
    assert!(cut_tones.len() == 4 && power(&cut_tones[1].2, 660.0) < power(&cut_tones[1].2, 440.0) / 100.0, "the trimmed game track is still the game");
    let shared = dir.join("shared.mp4");
    let _ = std::fs::remove_file(&shared);
    assert!(super::library::share_whole(&path, &shared).unwrap().is_some(), "a clip with tracks is shared as a copy");
    assert_eq!(super::container::remux::sound_tracks(&shared), 1, "a shared clip carries the mix only");
    let shared_mix = decode_sound(&shared);
    assert!([440.0, 660.0, 880.0].iter().all(|f| power(&shared_mix[0].2, *f) > 1e-5), "and that one track is the mix");
    let one = dir.join("voice-only.mp4");
    let _ = std::fs::remove_file(&one);
    super::container::remux::remux_sound(&path, &one, 2, &mut |_| {}).unwrap();
    let one_info = mp4::read(&one).unwrap();
    assert!(one_info.tracks.len() == 1 && !one_info.tracks[0].config.is_video(), "the viewer's copy has one sound track, no picture");
    assert_eq!(one_info.tracks[0].config.name.as_deref(), Some("Test voice chat"));
    let one_tone = decode_sound(&one);
    assert!(power(&one_tone[0].2, 440.0) < power(&one_tone[0].2, 660.0) / 100.0, "and it is the voice chat");
    assert!((one_tone[0].1 - starts[0]).abs() < HNS_PER_SECOND / 1000, "it starts where the clip's tracks start, so it plays in step");
    // The editor: a clip without its voice chat renders the game and the mic only; a clip as it
    // is renders its mix (every source); one track alone is that track.
    let wav = |name: &str, tracks: serde_json::Value| -> Vec<f32> {
        let item: super::compose::AudioItem = serde_json::from_value(serde_json::json!({ "path": path, "start": 0, "duration": 3.0, "srcIn": 0.5, "tracks": tracks })).unwrap();
        let out = dir.join(name);
        let _ = std::fs::remove_file(&out);
        super::compose::export_audio(&[item], 3.0, &out, &mut |_| {}).unwrap();
        let b = std::fs::read(&out).unwrap();
        let _ = std::fs::remove_file(&out);
        let at = b.windows(4).position(|w| w == b"data").expect("a WAV data chunk") + 8;
        // Stereo 16-bit: the left channel.
        b[at..].chunks_exact(4).map(|f| i16::from_le_bytes([f[0], f[1]]) as f32 / 32768.0).collect()
    };
    let heard = |x: &[f32]| -> [f32; 3] {
        let m = &x[x.len() / 4..x.len() / 4 + 24_000.min(x.len() / 2)];
        [power(m, 440.0), power(m, 660.0), power(m, 880.0)]
    };
    let as_is = heard(&wav("ed-mix.wav", serde_json::json!([])));
    let no_voice = heard(&wav("ed-novoice.wav", serde_json::json!([{ "n": 1, "vol": 1.0 }, { "n": 3, "vol": 1.0 }])));
    let voice = heard(&wav("ed-voice.wav", serde_json::json!([{ "n": 2, "vol": 1.0 }])));
    eprintln!("EDITOR (440, 660, 880): as is {as_is:?}; without voice {no_voice:?}; voice alone {voice:?}");
    assert!(as_is.iter().all(|p| *p > 1e-5), "a clip as it is renders the mix: {as_is:?}");
    assert!(no_voice[0] > 1e-5 && no_voice[2] > 1e-5 && no_voice[1] < no_voice[0] / 1000.0, "without the voice chat: the game and the mic, no voice: {no_voice:?}");
    assert!(voice[1] > 1e-5 && voice[0] < voice[1] / 1000.0 && voice[2] < voice[1] / 1000.0, "the voice chat alone: {voice:?}");
    for p in [&cut, &shared, &one] {
        let _ = std::fs::remove_file(p);
    }

    // What one more track costs.
    let enc = super::audio::time_aac_frames(470).expect("the AAC encoder starts");
    let per_frame_us = enc.as_secs_f64() * 1e6 / 470.0;
    let cpu_pct = per_frame_us * (48_000.0 / 1024.0) / 1e6 * 100.0;
    eprintln!(
        "TRACKS: names {names:?}; MB/min per track {bytes_per_min:.2?}; encoder {per_frame_us:.0} us/frame = {cpu_pct:.2}% of one core per track; worst beep offset {:.2} ms; save {save_ms:.0} ms; file {}",
        worst * 1000.0,
        path.display()
    );
}
