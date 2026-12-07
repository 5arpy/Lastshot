//! Always on: Lastshot starts with Windows straight into the tray (no window
//! and no WebView unless a feature needs one), comes back after a crash or a
//! Windows Update restart, and never runs twice.
//!
//! - `--autostart` (the Run-key launch) starts in the tray with no window and
//!   no WebView. The main window is made when it is opened.
//! - Closing the main window to the tray closes it for real (its WebView and
//!   ~150-250 MB go), unless "Keep the window ready" is on or a job (shrink,
//!   export) still runs in it: then it hides, and closes when the job ends.
//! - A small watchdog process (`--watchdog`, the same exe, no WebView, ~2 MB)
//!   starts Lastshot again if it crashes, waiting 2 s, 10 s, then 30 s; after
//!   three crashes in a row it gives up. A normal quit is never restarted.
//! - RegisterApplicationRestart: Windows starts Lastshot again after an
//!   update restart.
//! - Start-up times are written to `last_startup.json` (app data folder).

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager};

pub const ARG_AUTOSTART: &str = "--autostart";
pub const ARG_WATCHDOG: &str = "--watchdog";
const ARG_RESTARTED: &str = "--restarted";
const ARG_CRASHES: &str = "--crashes";

static T0: OnceLock<Instant> = OnceLock::new();
static MARKS: Mutex<Vec<(String, u64)>> = Mutex::new(Vec::new());

fn args() -> Vec<String> {
    std::env::args().collect()
}

/// Started by Windows at sign-in (or after a crash / update restart).
pub fn is_autostart() -> bool {
    args().iter().any(|a| a == ARG_AUTOSTART)
}

pub fn is_test_instance() -> bool {
    std::env::var_os("LASTSHOT_TEST_INSTANCE").is_some()
}

/// Test copies keep every window far off screen, without a taskbar button or
/// the focus, so they never cover the user's work. Inside a disposable VM
/// (the Windows Sandbox test harness) `LASTSHOT_TEST_ONSCREEN=1` shows them
/// like the real app instead, so a test can see and click them. Only read
/// together with `LASTSHOT_TEST_INSTANCE`.
pub fn test_offscreen() -> bool {
    is_test_instance() && std::env::var("LASTSHOT_TEST_ONSCREEN").as_deref() != Ok("1")
}


// ------------------------------------------------------------ main window

/// The main window, made from its config entry when it does not exist yet.
/// Must not be called from a synchronous command (WebView2 needs the event
/// loop): use [`show_main`] there.
pub fn ensure_main(app: &AppHandle, visible: bool) -> Option<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window("main") {
        return Some(w);
    }
    let conf = app.config().app.windows.iter().find(|w| w.label == "main")?.clone();
    let mut conf = conf;
    conf.visible = visible;
    conf.create = true;
    let test = test_offscreen();
    if test {
        // Test copies never cover the user's screen or take the focus: made
        // hidden, moved far off screen, then shown without activation.
        conf.center = false;
        conf.x = Some(-24000.0);
        conf.y = Some(100.0);
        conf.focus = false;
        conf.visible = false;
        // No taskbar button for a window nobody can see.
        conf.skip_taskbar = true;
    } else if let Some(p) = crate::shell::main_place(app) {
        // Where it was last (on a screen that is still there).
        conf.center = false;
        conf.x = Some(p.x as f64);
        conf.y = Some(p.y as f64);
        conf.width = p.width.max(conf.min_width.unwrap_or(0.0));
        conf.height = p.height.max(conf.min_height.unwrap_or(0.0));
        conf.maximized = p.maximized;
    }
    if !test {
        // Never taller or wider than the screen's work area (a laptop at 150%).
        let (size, min) = crate::shell::fit_to_work_area(app, (conf.width, conf.height), (conf.min_width.unwrap_or(0.0), conf.min_height.unwrap_or(0.0)));
        conf.width = size.0;
        conf.height = size.1;
        conf.min_width = Some(min.0);
        conf.min_height = Some(min.1);
    }
    let w = tauri::WebviewWindowBuilder::from_config(app, &conf).ok()?.build().ok()?;
    if test {
        // Off screen, so never a taskbar button or an Alt+Tab stop.
        crate::recording::hide_from_alt_tab(&w);
        let _ = w.set_position(tauri::PhysicalPosition::new(-24000, 100));
        if visible {
            let _ = w.show();
        }
    }
    crate::ext::allow_camera(&w);
    // File paths for drops on the page (the Editor's media bin and timeline).
    crate::editor_media::install_drop_bridge(&w);
    if let Some(state) = app.try_state::<crate::commands::AppState>() {
        crate::shell::apply_scale(&w, state.settings.read().ui_scale);
    }
    if let Some(state) = app.try_state::<crate::commands::AppState>() {
        if state.settings.read().always_on_top {
            let _ = w.set_always_on_top(true);
        }
    }
    mark("window_created");
    Some(w)
}

/// `show_main` would not open the window now: a full-screen app (a game)
/// is in front and the live hub did not ask for it. What kind it is.
pub fn main_blocked() -> Option<crate::frames::FullKind> {
    crate::frames::front().and_then(|f| f.kind).filter(|_| !crate::snip::front_asked())
}

/// Shows (and makes, the first time) the main window.
pub fn show_main(app: &AppHandle) {
    // Never over a game in full screen: it would minimise.
    if let Some(k) = main_blocked() {
        log::info!("[focus] the main window is not opened: a full-screen app is in front ({})", k.name());
        return;
    }
    present_main(app, false);
}

/// The user asked for the window with a click (the tray icon, its menu, a
/// notification): it opens now, where it was, even with a full-screen game in
/// front (user, 2026-12-04: it must never jump to the other monitor).
pub fn show_main_asked(app: &AppHandle) {
    present_main(app, true);
}

fn present_main(app: &AppHandle, asked: bool) {
    CLOSE_WHEN_IDLE.store(false, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("main") {
        crate::webmem::set_low(&w, false);
        if asked && !test_offscreen() {
            crate::shell::bring_to_front_asked(&w);
        } else {
            crate::shell::bring_to_front(&w);
        }
        return;
    }
    // One window, however many calls arrive while it is being made (a tray
    // click, a hotkey and a second launch at once made two main windows).
    if MAKING_MAIN.swap(true, Ordering::SeqCst) {
        return;
    }
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(w) = ensure_main(&h, true) {
            if asked && !test_offscreen() {
                crate::shell::bring_to_front_asked(&w);
            } else {
                crate::shell::bring_to_front(&w);
            }
        }
        MAKING_MAIN.store(false, Ordering::SeqCst);
    });
}

/// The main window is being made by [`show_main`] right now.
static MAKING_MAIN: AtomicBool = AtomicBool::new(false);

// ------------------------------------------------------------ closing to the tray

/// Running jobs in the main window (from the jobs broadcast every window sends).
static MAIN_BUSY: AtomicUsize = AtomicUsize::new(0);
/// The main window went to the tray while a job ran in it: it is hidden and
/// closes when the job ends (unless it is opened again first).
static CLOSE_WHEN_IDLE: AtomicBool = AtomicBool::new(false);
const EVT_JOBS: &str = "lastshot://jobs";

/// What closing the main window does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MainClose {
    /// Lastshot quits ("Closing the window keeps Lastshot in the tray" is off).
    Quit,
    /// Hidden, still loaded ("Keep the window ready", or work running in it).
    Hide,
    /// Closed for real: no window, no WebView, only the tray and the engine.
    Close,
}

pub fn main_close_kind(to_tray: bool, keep_warm: bool, busy: usize) -> MainClose {
    if !to_tray {
        MainClose::Quit
    } else if keep_warm || busy > 0 {
        MainClose::Hide
    } else {
        MainClose::Close
    }
}

/// Follows the jobs of the main window (their promises live in its page, so
/// it must stay until they end), and closes a window that waited for them.
pub fn watch_jobs(app: &AppHandle) {
    use tauri::Listener;
    #[derive(serde::Deserialize)]
    struct Job {
        state: String,
    }
    #[derive(serde::Deserialize)]
    struct Jobs {
        window: String,
        #[serde(default)]
        jobs: Vec<Job>,
    }
    let h = app.clone();
    app.listen_any(EVT_JOBS, move |e| {
        let Ok(p) = serde_json::from_str::<Jobs>(e.payload()) else { return };
        if p.window != crate::shell::MAIN {
            return;
        }
        let n = p.jobs.iter().filter(|j| j.state == "run").count();
        MAIN_BUSY.store(n, Ordering::SeqCst);
        if n == 0 && CLOSE_WHEN_IDLE.swap(false, Ordering::SeqCst) {
            log::info!("[lastshot] the window's last job ended: closing it to the tray now");
            let h = h.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(w) = h.get_webview_window(crate::shell::MAIN) {
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.close();
                    }
                }
            });
        }
    });
}

/// "Hide to tray", the close button, Alt+F4: the main window goes to the
/// tray (see [`on_main_close`] for what that means).
pub fn close_main_to_tray(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(crate::shell::MAIN) {
        let _ = w.close();
    }
}

/// The first time the window goes to the tray, one Windows notification says
/// Lastshot is still running there (the X is not Quit). A marker file in the
/// app data folder remembers it was said.
fn tray_hint_once(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else { return };
    let mark = dir.join("tray-hint-shown");
    if mark.exists() {
        return;
    }
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(&mark, b"1");
    let key = app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().hotkey_save.clone()).filter(|k| !k.is_empty());
    let body = match key {
        Some(k) => format!("It is in the tray, saving your replay: press {k} to keep the last minute. Click the tray icon to open it; Quit is in its menu."),
        None => "It is in the tray, saving your replay. Click the tray icon to open it; Quit is in its menu.".to_string(),
    };
    crate::toast::show_info(app, "Lastshot is still running", &body);
}

/// The main window was asked to close. Returns true when the close must be
/// stopped (the window was hidden instead, or the app quits).
pub fn on_main_close(window: &tauri::Window) -> bool {
    let app = window.app_handle();
    let (to_tray, warm) = app
        .try_state::<crate::commands::AppState>()
        .map(|s| {
            let s = s.settings.read();
            (s.minimize_to_tray, s.keep_window_warm)
        })
        .unwrap_or((true, false));
    // Test copies have no tray: closing their window ends them.
    let to_tray = to_tray && app.tray_by_id(crate::TRAY_ID).is_some();
    let busy = MAIN_BUSY.load(Ordering::SeqCst);
    match main_close_kind(to_tray, warm, busy) {
        MainClose::Quit => {
            // The same question as every other Quit (a recording, the replay, a running job or open project).
            let h = app.clone();
            tauri::async_runtime::spawn(async move { crate::quit_or_ask(&h) });
            true
        }
        MainClose::Hide => {
            tray_hint_once(app);
            if busy > 0 && !warm {
                log::info!("[lastshot] window to the tray with {busy} job(s) running: hidden until they end");
                CLOSE_WHEN_IDLE.store(true, Ordering::SeqCst);
            }
            let _ = window.hide();
            if let Some(w) = app.get_webview_window(window.label()) {
                crate::webmem::set_low(&w, true);
            }
            true
        }
        MainClose::Close => {
            tray_hint_once(app);
            log::info!("[lastshot] window closed to the tray (its WebView is freed)");
            crate::shell::before_close(window);
            false
        }
    }
}

// ------------------------------------------------------------ timings

/// Milliseconds since this process started (from the OS process start time,
/// so loading the exe is counted too).
fn since_start_ms() -> u64 {
    process_age_ms().unwrap_or_else(|| T0.get_or_init(Instant::now).elapsed().as_millis() as u64)
}

#[cfg(windows)]
fn process_age_ms() -> Option<u64> {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::SystemInformation::GetSystemTimeAsFileTime;
    use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    unsafe {
        let (mut c, mut e, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u).ok()?;
        let now = GetSystemTimeAsFileTime();
        let t = |f: FILETIME| ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64;
        Some(t(now).saturating_sub(t(c)) / 10_000)
    }
}

#[cfg(not(windows))]
fn process_age_ms() -> Option<u64> {
    None
}

/// The marks so far, in order (name, ms since the process started).
pub fn marks() -> Vec<(String, u64)> {
    MARKS.lock().clone()
}

/// Records a start-up milestone ("tray", "hotkeys", "buffer", ...).
pub fn mark(name: &str) {
    let ms = since_start_ms();
    let mut m = MARKS.lock();
    if m.iter().any(|(n, _)| n == name) {
        return;
    }
    m.push((name.to_string(), ms));
    log::info!("[lastshot] start-up: {name} at {ms} ms");
    let json = serde_json::json!({
        "autostart": is_autostart(),
        "marks": m.iter().map(|(n, t)| serde_json::json!({ "name": n, "ms": t })).collect::<Vec<_>>(),
    });
    let _ = std::fs::write(crate::paths::app_file("last_startup.json"), json.to_string());
}

// ------------------------------------------------------------ restart

/// Windows starts Lastshot again (in the tray) after an update restart.
/// Not for test copies: they must never come back by themselves.
#[cfg(windows)]
pub fn register_restart() {
    if is_test_instance() {
        return;
    }
    use windows::core::HSTRING;
    use windows::Win32::System::Recovery::{RegisterApplicationRestart, REGISTER_APPLICATION_RESTART_FLAGS};
    let cmd = HSTRING::from(format!("{ARG_AUTOSTART} {ARG_RESTARTED}"));
    let _ = unsafe { RegisterApplicationRestart(&cmd, REGISTER_APPLICATION_RESTART_FLAGS(0)) };
}

#[cfg(not(windows))]
pub fn register_restart() {}

// ------------------------------------------------------------ watchdog

/// Exit codes that mean a crash (not a normal quit or End task).
pub fn is_crash(code: u32) -> bool {
    matches!(
        code,
        0xC000_0005 // access violation
            | 0xC000_0409 // fast fail (Rust abort / panic)
            | 0xC000_00FD // stack overflow
            | 0xC000_0374 // heap corruption
            | 0xC000_001D // illegal instruction
            | 0xC000_0094 // divide by zero
            | 0x8000_0003 // breakpoint
            | 0xC000_0602 // fail fast exception
            | 0xE06D_7363 // unhandled C++ exception
    )
}

/// Wait before starting again after crash number `n` (1-based); `None` =
/// give up.
pub fn backoff(n: u32) -> Option<Duration> {
    match n {
        1 => Some(Duration::from_secs(2)),
        2 => Some(Duration::from_secs(10)),
        3 => Some(Duration::from_secs(30)),
        _ => None,
    }
}

fn crashes_arg() -> u32 {
    let a = args();
    a.iter().position(|x| x == ARG_CRASHES).and_then(|i| a.get(i + 1)).and_then(|v| v.parse().ok()).unwrap_or(0)
}

/// Starts the watchdog for this process (not in debug builds).
#[cfg(windows)]
pub fn spawn_watchdog() {
    if cfg!(debug_assertions) && !is_test_instance() {
        return;
    }
    if std::env::var_os("LASTSHOT_NO_WATCHDOG").is_some() {
        return;
    }
    use std::os::windows::process::CommandExt;
    let Ok(exe) = std::env::current_exe() else { return };
    let pid = std::process::id();
    let _ = std::process::Command::new(exe)
        .args([ARG_WATCHDOG, &pid.to_string(), ARG_CRASHES, &crashes_arg().to_string()])
        // CREATE_NO_WINDOW | DETACHED_PROCESS: no console, never in front.
        .creation_flags(0x0800_0000 | 0x0000_0008)
        .spawn();
}

#[cfg(not(windows))]
pub fn spawn_watchdog() {}

/// When started as the watchdog: wait for Lastshot, start it again if it
/// crashed, then exit. Returns false when this is not a watchdog launch.
#[cfg(windows)]
pub fn run_watchdog_if_asked() -> bool {
    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE};
    let a = args();
    let Some(i) = a.iter().position(|x| x == ARG_WATCHDOG) else { return false };
    let Some(pid) = a.get(i + 1).and_then(|p| p.parse::<u32>().ok()) else { return true };
    let crashes = crashes_arg();
    let started = Instant::now();
    let code = unsafe {
        let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return true };
        let mut code = 0u32;
        let ok = WaitForSingleObject(h, INFINITE) == WAIT_OBJECT_0 && GetExitCodeProcess(h, &mut code).is_ok();
        let _ = CloseHandle(h);
        if !ok {
            return true;
        }
        code
    };
    if !is_crash(code) {
        return true;
    }
    // A long healthy run starts the count again.
    let n = if started.elapsed() > Duration::from_secs(600) { 1 } else { crashes + 1 };
    let Some(wait) = backoff(n) else {
        log::warn!("[lastshot] watchdog: crashed {n} times in a row, not starting again");
        return true;
    };
    std::thread::sleep(wait);
    if let Ok(exe) = std::env::current_exe() {
        let _ = std::process::Command::new(exe).args([ARG_AUTOSTART, ARG_RESTARTED, ARG_CRASHES, &n.to_string()]).spawn();
    }
    true
}

#[cfg(not(windows))]
pub fn run_watchdog_if_asked() -> bool {
    false
}

/// Test copies only: crash on purpose, to test the watchdog.
#[tauri::command]
pub fn crash_for_test() {
    if is_test_instance() {
        std::process::abort();
    }
}

// ------------------------------------------------- starters (Task Scheduler)

/// Name of the backup starter in Task Scheduler.
const TASK_NAME: &str = "Lastshot autostart";

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// The task: at sign-in (after a short delay, so the desktop is up) and when
/// the session is unlocked, start Lastshot in the tray. A task only runs one
/// copy at a time and Lastshot itself is single-instance, so while it runs
/// nothing happens; after a crash, a missing Run entry or a Windows update
/// restart it comes back. No time limit (the default kills a task after 3
/// days), no battery rules, normal priority.
pub fn task_xml(exe: &str, user: &str) -> String {
    let (exe, user) = (xml_escape(exe), xml_escape(user));
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts Lastshot in the tray at sign-in and when the PC is unlocked (backup to the Windows Run entry).</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>{user}</UserId><Delay>PT10S</Delay></LogonTrigger>
    <SessionStateChangeTrigger><Enabled>true</Enabled><StateChange>SessionUnlock</StateChange><UserId>{user}</UserId><Delay>PT3S</Delay></SessionStateChangeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>{exe}</Command><Arguments>{ARG_AUTOSTART}</Arguments></Exec></Actions>
</Task>
"#
    )
}

#[cfg(windows)]
fn schtasks(args: &[&str]) -> Option<std::process::Output> {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("schtasks.exe").args(args).creation_flags(0x0800_0000).output().ok()
}

/// The exe the task starts, when the task exists.
#[cfg(windows)]
pub fn task_exe() -> Option<String> {
    let o = schtasks(&["/Query", "/TN", TASK_NAME, "/XML"])?;
    if !o.status.success() {
        return None;
    }
    // schtasks prints the XML in the console code page, the path is plain text.
    let text = String::from_utf8_lossy(&o.stdout).to_string();
    let a = text.find("<Command>")? + 9;
    let b = text[a..].find("</Command>")? + a;
    Some(text[a..b].replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\""))
}

#[cfg(windows)]
fn create_task(exe: &str) -> bool {
    let user = format!("{}\\{}", std::env::var("USERDOMAIN").unwrap_or_default(), std::env::var("USERNAME").unwrap_or_default());
    if user.len() < 3 {
        return false;
    }
    let xml = task_xml(exe, &user);
    let mut bytes = vec![0xFF, 0xFE];
    for u in xml.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    let file = std::env::temp_dir().join(format!("lastshot-task-{}.xml", std::process::id()));
    if std::fs::write(&file, bytes).is_err() {
        return false;
    }
    let ok = schtasks(&["/Create", "/F", "/TN", TASK_NAME, "/XML", &file.to_string_lossy()]).map(|o| o.status.success()).unwrap_or(false);
    let _ = std::fs::remove_file(&file);
    ok
}

/// Keeps the Task Scheduler starter in step with "Start with Windows": made
/// (or pointed at the current exe, after a move or an update) when it is on,
/// removed when it is off. Never from a test copy. Runs `schtasks`, so call it
/// from a background thread.
#[cfg(windows)]
pub fn sync_task(want: bool) -> bool {
    if is_test_instance() || (cfg!(debug_assertions) && std::env::var_os("LASTSHOT_TASK_IN_DEBUG").is_none()) {
        return false;
    }
    let Ok(exe) = std::env::current_exe() else { return false };
    let exe = exe.to_string_lossy().to_string();
    let now = task_exe();
    if want {
        if now.as_deref().map(|p| p.trim_matches('"').eq_ignore_ascii_case(&exe)) == Some(true) {
            return true;
        }
        let ok = create_task(&exe);
        log::info!("[lastshot] startup task {}", if ok { "written" } else { "could not be written" });
        ok
    } else {
        if now.is_some() {
            let _ = schtasks(&["/Delete", "/F", "/TN", TASK_NAME]);
        }
        true
    }
}

#[cfg(not(windows))]
pub fn sync_task(_want: bool) -> bool {
    false
}

#[cfg(not(windows))]
pub fn task_exe() -> Option<String> {
    None
}

// ------------------------------------------------------------ start history

/// How this run was started.
fn start_kind() -> &'static str {
    if crashes_arg() > 0 {
        "after a crash"
    } else if args().iter().any(|a| a == crate::updater::ARG_UPDATED) {
        "after an update"
    } else if args().iter().any(|a| a == ARG_RESTARTED) {
        "restarted by Windows"
    } else if is_autostart() {
        "at sign-in"
    } else {
        "opened by you"
    }
}

fn flag_file() -> std::path::PathBuf {
    crate::paths::app_file("running.flag")
}

/// Called once at start-up: notes this start (the last 8 are kept) and
/// whether the run before ended without a normal quit.
pub fn record_start() {
    if is_test_instance() {
        return;
    }
    let path = crate::paths::app_file("start_log.json");
    let mut log: Vec<serde_json::Value> = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let unclean = flag_file().exists();
    log.push(serde_json::json!({
        "unix": chrono::Utc::now().timestamp(),
        "kind": start_kind(),
        "previousEndedUnexpectedly": unclean,
    }));
    let n = log.len();
    if n > 8 {
        log.drain(0..n - 8);
    }
    // Whole or not at all: a kill in the middle must not lose the history (and the "unclean" note).
    if let Err(e) = crate::paths::write_atomic(&path, serde_json::Value::Array(log).to_string().as_bytes()) {
        log::warn!("[lastshot] start_log.json not saved: {e}");
    }
    let _ = std::fs::write(flag_file(), b"1");
}

/// A normal quit: the next start knows the run ended on purpose.
pub fn mark_clean_exit() {
    let _ = std::fs::remove_file(flag_file());
}

/// What Settings shows under "Start with Windows".
#[tauri::command]
pub async fn startup_status(app: AppHandle) -> serde_json::Value {
    use tauri_plugin_autostart::ManagerExt;
    let run_key = app.autolaunch().is_enabled().unwrap_or(false);
    let task = tauri::async_runtime::spawn_blocking(task_exe).await.ok().flatten();
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let task_ok = task.as_deref().map(|p| p.trim_matches('"').eq_ignore_ascii_case(&exe)).unwrap_or(false);
    let starts: Vec<serde_json::Value> =
        std::fs::read(crate::paths::app_file("start_log.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    serde_json::json!({
        "runKey": run_key,
        "task": task.is_some(),
        "taskCurrent": task_ok,
        "watchdog": !cfg!(debug_assertions) && std::env::var_os("LASTSHOT_NO_WATCHDOG").is_none(),
        "starts": starts,
        "uptimeSecs": since_start_ms() / 1000,
        "now": chrono::Utc::now().timestamp(),
    })
}

// ------------------------------------------------------------ save sound

/// The save chime (same two tones as the window's) as a WAV, for when Lastshot
/// runs in the tray without its window.
pub fn chime_wav() -> Vec<u8> {
    const RATE: u32 = 44_100;
    let n = (RATE as f32 * 0.25) as usize;
    let mut pcm = Vec::with_capacity(n);
    for i in 0..n {
        let t = i as f32 / RATE as f32;
        let env = |start: f32, peak: f32, end: f32, amp: f32| -> f32 {
            if t < start || t > end {
                0.0
            } else if t < peak {
                amp * (t - start) / (peak - start)
            } else {
                amp * (-(t - peak) / ((end - peak) / 5.0)).exp()
            }
        };
        let tick = if (t * 880.0).fract() < 0.5 { 1.0 } else { -1.0 } * env(0.0, 0.004, 0.07, 0.06);
        let ping = (t * 1318.5 * std::f32::consts::TAU).sin() * env(0.05, 0.06, 0.22, 0.05);
        pcm.push((((tick + ping) * 4.0).clamp(-1.0, 1.0) * i16::MAX as f32) as i16);
    }
    let data_len = (pcm.len() * 2) as u32;
    let mut w = Vec::with_capacity(44 + data_len as usize);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data_len).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes()); // PCM
    w.extend_from_slice(&1u16.to_le_bytes()); // mono
    w.extend_from_slice(&RATE.to_le_bytes());
    w.extend_from_slice(&(RATE * 2).to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&data_len.to_le_bytes());
    for s in pcm {
        w.extend_from_slice(&s.to_le_bytes());
    }
    w
}

/// Plays the save chime when the window (which normally plays it) is not
/// open.
pub fn play_save_sound_if_no_window(app: &AppHandle) {
    if app.get_webview_window("main").is_some() {
        return;
    }
    play_save_sound(app);
}

/// Plays the save chime (if "Sound when a clip is saved" is on), window or
/// not: for a save nothing else confirms (a screenshot from the hub's keys
/// over a game in exclusive full screen, where nothing can be drawn).
pub fn play_save_sound(app: &AppHandle) {
    // Test copies are silent (no sound on the user's PC from a test).
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
        return;
    }
    let on = app.try_state::<crate::commands::AppState>().map(|s| s.settings.read().play_save_sound).unwrap_or(false);
    if !on {
        return;
    }
    // On Lastshot's output at Lastshot's volume (hidden session).
    static WAV: OnceLock<Vec<u8>> = OnceLock::new();
    crate::audio_self::chime(WAV.get_or_init(chime_wav));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_real_crashes_restart() {
        assert!(is_crash(0xC000_0409));
        assert!(is_crash(0xC000_0005));
        assert!(!is_crash(0)); // normal quit
        assert!(!is_crash(1)); // End task
        assert!(!is_crash(0xFFFF_FFFF)); // killed
    }

    #[test]
    fn backs_off_then_gives_up() {
        assert_eq!(backoff(1), Some(Duration::from_secs(2)));
        assert_eq!(backoff(3), Some(Duration::from_secs(30)));
        assert_eq!(backoff(4), None);
    }

    #[test]
    fn task_runs_forever_and_escapes_paths() {
        let x = task_xml(r"C:\Program Files\Last&shot\lastshot.exe", r"PC\me");
        assert!(x.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(x.contains("SessionUnlock") && x.contains("<LogonTrigger>"));
        assert!(x.contains("Last&amp;shot") && x.contains("--autostart"));
    }

    #[test]
    fn chime_is_a_valid_wav() {
        let w = chime_wav();
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(&w[8..16], b"WAVEfmt ");
        let data = u32::from_le_bytes(w[40..44].try_into().unwrap()) as usize;
        assert_eq!(w.len(), 44 + data);
        assert!(w[44..].chunks(2).any(|s| i16::from_le_bytes([s[0], s[1]]).abs() > 1000));
    }
}
