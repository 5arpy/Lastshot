//! After each save: the clips folder stays under its size limit, and a drive
//! running out of room is said before a save fails on it.
//!
//! "Keep clips under N GB" used to run only at launch, so a long session
//! could fill the drive past it. Now it also runs after saves (at most every
//! 10 minutes, off the save's own thread): the oldest clips that are not
//! starred go to the Recycle Bin until the rest fit. Never the clip just
//! saved, never a starred one, never deleted for good (a drive without a
//! Recycle Bin keeps its clips).
//!
//! The low-space warning: when the clips drive has less than room for a few
//! more saves like this one (at least 5 GB), a Windows notification says so,
//! once an hour per drive.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

/// How often the size limit is checked after saves.
const QUOTA_EVERY: Duration = Duration::from_secs(10 * 60);
/// How often the same drive is warned about.
const WARN_EVERY: Duration = Duration::from_secs(60 * 60);
const GB: u64 = 1_000_000_000;

static BUSY: AtomicBool = AtomicBool::new(false);
static LAST_QUOTA: Mutex<Option<Instant>> = Mutex::new(None);
static WARNED: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

/// The free space under which the drive is "almost full": room for fewer
/// than four more clips like `clip_bytes`, and never less than 5 GB.
pub fn low_space(free: u64, clip_bytes: u64) -> bool {
    free < (clip_bytes.saturating_mul(4)).max(5 * GB)
}

/// "about 3 more clips like this one" (or nothing for a tiny clip).
pub fn room_words(free: u64, clip_bytes: u64) -> String {
    let gb = format!("{:.1} GB", free as f64 / GB as f64);
    if clip_bytes < 1_000_000 {
        return format!("{gb} left.");
    }
    match free / clip_bytes {
        0 => format!("{gb} left, not enough for another clip like the last one."),
        1 => format!("{gb} left, room for about one more clip like the last one."),
        n => format!("{gb} left, room for about {n} more clips like the last one."),
    }
}

/// The drive part of a path ("D:"), for the warning and its once-an-hour key.
fn drive_of(p: &Path) -> String {
    match p.components().next() {
        Some(std::path::Component::Prefix(pre)) => pre.as_os_str().to_string_lossy().trim_end_matches('\\').to_string(),
        _ => p.to_string_lossy().into_owned(),
    }
}

/// Called after every save, from the save's thread: does its work on a
/// thread of its own and returns at once. `keep`: the clips just saved.
pub fn after_save(app: &AppHandle, saved: &Path, clip_bytes: u64, keep: Vec<String>) {
    if BUSY.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    let saved = saved.to_path_buf();
    let spawned = std::thread::Builder::new().name("lastshot-storage-watch".into()).spawn(move || {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            check_space(&app, &saved, clip_bytes);
            keep_under_limit(&app, &keep);
        }));
        BUSY.store(false, Ordering::Release);
    });
    if spawned.is_err() {
        BUSY.store(false, Ordering::Release);
    }
}

fn check_space(app: &AppHandle, saved: &Path, clip_bytes: u64) {
    let dir = saved.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let Some(free) = crate::media::recorder::free_space_within(&dir, Duration::from_secs(2)) else { return };
    if !low_space(free, clip_bytes) {
        return;
    }
    let drive = drive_of(&dir);
    {
        let mut w = WARNED.lock().unwrap_or_else(|e| e.into_inner());
        let map = w.get_or_insert_with(HashMap::new);
        if map.get(&drive).is_some_and(|t| t.elapsed() < WARN_EVERY) {
            return;
        }
        map.insert(drive.clone(), Instant::now());
    }
    let limit = app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().cleanup_max_gb).unwrap_or(0.0);
    let tip = if limit > 0.0 {
        "Free some space, or lower the size limit for clips (Settings, Clips & storage)."
    } else {
        "Free some space, or let Lastshot keep clips under a size (Settings, Clips & storage)."
    };
    log::warn!("[lastshot] the clips drive {drive} is almost full: {} free", free / GB);
    let (title, body) = (format!("Drive {drive} is almost full"), format!("{} {tip}", room_words(free, clip_bytes)));
    crate::recording::notice(app, format!("{title}. {body}"), "warning");
    // After the saved card, not over it: an amber card where it can be seen,
    // else a Windows notification.
    let wait = app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().save_card_seconds).unwrap_or(2.0);
    std::thread::sleep(Duration::from_millis((wait.clamp(1.0, 10.0) * 1000.0) as u64 + 500));
    crate::save_card::notify(app, crate::save_card::Event::Storage, crate::save_card::Kind::Warn, &title, &body, None, None);
}

fn keep_under_limit(app: &AppHandle, keep: &[String]) {
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return };
    let max_gb = state.settings.read().cleanup_max_gb;
    if !(max_gb.is_finite() && max_gb > 0.0) {
        return;
    }
    {
        let mut last = LAST_QUOTA.lock().unwrap_or_else(|e| e.into_inner());
        if last.is_some_and(|t| t.elapsed() < QUOTA_EVERY) {
            return;
        }
        *last = Some(Instant::now());
    }
    let dir = state.output_dir();
    let clips = match crate::media::library::scan_directory(&dir, false) {
        Ok(c) => c,
        Err(e) => {
            log::warn!("[lastshot] size limit: the clips folder could not be read ({e})");
            return;
        }
    };
    let list: Vec<(String, i64, u64, bool)> = {
        let meta = state.clip_meta.lock();
        clips
            .into_iter()
            .map(|c| {
                // The clips just saved count as starred: they never go.
                let starred = meta.get(&c.path).favorite || keep.iter().any(|k| same_path(k, &c.path));
                (c.path, c.created_unix_ms, c.size_bytes, starred)
            })
            .collect()
    };
    let victims = crate::commands::over_quota(list, (max_gb as f64 * 1e9) as u64);
    let victims: Vec<String> = crate::library_ops::partition_by_bin(&victims).0;
    if victims.is_empty() {
        return;
    }
    let (moved, failed) = crate::library_ops::recycle_each(&victims);
    crate::library_feed::touched(&victims);
    log::info!("[lastshot] size limit {max_gb} GB: {moved} old clip(s) moved to the Recycle Bin after a save ({failed} could not be)");
    if moved > 0 {
        let what = if moved == 1 { "1 old clip".to_string() } else { format!("{moved} old clips") };
        let body = format!("{what} went to the Recycle Bin to keep clips under {max_gb} GB. Starred clips always stay.");
        crate::recording::notice(app, format!("Made room for new clips: {body}"), "info");
        crate::save_card::notify(app, crate::save_card::Event::Storage, crate::save_card::Kind::Info, "Made room for new clips", &body, None, None);
    }
}

fn same_path(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b) || Path::new(a) == Path::new(b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn almost_full_means_room_for_few_clips_and_never_under_5_gb() {
        assert!(low_space(4 * GB, 10_000_000), "under 5 GB is always low");
        assert!(!low_space(6 * GB, 10_000_000));
        // Big clips (a 30 min replay of 2.7 GB): room for fewer than 4 is low.
        assert!(low_space(10 * GB, 27 * GB / 10));
        assert!(!low_space(12 * GB, 27 * GB / 10));
    }

    #[test]
    fn the_warning_says_how_many_more_clips_fit() {
        assert_eq!(room_words(3_200_000_000, 1_000_000_000), "3.2 GB left, room for about 3 more clips like the last one.");
        assert_eq!(room_words(1_500_000_000, 1_000_000_000), "1.5 GB left, room for about one more clip like the last one.");
        assert_eq!(room_words(500_000_000, 1_000_000_000), "0.5 GB left, not enough for another clip like the last one.");
        assert_eq!(room_words(4_000_000_000, 10), "4.0 GB left.");
    }

    #[test]
    fn drives_are_named_like_explorer() {
        #[cfg(windows)]
        assert_eq!(drive_of(Path::new(r"D:\Clips\Game")), "D:");
    }
}
