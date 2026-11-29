//! Real-result checks for exports (run by hand, they write and decode video):
//!
//! `cargo test --release --lib shrink_verify -- --ignored --nocapture --test-threads 1`
//!
//! Each check writes a clip with a known moving test pattern (checkerboard,
//! gradients, colour ramps), exports it the way the app does (area crop,
//! share-size shrink, plain re-encode), decodes every output with an
//! independent pitch-aware reader and compares the frames with the pattern
//! the source had at that place. Stride or plane mistakes shear or smear
//! the picture and drop the score far below the bar; a correct export only
//! loses what the codec and the scaler lose.

#![cfg(all(test, windows, not(feature = "headless-sim")))]

use std::path::{Path, PathBuf};

use windows::core::PCWSTR;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

use super::recorder::HNS_PER_SECOND;
use super::shrink::{self, Crop, Segment, Target};

// ---------------------------------------------------------------- pattern

/// The test pattern at full-frame pixel (x, y) of frame `t`: Y, U, V.
/// A 32 px checkerboard moving 4 px per frame (any row shift or stride
/// slip breaks its edges), on a diagonal ramp; U follows x, V follows y.
pub fn pattern(x: u32, y: u32, t: u32, w: u32, h: u32) -> (u8, u8, u8) {
    let cx = (x + 4 * t) / 32;
    let cy = y / 32;
    let check = ((cx + cy) & 1) as u32;
    let ramp = ((x + y) * 60 / (w + h).max(1)) as u32;
    let yv = 40 + check * 130 + ramp; // 40..230
    let u = 40 + (x * 176 / w.max(1)) as u32;
    let v = 40 + (y * 176 / h.max(1)) as u32;
    (yv.min(235) as u8, u.min(240) as u8, v.min(240) as u8)
}

pub struct Frame {
    pub ts: i64,
    pub w: u32,
    pub h: u32,
    pub y: Vec<u8>,
    pub uv: Vec<u8>, // interleaved, w/2 * h/2 pairs
}

fn mf() {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let _ = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET);
    }
}

fn wide(p: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

fn pack(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | lo as u64
}

/// Writes `seconds` of the pattern at `w x h`, `fps`, H.264 (+ a 440 Hz AAC
/// tone with `audio`). `hw` uses the GPU encoder (fast, for long clips).
pub fn write_pattern_clip(path: &Path, w: u32, h: u32, fps: u32, seconds: f32, bitrate: u32, audio: bool, hw: bool) {
    mf();
    let _ = std::fs::remove_file(path);
    unsafe {
        let mut a: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut a, 3).unwrap();
        let a = a.unwrap();
        a.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4).unwrap();
        a.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, hw as u32).unwrap();
        a.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1).unwrap();
        let out = wide(path);
        let writer = MFCreateSinkWriterFromURL(PCWSTR(out.as_ptr()), None, &a).unwrap();

        let h264 = MFCreateMediaType().unwrap();
        h264.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).unwrap();
        h264.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264).unwrap();
        h264.SetUINT32(&MF_MT_AVG_BITRATE, bitrate).unwrap();
        h264.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).unwrap();
        h264.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)).unwrap();
        h264.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).unwrap();
        h264.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).unwrap();
        h264.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32).unwrap();
        let vs = writer.AddStream(&h264).unwrap();
        let nv12 = MFCreateMediaType().unwrap();
        nv12.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).unwrap();
        nv12.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).unwrap();
        nv12.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).unwrap();
        nv12.SetUINT64(&MF_MT_FRAME_RATE, pack(fps, 1)).unwrap();
        nv12.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1)).unwrap();
        nv12.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32).unwrap();
        nv12.SetUINT32(&MF_MT_DEFAULT_STRIDE, w).unwrap();
        writer.SetInputMediaType(vs, &nv12, None).unwrap();

        let rate = 48_000u32;
        let aus = if audio {
            let aac = MFCreateMediaType().unwrap();
            aac.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).unwrap();
            aac.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC).unwrap();
            aac.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).unwrap();
            aac.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate).unwrap();
            aac.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2).unwrap();
            aac.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 20_000).unwrap();
            let s = writer.AddStream(&aac).unwrap();
            let pcm = MFCreateMediaType().unwrap();
            pcm.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio).unwrap();
            pcm.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM).unwrap();
            pcm.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16).unwrap();
            pcm.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate).unwrap();
            pcm.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2).unwrap();
            pcm.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4).unwrap();
            pcm.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * 4).unwrap();
            writer.SetInputMediaType(s, &pcm, None).unwrap();
            Some(s)
        } else {
            None
        };
        writer.BeginWriting().unwrap();

        // The pattern only moves horizontally: build the rows of one frame
        // from a per-t row cache (fast enough for minutes of 1080p).
        let frames = (seconds * fps as f32).round() as u32;
        let fl = (w * h * 3 / 2) as usize;
        let dur = HNS_PER_SECOND / fps as i64;
        let mut asamples = 0u64;
        for t in 0..frames {
            let buf = MFCreateMemoryBuffer(fl as u32).unwrap();
            let mut p: *mut u8 = std::ptr::null_mut();
            buf.Lock(&mut p, None, None).unwrap();
            let d = std::slice::from_raw_parts_mut(p, fl);
            for y in 0..h {
                for x in 0..w {
                    d[(y * w + x) as usize] = pattern(x, y, t, w, h).0;
                }
            }
            let uv0 = (w * h) as usize;
            for y in 0..h / 2 {
                for x in 0..w / 2 {
                    let (_, u, v) = pattern(x * 2, y * 2, t, w, h);
                    let i = uv0 + (y * w + x * 2) as usize;
                    d[i] = u;
                    d[i + 1] = v;
                }
            }
            buf.Unlock().unwrap();
            buf.SetCurrentLength(fl as u32).unwrap();
            let s = MFCreateSample().unwrap();
            s.AddBuffer(&buf).unwrap();
            s.SetSampleTime(t as i64 * dur).unwrap();
            s.SetSampleDuration(dur).unwrap();
            writer.WriteSample(vs, &s).unwrap();
            if let Some(a) = aus {
                // Audio up to this frame's end.
                let until = ((t + 1) as u64 * rate as u64) / fps as u64;
                let n = (until - asamples) as usize;
                if n > 0 {
                    let ab = MFCreateMemoryBuffer((n * 4) as u32).unwrap();
                    let mut ap: *mut u8 = std::ptr::null_mut();
                    ab.Lock(&mut ap, None, None).unwrap();
                    let ad = std::slice::from_raw_parts_mut(ap as *mut i16, n * 2);
                    for i in 0..n {
                        let ph = (asamples + i as u64) as f32 * 440.0 * std::f32::consts::TAU / rate as f32;
                        let v = (ph.sin() * 8000.0) as i16;
                        ad[i * 2] = v;
                        ad[i * 2 + 1] = v;
                    }
                    ab.Unlock().unwrap();
                    ab.SetCurrentLength((n * 4) as u32).unwrap();
                    let s = MFCreateSample().unwrap();
                    s.AddBuffer(&ab).unwrap();
                    s.SetSampleTime((asamples as i64 * HNS_PER_SECOND) / rate as i64).unwrap();
                    s.SetSampleDuration((n as i64 * HNS_PER_SECOND) / rate as i64).unwrap();
                    writer.WriteSample(a, &s).unwrap();
                    asamples = until;
                }
            }
        }
        writer.Finalize().unwrap();
    }
}

/// Decodes up to `max` frames (every `every`-th) with the software decoder,
/// at the stream's own size, reading the real pitch and plane offset.
pub fn decode(path: &Path, every: usize, max: usize) -> Vec<Frame> {
    mf();
    let mut out = Vec::new();
    unsafe {
        let mut a: Option<IMFAttributes> = None;
        MFCreateAttributes(&mut a, 1).unwrap();
        let a = a.unwrap();
        let src = wide(path);
        let reader = MFCreateSourceReaderFromURL(PCWSTR(src.as_ptr()), &a).unwrap();
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false).unwrap();
        let vi = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
        reader.SetStreamSelection(vi, true).unwrap();
        let t = MFCreateMediaType().unwrap();
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).unwrap();
        t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).unwrap();
        reader.SetCurrentMediaType(vi, None, &t).unwrap();
        let native = reader.GetNativeMediaType(vi, 0).unwrap();
        let fs = native.GetUINT64(&MF_MT_FRAME_SIZE).unwrap();
        let (w, h) = ((fs >> 32) as u32, fs as u32);
        let mut i = 0usize;
        loop {
            let mut flags = 0u32;
            let mut ts = 0i64;
            let mut sample: Option<IMFSample> = None;
            reader.ReadSample(vi, 0, None, Some(&mut flags), Some(&mut ts), Some(&mut sample)).unwrap();
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                break;
            }
            let Some(s) = sample else { continue };
            i += 1;
            if (i - 1) % every != 0 {
                continue;
            }
            let cur = reader.GetCurrentMediaType(vi).unwrap();
            let buf = s.ConvertToContiguousBuffer().unwrap();
            let f = super::shrink::read_nv12(&buf, &cur, 0, 0, w, h).expect("read nv12");
            out.push(Frame { ts, w, h, y: f.0, uv: f.1 });
            if out.len() >= max {
                break;
            }
        }
    }
    out
}

pub fn psnr(err2: f64, n: f64) -> f64 {
    if err2 <= 0.0 {
        return 99.0;
    }
    10.0 * (255.0f64 * 255.0 / (err2 / n)).log10()
}

/// Expected Y/U/V of output pixel (ox, oy) for a source of `sw x sh` whose
/// crop rect `(rx, ry, rw, rh)` (source pixels) was scaled to `ow x oh`:
/// the box average of the source pattern under that pixel.
fn expected(ox: u32, oy: u32, t: u32, sw: u32, sh: u32, r: (f64, f64, f64, f64), ow: u32, oh: u32, chroma: bool) -> (f64, f64, f64) {
    let (rx, ry, rw, rh) = r;
    let step = if chroma { 2.0 } else { 1.0 };
    let x0 = rx + ox as f64 * step * rw / ow as f64;
    let x1 = rx + (ox as f64 + 1.0) * step * rw / ow as f64;
    let y0 = ry + oy as f64 * step * rh / oh as f64;
    let y1 = ry + (oy as f64 + 1.0) * step * rh / oh as f64;
    let (mut a, mut b, mut c, mut n) = (0.0, 0.0, 0.0, 0.0);
    let mut y = y0.floor();
    while y < y1 {
        let mut x = x0.floor();
        while x < x1 {
            let (px, py) = ((x as u32).min(sw - 1), (y as u32).min(sh - 1));
            let (yy, u, v) = pattern(if chroma { px & !1 } else { px }, if chroma { py & !1 } else { py }, t, sw, sh);
            a += yy as f64;
            b += u as f64;
            c += v as f64;
            n += 1.0;
            x += 1.0;
        }
        y += 1.0;
    }
    (a / n, b / n, c / n)
}

pub struct Score {
    pub y: f64,
    pub u: f64,
    pub v: f64,
    pub t: u32,
}

/// Best match of a decoded frame against source frames near `t_guess`.
pub fn score(f: &Frame, t_guess: u32, sw: u32, sh: u32, r: (f64, f64, f64, f64)) -> Score {
    let mut best = Score { y: -1.0, u: 0.0, v: 0.0, t: 0 };
    let lo = t_guess.saturating_sub(3);
    for t in lo..=t_guess + 3 {
        let (mut ey, mut n) = (0.0, 0.0);
        // Every 3rd pixel keeps it quick; shear shows everywhere anyway.
        for oy in (0..f.h).step_by(3) {
            for ox in (0..f.w).step_by(3) {
                let e = expected(ox, oy, t, sw, sh, r, f.w, f.h, false).0;
                let d = f.y[(oy * f.w + ox) as usize] as f64 - e;
                ey += d * d;
                n += 1.0;
            }
        }
        let py = psnr(ey, n);
        if py > best.y {
            best = Score { y: py, u: 0.0, v: 0.0, t };
        }
    }
    let (mut eu, mut ev, mut n) = (0.0, 0.0, 0.0);
    for cy in (0..f.h / 2).step_by(2) {
        for cx in (0..f.w / 2).step_by(2) {
            let e = expected(cx, cy, best.t, sw, sh, r, f.w, f.h, true);
            let i = (cy * f.w + cx * 2) as usize;
            let du = f.uv[i] as f64 - e.1;
            let dv = f.uv[i + 1] as f64 - e.2;
            eu += du * du;
            ev += dv * dv;
            n += 1.0;
        }
    }
    best.u = psnr(eu, n);
    best.v = psnr(ev, n);
    best
}

fn dir() -> PathBuf {
    let d = std::env::temp_dir().join("lastshot-verify");
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Source clip (cached by name).
fn source(w: u32, h: u32, fps: u32, secs: f32, audio: bool) -> PathBuf {
    let p = dir().join(format!("src_{w}x{h}_{fps}_{secs}{}.mp4", if audio { "_a" } else { "" }));
    if !p.exists() {
        let br = ((w * h * fps) as f64 * 0.25) as u32;
        write_pattern_clip(&p, w, h, fps, secs, br.clamp(2_000_000, 60_000_000), audio, false);
    }
    p
}

struct Case {
    name: String,
    src: (u32, u32),
    /// Crop in source pixels (x, y, w, h); None = whole frame.
    crop: Option<(u32, u32, u32, u32)>,
    target: Target,
}

/// Runs one export and checks every decoded frame. Returns a report line
/// and whether it passed.
fn run_case(c: &Case, path_label: &str) -> (String, bool) {
    let (sw, sh) = c.src;
    let fps = 60;
    let src = source(sw, sh, fps, 2.0, true);
    let dest = dir().join(format!("out_{}_{path_label}.mp4", c.name));
    let _ = std::fs::remove_file(&dest);
    let crop = c.crop.map(|(x, y, w, h)| Crop {
        x: x as f32 / sw as f32,
        y: y as f32 / sh as f32,
        w: w as f32 / sw as f32,
        h: h as f32 / sh as f32,
    });
    let t0 = std::time::Instant::now();
    let r = shrink::export(&[Segment { path: src.clone(), start: 0.0, end: None }], crop, c.target, &dest, &mut |_| {});
    let ms = t0.elapsed().as_millis();
    let r = match r {
        Ok(r) => r,
        Err(e) => return (format!("{:<28} {path_label:<6} EXPORT FAILED: {e}", c.name), false),
    };
    // The crop rect as the export really took it, in source pixels: the
    // GPU path cuts the exact window; the CPU path scales to the layout's
    // read size first and cuts there.
    let lay = shrink::layout(sw, sh, fps, 2.0, crop, c.target, true).unwrap();
    let rect = if r.engine == "gpu" {
        let (x, y, w, h) = shrink::crop_px(sw, sh, crop);
        (x as f64, y as f64, w as f64, h as f64)
    } else if lay.crops() {
        let sx = sw as f64 / lay.read_w as f64;
        let sy = sh as f64 / lay.read_h as f64;
        (lay.crop_x as f64 * sx, lay.crop_y as f64 * sy, lay.plan.width as f64 * sx, lay.plan.height as f64 * sy)
    } else {
        (0.0, 0.0, sw as f64, sh as f64)
    };
    let frames = decode(&dest, 7, 12);
    if frames.is_empty() {
        return (format!("{:<28} {path_label:<6} NO FRAMES DECODED", c.name), false);
    }
    let mut worst = Score { y: 99.0, u: 99.0, v: 99.0, t: 0 };
    for f in &frames {
        let t_guess = ((f.ts as f64 / HNS_PER_SECOND as f64) * fps as f64).round() as u32;
        let s = score(f, t_guess, sw, sh, rect);
        if s.y < worst.y {
            worst.y = s.y;
            worst.t = s.t;
        }
        worst.u = worst.u.min(s.u);
        worst.v = worst.v.min(s.v);
    }
    let scaled = (rect.2 - frames[0].w as f64).abs() > 2.0;
    let bar = if scaled { 22.0 } else { 28.0 };
    let size_ok = match c.target {
        Target::Size(b) => r.size_bytes <= b,
        _ => true,
    };
    let dims_ok = frames[0].w == r.width && frames[0].h == r.height;
    let ok = worst.y >= bar && worst.u >= bar && worst.v >= bar && size_ok && dims_ok;
    (
        format!(
            "{:<28} {path_label:<6} {:<6} {}x{} -> {}x{}@{} {:>7} B {:>5} ms  PSNR Y {:5.1} U {:5.1} V {:5.1} (bar {bar}) frames {} {}",
            c.name,
            r.engine,
            sw,
            sh,
            frames[0].w,
            frames[0].h,
            r.fps,
            r.size_bytes,
            ms,
            worst.y,
            worst.u,
            worst.v,
            frames.len(),
            if ok { "PASS" } else { "FAIL" }
        ),
        ok,
    )
}

fn cases() -> Vec<Case> {
    let q = Target::Quality;
    let small = Target::Size(1_000_000);
    let mut v = vec![
        Case { name: "1080p_whole_quality".into(), src: (1920, 1080), crop: None, target: q },
        Case { name: "1080p_whole_share".into(), src: (1920, 1080), crop: None, target: small },
        Case { name: "1080p_area_1037x613".into(), src: (1920, 1080), crop: Some((101, 77, 1037, 613)), target: q },
        Case { name: "1080p_area_641x359_edge".into(), src: (1920, 1080), crop: Some((0, 0, 641, 359)), target: q },
        Case { name: "1080p_area_333x777_corner".into(), src: (1920, 1080), crop: Some((1587, 303, 333, 777)), target: q },
        Case { name: "1080p_area_398x310".into(), src: (1920, 1080), crop: Some((812, 401, 398, 310)), target: q },
        Case { name: "1080p_area_tiny_100x60".into(), src: (1920, 1080), crop: Some((1820, 1020, 100, 60)), target: q },
        Case { name: "1080p_area_1037x613_share".into(), src: (1920, 1080), crop: Some((101, 77, 1037, 613)), target: small },
        // Area recordings that are then shared: odd sources.
        Case { name: "src398x310_share".into(), src: (398, 310), crop: None, target: Target::Size(300_000) },
        Case { name: "src398x310_quality".into(), src: (398, 310), crop: None, target: q },
        Case { name: "src1036x612_quality".into(), src: (1036, 612), crop: None, target: q },
        Case { name: "src1036x612_share".into(), src: (1036, 612), crop: None, target: Target::Size(400_000) },
        Case { name: "src640x358_quality".into(), src: (640, 358), crop: None, target: q },
        Case { name: "src332x776_quality".into(), src: (332, 776), crop: None, target: q },
        Case { name: "src332x776_area".into(), src: (332, 776), crop: Some((10, 30, 201, 333)), target: q },
    ];
    if std::env::var("LASTSHOT_VERIFY_4K").is_ok() {
        v.push(Case { name: "4k_area_1037x613".into(), src: (3840, 2160), crop: Some((2001, 1201, 1037, 613)), target: q });
        v.push(Case { name: "4k_whole_share".into(), src: (3840, 2160), crop: None, target: small });
    }
    v
}

#[test]
#[ignore]
fn verify_export_frames() {
    let only = std::env::var("LASTSHOT_VERIFY_ONLY").unwrap_or_default();
    let paths: Vec<String> = std::env::var("LASTSHOT_VERIFY_PATHS")
        .unwrap_or_else(|_| "auto".into())
        .split(',')
        .map(|s| s.trim().to_string())
        .collect();
    let mut fails = 0;
    let mut lines = Vec::new();
    for c in cases().iter().filter(|c| only.is_empty() || c.name.contains(&only)) {
        for p in &paths {
            std::env::set_var("LASTSHOT_SHRINK_PATH", p);
            let (line, ok) = run_case(c, p);
            println!("{line}");
            lines.push(line);
            if !ok {
                fails += 1;
            }
        }
    }
    std::env::remove_var("LASTSHOT_SHRINK_PATH");
    let _ = std::fs::write(dir().join("report.txt"), lines.join("\n"));
    assert_eq!(fails, 0, "{fails} export checks failed");
}

/// Timing: a 1080p60 clip of `LASTSHOT_TIME_SECS` (default 120) shrunk to
/// 10 MB, end to end, and the result decoded and checked.
#[test]
#[ignore]
fn time_shrink_1080p60() {
    let _ = env_logger::builder().is_test(true).filter_level(log::LevelFilter::Info).try_init();
    let secs: f32 = std::env::var("LASTSHOT_TIME_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(120.0);
    let mut failed = Vec::new();
    let p = dir().join(format!("long_1920x1080_60_{secs}.mp4"));
    if !p.exists() {
        let t0 = std::time::Instant::now();
        // ~4 Mbit/s like a real 2 min, 60 MB screen recording.
        write_pattern_clip(&p, 1920, 1080, 60, secs, 4_000_000, true, true);
        println!("made {} in {:.1} s ({} B)", p.display(), t0.elapsed().as_secs_f32(), std::fs::metadata(&p).unwrap().len());
    }
    for path in std::env::var("LASTSHOT_VERIFY_PATHS").unwrap_or_else(|_| "auto".into()).split(',') {
        std::env::set_var("LASTSHOT_SHRINK_PATH", path.trim());
        let dest = dir().join(format!("long_out_{secs}_{}.mp4", path.trim()));
        let _ = std::fs::remove_file(&dest);
        let t0 = std::time::Instant::now();
        let mut marks = Vec::new();
        let r = shrink::shrink_to_size(&p, &dest, 10_000_000, 0.0, None, &mut |x| marks.push((x, t0.elapsed().as_secs_f32())));
        let el = t0.elapsed().as_secs_f32();
        match r {
            Ok(r) => {
                let frames = decode(&dest, 97, 8);
                let mut worst = 99.0f64;
                for f in &frames {
                    let tg = ((f.ts as f64 / HNS_PER_SECOND as f64) * 60.0).round() as u32;
                    worst = worst.min(score(f, tg, 1920, 1080, (0.0, 0.0, 1920.0, 1080.0)).y);
                }
                println!(
                    "{secs} s 1080p60 -> {}x{}@{} {} B in {el:.1} s ({:.0} src fps), attempts {}, worst Y PSNR {worst:.1} over {} frames",
                    r.width,
                    r.height,
                    r.fps,
                    r.size_bytes,
                    secs * 60.0 / el,
                    r.attempts,
                    frames.len()
                );
                assert!(r.size_bytes <= 10_000_000);
                assert!(worst > 20.0);
            }
            Err(e) => {
                println!("{secs} s 1080p60 via {path}: FAILED after {el:.1} s: {e}");
                failed.push(path.to_string());
            }
        }
    }
    std::env::remove_var("LASTSHOT_SHRINK_PATH");
    assert!(failed.is_empty(), "failed: {failed:?}");
}

/// What the decoder really hands out for odd sizes (the root cause of the
/// broken colours): the reader set up the way the old export did, NV12 at
/// the clip's own size. Prints the type and the buffer layout.
#[test]
#[ignore]
fn show_decoder_buffer_layout() {
    use windows::core::Interface;
    for (w, h) in [(398u32, 310u32), (1036, 612), (1920, 1080), (640, 358)] {
        let p = source(w, h, 60, 2.0, true);
        mf();
        unsafe {
            let mut a: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut a, 2).unwrap();
            let a = a.unwrap();
            a.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1).unwrap();
            a.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1).unwrap();
            let src = wide(&p);
            let reader = MFCreateSourceReaderFromURL(PCWSTR(src.as_ptr()), &a).unwrap();
            let vi = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
            let t = MFCreateMediaType().unwrap();
            t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video).unwrap();
            t.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12).unwrap();
            t.SetUINT64(&MF_MT_FRAME_SIZE, pack(w, h)).unwrap();
            reader.SetCurrentMediaType(vi, None, &t).unwrap();
            let cur = reader.GetCurrentMediaType(vi).unwrap();
            let fs = cur.GetUINT64(&MF_MT_FRAME_SIZE).unwrap_or(0);
            let stride = cur.GetUINT32(&MF_MT_DEFAULT_STRIDE).map(|s| s as i32).ok();
            let mut flags = 0u32;
            let mut sample: Option<IMFSample> = None;
            reader.ReadSample(vi, 0, None, Some(&mut flags), None, Some(&mut sample)).unwrap();
            let s = sample.unwrap();
            let buf = s.GetBufferByIndex(0).unwrap();
            let len = buf.GetCurrentLength().unwrap();
            let pitch = buf.cast::<IMF2DBuffer>().ok().map(|b| {
                let mut p0: *mut u8 = std::ptr::null_mut();
                let mut pitch = 0i32;
                b.Lock2D(&mut p0, &mut pitch).unwrap();
                let _ = b.Unlock2D();
                pitch
            });
            println!(
                "{w}x{h}: decoder type {}x{} stride {:?}; buffer 2D pitch {:?}, {} bytes = {:.2} x w*h*1.5 (an unpadded frame is {} bytes); UV plane at {} not {}",
                fs >> 32,
                fs as u32,
                stride,
                pitch,
                len,
                len as f64 / (w * h * 3 / 2) as f64,
                w * h * 3 / 2,
                pitch.map(|p| p as u32 * (len / p as u32 * 2 / 3)).unwrap_or(len * 2 / 3),
                w * h
            );
        }
    }
}
