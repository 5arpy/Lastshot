//! The thin frame around the area being recorded.
//!
//! A tiny native window (no web page: it shows at once and costs nothing),
//! always on top, never focused, never in Alt+Tab, and left out of every
//! capture. Dragging the ring or its "Drag to move" grip moves the recorded
//! area live (same size); the bar's lock makes it click-through instead. It is only a ring: its window region is the outline
//! and nothing else, drawn just outside the recorded pixels, so it does not
//! cover the picture. Red while recording, amber while paused.
//!
//! Where the area touches the edge of its screen, that side of the ring is
//! drawn on the inside (it is left out of captures anyway), so the frame is
//! always whole.
//!
//! The window lives on the main thread (the one with the message loop);
//! every call here is queued to it.

use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};

use tauri::AppHandle;

use crate::snip_geo::MonRect;

/// The frame's window (0 = none).
static FRAME: AtomicIsize = AtomicIsize::new(0);
static PAUSED: AtomicBool = AtomicBool::new(false);

/// The ring's window (0 = none), for the full-screen watcher.
pub fn hwnd() -> isize {
    FRAME.load(Ordering::Relaxed)
}

/// Outline thickness at 100 % scaling.
const THICKNESS: i32 = 3;

/// Tests that look at the screen with a screenshot can ask for the frame
/// and the control bar to be in captures (`LASTSHOT_SHOW_IN_CAPTURE=1`), to
/// see where they are. Never set in normal use.
pub fn shown_in_captures() -> bool {
    std::env::var("LASTSHOT_SHOW_IN_CAPTURE").as_deref() == Ok("1")
}

/// The ring for `area` on `screen` (both desktop pixels): its outer
/// rectangle and the hole in it. Sides that would leave the screen move
/// inside the area instead.
pub fn ring(area: MonRect, screen: MonRect, t: i32) -> (MonRect, MonRect) {
    let side = |edge: i32, out: i32, limit_ok: bool| if limit_ok { (out, edge) } else { (edge, edge - (out - edge)) };
    // (outer, inner) per side; "out" is the edge moved outward by t.
    let (ol, il) = side(area.x, area.x - t, area.x - t >= screen.x);
    let (ot, it) = side(area.y, area.y - t, area.y - t >= screen.y);
    let (or, ir) = side(area.right(), area.right() + t, area.right() + t <= screen.right());
    let (ob, ib) = side(area.bottom(), area.bottom() + t, area.bottom() + t <= screen.bottom());
    (MonRect::new(ol, ot, or - ol, ob - ot), MonRect::new(il, it, ir - il, ib - it))
}

/// Shows the frame around `area` (desktop pixels), replacing an old one.
pub fn show(app: &AppHandle, area: (i32, i32, i32, i32)) {
    PAUSED.store(false, Ordering::Relaxed);
    let offscreen = crate::startup::test_offscreen();
    // As thick as the area's screen is scaled.
    let scale = app
        .monitor_from_point((area.0 + area.2 / 2) as f64, (area.1 + area.3 / 2) as f64)
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let t = ((THICKNESS as f64 * scale).round() as i32).max(2);
    let _ = APP.set(app.clone());
    let _ = app.run_on_main_thread(move || {
        #[cfg(windows)]
        imp::show(MonRect::new(area.0, area.1, area.2, area.3), t, scale, offscreen);
        #[cfg(not(windows))]
        let _ = (area, t, scale, offscreen);
    });
}

/// Red (recording) or amber (paused).
pub fn set_paused(app: &AppHandle, paused: bool) {
    if PAUSED.swap(paused, Ordering::Relaxed) == paused || FRAME.load(Ordering::Relaxed) == 0 {
        return;
    }
    let _ = app.run_on_main_thread(|| {
        #[cfg(windows)]
        imp::repaint();
    });
}

/// Takes the frame away.
pub fn hide(app: &AppHandle) {
    if FRAME.load(Ordering::Relaxed) == 0 {
        return;
    }
    let _ = app.run_on_main_thread(|| {
        #[cfg(windows)]
        imp::hide();
    });
}

/// The frame can be dragged (false) or lets every click through (true).
static LOCKED: AtomicBool = AtomicBool::new(false);
/// The app, for the window procedure (a drag moves the recorded area).
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

pub fn locked() -> bool {
    LOCKED.load(Ordering::Relaxed)
}

/// Locks the frame (clicks go through, it cannot be moved) or unlocks it.
pub fn set_locked(app: &AppHandle, on: bool) {
    LOCKED.store(on, Ordering::Relaxed);
    let _ = app.run_on_main_thread(|| {
        #[cfg(windows)]
        imp::apply_lock();
    });
}

/// The grip's place for a ring whose outer rectangle is `outer` on
/// `screen`: above the top left corner, or just inside it when the area
/// touches the top of the screen. (x, y, w, h), desktop pixels.
pub fn grip(outer: MonRect, screen: MonRect, w: i32, h: i32) -> MonRect {
    let y = if outer.y - h >= screen.y { outer.y - h } else { outer.y };
    MonRect::new(outer.x, y, w.min(outer.w.max(w)), h)
}

#[cfg(windows)]
mod imp {
    use super::*;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CombineRgn, CreateFontW, CreateRectRgn, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect, GetMonitorInfoW,
        InvalidateRect, MonitorFromRect, SelectObject, SetBkMode, SetTextColor, SetWindowRgn, DT_CENTER, DT_SINGLELINE, DT_VCENTER, HBRUSH, HFONT,
        MONITORINFO, MONITOR_DEFAULTTONEAREST, PAINTSTRUCT, RGN_DIFF, RGN_OR, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, GetWindowLongPtrW, GetWindowRect, LoadCursorW, RegisterClassW, SetCursor,
        SetLayeredWindowAttributes, SetWindowLongPtrW, ShowWindow, GWL_EXSTYLE, HTCAPTION, HTTRANSPARENT, IDC_SIZEALL,
        LWA_ALPHA, SW_SHOWNOACTIVATE, WM_ERASEBKGND, WM_EXITSIZEMOVE, WM_MOVING, WM_NCHITTEST, WM_PAINT, WM_SETCURSOR,
        WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
    };

    const CLASS: PCWSTR = w!("LastshotAreaFrame");

    /// The window's geometry, kept for painting and dragging.
    #[derive(Clone, Copy)]
    struct Geo {
        /// The window's rectangle (desktop px).
        win: MonRect,
        /// The ring's outer rectangle and the recorded area, relative to `win`.
        outer: MonRect,
        inner: MonRect,
        /// The grip, relative to `win`.
        grip: MonRect,
        /// The area's screen (desktop px).
        screen: MonRect,
        t: i32,
        scale: f64,
    }
    static GEO: parking_lot::Mutex<Option<Geo>> = parking_lot::Mutex::new(None);

    /// 0x00BBGGRR
    fn colour() -> COLORREF {
        if PAUSED.load(Ordering::Relaxed) {
            COLORREF(0x0023_A6F5) // amber #F5A623
        } else {
            COLORREF(0x004F_4DFF) // red #FF4D4F
        }
    }

    fn rect(r: MonRect) -> RECT {
        RECT { left: r.x, top: r.y, right: r.right(), bottom: r.bottom() }
    }

    unsafe fn paint(hwnd: HWND) {
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut ps);
        let Some(g) = *GEO.lock() else {
            let _ = EndPaint(hwnd, &ps);
            return;
        };
        // A dark hairline outside and inside keeps the ring visible on any
        // background; the colour fills the middle. The hole is clipped by
        // the window region.
        let dark = CreateSolidBrush(COLORREF(0x0018_1818));
        FillRect(dc, &rect(g.outer), dark);
        let b: HBRUSH = CreateSolidBrush(colour());
        let (o, t) = (g.outer, g.t);
        if t >= 3 {
            for bar in [
                MonRect::new(o.x + 1, o.y + 1, o.w - 2, t - 2),
                MonRect::new(o.x + 1, o.bottom() - t + 1, o.w - 2, t - 2),
                MonRect::new(o.x + 1, o.y + 1, t - 2, o.h - 2),
                MonRect::new(o.right() - t + 1, o.y + 1, t - 2, o.h - 2),
            ] {
                FillRect(dc, &rect(bar), b);
            }
        } else {
            FillRect(dc, &rect(o), b);
        }
        // The grip: "drag to move" (or a lock when locked).
        if !locked() {
            FillRect(dc, &rect(g.grip), b);
            let px = -((12.0 * g.scale).round() as i32);
            let font: HFONT = CreateFontW(px, 0, 0, 0, 600, 0, 0, 0, 0, 0, 0, 5, 0, w!("Segoe UI"));
            let old = SelectObject(dc, font);
            SetBkMode(dc, TRANSPARENT);
            SetTextColor(dc, COLORREF(0x00FF_FFFF));
            let mut text: Vec<u16> = "\u{2725} Drag to move".encode_utf16().collect();
            let mut r = rect(g.grip);
            DrawTextW(dc, &mut text, &mut r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
            SelectObject(dc, old);
            let _ = DeleteObject(font);
        }
        let _ = DeleteObject(b);
        let _ = DeleteObject(dark);
        let _ = EndPaint(hwnd, &ps);
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_ERASEBKGND => LRESULT(1),
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            // The ring and the grip move the window (Windows' own drag).
            WM_NCHITTEST => LRESULT(if locked() { HTTRANSPARENT as isize } else { HTCAPTION as isize }),
            WM_SETCURSOR => {
                if let Ok(c) = LoadCursorW(None, IDC_SIZEALL) {
                    SetCursor(c);
                }
                LRESULT(1)
            }
            // While dragging: the area stays on its screen and the recording
            // follows at once.
            WM_MOVING => {
                let r = &mut *(lparam.0 as *mut RECT);
                // Copied out first: a guard in the `if let` would live through
                // the body (and anything it calls that looks at GEO waits forever).
                let geo = *GEO.lock();
                if let (Some(g), Some(app)) = (geo, APP.get()) {
                    let want = (r.left + g.inner.x, r.top + g.inner.y);
                    if let Some((x, y)) = crate::recording::move_area_to(app, want.0, want.1, g.screen) {
                        let (dx, dy) = (x - want.0, y - want.1);
                        r.left += dx;
                        r.right += dx;
                        r.top += dy;
                        r.bottom += dy;
                    } else {
                        // Cannot move (a cut made after the stop): stay.
                        *r = rect(g.win);
                    }
                }
                LRESULT(1)
            }
            WM_EXITSIZEMOVE => {
                let mut wr = RECT::default();
                let _ = GetWindowRect(hwnd, &mut wr);
                let geo = *GEO.lock();
                if let (Some(g), Some(app)) = (geo, APP.get()) {
                    let area = MonRect::new(wr.left + g.inner.x, wr.top + g.inner.y, g.inner.w, g.inner.h);
                    let app = app.clone();
                    // Redrawn for the new place (sides at a screen edge go
                    // inside) once this message is done: run_on_main_thread
                    // runs at once when called on the main thread, so it is
                    // posted from another thread (never destroy this window
                    // inside its own message).
                    std::thread::spawn(move || {
                        let a2 = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            show(area, g.t, g.scale, false);
                            crate::recording::area_moved(&a2);
                        });
                    });
                }
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn show(area: MonRect, t: i32, scale: f64, offscreen: bool) {
        hide();
        unsafe {
            let Ok(module) = GetModuleHandleW(None) else { return };
            static REGISTERED: std::sync::Once = std::sync::Once::new();
            REGISTERED.call_once(|| {
                let class = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: module.into(), lpszClassName: CLASS, ..Default::default() };
                RegisterClassW(&class);
            });
            let rc = rect(area);
            let mon = MonitorFromRect(&rc, MONITOR_DEFAULTTONEAREST);
            let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            let screen = if GetMonitorInfoW(mon, &mut mi).as_bool() {
                let m = mi.rcMonitor;
                MonRect::new(m.left, m.top, m.right - m.left, m.bottom - m.top)
            } else {
                MonRect::new(area.x - 100, area.y - 100, area.w + 200, area.h + 200)
            };
            let (outer, inner) = super::ring(area, screen, t);
            let (gw, gh) = ((118.0 * scale).round() as i32, (20.0 * scale).round() as i32);
            let grip = super::grip(outer, screen, gw, gh);
            // The window holds the ring and the grip.
            let wx = outer.x.min(grip.x);
            let wy = outer.y.min(grip.y);
            let win = MonRect::new(wx, wy, outer.right().max(grip.right()) - wx, outer.bottom().max(grip.bottom()) - wy);
            let rel = |r: MonRect| MonRect::new(r.x - wx, r.y - wy, r.w, r.h);
            let geo = Geo { win, outer: rel(outer), inner: rel(inner), grip: rel(grip), screen, t, scale };
            *GEO.lock() = Some(geo);
            let (x, y) = if offscreen { (-30000, 300) } else { (win.x, win.y) };
            let click_through = if locked() { WS_EX_TRANSPARENT } else { Default::default() };
            let Ok(hwnd) = CreateWindowExW(
                WS_EX_LAYERED | click_through | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                CLASS,
                w!("Lastshot recording frame"),
                WS_POPUP,
                x,
                y,
                win.w,
                win.h,
                None,
                None,
                module,
                None,
            ) else {
                return;
            };
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
            FRAME.store(hwnd.0 as isize, Ordering::Relaxed);
            set_region(hwnd, &geo);
            // Never in a recording, replay or screenshot; out of the way of a
            // full-screen app on its screen (independent flip).
            crate::floating::exclude_hwnd(hwnd.0 as isize);
            crate::floating::watch("area ring", super::hwnd);
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }

    /// Only the ring (and the grip while it can move) is the window.
    unsafe fn set_region(hwnd: HWND, g: &Geo) {
        let o = g.outer;
        let whole = CreateRectRgn(o.x, o.y, o.right(), o.bottom());
        let hole = CreateRectRgn(g.inner.x, g.inner.y, g.inner.right(), g.inner.bottom());
        CombineRgn(whole, whole, hole, RGN_DIFF);
        let _ = DeleteObject(hole);
        if !locked() {
            let gr = CreateRectRgn(g.grip.x, g.grip.y, g.grip.right(), g.grip.bottom());
            CombineRgn(whole, whole, gr, RGN_OR);
            let _ = DeleteObject(gr);
        }
        // The system owns `whole` from here.
        SetWindowRgn(hwnd, whole, true);
    }

    pub fn apply_lock() {
        let h = FRAME.load(Ordering::Relaxed);
        if h == 0 {
            return;
        }
        unsafe {
            let hwnd = HWND(h as _);
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let t = WS_EX_TRANSPARENT.0 as isize;
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, if locked() { ex | t } else { ex & !t });
            let geo = *GEO.lock();
            if let Some(g) = geo {
                set_region(hwnd, &g);
            }
            let _ = InvalidateRect(hwnd, None, true);
        }
    }

    pub fn repaint() {
        let h = FRAME.load(Ordering::Relaxed);
        if h != 0 {
            unsafe {
                let _ = InvalidateRect(HWND(h as _), None, true);
            }
        }
    }

    pub fn hide() {
        let h = FRAME.swap(0, Ordering::Relaxed);
        if h != 0 {
            unsafe {
                let _ = DestroyWindow(HWND(h as _));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: MonRect = MonRect::new(0, 0, 1920, 1080);

    #[test]
    fn the_ring_sits_just_outside_the_area() {
        let (outer, inner) = ring(MonRect::new(100, 200, 640, 360), SCREEN, 3);
        assert_eq!(outer, MonRect::new(97, 197, 646, 366));
        assert_eq!(inner, MonRect::new(100, 200, 640, 360));
    }

    #[test]
    fn sides_at_the_screen_edge_move_inside() {
        // Touches the left and top edges: those two sides are drawn inside.
        let (outer, inner) = ring(MonRect::new(0, 0, 800, 600), SCREEN, 3);
        assert_eq!(outer, MonRect::new(0, 0, 803, 603));
        assert_eq!(inner, MonRect::new(3, 3, 797, 597));
        // Bottom-right corner of a second screen at negative coordinates.
        let left = MonRect::new(-1280, 0, 1280, 1024);
        let (outer, inner) = ring(MonRect::new(-400, 624, 400, 400), left, 2);
        assert_eq!(outer, MonRect::new(-402, 622, 402, 402));
        assert_eq!(inner, MonRect::new(-400, 624, 398, 398));
    }

    #[test]
    fn the_grip_sits_above_the_frame_or_inside_at_the_top() {
        let g = grip(MonRect::new(97, 197, 646, 366), SCREEN, 118, 20);
        assert_eq!(g, MonRect::new(97, 177, 118, 20));
        let g = grip(MonRect::new(0, 0, 803, 603), SCREEN, 118, 20);
        assert_eq!(g, MonRect::new(0, 0, 118, 20));
    }
}
