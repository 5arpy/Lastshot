//! One contract for everything of ours drawn over the user's screen: the
//! recording bar, the ring round a recorded area, the frame and Pin live
//! bars, the Draw bar, the countdown number, the capture layer.
//!
//! What every floating thing gets from here:
//! - [`exclude`] / [`exclude_hwnd`]: left out of every capture (screenshots,
//!   recordings, the replay), unless a test asks to see it
//!   (`LASTSHOT_SHOW_IN_CAPTURE=1`). One call site for the flag.
//! - [`watch`]: steps aside over a full-screen app on its own monitor (the
//!   window is hidden, so the game keeps independent flip) and comes back
//!   without the activation when the app leaves the front.
//! - [`Places`]: where the user put it, per monitor, with a lock and a
//!   collapsed flag. A place that is no longer on any screen is ignored.
//!
//! The bars' own pages (move, collapse to a tiny button, lock, reset)
//! use the same rules in `src/lib/floatingBar.ts`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

/// The user's choice (Settings: "Show Lastshot's bars and frames in
/// screenshots and recordings"; default off): our windows are drawn into
/// captures, e.g. to make a tutorial.
static SHOWN: AtomicBool = AtomicBool::new(false);

/// Whether our windows are in captures now (the setting, or a test's env var).
pub fn shown() -> bool {
    SHOWN.load(Ordering::Relaxed) || crate::area_frame::shown_in_captures()
}

/// Sets the flag from the saved setting at start (no windows exist yet).
pub fn init(on: bool) {
    SHOWN.store(on, Ordering::Relaxed);
}

/// Leaves a window out of every capture (Windows 10 2004 and later), unless
/// the user (or a test) wants our windows in captures. False when Windows refused.
#[cfg(windows)]
pub fn exclude_hwnd(hwnd: isize) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE};
    let affinity = if shown() { WDA_NONE } else { WDA_EXCLUDEFROMCAPTURE };
    unsafe { SetWindowDisplayAffinity(HWND(hwnd as _), affinity).is_ok() }
}

#[cfg(not(windows))]
pub fn exclude_hwnd(_hwnd: isize) -> bool {
    true
}

/// The setting changed: every floating window of ours follows at once.
pub fn set_shown(app: &tauri::AppHandle, on: bool) {
    use tauri::Manager;
    SHOWN.store(on, Ordering::Relaxed);
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        for (label, w) in a.webview_windows() {
            // Never the drawing itself (CAP-080): it is in captures always,
            // its tools follow this setting.
            if label == crate::recording::BAR_LABEL
                || label == crate::snip::SNIP_LABEL
                || label == crate::present::DRAW_BAR_LABEL
                || label.starts_with(crate::frames::BAR_PREFIX)
            {
                exclude(&w);
            }
        }
        for h in [crate::area_frame::hwnd(), crate::countdown_overlay::hwnd()] {
            if h != 0 {
                exclude_hwnd(h);
            }
        }
    });
}

/// [`exclude_hwnd`] for a Tauri window.
pub fn exclude(win: &tauri::WebviewWindow) -> bool {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        return exclude_hwnd(h.0 as isize);
    }
    let _ = win;
    false
}

// ---------------------------------------------------------------------------
// Where the user put a bar: per monitor, with a lock and a collapsed flag
// ---------------------------------------------------------------------------

/// Which screen a place belongs to (x, y and size of the monitor): the same
/// bar sits differently on a laptop screen and a 4K one.
pub fn monitor_key(m: (i32, i32, u32, u32)) -> String {
    format!("{},{},{}x{}", m.0, m.1, m.2, m.3)
}

/// What is remembered about one floating bar. Saved as JSON next to the
/// settings; the older single (x, y) file still reads (as a place without a
/// screen, used where it lies on one).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Places {
    /// Top left of the bar (desktop pixels) per monitor key.
    #[serde(default)]
    pub at: BTreeMap<String, (i32, i32)>,
    /// A place from the older file: kept until it is moved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy: Option<(i32, i32)>,
    /// Collapsed to a tiny button.
    #[serde(default)]
    pub mini: bool,
    /// Cannot be dragged.
    #[serde(default)]
    pub locked: bool,
}

impl Places {
    /// Reads either file format.
    pub fn parse(raw: &str) -> Option<Places> {
        if let Ok(p) = serde_json::from_str::<Places>(raw) {
            return Some(p);
        }
        serde_json::from_str::<(i32, i32)>(raw).ok().map(|xy| Places { legacy: Some(xy), ..Places::default() })
    }

    /// The remembered place on `monitor` (x, y, w, h) when it still lies on
    /// it, else the older single place if that lies on this monitor.
    pub fn place_on(&self, monitor: (i32, i32, u32, u32)) -> Option<(i32, i32)> {
        let inside = |p: &(i32, i32)| p.0 >= monitor.0 - 40 && p.0 < monitor.0 + monitor.2 as i32 && p.1 >= monitor.1 - 10 && p.1 < monitor.1 + monitor.3 as i32;
        self.at.get(&monitor_key(monitor)).copied().filter(inside).or(self.legacy.filter(inside))
    }

    /// The user moved the bar to `xy` on `monitor`.
    pub fn moved(&mut self, monitor: (i32, i32, u32, u32), xy: (i32, i32)) {
        self.at.insert(monitor_key(monitor), xy);
        self.legacy = None;
    }

    /// Back to the default place on `monitor`.
    pub fn reset(&mut self, monitor: (i32, i32, u32, u32)) {
        self.at.remove(&monitor_key(monitor));
        if self.legacy.is_some_and(|p| p.0 >= monitor.0 && p.0 < monitor.0 + monitor.2 as i32) {
            self.legacy = None;
        }
    }
}

// ---------------------------------------------------------------------------
// The one store: every floating bar's places in one file
// ---------------------------------------------------------------------------

/// Every bar's [`Places`] by its kind ("record", "draw", "pick", "mark",
/// "scroll", ...): one file (`floating.json`), read once, saved on each
/// change. The recording bar's older `bar_position.json` moves in once.
static STORE: parking_lot::Mutex<Option<BTreeMap<String, Places>>> = parking_lot::Mutex::new(None);

fn store_file() -> std::path::PathBuf {
    crate::paths::app_file("floating.json")
}

fn load_store() -> BTreeMap<String, Places> {
    let mut m: BTreeMap<String, Places> = crate::paths::load_state(&store_file(), |raw| serde_json::from_str(raw).ok()).unwrap_or_default();
    if !m.contains_key("record") {
        if let Some(old) = crate::paths::load_state(&crate::paths::app_file("bar_position.json"), Places::parse) {
            m.insert("record".into(), old);
        }
    }
    m
}

fn save_store(m: &BTreeMap<String, Places>) {
    // Test copies leave the user's places alone.
    if crate::startup::test_offscreen() {
        return;
    }
    if let Ok(json) = serde_json::to_string(m) {
        let _ = crate::paths::save_state(&store_file(), json.as_bytes());
    }
}

/// Reads (once) and changes what is remembered about the bar `kind`; saved
/// when `f` changed it.
pub fn with_kind<R>(kind: &str, f: impl FnOnce(&mut Places) -> R) -> R {
    let mut g = STORE.lock();
    let m = g.get_or_insert_with(load_store);
    let p = m.entry(kind.to_string()).or_default();
    let before = p.clone();
    let r = f(p);
    if *p != before {
        save_store(m);
    }
    r
}

/// Every bar's places (the pages' bars read them once and keep a copy).
#[tauri::command]
pub fn float_places() -> BTreeMap<String, Places> {
    let mut g = STORE.lock();
    g.get_or_insert_with(load_store).clone()
}

/// A page's bar changed: its place on `monitor` (a page key; None = back to
/// the default place there), collapsed, locked.
#[tauri::command]
pub fn float_set(kind: String, monitor: String, at: Option<(i32, i32)>, mini: bool, locked: bool) {
    with_kind(&kind, |p| {
        match at {
            Some(xy) => {
                p.at.insert(monitor, xy);
            }
            None => {
                p.at.remove(&monitor);
            }
        }
        p.mini = mini;
        p.locked = locked;
    });
}

/// A bar's collapsed / locked flags only (its places stay).
#[tauri::command]
pub fn float_flags(kind: String, mini: Option<bool>, locked: Option<bool>) {
    with_kind(&kind, |p| {
        if let Some(m) = mini {
            p.mini = m;
        }
        if let Some(l) = locked {
            p.locked = l;
        }
    });
}

/// Windows 11 draws windows with rounded corners (a window capture then has transparent corners).
#[tauri::command]
pub fn rounded_windows() -> bool {
    crate::hotkeys::windows_build().is_some_and(|b| b >= 22000)
}

/// Every bar back to its default place, expanded and unlocked (Settings).
#[tauri::command]
pub fn float_reset_all(app: tauri::AppHandle) {
    use tauri::Emitter;
    // The pages keep a copy: they drop it (their bars open in the default places).
    let _ = app.emit("lastshot://float-reset", ());
    let mut g = STORE.lock();
    let m = g.get_or_insert_with(load_store);
    m.clear();
    save_store(m);
    drop(g);
    crate::recording::places_reset();
}

/// Keeps a bar of `size` (w, h) whole inside `work` (x, y, w, h).
pub fn clamp_into(at: (i32, i32), size: (i32, i32), work: (i32, i32, i32, i32)) -> (i32, i32) {
    let m = 8; // every bar keeps a little air from the screen edges
    let x = at.0.min(work.0 + work.2 - size.0 - m).max(work.0 + m);
    let y = at.1.min(work.1 + work.3 - size.1 - m).max(work.1 + m);
    (x, y)
}

// ---------------------------------------------------------------------------
// Stepping aside over a full-screen app
// ---------------------------------------------------------------------------

/// A native window kept out of the way of full-screen apps: its handle, 0 when it
/// does not exist right now.
struct Watched {
    name: &'static str,
    hwnd: fn() -> isize,
}

static WATCHED: parking_lot::Mutex<Vec<Watched>> = parking_lot::Mutex::new(Vec::new());
static RUNNING: AtomicBool = AtomicBool::new(false);

/// Keeps the window `hwnd()` names out of the way of full-screen apps on its
/// monitor: hidden while one fills that monitor (the window must not
/// compose over a game: independent flip, latency), shown again without
/// the activation once it leaves. Only a window this watcher hid is shown
/// again. Starts one light thread (2.5 checks a second) while any watched
/// window exists. Idempotent per name.
pub fn watch(name: &'static str, hwnd: fn() -> isize) {
    {
        let mut w = WATCHED.lock();
        if !w.iter().any(|x| x.name == name) {
            w.push(Watched { name, hwnd });
        }
    }
    if RUNNING.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::spawn(|| {
        let mut hidden: Vec<&'static str> = Vec::new();
        let mut idle = 0u32;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(400));
            let list: Vec<(&'static str, isize)> = WATCHED.lock().iter().map(|w| (w.name, (w.hwnd)())).collect();
            if list.iter().all(|(_, h)| *h == 0) {
                // Nothing exists: wait a little (a window opens again soon), then stop.
                idle += 1;
                if idle > 25 {
                    RUNNING.store(false, Ordering::Release);
                    // A window may have appeared between the check and the flag.
                    if WATCHED.lock().iter().any(|w| (w.hwnd)() != 0) && !RUNNING.swap(true, Ordering::AcqRel) {
                        idle = 0;
                        continue;
                    }
                    return;
                }
                hidden.clear();
                continue;
            }
            idle = 0;
            let front = crate::frames::front().filter(|f| f.kind.is_some());
            for (name, h) in list {
                if h == 0 {
                    hidden.retain(|n| *n != name);
                    continue;
                }
                apply(name, h, front.as_ref().map(|f| f.monitor), &mut hidden);
            }
        }
    });
}

#[cfg(windows)]
fn apply(name: &'static str, h: isize, full_monitor: Option<(i32, i32, i32, i32)>, hidden: &mut Vec<&'static str>) {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsWindow, IsWindowVisible, ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE};
    unsafe {
        let hw = HWND(h as _);
        if !IsWindow(hw).as_bool() {
            hidden.retain(|n| *n != name);
            return;
        }
        let was_hidden = hidden.contains(&name);
        let mut r = RECT::default();
        let on_it = |r: &RECT| {
            let (cx, cy) = ((r.left + r.right) / 2, (r.top + r.bottom) / 2);
            full_monitor.is_some_and(|m| cx >= m.0 && cx < m.2 && cy >= m.1 && cy < m.3)
        };
        // A hidden window has no reliable rect: its place is kept as it was.
        let _ = GetWindowRect(hw, &mut r);
        if on_it(&r) {
            if IsWindowVisible(hw).as_bool() {
                log::info!("[floating] {name} steps aside: a full-screen app fills its screen");
                let _ = ShowWindow(hw, SW_HIDE);
                if !was_hidden {
                    hidden.push(name);
                }
            }
        } else if was_hidden {
            let again = full_monitor.is_none() || !on_it(&r);
            if again {
                log::info!("[floating] {name} is back: no full-screen app on its screen");
                let _ = ShowWindow(hw, SW_SHOWNOACTIVATE);
                hidden.retain(|n| *n != name);
            }
        }
    }
}

#[cfg(not(windows))]
fn apply(_name: &'static str, _h: isize, _m: Option<(i32, i32, i32, i32)>, _hidden: &mut Vec<&'static str>) {}

#[cfg(test)]
mod tests {
    use super::*;

    const M1: (i32, i32, u32, u32) = (0, 0, 1920, 1080);
    const M2: (i32, i32, u32, u32) = (1920, 0, 2560, 1440);

    #[test]
    fn a_place_is_remembered_per_monitor() {
        let mut p = Places::default();
        p.moved(M1, (100, 50));
        p.moved(M2, (2400, 90));
        assert_eq!(p.place_on(M1), Some((100, 50)));
        assert_eq!(p.place_on(M2), Some((2400, 90)));
        p.reset(M1);
        assert_eq!(p.place_on(M1), None);
        assert_eq!(p.place_on(M2), Some((2400, 90)));
    }

    #[test]
    fn a_place_that_left_the_screen_is_ignored() {
        let mut p = Places::default();
        p.moved(M2, (2400, 90));
        // The second monitor now has another size: its key no longer matches.
        assert_eq!(p.place_on((1920, 0, 1920, 1080)), None);
        // A place beyond the monitor's edge is dropped too.
        p.moved(M1, (5000, 20));
        assert_eq!(p.place_on(M1), None);
    }

    #[test]
    fn the_older_single_place_still_reads() {
        let p = Places::parse("[300,40]").unwrap();
        assert_eq!(p.place_on(M1), Some((300, 40)));
        assert_eq!(p.place_on(M2), None);
        let q = Places::parse(&serde_json::to_string(&Places { mini: true, locked: true, ..p }).unwrap()).unwrap();
        assert!(q.mini && q.locked);
    }

    #[test]
    fn a_bar_stays_whole_on_its_screen() {
        assert_eq!(clamp_into((1900, 1070), (600, 46), (0, 0, 1920, 1040)), (1312, 986));
        assert_eq!(clamp_into((-30, -5), (600, 46), (0, 0, 1920, 1040)), (8, 8));
    }
}
