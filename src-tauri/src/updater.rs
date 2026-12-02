//! One-click updates (Settings › App › Updates, and the calm notice).
//!
//! The page asks GitHub which releases exist (one request, from the page)
//! and decides what to tell. This side does what a page can't:
//! - how this copy was installed (portable, installed, Scoop, an edition
//!   that updates elsewhere, a development build);
//! - the download (WinHTTP: Windows' own client and proxy settings, no
//!   crate), resumable, with its SHA-256 check (Windows CNG);
//! - the swap. A helper does it: a copy of the running exe, kept as the
//!   roll-back copy and started with `--update-apply <job.json>` before any
//!   of the app starts. It waits for Lastshot to quit (the normal quit),
//!   puts the new exe in place or runs the installer, starts the new
//!   Lastshot and waits for its heartbeat. Without one it puts the old
//!   version back and starts that, which then says what happened.
//!
//! Nothing here sends anything about the user: GitHub sees one download.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// The helper's flag (`lastshot-<old>.exe --update-apply <job.json>`).
pub const ARG_APPLY: &str = "--update-apply";
/// The first start of a new version, by the helper (the start history says so).
pub const ARG_UPDATED: &str = "--updated";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// A new version counts as working once it has run this long.
const HEALTHY_AFTER: Duration = Duration::from_secs(10);
/// How long the helper waits for that.
const HEALTHY_WAIT: Duration = Duration::from_secs(45);
pub const PORTABLE_ASSET: &str = "lastshot_windows_x64.exe";
const RELEASE_PREFIX: &str = "https://github.com/5arpy/Lastshot/releases/download/";
pub const EVT_PROGRESS: &str = "lastshot://update-progress";
/// The first version that writes the heartbeat. Older ones (a roll back to
/// 1.9.1, or beta.3, which may ship before the updater) count as started when
/// they are still running after the wait.
const FIRST_WITH_HEARTBEAT: &str = "2.0.0-beta.4";

/// Semver order ("2.0.0-beta.3" < "2.0.0-rc.1" < "2.0.0").
pub fn cmp_versions(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let split = |v: &str| {
        let v = v.trim().trim_start_matches(['v', 'V']);
        let v = v.split('+').next().unwrap_or("");
        let (core, pre) = v.split_once('-').unwrap_or((v, ""));
        let core: Vec<u64> = core.split('.').map(|p| p.parse().unwrap_or(0)).collect();
        let pre: Vec<String> = if pre.is_empty() { vec![] } else { pre.split('.').map(String::from).collect() };
        (core, pre)
    };
    let (ac, ap) = split(a);
    let (bc, bp) = split(b);
    for i in 0..ac.len().max(bc.len()) {
        let o = ac.get(i).unwrap_or(&0).cmp(bc.get(i).unwrap_or(&0));
        if o != Ordering::Equal {
            return o;
        }
    }
    match (ap.is_empty(), bp.is_empty()) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        _ => {}
    }
    for i in 0..ap.len().max(bp.len()) {
        let (Some(x), Some(y)) = (ap.get(i), bp.get(i)) else { return ap.len().cmp(&bp.len()) };
        let o = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(m), Ok(n)) => m.cmp(&n),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            _ => x.cmp(y),
        };
        if o != Ordering::Equal {
            return o;
        }
    }
    Ordering::Equal
}

static CANCEL: AtomicBool = AtomicBool::new(false);
static SETUP_AT: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
/// The last download that went to Downloads (shown only on the user's click).
static MANUAL: parking_lot::Mutex<Option<PathBuf>> = parking_lot::Mutex::new(None);
static BUSY: AtomicBool = AtomicBool::new(false);

// ------------------------------------------------------------------ files

fn dir() -> PathBuf {
    crate::paths::app_data_dir().join("updates")
}

/// What the last update did (read by the page once, then marked seen).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    /// "trial" (the new version has not proved itself yet), "done",
    /// "rolled-back", "failed" or "cancelled".
    pub phase: String,
    pub from: String,
    pub to: String,
    /// "portable" or "installed".
    pub kind: String,
    /// The exe that was updated.
    pub target: String,
    /// The previous version's copy.
    pub backup: String,
    pub unix: i64,
    /// For "failed" and "cancelled": what went wrong, in the user's words.
    pub message: String,
    /// Starts of the new version that did not reach the heartbeat yet.
    pub attempts: u32,
    pub seen: bool,
}

/// A verified download waiting to be put in place.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Ready {
    pub version: String,
    pub file: String,
    pub kind: String,
    /// "" (waiting for the user), "quit" (when Lastshot quits).
    pub when: String,
    /// Going to an older version (the settings file is copied first).
    pub older: bool,
}

/// What the helper is asked to do.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
struct Job {
    pid: u32,
    kind: String,
    target: String,
    new_file: String,
    /// Copy the new file instead of moving it (a roll back keeps its copy).
    keep_new: bool,
    from: String,
    to: String,
    relaunch: bool,
    args: Vec<String>,
    backup: String,
    state: String,
    healthy: String,
    log: String,
}

fn read_json<T: for<'de> Deserialize<'de>>(p: &Path) -> Option<T> {
    std::fs::read(p).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

fn write_json<T: Serialize>(p: &Path, v: &T) {
    if let Ok(b) = serde_json::to_vec_pretty(v) {
        if let Err(e) = crate::paths::write_atomic(p, &b) {
            log::warn!("[update] {} not written: {e}", p.display());
        }
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// One line in `updates\update.log` (kept under 64 KB) and the normal log.
fn note(log_path: &Path, line: &str) {
    use std::io::Write;
    log::info!("[update] {line}");
    if std::fs::metadata(log_path).map(|m| m.len() > 64 * 1024).unwrap_or(false) {
        let _ = std::fs::remove_file(log_path);
    }
    if let Some(d) = log_path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(f, "{} {line}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
    }
}

/// `lastshot.exe` → `lastshot.old.exe`.
fn sibling(target: &Path, tag: &str) -> PathBuf {
    let stem = target.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "lastshot".into());
    target.with_file_name(format!("{stem}.{tag}.exe"))
}

fn same_path(a: &Path, b: &Path) -> bool {
    let n = |p: &Path| p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_ascii_lowercase();
    !b.as_os_str().is_empty() && n(a) == n(b)
}

/// A file name that is only a name (no folders, nothing odd).
fn plain_name(name: &str) -> Option<String> {
    let n = name.trim();
    let ok = !n.is_empty() && n.len() < 120 && !n.starts_with('.') && n.chars().all(|c| c.is_ascii_alphanumeric() || "._- ()".contains(c));
    ok.then(|| n.to_string())
}

// ----------------------------------------------------------- install kind

/// How this copy updates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    /// Swapped in place.
    Portable,
    /// The per-machine installer (uninstall.exe next to the exe).
    Installed,
    /// `\scoop\apps\`: Scoop updates it.
    Scoop,
    /// Plus / Pro: updated by their own installer, never from the free releases.
    Managed,
    /// A development build.
    Dev,
}

impl Kind {
    pub fn name(&self) -> &'static str {
        match self {
            Kind::Portable => "portable",
            Kind::Installed => "installed",
            Kind::Scoop => "scoop",
            Kind::Managed => "managed",
            Kind::Dev => "dev",
        }
    }
}

/// Pure: the kind for an exe path. `kept_installed` = the exe is the kept
/// copy of an installed Lastshot (running after a roll back).
pub fn kind_for(exe: &Path, has_uninstaller: bool, kept_installed: bool, managed: bool, dev: bool) -> Kind {
    if managed {
        return Kind::Managed;
    }
    if dev {
        return Kind::Dev;
    }
    let p = exe.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    if p.contains("\\scoop\\apps\\") {
        return Kind::Scoop;
    }
    if has_uninstaller || kept_installed {
        return Kind::Installed;
    }
    Kind::Portable
}

fn current_exe() -> PathBuf {
    std::env::current_exe().unwrap_or_default()
}

fn this_kind() -> (Kind, PathBuf) {
    let exe = current_exe();
    let st: Option<State> = read_json(&dir().join("state.json"));
    let in_updates = exe.starts_with(dir());
    let kept_installed = in_updates && st.as_ref().is_some_and(|s| s.kind == "installed");
    // The kept copy of an installed Lastshot updates the installed one.
    let target = if kept_installed { st.map(|s| PathBuf::from(s.target)).unwrap_or(exe.clone()) } else { exe.clone() };
    let has_uninstaller = target.parent().is_some_and(|d| d.join("uninstall.exe").is_file());
    let k = kind_for(&target, has_uninstaller, kept_installed, cfg!(feature = "pro"), cfg!(debug_assertions) && !crate::startup::is_test_instance());
    (k, target)
}

fn test_feed() -> Option<String> {
    if !crate::startup::is_test_instance() {
        return None;
    }
    std::env::var("LASTSHOT_UPDATE_FEED").ok().filter(|s| !s.trim().is_empty())
}

/// Downloads only from Lastshot's own releases (and a local test feed in test copies).
pub fn allowed_url(url: &str, test: bool) -> bool {
    url.starts_with(RELEASE_PREFIX) && !url.contains("..") || (test && url.starts_with("http://127.0.0.1:"))
}

#[cfg(windows)]
fn downloads_folder() -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{FOLDERID_Downloads, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    unsafe {
        let p = SHGetKnownFolderPath(&FOLDERID_Downloads, KF_FLAG_DEFAULT, None).ok()?;
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as *const _));
        s.map(PathBuf::from)
    }
}
#[cfg(not(windows))]
fn downloads_folder() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Downloads"))
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
    pub version: String,
    pub path: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub version: &'static str,
    pub kind: &'static str,
    /// The exe an update replaces.
    pub exe: String,
    pub writable: bool,
    /// Which asset fits: "portable", "installer" or "" (none: tell, don't update).
    pub asset: &'static str,
    /// A copy of another version this copy can go back to (portable only).
    pub kept: Option<Kept>,
    pub ready: Option<Ready>,
    /// The last update's outcome, until the page marked it seen.
    pub last: Option<State>,
    pub downloading: bool,
    /// A test copy: no automatic checks unless a test feed is set.
    pub test: bool,
    /// Test copies only: where the check asks instead of GitHub.
    pub test_feed: Option<String>,
}

fn kept_copy(backups: &Path) -> Option<Kept> {
    let rd = std::fs::read_dir(backups).ok()?;
    let mut best: Option<(std::time::SystemTime, Kept)> = None;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(v) = name.strip_prefix("lastshot-").and_then(|r| r.strip_suffix(".exe")) else { continue };
        if v == VERSION || v.is_empty() {
            continue;
        }
        let t = e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().map_or(true, |(bt, _)| t > *bt) {
            best = Some((t, Kept { version: v.to_string(), path: e.path().display().to_string() }));
        }
    }
    best.map(|(_, k)| k)
}

pub fn install_info() -> Info {
    let (kind, target) = this_kind();
    let d = dir();
    let writable = target.parent().is_some_and(|p| crate::paths::is_writable(p).is_ok());
    let asset = match kind {
        Kind::Portable => "portable",
        Kind::Installed => "installer",
        _ => "",
    };
    let ready: Option<Ready> = read_json::<Ready>(&d.join("ready.json")).filter(|r| Path::new(&r.file).is_file() && r.version != VERSION);
    let last: Option<State> = read_json::<State>(&d.join("state.json")).filter(|s| !s.seen && s.phase != "trial");
    Info {
        version: VERSION,
        kind: kind.name(),
        exe: target.display().to_string(),
        writable,
        asset,
        kept: if kind == Kind::Portable { kept_copy(&d.join("backup")) } else { None },
        ready,
        last,
        downloading: BUSY.load(Ordering::SeqCst),
        test: crate::startup::is_test_instance(),
        test_feed: test_feed(),
    }
}

/// The page showed the last outcome.
fn ack() {
    let p = dir().join("state.json");
    if let Some(mut s) = read_json::<State>(&p) {
        s.seen = true;
        write_json(&p, &s);
    }
}

/// Why an automatic check should wait now: "recording", "game" or nothing.
fn quiet_reason(state: &crate::commands::AppState) -> Option<&'static str> {
    if state.engine.recording_status().is_some() {
        return Some("recording");
    }
    if crate::frames::front().and_then(|f| f.kind).is_some() {
        return Some("game");
    }
    None
}

// ---------------------------------------------------------------- download

/// Progress, then one last event with `done` or `error`.
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct Progress {
    version: String,
    received: u64,
    total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    done: Option<Downloaded>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Downloaded {
    pub path: String,
    /// True when it went to Downloads (this copy can't replace itself there).
    pub manual: bool,
}

/// "sha256:abc..." or "abc..." → lowercase hex, if it is one.
pub fn clean_hash(h: &str) -> Option<String> {
    let h = h.trim();
    let h = h.strip_prefix("sha256:").unwrap_or(h).to_ascii_lowercase();
    (h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit())).then_some(h)
}

/// The hash for `name` in a sha256sum list ("<hash>  <name>", "*" allowed).
pub fn hash_from_sums(text: &str, name: &str) -> Option<String> {
    text.lines().find_map(|l| {
        let mut it = l.split_whitespace();
        let h = it.next()?;
        let n = it.next()?.trim_start_matches('*');
        n.eq_ignore_ascii_case(name).then(|| clean_hash(h)).flatten()
    })
}

/// What the page sends with `update` (only the fields the action needs).
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Arg {
    url: String,
    name: String,
    version: String,
    size: u64,
    sha256: Option<String>,
    sums_url: Option<String>,
    older: bool,
    when: String,
    tag: String,
}

/// The one command of the updater (one IPC entry keeps the exe small):
/// info, ack, quiet, download, cancel, apply, rollback, reveal, release.
#[tauri::command]
pub fn update(app: tauri::AppHandle, state: tauri::State<'_, crate::commands::AppState>, what: String, a: Option<Arg>) -> Result<serde_json::Value, String> {
    let a = a.unwrap_or_default();
    let done = |r: Result<(), String>| r.map(|_| serde_json::Value::Null);
    match what.as_str() {
        "info" => serde_json::to_value(install_info()).map_err(|e| e.to_string()),
        "ack" => done(Ok(ack())),
        "quiet" => Ok(quiet_reason(&state).into()),
        "download" => done(download(app, a)),
        "cancel" => done(Ok(CANCEL.store(true, Ordering::SeqCst))),
        "apply" => done(apply(app, a.when)),
        "rollback" => done(rollback(app)),
        "reveal" => done(reveal()),
        "release" => done(open_release(&app, &a.tag)),
        _ => Err("unknown".into()),
    }
}

/// Starts the download on its own thread; the result comes as the last
/// progress event (`done` or `error`).
fn download(app: tauri::AppHandle, a: Arg) -> Result<(), String> {
    let Arg { url, name, version, size, sha256, sums_url, older, .. } = a;
    let test = test_feed().is_some();
    if !allowed_url(&url, test) || sums_url.as_deref().is_some_and(|u| !allowed_url(u, test)) {
        return Err("This download is not from Lastshot's releases on GitHub.".into());
    }
    let name = plain_name(&name).ok_or("The release file has an odd name, so it was not downloaded.")?;
    let (kind, target) = this_kind();
    let asset = match kind {
        Kind::Portable | Kind::Installed => kind.name(),
        Kind::Scoop => return Err("Scoop keeps this copy up to date: run scoop update lastshot.".into()),
        Kind::Managed => return Err("This edition is updated by its own installer.".into()),
        Kind::Dev => return Err("This is a development build: it is not updated.".into()),
    };
    if BUSY.swap(true, Ordering::SeqCst) {
        return Err("A download is already running.".into());
    }
    CANCEL.store(false, Ordering::SeqCst);
    let manual = kind == Kind::Portable && !target.parent().is_some_and(|p| crate::paths::is_writable(p).is_ok());
    std::thread::spawn(move || {
        use tauri::Emitter;
        let out = download_verified(&app, &url, &name, &version, size, sha256.as_deref(), sums_url.as_deref(), manual);
        if let Ok(p) = &out {
            if manual {
                *MANUAL.lock() = Some(p.clone());
            } else {
                write_json(&dir().join("ready.json"), &Ready { version: version.clone(), file: p.display().to_string(), kind: asset.into(), when: String::new(), older });
            }
        }
        BUSY.store(false, Ordering::SeqCst);
        let (done, error) = match out {
            Ok(p) => (Some(Downloaded { path: p.display().to_string(), manual }), None),
            Err(e) => (None, Some(e)),
        };
        let _ = app.emit(EVT_PROGRESS, Progress { version, done, error, ..Default::default() });
    });
    Ok(())
}

/// Shows the download that went to Downloads, selected in Explorer.
fn reveal() -> Result<(), String> {
    let p = MANUAL.lock().clone().filter(|p| p.is_file()).ok_or("The download is no longer there.")?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe").arg(format!("/select,{}", p.display())).creation_flags(0x0800_0000).spawn().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// A release's page on GitHub (only Lastshot's own, by version tag).
fn open_release(app: &tauri::AppHandle, tag: &str) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let ok = !tag.is_empty() && tag.len() < 40 && tag.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c));
    let url = if ok { format!("https://github.com/5arpy/Lastshot/releases/tag/{tag}") } else { "https://github.com/5arpy/Lastshot/releases".into() };
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
fn download_verified(app: &tauri::AppHandle, url: &str, name: &str, version: &str, size: u64, sha: Option<&str>, sums_url: Option<&str>, manual: bool) -> Result<PathBuf, String> {
    use tauri::Emitter;
    let expected = match sha.and_then(clean_hash) {
        Some(h) => h,
        None => {
            let sums = sums_url.ok_or("This release has no checksum, so Lastshot can't check the download. Get it from the release page instead.")?;
            let mut text = Vec::new();
            http_get(sums, 0, &mut |chunk, _| {
                text.extend_from_slice(chunk);
                if text.len() > 256 * 1024 { Err("checksum list too big".into()) } else { Ok(()) }
            })?;
            hash_from_sums(&String::from_utf8_lossy(&text), name).ok_or("The release's checksum list doesn't name this file, so it was not downloaded.")?
        }
    };
    let folder = if manual { downloads_folder().ok_or("Windows didn't say where Downloads is.")? } else { dir().join("downloads") };
    std::fs::create_dir_all(&folder).map_err(|e| format!("Could not make {}: {e}", folder.display()))?;
    let final_name = if manual {
        format!("Lastshot {version} {name}")
    } else {
        format!("{version}-{name}")
    };
    let dest = folder.join(&final_name);
    let part = folder.join(format!("{final_name}.part"));
    // Space: the download, the kept copy and some room.
    if let Some(free) = free_bytes(&folder) {
        let need = size.saturating_mul(2) + 20 * 1024 * 1024;
        if free < need {
            return Err(format!("Not enough free space for the update ({} MB needed in {}).", need / 1_048_576 + 1, folder.display()));
        }
    }
    let have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    let have = if size > 0 && have >= size { let _ = std::fs::remove_file(&part); 0 } else { have };
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&part).map_err(|e| format!("Could not write the download: {e}"))?;
    let mut received = have;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let total_hint = size;
    let resumed = {
        use std::io::Write;
        let r = http_get(url, have, &mut |chunk, restart| {
            if CANCEL.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            if restart {
                // The server sent the whole file: start the part over.
                file.set_len(0).map_err(|e| e.to_string())?;
                received = 0;
            }
            if chunk.is_empty() {
                return Ok(());
            }
            file.write_all(chunk).map_err(|e| format!("Could not write the download: {e}"))?;
            received += chunk.len() as u64;
            if size > 0 && received > size + 1024 * 1024 {
                return Err("The download is bigger than the release says, so it was stopped.".into());
            }
            if last_emit.elapsed() > Duration::from_millis(120) {
                last_emit = Instant::now();
                let _ = app.emit(EVT_PROGRESS, Progress { version: version.to_string(), received, total: total_hint, ..Default::default() });
            }
            Ok(())
        });
        drop(file);
        r
    };
    if let Err(e) = resumed {
        if e == "cancelled" {
            let _ = std::fs::remove_file(&part);
            return Err("cancelled".into());
        }
        // Keep the part: Try again goes on from there.
        return Err(e);
    }
    let _ = app.emit(EVT_PROGRESS, Progress { version: version.to_string(), received, total: total_hint, ..Default::default() });
    let got = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if size > 0 && got != size {
        let _ = std::fs::remove_file(&part);
        return Err(format!("The download was incomplete ({} of {} bytes), so nothing was changed. Try again.", got, size));
    }
    let hash = sha256_file(&part)?;
    if hash != expected {
        let _ = std::fs::remove_file(&part);
        return Err("The download was damaged (its checksum didn't match), so nothing was changed. Try again.".into());
    }
    let _ = std::fs::remove_file(&dest);
    std::fs::rename(&part, &dest).map_err(|e| format!("Could not keep the download: {e}"))?;
    // An antivirus may take it away right after it was written.
    std::thread::sleep(Duration::from_millis(300));
    if !dest.is_file() {
        return Err("Windows Security or your antivirus removed the download.".into());
    }
    Ok(dest)
}

#[cfg(windows)]
fn free_bytes(dir: &Path) -> Option<u64> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir.to_string_lossy().encode_utf16().chain(std::iter::once(0)).collect();
    let mut free = 0u64;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free), None, None) }.ok()?;
    Some(free)
}
#[cfg(not(windows))]
fn free_bytes(_dir: &Path) -> Option<u64> {
    None
}

/// Splits "https://host:port/path" (only http and https).
pub fn split_url(url: &str) -> Option<(bool, String, u16, String)> {
    let (secure, rest) = if let Some(r) = url.strip_prefix("https://") { (true, r) } else { (false, url.strip_prefix("http://")?) };
    let (hostport, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => (h, p.parse().ok()?),
        None => (hostport, if secure { 443 } else { 80 }),
    };
    (!host.is_empty()).then(|| (secure, host.to_string(), port, path.to_string()))
}

/// GET `url` from byte `from`, chunk by chunk. The sink's flag is true when
/// the server answered with the whole file to a resume (start over).
#[cfg(windows)]
fn http_get(url: &str, from: u64, sink: &mut dyn FnMut(&[u8], bool) -> Result<(), String>) -> Result<(), String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Networking::WinHttp::*;
    struct H(*mut core::ffi::c_void);
    impl Drop for H {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }
    let (secure, host, port, path) = split_url(url).ok_or("Not a web address.")?;
    let offline = || "Couldn't reach GitHub. Check your connection and try again.".to_string();
    unsafe {
        let session = H(WinHttpOpen(&HSTRING::from(format!("Lastshot/{VERSION}")), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, PCWSTR::null(), PCWSTR::null(), 0));
        if session.0.is_null() {
            return Err(offline());
        }
        let _ = WinHttpSetTimeouts(session.0, 15_000, 15_000, 15_000, 20_000);
        let conn = H(WinHttpConnect(session.0, &HSTRING::from(host.as_str()), port, 0));
        if conn.0.is_null() {
            return Err(offline());
        }
        let flags = if secure { WINHTTP_FLAG_SECURE } else { WINHTTP_OPEN_REQUEST_FLAGS(0) };
        let req = H(WinHttpOpenRequest(conn.0, &HSTRING::from("GET"), &HSTRING::from(path.as_str()), PCWSTR::null(), PCWSTR::null(), std::ptr::null(), flags));
        if req.0.is_null() {
            return Err(offline());
        }
        let mut headers = String::from("Accept: application/octet-stream\r\n");
        if from > 0 {
            headers.push_str(&format!("Range: bytes={from}-\r\n"));
        }
        let wide: Vec<u16> = headers.encode_utf16().collect();
        WinHttpSendRequest(req.0, Some(&wide), None, 0, 0, 0).map_err(|_| offline())?;
        WinHttpReceiveResponse(req.0, std::ptr::null_mut()).map_err(|_| offline())?;
        let mut status = 0u32;
        let mut len = std::mem::size_of::<u32>() as u32;
        WinHttpQueryHeaders(req.0, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, PCWSTR::null(), Some(&mut status as *mut u32 as *mut _), &mut len, std::ptr::null_mut()).map_err(|_| offline())?;
        match status {
            200 => sink(&[], from > 0)?,
            206 if from > 0 => {}
            416 => sink(&[], true)?,
            403 | 429 => return Err("GitHub asks to wait a while before the next download. Try again later.".into()),
            404 => return Err("This file is no longer on GitHub. Check again for the newest version.".into()),
            s => return Err(format!("GitHub answered {s}. Try again later.")),
        }
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let mut n = 0u32;
            WinHttpReadData(req.0, buf.as_mut_ptr() as *mut _, buf.len() as u32, &mut n).map_err(|_| "The download stopped. Try again to go on from there.".to_string())?;
            if n == 0 {
                break;
            }
            sink(&buf[..n as usize], false)?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn http_get(_url: &str, _from: u64, _sink: &mut dyn FnMut(&[u8], bool) -> Result<(), String>) -> Result<(), String> {
    Err("Updates are for Windows.".into())
}

/// SHA-256 of a file, lowercase hex (Windows CNG; no crate).
#[cfg(windows)]
pub fn sha256_file(p: &Path) -> Result<String, String> {
    use std::io::Read;
    use windows::Win32::Security::Cryptography::{BCryptCreateHash, BCryptDestroyHash, BCryptFinishHash, BCryptHashData, BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALG_HANDLE};
    let mut f = std::fs::File::open(p).map_err(|e| format!("Could not read the download: {e}"))?;
    unsafe {
        let mut h = BCRYPT_HASH_HANDLE::default();
        if BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &mut h, None, None, 0).is_err() {
            return Err("Windows could not check the download.".into());
        }
        let mut buf = vec![0u8; 1 << 20];
        let mut res = Ok(());
        loop {
            match f.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if BCryptHashData(h, &buf[..n], 0).is_err() {
                        res = Err("Windows could not check the download.".to_string());
                        break;
                    }
                }
                Err(e) => {
                    res = Err(format!("Could not read the download: {e}"));
                    break;
                }
            }
        }
        let mut out = [0u8; 32];
        if res.is_ok() && BCryptFinishHash(h, &mut out, 0).is_err() {
            res = Err("Windows could not check the download.".into());
        }
        let _ = BCryptDestroyHash(h);
        res.map(|_| out.iter().map(|b| format!("{b:02x}")).collect())
    }
}
#[cfg(not(windows))]
pub fn sha256_file(_p: &Path) -> Result<String, String> {
    Err("Updates are for Windows.".into())
}

// ------------------------------------------------------------------- apply

/// The flags the new Lastshot starts with: this run's own, without the
/// ones that only meant something for this run.
fn relaunch_args(window_shown: bool) -> Vec<String> {
    let skip_next = ["--crashes", "--update-apply"];
    let mut out = Vec::new();
    let mut skip = false;
    for a in std::env::args().skip(1) {
        if skip {
            skip = false;
            continue;
        }
        let l = a.to_ascii_lowercase();
        if skip_next.contains(&l.as_str()) {
            skip = true;
            continue;
        }
        if ["--restarted", ARG_UPDATED].contains(&l.as_str()) || (window_shown && (l == crate::startup::ARG_AUTOSTART || l == "--tray")) {
            continue;
        }
        // Only flags: a clip it was opened with is not opened again.
        if l.starts_with("--") {
            out.push(a);
        }
    }
    out
}

/// Starts the helper for `ready` (it waits for this process to quit).
fn start_helper(ready: &Ready, relaunch: bool, args: Vec<String>) -> Result<(), String> {
    let d = dir();
    let (kind, target) = this_kind();
    if kind != Kind::Portable && kind != Kind::Installed {
        return Err("This copy is not updated in place.".into());
    }
    let exe = current_exe();
    let backups = d.join("backup");
    std::fs::create_dir_all(&backups).map_err(|e| format!("Could not keep a copy of this version: {e}"))?;
    let backup = backups.join(format!("lastshot-{VERSION}.exe"));
    if !same_path(&exe, &backup) {
        std::fs::copy(&exe, &backup).map_err(|e| format!("Could not keep a copy of this version: {e}"))?;
    }
    if ready.older {
        // Settings that only newer versions know: a copy, in case.
        let s = crate::paths::app_file("settings.json");
        let _ = std::fs::copy(&s, crate::paths::app_file(&format!("settings.before-{}.json", ready.version)));
    }
    let job = Job {
        pid: std::process::id(),
        kind: kind.name().into(),
        target: target.display().to_string(),
        new_file: ready.file.clone(),
        keep_new: Path::new(&ready.file).starts_with(&backups),
        from: VERSION.into(),
        to: ready.version.clone(),
        relaunch,
        args,
        backup: backup.display().to_string(),
        state: d.join("state.json").display().to_string(),
        healthy: d.join("healthy.json").display().to_string(),
        log: d.join("update.log").display().to_string(),
    };
    let job_path = d.join("job.json");
    write_json(&job_path, &job);
    note(&d.join("update.log"), &format!("{} -> {} ({}), helper started", job.from, job.to, job.kind));
    // The helper runs the exe it is (the kept copy): never the file it replaces.
    let helper = if same_path(&exe, &backup) { exe } else { backup };
    let mut cmd = std::process::Command::new(&helper);
    cmd.args([ARG_APPLY, &job_path.display().to_string()]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000 | 0x0000_0008);
    }
    cmd.spawn().map_err(|e| format!("Could not start the update: {e}"))?;
    Ok(())
}

/// Restart into the downloaded version now, or mark it for when Lastshot quits.
fn apply(app: tauri::AppHandle, when: String) -> Result<(), String> {
    let p = dir().join("ready.json");
    let mut ready: Ready = read_json(&p).filter(|r: &Ready| Path::new(&r.file).is_file()).ok_or("The download is gone. Check for updates again.")?;
    match when.as_str() {
        "quit" | "" => {
            ready.when = when;
            write_json(&p, &ready);
            Ok(())
        }
        "now" => {
            start_helper(&ready, true, relaunch_args(true))?;
            quit_soon(app);
            Ok(())
        }
        _ => Err("unknown".into()),
    }
}

/// Goes back to the kept copy (portable): no download.
fn rollback(app: tauri::AppHandle) -> Result<(), String> {
    let kept = kept_copy(&dir().join("backup")).ok_or("No other version is kept.")?;
    let ready = Ready { version: kept.version, file: kept.path, kind: "portable".into(), when: String::new(), older: true };
    start_helper(&ready, true, relaunch_args(true))?;
    quit_soon(app);
    Ok(())
}

/// Quits after the command has answered the page.
fn quit_soon(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(150));
        crate::quit_now(&app);
    });
}

/// A user quit (tray or Settings): an update waiting for it goes in now.
pub fn apply_on_quit() {
    let Some(ready) = read_json::<Ready>(&dir().join("ready.json")) else { return };
    if ready.when != "quit" || ready.version == VERSION || !Path::new(&ready.file).is_file() {
        return;
    }
    if let Err(e) = start_helper(&ready, false, Vec::new()) {
        log::warn!("[update] on quit: {e}");
    }
}

// ------------------------------------------------------------------ startup

/// Very first thing at every start, before anything of the app: the helper
/// run, the roll back of a version that never started, and an update left
/// for the next start. True when this process must end now.
pub fn early() -> bool {
    if let Some(job) = helper_job() {
        run_helper(&job);
        return true;
    }
    start_guard()
}

fn helper_job() -> Option<Job> {
    let a: Vec<String> = std::env::args().collect();
    let i = a.iter().position(|x| x == ARG_APPLY)?;
    a.get(i + 1).and_then(|p| read_json(Path::new(p))).or(Some(Job::default()))
}

fn spawn(exe: &Path, args: &[String]) -> std::io::Result<std::process::Child> {
    std::process::Command::new(exe).args(args).spawn()
}

/// The start guard: a version that did not reach its heartbeat in two starts
/// goes back to the one before. An installed copy that was rolled back hands
/// over to the kept copy until it is reinstalled. A portable update left for
/// the next start (the PC shut down before Lastshot quit) goes in now.
fn start_guard() -> bool {
    if crate::startup::is_test_instance() && std::env::var_os("LASTSHOT_UPDATE_FEED").is_none() {
        return false;
    }
    let d = dir();
    let exe = current_exe();
    let state_path = d.join("state.json");
    if let Some(mut st) = read_json::<State>(&state_path) {
        let target = PathBuf::from(&st.target);
        if st.phase == "trial" && same_path(&exe, &target) {
            st.attempts += 1;
            write_json(&state_path, &st);
            if st.attempts >= 2 {
                note(&d.join("update.log"), &format!("{} did not start twice: going back to {}", st.to, st.from));
                return roll_back(&mut st, &relaunch_args(false), &state_path, &d.join("update.log"), None);
            }
        }
        if st.phase == "rolled-back" && st.kind == "installed" && same_path(&exe, &target) && Path::new(&st.backup).is_file() {
            // Reinstalled since (by hand or by a newer installer): its own again.
            let changed = std::fs::metadata(&target).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|t| t.as_secs() as i64 > st.unix + 5).unwrap_or(true);
            if !changed && spawn(Path::new(&st.backup), &relaunch_args(false)).is_ok() {
                return true;
            }
        }
    }
    if let Some(ready) = read_json::<Ready>(&d.join("ready.json")) {
        if ready.when == "quit" && ready.kind == "portable" && ready.version != VERSION && Path::new(&ready.file).is_file() && this_kind().0 == Kind::Portable && start_helper(&ready, true, relaunch_args(false)).is_ok() {
            return true;
        }
    }
    false
}

/// Puts the previous version back and starts it. `child`: the new version's
/// process, stopped first.
fn roll_back(st: &mut State, args: &[String], state_path: &Path, log_path: &Path, child: Option<&mut std::process::Child>) -> bool {
    if let Some(c) = child {
        let _ = c.kill();
        let _ = c.wait();
    }
    let target = PathBuf::from(&st.target);
    let started = if st.kind == "portable" {
        let old = sibling(&target, "old");
        let failed = sibling(&target, "failed");
        let _ = std::fs::remove_file(&failed);
        let moved = retry(|| std::fs::rename(&target, &failed)).is_ok() || !target.exists();
        let back = moved && (retry(|| std::fs::rename(&old, &target)).is_ok() || std::fs::copy(&st.backup, &target).is_ok());
        if !back {
            note(log_path, "could not put the old version back");
        }
        spawn(&target, args).is_ok()
    } else {
        spawn(Path::new(&st.backup), args).is_ok()
    };
    st.phase = "rolled-back".into();
    st.unix = now();
    st.seen = false;
    write_json(state_path, st);
    note(log_path, &format!("rolled back to {} (started: {started})", st.from));
    true
}

fn retry(mut f: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let mut last = Ok(());
    for _ in 0..20 {
        last = f();
        if last.is_ok() {
            return last;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    last
}

#[cfg(windows)]
fn wait_pid(pid: u32, timeout: Duration, kill: bool) {
    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE};
    if pid == 0 {
        return;
    }
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, false, pid) else { return };
        if WaitForSingleObject(h, timeout.as_millis() as u32) != WAIT_OBJECT_0 && kill {
            let _ = TerminateProcess(h, 1);
            let _ = WaitForSingleObject(h, 5_000);
        }
        let _ = CloseHandle(h);
    }
}
#[cfg(not(windows))]
fn wait_pid(_pid: u32, _timeout: Duration, _kill: bool) {}

/// Runs the installer passively; Windows asks for permission first.
/// Ok(exit code), Err(None) when the permission was not given.
#[cfg(windows)]
fn run_installer(file: &Path) -> Result<u32, Option<String>> {
    use windows::core::{w, HSTRING};
    use windows::Win32::Foundation::{CloseHandle, ERROR_CANCELLED};
    use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    let f = HSTRING::from(file.as_os_str());
    let params = HSTRING::from("/P /UPDATE");
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: w!("open"),
        lpFile: windows::core::PCWSTR(f.as_ptr()),
        lpParameters: windows::core::PCWSTR(params.as_ptr()),
        nShow: 1,
        ..Default::default()
    };
    unsafe {
        if let Err(e) = ShellExecuteExW(&mut info) {
            return Err(if e.code() == ERROR_CANCELLED.to_hresult() { None } else { Some(e.message()) });
        }
        if info.hProcess.is_invalid() {
            return Ok(0);
        }
        let _ = WaitForSingleObject(info.hProcess, 10 * 60 * 1000);
        let mut code = 0u32;
        let _ = GetExitCodeProcess(info.hProcess, &mut code);
        let _ = CloseHandle(info.hProcess);
        Ok(code)
    }
}
#[cfg(not(windows))]
fn run_installer(_file: &Path) -> Result<u32, Option<String>> {
    Err(Some("Updates are for Windows.".into()))
}

/// The helper: waits for Lastshot to quit, swaps, starts the new version
/// and watches its heartbeat.
fn run_helper(job: &Job) {
    let log_path = PathBuf::from(&job.log);
    let state_path = PathBuf::from(&job.state);
    if job.target.is_empty() || job.new_file.is_empty() {
        return;
    }
    note(&log_path, &format!("helper: waiting for Lastshot {} to quit", job.from));
    wait_pid(job.pid, Duration::from_secs(30), true);
    let target = PathBuf::from(&job.target);
    let new_file = PathBuf::from(&job.new_file);
    let mut st = State { phase: "trial".into(), from: job.from.clone(), to: job.to.clone(), kind: job.kind.clone(), target: job.target.clone(), backup: job.backup.clone(), unix: now(), ..Default::default() };
    let fail = |st: &mut State, phase: &str, msg: String, start: &Path| {
        st.phase = phase.into();
        st.message = msg.clone();
        st.seen = false;
        write_json(&state_path, st);
        note(&log_path, &format!("{phase}: {msg}"));
        if job.relaunch {
            let _ = spawn(start, &job.args);
        }
    };
    if !new_file.is_file() {
        fail(&mut st, "failed", "The downloaded update was gone (an antivirus may have removed it). Nothing was changed.".into(), &target);
        return;
    }
    let _ = std::fs::remove_file(PathBuf::from(&job.healthy));
    if job.kind == "portable" {
        let mut old = sibling(&target, "old");
        if old.exists() && std::fs::remove_file(&old).is_err() {
            old = sibling(&target, &format!("old-{}", std::process::id()));
        }
        if target.exists() {
            if let Err(e) = retry(|| std::fs::rename(&target, &old)) {
                fail(&mut st, "failed", format!("Lastshot could not replace its exe ({e}). Nothing was changed."), &target);
                return;
            }
        }
        let placed = if job.keep_new {
            std::fs::copy(&new_file, &target).map(|_| ())
        } else {
            std::fs::rename(&new_file, &target).or_else(|_| std::fs::copy(&new_file, &target).map(|_| ()).map(|_| {
                let _ = std::fs::remove_file(&new_file);
            }))
        };
        if let Err(e) = placed {
            let _ = std::fs::remove_file(&target);
            let _ = retry(|| std::fs::rename(&old, &target));
            fail(&mut st, "failed", format!("Lastshot could not put the new version in place ({e}). Nothing was changed."), &target);
            return;
        }
    } else {
        match run_installer(&new_file) {
            Ok(0) => {
                let _ = std::fs::remove_file(&new_file);
            }
            Ok(code) => {
                fail(&mut st, "failed", format!("The installer stopped (code {code}). Lastshot was not changed."), &target);
                return;
            }
            Err(None) => {
                fail(&mut st, "cancelled", "The update needs Windows' permission, which was not given. Lastshot is unchanged.".into(), &target);
                return;
            }
            Err(Some(e)) => {
                fail(&mut st, "failed", format!("The installer could not start ({e}). Lastshot is unchanged."), &target);
                return;
            }
        }
    }
    let _ = std::fs::remove_file(state_path.with_file_name("ready.json"));
    write_json(&state_path, &st);
    note(&log_path, &format!("{} is in place", job.to));
    if !job.relaunch {
        // Applied at quit: the next start is the trial (and the guard watches it).
        return;
    }
    let mut args = job.args.clone();
    args.push(ARG_UPDATED.into());
    let mut child = match spawn(&target, &args) {
        Ok(c) => c,
        Err(e) => {
            note(&log_path, &format!("the new version did not start: {e}"));
            roll_back(&mut st, &job.args, &state_path, &log_path, None);
            return;
        }
    };
    let pid = child.id();
    let t0 = Instant::now();
    let beats = cmp_versions(&job.to, FIRST_WITH_HEARTBEAT) != std::cmp::Ordering::Less;
    if !beats {
        // An older version has no heartbeat: still running after the wait counts as started.
        while t0.elapsed() < Duration::from_secs(20) {
            if let Ok(Some(code)) = child.try_wait() {
                note(&log_path, &format!("{} ended at once ({code})", job.to));
                roll_back(&mut st, &job.args, &state_path, &log_path, None);
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        st.phase = "done".into();
        st.seen = false;
        write_json(&state_path, &st);
        note(&log_path, &format!("{} is running (a version without the heartbeat)", job.to));
        return;
    }
    while t0.elapsed() < HEALTHY_WAIT {
        if read_json::<serde_json::Value>(Path::new(&job.healthy)).and_then(|v| v.get("pid").and_then(|p| p.as_u64())) == Some(pid as u64) {
            note(&log_path, &format!("{} started fine", job.to));
            return;
        }
        if let Ok(Some(code)) = child.try_wait() {
            note(&log_path, &format!("the new version ended at once ({code})"));
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    roll_back(&mut st, &job.args, &state_path, &log_path, Some(&mut child));
}

/// After the app's setup: the heartbeat of a new version, and tidying.
pub fn on_setup() {
    let _ = SETUP_AT.set(Instant::now());
    if !matches!(this_kind().0, Kind::Portable | Kind::Installed) {
        return;
    }
    std::thread::spawn(|| {
        let d = dir();
        let state_path = d.join("state.json");
        let st = read_json::<State>(&state_path);
        if let Some(s) = &st {
            if s.phase == "trial" && same_path(&current_exe(), Path::new(&s.target)) {
                std::thread::sleep(HEALTHY_AFTER);
                mark_healthy();
            }
        }
        tidy(&d);
    });
}

/// This version runs fine: the helper may go, the update is done.
pub fn mark_healthy() {
    let d = dir();
    let state_path = d.join("state.json");
    let Some(mut s) = read_json::<State>(&state_path) else { return };
    if s.phase != "trial" || !same_path(&current_exe(), Path::new(&s.target)) {
        return;
    }
    write_json(&d.join("healthy.json"), &serde_json::json!({ "version": VERSION, "pid": std::process::id(), "unix": now() }));
    s.phase = "done".into();
    s.attempts = 0;
    s.seen = false;
    s.unix = now();
    write_json(&state_path, &s);
    note(&d.join("update.log"), &format!("{VERSION} runs fine"));
}

/// A normal quit of a new version that ran a few seconds counts as working
/// (the user opened it and closed it before the heartbeat).
pub fn on_clean_quit() {
    if SETUP_AT.get().is_some_and(|t| t.elapsed() > Duration::from_secs(3)) {
        mark_healthy();
    }
}

/// Leftovers: the old exe beside a portable copy, failed copies, stale
/// downloads, copies of this very version.
fn tidy(d: &Path) {
    std::thread::sleep(Duration::from_secs(20));
    let exe = current_exe();
    if d.join("state.json").is_file() && !exe.starts_with(d) {
        for tag in ["old", "failed"] {
            let _ = std::fs::remove_file(sibling(&exe, tag));
        }
    }
    let ready = read_json::<Ready>(&d.join("ready.json"));
    if ready.as_ref().is_some_and(|r| r.version == VERSION || !Path::new(&r.file).is_file()) {
        let _ = std::fs::remove_file(d.join("ready.json"));
    }
    let keep = ready.map(|r| PathBuf::from(r.file));
    if let Ok(rd) = std::fs::read_dir(d.join("downloads")) {
        for e in rd.flatten() {
            let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|a| a > Duration::from_secs(86_400));
            if old && keep.as_deref() != Some(e.path().as_path()) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    // One kept copy: the newest other version.
    let kept = kept_copy(&d.join("backup")).map(|k| PathBuf::from(k.path));
    if let Ok(rd) = std::fs::read_dir(d.join("backup")) {
        for e in rd.flatten() {
            let p = e.path();
            if Some(&p) != kept.as_ref() && !same_path(&p, &exe) {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// WinHTTP against a local server: a whole file, then a resume with Range.
    #[cfg(windows)]
    #[test]
    fn http_get_whole_and_resumed() {
        use std::io::{Read, Write};
        let body: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let served = body.clone();
        std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut c, _) = l.accept().unwrap();
                let mut req = [0u8; 2048];
                let n = c.read(&mut req).unwrap();
                let req = String::from_utf8_lossy(&req[..n]).to_ascii_lowercase();
                let from = req.lines().find_map(|x| x.strip_prefix("range: bytes=")).and_then(|r| r.trim_end_matches('-').parse::<usize>().ok());
                let (status, part) = match from {
                    Some(f) => ("206 Partial Content", &served[f..]),
                    None => ("200 OK", &served[..]),
                };
                let _ = write!(c, "HTTP/1.1 {status}
Content-Length: {}
Connection: close

", part.len());
                let _ = c.write_all(part);
            }
        });
        let url = format!("http://127.0.0.1:{port}/f.exe");
        let mut got = Vec::new();
        http_get(&url, 0, &mut |c, restart| {
            assert!(!restart);
            got.extend_from_slice(c);
            Ok(())
        })
        .unwrap();
        assert_eq!(got, body);
        let mut tail = Vec::new();
        http_get(&url, 150_000, &mut |c, restart| {
            assert!(!restart, "the server honoured the range");
            tail.extend_from_slice(c);
            Ok(())
        })
        .unwrap();
        assert_eq!(tail, body[150_000..]);
    }

    /// Once, by hand: a real release download from GitHub (TLS, the redirect, the digest).
    /// cargo test --lib updater::tests::real_github_download -- --ignored
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn real_github_download() {
        let p = std::env::temp_dir().join(format!("lastshot-gh-{}.exe", std::process::id()));
        let mut f = std::fs::File::create(&p).unwrap();
        http_get("https://github.com/5arpy/Lastshot/releases/download/v2.0.0-beta.2/lastshot_windows_x64.exe", 0, &mut |c, _| {
            use std::io::Write;
            f.write_all(c).map_err(|e| e.to_string())
        })
        .unwrap();
        drop(f);
        assert_eq!(std::fs::metadata(&p).unwrap().len(), 9_819_648);
        assert_eq!(sha256_file(&p).unwrap(), "0de664b20e9a7d6d34cbcb73e598866a5e15ccbe095133ba6471ffdd981a0774");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn version_order() {
        use std::cmp::Ordering::*;
        assert_eq!(cmp_versions("2.0.0-beta.3", "2.0.0-rc.1"), Less);
        assert_eq!(cmp_versions("2.0.0-rc.1", "2.0.0"), Less);
        assert_eq!(cmp_versions("v2.0.0", "2.0.0"), Equal);
        assert_eq!(cmp_versions("1.10.0", "1.9.9"), Greater);
        assert_eq!(cmp_versions("2.0.0-beta.10", "2.0.0-beta.9"), Greater);
        assert_eq!(cmp_versions("1.9.1", FIRST_WITH_HEARTBEAT), Less);
    }

    #[test]
    fn kinds() {
        let p = Path::new(r"C:\Program Files\Lastshot\lastshot.exe");
        assert_eq!(kind_for(p, true, false, false, false), Kind::Installed);
        assert_eq!(kind_for(Path::new(r"D:\Tools\lastshot.exe"), false, false, false, false), Kind::Portable);
        assert_eq!(kind_for(Path::new(r"C:\Users\a\scoop\apps\lastshot\current\lastshot.exe"), false, false, false, false), Kind::Scoop);
        assert_eq!(kind_for(p, true, false, true, false), Kind::Managed, "Plus never takes the free release");
        assert_eq!(kind_for(p, true, false, false, true), Kind::Dev);
        assert_eq!(kind_for(Path::new(r"C:\x\updates\backup\lastshot-1.9.1.exe"), false, true, false, false), Kind::Installed);
    }

    #[test]
    fn only_own_release_downloads() {
        assert!(allowed_url("https://github.com/5arpy/Lastshot/releases/download/v2.0.0/lastshot_windows_x64.exe", false));
        assert!(!allowed_url("https://github.com/someone/Lastshot/releases/download/v2.0.0/x.exe", false));
        assert!(!allowed_url("https://github.com/5arpy/Lastshot/releases/download/../../x.exe", false));
        assert!(!allowed_url("http://127.0.0.1:8080/x.exe", false));
        assert!(allowed_url("http://127.0.0.1:8080/x.exe", true));
        assert!(!allowed_url("http://evil.example/x.exe", true));
    }

    #[test]
    fn hashes() {
        let h = "F6BEF36C2322F81CA0B6A14E2D488C13316DF26F87C19BD0A3B020BE1F6308C9";
        assert_eq!(clean_hash(&format!("sha256:{h}")).unwrap(), h.to_ascii_lowercase());
        assert!(clean_hash("sha256:abc").is_none());
        let sums = format!("{h}  Lastshot_2.0.0_x64-setup.exe\n{}  *lastshot_windows_x64.exe\n", "a".repeat(64));
        assert_eq!(hash_from_sums(&sums, "lastshot_windows_x64.exe").unwrap(), "a".repeat(64));
        assert_eq!(hash_from_sums(&sums, "Lastshot_2.0.0_x64-setup.exe").unwrap(), h.to_ascii_lowercase());
        assert!(hash_from_sums(&sums, "other.exe").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn sha256_of_a_file() {
        let p = std::env::temp_dir().join(format!("lastshot-sha-{}.txt", std::process::id()));
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(sha256_file(&p).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn urls_and_names() {
        assert_eq!(split_url("https://github.com/a/b").unwrap(), (true, "github.com".into(), 443, "/a/b".into()));
        assert_eq!(split_url("http://127.0.0.1:8123/f.exe").unwrap(), (false, "127.0.0.1".into(), 8123, "/f.exe".into()));
        assert!(split_url("ftp://x").is_none());
        assert_eq!(plain_name("Lastshot_2.0.0_x64-setup.exe").as_deref(), Some("Lastshot_2.0.0_x64-setup.exe"));
        assert!(plain_name("..\\evil.exe").is_none());
        assert!(plain_name("a/b.exe").is_none());
        assert_eq!(sibling(Path::new(r"D:\T\lastshot.exe"), "old"), PathBuf::from(r"D:\T\lastshot.old.exe"));
    }

    /// The swap and the roll back, on files only (the processes are proven in a test copy).
    #[test]
    fn roll_back_puts_the_old_exe_back() {
        let d = std::env::temp_dir().join(format!("lastshot-upd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let target = d.join("lastshot.exe");
        std::fs::write(&target, b"new").unwrap();
        std::fs::write(sibling(&target, "old"), b"old").unwrap();
        let mut st = State { phase: "trial".into(), from: "1".into(), to: "2".into(), kind: "portable".into(), target: target.display().to_string(), backup: d.join("b.exe").display().to_string(), ..Default::default() };
        // No real exe: starting it fails, the files are what matter.
        roll_back(&mut st, &[], &d.join("state.json"), &d.join("log.txt"), None);
        assert_eq!(std::fs::read(&target).unwrap(), b"old");
        assert_eq!(std::fs::read(sibling(&target, "failed")).unwrap(), b"new");
        let saved: State = read_json(&d.join("state.json")).unwrap();
        assert_eq!(saved.phase, "rolled-back");
        assert!(!saved.seen);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn relaunch_keeps_flags_only() {
        // Pure parts: a shown window drops the tray-only start.
        let a = relaunch_args(true);
        assert!(!a.iter().any(|x| x == "--autostart" || x == "--tray"));
    }
}
