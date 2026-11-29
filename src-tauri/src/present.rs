//! Draw on screen (presentation mode), started from the snip bar (D).
//!
//! One transparent, always-on-top window ("present") covers the same screens
//! as the snip (Settings › Screenshots › Screens) over the *live* desktop.
//! The page draws with the shared annotation tools (no blur / pixelate:
//! there is no picture under them).
//!
//! The toolbar has a small window of its own ("drawbar"), owned by the
//! drawing window (always above it, gone with it) and left out of every
//! capture: the drawing is in recordings, replays and screenshots, its
//! tools never are. The two pages talk through this module: the drawing
//! sends what the toolbar shows (`draw_bar_state`), the toolbar sends what
//! was clicked (`draw_bar_cmd`).
//!
//! Mouse mode makes the drawing window click-through: the drawing stays and
//! the mouse works the apps under it, while the toolbar's window keeps
//! taking clicks, so the way back is always one click.
//!
//! When the toolbar cannot have its own window (it failed to open, or a
//! test copy, whose suites look for the toolbar inside the drawing page;
//! `LASTSHOT_DRAW_BAR_WINDOW=1` turns it on there, `LASTSHOT_DRAW_INLINE_BAR=1`
//! turns it off anywhere), it is drawn inside the
//! drawing window as before. Mouse mode then polls GetCursorPos every 40 ms
//! (no input hooks) to take clicks again while the cursor is over the bar.
//!
//! Like any overlay, it takes a full-screen game out of independent flip
//! while it is open; closing it gives that back. It only opens when the user
//! asks for it.
//!
//! Test copies put it far off screen, like every other window.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::snip_geo::MonRect;

pub const PRESENT_LABEL: &str = "present";
/// The toolbar's own window.
pub const DRAW_BAR_LABEL: &str = "drawbar";
/// What the toolbar shows (drawing page → toolbar page).
pub const EVT_DRAW_STATE: &str = "lastshot://draw-state";
/// What was clicked on the toolbar (toolbar page → drawing page).
pub const EVT_DRAW_CMD: &str = "lastshot://draw-cmd";

/// What the page needs: its size and the monitors in it (physical pixels,
/// relative to the window), and the monitor the toolbar starts on.
#[derive(Debug, Clone, Serialize)]
pub struct PresentInfo {
    pub width: u32,
    pub height: u32,
    pub monitors: Vec<MonRect>,
    pub home: usize,
    /// What the toolbar should not start on top of (same pixels): the area
    /// being recorded together with the recording's control bar. The
    /// toolbar then starts next to it, outside the recorded picture.
    pub avoid: Option<MonRect>,
    /// The toolbar is in its own window (the page does not draw one).
    pub bar_window: bool,
}

/// What the toolbar's window needs to place itself (desktop pixels).
#[derive(Debug, Clone, Serialize)]
pub struct DrawBarInfo {
    /// The screen it starts on.
    pub work: MonRect,
    /// What it should not start on top of (see `PresentInfo::avoid`).
    pub avoid: Option<MonRect>,
}

static BAR_INFO: Mutex<Option<DrawBarInfo>> = Mutex::new(None);
/// The newest toolbar state, for a toolbar page that loads after it was sent.
static BAR_STATE: Mutex<Option<serde_json::Value>> = Mutex::new(None);

/// Whether the toolbar gets a window of its own.
fn bar_window_wanted() -> bool {
    if std::env::var("LASTSHOT_DRAW_INLINE_BAR").as_deref() == Ok("1") {
        return false;
    }
    !crate::startup::is_test_instance() || std::env::var("LASTSHOT_DRAW_BAR_WINDOW").as_deref() == Ok("1")
}

static INFO: Mutex<Option<PresentInfo>> = Mutex::new(None);
/// Bumped to stop the mouse-mode watcher.
static WATCH: AtomicU64 = AtomicU64::new(0);
/// Bumped at every open: a late event or timer of an older drawing window
/// must not touch a newer one.
static SESSION: AtomicU64 = AtomicU64::new(0);
/// The drawing page has loaded and asked for its info (it is alive).
static PAGE_ALIVE: AtomicBool = AtomicBool::new(false);
/// When the drawing window was built (a page still loading is not dead).
static BUILT: Mutex<Option<std::time::Instant>> = Mutex::new(None);
/// The "toolbar is drawn inside the window" notice was shown already.
static FALLBACK_TOLD: AtomicBool = AtomicBool::new(false);
/// A drawing window whose page has not answered this long after it was built
/// is stuck (its page never ran): it is closed, with a note. A slow WebView
/// start under load keeps being waited for until then; the page's first
/// call (`present_info`) is the ready signal that ends the wait.
const SHOW_WITHIN: Duration = Duration::from_secs(30);

/// Everything that says "drawing is on" goes back to off: the toolbar and the
/// drawing window are destroyed (`close` is only a request; a window that
/// will not close is destroyed), the shared state is cleared. Safe to call
/// at any point and any number of times.
fn reset(app: &AppHandle) {
    // The window's own Destroyed event of this deliberate close is an older session's:
    // it must not clear the state again or announce it twice.
    SESSION.fetch_add(1, Ordering::SeqCst);
    clear_state(app);
    if let Some(w) = app.get_webview_window(PRESENT_LABEL) {
        if w.close().is_err() {
            let _ = w.destroy();
        }
    }
}

/// The shared state and the toolbar's window (no call into the drawing
/// window itself, so it is safe from that window's own events).
fn clear_state(app: &AppHandle) {
    stop_watch();
    // The toolbar first: it is owned by the drawing window.
    if let Some(b) = app.get_webview_window(DRAW_BAR_LABEL) {
        let _ = b.destroy();
    }
    BAR_INFO.lock().take();
    BAR_STATE.lock().take();
    INFO.lock().take();
    BUILT.lock().take();
    PAGE_ALIVE.store(false, Ordering::SeqCst);
}

/// Opens the drawing window over `rect` (desktop pixels). `monitors` are
/// relative to the rect's corner. An open one is only brought forward, when
/// its page is alive; one that is stuck or half built is replaced. A failed
/// open leaves nothing behind: no window, no state, Draw off.
pub fn open(app: &AppHandle, rect: (i32, i32, u32, u32), monitors: Vec<MonRect>, home: usize) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(PRESENT_LABEL) {
        let loading = BUILT.lock().is_some_and(|t| t.elapsed() < Duration::from_secs(8));
        if is_open() && (PAGE_ALIVE.load(Ordering::SeqCst) || loading) {
            stop_watch();
            let _ = w.set_ignore_cursor_events(false);
            crate::shell::bring_to_front(&w);
            return Ok(());
        }
        // Built but its page never answered (or the state is gone): start over.
        log::warn!("[present] the drawing window was not alive; opening a new one");
        reset(app);
        let _ = w.destroy();
        // Destroying is done by the main loop, a moment later: the name is free
        // again only then, so the new window waits for it (off this thread: it may
        // be the main one).
        if app.get_webview_window(PRESENT_LABEL).is_some() {
            let a = app.clone();
            std::thread::spawn(move || {
                for _ in 0..40 {
                    if a.get_webview_window(PRESENT_LABEL).is_none() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                let b = a.clone();
                let _ = a.run_on_main_thread(move || {
                    if let Err(e) = open_fresh(&b, rect, monitors, home) {
                        crate::toast::show(&b, "Drawing on screen", "It did not start. Try again.");
                        log::warn!("[present] drawing on screen did not open after a restart: {e}");
                    }
                });
            });
            return Ok(());
        }
    }
    open_fresh(app, rect, monitors, home)
}

/// Builds the window with a new session (the name is free), and watches it start.
fn open_fresh(app: &AppHandle, rect: (i32, i32, u32, u32), monitors: Vec<MonRect>, home: usize) -> Result<(), String> {
    let session = SESSION.fetch_add(1, Ordering::SeqCst) + 1;
    match build(app, rect, monitors, home, session) {
        Ok(()) => {
            watch_shown(app, session);
            Ok(())
        }
        Err(e) => {
            log::warn!("[present] drawing on screen did not open: {e}");
            reset(app);
            if let Some(w) = app.get_webview_window(PRESENT_LABEL) {
                let _ = w.destroy();
            }
            // The control bar's Draw button must not stay lit.
            crate::recording::emit_state(app);
            Err(e)
        }
    }
}

/// Builds and places the drawing window and its toolbar. The caller cleans
/// up after an error.
fn build(app: &AppHandle, rect: (i32, i32, u32, u32), monitors: Vec<MonRect>, home: usize, session: u64) -> Result<(), String> {
    let occupied = crate::recording::occupied(app);
    let avoid = occupied.map(|r| r.moved(-rect.0, -rect.1));
    let work = monitors.get(home).or(monitors.first()).map(|m| m.moved(rect.0, rect.1)).unwrap_or(MonRect::new(rect.0, rect.1, rect.2 as i32, rect.3 as i32));
    *BAR_INFO.lock() = Some(DrawBarInfo { work, avoid: occupied });
    BAR_STATE.lock().take();
    PAGE_ALIVE.store(false, Ordering::SeqCst);
    *BUILT.lock() = Some(std::time::Instant::now());
    *INFO.lock() = Some(PresentInfo { width: rect.2, height: rect.3, monitors, home, avoid, bar_window: bar_window_wanted() });
    let win = tauri::WebviewWindowBuilder::new(app, PRESENT_LABEL, tauri::WebviewUrl::default())
        .title("Lastshot drawing on screen")
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    // A window that goes away on its own (the WebView crashed, the GPU was
    // reset) takes the drawing state and the Draw button with it.
    let h = app.clone();
    win.on_window_event(move |ev| {
        if matches!(ev, tauri::WindowEvent::Destroyed) && SESSION.load(Ordering::SeqCst) == session {
            clear_state(&h);
            crate::recording::emit_state(&h);
        }
    });
    crate::recording::hide_from_alt_tab(&win);
    crate::recording::keep_below_bar(&win);
    // Its place first: the page must find the window at its final size
    // (a page that measured the start size drew everything scaled).
    let place = if crate::startup::test_offscreen() { (-30000, 100, rect.2, rect.3) } else { rect };
    crate::snip::place_window(&win, place).map_err(|e| e.to_string())?;
    if bar_window_wanted() {
        if let Err(e) = open_bar(app, &win) {
            log::warn!("[present] the toolbar's window did not open ({e}); it is drawn in the drawing window");
            // A half-built toolbar window must not stay.
            if let Some(b) = app.get_webview_window(DRAW_BAR_LABEL) {
                let _ = b.destroy();
            }
            if let Some(i) = INFO.lock().as_mut() {
                i.bar_window = false;
            }
            // Said once: in the drawing window the toolbar is part of the
            // picture, so it shows in recordings and screenshots.
            if !FALLBACK_TOLD.swap(true, Ordering::SeqCst) {
                crate::toast::show(app, "Drawing on screen", "The drawing tools could not open their own window, so they are drawn on the screen and may show in recordings.");
            }
        }
    }
    // The page shows the window once it has painted.
    Ok(())
}

/// A drawing window that is still hidden `SHOW_WITHIN` after it was built
/// is stuck: closed, with a note, so Draw is not left on for nothing.
fn watch_shown(app: &AppHandle, session: u64) {
    let app = app.clone();
    std::thread::spawn(move || {
        // Ready = the page answered (`present_info`) or the window is shown. A slow
        // start that is still loading keeps being waited for, up to SHOW_WITHIN.
        let t0 = std::time::Instant::now();
        let mut alive_at: Option<std::time::Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(250));
            if SESSION.load(Ordering::SeqCst) != session || !is_open() {
                return;
            }
            let shown = app.get_webview_window(PRESENT_LABEL).and_then(|w| w.is_visible().ok()).unwrap_or(false);
            if shown {
                return;
            }
            // An answered page that still does not show itself gets a few seconds more.
            if PAGE_ALIVE.load(Ordering::SeqCst) {
                let at = *alive_at.get_or_insert_with(std::time::Instant::now);
                if at.elapsed() >= Duration::from_secs(5) {
                    break;
                }
            } else if t0.elapsed() >= SHOW_WITHIN {
                break;
            }
        }
        log::warn!("[present] the drawing window did not show within {SHOW_WITHIN:?}; closing it");
        // Window work belongs to the main thread.
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            if SESSION.load(Ordering::SeqCst) == session {
                reset(&a);
                crate::recording::emit_state(&a);
                crate::toast::show(&a, "Drawing on screen", "It did not start. Try again.");
            }
        });
    });
}

/// The toolbar's window: transparent, never focused at first, owned by the
/// drawing window and out of every capture. Hidden until its page has
/// measured itself and asks for its place (`draw_bar_place`).
fn open_bar(app: &AppHandle, owner: &tauri::WebviewWindow) -> tauri::Result<()> {
    if let Some(old) = app.get_webview_window(DRAW_BAR_LABEL) {
        let _ = old.destroy();
    }
    let win = tauri::WebviewWindowBuilder::new(app, DRAW_BAR_LABEL, tauri::WebviewUrl::default())
        .title("Lastshot drawing tools")
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .focused(false)
        .visible(false)
        .inner_size(720.0, 56.0)
        .parent(owner)?
        .build()?;
    crate::recording::hide_from_alt_tab(&win);
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE};
        if !crate::area_frame::shown_in_captures() {
            if let Err(e) = unsafe { SetWindowDisplayAffinity(HWND(hwnd.0 as _), WDA_EXCLUDEFROMCAPTURE) } {
                log::warn!("[present] the toolbar could not be kept out of captures: {e}");
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn present_info() -> Result<PresentInfo, String> {
    // Asked for by the drawing page when it loads: it is alive.
    PAGE_ALIVE.store(true, Ordering::SeqCst);
    INFO.lock().clone().ok_or_else(|| "not drawing".into())
}

/// Where the toolbar's window may go.
#[tauri::command]
pub fn draw_bar_info() -> Result<DrawBarInfo, String> {
    BAR_INFO.lock().clone().ok_or_else(|| "not drawing".into())
}

/// The drawing page says what the toolbar shows.
#[tauri::command]
pub fn draw_bar_state(app: AppHandle, state: serde_json::Value) {
    use tauri::Emitter;
    *BAR_STATE.lock() = Some(state.clone());
    let _ = app.emit_to(DRAW_BAR_LABEL, EVT_DRAW_STATE, state);
}

/// The newest toolbar state (for the toolbar page when it loads).
#[tauri::command]
pub fn draw_bar_get_state() -> Option<serde_json::Value> {
    BAR_STATE.lock().clone()
}

/// The toolbar page says what was clicked.
#[tauri::command]
pub fn draw_bar_cmd(app: AppHandle, cmd: serde_json::Value) {
    use tauri::Emitter;
    let _ = app.emit_to(PRESENT_LABEL, EVT_DRAW_CMD, cmd);
}

/// Puts the toolbar's window at (x, y) with size (w, h), desktop pixels,
/// and shows it the first time, never taking the focus.
#[tauri::command]
pub fn draw_bar_place(app: AppHandle, x: i32, y: i32, w: i32, h: i32) -> Result<(), String> {
    let bar = app.get_webview_window(DRAW_BAR_LABEL).ok_or("no toolbar window")?;
    let (x, y) = if crate::startup::test_offscreen() { (-30000, 700) } else { (x, y) };
    set_bar_rect(&bar, MonRect::new(x, y, w.max(1), h.max(1)))
}

/// Resizes the toolbar's window to (w, h) pixels: its top edge stays (menus
/// open downwards), or its bottom edge with `up` (menus open upwards).
#[tauri::command]
pub fn draw_bar_fit(app: AppHandle, w: i32, h: i32, up: bool) -> Result<(), String> {
    let bar = app.get_webview_window(DRAW_BAR_LABEL).ok_or("no toolbar window")?;
    let pos = bar.outer_position().map_err(|e| e.to_string())?;
    let size = bar.outer_size().map_err(|e| e.to_string())?;
    let (w, h) = (w.max(1), h.max(1));
    if (size.width as i32, size.height as i32) == (w, h) {
        return Ok(());
    }
    let y = if up { pos.y + size.height as i32 - h } else { pos.y };
    set_bar_rect(&bar, MonRect::new(pos.x, y, w, h))
}

#[cfg(windows)]
fn set_bar_rect(bar: &tauri::WebviewWindow, r: MonRect) -> Result<(), String> {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsWindowVisible, SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER, SW_SHOWNOACTIVATE,
    };
    let h = HWND(bar.hwnd().map_err(|e| e.to_string())?.0 as _);
    unsafe {
        // Moved and sized in one go (the bar must not jump while a menu
        // opens). Landing on a screen with another scaling makes Windows
        // resize it: set it again until it holds.
        for _ in 0..3 {
            SetWindowPos(h, None, r.x, r.y, r.w, r.h, SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER).map_err(|e| e.to_string())?;
            let mut now = RECT::default();
            if GetWindowRect(h, &mut now).is_err() || (now.left, now.top, now.right - now.left, now.bottom - now.top) == (r.x, r.y, r.w, r.h) {
                break;
            }
        }
        if !IsWindowVisible(h).as_bool() {
            // Never takes the focus from a game.
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn set_bar_rect(bar: &tauri::WebviewWindow, r: MonRect) -> Result<(), String> {
    bar.set_position(tauri::PhysicalPosition::new(r.x, r.y)).map_err(|e| e.to_string())?;
    bar.set_size(tauri::PhysicalSize::new(r.w as u32, r.h as u32)).map_err(|e| e.to_string())?;
    bar.show().map_err(|e| e.to_string())
}

/// Mouse mode on or off. `bar`: the toolbar (x, y, w, h) in the window's
/// physical pixels; over it the window takes clicks again.
#[tauri::command]
pub fn present_through(app: AppHandle, on: bool, bar: Option<[f64; 4]>) -> Result<(), String> {
    let w = app.get_webview_window(PRESENT_LABEL).ok_or("not drawing")?;
    let gen = stop_watch();
    w.set_ignore_cursor_events(on).map_err(|e| e.to_string())?;
    let (Some(b), true) = (bar, on) else {
        return Ok(());
    };
    let origin = w.outer_position().map_err(|e| e.to_string())?;
    // A few pixels of slack around the bar.
    let bar = MonRect::new(origin.x + b[0].floor() as i32 - 4, origin.y + b[1].floor() as i32 - 4, b[2].ceil() as i32 + 8, b[3].ceil() as i32 + 8);
    std::thread::spawn(move || {
        let mut through = true;
        while WATCH.load(Ordering::SeqCst) == gen {
            std::thread::sleep(Duration::from_millis(40));
            let Some(p) = cursor_now() else { continue };
            let want = !bar.contains(p);
            if want != through {
                through = want;
                if w.set_ignore_cursor_events(through).is_err() {
                    break; // the window is gone
                }
            }
        }
    });
    Ok(())
}

/// Ends drawing on screen.
#[tauri::command]
pub fn present_close(app: AppHandle) {
    // The window is closed, and destroyed when it will not close.
    reset(&app);
    // The control bar's Draw button follows it.
    crate::recording::emit_state(&app);
}

/// Draw on screen is open.
pub fn is_open() -> bool {
    INFO.lock().is_some()
}

/// Snips the screen with the drawing on it: the regular snip overlay opens
/// over everything (the page hides its toolbar first). Returns once the
/// screen is frozen, so the page can show its toolbar again.
#[tauri::command]
pub async fn present_snip(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(PRESENT_LABEL) {
        // The snip's own window takes the clicks; this one stays as it is.
        stop_watch();
        let _ = w.set_ignore_cursor_events(false);
    }
    crate::snip::begin_with(app, false, "shot");
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if crate::snip::frozen() {
            break;
        }
    }
    Ok(())
}

/// Stops the mouse-mode watcher; returns the new generation.
fn stop_watch() -> u64 {
    WATCH.fetch_add(1, Ordering::SeqCst) + 1
}

#[cfg(windows)]
fn cursor_now() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT::default();
    unsafe { GetCursorPos(&mut p).ok()? };
    Some((p.x, p.y))
}

#[cfg(not(windows))]
fn cursor_now() -> Option<(i32, i32)> {
    None
}
