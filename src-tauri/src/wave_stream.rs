//! A file's sound wave, streamed: the page gets the rate at once, then buckets as they are
//! decoded (roughly left to right), so a seek bar can fill while it is read. A finished wave is
//! kept in memory and in a small capped folder on disk (keyed by path, size and change time), so
//! opening the same file again shows it at once.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::ipc::Channel;

use crate::editor_media::{cancelled, peak_cache, PeakKey, Peaks};
use crate::media::compose;

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WaveMsg {
    /// The file has sound: buckets per second and about how many there will be.
    Start { rate: f64, total: usize },
    /// Buckets `at..at+data.len()`: peak and loudness, 0-255.
    Part { at: usize, data: Vec<u8>, rms: Vec<u8> },
    /// All of it is sent; `cached` when it came from memory or disk.
    Done { cached: bool },
    /// The file has no sound (or it could not be read).
    Silent,
}

const MAX_FILES: usize = 300;
const MAX_BYTES: u64 = 40 * 1024 * 1024;
const MAGIC: &[u8; 4] = b"LSW1";

/// Where in the file the page wants the read to go next (a scrub or a jump into the unread), per ticket.
fn fronts() -> &'static std::sync::Mutex<std::collections::HashMap<u64, f64>> {
    static F: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<u64, f64>>> = std::sync::OnceLock::new();
    F.get_or_init(Default::default)
}

/// Asks a running wave read (`ticket`) to read the part at `seconds` next.
#[tauri::command]
pub fn audio_wave_front(ticket: u64, seconds: f64) {
    if let Ok(mut f) = fronts().lock() {
        if f.len() > 256 {
            f.clear();
        }
        f.insert(ticket, seconds);
    }
}

fn dir() -> PathBuf {
    crate::paths::app_data_dir().join("wave-cache")
}

fn file_for(key: &PeakKey) -> PathBuf {
    // FNV-1a: stable between runs.
    let mut h: u64 = 0xcbf29ce484222325;
    let mut eat = |b: &[u8]| {
        for x in b {
            h ^= *x as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    eat(key.0.to_string_lossy().to_lowercase().as_bytes());
    eat(&key.1.to_le_bytes());
    eat(&key.2.to_le_bytes());
    dir().join(format!("{h:016x}.wave"))
}

fn encode(p: &Peaks) -> Vec<u8> {
    let mut v = Vec::with_capacity(16 + p.data.len() * 2);
    v.extend_from_slice(MAGIC);
    v.extend_from_slice(&p.rate.to_le_bytes());
    v.extend_from_slice(&(p.data.len() as u32).to_le_bytes());
    v.extend_from_slice(&p.data);
    v.extend_from_slice(&p.rms);
    v
}

fn decode(b: &[u8]) -> Option<Peaks> {
    if b.len() < 16 || &b[..4] != MAGIC {
        return None;
    }
    let rate = f64::from_le_bytes(b[4..12].try_into().ok()?);
    let n = u32::from_le_bytes(b[12..16].try_into().ok()?) as usize;
    if !(rate > 0.0) || n == 0 || b.len() != 16 + 2 * n {
        return None;
    }
    Some(Peaks { rate, data: b[16..16 + n].to_vec(), rms: b[16 + n..].to_vec() })
}

pub fn disk_get(key: &PeakKey) -> Option<Peaks> {
    let f = file_for(key);
    let p = decode(&std::fs::read(&f).ok()?)?;
    // Most recently used lasts longest.
    if let Ok(h) = std::fs::OpenOptions::new().write(true).open(&f) {
        let _ = h.set_modified(std::time::SystemTime::now());
    }
    Some(p)
}

pub fn disk_put(key: &PeakKey, p: &Peaks) {
    let d = dir();
    if std::fs::create_dir_all(&d).is_err() {
        return;
    }
    let f = file_for(key);
    let tmp = f.with_extension("part");
    if std::fs::write(&tmp, encode(p)).is_ok() && std::fs::rename(&tmp, &f).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    trim(&d);
}

/// Keeps the folder under the caps: the least recently used go first.
fn trim(d: &Path) {
    let Ok(rd) = std::fs::read_dir(d) else { return };
    let mut v: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            Some((m.modified().ok()?, m.len(), e.path()))
        })
        .collect();
    let mut total: u64 = v.iter().map(|x| x.1).sum();
    if v.len() <= MAX_FILES && total <= MAX_BYTES {
        return;
    }
    v.sort_by_key(|x| x.0);
    let mut n = v.len();
    for (_, len, path) in v {
        if n <= MAX_FILES && total <= MAX_BYTES {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            n -= 1;
            total = total.saturating_sub(len);
        }
    }
}

pub fn key_of(p: &Path) -> Result<PeakKey, String> {
    let meta = std::fs::metadata(p).map_err(|e| format!("{}: {e}", p.display()))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok((p.to_path_buf(), mtime, meta.len()))
}

fn remember(key: PeakKey, p: Peaks) {
    let mut c = peak_cache().lock();
    if c.len() >= 48 {
        c.clear();
    }
    c.insert(key, std::sync::Arc::new(p));
}

/// Streams the wave of `path` into `on_part`. `ticket` takes it back (`audio_peaks_cancel`);
/// `background` runs it in background mode behind a game, as the viewer wants (the editor
/// asks for normal priority). Resolves once everything is sent (or with "cancelled").
#[tauri::command]
pub async fn audio_wave_stream(path: String, ticket: u64, background: bool, duration: Option<f64>, on_part: Channel<WaveMsg>) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let key = key_of(&p)?;
    let mem = peak_cache().lock().get(&key).map(|a| (**a).clone());
    let hit = match mem {
        Some(h) => Some(h),
        None => {
            let k = key.clone();
            let found = tauri::async_runtime::spawn_blocking(move || disk_get(&k)).await.ok().flatten();
            if let Some(f) = &found {
                remember(key.clone(), f.clone());
            }
            found
        }
    };
    if let Some(h) = hit {
        let _ = on_part.send(WaveMsg::Start { rate: h.rate, total: h.data.len() });
        let _ = on_part.send(WaveMsg::Part { at: 0, data: h.data, rms: h.rms });
        let _ = on_part.send(WaveMsg::Done { cached: true });
        return Ok(());
    }
    let ch = on_part.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        if background {
            crate::guard::wait_if_pressed(std::time::Duration::from_secs(15));
        }
        let stop = move || cancelled().lock().contains(&ticket);
        if stop() {
            cancelled().lock().remove(&ticket);
            return Err("cancelled".to_string());
        }
        let _slot = background.then(crate::bg_work::wave_slot);
        let all = std::sync::Mutex::new((Vec::<u8>::new(), Vec::<u8>::new()));
        let rate = compose::wave_stream(
            &p,
            if background { 3 } else { 4 },
            background,
            duration,
            &|| fronts().lock().ok().and_then(|mut f| f.remove(&ticket)),
            &stop,
            &|rate, total| {
                let _ = ch.send(WaveMsg::Start { rate, total });
            },
            &|at, d, m| {
                if let Ok(mut g) = all.lock() {
                    if g.0.len() < at + d.len() {
                        g.0.resize(at + d.len(), 0);
                        g.1.resize(at + d.len(), 0);
                    }
                    g.0[at..at + d.len()].copy_from_slice(d);
                    g.1[at..at + m.len()].copy_from_slice(m);
                }
                let _ = ch.send(WaveMsg::Part { at, data: d.to_vec(), rms: m.to_vec() });
            },
        );
        cancelled().lock().remove(&ticket);
        if let Ok(mut f) = fronts().lock() {
            f.remove(&ticket);
        }
        match rate {
            Ok(r) if r > 0.0 => {
                let (data, rms) = all.into_inner().unwrap_or_default();
                Ok(Some(Peaks { rate: r, data, rms }))
            }
            Ok(_) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    match out {
        Ok(Some(peaks)) => {
            if !peaks.data.is_empty() {
                let (k, pk) = (key.clone(), peaks.clone());
                let _ = tauri::async_runtime::spawn_blocking(move || disk_put(&k, &pk)).await;
                remember(key, peaks);
            }
            let _ = on_part.send(WaveMsg::Done { cached: false });
            Ok(())
        }
        Ok(None) => {
            let _ = on_part.send(WaveMsg::Silent);
            Ok(())
        }
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disk_format_round_trips_and_rejects_bad_files() {
        let p = Peaks { rate: 83.0, data: vec![1, 2, 3], rms: vec![0, 1, 2] };
        let b = encode(&p);
        let q = decode(&b).unwrap();
        assert_eq!((q.rate, q.data, q.rms), (83.0, vec![1, 2, 3], vec![0, 1, 2]));
        assert!(decode(&b[..b.len() - 1]).is_none());
        assert!(decode(b"nope").is_none());
        let mut bad = b.clone();
        bad[0] = b'X';
        assert!(decode(&bad).is_none());
    }

    #[test]
    fn trim_removes_the_oldest_over_the_cap() {
        let d = std::env::temp_dir().join(format!("lastshot-wavetrim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        for i in 0..(MAX_FILES + 5) {
            let f = d.join(format!("{i}.wave"));
            std::fs::write(&f, b"x").unwrap();
            let h = std::fs::OpenOptions::new().write(true).open(&f).unwrap();
            h.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1000 + i as u64)).unwrap();
        }
        trim(&d);
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), MAX_FILES);
        assert!(!d.join("0.wave").exists());
        assert!(d.join(format!("{}.wave", MAX_FILES + 4)).exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}
