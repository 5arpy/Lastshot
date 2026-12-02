//! Performance numbers on demand (Batch PF0). Off unless `LASTSHOT_PERF_LOG=1`
//! is in the environment: then one thread wakes every 10 s and appends one
//! line to `<app data>\perf.log` (the file a user can send after a play
//! session). Off, nothing starts and the hooks below return at once, so the
//! feature costs nothing.
//!
//! One line = the process tree (Lastshot plus every child it started:
//! WebView2, ffmpeg, ...): CPU ms and percent over the interval, working set,
//! private bytes, handles, threads, WebView2 child count; the replay's
//! dropped frames, ring MB, encode and submit wait ms; the last save's times;
//! and any named counters other code set with [`set_extra`].
//! The start-up marks are written once, as the first lines.
//!
//! Each sample also logs `self_ms`, what the sampler itself spent, so the
//! 0.1% CPU budget (10 ms per 10 s) is visible in the file.
//!
//! Hooks other code plugs into (all no-ops while off):
//! - [`note_save`]: a Save finished (total, mux and sync ms).
//! - [`set_extra`]: any named counter, appended to every line as `name=value`.
//!   The R2R3 recorder counters (rebuilds per cause, encoder opens, ring bytes,
//!   dropped frames) plug in here: call `perf::set_extra("rebuild_<cause>", n)`
//!   where the counter changes, or from a tick that already exists.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

/// Seconds between two lines.
pub const INTERVAL_SECS: u64 = 10;
/// The file stops growing here (about 8 days of lines); the next start begins a new one.
const CAP_BYTES: u64 = 2 * 1024 * 1024;
/// `u64::MAX` = not measured.
const NONE: u64 = u64::MAX;

static ENABLED: OnceLock<bool> = OnceLock::new();
static EXTRAS: Mutex<BTreeMap<&'static str, u64>> = Mutex::new(BTreeMap::new());
static SAVE_TOTAL_MS: AtomicU64 = AtomicU64::new(NONE);
static SAVE_MUX_MS: AtomicU64 = AtomicU64::new(NONE);
static SAVE_SYNC_MS: AtomicU64 = AtomicU64::new(NONE);
static SAVE_COUNT: AtomicU64 = AtomicU64::new(0);

/// True when `LASTSHOT_PERF_LOG` is set to anything but empty, `0` or `false`.
pub fn enabled() -> bool {
    *ENABLED.get_or_init(|| {
        std::env::var("LASTSHOT_PERF_LOG").map(|v| !matches!(v.trim(), "" | "0" | "false")).unwrap_or(false)
    })
}

/// A Save finished. `mux_ms` and `sync_ms` are `None` where the caller does not
/// have them yet (the file write's mux and the flush-to-disk times live inside
/// the recorder; the R2R3 work can pass them).
pub fn note_save(total_ms: f32, mux_ms: Option<f32>, sync_ms: Option<f32>) {
    if !enabled() {
        return;
    }
    let ms = |v: f32| v.max(0.0).round() as u64;
    SAVE_TOTAL_MS.store(ms(total_ms), Ordering::Relaxed);
    SAVE_MUX_MS.store(mux_ms.map(ms).unwrap_or(NONE), Ordering::Relaxed);
    SAVE_SYNC_MS.store(sync_ms.map(ms).unwrap_or(NONE), Ordering::Relaxed);
    SAVE_COUNT.fetch_add(1, Ordering::Relaxed);
}

/// A named counter that is written on every line. The hook for counters that
/// live in other files (rebuilds per cause, encoder opens, ...).
pub fn set_extra(name: &'static str, value: u64) {
    if !enabled() {
        return;
    }
    EXTRAS.lock().insert(name, value);
}

/// One process of the snapshot.
#[derive(Clone, Debug, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub parent: u32,
    pub threads: u32,
    pub exe: String,
}

/// `root` and every process below it (children, grandchildren), in snapshot
/// order. A parent id can be reused by Windows, so a candidate counts only if
/// it is not an ancestor loop (guarded by the visited set).
pub fn tree_of(all: &[Proc], root: u32) -> Vec<Proc> {
    let mut keep: Vec<u32> = vec![root];
    let mut grew = true;
    while grew {
        grew = false;
        for p in all {
            if !keep.contains(&p.pid) && keep.contains(&p.parent) && p.pid != p.parent {
                keep.push(p.pid);
                grew = true;
            }
        }
    }
    all.iter().filter(|p| keep.contains(&p.pid)).cloned().collect()
}

/// What one process reports.
#[derive(Clone, Copy, Default, Debug)]
pub struct Usage {
    pub cpu_ms: u64,
    pub working_set: u64,
    pub private: u64,
    pub handles: u32,
}

/// The tree's totals.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Totals {
    pub procs: u32,
    pub webview: u32,
    pub threads: u32,
    pub handles: u64,
    pub cpu_ms: u64,
    pub working_set: u64,
    pub private: u64,
}

pub fn totals(tree: &[(Proc, Usage)]) -> Totals {
    let mut t = Totals::default();
    for (p, u) in tree {
        t.procs += 1;
        if p.exe.eq_ignore_ascii_case("msedgewebview2.exe") {
            t.webview += 1;
        }
        t.threads += p.threads;
        t.handles += u.handles as u64;
        t.cpu_ms += u.cpu_ms;
        t.working_set += u.working_set;
        t.private += u.private;
    }
    t
}

/// What the replay engine reports (a copy of the few fields the line needs).
#[derive(Clone, Copy, Default, Debug)]
pub struct Replay {
    pub running: bool,
    pub dropped: u64,
    pub ring_bytes: u64,
    pub encode_ms: f32,
    pub submit_ms: f32,
}

fn mb(b: u64) -> String {
    format!("{:.1}", b as f64 / 1_048_576.0)
}

fn opt(v: u64) -> String {
    if v == NONE {
        "-".into()
    } else {
        v.to_string()
    }
}

/// The text of one line (no time stamp, no newline). `cpu_pct` is of one core
/// over the interval; `prev` is the previous totals (None on the first line).
pub fn format_line(
    up_secs: u64,
    t: &Totals,
    prev: Option<(&Totals, f64)>,
    r: &Replay,
    save: (u64, u64, u64, u64),
    extras: &BTreeMap<&'static str, u64>,
    self_ms: f64,
) -> String {
    let pct = prev
        .map(|(p, secs)| if secs > 0.0 { t.cpu_ms.saturating_sub(p.cpu_ms) as f64 / (secs * 10.0) } else { 0.0 })
        .map(|v| format!("{v:.2}"))
        .unwrap_or_else(|| "-".into());
    let mut s = format!(
        "up_s={up_secs} cpu_ms={} cpu_pct={pct} ws_mb={} private_mb={} handles={} threads={} procs={} webview2={}",
        t.cpu_ms,
        mb(t.working_set),
        mb(t.private),
        t.handles,
        t.threads,
        t.procs,
        t.webview
    );
    if r.running {
        s += &format!(" dropped={} ring_mb={} enc_ms={:.2} submit_ms={:.2}", r.dropped, mb(r.ring_bytes), r.encode_ms, r.submit_ms);
    } else {
        s += " replay=off";
    }
    let (n, total, mux, sync) = save;
    s += &format!(" saves={n} save_ms={} mux_ms={} sync_ms={}", opt(total), opt(mux), opt(sync));
    for (k, v) in extras {
        s += &format!(" {k}={v}");
    }
    s += &format!(" self_ms={self_ms:.2}");
    s
}

// ---------------------------------------------------------------- Windows

#[cfg(windows)]
mod sys {
    use super::{Proc, Usage};
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::{
        GetCurrentProcessId, GetCurrentThread, GetProcessHandleCount, GetProcessTimes, OpenProcess, SetThreadPriority, PROCESS_QUERY_INFORMATION,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ, THREAD_PRIORITY_LOWEST,
    };

    pub fn own_pid() -> u32 {
        unsafe { GetCurrentProcessId() }
    }

    pub fn lower_priority() {
        unsafe {
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_LOWEST);
        }
    }

    pub fn snapshot() -> Vec<Proc> {
        let mut out = Vec::new();
        unsafe {
            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
                return out;
            };
            let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            if Process32FirstW(snap, &mut e).is_ok() {
                loop {
                    let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                    out.push(Proc {
                        pid: e.th32ProcessID,
                        parent: e.th32ParentProcessID,
                        threads: e.cntThreads,
                        exe: String::from_utf16_lossy(&e.szExeFile[..n]),
                    });
                    if Process32NextW(snap, &mut e).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
        }
        out
    }

    fn ft(f: FILETIME) -> u64 {
        ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64
    }

    fn memory(h: HANDLE) -> Option<(u64, u64)> {
        unsafe {
            let mut pmc = PROCESS_MEMORY_COUNTERS_EX::default();
            let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            pmc.cb = size;
            GetProcessMemoryInfo(h, &mut pmc as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS, size).ok()?;
            Some((pmc.WorkingSetSize as u64, pmc.PrivateUsage as u64))
        }
    }

    pub fn usage(pid: u32) -> Option<Usage> {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut u = Usage::default();
            let (mut c, mut e, mut k, mut ut) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            if GetProcessTimes(h, &mut c, &mut e, &mut k, &mut ut).is_ok() {
                u.cpu_ms = (ft(k) + ft(ut)) / 10_000;
            }
            let mut n = 0u32;
            if GetProcessHandleCount(h, &mut n).is_ok() {
                u.handles = n;
            }
            let mem = memory(h).or_else(|| {
                let h2 = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid).ok()?;
                let m = memory(h2);
                let _ = CloseHandle(h2);
                m
            });
            if let Some((ws, private)) = mem {
                u.working_set = ws;
                u.private = private;
            }
            let _ = CloseHandle(h);
            Some(u)
        }
    }
}

#[cfg(not(windows))]
mod sys {
    use super::{Proc, Usage};
    pub fn own_pid() -> u32 {
        std::process::id()
    }
    pub fn lower_priority() {}
    pub fn snapshot() -> Vec<Proc> {
        Vec::new()
    }
    pub fn usage(_pid: u32) -> Option<Usage> {
        None
    }
}

// ---------------------------------------------------------------- sampler

fn replay_of(app: &tauri::AppHandle) -> Replay {
    use tauri::Manager;
    let Some(state) = app.try_state::<crate::commands::AppState>() else {
        return Replay::default();
    };
    let st = state.engine.stats();
    Replay {
        running: state.engine.is_running(),
        dropped: st.dropped_frames,
        ring_bytes: st.ring_bytes,
        encode_ms: st.encode_ms_avg,
        submit_ms: st.gpu_submit_ms_avg,
    }
}

fn open_file() -> Option<std::fs::File> {
    let path = crate::paths::app_file("perf.log");
    let _ = std::fs::create_dir_all(path.parent()?);
    // A big old file is archived (renamed), never deleted.
    if std::fs::metadata(&path).map(|m| m.len() > CAP_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(&path, path.with_file_name(format!("perf-{}.log", chrono::Local::now().format("%Y%m%d-%H%M%S"))));
    }
    std::fs::OpenOptions::new().create(true).append(true).open(path).ok()
}

/// One line of its own in perf.log, sampler on or off (an event the user
/// waits for, such as the capture hub's open timeline: rare, tiny). Written
/// off the caller's thread.
pub fn append_line(text: &str) {
    let line = format!("{} {}", chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f"), text.replace(['\r', '\n'], " "));
    let _ = std::thread::Builder::new().name("perf-line".into()).spawn(move || {
        use std::io::Write;
        if let Some(mut f) = open_file() {
            let _ = writeln!(f, "{line}");
        }
    });
}

/// Starts the sampler thread when `LASTSHOT_PERF_LOG` is set; returns at once
/// otherwise. Call once, after the state exists.
pub fn start(app: &tauri::AppHandle) {
    if !enabled() {
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("perf-sampler".into()).spawn(move || run(app));
    if let Err(e) = spawned {
        log::warn!("[perf] sampler did not start: {e}");
    }
}

fn run(app: tauri::AppHandle) {
    use std::io::Write;
    sys::lower_priority();
    let Some(mut f) = open_file() else {
        log::warn!("[perf] cannot open perf.log; sampler off");
        return;
    };
    log::info!("[perf] LASTSHOT_PERF_LOG on: a line every {INTERVAL_SECS} s to {}", crate::paths::app_file("perf.log").display());
    let stamp = || chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string();
    let _ = writeln!(f, "{} start version={} pid={} interval_s={INTERVAL_SECS}", stamp(), env!("CARGO_PKG_VERSION"), sys::own_pid());
    let t0 = Instant::now();
    let mut marks_done = false;
    let mut prev: Option<(Totals, Instant)> = None;
    let mut size = 0u64;
    loop {
        std::thread::sleep(Duration::from_secs(INTERVAL_SECS));
        let began = Instant::now();
        if !marks_done {
            let m = crate::startup::marks();
            if !m.is_empty() {
                let list = m.iter().map(|(n, ms)| format!("{n}={ms}")).collect::<Vec<_>>().join(" ");
                let _ = writeln!(f, "{} marks_ms {list}", stamp());
                // The buffer mark can arrive later than the first sample.
                marks_done = m.iter().any(|(n, _)| n == "buffer") || t0.elapsed() > Duration::from_secs(120);
            }
        }
        let all = sys::snapshot();
        let tree: Vec<(Proc, Usage)> = tree_of(&all, sys::own_pid()).into_iter().filter_map(|p| sys::usage(p.pid).map(|u| (p, u))).collect();
        let t = totals(&tree);
        let extras = EXTRAS.lock().clone();
        let save = (
            SAVE_COUNT.load(Ordering::Relaxed),
            SAVE_TOTAL_MS.load(Ordering::Relaxed),
            SAVE_MUX_MS.load(Ordering::Relaxed),
            SAVE_SYNC_MS.load(Ordering::Relaxed),
        );
        let replay = replay_of(&app);
        let self_ms = began.elapsed().as_secs_f64() * 1000.0;
        let line = format_line(
            t0.elapsed().as_secs(),
            &t,
            prev.as_ref().map(|(p, at)| (p, at.elapsed().as_secs_f64())),
            &replay,
            save,
            &extras,
            self_ms,
        );
        prev = Some((t, Instant::now()));
        let text = format!("{} {line}\n", stamp());
        size += text.len() as u64;
        if size > CAP_BYTES {
            break;
        }
        let _ = f.write_all(text.as_bytes());
        let _ = f.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, parent: u32, exe: &str) -> Proc {
        Proc { pid, parent, threads: 2, exe: exe.into() }
    }

    #[test]
    fn tree_takes_children_and_grandchildren_only() {
        let all = vec![p(1, 0, "explorer.exe"), p(10, 1, "lastshot.exe"), p(11, 10, "msedgewebview2.exe"), p(12, 11, "msedgewebview2.exe"), p(20, 1, "other.exe")];
        let t = tree_of(&all, 10);
        let pids: Vec<u32> = t.iter().map(|x| x.pid).collect();
        assert_eq!(pids, vec![10, 11, 12]);
    }

    #[test]
    fn totals_count_webview_children() {
        let u = Usage { cpu_ms: 100, working_set: 1_048_576, private: 2_097_152, handles: 50 };
        let tree = vec![(p(10, 1, "Lastshot.exe"), u), (p(11, 10, "msedgewebview2.exe"), u), (p(12, 10, "MSEdgeWebView2.exe"), u)];
        let t = totals(&tree);
        assert_eq!((t.procs, t.webview, t.threads, t.handles, t.cpu_ms), (3, 2, 6, 150, 300));
    }

    #[test]
    fn line_has_the_fields_and_cpu_percent() {
        let a = Totals { cpu_ms: 1000, ..Default::default() };
        let b = Totals { cpu_ms: 1500, working_set: 104_857_600, ..Default::default() };
        let r = Replay { running: true, dropped: 3, ring_bytes: 52_428_800, encode_ms: 1.5, submit_ms: 0.25 };
        let mut ex = BTreeMap::new();
        ex.insert("encoder_opens", 2);
        let s = format_line(20, &b, Some((&a, 10.0)), &r, (1, 400, NONE, NONE), &ex, 1.5);
        assert!(s.contains("cpu_pct=5.00"), "{s}");
        assert!(s.contains("ws_mb=100.0") && s.contains("dropped=3") && s.contains("ring_mb=50.0"), "{s}");
        assert!(s.contains("save_ms=400 mux_ms=- sync_ms=-") && s.contains("encoder_opens=2") && s.contains("self_ms=1.50"), "{s}");
        let off = format_line(10, &b, None, &Replay::default(), (0, NONE, NONE, NONE), &BTreeMap::new(), 0.0);
        assert!(off.contains("cpu_pct=-") && off.contains("replay=off"), "{off}");
    }

    #[test]
    fn off_by_default_and_hooks_do_nothing() {
        // The test process has no LASTSHOT_PERF_LOG set.
        if std::env::var_os("LASTSHOT_PERF_LOG").is_none() {
            assert!(!enabled());
            set_extra("x", 1);
            note_save(5.0, None, None);
            assert!(EXTRAS.lock().is_empty());
            assert_eq!(SAVE_COUNT.load(Ordering::Relaxed), 0);
        }
    }
}
