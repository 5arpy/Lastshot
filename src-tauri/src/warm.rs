//! Warm loading: one idle-aware scheduler for everything that is loaded ahead
//! of its first use (the capture hub's window and page, the Settings, Viewer,
//! Editor and Files code, the clip list and its first pictures).
//!
//! The rule: nothing is ever slow the first time, and nothing competes with
//! what the user is doing. Each warm step asks [`ask`] first; it answers yes
//! only when the PC is idle (CPU under 40% over the last seconds, RAM load
//! under 70%, no game or full-screen app in front) and the user has not
//! turned warm-up off (Settings › Performance, per item under Advanced). A
//! busy PC waits (up to 25 s per ask, then the step is skipped and the thing
//! loads when it is first used, as it always did). The check is a few
//! microseconds of syscalls; the loading itself runs in the page's idle time.
//!
//! Items and their memory (measured in a test copy, see handoff): "hub" the
//! layer's window and page, kept hidden at WebView2's low-memory level
//! (the window itself, already the keep-ready cost) plus about 1-3 MB of
//! caches; "chunks" the Settings, Viewer, Files and Editor code in the main
//! window's page (a few MB of JS, only while the main window is open).

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tauri::{AppHandle, Manager};

use crate::commands::AppState;

/// CPU busy share over a window of about 2 s, in percent.
const CPU_MAX: f32 = 40.0;
/// RAM load above which nothing is warmed.
const RAM_MAX: u32 = 70;
/// The longest one ask waits for an idle PC.
const WAIT_MAX: Duration = Duration::from_secs(25);

/// (busy, total) system times at the last sample, and the share it gave.
static LAST: Mutex<Option<(u64, u64, f32)>> = Mutex::new(None);
static ASKS_DONE: AtomicU64 = AtomicU64::new(0);

#[cfg(windows)]
fn cpu_and_ram() -> Option<(f32, u32)> {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::GetSystemTimes;
    let ft = |f: FILETIME| ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64;
    unsafe {
        let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        GlobalMemoryStatusEx(&mut m).ok()?;
        let (mut i, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
        GetSystemTimes(Some(&mut i), Some(&mut k), Some(&mut u)).ok()?;
        let total = ft(k) + ft(u);
        let busy = total.saturating_sub(ft(i));
        let mut last = LAST.lock();
        let cpu = match *last {
            // A sample is only a share when it spans at least a second (10^7 ticks).
            Some((pb, pt, share)) if total.saturating_sub(pt) < 10_000_000 => {
                let _ = (pb, pt);
                share
            }
            Some((pb, pt, _)) => {
                let dt = total.saturating_sub(pt) as f32;
                let share = (busy.saturating_sub(pb) as f32 / dt * 100.0).clamp(0.0, 100.0);
                *last = Some((busy, total, share));
                share
            }
            None => {
                *last = Some((busy, total, 100.0));
                100.0 // unknown yet: the next sample says
            }
        };
        Some((cpu, m.dwMemoryLoad))
    }
}

#[cfg(not(windows))]
fn cpu_and_ram() -> Option<(f32, u32)> {
    Some((0.0, 0))
}

/// Idle enough to warm something: pure, so it is testable.
pub(crate) fn idle_verdict(cpu: f32, ram: u32, game_in_front: bool) -> bool {
    !game_in_front && cpu < CPU_MAX && ram < RAM_MAX
}

fn idle_now() -> bool {
    let game = crate::frames::fullscreen_app().is_some();
    match cpu_and_ram() {
        Some((cpu, ram)) => idle_verdict(cpu, ram, game),
        None => false,
    }
}

/// Is the item on (warm-up on, not skipped in Advanced)?
pub(crate) fn enabled(app: &AppHandle, item: &str) -> bool {
    let Some(st) = app.try_state::<AppState>() else { return false };
    let s = st.settings.read();
    s.warm_loading && !s.warm_skip.iter().any(|x| x == item)
}

/// Waits (low priority, polling every 1.5 s) until the PC is idle; false
/// after `max`. The sleeping task costs nothing.
pub(crate) async fn wait_idle(max: Duration) -> bool {
    let t = Instant::now();
    loop {
        if idle_now() {
            return true;
        }
        if t.elapsed() >= max {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
}

/// A page asks before each warm step: true = go ahead.
#[tauri::command]
pub async fn warm_ask(app: AppHandle, item: String) -> bool {
    if !enabled(&app, &item) {
        return false;
    }
    let ok = wait_idle(WAIT_MAX).await;
    if ok {
        let n = ASKS_DONE.fetch_add(1, Ordering::Relaxed) + 1;
        // The first step of each item goes on the start-up timeline.
        if n <= 12 {
            crate::startup::mark(&format!("warm-{item}-{n}"));
        }
    }
    ok
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_pc_or_game_or_full_ram_never_warms() {
        assert!(idle_verdict(5.0, 50, false));
        assert!(!idle_verdict(70.0, 50, false));
        assert!(!idle_verdict(5.0, 75, false));
        assert!(!idle_verdict(5.0, 90, false));
        assert!(!idle_verdict(5.0, 50, true));
    }
}
