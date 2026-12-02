//! Editor helpers: waveforms, filmstrip pictures, sound export, and the
//! paths of files dropped on the page.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::media::compose::{self, AudioItem};

/// Answer to a drop: `{ id, paths }` (to the window the files were dropped on).
pub const EVT_DROP_PATHS: &str = "lastshot://drop-paths";

#[derive(Debug, Clone, Serialize)]
pub struct Peaks {
    /// Buckets per second.
    pub rate: f64,
    /// Peak per bucket, 0-255 (linear).
    pub data: Vec<u8>,
    /// Loudness (RMS) per bucket, 0-255 (linear), same length as `data`.
    pub rms: Vec<u8>,
}

pub type PeakKey = (PathBuf, u128, u64);

pub fn peak_cache() -> &'static Mutex<HashMap<PeakKey, Arc<Peaks>>> {
    static C: OnceLock<Mutex<HashMap<PeakKey, Arc<Peaks>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Viewer wave requests that were cancelled (the viewer moved on or closed).
pub fn cancelled() -> &'static Mutex<std::collections::HashSet<u64>> {
    static C: OnceLock<Mutex<std::collections::HashSet<u64>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

/// Stops a viewer's wave request (`ticket` from `audio_peaks`): queued, it never
/// starts; running, it stops at the next block of sound.
#[tauri::command]
pub fn audio_peaks_cancel(ticket: u64) {
    let mut c = cancelled().lock();
    if c.len() > 4096 {
        c.clear();
    }
    c.insert(ticket);
}

/// Waveform of a file's sound (`data` is empty when it has none). Cached
/// by path, size and change time.
///
/// The editor calls it plainly: normal priority, no cap (as it always was,
/// so its waves never wait behind the viewer's). The viewer's seek bar passes
/// a `ticket`: then it is background work (bg_work::wave_job, two at once,
/// background priority) and can be cancelled with `audio_peaks_cancel`.
#[tauri::command]
pub async fn audio_peaks(path: String, ticket: Option<u64>) -> Result<Peaks, String> {
    let p = PathBuf::from(&path);
    let meta = std::fs::metadata(&p).map_err(|e| format!("{path}: {e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let key = (p.clone(), mtime, meta.len());
    if let Some(hit) = peak_cache().lock().get(&key) {
        return Ok((**hit).clone());
    }
    let (rate, data, rms) = tauri::async_runtime::spawn_blocking(move || {
        crate::guard::wait_if_pressed(std::time::Duration::from_secs(15));
        let Some(t) = ticket else { return compose::audio_wave_until(&p, &|| false) };
        let stop = move || cancelled().lock().contains(&t);
        // Background work: a game in front always goes first. A cancelled ask
        // that is still waiting for a slot never starts.
        let out = crate::bg_work::wave_job(|| if stop() { Err(crate::media::recorder::RecorderError::Other("cancelled".into())) } else { compose::audio_wave_until(&p, &stop) });
        cancelled().lock().remove(&t);
        out
    })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let peaks = Peaks { rate, data, rms };
    let mut c = peak_cache().lock();
    if c.len() >= 48 {
        c.clear();
    }
    c.insert(key, Arc::new(peaks.clone()));
    Ok(peaks)
}

/// Frames at `times` (source seconds) as PNG data URLs `height` px tall;
/// "" for a time that could not be read.
#[tauri::command]
pub async fn video_thumbs(path: String, times: Vec<f64>, height: u32) -> Result<Vec<String>, String> {
    let p = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::wait_if_pressed(std::time::Duration::from_secs(15));
        compose::video_thumbs(&p, &times, height)
    })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Sound formats `export_audio` can write on this PC.
#[tauri::command]
pub async fn audio_formats() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(compose::audio_formats).await.map_err(|e| e.to_string())
}

/// Mixes `items` like the render does (volume, fades, pan, EQ, gate) over
/// `duration` seconds and writes `dest` (.wav, .m4a or .mp3). Returns the path.
#[tauri::command]
/// With `key`, it can be stopped with `cancel_shrink(key)` and reports
/// progress like the video export (`lastshot://editor-export`).
pub async fn export_audio(app: tauri::AppHandle, items: Vec<AudioItem>, duration: f64, dest: String, key: Option<String>) -> Result<String, String> {
    use tauri::Emitter;
    let d = check_sound_dest(&dest)?;
    let out = d.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _scope = key.as_deref().map(crate::media::shrink::CancelScope::new);
        let mut last = -1.0f32;
        // A failure or a stop keeps any older file at `dest` (compose writes a part file first).
        compose::export_audio(&items, duration, &out, &mut |p| {
            if let Some(k) = &key {
                if crate::media::shrink::should_report(last, p, 0.01) {
                    last = p;
                    let _ = app.emit(crate::editor::EVT_EXPORT_PROGRESS, crate::editor::ExportProgress { key: k.clone(), progress: p, pass: 1 });
                }
            }
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(d.to_string_lossy().to_string())
}

/// A sound file the save dialog gave: an absolute path with a sound
/// extension in a folder that exists (nothing is created).
pub fn check_sound_dest(dest: &str) -> Result<PathBuf, String> {
    let d = PathBuf::from(dest);
    if !d.is_absolute() {
        return Err("Pick where to save the sound.".into());
    }
    let ext = d.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if !matches!(ext.as_str(), "wav" | "m4a" | "mp3") {
        return Err(format!("Lastshot cannot write .{ext} sound files (use wav, m4a or mp3)."));
    }
    if !d.parent().is_some_and(|p| p.is_dir()) {
        return Err("That folder does not exist.".into());
    }
    Ok(d)
}

/// Scheme, host and port of a URL ("http://tauri.localhost").
pub fn origin_of(url: &str) -> Option<String> {
    let o = tauri::Url::parse(url).ok()?.origin();
    o.is_tuple().then(|| o.ascii_serialization())
}

/// `{"lastshotDrop": "<id>"}` -> the id.
pub fn drop_id(message: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(message).ok()?;
    let id = v.as_object()?.get("lastshotDrop")?.as_str()?;
    (!id.is_empty() && id.len() <= 128).then(|| id.to_string())
}

#[derive(Debug, Clone, Serialize)]
struct DropPaths {
    id: String,
    paths: Vec<String>,
}

/// HTML drops carry no file paths, and Tauri's own drop handling is off so
/// that HTML drag and drop works. The page posts
/// `postMessageWithAdditionalObjects(JSON.stringify({lastshotDrop: id}), files)`;
/// WebView2 hands us the files, and we answer with their paths on
/// `lastshot://drop-paths` (also letting the page play them). Every other
/// message (Tauri's IPC among them) is left alone.
pub fn install_drop_bridge(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let w = win.clone();
        let r = win.with_webview(move |wv| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2,
            };
            use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};
            use windows_core_061::{Interface, PWSTR};
            let Ok(core) = wv.controller().CoreWebView2() else { return };
            let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                // Only from the app's own pages (not a page it navigated to).
                let mut src = PWSTR::null();
                if args.Source(&mut src).is_err() || src.is_null() {
                    return Ok(());
                }
                let from = origin_of(&take_pwstr(src));
                let ours = w.url().ok().and_then(|u| origin_of(u.as_str()));
                if from.is_none() || from != ours {
                    return Ok(());
                }
                let mut raw = PWSTR::null();
                if args.TryGetWebMessageAsString(&mut raw).is_err() || raw.is_null() {
                    return Ok(());
                }
                let Some(id) = drop_id(&take_pwstr(raw)) else { return Ok(()) };
                let mut paths = Vec::new();
                if let Ok(objs) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>().and_then(|a| a.AdditionalObjects()) {
                    let mut n = 0u32;
                    let _ = objs.Count(&mut n);
                    for i in 0..n {
                        let Ok(file) = objs.GetValueAtIndex(i).and_then(|o| o.cast::<ICoreWebView2File>()) else {
                            continue;
                        };
                        let mut p = PWSTR::null();
                        if file.Path(&mut p).is_ok() && !p.is_null() {
                            let s = take_pwstr(p);
                            if !s.is_empty() {
                                paths.push(s);
                            }
                        }
                    }
                }
                send_drop(&w, id, paths);
                Ok(())
            }));
            let mut token = 0i64;
            if let Err(e) = core.add_WebMessageReceived(&handler, &mut token) {
                log::warn!("[lastshot] drop bridge: {e}");
            }
        });
        if let Err(e) = r {
            log::warn!("[lastshot] drop bridge not installed: {e}");
        }
    }
    #[cfg(not(windows))]
    let _ = win;
}

#[cfg(windows)]
fn send_drop(w: &tauri::WebviewWindow, id: String, paths: Vec<String>) {
    use tauri::{Emitter, EventTarget};
    allow_paths(w.app_handle(), &paths);
    let label = w.label().to_string();
    let _ = w.emit_to(EventTarget::webview_window(label), EVT_DROP_PATHS, DropPaths { id, paths });
}

/// Lets the page load these files through the asset protocol.
pub fn allow_paths(app: &AppHandle, paths: &[String]) {
    for p in paths {
        let _ = app.asset_protocol_scope().allow_file(PathBuf::from(p));
    }
}

/// Which of these paths no longer exist on disk (a moved, renamed or deleted
/// file, an unplugged drive). Blob and data URLs are not files.
pub fn missing_paths(paths: &[String]) -> Vec<String> {
    paths
        .iter()
        .filter(|p| !p.starts_with("blob:") && !p.starts_with("data:") && std::fs::metadata(p).is_err())
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_files_that_are_gone() {
        let here = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        let gone = format!("{here}.does-not-exist");
        assert_eq!(missing_paths(&[here, gone.clone(), "blob:x".into(), "data:image/png;base64,AA".into()]), vec![gone]);
    }

    #[test]
    fn only_our_drop_message_is_taken() {
        assert_eq!(drop_id(r#"{"lastshotDrop":"17-abc"}"#).as_deref(), Some("17-abc"));
        assert_eq!(drop_id(r#"{"cmd":"plugin:event|listen","callback":1}"#), None);
        assert_eq!(drop_id(r#"{"lastshotDrop":5}"#), None);
        assert_eq!(drop_id(r#"{"lastshotDrop":""}"#), None);
        assert_eq!(drop_id("not json"), None);
        assert_eq!(drop_id(r#"["lastshotDrop"]"#), None);
    }

    #[test]
    fn drops_only_from_the_apps_origin() {
        assert_eq!(origin_of("http://tauri.localhost/index.html?x=1").as_deref(), Some("http://tauri.localhost"));
        assert_eq!(origin_of("http://localhost:1420/").as_deref(), Some("http://localhost:1420"));
        assert_ne!(origin_of("https://example.com/"), origin_of("http://tauri.localhost/"));
        assert_eq!(origin_of("about:blank"), None);
        assert_eq!(origin_of("not a url"), None);
    }

    #[test]
    fn sound_goes_only_where_the_dialog_could_put_it() {
        let dir = std::env::temp_dir();
        let ok = dir.join("lastshot-sound-test.wav");
        assert!(check_sound_dest(&ok.to_string_lossy()).is_ok());
        assert!(check_sound_dest(&dir.join("x.exe").to_string_lossy()).is_err());
        assert!(check_sound_dest(&dir.join("no-such-folder-lastshot").join("a.wav").to_string_lossy()).is_err());
        assert!(check_sound_dest("relative.wav").is_err());
    }

    /// A tone file (48 kHz stereo WAV) to mix from.
    fn tone_wav(path: &std::path::Path, seconds: f64, hz: f32) {
        struct Tone {
            i: usize,
            n: usize,
            hz: f32,
        }
        impl compose::PieceSource for Tone {
            fn next(&mut self) -> crate::media::recorder::RResult<Option<Vec<[f32; 2]>>> {
                if self.i >= self.n {
                    return Ok(None);
                }
                let m = (self.n - self.i).min(4800);
                let out = (self.i..self.i + m)
                    .map(|i| {
                        let v = 0.3 * (2.0 * std::f32::consts::PI * self.hz * i as f32 / 48_000.0).sin();
                        [v, v]
                    })
                    .collect();
                self.i += m;
                Ok(Some(out))
            }
        }
        let item: AudioItem = serde_json::from_value(serde_json::json!({"path": "", "start": 0, "duration": seconds})).unwrap();
        let n = (seconds * 48_000.0) as usize;
        let mut m = compose::MixStream::new(
            std::slice::from_ref(&item),
            seconds,
            Box::new(move |_| Ok(Box::new(Tone { i: 0, n, hz }) as Box<dyn compose::PieceSource>)),
        );
        compose::write_wav(&mut m, path, &mut |_| ()).unwrap();
    }

    /// Writes a short tone to wav / m4a / mp3 in a temp folder (needs Media
    /// Foundation): `cargo test --lib editor_media -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn sound_export_on_this_pc() {
        let formats = compose::audio_formats();
        println!("audio formats on this PC: {formats:?}");
        let dir = std::env::temp_dir().join(format!("lastshot-audio-export-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // A tone file to mix from: 1 s of 440 Hz.
        let src = dir.join("tone.wav");
        tone_wav(&src, 1.0, 440.0);
        let item: AudioItem = serde_json::from_value(serde_json::json!({
            "path": src, "start": 0.25, "duration": 0.75, "srcIn": 0, "volume": 1,
            "fadeIn": 0.1, "fadeOut": 0.1, "pan": 0.3, "eq": [3, 0, -3], "gate": -50
        }))
        .unwrap();
        for ext in ["wav", "m4a", "mp3"] {
            let out = dir.join(format!("out.{ext}"));
            let r = compose::export_audio(std::slice::from_ref(&item), 1.0, &out, &mut |_| {});
            let size = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
            println!("{ext}: {r:?}, {size} bytes");
            if formats.iter().any(|f| f == ext) {
                assert!(r.is_ok() && size > 0, "{ext}");
            } else {
                assert!(r.is_err());
            }
        }
        let peaks = compose::audio_peaks(&src).unwrap();
        println!("peaks: rate {} n {} max {:?}", peaks.0, peaks.1.len(), peaks.1.iter().max());
        assert_eq!(peaks.0, 100.0);
        assert!((99..=101).contains(&peaks.1.len()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn png_url(w: u32, h: u32, alpha: bool) -> String {
        use base64::Engine;
        let img = image::RgbaImage::from_fn(w, h, |x, y| {
            let a = if alpha && (x + y) % 7 == 0 { 0 } else { 255 };
            image::Rgba([(x * 255 / w) as u8, (y * 255 / h) as u8, 128, a])
        });
        let mut png = Vec::new();
        image::ImageEncoder::write_image(
            image::codecs::png::PngEncoder::new(&mut png),
            img.as_raw(),
            w,
            h,
            image::ExtendedColorType::Rgba8,
        )
        .unwrap();
        format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png))
    }

    fn solid_png(w: u32, h: u32, rgb: [u8; 3]) -> String {
        use base64::Engine;
        let img = image::RgbaImage::from_pixel(w, h, image::Rgba([rgb[0], rgb[1], rgb[2], 255]));
        let mut png = Vec::new();
        image::ImageEncoder::write_image(image::codecs::png::PngEncoder::new(&mut png), img.as_raw(), w, h, image::ExtendedColorType::Rgba8).unwrap();
        format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png))
    }

    /// A frame of grey noise (hard to compress: a size limit has work to do).
    fn noise_png(w: u32, h: u32, seed: u32) -> String {
        use base64::Engine;
        let mut x = 0x9e37_79b9u32 ^ seed.wrapping_mul(0x85eb_ca6b);
        let img = image::RgbaImage::from_fn(w, h, |_, _| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            let v = (x & 0xff) as u8;
            image::Rgba([v, v / 2, 255 - v, 255])
        });
        let mut png = Vec::new();
        image::ImageEncoder::write_image(image::codecs::png::PngEncoder::new(&mut png), img.as_raw(), w, h, image::ExtendedColorType::Rgba8).unwrap();
        format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png))
    }

    /// Average colour of a frame of `path` at `t`, and of its top tenth.
    fn colour_at(path: &std::path::Path, t: f64) -> ([f32; 3], [f32; 3]) {
        use base64::Engine;
        let f = compose::video_thumbs(path, &[t], 160).unwrap().remove(0);
        let bytes = base64::engine::general_purpose::STANDARD.decode(f.split_once(',').unwrap().1).unwrap();
        let img = image::load_from_memory(&bytes).unwrap().to_rgb8();
        let avg = |y0: u32, y1: u32| {
            let mut s = [0f64; 3];
            let mut n = 0f64;
            for y in y0..y1 {
                for x in 0..img.width() {
                    let p = img.get_pixel(x, y);
                    for c in 0..3 {
                        s[c] += p[c] as f64;
                    }
                    n += 1.0;
                }
            }
            [(s[0] / n) as f32, (s[1] / n) as f32, (s[2] / n) as f32]
        };
        let h = img.height();
        (avg(h * 3 / 10, h * 7 / 10), avg(0, (h / 10).max(1)))
    }

    /// Speed, freeze, fades, the vertical blurred background and stopping,
    /// rendered for real and read back as decoded frames (no sound is played;
    /// the tone only exists as a file): `cargo test --lib editor_media -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn speed_and_short_form_render_on_this_pc() {
        let dir = std::env::temp_dir().join(format!("lastshot-speed-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = |p: &std::path::Path| p.to_string_lossy().to_string();
        let tone = dir.join("tone.wav");
        tone_wav(&tone, 4.0, 330.0);
        // A 4 s source: red, green, blue, white, one second each, with the tone.
        let colours = [[220u8, 30, 30], [30, 200, 40], [40, 60, 230], [235, 235, 235]];
        let src = dir.join("src.mp4");
        let video: Vec<_> = colours.iter().enumerate().map(|(k, c)| serde_json::json!({"png": solid_png(320, 180, *c), "start": k as f64, "duration": 1.0})).collect();
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 320, "height": 180, "fps": 30, "video": video,
            "audio": [{"path": s(&tone), "start": 0, "duration": 4}]
        }))
        .unwrap();
        compose::render(&job, &src, &mut |_| {}).unwrap();
        let near = |a: [f32; 3], b: [u8; 3]| (0..3).all(|c| (a[c] - b[c] as f32).abs() < 40.0);

        // 2x: the whole source in 2 s, sound kept (pitch kept), then a 1 s freeze of the blue second.
        let fast = dir.join("fast.mp4");
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 320, "height": 180, "fps": 30,
            "video": [
                {"path": s(&src), "start": 0, "duration": 2, "srcIn": 0, "rate": 2},
                {"path": s(&src), "start": 2, "duration": 1, "srcIn": 2.5, "rate": 0}
            ],
            "audio": [{"path": s(&src), "start": 0, "duration": 2, "srcIn": 0, "rate": 2}]
        }))
        .unwrap();
        let r = compose::render(&job, &fast, &mut |_| {}).unwrap();
        println!("fast: {r:?}");
        assert!((r.duration_seconds - 3.0).abs() < 0.05);
        for (t, want) in [(0.25, 0usize), (0.75, 1), (1.25, 2), (1.75, 3), (2.2, 2), (2.8, 2)] {
            let (mid, _) = colour_at(&fast, t);
            println!("fast t={t}: {mid:?}");
            assert!(near(mid, colours[want]), "at {t} s want colour {want}, got {mid:?}");
        }
        let info = compose::media_info(&fast).unwrap();
        assert!(info.has_audio);
        let (prate, peaks) = compose::audio_peaks(&fast).unwrap();
        // Sound in the first 2 s (the sped-up tone), silence under the freeze.
        let at = |sec: f64| peaks.get((sec * prate) as usize).copied().unwrap_or(0);
        println!("fast peaks at 0.5/1.5/2.5 s: {} {} {}", at(0.5), at(1.5), at(2.5));
        assert!(at(0.5) > 40 && at(1.5) > 40 && at(2.5) < 5);

        // Half speed with the pitch following: 1 s of source in 2 s.
        let slow = dir.join("slow.mp4");
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 320, "height": 180, "fps": 30,
            "video": [{"path": s(&src), "start": 0, "duration": 2, "srcIn": 1, "rate": 0.5}],
            "audio": [{"path": s(&src), "start": 0, "duration": 2, "srcIn": 1, "rate": 0.5, "pitch": true}]
        }))
        .unwrap();
        compose::render(&job, &slow, &mut |_| {}).unwrap();
        assert!(near(colour_at(&slow, 0.5).0, colours[1]) && near(colour_at(&slow, 1.8).0, colours[1]));
        let (prate, peaks) = compose::audio_peaks(&slow).unwrap();
        assert!(peaks.get((1.8 * prate) as usize).copied().unwrap_or(0) > 40, "the slowed sound lasts the whole 2 s");

        // Fades over black, then a 9:16 frame with the blurred background and Balanced quality.
        let tall = dir.join("tall.mp4");
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 180, "height": 320, "fps": 30, "bg": {"kind": "blur"}, "quality": "balanced",
            "video": [{"path": s(&src), "start": 0, "duration": 2, "srcIn": 0, "fadeIn": 1}]
        }))
        .unwrap();
        compose::render(&job, &tall, &mut |_| {}).unwrap();
        let (early, _) = colour_at(&tall, 0.1);
        let (late, top) = colour_at(&tall, 1.5);
        println!("tall: early {early:?}, late {late:?}, top band {top:?}");
        // 0.1 s into a 1 s fade: about a tenth of the red, its blurred background faded too.
        assert!(early[0] < 70.0, "fading in from black: {early:?}");
        // Above the fitted (green) picture: its blurred, darkened copy, not black.
        assert!(top[1] > 40.0 && top[1] < late[1], "blurred background above the picture: {top:?}");

        // A dissolve's lead-in holds the in-point (blue), never the green second the cut left out.
        let mixed = dir.join("dissolve.mp4");
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 320, "height": 180, "fps": 30,
            "video": [
                {"path": s(&src), "start": 0, "duration": 2, "srcIn": 0},
                {"path": s(&src), "start": 2, "duration": 1.6, "srcIn": 2.3, "xfade": 1}
            ]
        }))
        .unwrap();
        compose::render(&job, &mixed, &mut |_| {}).unwrap();
        // Thumbnails land on key frames; a one-frame render from the exact time reads the true frame.
        let exact = |path: &std::path::Path, t: f64| {
            let one = dir.join(format!("exact-{}.mp4", (t * 1000.0) as u32));
            let job: compose::Project = serde_json::from_value(serde_json::json!({"width": 320, "height": 180, "fps": 30, "video": [{"path": s(path), "start": 0, "duration": 0.2, "srcIn": t}]})).unwrap();
            compose::render(&job, &one, &mut |_| {}).unwrap();
            colour_at(&one, 0.0).0
        };
        let half = exact(&mixed, 1.5);
        println!("dissolve at 1.5 s: {half:?}");
        assert!(half[2] > 90.0 && half[1] > 70.0, "half green (outgoing), half blue (the held in-point): {half:?}");

        // A size limit on the render route: checked, made smaller once if over, else said.
        let noisy = dir.join("noisy.mp4");
        let frames: Vec<_> = (0..8).map(|k| serde_json::json!({"png": noise_png(640, 360, k), "start": k as f64 * 0.5, "duration": 0.5})).collect();
        let job: compose::Project = serde_json::from_value(serde_json::json!({"width": 640, "height": 360, "fps": 30, "video": frames})).unwrap();
        compose::render(&job, &noisy, &mut |_| {}).unwrap();
        let fit = dir.join("fit.mp4");
        let limit = 250_000u64;
        let mut job: compose::Project = serde_json::from_value(serde_json::json!({"width": 640, "height": 360, "fps": 30, "video": [{"path": s(&noisy), "start": 0, "duration": 4}]})).unwrap();
        let (r, note) = crate::editor::render_fit(&mut job, &fit, Some(limit), &mut |_| {}).unwrap();
        println!("fit: {} bytes for a {limit} limit, note {note:?}", r.size_bytes);
        assert!(r.size_bytes <= limit || note.is_some());
        assert_eq!(std::fs::metadata(&fit).unwrap().len(), r.size_bytes);

        // A cancel stops the render, keeps no file, and is not retried in software.
        let stopped = dir.join("stopped.mp4");
        let long: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 640, "height": 360, "fps": 30, "bg": {"kind": "blur"},
            "video": [{"path": s(&src), "start": 0, "duration": 120, "srcIn": 0, "rate": 0.033, "scale": 0.5}]
        }))
        .unwrap();
        let key = "speed-test-cancel";
        let t = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(400));
            crate::media::shrink::cancel(key)
        });
        let t0 = std::time::Instant::now();
        let r = {
            let _scope = crate::media::shrink::CancelScope::new(key);
            compose::render(&long, &stopped, &mut |_| {})
        };
        let asked = t.join().unwrap();
        println!("cancel: asked {asked}, result {:?} after {} ms", r.as_ref().err(), t0.elapsed().as_millis());
        assert!(asked);
        assert!(r.is_err() && r.unwrap_err().to_string().contains("cancelled"));
        assert!(t0.elapsed().as_secs() < 10);
        assert!(!stopped.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Renders small projects through Media Foundation (layers, turns,
    /// regions, sound), then reads them back (info, thumbs, peaks):
    /// `cargo test --lib editor_media -- --ignored --nocapture`.
    /// `LASTSHOT_RENDER_BENCH=1` adds a 5 s 1080p60 two-layer render.
    #[test]
    #[ignore]
    fn render_on_this_pc() {
        let dir = std::env::temp_dir().join(format!("lastshot-render-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tone = dir.join("tone.wav");
        tone_wav(&tone, 3.0, 330.0);
        let s = |p: &std::path::Path| p.to_string_lossy().to_string();

        // A: a still with sound.
        let a = dir.join("a.mp4");
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 640, "height": 360, "fps": 30,
            "video": [{"png": png_url(320, 180, false), "start": 0, "duration": 2, "srcIn": 0, "z": 0}],
            "overlays": [], "regions": [],
            "audio": [{"path": s(&tone), "start": 0, "duration": 2, "srcIn": 0, "volume": 1, "fadeIn": 0, "fadeOut": 0, "pan": 0, "eq": [0,0,0], "gate": null}],
            "targetMb": null
        }))
        .unwrap();
        let r = compose::render(&job, &a, &mut |_| {}).unwrap();
        println!("A: {r:?}");
        let info = compose::media_info(&a).unwrap();
        println!("A info: {info:?}");
        assert_eq!((info.kind.as_str(), info.width, info.height, info.has_audio), ("video", 640, 360, true));
        assert!((info.fps.unwrap() - 30.0).abs() < 0.01);

        // B: A twice (plain, and cropped/turned/flipped/small on top), a
        // transparent still, blur and pixelate boxes, a gap at the end.
        let b = dir.join("b.mp4");
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 640, "height": 360, "fps": 30,
            "video": [
                {"path": s(&a), "start": 0, "duration": 2, "srcIn": 0, "z": 0},
                {"path": s(&a), "start": 0.5, "duration": 1, "srcIn": 0.2, "z": 1, "crop": {"x":0.25,"y":0.25,"w":0.5,"h":0.5},
                 "rot90": 90, "flipH": true, "scale": 0.5, "cx": 0.75, "cy": 0.25, "fill": false},
                {"png": png_url(200, 100, true), "start": 0, "duration": 1.5, "srcIn": 0, "z": 2, "scale": 0.3, "cx": 0.2, "cy": 0.8}
            ],
            "overlays": [{"png": png_url(64, 32, false), "start": 0, "duration": 1, "x": 0.1, "y": 0.1, "opacity": 0.8}],
            "regions": [
                {"kind": "blur", "start": 0, "duration": 2, "x": 0.4, "y": 0.4, "w": 0.2, "h": 0.2, "strength": 8},
                {"kind": "pixelate", "start": 1, "duration": 1, "x": 0, "y": 0, "w": 0.3, "h": 0.3, "strength": 16}
            ],
            "audio": [{"path": s(&tone), "start": 0, "duration": 2.5, "srcIn": 0.5, "volume": 1.5, "fadeIn": 0.2, "fadeOut": 0.5, "pan": -0.4, "eq": [4,-2,3], "gate": -40}],
            "targetMb": null
        }))
        .unwrap();
        let r = compose::render(&job, &b, &mut |_| {}).unwrap();
        println!("B: {r:?}");
        assert!((r.duration_seconds - 2.5).abs() < 1e-6);
        let thumbs = compose::video_thumbs(&b, &[0.0, 0.5, 1.0, 2.2, 0.2, 9.0], 60).unwrap();
        for (i, t) in thumbs.iter().enumerate() {
            println!("thumb {i}: {} bytes", t.len());
        }
        assert!(thumbs[..5].iter().all(|t| t.starts_with("data:image/png;base64,")));
        // LASTSHOT_RENDER_KEEP=<dir>: save full-size frames of B to look at.
        if let Ok(keep) = std::env::var("LASTSHOT_RENDER_KEEP") {
            use base64::Engine;
            let keep = PathBuf::from(keep);
            std::fs::create_dir_all(&keep).unwrap();
            let frames = compose::video_thumbs(&b, &[0.25, 1.0, 1.25], 360).unwrap();
            for (i, f) in frames.iter().enumerate() {
                let bytes = base64::engine::general_purpose::STANDARD.decode(f.split_once(',').unwrap().1).unwrap();
                std::fs::write(keep.join(format!("b{i}.png")), bytes).unwrap();
            }
            std::fs::write(keep.join("a0.png"), {
                let f = compose::video_thumbs(&a, &[0.5], 360).unwrap().remove(0);
                base64::engine::general_purpose::STANDARD.decode(f.split_once(',').unwrap().1).unwrap()
            })
            .unwrap();
        }
        let (rate, peaks) = compose::audio_peaks(&b).unwrap();
        println!("B peaks: rate {rate}, {} values, max {:?}", peaks.len(), peaks.iter().max());
        assert!(peaks.len() > 200);
        // A file without sound: empty peaks.
        let silent = dir.join("silent.mp4");
        let job: compose::Project = serde_json::from_value(serde_json::json!({
            "width": 64, "height": 64, "fps": 10,
            "video": [{"png": png_url(64, 64, false), "start": 0, "duration": 0.5}]
        }))
        .unwrap();
        compose::render(&job, &silent, &mut |_| {}).unwrap();
        assert_eq!(compose::audio_peaks(&silent).unwrap(), (100.0, vec![]));

        if std::env::var("LASTSHOT_RENDER_BENCH").as_deref() == Ok("1") {
            let src = dir.join("hd.mp4");
            let job: compose::Project = serde_json::from_value(serde_json::json!({
                "width": 1920, "height": 1080, "fps": 60,
                "video": [{"png": png_url(1920, 1080, false), "start": 0, "duration": 5, "srcIn": 0, "z": 0}],
                "overlays": [], "regions": [], "audio": [], "targetMb": null
            }))
            .unwrap();
            let r = compose::render(&job, &src, &mut |_| {}).unwrap();
            println!("HD still (composited): {:.0} ms for 300 frames", r.elapsed_ms);
            for (label, second) in [("one plain layer (fast path)", false), ("two layers (PiP, turned)", true)] {
                let mut video = vec![serde_json::json!({"path": s(&src), "start": 0, "duration": 5, "srcIn": 0, "z": 0})];
                if second {
                    video.push(serde_json::json!({"path": s(&src), "start": 0, "duration": 5, "srcIn": 0, "z": 1,
                        "crop": {"x":0.1,"y":0.1,"w":0.8,"h":0.8}, "rot90": 180, "scale": 0.4, "cx": 0.75, "cy": 0.75}));
                }
                let job: compose::Project = serde_json::from_value(serde_json::json!({
                    "width": 1920, "height": 1080, "fps": 60, "video": video,
                    "overlays": [], "regions": [{"kind": "blur", "start": 0, "duration": 5, "x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2, "strength": 12}],
                    "audio": [], "targetMb": null
                }))
                .unwrap();
                let out = dir.join("bench.mp4");
                let r = compose::render(&job, &out, &mut |_| {}).unwrap();
                println!("HD 5 s 60 fps, {label}: {:.0} ms ({:.1} ms/frame)", r.elapsed_ms, r.elapsed_ms / 300.0);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
