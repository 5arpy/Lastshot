//! The live hub's mouse and keys, without the focus, on a thread of its own.
//!
//! Over a full-screen game the hub is drawn without the activation (the game
//! would minimise on losing it). A click on WebView2 activates its host even
//! with WS_EX_NOACTIVATE (the click lands on the browser process's child
//! window, which takes the focus; see frame_quiet.rs), so the hub's layer is
//! click-through and this window of our own lies over it: nearly invisible
//! (layered, alpha 1), topmost, WS_EX_NOACTIVATE, and it answers
//! WM_MOUSEACTIVATE with MA_NOACTIVATE. It never calls SetFocus. Mouse moves
//! (at most one per 8 ms), presses, double clicks, releases and both wheels
//! go to the hub's page (`lastshot://hub-mouse`, client pixels), which plays
//! them on its elements.
//!
//! Over a visible game a low-level mouse hook runs while the hub is up (never
//! during play): a press or a wheel turn over the hub's widgets is the hub's
//! and never reaches the game, everything else (and every move) goes on.
//! The window's region is only the widgets (their cursor). The hook passes
//! everything through while another window than the game is in front (Alt+
//! Tab's switcher, Start), and a hook Windows dropped (it timed out) is
//! noticed and given up: the window's own mouse messages take over.
//!
//! The hub's own keys (Esc, the clip lengths, the screenshot) are registered
//! here with RegisterHotKey on this window, not through the global-shortcut
//! plugin: a key handled inside the plugin's handler that unregisters keys
//! deadlocks (the plugin holds its shortcut table's lock while it runs the
//! handler; build 3287755 froze on Esc that way).
//!
//! Nothing here can ever trap the mouse or the keys:
//! - the thread runs its own message loop, so a stuck UI thread does not
//!   stop it;
//! - Esc takes the window and every key down at once, here, before anything
//!   else runs, then asks the app to close the hub;
//! - a heartbeat: the UI thread pings every 500 ms while the hub is up; after
//!   3 s with no ping, the window and keys go down on their own;
//! - the page gets 700 ms to answer Esc (it closes an open popover first);
//!   with no answer, or on a second Esc meanwhile, everything goes down too;
//! - each input thread keeps its own hook handle and removes it itself on
//!   every way out (close, Esc, no heartbeat, the thread ending, a quick
//!   reopen's new thread taking over); a hook whose thread stopped answering
//!   (no tick for 2 s) is removed from outside by the UI thread's heartbeat;
//! - the thread never waits on the app: what it tells goes through a channel
//!   to a thread of its own, so a slow page or event loop can never hold up
//!   the mouse hook (every mouse event of the PC waits for the hook).
//!
//! A screen change (resolution, arrangement, DPI) is told as `Out::Screen`:
//! the hub re-places itself on the game's screen as it is now.

use serde::Serialize;

/// One mouse event for the page.
#[derive(Clone, Serialize)]
pub struct HubMouse {
    /// "move", "down", "up", "wheel", "hwheel", "leave".
    pub t: &'static str,
    /// Client pixels (physical).
    pub x: i32,
    pub y: i32,
    /// 0 left, 1 middle, 2 right.
    pub b: u8,
    /// Wheel: + away from the user (or to the right), 120 a notch.
    pub d: i32,
    /// Clicks in a row (2: a double click's second press).
    pub n: u8,
}

pub const EVT_HUB_MOUSE: &str = "lastshot://hub-mouse";
/// Esc was pressed: the page closes an open popover (and answers "kept") or
/// asks for the hub to close.
pub const EVT_HUB_ESC: &str = "lastshot://hub-esc";

/// One of the hub's own keys.
#[derive(Clone, Debug)]
pub struct HubKey {
    /// MOD_ALT 1, MOD_CONTROL 2, MOD_SHIFT 4, MOD_WIN 8.
    pub mods: u32,
    pub vk: u32,
    /// What it is called on screen ("Ctrl+Alt+1", "Esc").
    pub name: String,
    /// Passed back to `snip::on_live_key`.
    pub action: u8,
}

/// What the input thread tells its caller. Type-erased (a closure the hub
/// gives), so this file holds no app handle: unit tests run the real thread
/// and window without the app.
pub enum Out {
    /// For the page.
    Mouse(HubMouse),
    /// Esc: the page closes a popover first, or asks for the hub to close.
    Esc,
    /// One of the other keys (its action id): done on a worker.
    Key(u8),
    /// The input went down on its own (why): the hub closes, on a worker.
    Gone(&'static str),
    /// The screens changed (resolution, arrangement or scaling) while the
    /// hub was up: it re-places itself.
    Screen,
}

/// Why the input went down when the page stopped answering (the hub says so
/// once, in a notification: the user did nothing wrong).
pub const GONE_NO_ANSWER: &str = "Esc (the page did not answer)";
pub const GONE_NO_HEARTBEAT: &str = "no heartbeat";
pub const GONE_NO_HOOK: &str = "the mouse hook could not be set";

/// Esc while an earlier Esc still waits for the page's answer: the hub goes
/// at once (pure: unit tested). `pending_at`: when the earlier one came (0: none).
pub(crate) fn esc_twice(pending_at: u64, now: u64) -> bool {
    pending_at != 0 && now.saturating_sub(pending_at) <= 700
}

/// The input thread stopped answering while it holds a hook: its last tick
/// (ms) and now. Its timer ticks every 250 ms.
pub(crate) fn thread_stuck(hooked: bool, last_tick: u64, now: u64) -> bool {
    hooked && last_tick != 0 && now.saturating_sub(last_tick) > 2_000
}

/// The heartbeat asks every 500 ms: a gap over 1.5 s since its last ask
/// means the whole app was paused (sleep and wake), not the input thread.
pub(crate) fn judge_skipped(last_judged: u64, now: u64) -> bool {
    last_judged != 0 && now.saturating_sub(last_judged) > 1_500
}

pub type Sink = std::sync::Arc<dyn Fn(Out) + Send + Sync>;

/// The action id of Esc (its own path: it closes, whatever else is stuck).
pub const ACTION_ESC: u8 = 0;

/// The modifier bits for a "Ctrl+Alt" style string.
pub fn mods_of(text: &str) -> u32 {
    let mut m = 0;
    for p in text.split('+').map(|p| p.trim().to_ascii_lowercase()) {
        m |= match p.as_str() {
            "alt" => 1,
            "ctrl" | "control" => 2,
            "shift" => 4,
            "win" | "super" | "meta" => 8,
            _ => 0,
        };
    }
    m
}

/// What the mouse hook does with one event (pure: unit tested).
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Decision {
    /// The game never gets it.
    pub swallow: bool,
    /// Told to the hub: (kind, button).
    pub post: Option<(u8, u8)>,
    /// The buttons held on the hub after it.
    pub held: u32,
}

pub(crate) const K_MOVE: u8 = 1;
pub(crate) const K_DOWN: u8 = 2;
pub(crate) const K_UP: u8 = 3;
pub(crate) const K_WHEEL: u8 = 4;
pub(crate) const K_HWHEEL: u8 = 5;

/// A low-level mouse event (`msg`: WM_*), over the hub's areas or not, with
/// the buttons pressed on the hub: what happens to it. Moves always go on
/// (swallowing one would stop the cursor) and are told to the hub; a press
/// over the hub is the hub's and so is its release, wherever it ends; the
/// wheel over the hub is the hub's; all else is the game's.
pub(crate) fn decide(msg: u32, xbutton: u16, over: bool, held: u32) -> Decision {
    const MOVE: u32 = 0x0200;
    let (down, up, b) = match msg {
        0x0201 => (true, false, 0u8),
        0x0202 => (false, true, 0),
        0x0204 => (true, false, 2),
        0x0205 => (false, true, 2),
        0x0207 => (true, false, 1),
        0x0208 => (false, true, 1),
        0x020B => (true, false, if xbutton == 2 { 4 } else { 3 }),
        0x020C => (false, true, if xbutton == 2 { 4 } else { 3 }),
        _ => (false, false, 0),
    };
    let bit = 1u32 << b;
    if msg == MOVE {
        return Decision { swallow: false, post: Some((K_MOVE, 0)), held };
    }
    if down {
        return if over || held != 0 {
            Decision { swallow: true, post: (b < 3).then_some((K_DOWN, b)), held: held | bit }
        } else {
            Decision { swallow: false, post: None, held }
        };
    }
    if up {
        return if held & bit != 0 {
            Decision { swallow: true, post: (b < 3).then_some((K_UP, b)), held: held & !bit }
        } else {
            Decision { swallow: false, post: None, held }
        };
    }
    match msg {
        0x020A if over => Decision { swallow: true, post: Some((K_WHEEL, 0)), held },
        0x020E if over => Decision { swallow: true, post: Some((K_HWHEEL, 0)), held },
        _ => Decision { swallow: false, post: None, held },
    }
}

/// The hook decides for the hub only while the game (any window of its
/// process) is in front, or while a press that started on the hub is held;
/// otherwise it passes everything through (Alt+Tab's switcher, Start).
pub(crate) fn hook_decides(fg_pid: u32, game_pid: u32, held: u32) -> bool {
    game_pid == 0 || fg_pid == game_pid || held != 0
}

/// The hook was dropped by Windows: a real press reached the window (a
/// working hook swallows it, or lets it through only while passing) and
/// the hook has been silent for a second. Moves never count: Windows makes
/// up moves when the window's region changes under a still mouse.
pub(crate) fn hook_dropped(is_press: bool, passing: bool, silent_ms: u64) -> bool {
    is_press && !passing && silent_ms > 1_000
}

/// The point is in one of the areas (left, top, right, bottom; right and bottom out).
pub(crate) fn inside_any(areas: &[(i32, i32, i32, i32)], x: i32, y: i32) -> bool {
    areas.iter().any(|&(l, t, r, b)| x >= l && x < r && y >= t && y < b)
}

/// The most areas the hook looks at (the hub has a dozen or so).
pub(crate) const AREA_MAX: usize = 64;

/// The hub's areas, read by the mouse hook without a lock or an allocation
/// (a sequence lock): writers take turns on their own mutex; a reader that
/// meets a write in progress twice says "not over the hub", so that one
/// event goes to the game, never waits.
pub(crate) struct AreaSnap {
    seq: std::sync::atomic::AtomicU32,
    n: std::sync::atomic::AtomicUsize,
    v: [std::sync::atomic::AtomicI32; AREA_MAX * 4],
    write: parking_lot::Mutex<()>,
}

impl AreaSnap {
    pub(crate) const fn new() -> Self {
        #[allow(clippy::declare_interior_mutable_const)]
        const Z: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
        AreaSnap { seq: std::sync::atomic::AtomicU32::new(0), n: std::sync::atomic::AtomicUsize::new(0), v: [Z; AREA_MAX * 4], write: parking_lot::Mutex::new(()) }
    }

    pub(crate) fn set(&self, areas: &[(i32, i32, i32, i32)]) {
        use std::sync::atomic::{fence, Ordering};
        let _one = self.write.lock();
        let s = self.seq.load(Ordering::Relaxed);
        self.seq.store(s.wrapping_add(1), Ordering::Relaxed);
        fence(Ordering::Release);
        let n = areas.len().min(AREA_MAX);
        for (i, &(l, t, r, b)) in areas.iter().take(n).enumerate() {
            self.v[i * 4].store(l, Ordering::Relaxed);
            self.v[i * 4 + 1].store(t, Ordering::Relaxed);
            self.v[i * 4 + 2].store(r, Ordering::Relaxed);
            self.v[i * 4 + 3].store(b, Ordering::Relaxed);
        }
        self.n.store(n, Ordering::Relaxed);
        self.seq.store(s.wrapping_add(2), Ordering::Release);
    }

    fn read<T>(&self, mut f: impl FnMut(usize, &dyn Fn(usize) -> (i32, i32, i32, i32)) -> T) -> Option<T> {
        use std::sync::atomic::{fence, Ordering};
        for _ in 0..2 {
            let s1 = self.seq.load(Ordering::Acquire);
            if s1 & 1 == 1 {
                std::hint::spin_loop();
                continue;
            }
            let n = self.n.load(Ordering::Relaxed).min(AREA_MAX);
            let at = |i: usize| {
                (
                    self.v[i * 4].load(Ordering::Relaxed),
                    self.v[i * 4 + 1].load(Ordering::Relaxed),
                    self.v[i * 4 + 2].load(Ordering::Relaxed),
                    self.v[i * 4 + 3].load(Ordering::Relaxed),
                )
            };
            let out = f(n, &at);
            fence(Ordering::Acquire);
            if self.seq.load(Ordering::Relaxed) == s1 {
                return Some(out);
            }
        }
        None
    }

    /// (x, y) is over one of the areas (a write in progress: no).
    pub(crate) fn inside(&self, x: i32, y: i32) -> bool {
        self.read(|n, at| (0..n).any(|i| {
            let (l, t, r, b) = at(i);
            x >= l && x < r && y >= t && y < b
        }))
        .unwrap_or(false)
    }

    pub(crate) fn get(&self) -> Vec<(i32, i32, i32, i32)> {
        loop {
            if let Some(v) = self.read(|n, at| (0..n).map(at).collect::<Vec<_>>()) {
                return v;
            }
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::{HubKey, HubMouse, Out, Sink, ACTION_ESC};
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
    use std::time::{Duration, Instant};
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, DeleteObject, ScreenToClient, SetWindowRgn, RGN_OR};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Threading::{GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_HIGHEST};
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetDoubleClickTime, RegisterHotKey, ReleaseCapture, SetCapture, TrackMouseEvent, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_NOREPEAT, TME_LEAVE, TRACKMOUSEEVENT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetCursorPos, GetMessageW, KillTimer, LoadCursorW, PostMessageW,
        PostQuitMessage, RegisterClassW, SetCursor, SetLayeredWindowAttributes, SetTimer, SetWindowDisplayAffinity, SetWindowPos, ShowWindow,
        TranslateMessage, CS_DBLCLKS, HWND_TOPMOST, IDC_ARROW, IDC_CROSS, IDC_HAND, IDC_IBEAM, IDC_NO, IDC_SIZEALL, IDC_SIZENESW, IDC_SIZENS, IDC_SIZENWSE,
        IDC_SIZEWE, LWA_ALPHA, MA_NOACTIVATE, MSG, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WDA_EXCLUDEFROMCAPTURE, WM_APP, WM_CLOSE,
        WM_DESTROY, WM_HOTKEY, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MOUSEACTIVATE, WM_MOUSEMOVE,
        WM_MOUSEWHEEL, WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SETCURSOR, WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetSystemMetrics, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK, MSLLHOOKSTRUCT, SM_CXDOUBLECLK, SM_CYDOUBLECLK,
        WH_MOUSE_LL,
    };

    const WM_MOUSELEAVE: u32 = 0x02A3;
    const WM_DISPLAYCHANGE_: u32 = 0x007E;
    const WM_DPICHANGED_: u32 = 0x02E0;
    /// A screen change was told (the hub re-places itself once; a new start
    /// clears it).
    static SCREEN_TOLD: AtomicBool = AtomicBool::new(false);
    const WM_MOUSEHWHEEL: u32 = 0x020E;
    const WM_SHOW: u32 = WM_APP + 1;
    /// From the mouse hook: wparam = kind | button << 8 | (delta as u16) << 16, lparam = screen x, y.
    const WM_HOOKED: u32 = WM_APP + 2;
    /// The hub's areas changed: the window's region follows them.
    const WM_RGN: u32 = WM_APP + 3;
    const TIMER_WATCH: usize = 1;
    const TIMER_MOVE: usize = 2;
    const CLASS: PCWSTR = w!("LastshotHubInput");

    struct State {
        /// The window these keys are on (an old thread never takes a new one's).
        hwnd: isize,
        keys: Vec<(i32, HubKey)>,
        rect: (i32, i32, i32, i32),
    }

    std::thread_local! {
        /// This input thread's own hook (0: none). The hook procedure runs on
        /// the thread that set it, so it reads its own handle here.
        static MY_HOOK: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
        /// This thread's hook was set again once after Windows dropped it.
        static REHOOKED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        /// Where this thread tells the caller: a channel to the "hub-tell"
        /// thread (None in unit tests).
        static TX: std::cell::RefCell<Option<std::sync::mpsc::Sender<Out>>> = const { std::cell::RefCell::new(None) };
        /// This thread's window rectangle (an old window that ends late never
        /// reads a quick reopen's).
        static MY_RECT: std::cell::Cell<(i32, i32, i32, i32)> = const { std::cell::Cell::new((0, 0, 0, 0)) };
    }

    /// Tells the caller, never waiting: the input thread runs the mouse hook,
    /// and every mouse event of the PC waits for it.
    fn tell(o: Out) {
        TX.with(|tx| {
            if let Some(tx) = tx.borrow().as_ref() {
                let _ = tx.send(o);
            }
        });
    }

    /// Sets this thread's mouse hook (the hub over a game). True: set.
    unsafe fn hook_on(why: &str) -> bool {
        HELD.store(0, Ordering::Release);
        PASSING.store(false, Ordering::Relaxed);
        HOOK_SEEN.store(now_ms(), Ordering::Relaxed);
        // An older hub's hook still in (its thread was slow to end, or is
        // stuck): it goes now, from here, so there is never more than one
        // hook and a stuck thread can never hold every mouse event of the PC.
        // Its thread's own hook_off later finds it gone (HOOK is not its).
        let old = HOOK.swap(0, Ordering::AcqRel);
        if old != 0 && old != MY_HOOK.with(|h| h.get()) {
            let _ = UnhookWindowsHookEx(HHOOK(old as _));
            HOOK_THREAD.store(0, Ordering::Release);
            log::warn!("[snip] an older hub's mouse hook was still in: removed before the new one");
        }
        match GetModuleHandleW(None).and_then(|m| SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), m, 0)) {
            Ok(hk) => {
                MY_HOOK.with(|h| h.set(hk.0 as isize));
                HOOK_THREAD.store(GetCurrentThreadId(), Ordering::Release);
                HOOK.store(hk.0 as isize, Ordering::Release);
                log::info!("[snip] hub mouse hook on ({why}): presses on the hub stay off the game");
                true
            }
            Err(e) => {
                log::warn!("[snip] hub mouse hook could not be set ({e}): presses on the hub may reach the game too");
                false
            }
        }
    }

    /// Removes this thread's own hook, whatever the shared state says (a
    /// quick reopen's thread may own `HOOK` by now). Safe to call twice.
    unsafe fn hook_off(why: &str) {
        let mine = MY_HOOK.with(|h| h.replace(0));
        if mine == 0 {
            return;
        }
        // Removed from outside while this thread was stuck, and the handle's
        // number since reused by a new hub's thread: that one is not ours.
        if HOOK.load(Ordering::Acquire) == mine && HOOK_THREAD.load(Ordering::Acquire) != GetCurrentThreadId() {
            return;
        }
        let _ = UnhookWindowsHookEx(HHOOK(mine as _));
        // The shared handle goes only when it is still this one.
        if HOOK.compare_exchange(mine, 0, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            HOOK_THREAD.store(0, Ordering::Release);
            HELD.store(0, Ordering::Release);
        }
        log::info!("[snip] hub mouse hook removed ({why})");
    }

    static STATE: Mutex<Option<State>> = Mutex::new(None);
    static HWND_IN: AtomicIsize = AtomicIsize::new(0);
    static CURSOR: AtomicU32 = AtomicU32::new(0);
    static TRACKING: AtomicBool = AtomicBool::new(false);
    /// The last ping from the UI thread, and the last Esc not yet answered (ms since START).
    static PING: AtomicU64 = AtomicU64::new(0);
    static ESC_AT: AtomicU64 = AtomicU64::new(0);
    /// "The UI thread is slow" was logged (once per slow spell).
    static SLOW: AtomicBool = AtomicBool::new(false);
    /// A move waiting for its 8 ms slot.
    static PENDING_MOVE: Mutex<Option<(i32, i32)>> = Mutex::new(None);
    static LAST_MOVE: Mutex<Option<Instant>> = Mutex::new(None);
    static THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
    /// The low-level mouse hook (0: none). It exists only while the live hub
    /// is on screen over a game, never during play.
    static HOOK: AtomicIsize = AtomicIsize::new(0);
    /// The thread that set it (only it may remove it) and the game in front
    /// then (the hook passes everything through while another window is).
    static HOOK_THREAD: AtomicU32 = AtomicU32::new(0);
    static HOOK_GAME: AtomicU32 = AtomicU32::new(0);
    /// The hook passes everything through right now (another process in front).
    static PASSING: AtomicBool = AtomicBool::new(false);
    /// When the window itself last got a press (ms since START): a click the
    /// hook did not take, the one path that can hand the foreground away.
    static WINDOW_PRESS: AtomicU64 = AtomicU64::new(0);
    /// The hook's last call (ms since START): a hook silent while the
    /// window gets mouse messages was dropped by Windows.
    static HOOK_SEEN: AtomicU64 = AtomicU64::new(0);
    /// The last move told was over the hub (a move off it says "leave" once).
    static MOVE_OVER: AtomicBool = AtomicBool::new(false);
    /// The hub's widgets and bars, in screen pixels: a press there is the
    /// hub's (the game never gets it), anywhere else it is the game's.
    static AREAS: super::AreaSnap = super::AreaSnap::new();
    /// Moves for the input thread: the latest point (x, y packed), one
    /// message in its queue at a time, and only over the hub (or while a
    /// press drags, or once more to say "leave"): the game's aiming never
    /// fills the queue.
    static MOVE_XY: AtomicU64 = AtomicU64::new(0);
    static MOVE_QUEUED: AtomicBool = AtomicBool::new(false);
    static MOVE_TOLD_OVER: AtomicBool = AtomicBool::new(false);
    /// Buttons pressed on the hub (bit per button): their release is the hub's too.
    static HELD: AtomicU32 = AtomicU32::new(0);
    /// The last press, for double clicks: (when, x, y, button).
    static LAST_DOWN: Mutex<Option<(Instant, i32, i32, u8)>> = Mutex::new(None);
    /// Each start's number, and the last one asked to close (a close that
    /// comes while the window is still being made is never lost).
    static GEN: AtomicU64 = AtomicU64::new(0);
    static CLOSED_GEN: AtomicU64 = AtomicU64::new(0);
    /// The input thread's last timer tick (ms since START): a thread that
    /// stopped ticking while it holds the hook is taken off from outside.
    static TICK: AtomicU64 = AtomicU64::new(0);
    /// When the heartbeat last asked `unstick` (ms since START).
    static LAST_JUDGED: AtomicU64 = AtomicU64::new(0);
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

    fn now_ms() -> u64 {
        START.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1
    }

    fn send(t: &'static str, x: i32, y: i32, b: u8, d: i32, n: u8) {
        tell(Out::Mouse(HubMouse { t, x, y, b, d, n }));
    }

    fn flush_move() {
        if let Some((x, y)) = PENDING_MOVE.lock().take() {
            *LAST_MOVE.lock() = Some(Instant::now());
            send("move", x, y, 0, 0, 0);
        }
    }

    fn xy(lparam: LPARAM) -> (i32, i32) {
        ((lparam.0 & 0xFFFF) as i16 as i32, ((lparam.0 >> 16) & 0xFFFF) as i16 as i32)
    }

    /// Takes every key and the window down, on this thread. Safe to call twice.
    unsafe fn teardown(hwnd: HWND, why: &str) {
        let keys = STATE.lock().as_mut().filter(|s| s.hwnd == hwnd.0 as isize).map(|s| std::mem::take(&mut s.keys)).unwrap_or_default();
        for (id, _) in &keys {
            let _ = UnregisterHotKey(hwnd, *id);
        }
        // This thread's own hook, always (an old thread that ends late never
        // takes a new hub's hook, and never leaves its own behind).
        hook_off(why);
        // A quick reopen's new window owns the shared state already: an old
        // window that ends late leaves it alone.
        let current = HWND_IN.load(Ordering::Acquire) == hwnd.0 as isize;
        if current {
            MOVE_OVER.store(false, Ordering::Release);
            PASSING.store(false, Ordering::Release);
        }
        if current {
            AREAS.set(&[]);
            HELD.store(0, Ordering::Release);
            MOVE_QUEUED.store(false, Ordering::Release);
            MOVE_TOLD_OVER.store(false, Ordering::Release);
        }
        let _ = ReleaseCapture();
        let _ = ShowWindow(hwnd, SW_HIDE);
        if !keys.is_empty() || HWND_IN.load(Ordering::Acquire) == hwnd.0 as isize {
            log::info!("[snip] hub input down ({why}): {} keys released, the mouse is free", keys.len());
        }
        HWND_IN.compare_exchange(hwnd.0 as isize, 0, Ordering::AcqRel, Ordering::Acquire).ok();
        let _ = DestroyWindow(hwnd);
    }

    /// The hub must close (its keys and window already went). The caller
    /// does it on a worker, never on this thread.
    fn ask_close(why: &'static str) {
        tell(Out::Gone(why));
    }

    fn over_hub(x: i32, y: i32) -> bool {
        AREAS.inside(x, y)
    }

    /// The low-level mouse hook: tiny, it only decides and posts. A press or
    /// a wheel turn over the hub is the hub's (swallowed: the game never
    /// gets it, raw input included); everything else goes on to the game.
    unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        // An old hub's hook still running on its thread: it only passes on.
        let mine = MY_HOOK.with(|h| h.get());
        if mine == 0 || mine != HOOK.load(Ordering::Relaxed) {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        HOOK_SEEN.store(now_ms(), Ordering::Relaxed);
        // Another app in front (Alt+Tab's switcher, Start, a dialog): its
        // clicks are its own, whatever lies under them. Any window of the
        // game's own process is the game.
        let decides = code >= 0 && lparam.0 != 0 && super::hook_decides(fg_pid(), HOOK_GAME.load(Ordering::Relaxed), HELD.load(Ordering::Acquire));
        PASSING.store(!decides, Ordering::Relaxed);
        if decides {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let (x, y) = (info.pt.x, info.pt.y);
            let msg = wparam.0 as u32;
            let held = HELD.load(Ordering::Acquire);
            let wheel = ((info.mouseData >> 16) & 0xFFFF) as i16;
            let xbutton = ((info.mouseData >> 16) & 0xFFFF) as u16;
            let d = super::decide(msg, xbutton, over_hub(x, y), held);
            if d.held != held {
                HELD.store(d.held, Ordering::Release);
            }
            if let Some((kind, b)) = d.post {
                let h = HWND_IN.load(Ordering::Acquire);
                // A move: only the latest point, at most one in the queue,
                // and none at all while the mouse is on the game.
                let post = if kind == super::K_MOVE {
                    let wanted = d.held != 0 || over_hub(x, y);
                    let tell = wanted || MOVE_TOLD_OVER.swap(false, Ordering::AcqRel);
                    if wanted {
                        MOVE_TOLD_OVER.store(true, Ordering::Release);
                    }
                    MOVE_XY.store((x as u32 as u64) | ((y as u32 as u64) << 32), Ordering::Release);
                    tell && !MOVE_QUEUED.swap(true, Ordering::AcqRel)
                } else {
                    true
                };
                if h != 0 && post {
                    let wp = kind as usize | (b as usize) << 8 | ((wheel as u16 as usize) << 16);
                    let lp = (x as i16 as u16 as isize) | ((y as i16 as u16 as isize) << 16);
                    let _ = PostMessageW(HWND(h as _), WM_HOOKED, WPARAM(wp), LPARAM(lp));
                }
            }
            if d.swallow {
                return LRESULT(1);
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    fn fg_pid() -> u32 {
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
        }
        pid
    }

    /// The window itself got a press lately (the hook did not take it).
    pub fn window_press_recent() -> bool {
        let t = WINDOW_PRESS.load(Ordering::Relaxed);
        t != 0 && now_ms().saturating_sub(t) < 1_500
    }

    /// A press is a double click: the same button, soon and near the last.
    fn double_click(x: i32, y: i32, b: u8) -> bool {
        let mut last = LAST_DOWN.lock();
        let (ms, dx, dy) = unsafe { (GetDoubleClickTime(), GetSystemMetrics(SM_CXDOUBLECLK), GetSystemMetrics(SM_CYDOUBLECLK)) };
        let dbl = last.is_some_and(|(t, lx, ly, lb)| lb == b && t.elapsed() <= Duration::from_millis(ms as u64) && (x - lx).abs() <= dx / 2 && (y - ly).abs() <= dy / 2);
        *last = if dbl { None } else { Some((Instant::now(), x, y, b)) };
        dbl
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        let mine = MY_HOOK.with(|h| h.get());
        let hooked = mine != 0 && HOOK.load(Ordering::Acquire) == mine;
        let press = matches!(msg, WM_LBUTTONDOWN | WM_MBUTTONDOWN | WM_RBUTTONDOWN | WM_LBUTTONDBLCLK | WM_RBUTTONDBLCLK);
        if press {
            WINDOW_PRESS.store(now_ms(), Ordering::Relaxed);
        }
        // With the hook, the mouse comes from it (one source, in order); the
        // window's own mouse messages are only the cursor's, unless the hook
        // passes everything through (another window of the game in front is
        // the game, so that is only another app) or Windows dropped it.
        if hooked && !PASSING.load(Ordering::Relaxed) && matches!(msg, WM_MOUSEMOVE | WM_MOUSELEAVE | WM_LBUTTONDOWN | WM_MBUTTONDOWN | WM_RBUTTONDOWN | WM_LBUTTONDBLCLK | WM_RBUTTONDBLCLK | WM_LBUTTONUP | WM_MBUTTONUP | WM_RBUTTONUP | WM_MOUSEWHEEL | WM_MOUSEHWHEEL) {
            if super::hook_dropped(press, false, now_ms().saturating_sub(HOOK_SEEN.load(Ordering::Relaxed))) {
                log::warn!("[snip] hub mouse hook went silent (Windows dropped it)");
                hook_off("dropped by Windows");
                // Set once more (the thread was only slow a moment); a second
                // drop leaves the hub on its window's own mouse messages.
                // This one press is not told (its release would come through
                // the hook as the game's): the next press is the hub's again.
                if !REHOOKED.with(|r| r.replace(true)) && hook_on("again, after Windows dropped it") {
                    return LRESULT(0);
                }
                log::warn!("[snip] the hub takes the mouse from its window again");
            } else {
                return LRESULT(0);
            }
        }
        match msg {
            WM_HOOKED => {
                let kind = (wparam.0 & 0xFF) as u8;
                let b = ((wparam.0 >> 8) & 0xFF) as u8;
                let d = ((wparam.0 >> 16) & 0xFFFF) as u16 as i16 as i32;
                let (sx, sy) = if kind == super::K_MOVE {
                    // The latest point (moves are coalesced in the hook).
                    MOVE_QUEUED.store(false, Ordering::Release);
                    let p = MOVE_XY.load(Ordering::Acquire);
                    (p as u32 as i32, (p >> 32) as u32 as i32)
                } else {
                    ((lparam.0 & 0xFFFF) as u16 as i16 as i32, ((lparam.0 >> 16) & 0xFFFF) as u16 as i16 as i32)
                };
                let (ox, oy, w, h) = MY_RECT.with(|r| r.get());
                let (x, y) = (sx - ox, sy - oy);
                match kind {
                    super::K_MOVE => {
                        // Only over the hub's widgets, or while a press drags
                        // (the game's aiming is not the page's business); a
                        // move off them says "leave" once.
                        let held = HELD.load(Ordering::Acquire) != 0;
                        let over = over_hub(sx, sy);
                        if !held && !over {
                            if MOVE_OVER.swap(false, Ordering::AcqRel) {
                                *PENDING_MOVE.lock() = None;
                                send("leave", x, y, 0, 0, 0);
                            }
                        } else if x >= -(w.max(1)) && y >= -(h.max(1)) && x < 2 * w.max(1) && y < 2 * h.max(1) {
                            MOVE_OVER.store(over, Ordering::Release);
                            *PENDING_MOVE.lock() = Some((x, y));
                            let due = LAST_MOVE.lock().map_or(true, |t| t.elapsed() >= Duration::from_millis(8));
                            if due {
                                flush_move();
                            } else {
                                SetTimer(hwnd, TIMER_MOVE, 8, None);
                            }
                        }
                    }
                    super::K_DOWN => {
                        flush_move();
                        let n = if double_click(sx, sy, b) { 2 } else { 1 };
                        send("down", x, y, b, 0, n);
                    }
                    super::K_UP => {
                        flush_move();
                        send("up", x, y, b, 0, 0);
                    }
                    super::K_WHEEL => {
                        flush_move();
                        send("wheel", x, y, 0, d, 0);
                    }
                    super::K_HWHEEL => {
                        flush_move();
                        send("hwheel", x, y, 0, d, 0);
                    }
                    _ => {}
                }
                LRESULT(0)
            }
            WM_RGN => {
                // The window covers only the hub's areas: anywhere else the
                // mouse (and its cursor) is the game's.
                let (ox, oy, _, _) = MY_RECT.with(|r| r.get());
                let areas = AREAS.get();
                let rgn = CreateRectRgn(0, 0, 0, 0);
                for (l, t, r, b) in areas {
                    let one = CreateRectRgn(l - ox, t - oy, r - ox, b - oy);
                    CombineRgn(rgn, rgn, one, RGN_OR);
                    let _ = DeleteObject(one);
                }
                // The window owns the region from here on.
                SetWindowRgn(hwnd, rgn, true);
                LRESULT(0)
            }
            // The point of this window: a click never activates it.
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            WM_SETCURSOR => {
                let id = match CURSOR.load(Ordering::Relaxed) {
                    1 => IDC_HAND,
                    2 => IDC_IBEAM,
                    3 => IDC_SIZEALL,
                    4 => IDC_NO,
                    5 => IDC_SIZEWE,
                    6 => IDC_SIZENS,
                    7 => IDC_SIZENWSE,
                    8 => IDC_SIZENESW,
                    9 => IDC_CROSS,
                    _ => IDC_ARROW,
                };
                if let Ok(c) = LoadCursorW(None, id) {
                    SetCursor(c);
                }
                LRESULT(1)
            }
            WM_MOUSEMOVE => {
                if !TRACKING.swap(true, Ordering::AcqRel) {
                    let mut t = TRACKMOUSEEVENT { cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: hwnd, dwHoverTime: 0 };
                    let _ = TrackMouseEvent(&mut t);
                }
                // At most one move per 8 ms (a 1000 Hz mouse would flood the page).
                *PENDING_MOVE.lock() = Some(xy(lparam));
                let due = LAST_MOVE.lock().map_or(true, |t| t.elapsed() >= Duration::from_millis(8));
                if due {
                    flush_move();
                } else {
                    SetTimer(hwnd, TIMER_MOVE, 8, None);
                }
                LRESULT(0)
            }
            WM_MOUSELEAVE => {
                TRACKING.store(false, Ordering::Release);
                flush_move();
                send("leave", 0, 0, 0, 0, 0);
                LRESULT(0)
            }
            WM_LBUTTONDOWN | WM_MBUTTONDOWN | WM_RBUTTONDOWN | WM_LBUTTONDBLCLK | WM_RBUTTONDBLCLK => {
                flush_move();
                // Drags keep coming when the mouse leaves the window.
                SetCapture(hwnd);
                let b = match msg {
                    WM_LBUTTONDOWN | WM_LBUTTONDBLCLK => 0,
                    WM_MBUTTONDOWN => 1,
                    _ => 2,
                };
                let n = if msg == WM_LBUTTONDBLCLK || msg == WM_RBUTTONDBLCLK { 2 } else { 1 };
                let (x, y) = xy(lparam);
                send("down", x, y, b, 0, n);
                LRESULT(0)
            }
            WM_LBUTTONUP | WM_MBUTTONUP | WM_RBUTTONUP => {
                flush_move();
                let _ = ReleaseCapture();
                let b = if msg == WM_LBUTTONUP { 0 } else if msg == WM_MBUTTONUP { 1 } else { 2 };
                let (x, y) = xy(lparam);
                send("up", x, y, b, 0, 0);
                LRESULT(0)
            }
            WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
                flush_move();
                let d = ((wparam.0 >> 16) & 0xFFFF) as i16 as i32;
                let (sx, sy) = xy(lparam);
                let mut p = POINT { x: sx, y: sy };
                let _ = ScreenToClient(hwnd, &mut p);
                send(if msg == WM_MOUSEWHEEL { "wheel" } else { "hwheel" }, p.x, p.y, 0, d, 0);
                LRESULT(0)
            }
            WM_HOTKEY => {
                let id = wparam.0 as i32;
                let key = STATE.lock().as_ref().and_then(|s| s.keys.iter().find(|(k, _)| *k == id).map(|(_, k)| k.clone()));
                if let Some(k) = key {
                    log::info!("[snip] hub key {}", k.name);
                    if k.action == ACTION_ESC && super::esc_twice(ESC_AT.load(Ordering::Acquire), now_ms()) {
                        // A second Esc while the page still has not answered
                        // the first: the hub goes now, not after the wait.
                        ESC_AT.store(0, Ordering::Release);
                        ask_close(super::GONE_NO_ANSWER);
                        teardown(hwnd, "Esc twice, the page did not answer the first");
                    } else if k.action == ACTION_ESC {
                        // The page closes an open popover first; it has 700 ms to say so.
                        ESC_AT.store(now_ms(), Ordering::Release);
                        tell(Out::Esc);
                    } else {
                        tell(Out::Key(k.action));
                    }
                }
                LRESULT(0)
            }
            WM_TIMER if wparam.0 == TIMER_MOVE => {
                let _ = KillTimer(hwnd, TIMER_MOVE);
                flush_move();
                LRESULT(0)
            }
            WM_TIMER if wparam.0 == TIMER_WATCH => {
                let now = now_ms();
                TICK.store(now, Ordering::Release);
                let esc = ESC_AT.load(Ordering::Acquire);
                if esc != 0 && now.saturating_sub(esc) > 700 {
                    ESC_AT.store(0, Ordering::Release);
                    // Told first: the channel never waits, and the hub
                    // closes on a worker while the keys go down here.
                    ask_close(super::GONE_NO_ANSWER);
                    teardown(hwnd, "Esc, the page did not answer in 700 ms");
                } else if now.saturating_sub(PING.load(Ordering::Acquire)) > 3000 {
                    log::warn!("[snip] the UI thread did not answer for 3 s: the hub's input window and keys go down");
                    ask_close(super::GONE_NO_HEARTBEAT);
                    teardown(hwnd, "no heartbeat from the UI thread");
                } else if now.saturating_sub(PING.load(Ordering::Acquire)) > 1000 {
                    if !SLOW.swap(true, Ordering::AcqRel) {
                        log::warn!("[snip] the UI thread is slow: no heartbeat for {} ms", now.saturating_sub(PING.load(Ordering::Acquire)));
                    }
                } else {
                    SLOW.store(false, Ordering::Release);
                }
                LRESULT(0)
            }
            WM_SHOW => {
                let rect = Some(MY_RECT.with(|r| r.get()));
                if let Some((x, y, w, h)) = rect {
                    let mine = MY_HOOK.with(|h| h.get());
                    if wparam.0 == 1 && mine == 0 {
                        // The game the hub opened over (its process), not
                        // whatever is in front at this moment (Alt+Tab's
                        // switcher while the page painted).
                        let game = if lparam.0 != 0 { lparam.0 as u32 } else { fg_pid() };
                        HOOK_GAME.store(game, Ordering::Release);
                        REHOOKED.with(|r| r.set(false));
                        if !hook_on("the hub is up") {
                            // Without the hook a click on the hub would reach
                            // the game too (raw input): no live hub then.
                            ask_close(super::GONE_NO_HOOK);
                            teardown(hwnd, "no mouse hook");
                            return LRESULT(0);
                        }
                    }
                    let _ = SetWindowPos(hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
                    log::info!("[snip] hub input up ({w}x{h} at {x},{y}), no activation");
                    // Where the mouse is now (a still mouse sends no move): the
                    // page shows the hover and the cursor at once. The mouse is
                    // never moved.
                    let mut p = POINT::default();
                    if GetCursorPos(&mut p).is_ok() && p.x >= x && p.x < x + w && p.y >= y && p.y < y + h {
                        send("move", p.x - x, p.y - y, 0, 0, 0);
                    }
                }
                LRESULT(0)
            }
            // The screens changed under the hub (a game switching resolution,
            // a monitor plugged in or out, a new scaling): told once per burst.
            WM_DISPLAYCHANGE_ | WM_DPICHANGED_ => {
                if !SCREEN_TOLD.swap(true, Ordering::AcqRel) {
                    log::info!("[snip] the screens changed while the hub was up ({})", if msg == WM_DISPLAYCHANGE_ { "display" } else { "scaling" });
                    tell(Out::Screen);
                }
                LRESULT(0)
            }
            WM_CLOSE => {
                teardown(hwnd, "closed");
                LRESULT(0)
            }
            WM_DESTROY => {
                let _ = KillTimer(hwnd, TIMER_WATCH);
                let _ = KillTimer(hwnd, TIMER_MOVE);
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    /// Starts the hub's input thread: its (hidden) window and its keys.
    /// Returns the names of the keys that could not be set. Any thread.
    pub fn start(sink: Sink, keys: Vec<HubKey>, rect: (i32, i32, i32, i32)) -> Vec<String> {
        let rect = if crate::startup::test_offscreen() { (-30000, 100, rect.2, rect.3) } else { rect };
        // A test copy registers the same keys with Ctrl+Alt+Shift added: the
        // real path runs, the user's keys are never taken (no Win: Office
        // owns Ctrl+Alt+Shift+Win+letter). LASTSHOT_TEST_REAL_KEYS=1 (the
        // sandbox) takes the real ones.
        let test = crate::startup::is_test_instance() && std::env::var_os("LASTSHOT_TEST_REAL_KEYS").is_none();
        start_with(Some(sink), keys, rect, if test { 0x7 } else { 0 })
    }

    /// `start`, for any caller (`sink` None: unit tests); `extra` modifiers
    /// are added to every key.
    pub(crate) fn start_with(sink: Option<Sink>, keys: Vec<HubKey>, rect: (i32, i32, i32, i32), extra: u32) -> Vec<String> {
        stop_and_wait();
        *STATE.lock() = Some(State { hwnd: 0, keys: Vec::new(), rect });
        CURSOR.store(0, Ordering::Relaxed);
        TRACKING.store(false, Ordering::Release);
        PING.store(now_ms(), Ordering::Release);
        ESC_AT.store(0, Ordering::Release);
        *PENDING_MOVE.lock() = None;
        AREAS.set(&[]);
        HELD.store(0, Ordering::Release);
        MOVE_QUEUED.store(false, Ordering::Release);
        MOVE_TOLD_OVER.store(false, Ordering::Release);
        SCREEN_TOLD.store(false, Ordering::Release);
        TICK.store(now_ms(), Ordering::Release);
        LAST_JUDGED.store(0, Ordering::Release);
        let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = std::sync::mpsc::channel::<Vec<String>>();
        // What the input thread tells goes to a thread of its own: the sink
        // emits to the page, and that must never hold up the mouse hook. It
        // ends when the input thread does (its sender goes with it).
        let out = sink.map(|sink| {
            let (otx, orx) = std::sync::mpsc::channel::<Out>();
            let _ = std::thread::Builder::new().name("hub-tell".into()).spawn(move || {
                for o in orx {
                    sink(o);
                }
            });
            otx
        });
        let spawned = std::thread::Builder::new().name("hub-input".into()).spawn(move || unsafe {
            // The mouse hook runs on this thread: every mouse event of the
            // PC waits for it, so it must never wait behind a busy game's
            // threads (the work here is tiny).
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
            TX.with(|t| *t.borrow_mut() = out);
            MY_RECT.with(|r| r.set(rect));
            // However the thread ends (its loop, an early return, a panic
            // unwinding), its own hook goes with it and its sender closes.
            struct Bye;
            impl Drop for Bye {
                fn drop(&mut self) {
                    unsafe { hook_off("the input thread ended") };
                    TX.with(|t| t.borrow_mut().take());
                }
            }
            let _bye = Bye;
            let Ok(module) = GetModuleHandleW(None) else {
                let _ = tx.send(keys.iter().map(|k| k.name.clone()).collect());
                return;
            };
            static REGISTERED: std::sync::Once = std::sync::Once::new();
            REGISTERED.call_once(|| {
                let class = WNDCLASSW { style: CS_DBLCLKS, lpfnWndProc: Some(proc), hInstance: module.into(), lpszClassName: CLASS, ..Default::default() };
                RegisterClassW(&class);
            });
            let Ok(hwnd) = CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                CLASS,
                w!("Lastshot hub input"),
                WS_POPUP,
                rect.0,
                rect.1,
                rect.2,
                rect.3,
                None,
                None,
                module,
                None,
            ) else {
                log::warn!("[snip] the hub's input window could not be made: clicks will not reach the hub");
                let _ = tx.send(keys.iter().map(|k| k.name.clone()).collect());
                return;
            };
            // Alpha 1 of 255: invisible, yet it gets the mouse (alpha 0 would not).
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 1, LWA_ALPHA);
            let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            HWND_IN.store(hwnd.0 as isize, Ordering::SeqCst);
            // Its region starts empty: nothing is taken until the hub says
            // where its widgets are.
            let none = CreateRectRgn(0, 0, 0, 0);
            SetWindowRgn(hwnd, none, false);
            let mut set = Vec::new();
            let mut missing = Vec::new();
            for (i, k) in keys.into_iter().enumerate() {
                let id = 0x4C00 + i as i32;
                let mods = k.mods | extra;
                match RegisterHotKey(hwnd, id, HOT_KEY_MODIFIERS(mods) | MOD_NOREPEAT, k.vk) {
                    Ok(()) => set.push((id, k)),
                    Err(e) => {
                        log::info!("[snip] hub key {} not set: {e}", k.name);
                        missing.push(k.name);
                    }
                }
            }
            log::info!("[snip] hub keys set: {}", set.iter().map(|(_, k)| k.name.as_str()).collect::<Vec<_>>().join(", "));
            if let Some(s) = STATE.lock().as_mut() {
                s.hwnd = hwnd.0 as isize;
                s.keys = set;
            }
            SetTimer(hwnd, TIMER_WATCH, 250, None);
            // Closed while it was being made: down at once.
            if CLOSED_GEN.load(Ordering::SeqCst) >= gen {
                teardown(hwnd, "closed while it started");
            }
            let _ = tx.send(missing);
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });
        match spawned {
            Ok(h) => {
                *THREAD.lock() = Some(h);
                rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default()
            }
            Err(e) => {
                log::warn!("[snip] the hub's input thread could not start: {e}");
                Vec::new()
            }
        }
    }

    /// Shows the input window over the hub (its page is painted and listening).
    /// `hook`: the mouse hook goes on with it (the live hub over a game).
    /// `game`: the window the hub opened over (its process is the game the
    /// hook decides for; 0: whatever is in front then).
    pub fn show(hook: bool, game: isize) {
        let h = HWND_IN.load(Ordering::Acquire);
        if h != 0 {
            let mut pid = 0u32;
            if game != 0 {
                unsafe { GetWindowThreadProcessId(HWND(game as _), Some(&mut pid)) };
            }
            unsafe {
                let _ = PostMessageW(HWND(h as _), WM_SHOW, WPARAM(hook as usize), LPARAM(pid as isize));
            }
        }
    }

    /// The watchdog from outside (the UI thread's heartbeat, every 500 ms):
    /// an input thread that stopped ticking for 2 s while it holds the
    /// mouse hook would make every mouse event of the PC wait for Windows'
    /// timeout. Its hook is removed from here and its window asked to go.
    /// True: it was stuck (the hub should close).
    pub fn unstick() -> bool {
        let now = now_ms();
        // The heartbeat itself came late (the PC slept, or the whole app was
        // paused): the input thread's timer was paused too, so this round
        // judges nothing.
        let last = LAST_JUDGED.swap(now, Ordering::AcqRel);
        if super::judge_skipped(last, now) {
            return false;
        }
        let hook = HOOK.load(Ordering::Acquire);
        let thread = HOOK_THREAD.load(Ordering::Acquire);
        if !super::thread_stuck(hook != 0, TICK.load(Ordering::Acquire), now) {
            return false;
        }
        if HOOK.compare_exchange(hook, 0, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            // Any thread of the process may remove it; its own thread's
            // handle is then stale (its hook_off sees HOOK is no longer its).
            unsafe {
                let _ = UnhookWindowsHookEx(HHOOK(hook as _));
            }
            // Only the stuck thread's marks: a quick reopen that set its own
            // hook meanwhile keeps its thread and its held buttons.
            let _ = HOOK_THREAD.compare_exchange(thread, 0, Ordering::AcqRel, Ordering::Acquire);
            if HOOK.load(Ordering::Acquire) == 0 {
                HELD.store(0, Ordering::Release);
            }
            log::warn!("[snip] the hub's input thread stopped answering for 2 s: its mouse hook was removed from outside");
        }
        close();
        true
    }

    /// Where the hub's widgets and bars are (client pixels of the hub's
    /// rect, left, top, right, bottom): presses there are the hub's.
    pub fn set_areas(client: &[(i32, i32, i32, i32)]) {
        let (ox, oy) = STATE.lock().as_ref().map_or((0, 0), |s| (s.rect.0, s.rect.1));
        let screen: Vec<_> = client.iter().map(|&(l, t, r, b)| (l + ox, t + oy, r + ox, b + oy)).collect();
        AREAS.set(&screen);
        let h = HWND_IN.load(Ordering::Acquire);
        if h != 0 {
            unsafe {
                let _ = PostMessageW(HWND(h as _), WM_RGN, WPARAM(0), LPARAM(0));
            }
        }
    }

    /// The mouse hook is on.
    pub fn hooked() -> bool {
        HOOK.load(Ordering::Acquire) != 0
    }

    /// Takes the window and the keys away (any thread; the input thread does it).
    pub fn close() {
        CLOSED_GEN.store(GEN.load(Ordering::SeqCst), Ordering::SeqCst);
        let h = HWND_IN.load(Ordering::SeqCst);
        if h != 0 {
            log::info!("[snip] hub input: closing");
            unsafe {
                let _ = PostMessageW(HWND(h as _), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
    }

    /// Closes and waits for the thread (a quick reopen never overlaps the old one).
    fn stop_and_wait() {
        close();
        let t = THREAD.lock().take();
        if let Some(t) = t {
            let until = Instant::now() + Duration::from_millis(500);
            while !t.is_finished() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
            }
            if t.is_finished() {
                let _ = t.join();
            } else {
                log::warn!("[snip] the old hub input thread did not end in 500 ms");
            }
        }
    }

    /// The screen change was looked at: the next one is told again.
    pub fn screen_seen() {
        SCREEN_TOLD.store(false, Ordering::Release);
    }

    /// The UI thread is alive (called on it every 500 ms while the hub is up).
    pub fn ping() {
        PING.store(now_ms(), Ordering::Release);
    }

    /// The page closed a popover on Esc: the hub stays.
    pub fn esc_kept() {
        ESC_AT.store(0, Ordering::Release);
    }

    pub fn is_up() -> bool {
        HWND_IN.load(Ordering::Acquire) != 0
    }

    /// Unit tests: as if key `index` (in the order given to `start`) was pressed.
    #[cfg(test)]
    pub(crate) fn press_for_test(index: i32) {
        let h = HWND_IN.load(Ordering::Acquire);
        if h != 0 {
            unsafe {
                let _ = PostMessageW(HWND(h as _), WM_HOTKEY, WPARAM((0x4C00 + index) as usize), LPARAM(0));
            }
        }
    }

    /// Unit tests: waits for the input thread to end (true: it did).
    #[cfg(test)]
    pub(crate) fn ended_within(ms: u64) -> bool {
        let until = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < until {
            if !is_up() && THREAD.lock().as_ref().map_or(true, |t| t.is_finished()) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    /// Unit tests: whether a key is free (nobody has it registered).
    #[cfg(test)]
    pub(crate) fn key_is_free(mods: u32, vk: u32) -> bool {
        unsafe {
            if RegisterHotKey(None, 0x7FF0, HOT_KEY_MODIFIERS(mods) | MOD_NOREPEAT, vk).is_ok() {
                let _ = UnregisterHotKey(None, 0x7FF0);
                true
            } else {
                false
            }
        }
    }

    pub fn set_cursor(kind: &str) {
        let v = match kind {
            "pointer" => 1,
            "text" => 2,
            "move" | "grab" | "grabbing" | "all-scroll" => 3,
            "not-allowed" => 4,
            "ew-resize" | "col-resize" | "e-resize" | "w-resize" => 5,
            "ns-resize" | "row-resize" | "n-resize" | "s-resize" => 6,
            "nwse-resize" | "nw-resize" | "se-resize" => 7,
            "nesw-resize" | "ne-resize" | "sw-resize" => 8,
            "crosshair" | "cell" => 9,
            _ => 0,
        };
        CURSOR.store(v, Ordering::Relaxed);
    }

    /// Windows sends the wheel to the window under the mouse only with
    /// "Scroll inactive windows when I hover over them" on; off, it goes to
    /// the game (which has the focus).
    pub fn wheel_reaches_hub() -> bool {
        use windows::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SYSTEM_PARAMETERS_INFO_ACTION, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS};
        let mut v: u32 = 2;
        let ok = unsafe {
            SystemParametersInfoW(SYSTEM_PARAMETERS_INFO_ACTION(0x201C), 0, Some(&mut v as *mut u32 as *mut _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0))
        };
        // MOUSEWHEEL_ROUTING_FOCUS 0 and _HYBRID 1 (only modern apps under
        // the mouse) send it to the focused game; _MOUSE_POS 2 to the window
        // under the mouse. The mouse hook takes it over the hub either way.
        ok.is_err() || v == 2 || hooked()
    }
}

#[cfg(windows)]
pub use imp::{close, esc_kept, hooked, is_up, ping, screen_seen, set_areas, set_cursor, show, start, unstick, wheel_reaches_hub, window_press_recent};

#[cfg(not(windows))]
pub fn start(_sink: Sink, _keys: Vec<HubKey>, _rect: (i32, i32, i32, i32)) -> Vec<String> {
    Vec::new()
}
#[cfg(not(windows))]
pub fn show(_hook: bool, _game: isize) {}
#[cfg(not(windows))]
pub fn screen_seen() {}
#[cfg(not(windows))]
pub fn unstick() -> bool {
    false
}
#[cfg(not(windows))]
pub fn set_areas(_client: &[(i32, i32, i32, i32)]) {}
#[cfg(not(windows))]
pub fn hooked() -> bool {
    false
}
#[cfg(not(windows))]
pub fn window_press_recent() -> bool {
    false
}
#[cfg(not(windows))]
pub fn close() {}
#[cfg(not(windows))]
pub fn ping() {}
#[cfg(not(windows))]
pub fn esc_kept() {}
#[cfg(not(windows))]
pub fn is_up() -> bool {
    false
}
#[cfg(not(windows))]
pub fn set_cursor(_kind: &str) {}
#[cfg(not(windows))]
pub fn wheel_reaches_hub() -> bool {
    true
}

/// The real input thread, window and RegisterHotKey path (Windows), on a key
/// no keyboard has (Ctrl+Alt+Shift+F24), off screen. One test: the statics
/// are shared.
#[cfg(all(test, windows))]
mod real_path {
    use super::imp;
    use super::HubKey;

    const MODS: u32 = 0x7;
    const VK_F24: u32 = 0x87;
    const RECT: (i32, i32, i32, i32) = (-30000, 100, 40, 40);

    fn keys() -> Vec<HubKey> {
        vec![
            HubKey { mods: MODS, vk: VK_F24, name: "Ctrl+Alt+Shift+F24".into(), action: super::ACTION_ESC },
            HubKey { mods: MODS, vk: 0x86, name: "Ctrl+Alt+Shift+F23".into(), action: 1 },
        ]
    }

    #[test]
    fn the_keys_and_the_mouse_are_never_trapped() {
        // Up: the keys are taken.
        assert!(imp::start_with(None, keys(), RECT, 0).is_empty(), "both keys set");
        assert!(imp::is_up());
        assert!(!imp::key_is_free(MODS, VK_F24), "the hub holds its key");
        // A quick reopen: the old thread lets go first, so the keys are set again.
        assert!(imp::start_with(None, keys(), RECT, 0).is_empty(), "set again on a quick reopen");
        // Closed: every key is free again, the thread ended.
        imp::close();
        assert!(imp::ended_within(1000), "the input thread ends on close");
        assert!(imp::key_is_free(MODS, VK_F24) && imp::key_is_free(MODS, 0x86), "close releases the keys");

        // Esc with no answer from the page (a stuck page): down on its own.
        assert!(imp::start_with(None, keys(), RECT, 0).is_empty());
        imp::ping();
        imp::press_for_test(0);
        assert!(imp::ended_within(1500), "Esc with no answer takes the input down");
        assert!(imp::key_is_free(MODS, VK_F24));

        // Esc answered ("a popover closed"): the hub stays.
        assert!(imp::start_with(None, keys(), RECT, 0).is_empty());
        imp::ping();
        imp::press_for_test(0);
        std::thread::sleep(std::time::Duration::from_millis(100));
        imp::esc_kept();
        std::thread::sleep(std::time::Duration::from_millis(900));
        assert!(imp::is_up(), "an answered Esc keeps the hub");

        // No heartbeat (a stuck UI thread): down within about 3 s.
        assert!(imp::ended_within(4500), "no heartbeat takes the input down");
        assert!(imp::key_is_free(MODS, VK_F24) && imp::key_is_free(MODS, 0x86), "and frees the keys");
    }
}

#[cfg(test)]
mod hook_rules {
    use super::*;

    #[test]
    fn presses_on_the_hub_never_reach_the_game_and_the_rest_always_does() {
        // A click on a widget: down and up are the hub's.
        let d = decide(0x0201, 0, true, 0);
        assert_eq!(d, Decision { swallow: true, post: Some((K_DOWN, 0)), held: 1 });
        // Dragged off the widget: the release is still the hub's.
        let u = decide(0x0202, 0, false, d.held);
        assert_eq!(u, Decision { swallow: true, post: Some((K_UP, 0)), held: 0 });
        // A click on the empty screen is the game's, down and up.
        assert_eq!(decide(0x0201, 0, false, 0), Decision { swallow: false, post: None, held: 0 });
        assert_eq!(decide(0x0202, 0, false, 0), Decision { swallow: false, post: None, held: 0 });
        // A release that started on the game, ending on the hub: the game's.
        assert_eq!(decide(0x0205, 0, true, 0), Decision { swallow: false, post: None, held: 0 });
        // Moves always go on (the cursor must move) and are told.
        assert_eq!(decide(0x0200, 0, true, 0), Decision { swallow: false, post: Some((K_MOVE, 0)), held: 0 });
        assert_eq!(decide(0x0200, 0, false, 1), Decision { swallow: false, post: Some((K_MOVE, 0)), held: 1 });
        // The wheel over the hub is the hub's, elsewhere the game's.
        assert_eq!(decide(0x020A, 0, true, 0).swallow, true);
        assert_eq!(decide(0x020A, 0, false, 0).swallow, false);
        assert_eq!(decide(0x020E, 0, true, 0).post, Some((K_HWHEEL, 0)));
        // A second button while one is held on the hub stays the hub's.
        let r = decide(0x0204, 0, false, 1);
        assert_eq!(r, Decision { swallow: true, post: Some((K_DOWN, 2)), held: 0b101 });
        // Side buttons on the hub are swallowed (not told: the page has no use for them).
        assert_eq!(decide(0x020B, 1, true, 0), Decision { swallow: true, post: None, held: 1 << 3 });
        assert_eq!(decide(0x020C, 1, false, 1 << 3), Decision { swallow: true, post: None, held: 0 });
    }

    #[test]
    fn the_hook_passes_through_unless_the_game_is_in_front() {
        // The game (or one of its windows) in front: the hook decides.
        assert!(hook_decides(42, 42, 0));
        // Alt+Tab's switcher or Start in front: everything passes.
        assert!(!hook_decides(7, 42, 0));
        // ...except the release of a press that started on the hub.
        assert!(hook_decides(7, 42, 1));
        // Unknown game: decide (the hub is only up over one).
        assert!(hook_decides(7, 0, 0));
    }

    #[test]
    fn a_second_esc_never_waits_for_a_stuck_page() {
        assert!(!esc_twice(0, 5_000), "no Esc waiting: the first one asks the page");
        assert!(esc_twice(4_800, 5_000), "a second Esc within the wait closes now");
        assert!(!esc_twice(4_000, 5_000), "an old one already ended the wait");
    }

    #[test]
    fn a_stuck_input_thread_loses_its_hook_from_outside() {
        assert!(thread_stuck(true, 1_000, 3_500));
        assert!(!thread_stuck(true, 1_000, 2_500), "ticking every 250 ms: alive");
        assert!(!thread_stuck(false, 1_000, 60_000), "no hook: nothing waits for it");
        assert!(!thread_stuck(true, 0, 60_000), "not started yet");
        // After sleep and wake the heartbeat itself is late: that round judges nothing.
        assert!(judge_skipped(1_000, 40_000));
        assert!(!judge_skipped(1_000, 1_500), "on time");
        assert!(!judge_skipped(0, 40_000), "the first ask");
    }

    #[test]
    fn a_dropped_hook_is_told_by_real_presses_only() {
        assert!(hook_dropped(true, false, 1_500));
        // A made-up move (the region changed under a still mouse): never.
        assert!(!hook_dropped(false, false, 60_000));
        // Passing through on purpose (another window in front): not dropped.
        assert!(!hook_dropped(true, true, 60_000));
        // Seen a moment ago: alive.
        assert!(!hook_dropped(true, false, 200));
    }

    #[test]
    fn areas_hit_like_rectangles() {
        let a = [(10, 10, 110, 60), (500, 0, 600, 40)];
        assert!(inside_any(&a, 10, 10));
        assert!(!inside_any(&a, 110, 30));
        assert!(inside_any(&a, 599, 39));
        assert!(!inside_any(&a, 300, 300));
        assert!(!inside_any(&[], 0, 0));
        // The hook's lock-free copy says the same, and drops what is gone.
        let snap = AreaSnap::new();
        snap.set(&a);
        assert!(snap.inside(10, 10) && snap.inside(599, 39) && !snap.inside(300, 300));
        assert_eq!(snap.get(), a.to_vec());
        snap.set(&[]);
        assert!(!snap.inside(10, 10));
        // More than it holds: the first AREA_MAX count.
        let many: Vec<_> = (0..AREA_MAX as i32 + 5).map(|i| (i * 10, 0, i * 10 + 5, 5)).collect();
        snap.set(&many);
        assert!(snap.inside(0, 0) && !snap.inside((AREA_MAX as i32 + 2) * 10, 0));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_modifiers_read_like_the_settings_write_them() {
        assert_eq!(mods_of("Ctrl+Alt"), 3);
        assert_eq!(mods_of("Ctrl+Shift"), 6);
        assert_eq!(mods_of("Win+Alt"), 9);
        assert_eq!(mods_of(""), 0);
    }
}
