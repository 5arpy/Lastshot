//! Start fresh (Settings › App, `Lastshot.exe --reset`) and its undo
//! (`--restore <backup>`).
//!
//! Everything Lastshot keeps, `%APPDATA%\Lastshot` and the window's browser
//! data in `%LOCALAPPDATA%\dev.lastshot.app` (or `Lastshot data` next to a
//! portable exe), moves into `Lastshot-backups\<date>` beside it. Nothing is
//! deleted, and clips, shots and recordings stay where they are.
//!
//! It runs at the very start of a launch, before anything opens those
//! folders. A running Lastshot hands it over: it starts itself again with
//! `--after <its pid>` and quits; the new start waits for it to end.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

pub const ARG_RESET: &str = "--reset";
pub const ARG_RESTORE: &str = "--restore";
const ARG_AFTER: &str = "--after";
const BACKUPS: &str = "Lastshot-backups";
const WEBVIEW_DIR: &str = "dev.lastshot.app";
const NOTE: &str = "About this backup.txt";

/// What this start did, for the page ("Started fresh..." or why it could not).
static DONE: OnceLock<String> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq)]
enum Ask {
    Reset,
    Restore(String),
}

fn lower(a: &str) -> String {
    let l = a.trim().to_ascii_lowercase();
    l.strip_prefix('/').map(|r| format!("--{r}")).unwrap_or(l)
}

/// `--reset`, or `--restore <name>`, and the pid to wait for (`--after`).
fn parse(args: &[String]) -> (Option<Ask>, Option<u32>) {
    let mut ask = None;
    let mut after = None;
    let mut i = 1;
    while i < args.len() {
        match lower(&args[i]).as_str() {
            ARG_RESET => ask = Some(Ask::Reset),
            ARG_RESTORE => {
                if let Some(n) = args.get(i + 1) {
                    ask = Some(Ask::Restore(n.clone()));
                    i += 1;
                }
            }
            ARG_AFTER => {
                after = args.get(i + 1).and_then(|p| p.parse().ok());
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    (ask, after)
}

/// True when `args` ask for a fresh start or a restore (a running Lastshot
/// gets them from a second start).
pub fn asked(args: &[String]) -> bool {
    parse(args).0.is_some()
}

/// Where Lastshot keeps things, and where their backups go.
struct Roots {
    /// Every folder Lastshot keeps, as (name in a backup, where it lives).
    dirs: Vec<(&'static str, PathBuf)>,
    /// `%APPDATA%\Lastshot-backups` (next to the exe when portable).
    backups: PathBuf,
}

impl Roots {
    fn real() -> Roots {
        let data = crate::paths::app_data_dir();
        let backups = data.parent().map(Path::to_path_buf).unwrap_or(data.clone()).join(BACKUPS);
        if let Some(p) = crate::paths::portable_dir() {
            return Roots { dirs: vec![(crate::paths::PORTABLE_DATA, p)], backups };
        }
        let mut dirs = vec![("Lastshot", data)];
        if let Some(l) = std::env::var_os("LOCALAPPDATA") {
            dirs.push((WEBVIEW_DIR, PathBuf::from(l).join(WEBVIEW_DIR)));
        }
        Roots { dirs, backups }
    }
}

/// Renames `from` to `to`; while `patient` (the old Lastshot is still
/// closing, its browser processes last a moment longer) it tries for 15 s.
fn move_dir(from: &Path, to: &Path, patient: bool) -> Result<(), String> {
    let until = Instant::now() + Duration::from_secs(if patient { 15 } else { 0 });
    loop {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(_) if Instant::now() < until => std::thread::sleep(Duration::from_millis(250)),
            Err(e) => return Err(move_error(from, to, &e)),
        }
    }
}

/// Why a folder could not move, in words that name the real cause.
fn move_error(from: &Path, to: &Path, e: &std::io::Error) -> String {
    // ERROR_NOT_SAME_DEVICE: a rename cannot cross drives.
    if e.raw_os_error() == Some(17) {
        return format!(
            "{} lives on another drive than the backups folder ({}). Start fresh needs them on the same drive.",
            from.display(),
            to.parent().map(|p| p.display().to_string()).unwrap_or_default()
        );
    }
    format!("{} is in use ({e}). Quit Lastshot and try again.", from.display())
}

/// Moves the folders listed (name in `dest`, original place) back where they
/// were. Returns the ones that would not go, as "name: why".
fn put_back(dest: &Path, items: Vec<(&str, PathBuf)>) -> Vec<String> {
    let mut stuck = vec![];
    for (n, back) in items {
        if let Err(e) = std::fs::rename(dest.join(n), &back) {
            stuck.push(format!("{n} stayed in {} ({e})", dest.display()));
        }
    }
    stuck
}

/// Moves everything Lastshot keeps into a new backup folder. All or
/// nothing: when one folder can't move, the ones moved go back.
fn set_aside(r: &Roots, why: &str, patient: bool) -> Result<Option<PathBuf>, String> {
    // The browser data first: it is locked while Lastshot runs, so a running
    // copy stops this before anything moved.
    let mut dirs: Vec<_> = r.dirs.iter().filter(|(_, p)| p.exists()).cloned().collect();
    dirs.reverse();
    if dirs.is_empty() {
        return Ok(None);
    }
    let stamp = chrono::Local::now().format("%Y-%m-%d %H%M%S").to_string();
    let root = &r.backups;
    let mut dest = root.join(&stamp);
    let mut n = 2;
    while dest.exists() {
        dest = root.join(format!("{stamp} ({n})"));
        n += 1;
    }
    std::fs::create_dir_all(&dest).map_err(|e| format!("Could not make {}: {e}", dest.display()))?;
    let mut moved: Vec<(&str, PathBuf)> = vec![];
    for (name, p) in dirs {
        if let Err(e) = move_dir(&p, &dest.join(name), patient) {
            let stuck = put_back(&dest, moved);
            if stuck.is_empty() {
                // Nothing moved (all back): the empty backup folder goes.
                let _ = std::fs::remove_dir(&dest);
                return Err(format!("{e} Nothing was changed."));
            }
            let _ = std::fs::write(
                dest.join(NOTE),
                format!("Start fresh stopped half way ({e}).\r\nThese could not be moved back:\r\n{}\r\n", stuck.join("\r\n")),
            );
            return Err(format!("{e} Putting the others back also failed: {}. See the note in {}.", stuck.join("; "), dest.display()));
        }
        moved.push((name, p));
    }
    let lines: Vec<String> = moved.iter().map(|(n, p)| format!("{n}  was  {}", p.display())).collect();
    let _ = std::fs::write(
        dest.join(NOTE),
        format!(
            "Lastshot {} set these aside on {} ({why}).\r\nRestore them in Settings › App › Start fresh, or move each folder back by hand:\r\n{}\r\n",
            env!("CARGO_PKG_VERSION"),
            chrono::Local::now().format("%Y-%m-%d %H:%M"),
            lines.join("\r\n")
        ),
    );
    Ok(Some(dest))
}

/// A backup's folder by name; only a direct child of the backups folder.
fn backup_named(r: &Roots, name: &str) -> Result<PathBuf, String> {
    let ok = !name.is_empty() && !name.contains(['/', '\\', ':']) && name != "." && name != "..";
    let p = r.backups.join(name);
    if !ok || !p.is_dir() {
        return Err(format!("There is no backup called \"{name}\"."));
    }
    Ok(p)
}

/// A restore that could only be partly undone: the message is gone once the
/// window closes, so the same words are left where the user will look (the
/// folder that holds what was set aside, and the backup itself).
fn leave_note(now: Option<&Path>, src: &Path, name: &str, why: &str, stuck: &[String]) {
    let note = format!(
        "Restoring \"{name}\" stopped half way. {why}\r\nThese could not be put back:\r\n{}\r\n",
        stuck.join("\r\n")
    );
    if let Some(now) = now {
        let _ = std::fs::write(now.join(NOTE), &note);
    }
    // The original backup note says where each folder was: add to it.
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(src.join(NOTE)) {
        let _ = write!(f, "\r\n{note}");
    }
}

/// Puts a backup back; what is there now becomes a backup of its own first.
fn restore(r: &Roots, name: &str, patient: bool) -> Result<PathBuf, String> {
    let src = backup_named(r, name)?;
    let kept = r.dirs.iter().filter(|(n, _)| src.join(n).is_dir()).cloned().collect::<Vec<_>>();
    if kept.is_empty() {
        return Err(format!("The backup \"{name}\" has nothing to restore (it was restored already)."));
    }
    let now = set_aside(r, &format!("before restoring {name}"), patient)?;
    // All or nothing: the folders restored so far go back into the backup, and
    // what was set aside goes back where it was.
    let mut restored: Vec<(&str, PathBuf)> = vec![];
    for (n, p) in &kept {
        if let Err(e) = std::fs::rename(src.join(n), p) {
            let why = format!("Could not put {} back ({e}).", p.display());
            let mut stuck: Vec<String> = vec![];
            for (n2, p2) in restored {
                if let Err(e2) = std::fs::rename(p2, src.join(n2)) {
                    stuck.push(format!("{n2} stayed restored ({e2})"));
                }
            }
            if let Some(now) = &now {
                let items: Vec<(&str, PathBuf)> = r.dirs.iter().filter(|(n, p)| now.join(n).is_dir() && !p.exists()).map(|(n, p)| (*n, p.clone())).collect();
                stuck.extend(put_back(now, items));
                if stuck.is_empty() {
                    let _ = std::fs::remove_file(now.join(NOTE));
                    let _ = std::fs::remove_dir(now);
                }
            }
            if !stuck.is_empty() {
                leave_note(now.as_deref(), &src, name, &why, &stuck);
            }
            return Err(if stuck.is_empty() {
                format!("{why} Nothing was changed.")
            } else {
                format!(
                    "{why} Undoing it was only partly possible: {}. What was there before is in {}.",
                    stuck.join("; "),
                    now.as_deref().map(|d| d.display().to_string()).unwrap_or_default()
                )
            });
        }
        restored.push((n, p.clone()));
    }
    let _ = std::fs::write(src.join(NOTE), format!("Restored on {}.\r\n", chrono::Local::now().format("%Y-%m-%d %H:%M")));
    Ok(src)
}

/// Waits (at most 20 s) for the Lastshot that handed this over to end.
#[cfg(windows)]
fn wait_for(pid: u32) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            let _ = WaitForSingleObject(h, 20_000);
            let _ = CloseHandle(h);
        }
    }
}
#[cfg(not(windows))]
fn wait_for(_pid: u32) {}

/// Called first thing at every start: with `--reset` or `--restore`, does
/// it before anything opens Lastshot's folders, then the start goes on as
/// usual (fresh: the first-run picker shows). True when it asked for one.
pub fn run_if_asked() -> bool {
    let (ask, after) = parse(&std::env::args().collect::<Vec<_>>());
    let Some(ask) = ask else { return false };
    if let Some(pid) = after {
        wait_for(pid);
    }
    let patient = after.is_some();
    let r = Roots::real();
    let said = match &ask {
        Ask::Reset => match set_aside(&r, "Start fresh", patient) {
            Ok(Some(d)) => format!("ok:Started fresh. Your earlier settings and layout are in {}.", d.display()),
            Ok(None) => "ok:Started fresh (there was nothing to set aside).".into(),
            Err(e) => format!("err:Could not start fresh: {e}"),
        },
        Ask::Restore(n) => match restore(&r, n, patient) {
            Ok(_) => format!("ok:Restored the settings from {n}."),
            Err(e) => format!("err:Could not restore: {e}"),
        },
    };
    let _ = DONE.set(said);
    true
}

/// Logs what this start did (called once the log is open).
pub fn log_result() {
    if let Some(s) = DONE.get() {
        log::info!("[lastshot] {s}");
    }
}

/// A running Lastshot asked to start fresh or restore (Settings, or a
/// second start with `--reset`): starts itself again to do it and quits.
pub fn hand_over(app: &tauri::AppHandle, args: &[String]) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut a: Vec<String> = match parse(args).0 {
        Some(Ask::Restore(n)) => vec![ARG_RESTORE.into(), n],
        _ => vec![ARG_RESET.into()],
    };
    a.extend([ARG_AFTER.to_string(), std::process::id().to_string()]);
    std::process::Command::new(exe).args(&a).spawn().map_err(|e| format!("Could not start Lastshot again: {e}"))?;
    let app = app.clone();
    // Off the IPC call: the page gets its answer before the window goes.
    tauri::async_runtime::spawn(async move {
        std::thread::sleep(Duration::from_millis(150));
        crate::quit_now(&app);
    });
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    pub name: String,
    pub path: String,
    /// Seconds since 1970, when it was made.
    pub unix: i64,
    pub note: String,
}

/// Settings › App: the backups that still hold something to restore, newest first.
#[tauri::command]
pub async fn fresh_backups() -> Result<Vec<Backup>, String> {
    // Off the UI thread: the backups folder may be on a drive that is slow.
    tauri::async_runtime::spawn_blocking(|| list(&Roots::real())).await.map_err(|e| e.to_string())
}

fn list(r: &Roots) -> Vec<Backup> {
    let names: Vec<&str> = r.dirs.iter().map(|(n, _)| *n).collect();
    let Ok(rd) = std::fs::read_dir(&r.backups) else { return vec![] };
    let mut v: Vec<Backup> = rd
        .flatten()
        .filter(|e| e.path().is_dir() && names.iter().any(|n| e.path().join(n).is_dir()))
        .map(|e| {
            let p = e.path();
            let unix = e
                .metadata()
                .and_then(|m| m.created().or_else(|_| m.modified()))
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let note = std::fs::read_to_string(p.join(NOTE)).ok().and_then(|s| {
                let l = s.lines().next()?.to_string();
                let why = l.rsplit_once('(')?.1.trim_end_matches(").").trim_end_matches(')').to_string();
                Some(why)
            });
            Backup { name: e.file_name().to_string_lossy().into_owned(), path: p.display().to_string(), unix, note: note.unwrap_or_default() }
        })
        .collect();
    v.sort_by(|a, b| b.unix.cmp(&a.unix).then(b.name.cmp(&a.name)));
    v
}

/// Settings › App › Start fresh: Lastshot quits and opens as on a new install.
#[tauri::command]
pub fn fresh_start(app: tauri::AppHandle) -> Result<(), String> {
    hand_over(&app, &["".into(), ARG_RESET.into()])
}

/// Settings › App: puts a backup back (Lastshot quits and opens with it).
#[tauri::command]
pub async fn fresh_restore(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let n = name.clone();
    tauri::async_runtime::spawn_blocking(move || backup_named(&Roots::real(), &n).map(|_| ())).await.map_err(|e| e.to_string())??;
    hand_over(&app, &["".into(), ARG_RESTORE.into(), name])
}

/// What this start did ("ok:..." / "err:..."), once, for a note on the page.
#[tauri::command]
pub fn fresh_result() -> Option<String> {
    static TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if TAKEN.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return None;
    }
    DONE.get().cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        std::iter::once("Lastshot.exe").chain(a.iter().copied()).map(String::from).collect()
    }

    #[test]
    fn reads_reset_restore_and_after() {
        assert_eq!(parse(&args(&["--reset"])), (Some(Ask::Reset), None));
        assert_eq!(parse(&args(&["/RESET", "--after", "42"])), (Some(Ask::Reset), Some(42)));
        assert_eq!(parse(&args(&["--restore", "2026-11-18 231000", "--after", "7"])), (Some(Ask::Restore("2026-11-18 231000".into())), Some(7)));
        assert_eq!(parse(&args(&["--save-replay"])).0, None);
        assert!(!asked(&args(&["--restore"])));
    }

    #[test]
    fn a_backup_name_cannot_leave_the_backups_folder() {
        for bad in ["", ".", "..", "..\\x", "a/b", "C:x"] {
            assert!(backup_named(&Roots::real(), bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn set_aside_moves_all_or_nothing_and_restore_puts_it_back() {
        // Its own APPDATA / LOCALAPPDATA, so nothing real is touched.
        let base = std::env::temp_dir().join(format!("lastshot-fresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (roam, local) = (base.join("Roaming"), base.join("Local"));
        std::fs::create_dir_all(roam.join("Lastshot")).unwrap();
        std::fs::create_dir_all(local.join(WEBVIEW_DIR)).unwrap();
        std::fs::write(roam.join("Lastshot").join("settings.json"), "{\"a\":1}").unwrap();
        std::fs::write(local.join(WEBVIEW_DIR).join("ls"), "x").unwrap();
        let r = Roots { dirs: vec![("Lastshot", roam.join("Lastshot")), (WEBVIEW_DIR, local.join(WEBVIEW_DIR))], backups: roam.join(BACKUPS) };

        let dest = set_aside(&r, "test", false).unwrap().unwrap();
        assert!(!roam.join("Lastshot").exists() && !local.join(WEBVIEW_DIR).exists());
        assert!(dest.join("Lastshot").join("settings.json").is_file() && dest.join(WEBVIEW_DIR).join("ls").is_file());
        assert!(dest.starts_with(roam.join(BACKUPS)));
        let name = dest.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(list(&r).iter().map(|b| b.name.clone()).collect::<Vec<_>>(), vec![name.clone()]);

        // A new start wrote fresh settings; restoring keeps them as a backup.
        std::fs::create_dir_all(roam.join("Lastshot")).unwrap();
        std::fs::write(roam.join("Lastshot").join("settings.json"), "{\"fresh\":1}").unwrap();
        restore(&r, &name, false).unwrap();
        assert_eq!(std::fs::read_to_string(roam.join("Lastshot").join("settings.json")).unwrap(), "{\"a\":1}");
        assert!(local.join(WEBVIEW_DIR).join("ls").is_file());
        let left = list(&r);
        assert_eq!(left.len(), 1, "only the fresh one is left to restore");
        assert_ne!(left[0].name, name);
        assert!(restore(&r, &name, false).is_err(), "a restored backup has nothing left");
        let _ = std::fs::remove_dir_all(&base);
    }
}

#[cfg(all(test, windows))]
mod rollback_tests {
    use super::*;

    /// Two folders under a throwaway root, with a file in each.
    fn setup(name: &str) -> (PathBuf, Roots) {
        let base = std::env::temp_dir().join(format!("lastshot-fresh-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (roam, local) = (base.join("Roaming"), base.join("Local"));
        std::fs::create_dir_all(roam.join("Lastshot")).unwrap();
        std::fs::create_dir_all(local.join(WEBVIEW_DIR)).unwrap();
        std::fs::write(roam.join("Lastshot").join("settings.json"), "s").unwrap();
        std::fs::write(local.join(WEBVIEW_DIR).join("ls"), "w").unwrap();
        let r = Roots { dirs: vec![("Lastshot", roam.join("Lastshot")), (WEBVIEW_DIR, local.join(WEBVIEW_DIR))], backups: roam.join(BACKUPS) };
        (base, r)
    }

    /// Opens a file so that no folder above it can be renamed.
    fn hold(p: &Path) -> std::fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().read(true).share_mode(1).open(p).unwrap()
    }

    #[test]
    fn a_locked_second_folder_leaves_both_where_they_were() {
        let (base, r) = setup("aside");
        // The browser data moves first, then Lastshot's own folder: lock the second.
        let _held = hold(&r.dirs[0].1.join("settings.json"));
        let e = set_aside(&r, "test", false).unwrap_err();
        assert!(e.contains("Lastshot") && e.contains("Nothing was changed"), "{e}");
        assert!(r.dirs[0].1.join("settings.json").is_file() && r.dirs[1].1.join("ls").is_file());
        assert!(!r.backups.exists() || std::fs::read_dir(&r.backups).unwrap().count() == 0, "no backup folder is left");
        drop(_held);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_partly_undone_restore_leaves_a_note_where_the_user_will_look() {
        let (base, r) = setup("partial");
        let dest = set_aside(&r, "test", false).unwrap().unwrap();
        let aside = base.join("Aside");
        std::fs::create_dir_all(&aside).unwrap();
        let original_note = std::fs::read_to_string(dest.join(NOTE)).unwrap();
        let stuck = vec![format!("{WEBVIEW_DIR} stayed in {} (in use)", aside.display())];
        leave_note(Some(&aside), &dest, "2026-11-28 120000", "Could not put it back.", &stuck);
        let note = std::fs::read_to_string(aside.join(NOTE)).unwrap();
        assert!(note.contains("half way") && note.contains(WEBVIEW_DIR) && note.contains("Could not put it back"), "{note}");
        let kept = std::fs::read_to_string(dest.join(NOTE)).unwrap();
        assert!(kept.starts_with(&original_note) && kept.contains("half way"), "the first note stays: {kept}");
        // And with nothing set aside, the backup still gets it.
        leave_note(None, &dest, "x", "why", &stuck);
        assert!(std::fs::read_to_string(dest.join(NOTE)).unwrap().matches("half way").count() == 2);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_failed_restore_changes_nothing() {
        let (base, r) = setup("restore");
        let dest = set_aside(&r, "test", false).unwrap().unwrap();
        let name = dest.file_name().unwrap().to_string_lossy().into_owned();
        // The current state is something new; the backup's second folder is locked.
        std::fs::create_dir_all(&r.dirs[0].1).unwrap();
        std::fs::write(r.dirs[0].1.join("settings.json"), "new").unwrap();
        let held = hold(&dest.join(WEBVIEW_DIR).join("ls"));
        let e = restore(&r, &name, false).unwrap_err();
        assert!(e.contains("Nothing was changed"), "{e}");
        assert_eq!(std::fs::read_to_string(r.dirs[0].1.join("settings.json")).unwrap(), "new");
        assert!(dest.join("Lastshot").join("settings.json").is_file(), "the backup is whole again");
        assert!(dest.join(WEBVIEW_DIR).join("ls").is_file());
        assert_eq!(std::fs::read_dir(&r.backups).unwrap().count(), 1, "no stray backup");
        drop(held);
        let _ = std::fs::remove_dir_all(&base);
    }
}
