//! The UI watchdog and crash-safe restore (2026-12-06: the welcome note hung
//! the window, ran it out of memory, and every start restored the same tab).
//!
//! The page cannot watch itself while it is hung, so this side does:
//! - every window's page sends a beat each second (`ui_beat`: which tab
//!   shows, its JS heap). A shown window whose beats stop for [`HANG_SECS`],
//!   or a WebView2 renderer past its memory cap or growing without end, is
//!   an incident: the tab that showed is written down as held (persisted
//!   first), the renderer is ended and the window reloads. The page comes
//!   back with that tab as a card ("This tab stopped responding": Reload,
//!   Close, Copy diagnostics), never loading it on its own.
//! - a renderer that dies by itself (out of memory) is reloaded the same way
//!   (WebView2's ProcessFailed), instead of a dead window.
//! - `ui-run.json` says whether the last run ended cleanly. After an unclean
//!   end (crash, kill, power cut, a hang the user ended) the tabs that showed
//!   come back held; after [`SAFE_AFTER`] failed starts in a row (ended
//!   before the start was healthy) the page opens Home only and says why.
//!
//! Memory is per renderer (all tabs of a window share one page); the blame
//! goes to the tab that showed in the window with the biggest heap.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// A shown window that sends no beat for this long is hung.
pub const HANG_SECS: u64 = 6;
/// A start counts as healthy after this long without a hang.
pub const HEALTHY_SECS: u64 = 20;
/// Failed starts in a row before Lastshot opens Home only.
pub const SAFE_AFTER: u32 = 2;
/// At most this many held tabs are remembered.
const HELD_MAX: usize = 32;

/// A tab that must not load until the user asks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Held {
    pub tab: String,
    pub address: String,
    /// "hang", "memory", "crash", "unclean", "error", "slow".
    pub why: String,
    pub detail: String,
    /// Unix seconds.
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Showing {
    pub tab: String,
    pub address: String,
}

/// What `ui-run.json` keeps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RunState {
    /// True from start until a normal quit.
    pub running: bool,
    /// This start got past [`HEALTHY_SECS`] without a hang.
    pub healthy: bool,
    pub failed_starts: u32,
    pub started: i64,
    /// The tab each window showed last (window label -> tab).
    pub showing: BTreeMap<String, Showing>,
    pub held: Vec<Held>,
}

/// What the page gets at start (and after a reload).
#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StartInfo {
    /// The run before ended without a normal quit.
    pub unclean: bool,
    pub failed_starts: u32,
    /// Open Home only (after [`SAFE_AFTER`] failed starts in a row).
    pub safe_mode: bool,
}

/// The state for a new start. `prev`: the file's state; `readable`: false when
/// the file was there but could not be read (cut off by a power cut).
pub fn begin(prev: Option<RunState>, readable: bool, now: i64) -> (RunState, StartInfo) {
    let p = prev.unwrap_or_default();
    let unclean = !readable || p.running;
    let failed_starts = if !p.running { 0 } else if p.healthy { 0 } else { p.failed_starts.saturating_add(1) };
    let mut held = p.held.clone();
    if unclean {
        // The tabs that showed when it ended come back unloaded.
        for s in p.showing.values() {
            if !s.tab.is_empty() && !held.iter().any(|h| h.tab == s.tab) {
                held.push(Held { tab: s.tab.clone(), address: s.address.clone(), why: "unclean".into(), detail: String::new(), at: now });
            }
        }
    }
    let state = RunState { running: true, healthy: false, failed_starts, started: now, showing: p.showing, held };
    let mut state = state;
    trim(&mut state.held);
    let info = StartInfo { unclean, failed_starts, safe_mode: failed_starts >= SAFE_AFTER };
    (state, info)
}

fn trim(held: &mut Vec<Held>) {
    if held.len() > HELD_MAX {
        let cut = held.len() - HELD_MAX;
        held.drain(..cut);
    }
}

impl RunState {
    pub fn mark_healthy(&mut self) {
        self.healthy = true;
        self.failed_starts = 0;
    }
    pub fn clean_exit(&mut self) {
        self.running = false;
    }
    /// Holds a tab (a newer reason replaces an older one for the same tab).
    pub fn hold(&mut self, h: Held) {
        self.held.retain(|x| x.tab != h.tab);
        self.held.push(h);
        trim(&mut self.held);
    }
    pub fn release(&mut self, tab: &str) -> bool {
        let n = self.held.len();
        self.held.retain(|x| x.tab != tab);
        n != self.held.len()
    }
    /// Returns true when it changed (worth saving).
    pub fn set_showing(&mut self, label: &str, tab: &str, address: &str) -> bool {
        let s = Showing { tab: tab.into(), address: address.into() };
        if self.showing.get(label) == Some(&s) {
            return false;
        }
        self.showing.insert(label.into(), s);
        true
    }
}

// ------------------------------------------------------------ memory rule

/// The renderer memory cap: a quarter of RAM, between 1.5 and 4 GB.
pub fn mem_cap(total_ram: u64) -> u64 {
    const GB: u64 = 1 << 30;
    (total_ram / 4).clamp(3 * GB / 2, 4 * GB)
}

/// Over the cap, or above 1 GB and growing more than 150 MB/s for the last
/// 4 s (samples: seconds since start, bytes; oldest first).
pub fn mem_verdict(samples: &[(f64, u64)], cap: u64) -> Option<String> {
    let &(t1, b1) = samples.last()?;
    if b1 >= cap {
        return Some(format!("its window used {} MB (the cap is {} MB)", b1 >> 20, cap >> 20));
    }
    if b1 > 1 << 30 {
        if let Some(&(t0, b0)) = samples.iter().rev().find(|(t, _)| t1 - t >= 4.0) {
            let rate = (b1 as f64 - b0 as f64) / (t1 - t0).max(0.001);
            if rate > 150.0 * (1u64 << 20) as f64 {
                return Some(format!("its window's memory grew {} MB/s to {} MB", (rate as u64) >> 20, b1 >> 20));
            }
        }
    }
    None
}

// ------------------------------------------------------------ live state

struct Beat {
    at: Instant,
    tab: String,
    address: String,
    heap: u64,
    /// No hang verdict before this (just shown, just loaded, after a sleep).
    grace: Instant,
    beaten: bool,
}

static STATE: Mutex<Option<RunState>> = Mutex::new(None);
static INFO: Mutex<Option<StartInfo>> = Mutex::new(None);
static BEATS: Mutex<BTreeMap<String, Beat>> = Mutex::new(BTreeMap::new());
/// Beats are not judged until then (a print dialog blocks the page).
static PAUSED: Mutex<Option<Instant>> = Mutex::new(None);
/// When we last ended the renderers ourselves (their ProcessFailed only reloads).
static KILLED: Mutex<Option<Instant>> = Mutex::new(None);
static INCIDENTS: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn file() -> std::path::PathBuf {
    crate::paths::app_file("ui-run.json")
}

fn now_unix() -> i64 {
    chrono::Utc::now().timestamp()
}

fn save(s: &RunState) {
    if let Ok(j) = serde_json::to_vec(s) {
        if let Err(e) = crate::paths::write_atomic(&file(), &j) {
            log::warn!("[lastshot] ui-run.json not saved: {e}");
        }
    }
}

fn with_state<T>(f: impl FnOnce(&mut RunState) -> T, persist: bool) -> T {
    let mut g = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let s = g.get_or_insert_with(RunState::default);
    let r = f(s);
    if persist {
        save(s);
    }
    r
}

/// Once at start-up, before any window: reads the last run, writes this one.
pub fn start_up() {
    let path = file();
    let (prev, readable) = match std::fs::read(&path) {
        Ok(b) => match serde_json::from_slice::<RunState>(&b) {
            Ok(s) => (Some(s), true),
            Err(_) => (None, false),
        },
        Err(_) => (None, true),
    };
    let (state, info) = begin(prev, readable, now_unix());
    if info.unclean {
        log::warn!("[lastshot] ui guard: the last run did not end normally ({} failed start(s) in a row)", info.failed_starts);
    }
    save(&state);
    *STATE.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
    *INFO.lock().unwrap_or_else(|e| e.into_inner()) = Some(info);
}

/// A normal quit.
pub fn mark_clean_exit() {
    with_state(|s| s.clean_exit(), true);
}

fn incident(line: String) {
    log::warn!("[lastshot] ui guard: {line}");
    let mut v = INCIDENTS.lock().unwrap_or_else(|e| e.into_inner());
    v.push(format!("{} {line}", chrono::Local::now().format("%H:%M:%S")));
    let n = v.len();
    if n > 20 {
        v.drain(..n - 20);
    }
}

/// A page started loading in a shell window: it must beat soon.
pub fn page_loading(label: &str) {
    if !crate::shell::is_shell_label(label) {
        return;
    }
    let now = Instant::now();
    let mut b = BEATS.lock().unwrap_or_else(|e| e.into_inner());
    let e = b.entry(label.to_string()).or_insert(Beat { at: now, tab: String::new(), address: String::new(), heap: 0, grace: now, beaten: false });
    e.at = now;
    // The first beat may take a while on a cold start (the bundle loads).
    e.grace = now + Duration::from_secs(10);
}

// ------------------------------------------------------------ commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardInfo {
    #[serde(flatten)]
    start: StartInfo,
    held: Vec<Held>,
    incidents: Vec<String>,
    hang_secs: u64,
    mem_cap_mb: u64,
}

#[tauri::command]
pub fn ui_guard_info() -> GuardInfo {
    let start = INFO.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_default();
    let held = with_state(|s| s.held.clone(), false);
    GuardInfo { start, held, incidents: INCIDENTS.lock().unwrap_or_else(|e| e.into_inner()).clone(), hang_secs: HANG_SECS, mem_cap_mb: mem_cap(total_ram()) >> 20 }
}

#[tauri::command]
pub fn ui_beat(window: tauri::Window, tab: String, address: String, heap: f64) {
    let label = window.label().to_string();
    let now = Instant::now();
    {
        let mut b = BEATS.lock().unwrap_or_else(|e| e.into_inner());
        let e = b.entry(label.clone()).or_insert(Beat { at: now, tab: String::new(), address: String::new(), heap: 0, grace: now, beaten: false });
        e.at = now;
        e.heap = heap.max(0.0) as u64;
        e.beaten = true;
        e.tab = tab.clone();
        e.address = address.clone();
    }
    if !tab.is_empty() {
        let mut g = STATE.lock().unwrap_or_else(|e| e.into_inner());
        let s = g.get_or_insert_with(RunState::default);
        if s.set_showing(&label, &tab, &address) {
            save(s);
        }
    }
}

#[tauri::command]
pub fn ui_guard_hold(tab: String, address: String, why: String, detail: String) {
    with_state(|s| s.hold(Held { tab, address, why, detail, at: now_unix() }), true);
}

#[tauri::command]
pub fn ui_guard_release(tab: String) {
    with_state(|s| s.release(&tab), true);
}

/// The page is about to block itself on purpose (a print dialog): no hang verdict for `secs`.
#[tauri::command]
pub fn ui_guard_pause(secs: u64) {
    *PAUSED.lock().unwrap_or_else(|e| e.into_inner()) = if secs == 0 { None } else { Some(Instant::now() + Duration::from_secs(secs.min(1800))) };
    if secs == 0 {
        let now = Instant::now();
        for b in BEATS.lock().unwrap_or_else(|e| e.into_inner()).values_mut() {
            b.grace = now + Duration::from_secs(HANG_SECS);
        }
    }
}

// ------------------------------------------------------------ the watcher

fn total_ram() -> u64 {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        if GlobalMemoryStatusEx(&mut m).is_ok() {
            return m.ullTotalPhys;
        }
    }
    16 << 30
}

/// The private bytes of a process (0 when it cannot be read).
#[cfg(windows)]
fn private_bytes(pid: u32) -> u64 {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return 0 };
        let mut pmc = PROCESS_MEMORY_COUNTERS_EX::default();
        let ok = GetProcessMemoryInfo(h, &mut pmc as *mut _ as *mut PROCESS_MEMORY_COUNTERS, std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32).is_ok();
        let _ = CloseHandle(h);
        if ok {
            pmc.PrivateUsage as u64
        } else {
            0
        }
    }
}

/// The renderer processes of the app's WebView2 (asked on the main thread).
static RENDERERS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

#[cfg(windows)]
fn ask_renderers<R: tauri::Runtime>(w: &tauri::WebviewWindow<R>, kill: bool) {
    let _ = w.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment8, ICoreWebView2_2, COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_RENDERER};
        use windows_core_061::Interface;
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let Ok(env) = core.cast::<ICoreWebView2_2>().and_then(|c| c.Environment()).and_then(|e| e.cast::<ICoreWebView2Environment8>()) else { return };
        let Ok(list) = env.GetProcessInfos() else { return };
        let mut n = 0u32;
        let _ = list.Count(&mut n);
        let mut pids = Vec::new();
        for i in 0..n {
            let Ok(p) = list.GetValueAtIndex(i) else { continue };
            let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
            let mut pid = 0i32;
            if p.Kind(&mut kind).is_ok() && kind == COREWEBVIEW2_PROCESS_KIND_RENDERER && p.ProcessId(&mut pid).is_ok() && pid > 0 {
                pids.push(pid as u32);
            }
        }
        if kill {
            *KILLED.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
            for pid in &pids {
                end_process(*pid);
            }
        }
        *RENDERERS.lock().unwrap_or_else(|e| e.into_inner()) = pids;
    });
}

#[cfg(windows)]
fn end_process(pid: u32) {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    unsafe {
        if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, pid) {
            let _ = TerminateProcess(h, 1);
            let _ = CloseHandle(h);
        }
    }
}

/// Every webview: a renderer that dies (out of memory, or ended by the
/// watcher) reloads the page instead of leaving a dead window.
pub fn attach<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    #[cfg(windows)]
    {
        let label = webview.label().to_string();
        let _ = webview.with_webview(move |wv| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
            };
            use webview2_com::ProcessFailedEventHandler;
            use windows_core_061::Interface;
            static ATTACHED: Mutex<Vec<usize>> = Mutex::new(Vec::new());
            let Ok(core) = wv.controller().CoreWebView2() else { return };
            let key = core.as_raw() as usize;
            {
                let mut a = ATTACHED.lock().unwrap_or_else(|e| e.into_inner());
                if a.contains(&key) {
                    return;
                }
                a.push(key);
            }
            let label = label.clone();
            let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                if let Some(a) = args {
                    let _ = a.ProcessFailedKind(&mut kind);
                }
                if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                    let ours = KILLED.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|t| t.elapsed() < Duration::from_secs(10));
                    if !ours {
                        // It died by itself (out of memory): hold the tab it showed.
                        hold_showing(&label, "crash", "its window's page stopped (often: out of memory)");
                    }
                    if let Some(s) = sender {
                        let _ = s.Reload();
                    }
                    page_loading(&label);
                } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
                    // WebView2 saw it ignore input: judge it now, not in a few seconds.
                    let mut b = BEATS.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(e) = b.get_mut(&label) {
                        e.grace = Instant::now();
                    }
                }
                Ok(())
            }));
            let mut token = 0i64;
            let _ = core.add_ProcessFailed(&handler, &mut token);
        });
    }
    #[cfg(not(windows))]
    let _ = webview;
}

/// Holds the tab a window showed last (from its beats, else the saved state).
fn hold_showing(label: &str, why: &str, detail: &str) -> Option<Held> {
    let (tab, address) = {
        let b = BEATS.lock().unwrap_or_else(|e| e.into_inner());
        b.get(label).map(|x| (x.tab.clone(), x.address.clone())).unwrap_or_default()
    };
    let (tab, address) = if tab.is_empty() {
        with_state(|s| s.showing.get(label).map(|x| (x.tab.clone(), x.address.clone())).unwrap_or_default(), false)
    } else {
        (tab, address)
    };
    if tab.is_empty() {
        incident(format!("{label}: {why} ({detail}), no tab known"));
        return None;
    }
    let h = Held { tab: tab.clone(), address: address.clone(), why: why.into(), detail: detail.into(), at: now_unix() };
    with_state(|s| s.hold(h.clone()), true);
    incident(format!("{label}: tab {tab} ({address}) held: {why}, {detail}"));
    Some(h)
}

/// Starts the watcher thread (once, at setup).
pub fn spawn<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    std::thread::Builder::new()
        .name("ui-guard".into())
        .spawn(move || watch(app))
        .ok();
}

fn watch<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    use tauri::{Emitter, Manager};
    let started = Instant::now();
    let cap = mem_cap(total_ram());
    let mut last_tick = Instant::now();
    let mut mem: Vec<(f64, u64)> = Vec::new();
    let mut asked_unload: Option<Instant> = None;
    let mut acted: Option<Instant> = None;
    let mut tick: u64 = 0;
    loop {
        std::thread::sleep(Duration::from_millis(1000));
        tick += 1;
        let now = Instant::now();
        // A sleep or a debugger stopped this thread too: start the clocks again.
        let slept = now.duration_since(last_tick) > Duration::from_secs(4);
        last_tick = now;
        let paused = PAUSED.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|t| now < t);
        let recent_act = acted.is_some_and(|t| now.duration_since(t) < Duration::from_secs(15));

        // Hangs: a shown window whose page stopped beating.
        let mut hung: Option<(String, u64)> = None;
        {
            // Which windows are there and shown, asked with BEATS let go: is_visible and is_minimized wait for the UI
            // thread, and the UI thread takes BEATS in ui_beat (a sync command). Asking them under the lock froze the
            // whole app now and then (2026-12-06: the UI thread in ui_beat waiting for BEATS, this thread holding it in
            // is_visible waiting for the UI thread; stacks in progress\handoff-fix-viewer-prerender.md).
            let labels: Vec<String> = BEATS.lock().unwrap_or_else(|e| e.into_inner()).keys().cloned().collect();
            let mut seen: BTreeMap<String, Option<bool>> = BTreeMap::new();
            for label in labels {
                let shown = app.get_webview_window(&label).map(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
                seen.insert(label, shown);
            }
            let mut beats = BEATS.lock().unwrap_or_else(|e| e.into_inner());
            // A window that closed goes; one that beat for the first time since the look is judged next second.
            beats.retain(|label, _| !matches!(seen.get(label), Some(None)));
            for (label, b) in beats.iter_mut() {
                let Some(&Some(shown)) = seen.get(label) else { continue };
                if slept || paused || !shown {
                    // Hidden pages are throttled by WebView2; judge them only once shown again.
                    b.grace = now + Duration::from_secs(HANG_SECS);
                    continue;
                }
                if now < b.grace || (!b.beaten && !crate::shell::is_shell_label(label)) {
                    continue;
                }
                let quiet = now.duration_since(b.at);
                if quiet >= Duration::from_secs(HANG_SECS) && hung.is_none() {
                    hung = Some((label.clone(), quiet.as_secs()));
                }
            }
        }
        if let Some((label, secs)) = hung {
            if !recent_act {
                let why = format!("the window did not answer for {secs} s");
                hold_showing(&label, "hang", &why);
                if let Some(w) = app.get_webview_window(&label) {
                    #[cfg(windows)]
                    ask_renderers(&w, true);
                    let _ = w;
                }
                acted = Some(now);
                page_loading(&label);
            }
        }

        // Healthy start: no hang in the first seconds.
        if started.elapsed() >= Duration::from_secs(HEALTHY_SECS) && acted.is_none() {
            let stale = BEATS.lock().unwrap_or_else(|e| e.into_inner()).values().any(|b| now >= b.grace && now.duration_since(b.at) >= Duration::from_secs(3));
            let need = with_state(|s| !s.healthy, false);
            if need && !stale {
                with_state(|s| s.mark_healthy(), true);
            }
        }

        // Memory, every other second.
        #[cfg(windows)]
        if tick % 2 == 0 {
            if let Some(w) = app.webview_windows().values().next().cloned() {
                ask_renderers(&w, false);
            }
            let pids = RENDERERS.lock().unwrap_or_else(|e| e.into_inner()).clone();
            // The biggest renderer (the cap is per renderer: one per page or site).
            let top: u64 = pids.iter().map(|p| private_bytes(*p)).max().unwrap_or(0);
            let t = started.elapsed().as_secs_f64();
            mem.push((t, top));
            mem.retain(|(x, _)| t - x <= 20.0);
            if let Some(why) = mem_verdict(&mem, cap) {
                // The window with the biggest heap is the one to blame.
                let label = BEATS.lock().unwrap_or_else(|e| e.into_inner()).iter().max_by_key(|(_, b)| b.heap).map(|(l, _)| l.clone());
                match asked_unload {
                    // First ask the page to unload that tab itself (it may still answer).
                    None => {
                        asked_unload = Some(now);
                        if let Some(l) = &label {
                            incident(format!("{l}: memory, asking the page to unload its tab ({why})"));
                            let _ = app.emit_to(l.as_str(), "ui-guard://unload", why.clone());
                        }
                    }
                    Some(t0) if now.duration_since(t0) >= Duration::from_secs(4) && !recent_act => {
                        if let Some(l) = label {
                            hold_showing(&l, "memory", &why);
                            if let Some(w) = app.get_webview_window(&l) {
                                ask_renderers(&w, true);
                            }
                            page_loading(&l);
                        }
                        acted = Some(now);
                        asked_unload = None;
                        mem.clear();
                    }
                    _ => {}
                }
            } else {
                asked_unload = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn showing(tab: &str, address: &str) -> BTreeMap<String, Showing> {
        let mut m = BTreeMap::new();
        m.insert("main".to_string(), Showing { tab: tab.into(), address: address.into() });
        m
    }
    const NOTE: &str = "lastshot://notes/Welcome%20to%20Lastshot%20Notes";

    #[test]
    fn first_start_ever_is_clean() {
        let (s, i) = begin(None, true, 100);
        assert!(!i.unclean && !i.safe_mode && i.failed_starts == 0);
        assert!(s.running && !s.healthy && s.held.is_empty());
    }

    #[test]
    fn clean_quit_then_start_holds_nothing() {
        let (mut s, _) = begin(None, true, 1);
        s.set_showing("main", "t4", NOTE);
        s.mark_healthy();
        s.clean_exit();
        let (s2, i) = begin(Some(s), true, 2);
        assert!(!i.unclean && !i.safe_mode);
        assert!(s2.held.is_empty());
    }

    #[test]
    fn unclean_exit_reopens_the_shown_tab_unloaded() {
        // The crash-loop layout: t4 (the welcome note) showed when it froze and was killed.
        let prev = RunState { running: true, healthy: false, failed_starts: 0, started: 1, showing: showing("t4", NOTE), held: vec![] };
        let (s, i) = begin(Some(prev), true, 50);
        assert!(i.unclean);
        assert_eq!(i.failed_starts, 1);
        assert!(!i.safe_mode);
        assert_eq!(s.held.len(), 1);
        assert_eq!(s.held[0].tab, "t4");
        assert_eq!(s.held[0].why, "unclean");
        assert_eq!(s.held[0].address, NOTE);
    }

    #[test]
    fn two_failed_starts_in_a_row_open_home_only() {
        let prev = RunState { running: true, healthy: false, failed_starts: 0, showing: showing("t4", NOTE), ..Default::default() };
        let (s1, i1) = begin(Some(prev), true, 10); // 1st failed start (the run before hung at start)
        assert!(!i1.safe_mode);
        // This start dies too before it is healthy (killed, power cut).
        let (s2, i2) = begin(Some(s1), true, 20);
        assert_eq!(i2.failed_starts, 2);
        assert!(i2.safe_mode);
        // Still held, still one entry for t4.
        assert_eq!(s2.held.iter().filter(|h| h.tab == "t4").count(), 1);
        // A healthy start then clears the count; the hold stays until the user loads or closes the tab.
        let mut s3 = s2;
        s3.mark_healthy();
        let (s4, i4) = begin(Some(s3), true, 30); // crashed later, after a healthy start
        assert!(i4.unclean && !i4.safe_mode && i4.failed_starts == 0);
        assert!(s4.held.iter().any(|h| h.tab == "t4"));
    }

    #[test]
    fn a_hang_hold_keeps_its_reason_over_unclean() {
        let mut s = RunState { running: true, showing: showing("t4", NOTE), ..Default::default() };
        s.hold(Held { tab: "t4".into(), address: NOTE.into(), why: "hang".into(), detail: "6 s".into(), at: 5 });
        let (s2, _) = begin(Some(s), true, 9);
        assert_eq!(s2.held.len(), 1);
        assert_eq!(s2.held[0].why, "hang");
    }

    #[test]
    fn release_and_cap() {
        let mut s = RunState::default();
        for i in 0..40 {
            s.hold(Held { tab: format!("t{i}"), ..Default::default() });
        }
        assert_eq!(s.held.len(), HELD_MAX);
        assert!(s.release("t39"));
        assert!(!s.release("t39"));
    }

    #[test]
    fn a_cut_off_file_counts_as_unclean_without_counting_a_failed_start() {
        let (_, i) = begin(None, false, 1);
        assert!(i.unclean && !i.safe_mode && i.failed_starts == 0);
    }

    #[test]
    fn two_windows_each_hold_their_tab() {
        let mut m = showing("t4", NOTE);
        m.insert("shell-2".into(), Showing { tab: "t9".into(), address: "lastshot://audio".into() });
        let prev = RunState { running: true, healthy: true, showing: m, ..Default::default() };
        let (s, i) = begin(Some(prev), true, 3);
        assert!(i.unclean && i.failed_starts == 0);
        let tabs: Vec<_> = s.held.iter().map(|h| h.tab.as_str()).collect();
        assert_eq!(tabs, vec!["t4", "t9"]);
    }

    #[test]
    fn state_file_round_trips() {
        let s = RunState { running: true, healthy: true, failed_starts: 1, started: 7, showing: showing("t4", NOTE), held: vec![Held { tab: "t4".into(), ..Default::default() }] };
        let j = serde_json::to_string(&s).unwrap();
        assert_eq!(serde_json::from_str::<RunState>(&j).unwrap(), s);
        assert!(serde_json::from_str::<RunState>(&j[..j.len() / 2]).is_err());
    }

    #[test]
    fn memory_rule() {
        const MB: u64 = 1 << 20;
        let cap = mem_cap(16 << 30);
        assert_eq!(cap, 4 << 30);
        assert_eq!(mem_cap(4 << 30), 3 << 29);
        // The welcome note before the fix: 74 MB -> 1.1 GB -> 2.9 GB -> 3.9 GB in 6 s.
        let runaway = [(0.0, 74 * MB), (2.0, 1132 * MB), (4.0, 2954 * MB), (6.0, 3909 * MB)];
        assert!(mem_verdict(&runaway[..3], cap).is_some(), "caught at 4 s, before the cap");
        // A big but steady page is fine; a steady climb under 1 GB is fine.
        let steady = [(0.0, 1500 * MB), (2.0, 1510 * MB), (4.0, 1505 * MB), (6.0, 1520 * MB)];
        assert!(mem_verdict(&steady, cap).is_none());
        assert!(mem_verdict(&[(0.0, 200 * MB), (4.0, 900 * MB)], cap).is_none());
        assert!(mem_verdict(&[(0.0, cap)], cap).is_some());
        assert!(mem_verdict(&[], cap).is_none());
    }
}
