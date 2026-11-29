//! Where Lastshot keeps its small state files (settings, clip metadata, probe
//! cache): `%APPDATA%\Lastshot`. Lastshot reads nothing from other apps.
//!
//! Portable mode: with a file called `portable` (or `Lastshot.portable`) next
//! to the exe, everything Lastshot keeps, the window's browser data too, goes
//! into a `Lastshot data` folder next to the exe instead.

use std::path::{Path, PathBuf};

pub const APP_DIR_NAME: &str = "Lastshot";
pub const PORTABLE_MARKERS: [&str; 2] = ["portable", "Lastshot.portable"];
pub const PORTABLE_DATA: &str = "Lastshot data";

/// The data folder when `exe_dir` holds a portable marker.
pub fn portable_dir_for(exe_dir: &Path) -> Option<PathBuf> {
    PORTABLE_MARKERS
        .iter()
        .any(|m| exe_dir.join(m).is_file())
        .then(|| exe_dir.join(PORTABLE_DATA))
}

/// Can Lastshot keep files in `dir`? Makes it and writes and removes a probe.
/// A read-only stick, a Program Files install or a locked-down share fails.
pub fn is_writable(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let probe = dir.join(format!(".lastshot-write-test-{}", std::process::id()));
    std::fs::write(&probe, b"x").map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

/// Portable mode for `exe_dir`: the data folder when there is a marker AND the
/// folder is writable; `Err(why)` when there is a marker but the folder is not
/// usable (the app then keeps its data in %APPDATA% and says so).
pub fn portable_choice(exe_dir: &Path) -> Result<Option<PathBuf>, String> {
    match portable_dir_for(exe_dir) {
        None => Ok(None),
        Some(d) => match is_writable(&d) {
            Ok(()) => Ok(Some(d)),
            Err(e) => Err(format!("{} ({e})", d.display())),
        },
    }
}

fn portable_state() -> &'static (Option<PathBuf>, Option<String>) {
    static STATE: std::sync::OnceLock<(Option<PathBuf>, Option<String>)> = std::sync::OnceLock::new();
    STATE.get_or_init(|| {
        let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) else { return (None, None) };
        match portable_choice(&dir) {
            Ok(d) => (d, None),
            Err(why) => (None, Some(why)),
        }
    })
}

/// `Lastshot data` next to the exe in portable mode, else None (also None when
/// that folder cannot be written: see `portable_notice`).
pub fn portable_dir() -> Option<PathBuf> {
    portable_state().0.clone()
}

/// Set when the exe is portable (has the marker) but its folder is read-only:
/// one line for the user, to show once after start.
pub fn portable_notice() -> Option<String> {
    portable_state().1.as_ref().map(|why| {
        format!(
            "This portable copy cannot save next to itself ({why}). Lastshot keeps its data in {} instead.",
            base_dir().join(APP_DIR_NAME).display()
        )
    })
}

/// Portable mode: points WebView2 at `Lastshot data\WebView`. Call before any
/// window is made. Only when the folder is writable: WebView2 cannot start
/// with a user-data folder it cannot write.
pub fn apply_portable_env() {
    if let Some(d) = portable_dir() {
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", d.join("WebView"));
    }
}

/// `%APPDATA%`; when it is missing, the same place from the profile folder;
/// the temp folder only as a last resort (settings there would not survive).
fn base_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            return PathBuf::from(p);
        }
        if let Some(p) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            log::warn!("[paths] APPDATA is not set; using the profile folder");
            return PathBuf::from(p).join("AppData").join("Roaming");
        }
        if let Some(p) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            log::warn!("[paths] APPDATA is not set; using LOCALAPPDATA");
            return PathBuf::from(p);
        }
        log::warn!("[paths] no profile folder; settings go to the temp folder and may not survive");
    }
    std::env::temp_dir()
}

/// `%APPDATA%\Lastshot`, or `Lastshot data` next to the exe in portable mode.
pub fn app_data_dir() -> PathBuf {
    portable_dir().unwrap_or_else(|| base_dir().join(APP_DIR_NAME))
}

pub fn app_file(name: &str) -> PathBuf {
    app_data_dir().join(name)
}

/// Temporary home for "Shrink & copy" files. They must outlive the paste (the
/// chat app reads the file when it uploads, maybe minutes later), so they are
/// cleaned up on a later launch, once they are a week old.
pub fn share_temp_dir() -> PathBuf {
    std::env::temp_dir().join(APP_DIR_NAME).join("share")
}

pub fn cleanup_share_temp() {
    let Ok(entries) = std::fs::read_dir(share_temp_dir()) else {
        return;
    };
    let day = std::time::Duration::from_secs(7 * 24 * 3600);
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .map(|age| age > day)
            .unwrap_or(false);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// A picture name made by `appname::file_stem`: it ends in a stamp
/// `YYYY-MM-DD HH-MM-SS`, with `_2`, `_3` for a second save in the same second.
fn is_claim_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    if !matches!(ext.to_ascii_lowercase().as_str(), "png" | "jpg") {
        return false;
    }
    let stem = match stem.rsplit_once('_') {
        Some((a, n)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => a,
        _ => stem,
    };
    let b = stem.as_bytes();
    let n = b.len();
    if n < 19 {
        return false;
    }
    let t = &b[n - 19..];
    let shape = b"dddd-dd-dd dd-dd-dd";
    t.iter().zip(shape).all(|(c, k)| if *k == b'd' { c.is_ascii_digit() } else { c == k })
}

/// Our own temporaries a crash or a kill left in the output folders: part
/// files of the moov-first copy (`*.lastshot-part`) and of a remux
/// (`*.lastshot-remux`), idle for over an hour. They are ours and never a
/// user's file, so they are deleted, and each one is logged. A 0-byte picture
/// that claimed a name (only our own `<app> <stamp>.png|jpg` pattern, idle for
/// over an hour) goes to the Recycle Bin instead, like every other file.
/// Stops after `cap` (a folder on an offline share must not hold it up).
/// Returns how many were taken.
pub fn sweep_own_temporaries(dirs: &[PathBuf], cap: std::time::Duration) -> usize {
    struct Ctx {
        hour: std::time::Duration,
        end: std::time::Instant,
        removed: usize,
        claims: Vec<String>,
    }
    fn walk(dir: &Path, depth: u32, cx: &mut Ctx) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            if std::time::Instant::now() > cx.end {
                return;
            }
            let Ok(t) = e.file_type() else { continue };
            let p = e.path();
            if t.is_dir() {
                if depth < 3 {
                    walk(&p, depth + 1, cx);
                }
                continue;
            }
            let raw = e.file_name().to_string_lossy().to_string();
            let name = raw.to_lowercase();
            let Ok(m) = e.metadata() else { continue };
            let idle = m.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > cx.hour);
            if !t.is_file() || !idle {
                continue;
            }
            if name.ends_with(".lastshot-part") || name.ends_with(".lastshot-remux") {
                if std::fs::remove_file(&p).is_ok() {
                    log::info!("[lastshot] removed our own leftover {} ({} bytes)", p.display(), m.len());
                    cx.removed += 1;
                }
            } else if m.len() == 0 && is_claim_name(&raw) {
                cx.claims.push(p.to_string_lossy().to_string());
            }
        }
    }
    let mut cx = Ctx { hour: std::time::Duration::from_secs(3600), end: std::time::Instant::now() + cap, removed: 0, claims: Vec::new() };
    for d in dirs {
        walk(d, 0, &mut cx);
    }
    if !cx.claims.is_empty() {
        let (moved, _) = crate::library_ops::recycle_each(&cx.claims);
        log::info!("[lastshot] recycled {moved} empty picture file(s) a crash left");
        cx.removed += moved as usize;
    }
    cx.removed
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// Writes `bytes` to a temp file next to `path`, flushes it to the disk, then
/// renames it over `path`: a crash, a power cut or a full disk leaves the old
/// file or the new one, never a cut-off file under the real name. The temp
/// name is unique per call, so two threads saving the same file never share it.
/// (`save_state` is the same plus a `.bak` copy, for settings-like files.)
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    if let Some(d) = path.parent() {
        if !d.as_os_str().is_empty() {
            std::fs::create_dir_all(d)?;
        }
    }
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = with_suffix(path, &format!(".{}-{n}.tmp", std::process::id()));
    let r = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        // A virus scanner or the search indexer may hold the file for a moment.
        let mut r = std::fs::rename(&tmp, path);
        for _ in 0..3 {
            if r.is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
            r = std::fs::rename(&tmp, path);
        }
        r
    })();
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r
}

/// The copy of a state file from before its last save.
pub fn backup_of(path: &Path) -> PathBuf {
    with_suffix(path, ".bak")
}

/// Saves a state file (settings, clip notes, frames, scenes) so it is never
/// left half-written: `<name>.tmp` is written and flushed to the disk, the
/// file as it was is kept as `<name>.bak`, then the new one takes the real
/// name in one step. A crash, a power cut or a full disk leaves the old file
/// or the new one.
pub fn save_state(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = with_suffix(path, ".tmp");
    let written = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // Only a file that reads back is worth keeping as the backup.
    if std::fs::metadata(path).is_ok_and(|m| m.len() > 0) {
        let _ = std::fs::copy(path, backup_of(path));
    }
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// Reads a state file. When it is there but can't be read (cut off, broken),
/// the copy from before its last save (`.bak`) is used instead. A missing file
/// is not replaced by the backup: deleting it is how people reset.
pub fn load_state<T>(path: &Path, parse: impl Fn(&str) -> Option<T>) -> Option<T> {
    let raw = std::fs::read_to_string(path).ok()?;
    if let Some(v) = parse(&raw) {
        return Some(v);
    }
    let v = std::fs::read_to_string(backup_of(path)).ok().and_then(|b| parse(&b));
    if v.is_some() {
        log::warn!("[lastshot] {} could not be read; using its backup", path.display());
    }
    v
}

#[cfg(test)]
mod state_tests {
    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("lastshot-state-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn num(s: &str) -> Option<u32> {
        s.trim().parse().ok()
    }

    #[test]
    fn a_save_keeps_the_previous_file_and_leaves_no_temp() {
        let d = dir("save");
        let p = d.join("s.json");
        save_state(&p, b"1").unwrap();
        assert!(!backup_of(&p).exists(), "nothing to back up the first time");
        save_state(&p, b"2").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "2");
        assert_eq!(std::fs::read_to_string(backup_of(&p)).unwrap(), "1");
        assert!(!with_suffix(&p, ".tmp").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn claim_names_are_only_our_own_pattern() {
        assert!(is_claim_name("Roblox 2026-11-16 20-15-03.png"));
        assert!(is_claim_name("Roblox 2026-11-16 20-15-03_2.jpg"));
        assert!(!is_claim_name("placeholder.png"));
        assert!(!is_claim_name("holiday.jpg"));
        assert!(!is_claim_name("Roblox 2026-11-16 20-15-03.mp4"));
    }

    #[test]
    fn the_sweep_takes_only_our_old_part_files() {
        let d = std::env::temp_dir().join(format!("lastshot-sweep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("Game")).unwrap();
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 3600);
        let mk = |p: &str, body: &[u8], aged: bool| {
            let f = d.join(p);
            std::fs::write(&f, body).unwrap();
            if aged {
                std::fs::OpenOptions::new().write(true).open(&f).unwrap().set_modified(old).unwrap();
            }
        };
        mk("a.mp4.lastshot-part", b"x", true);
        mk("Game/b.mp4.lastshot-remux", b"x", true);
        mk("fresh.mp4.lastshot-part", b"x", false);
        mk("empty-user-file.png", b"", true);
        mk("real.png", b"png", true);
        mk("clip.mp4", b"video", true);
        assert_eq!(sweep_own_temporaries(&[d.clone()], std::time::Duration::from_secs(10)), 2);
        for keep in ["fresh.mp4.lastshot-part", "empty-user-file.png", "real.png", "clip.mp4"] {
            assert!(d.join(keep).exists(), "{keep} must stay");
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn write_atomic_replaces_whole_and_leaves_no_temp() {
        let d = dir("atomic");
        let p = d.join("sub").join("s.json");
        write_atomic(&p, b"one").unwrap();
        write_atomic(&p, b"two!").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two!");
        let left: Vec<_> = std::fs::read_dir(p.parent().unwrap()).unwrap().flatten().collect();
        assert_eq!(left.len(), 1, "no temp file is left behind");
        // A target that cannot be replaced (a folder) fails and cleans up its temp.
        let dirp = d.join("isdir");
        std::fs::create_dir_all(&dirp).unwrap();
        assert!(write_atomic(&dirp, b"x").is_err());
        assert_eq!(std::fs::read_dir(&d).unwrap().flatten().count(), 2);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_broken_file_falls_back_to_its_backup_but_a_missing_one_does_not() {
        let d = dir("load");
        let p = d.join("s.json");
        save_state(&p, b"7").unwrap();
        save_state(&p, b"8").unwrap();
        assert_eq!(load_state(&p, num), Some(8));
        std::fs::write(&p, "8 cut off {").unwrap();
        assert_eq!(load_state(&p, num), Some(7));
        std::fs::remove_file(&p).unwrap();
        assert_eq!(load_state(&p, num), None, "deleted on purpose: start fresh");
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod portable_tests {
    use super::*;

    #[test]
    fn a_read_only_portable_folder_falls_back_with_a_reason() {
        let d = std::env::temp_dir().join(format!("lastshot-portable-ro-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        assert_eq!(portable_choice(&d), Ok(None), "no marker: not portable");
        std::fs::write(d.join("portable"), "").unwrap();
        assert_eq!(portable_choice(&d), Ok(Some(d.join("Lastshot data"))));
        assert!(!d.join("Lastshot data").read_dir().unwrap().any(|e| e.is_ok()), "the probe is removed");
        // The data folder name is taken by a FILE: it cannot be made, so portable mode is refused with a reason.
        std::fs::remove_dir_all(d.join("Lastshot data")).unwrap();
        std::fs::write(d.join("Lastshot data"), "in the way").unwrap();
        let why = portable_choice(&d).unwrap_err();
        assert!(why.contains("Lastshot data"), "{why}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn portable_only_with_a_marker_file() {
        let d = std::env::temp_dir().join(format!("lastshot-portable-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        assert_eq!(portable_dir_for(&d), None);
        // A folder with the marker's name does not count.
        std::fs::create_dir_all(d.join("portable")).unwrap();
        assert_eq!(portable_dir_for(&d), None);
        std::fs::write(d.join("Lastshot.portable"), "").unwrap();
        assert_eq!(portable_dir_for(&d), Some(d.join("Lastshot data")));
        let _ = std::fs::remove_dir_all(&d);
    }
}
