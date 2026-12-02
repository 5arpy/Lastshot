//! The big number of a recording countdown, on the screen being recorded.
//!
//! A tiny native window (like the area frame): a dark rounded square with the
//! seconds left, always on top, never focused, click-through, never in Alt+Tab
//! and left out of every capture (so it is not in the recording that starts
//! right after it). It is only shown when no full-screen app is in front on
//! that screen: a topmost window over a full-screen game would knock it out
//! of independent flip, and the countdown never takes the focus from a game.
//! Over a full-screen app the countdown is the bar and the tray only.
//!
//! The window lives on the main thread (the one with the message loop); every
//! call here is queued to it.

use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};

use tauri::AppHandle;

/// The overlay's window (0 = none).
static WIN: AtomicIsize = AtomicIsize::new(0);
/// The overlay's window (0 = none), for the capture setting.
pub fn hwnd() -> isize {
    WIN.load(Ordering::Relaxed)
}
/// The number it shows.
static NUMBER: AtomicU32 = AtomicU32::new(0);

/// Side of the square at 100 % scaling.
const SIDE: i32 = 170;

/// Whether the overlay may be shown on `screen` (left, top, right, bottom)
/// given what is in front: not when a full-screen app fills that screen.
pub fn allowed_over(front_screen: Option<(i32, i32, i32, i32)>, screen: (i32, i32, i32, i32)) -> bool {
    front_screen != Some(screen)
}

/// A window rectangle that covers the whole screen.
pub fn covers(win: (i32, i32, i32, i32), screen: (i32, i32, i32, i32)) -> bool {
    win.0 <= screen.0 && win.1 <= screen.1 && win.2 >= screen.2 && win.3 >= screen.3
}

/// Windows' "a full-screen app is running" state (QUNS) names no screen: it
/// is about the app in front, so it counts for the screen that app is on
/// (`front`), never for every screen (a full-screen game on screen 1 made
/// screen 2 look covered too, so the save card never went there). When the
/// front's screen is not known it counts everywhere (the safe side). Pure.
pub fn state_counts_for(front: Option<(i32, i32, i32, i32)>, screen: (i32, i32, i32, i32)) -> bool {
    front.map_or(true, |f| f == screen)
}

/// Whether anything covers `screen` the way a full-screen game does: any
/// visible window of another program (the one in front or not, so a game on
/// this screen counts while Discord has the focus on another), or Windows'
/// own "full-screen Direct3D / presentation" state for the screen of the app
/// in front. A topmost overlay there could take the game out of independent
/// flip.
pub fn game_covers(screen: (i32, i32, i32, i32)) -> bool {
    #[cfg(windows)]
    {
        imp::game_covers(screen)
    }
    #[cfg(not(windows))]
    {
        let _ = screen;
        false
    }
}

/// The square's top-left corner: centred on `screen`.
pub fn place(screen: (i32, i32, i32, i32), side: i32) -> (i32, i32) {
    (screen.0 + (screen.2 - screen.0 - side) / 2, screen.1 + (screen.3 - screen.1 - side) / 2)
}

/// Shows the number `n` centred on `screen` (desktop pixels), or changes it.
pub fn show(app: &AppHandle, screen: (i32, i32, i32, i32), n: u32) {
    NUMBER.store(n, Ordering::Relaxed);
    if WIN.load(Ordering::Relaxed) != 0 {
        let _ = app.run_on_main_thread(|| {
            #[cfg(windows)]
            imp::repaint();
        });
        return;
    }
    let scale = app
        .monitor_from_point(((screen.0 + screen.2) / 2) as f64, ((screen.1 + screen.3) / 2) as f64)
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let offscreen = crate::startup::test_offscreen();
    let _ = app.run_on_main_thread(move || {
        #[cfg(windows)]
        imp::show(screen, scale, offscreen);
        #[cfg(not(windows))]
        let _ = (screen, scale, offscreen);
    });
}

/// Takes the overlay away.
pub fn hide(app: &AppHandle) {
    let _ = app.run_on_main_thread(|| {
        #[cfg(windows)]
        imp::hide();
    });
}

#[cfg(windows)]
mod imp {
    use super::*;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect, InvalidateRect, SelectObject,
        SetBkMode, SetTextColor, SetWindowRgn, DT_CENTER, DT_SINGLELINE, DT_VCENTER, PAINTSTRUCT, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, SetLayeredWindowAttributes, ShowWindow, HTTRANSPARENT,
        LWA_ALPHA, SW_SHOWNOACTIVATE, WM_ERASEBKGND, WM_NCHITTEST, WM_PAINT, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
    };

    const CLASS: PCWSTR = w!("LastshotCountdown");

    static SIZE: AtomicU32 = AtomicU32::new(SIDE as u32);

    unsafe fn paint(hwnd: HWND) {
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut ps);
        let side = SIZE.load(Ordering::Relaxed) as i32;
        let back = CreateSolidBrush(COLORREF(0x0032_2A22)); // #222A32
        FillRect(dc, &RECT { left: 0, top: 0, right: side, bottom: side }, back);
        let font = CreateFontW(-(side * 62 / 100), 0, 0, 0, 700, 0, 0, 0, 0, 0, 0, 5, 0, w!("Segoe UI"));
        let old = SelectObject(dc, font);
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, COLORREF(0x00FF_FFFF));
        let mut text: Vec<u16> = NUMBER.load(Ordering::Relaxed).to_string().encode_utf16().collect();
        let mut r = RECT { left: 0, top: 0, right: side, bottom: side };
        DrawTextW(dc, &mut text, &mut r, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
        SelectObject(dc, old);
        let _ = DeleteObject(font);
        let _ = DeleteObject(back);
        let _ = EndPaint(hwnd, &ps);
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_ERASEBKGND => LRESULT(1),
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            // Every click goes to what is under it.
            WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn game_covers(screen: (i32, i32, i32, i32)) -> bool {
        use windows::Win32::Foundation::BOOL;
        use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
        use windows::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN};
        use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetClassNameW, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible};
        unsafe {
            if let Ok(st) = SHQueryUserNotificationState() {
                if (st == QUNS_RUNNING_D3D_FULL_SCREEN || st == QUNS_PRESENTATION_MODE || st == QUNS_BUSY) && state_counts_for(front_monitor(), screen) {
                    return true;
                }
            }
            struct Ctx {
                screen: (i32, i32, i32, i32),
                found: bool,
            }
            unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
                let ctx = &mut *(l.0 as *mut Ctx);
                if !IsWindowVisible(h).as_bool() || IsIconic(h).as_bool() {
                    return BOOL(1);
                }
                let mut pid = 0u32;
                GetWindowThreadProcessId(h, Some(&mut pid));
                if pid == std::process::id() {
                    return BOOL(1);
                }
                let mut r = RECT::default();
                if GetWindowRect(h, &mut r).is_err() || !covers((r.left, r.top, r.right, r.bottom), ctx.screen) {
                    return BOOL(1);
                }
                let mut cls = [0u16; 64];
                let n = GetClassNameW(h, &mut cls).max(0) as usize;
                if crate::frames::is_shell_class(&String::from_utf16_lossy(&cls[..n])) {
                    return BOOL(1);
                }
                let mut cloaked = 0u32;
                let _ = DwmGetWindowAttribute(h, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, 4);
                if cloaked == 0 {
                    ctx.found = true;
                    return BOOL(0);
                }
                BOOL(1)
            }
            let mut ctx = Ctx { screen, found: false };
            let _ = EnumWindows(Some(each), LPARAM(&mut ctx as *mut Ctx as isize));
            ctx.found
        }
    }

    /// The screen (left, top, right, bottom) of the window in front.
    fn front_monitor() -> Option<(i32, i32, i32, i32)> {
        use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONULL};
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        unsafe {
            let fg = GetForegroundWindow();
            if fg.0.is_null() {
                return None;
            }
            let mon = MonitorFromWindow(fg, MONITOR_DEFAULTTONULL);
            if mon.0.is_null() {
                return None;
            }
            let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            GetMonitorInfoW(mon, &mut mi).as_bool().then(|| (mi.rcMonitor.left, mi.rcMonitor.top, mi.rcMonitor.right, mi.rcMonitor.bottom))
        }
    }

    pub fn show(screen: (i32, i32, i32, i32), scale: f64, offscreen: bool) {
        hide();
        unsafe {
            let Ok(module) = GetModuleHandleW(None) else { return };
            static REGISTERED: std::sync::Once = std::sync::Once::new();
            REGISTERED.call_once(|| {
                let class = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: module.into(), lpszClassName: CLASS, ..Default::default() };
                RegisterClassW(&class);
            });
            let side = ((SIDE as f64 * scale).round() as i32).max(80);
            SIZE.store(side as u32, Ordering::Relaxed);
            let (x, y) = if offscreen { (-30000, 300) } else { place(screen, side) };
            let Ok(hwnd) = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                CLASS,
                w!("Lastshot countdown"),
                WS_POPUP,
                x,
                y,
                side,
                side,
                None,
                None,
                module,
                None,
            ) else {
                return;
            };
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 235, LWA_ALPHA);
            let corner = side / 5;
            // The system owns the region from here.
            SetWindowRgn(hwnd, CreateRoundRectRgn(0, 0, side + 1, side + 1, corner, corner), true);
            WIN.store(hwnd.0 as isize, Ordering::Relaxed);
            // Never in the recording that starts right after it.
            if !crate::floating::exclude_hwnd(hwnd.0 as isize) {
                // Windows before 2004 can't leave a window out of captures: no overlay then.
                let _ = DestroyWindow(hwnd);
                WIN.store(0, Ordering::Relaxed);
                return;
            }
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }

    pub fn repaint() {
        let h = WIN.load(Ordering::Relaxed);
        if h != 0 {
            unsafe {
                let _ = InvalidateRect(HWND(h as _), None, false);
            }
        }
    }

    pub fn hide() {
        let h = WIN.swap(0, Ordering::Relaxed);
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

    #[test]
    fn it_is_centred_on_the_recorded_screen_even_left_of_the_main_one() {
        assert_eq!(place((0, 0, 1920, 1080), 170), (875, 455));
        assert_eq!(place((-1280, 0, 0, 1024), 170), (-725, 427));
    }

    #[test]
    fn windows_full_screen_state_counts_only_for_the_screen_in_front() {
        let game = (0, 0, 1920, 1080);
        let side = (1920, 0, 3840, 1080);
        assert!(state_counts_for(Some(game), game), "the game's own screen is covered");
        assert!(!state_counts_for(Some(game), side), "the other screen stays free for the save card");
        assert!(state_counts_for(None, side), "front unknown: the safe side");
    }

    #[test]
    fn a_window_over_the_whole_screen_counts() {
        let s = (0, 0, 1920, 1080);
        assert!(covers((0, 0, 1920, 1080), s));
        assert!(covers((-8, -8, 1928, 1088), s));
        assert!(!covers((0, 0, 1920, 1040), s), "a maximised window above the taskbar is not full screen");
        assert!(!covers((1920, 0, 3840, 1080), s));
    }

    #[test]
    fn a_full_screen_app_on_that_screen_means_no_overlay() {
        let s = (0, 0, 1920, 1080);
        assert!(allowed_over(None, s));
        assert!(allowed_over(Some((1920, 0, 3840, 1080)), s), "a game on the other screen does not matter");
        assert!(!allowed_over(Some(s), s));
    }
}
