//! Keyboard focus between Lastshot's windows and the user's apps.
//!
//! **Alt never opens the invisible system menu.** Every window tao makes has
//! WS_SYSMENU, so a lone Alt or F10 while the window itself has the keyboard
//! (after a click on the title bar, for instance), or Alt plus a key that a
//! global shortcut swallowed (Alt+C, Alt+S), ends in WM_SYSCOMMAND /
//! SC_KEYMENU, and the default window procedure puts the window into
//! system-menu mode (seen in the sandbox: GetGUIThreadInfo flags 0xC). Our
//! windows draw their own title bar, so nothing shows, yet the thread is in a
//! menu loop: the next key goes to a menu nobody sees, and Windows does not
//! let other apps take the foreground while a menu is open. Lastshot has no
//! menu bar, so the keyboard menu is dropped; Alt+Space (the window menu)
//! and Alt+F4 still work.
//!
//! **Lastshot never keeps the foreground on a window nobody can see.** The
//! user's "Alt+Tab needs two presses" was, once already, Alt+Tab landing on
//! an invisible Lastshot window (`recording::alt_tab`). A foreground watch
//! (a WinEvent, out of context: no input hook) notes every time the
//! foreground moves to one of our windows. If that window is visible but
//! cannot be seen (cloaked, off every screen, a few pixels big), the
//! foreground goes straight back to the app that had it, and the log says
//! which window it was. Lastshot taking the foreground back within a moment
//! of losing it is logged too, so a case we have not met yet shows up in the
//! user's log with names.

use std::sync::atomic::{AtomicBool, Ordering};

/// Whether a WM_SYSCOMMAND is the keyboard menu that must be dropped:
/// SC_KEYMENU from a lone Alt / F10 (lParam 0) or an Alt+letter mnemonic
/// (no menu bar: it would only beep). Alt+Space (lParam ' ') opens the
/// window menu and is kept.
pub fn drop_sys_command(wparam: usize, lparam: isize) -> bool {
    const SC_KEYMENU: usize = 0xF100;
    (wparam & 0xFFF0) == SC_KEYMENU && lparam != b' ' as isize
}

/// Why a window that has the foreground cannot be seen, if it cannot.
/// `size`: its width and height; `on_screen`: it overlaps a monitor.
pub fn unseen(cloaked: bool, size: (i32, i32), on_screen: bool) -> Option<&'static str> {
    if cloaked {
        Some("cloaked")
    } else if size.0 <= 24 || size.1 <= 24 {
        Some("very small")
    } else if !on_screen {
        Some("off every screen")
    } else {
        None
    }
}

static WATCHING: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
mod imp {
    use parking_lot::Mutex;
    use std::time::Instant;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::Graphics::Gdi::{MonitorFromRect, MONITOR_DEFAULTTONULL};
    use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetGUIThreadInfo, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, SetForegroundWindow, EVENT_SYSTEM_FOREGROUND, GUITHREADINFO, GUI_INMENUMODE, GUI_POPUPMENUMODE,
        WINEVENT_OUTOFCONTEXT, WM_SYSCOMMAND,
    };

    const SUBCLASS_ID: usize = 0x4C53_4B4D; // "LSKM"

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _id: usize, _data: usize) -> LRESULT {
        if msg == WM_SYSCOMMAND && super::drop_sys_command(wparam.0, lparam.0) {
            return LRESULT(0);
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    /// # Safety
    /// `h` is a top-level window of this process; call on its thread.
    /// Setting it twice only refreshes it.
    pub unsafe fn install(h: isize) {
        let _ = SetWindowSubclass(HWND(h as _), Some(proc), SUBCLASS_ID, 0);
    }

    /// The last foreground window: handle, ours, since when.
    struct Last {
        hwnd: isize,
        ours: bool,
        at: Instant,
    }
    static LAST: Mutex<Option<Last>> = Mutex::new(None);

    unsafe fn pid_of(h: HWND) -> u32 {
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, Some(&mut pid));
        pid
    }

    /// Class (and, for our own windows, title): never a message to another
    /// app's window, which could hang on a frozen app.
    unsafe fn describe(h: HWND, ours: bool) -> String {
        let mut c = [0u16; 128];
        let n = GetClassNameW(h, &mut c).max(0) as usize;
        let class = String::from_utf16_lossy(&c[..n]);
        if !ours {
            let exe = crate::foreground::exe_of_pid(pid_of(h)).unwrap_or_default();
            return format!("{exe} [{class}]");
        }
        let mut t = [0u16; 128];
        let n = GetWindowTextW(h, &mut t).max(0) as usize;
        format!("\"{}\" [{class}]", String::from_utf16_lossy(&t[..n]))
    }

    unsafe fn menu_open(h: HWND) -> bool {
        let tid = GetWindowThreadProcessId(h, None);
        let mut g = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
        GetGUIThreadInfo(tid, &mut g).is_ok() && (g.flags.0 & (GUI_INMENUMODE.0 | GUI_POPUPMENUMODE.0)) != 0
    }

    unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _event: u32, hwnd: HWND, id_object: i32, _: i32, _: u32, _: u32) {
        if hwnd.is_invalid() || id_object != 0 {
            return;
        }
        let ours = pid_of(hwnd) == std::process::id();
        let now = Instant::now();
        let prev = LAST.lock().replace(Last { hwnd: hwnd.0 as isize, ours, at: now });
        // While a hub is over a game (and a moment after): every change of
        // the window in front, ours or not (who takes it from the game).
        if crate::snip::hub_watch() {
            log::info!(
                "[focus] in front now: {} (was {})",
                describe(hwnd, ours),
                prev.as_ref().map_or("nothing known".into(), |p| describe(HWND(p.hwnd as _), p.ours))
            );
        }
        if !ours {
            return;
        }
        let Some(prev) = prev else { return };
        // A Lastshot window took the foreground from the game just after its
        // hub closed, unasked (no "Open in Lastshot"): the game gets it back
        // at once (it would minimise or leave full screen).
        if !prev.ours && crate::snip::foreground_leak(prev.hwnd) && IsWindow(HWND(prev.hwnd as _)).as_bool() {
            log::warn!("[focus] {} took the foreground from the game right after the hub closed, unasked: given back", describe(hwnd, true));
            let _ = SetForegroundWindow(HWND(prev.hwnd as _));
            return;
        }
        // Hidden windows (the tray's menu owner) and menus are normal.
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() || menu_open(hwnd) {
            return;
        }
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, 4);
        let mut r = RECT::default();
        let _ = GetWindowRect(hwnd, &mut r);
        let on_screen = !MonitorFromRect(&r, MONITOR_DEFAULTTONULL).is_invalid();
        // Only an app's own cloak counts: the shell cloaks windows on other
        // virtual desktops, and one may get the foreground while its desktop
        // slides in.
        let self_cloaked = cloaked & 1 != 0 && cloaked & 2 == 0;
        if let Some(why) = super::unseen(self_cloaked, (r.right - r.left, r.bottom - r.top), on_screen) {
            let back = HWND(prev.hwnd as _);
            let can = !prev.ours && IsWindow(back).as_bool() && IsWindowVisible(back).as_bool();
            log::warn!(
                "[focus] the foreground went to a Lastshot window that cannot be seen ({why}): {}; {}",
                describe(hwnd, true),
                if can { format!("handed back to {}", describe(back, false)) } else { "nothing to hand it back to".into() }
            );
            if can {
                let _ = SetForegroundWindow(back);
            }
            return;
        }
        // Every activation a Lastshot window takes from another app is in
        // the log (a full-screen game minimises on losing it).
        if !prev.ours {
            log::info!("[focus] {} took the foreground from {}", describe(hwnd, true), describe(HWND(prev.hwnd as _), false));
        }
        // Lastshot took the foreground back a moment after losing it: who,
        // from whom (a user who clicked us back is normal; Alt+Tab is not).
        if !prev.ours {
            let away = now.duration_since(prev.at).as_millis();
            if away < 700 {
                log::info!(
                    "[focus] back to {} {away} ms after {} took the foreground",
                    describe(hwnd, true),
                    describe(HWND(prev.hwnd as _), false)
                );
            }
        }
    }

    /// # Safety
    /// Call on the UI thread (it has the message loop the hook needs).
    pub unsafe fn watch() {
        let hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(on_foreground), 0, 0, WINEVENT_OUTOFCONTEXT);
        if hook.is_invalid() {
            log::warn!("[focus] foreground watch not available");
        }
    }
}

/// Drops the keyboard menu on this window (see the module notes). Call on
/// the UI thread (window events are). Cheap and safe to repeat: setting the
/// same subclass again only refreshes it.
pub fn guard_alt(win: &tauri::Window) {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        unsafe { imp::install(h.0 as isize) };
    }
    #[cfg(not(windows))]
    let _ = win;
}

/// Starts the foreground watch once (see the module notes). Test copies
/// keep their windows off screen on purpose and never take the foreground,
/// so they are left out.
pub fn watch(app: &tauri::AppHandle) {
    if crate::startup::test_offscreen() || WATCHING.swap(true, Ordering::AcqRel) {
        return;
    }
    #[cfg(windows)]
    let _ = app.run_on_main_thread(|| unsafe { imp::watch() });
    #[cfg(not(windows))]
    let _ = app;
}

#[cfg(test)]
mod tests {
    use super::{drop_sys_command, unseen};

    #[test]
    fn only_the_keyboard_menu_is_dropped() {
        assert!(drop_sys_command(0xF100, 0)); // lone Alt / F10
        assert!(drop_sys_command(0xF100 | 0x2, 0)); // low bits are system use
        assert!(drop_sys_command(0xF100, b's' as isize)); // Alt+S mnemonic: would beep
        assert!(!drop_sys_command(0xF100, b' ' as isize)); // Alt+Space: window menu
        assert!(!drop_sys_command(0xF060, 0)); // SC_CLOSE (Alt+F4)
        assert!(!drop_sys_command(0xF020, 0)); // SC_MINIMIZE
        assert!(!drop_sys_command(0xF120, 0)); // SC_RESTORE
    }

    #[test]
    fn windows_nobody_can_see() {
        assert_eq!(unseen(false, (1280, 800), true), None);
        assert_eq!(unseen(false, (300, 40), true), None); // the control bar
        assert_eq!(unseen(true, (1280, 800), true), Some("cloaked"));
        assert_eq!(unseen(false, (16, 16), true), Some("very small"));
        assert_eq!(unseen(false, (1, 1), true), Some("very small"));
        assert_eq!(unseen(false, (1280, 800), false), Some("off every screen"));
    }
}
