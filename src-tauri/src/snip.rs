//! Snipping tool and the capture layer.
//!
//! The hotkey freezes the screen it is needed on (by default the screen a
//! full-screen game fills, else the one under the mouse; or every monitor at
//! once, or a chosen one: Settings › Screenshots) with a GDI screen grab, then
//! shows one borderless overlay over that area with the frozen picture (like
//! ShareX: with "all screens" a box can cross monitors, and the picture stays
//! 1:1 in physical pixels on monitors with different scaling). The overlay
//! (the same web UI, window label "snip") lets the user pick a region or a
//! window, mark it up, and hands the finished PNG back here to be copied
//! and/or saved.
//!
//! Instant, and out of a game's way:
//! - The overlay window is built once (ahead of the first press, never while
//!   a game fills a screen) and kept hidden, its page loaded (SnipHost). A
//!   press only grabs, places and shows it.
//! - The grab runs on its own thread below normal priority; the picture goes
//!   to the page as raw BMP bytes (no PNG, no base64, no JSON) and is
//!   decoded off the page's main thread. A PNG is made only when a snip is
//!   kept.
//! - The window is transparent until the picture is painted (never a black
//!   screen) and takes the focus only then; it hides after its page has
//!   emptied itself, so the next open never shows an old frame.
//! - In an exclusive full-screen game the shortcut takes a screenshot of the
//!   game's screen without any window, so the game keeps the display (taking
//!   the focus makes it leave full screen: every screen goes black while the
//!   mode changes), and the hub runs on its keys alone. Whether a game Windows
//!   calls "exclusive" really hides our windows is asked of the screen itself
//!   (`screen_probe`); nothing of ours takes a click before it says "seen".
//! - Every open is timed from the press to the screen (log, `snip_timings`).
//!
//! Test copies never grab the real screen: they snip a made-up desktop
//! (`LASTSHOT_TEST_SCREEN`, see `snip_geo::TestScreen`).

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::{AppState, EVT_ERROR};
use crate::hub_input;
use crate::snip_geo::{record_crop, record_plan, snip_area, test_pixel, MonRect, SnipArea, TestScreen};

pub const EVT_SNIP_DONE: &str = "lastshot://snip-done";
pub use imp::snapshot;
/// Also used by the viewer and pinned pictures ("copy this frame").
pub(crate) use imp::copy_png;
pub(crate) use imp::grab_bgra;

pub const SNIP_LABEL: &str = "snip";
/// The snip shortcut was pressed again while the overlay is open.
pub const EVT_SNIP_HUB: &str = "lastshot://snip-hub";
/// To the layer's page: show open `seq` (it asks for the capture).
/// A line for the quick bar (a clip saved, an error).
pub const EVT_BAR_NOTE: &str = "lastshot://bar-note";
pub const EVT_SNIP_OPEN: &str = "lastshot://snip-open";
/// To the layer's page: the layer was hidden; drop the picture.
pub const EVT_SNIP_CLOSED: &str = "lastshot://snip-closed";

/// A top-level window's outline, relative to the captured monitor, in
/// physical pixels. Front-most first.
#[derive(Debug, Clone, Serialize)]
pub struct WinRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SnipCapture {
    /// The frozen picture as a URL the page can show. Empty from the app:
    /// the page asks for the picture itself (`snip_picture`, raw bytes, so
    /// nothing is encoded on the way).
    pub image: String,
    /// Which open of the layer this is (the page shows itself for this one).
    pub seq: u64,
    pub width: u32,
    pub height: u32,
    pub windows: Vec<WinRect>,
    /// "shot" (screenshot) or "rec" (record an area): which tab the snip bar
    /// opens on.
    pub start_mode: String,
    /// The monitors in the picture, relative to its corner (one when the
    /// snip covers one screen). Between them (monitors of different sizes)
    /// the picture is black.
    pub monitors: Vec<MonRect>,
    /// The monitor the cursor was on: the bar opens there.
    pub home: usize,
    /// Where the picture's corner is on the desktop (physical px): the last
    /// area is remembered in desktop pixels.
    pub origin: [i32; 2],
    /// The window that was in front, relative to the picture (the "window in
    /// front" hotkey snips it).
    pub active: Option<WinRect>,
    /// The snip shortcut ("Alt+S"): pressed again while the overlay is
    /// open, it opens the hub.
    pub hub_key: String,
    /// Over a game: the layer never takes the focus. Its mouse comes from
    /// the hub's input window and hook, Esc from the hub's own key.
    pub nofocus: bool,
    /// The mouse pointer at the press, for "Include the pointer" (CAP-155).
    pub pointer: Option<PointerShot>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct SnipDone {
    pub path: Option<String>,
    pub copied: bool,
    /// A message instead of "Screenshot copied" (copied text, a colour).
    pub title: Option<String>,
    pub body: Option<String>,
}

/// A still of a screen area for Draw on screen's zoom (screen pixels).
pub(crate) fn zoom_still(x: i32, y: i32, w: u32, h: u32) -> Result<String, String> {
    imp::grab_still(x, y, w, h)
}

/// What a finished picture says, in words: (title, body). Pure.
pub(crate) fn done_text(d: &SnipDone) -> Option<(String, String)> {
    let file = |p: &str| p.rsplit(['\\', '/']).next().unwrap_or(p).to_string();
    if let Some(t) = &d.title {
        return Some((t.clone(), d.body.clone().unwrap_or_else(|| if d.copied { "Paste it with Ctrl+V.".into() } else { String::new() })));
    }
    match (d.copied, d.path.as_deref()) {
        (true, Some(p)) => Some(("Screenshot copied and saved".into(), format!("Paste it with Ctrl+V. Saved as {}.", file(p)))),
        (true, None) => Some(("Screenshot copied".into(), "Paste it with Ctrl+V.".into())),
        (false, Some(p)) => Some(("Screenshot saved".into(), file(p))),
        (false, None) => None,
    }
}

/// Tells the app a picture is done (its in-app card) and, when Lastshot's
/// own window is not the one in front, also says it in a Windows notification:
/// the overlay that held the buttons is gone by then, and a hidden or
/// background window would otherwise leave the user guessing whether the
/// copy worked. Silent unless sounds are on; held during a recording;
/// nothing at all when "tell me what went fine" is off.
pub(crate) fn announce_done(app: &AppHandle, d: &SnipDone, layer_open: bool) {
    let _ = app.emit(EVT_SNIP_DONE, d.clone());
    // The layer is still up (the hub): it says so itself.
    if layer_open {
        return;
    }
    let deck_in_front = app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if deck_in_front {
        return;
    }
    if let Some((t, b)) = done_text(d) {
        // The card (or, card off, the Windows notification); over a
        // full-screen game it is kept for "Saved while you played".
        let (ct, cb) = card_text(d).unwrap_or((t, b));
        crate::save_card::notify(app, crate::save_card::Event::Screenshot, crate::save_card::Kind::Ok, &ct, &cb, d.path.as_deref(), None);
    }
}

/// The save card's shorter words for a finished picture (one line of detail:
/// what to do with it, then the file). Pure.
pub(crate) fn card_text(d: &SnipDone) -> Option<(String, String)> {
    let file = |p: &str| p.rsplit(['\\', '/']).next().unwrap_or(p).to_string();
    if d.title.is_some() {
        return done_text(d);
    }
    match (d.copied, d.path.as_deref()) {
        (true, Some(p)) => Some(("Screenshot copied and saved".into(), format!("Ctrl+V to paste \u{b7} {}", file(p)))),
        (true, None) => Some(("Screenshot copied".into(), "Ctrl+V to paste".into())),
        (false, Some(p)) => Some(("Screenshot saved".into(), file(p))),
        (false, None) => None,
    }
}

struct Pending {
    capture: SnipCapture,
    /// The frozen screens as a BMP file: a 54-byte header, then top-down
    /// BGRA. Sent to the page as it is (it decodes off its main thread),
    /// read for text and QR codes; a PNG is made only when a snip is kept.
    bmp: Arc<Vec<u8>>,
    restore_main: bool,
    /// When the shortcut was pressed.
    opened: Instant,
    /// The snipped area on the desktop (x, y, w, h), physical pixels.
    rect: (i32, i32, u32, u32),
    /// The monitors in it, desktop pixels.
    monitors: Vec<MonRect>,
    /// The window that was in front (the game): it gets the focus back when
    /// the layer closes.
    front: isize,
    /// How long the screen grab took.
    grab_ms: f32,
    /// When the page had the picture (ms after the press).
    sent_ms: Option<f32>,
    /// The window had to be built for this open (it was not kept ready).
    cold: bool,
    /// The quick bar is up (a small window), not the full layer.
    bar: bool,
    /// Over a full-screen app: shown without the focus or the activation,
    /// click-through, its keys are short-lived global shortcuts.
    nofocus: bool,
    /// Over a game in exclusive full screen: Windows composes nothing over
    /// it, so no layer and no input window go up (an invisible hub would
    /// still catch the mouse). Only the hub's keys, until the game is left.
    blind: bool,
    /// The layer covers a full-screen app (a game) with its picture: it may
    /// take the focus, and the game is restored before the layer goes.
    over_game: bool,
}

static PENDING: Mutex<Option<Pending>> = Mutex::new(None);

/// Ends the open in flight: every path that ends one comes here, so the
/// live hub's input window, mouse hook and keys always go with it, at once
/// (never left to the watchdog).
fn take_pending() -> Option<Pending> {
    let p = PENDING.lock().take();
    COVERED_GAME.store(0, Ordering::Release);
    BAR_KEYS.lock().clear();
    BAR_SHOWN.lock().take();
    hub_input::close();
    p
}
static SEQ: AtomicU64 = AtomicU64::new(0);
/// The layer's page is loaded and listening for opens.
static READY: AtomicBool = AtomicBool::new(false);
/// An open is on its way (grab, window): a second press meanwhile waits for
/// it instead of starting another.
static OPENING: AtomicBool = AtomicBool::new(false);

/// The quick bar was moved: its place is saved when it closes.
static BAR_MOVED: AtomicBool = AtomicBool::new(false);
/// The open the page said it painted (and so got the focus).
static SHOWN: AtomicU64 = AtomicU64::new(0);
/// The open whose layer is being cleared before it hides (0 = none).
static HIDING: AtomicU64 = AtomicU64::new(0);

/// Clears `OPENING` however the open ends.
struct Opening;
impl Drop for Opening {
    fn drop(&mut self) {
        OPENING.store(false, Ordering::Release);
    }
}

/// One open of the capture layer, timed from the shortcut press.
#[derive(Debug, Clone, Serialize)]
pub struct SnipTiming {
    pub seq: u64,
    /// The window was built for this open (first press, or not kept ready).
    pub cold: bool,
    pub width: u32,
    pub height: u32,
    /// Grabbing the screen.
    pub grab_ms: f32,
    /// The page had the picture.
    pub sent_ms: f32,
    /// Painted and shown: what the user waits for.
    pub shown_ms: f32,
}
static TIMINGS: Mutex<Vec<SnipTiming>> = Mutex::new(Vec::new());

/// The last opens, oldest first (tests and the log read them).
#[tauri::command]
pub fn snip_timings() -> Vec<SnipTiming> {
    TIMINGS.lock().clone()
}

/// The open on its way, step by step from the key press (ms): what the
/// user waits for, written as one line to perf.log when it paints, so a
/// slow first open can be told apart from a slow page or a slow grab.
struct Timeline {
    pressed: Instant,
    what: &'static str,
    steps: Vec<(&'static str, f32)>,
}
static TIMELINE: Mutex<Option<Timeline>> = Mutex::new(None);

fn timeline_start(pressed: Instant, what: &'static str) {
    *TIMELINE.lock() = Some(Timeline { pressed, what, steps: vec![("start", pressed.elapsed().as_secs_f32() * 1000.0)] });
}

fn timeline_mark(step: &'static str) {
    if let Some(t) = TIMELINE.lock().as_mut() {
        if t.steps.len() < 24 {
            t.steps.push((step, t.pressed.elapsed().as_secs_f32() * 1000.0));
        }
    }
}

/// The open painted: its timeline goes to perf.log (always: one short line
/// per open, never while nothing opens). `page`: what the page measured
/// (Unix ms): it got the open, and its first frame was on screen.
fn timeline_done(seq: u64, cold: bool, page: Option<(f64, f64)>) -> String {
    let Some(t) = TIMELINE.lock().take() else { return String::new() };
    let now_wall = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
    let pressed_wall = now_wall - t.pressed.elapsed().as_secs_f64() * 1000.0;
    let mut steps = t.steps;
    if let Some((got, painted)) = page {
        for (name, at) in [("page got the open", got), ("page painted", painted)] {
            if at > 0.0 {
                steps.push((name, (at - pressed_wall).max(0.0) as f32));
            }
        }
    }
    steps.push(("shown", t.pressed.elapsed().as_secs_f32() * 1000.0));
    steps.sort_by(|a, b| a.1.total_cmp(&b.1));
    let line = format!(
        "hub-open #{seq} {} {}: {}",
        t.what,
        if cold { "cold" } else { "warm" },
        steps.iter().map(|(n, ms)| format!("{n} {ms:.0}")).collect::<Vec<_>>().join(", ")
    );
    crate::perf::append_line(&line);
    line
}

/// Hotkey entry point: snip whatever is on screen right now.
pub fn begin(app: AppHandle) {
    begin_with(app, false, "shot");
}

/// `hide_main`: the request came from Lastshot's own window, which would
/// otherwise be in the picture. It is hidden first and shown again after.
/// `mode`: "shot" or "rec", the tab the snip bar opens on.
pub fn begin_with(app: AppHandle, hide_main: bool, mode: &'static str) {
    // A snip key while a delayed screenshot counts down: it is cancelled (the countdown is click-through).
    if cancel_delay(&app) {
        crate::toast::show(&app, "Delayed screenshot cancelled", "A screenshot key was pressed during the countdown.");
        return;
    }
    begin_full(app, hide_main, mode, false);
}

/// `restore`: Lastshot's window was hidden by an earlier snip (a delayed
/// one) and comes back when this one closes.
fn begin_full(app: AppHandle, hide_main: bool, mode: &'static str, restore: bool) {
    begin_open(app, hide_main, mode, restore, true);
}

/// The hub opened again by Lastshot itself. `may_check`: the screen check
/// may run (the hub was up, the user is in it, not playing: its screen
/// changed, or its game went to exclusive full screen); false: only a
/// "seen" of a moment ago opens it live, anything else opens it on its keys
/// (the safe side).
fn reopen_hub(app: AppHandle, may_check: bool) {
    begin_open(app, false, "hub", false, may_check);
}

/// `may_probe`: a key or menu press (the user is opening the hub, not
/// playing): the screen check (`screen_probe`) may run alongside the open.
fn begin_open(app: AppHandle, hide_main: bool, mode: &'static str, restore: bool, may_probe: bool) {
    let pressed = Instant::now();
    // Read before anything of ours can take the foreground.
    let front = front_window_handle();
    tauri::async_runtime::spawn(async move {
        if scroll_seq().is_some() {
            log::info!("[snip] a snip key during a scrolling capture: it stops and keeps what it has");
            snip_scroll_stop(true);
            return;
        }
        let blind_open = PENDING.lock().as_ref().filter(|p| p.blind).map(|p| (p.capture.seq, p.front));
        if let Some((seq, game)) = blind_open {
            if still_exclusive() {
                if matches!(mode, "hub" | "hub-full" | "bar") {
                    // Nothing of the hub can be seen, so a toggle would be a
                    // trap (the second "did it work?" press turned the keys
                    // off). They stay on until the game is left; the press
                    // checks the screen again (the game may be composed
                    // now), at most every 30 s (no marker over the game on
                    // every press).
                    let f = crate::frames::front().filter(|f| f.hwnd == game);
                    let check = may_probe && f.as_ref().is_some_and(|f| open_plan(seen_known(f), true).1);
                    log::info!(
                        "[snip] hub press over the exclusive game: its keys stay on (they go when you leave the game){}",
                        if check { "; the screen is checked again" } else { "; checked lately, not again yet" }
                    );
                    if let Some(f) = f.filter(|_| check) {
                        check_open(&app, seq, f, "hub");
                    }
                } else {
                    // A snip key while the hub's keys are on: the game's
                    // screen at once, the keys stay.
                    let screen = (*BAR_SCREEN.lock()).or_else(|| crate::frames::front().map(|f| MonRect::new(f.monitor.0, f.monitor.1, f.monitor.2 - f.monitor.0, f.monitor.3 - f.monitor.1)));
                    if let Some(screen) = screen {
                        blind_snip(&app, mode, screen, game).await;
                    }
                }
                return;
            }
            // The game left exclusive full screen: the hub can be seen now.
            log::info!("[snip] hub press: the game is no longer in exclusive full screen, the keys-only hub gives way to the live hub");
            close_overlay(&app);
        }
        let open = PENDING.lock().as_ref().map(|p| (p.opened.elapsed(), p.capture.seq, p.cold));
        if let Some((age, seq, cold)) = open {
            let win = app.get_webview_window(SNIP_LABEL);
            let painted = SHOWN.load(Ordering::Acquire) == seq;
            // CAP-007/008/009: an open on its way (a cold first open builds
            // its page first) is never undone by an impatient second press,
            // and never destroyed while it may still paint. It counts as
            // stuck only after the same wait `watch_open` gives it (which
            // takes it down itself, with a note).
            let stuck_after = Duration::from_millis(if cold || !READY.load(Ordering::Acquire) { 12_000 } else { 4_000 });
            if !painted && age < stuck_after {
                timeline_mark("press again (still opening)");
                log::info!("[snip] {mode} press while open #{seq} is still on its way ({:.0} ms, {}): seen, it opens as it is", age.as_secs_f32() * 1000.0, if cold { "cold" } else { "warm" });
                return;
            }
            if painted {
                // Already snipping: the plain snip shortcut pressed again
                // opens (or closes) the hub over the frozen screen.
                if matches!(mode, "shot" | "hub" | "hub-full") && !hide_main && !restore {
                    // The quick bar closes; the full layer goes to its hub.
                    if PENDING.lock().as_ref().is_some_and(|p| p.bar || p.nofocus) {
                        log::info!("[snip] the hub key again: the hub closes");
                        close_overlay(&app);
                    } else {
                        let _ = app.emit_to(SNIP_LABEL, EVT_SNIP_HUB, ());
                    }
                }
                return;
            }
            // The page never showed that one: start over with a new page, so
            // a broken page can never block screenshots until a restart.
            log::warn!("[snip] the overlay never showed; building it again");
            if take_pending().is_some_and(|p| p.restore_main) {
                show_main(&app);
            }
            READY.store(false, Ordering::Release);
            if let Some(w) = win {
                let _ = w.destroy();
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if OPENING.swap(true, Ordering::AcqRel) {
            timeline_mark("press again (screen being taken)");
            log::info!("[snip] {mode} press while an open is on its way (the screen is being taken): seen, it opens as it is");
            return;
        }
        let _opening = Opening;
        timeline_start(pressed, mode);

        let main = app.get_webview_window("main");
        let restore_main = restore
            || hide_main
                && main
                    .as_ref()
                    .map(|w| w.is_visible().unwrap_or(false))
                    .unwrap_or(false);
        if restore_main {
            if let Some(w) = main.as_ref() {
                let _ = w.hide();
            }
            // Let the compositor drop our window before the grab: a few
            // composed frames, not a fixed wait.
            wait_frames(3).await;
        }

        let (mut scope, hub_opens, hub_key, bar_at) = {
            let st = app.state::<AppState>();
            let s = st.settings.read();
            (s.snip_scope.clone(), s.hub_opens.clone(), s.hotkey_snip.clone(), s.quick_bar_at)
        };
        // Settings › Screenshots › "The hub shortcut opens": the quick bar
        // (default), the full hub, or straight the snip. The tray and the
        // hub's own buttons ask for the full hub ("hub-full").
        let mode = match mode {
            "hub" if hub_opens == "shot" => "shot",
            // The quick bar is gone (archive/REMOVED.md): "bar" means the hub.
            "hub-full" | "bar" => "hub",
            m => m,
        };
        // The last area and the window in front may be on any screen.
        if mode == "last" || mode == "window" || mode == "resnip" {
            scope = "all".into();
        }
        // Test copies snip a made-up desktop, never the user's screen.
        let test_screen = crate::startup::test_offscreen() || std::env::var_os("LASTSHOT_TEST_SCREEN").is_some();
        // The rule: over an app that fills its screen (a game in any full
        // screen mode), nothing of ours takes the focus or the activation,
        // ever. A game minimises or leaves full screen when it loses it.
        let front_app = if test_screen { test_front() } else { crate::frames::front() };
        let full = front_app.as_ref().and_then(|f| f.kind.map(|k| (f.monitor, k)));
        log::info!(
            "[snip] press ({mode}, {:.0} ms after the key): in front {}, full screen: {}",
            pressed.elapsed().as_secs_f32() * 1000.0,
            front_app.as_ref().map_or("nothing of another app", |f| f.what.as_str()),
            full.map_or("no", |(_, k)| k.name())
        );
        timeline_mark("front checked");
        let over_game = full.is_some() && !restore_main;
        let hub = mode == "hub";
        // The rule (CAP-003; LESSONS 13c, 36): over an app that fills its
        // screen (a game, in any full-screen mode) no press of ours activates
        // anything. The hub key's hub is drawn over the live screen; a snip
        // key's layer shows its frozen picture of the game's screen; neither
        // takes the activation, so the game keeps the focus and never
        // minimises. Their mouse comes from our input window and its hook,
        // Esc, Enter, Ctrl+C and a few more from short-lived keys of that
        // window, and typing asks first ("Bring Lastshot to the front": the
        // user's click, the one way the layer takes the focus over a game).
        // Over exclusive full screen nothing can be drawn at all: the hub
        // runs on its keys, a snip key takes the game's screen at once.
        let nofocus = over_game;
        // Windows says "exclusive" (QUNS 3) both for a game that really
        // holds the screen (nothing of ours is drawn) and for one that is
        // composed like any window (full-screen optimisations): only the
        // screen check (`screen_probe`: a marker of ours looked for in the
        // screen's own picture) tells. The open does not wait for it: the
        // live hub shows at once (click-through), its input window and mouse
        // hook wait for "seen"; "not seen" puts it on its keys at once. A
        // window known not to be seen opens on its keys, and is checked
        // again in case it is composed now.
        let game_hwnd = front_app.as_ref().map_or(0, |f| f.hwnd);
        let excl_screen = match full {
            Some((m, crate::frames::FullKind::Exclusive)) if nofocus => Some(m),
            _ => None,
        };
        // What is known for this window, as Windows describes it now (a
        // check made while it was described otherwise is dropped here).
        let known = front_app.as_ref().and_then(seen_known);
        let (blind, check) = match excl_screen {
            Some(_) => {
                let plan = open_plan(known, may_probe);
                log::info!(
                    "[snip] Windows says exclusive full screen: {}; {}",
                    match known {
                        Some((Verdict::Seen, age)) => format!("the hub was seen over this game {:.1} s ago", age.as_secs_f32()),
                        Some((Verdict::NotSeen, age)) => format!("the hub could not be seen over this game {:.1} s ago", age.as_secs_f32()),
                        Some((Verdict::Unsure, age)) => format!("the last check over this game had no sure answer {:.1} s ago", age.as_secs_f32()),
                        None => "not checked yet for this game window as it is now".into(),
                    },
                    match plan {
                        (true, true) => "it opens on its keys and the screen is checked again",
                        (true, false) => "it opens on its keys (no check from here)",
                        (false, true) => "it opens at once, its input waits for the screen check",
                        (false, false) => "it opens with its input at once",
                    }
                );
                plan
            }
            None => (false, false),
        };
        let checked_screen = front_app.clone().filter(|_| excl_screen.is_some() && check);
        // No full-screen app in front: the same live hub, drawn over the live
        // screen (nothing frozen), and it may take the focus (typing works).
        let desk_live = !over_game && mode == "hub";
        if let Some((_, kind)) = full.filter(|_| !restore_main) {
            // Over an app that fills its screen (a game): the layer opens on
            // that screen with the frozen picture of it, painted before it
            // shows, and only then takes the focus. A game that minimises on
            // losing it (Valorant in full screen) does so behind its own
            // picture: nothing changes on screen. On close the game is
            // restored and given the focus first; the layer goes only once
            // the game is back, so there is never a desktop in between.
            if blind && hub {
                log::info!("[snip] over a game in exclusive full screen: nothing can be drawn over it, so the hub runs on its keys alone");
            } else if blind {
                log::info!("[snip] over a game in exclusive full screen: nothing can be drawn over it, so the snip key takes the game's screen at once");
            } else if hub {
                log::info!("[snip] over a full-screen app ({}): the live hub, without the focus", kind.name());
            } else {
                log::info!("[snip] over a full-screen app ({}): the layer covers its screen with its picture, without the focus (the game keeps it)", kind.name());
            }
            // Over a game the layer stays on the game's screen, "all screens"
            // too: the hub's input and its hook cover that screen only.
            if scope != "all" || mode == "hub" {
                scope = "auto".into();
            }
        }
        // What was asked for ("hub", "shot", ...): the open again in this
        // mode if the screen check says the hub cannot be seen.
        let asked = mode;
        let mode = if (nofocus && hub) || desk_live { "bar" } else { mode };
        let game_screen = full.map(|(m, _)| MonRect::new(m.0, m.1, m.2 - m.0, m.3 - m.1));
        let SnipArea { area, monitors: mons, home } = match area_for(&scope, test_screen, game_screen) {
            Ok(a) => a,
            Err(e) => return fail(&app, restore_main, format!("Could not take the screenshot: {e}")),
        };
        let rect = (area.x, area.y, area.w as u32, area.h as u32);

        // The grab runs on its own thread below normal priority (the game's
        // threads come first) while the window gets ready over the area.
        // Without the focus the bar has no Snip: no grab at all (it would
        // only compete with the game for the GPU).
        // The hub needs no picture: it is taken when one of its tools starts
        // (snip_expand), of the live screen then.
        if blind && hub {
            let seq = open_blind(&app, pressed, front, restore_main, over_game, game_screen.unwrap_or(area), rect, mons.clone(), home, area, &hub_key);
            if let Some(m) = checked_screen {
                check_open(&app, seq, m, asked);
            }
            return;
        }
        if blind {
            blind_snip(&app, mode, game_screen.unwrap_or(area), game_hwnd).await;
            // Checked after the picture (the marker is never in it): the
            // next snip key knows whether the layer can be seen now.
            if let Some(m) = checked_screen {
                check_open(&app, 0, m, asked);
            }
            return;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        if mode != "bar" {
            let spawned = std::thread::Builder::new().name("snip-grab".into()).spawn(move || {
                let t = Instant::now();
                let g = quietly(|| if test_screen { test_grab(area) } else { imp::grab_area(area) });
                let _ = tx.send((g, t.elapsed().as_secs_f32() * 1000.0));
            });
            if let Err(e) = spawned {
                return fail(&app, restore_main, format!("Could not take the screenshot: {e}"));
            }
        }
        // The quick bar is a small window over the live screen; the picture
        // of the press is taken all the same (its Snip uses it).
        let bar = (mode == "bar").then(|| {
            let screen = game_screen.unwrap_or_else(|| mons[home].moved(rect.0, rect.1));
            if desk_live && !nofocus && !test_screen {
                // The desktop: never a window that covers the whole screen
                // (Windows would hide the taskbar for it): the work area.
                let r = desk_hub_rect(screen);
                log::info!("[snip] the hub takes {}x{} at {},{} of the {}x{} screen (the taskbar stays)", r.w, r.h, r.x, r.y, screen.w, screen.h);
                (r.x, r.y, r.w as u32, r.h as u32)
            } else if nofocus || desk_live {
                (screen.x, screen.y, screen.w as u32, screen.h as u32)
            } else {
                bar_rect(&app, screen, bar_at)
            }
        });
        let ready = ready_window(&app, bar.unwrap_or(rect)).await;
        timeline_mark(if matches!(ready, Ok(true)) { "window ready (cold: built or loading)" } else { "window ready" });
        let cold = match ready {
            Ok(cold) => cold,
            Err(e) => return fail(&app, restore_main, format!("Could not start the screenshot: {e}")),
        };
        if bar.is_some() {
            // The bar needs no picture: it shows now, and the press's picture
            // (for its Snip, Record and Hub) is filled in when the grab ends.
            let seq = SEQ.fetch_add(1, Ordering::AcqRel) + 1;
            let capture = SnipCapture {
                image: String::new(),
                seq,
                width: area.w as u32,
                height: area.h as u32,
                windows: Vec::new(),
                start_mode: mode.to_string(),
                monitors: mons.clone(),
                home,
                origin: [area.x, area.y],
                active: None,
                hub_key: hub_key.clone(),
                nofocus: false,
                pointer: None,
            };
            let monitors = mons.iter().map(|m| m.moved(rect.0, rect.1)).collect();
            *PENDING.lock() = Some(Pending {
                capture,
                bmp: Arc::new(Vec::new()),
                restore_main,
                opened: pressed,
                rect,
                monitors,
                front,
                grab_ms: 0.0,
                sent_ms: None,
                cold,
                bar: true,
                nofocus,
                blind: false,
                over_game,
            });
            HIDING.store(0, Ordering::Release);
            let replay = bar_replay(&app);
            let hub_screen = game_screen.unwrap_or_else(|| mons[home].moved(rect.0, rect.1));
            let mut keys = (nofocus || desk_live).then(|| bar_keys_on(&app, &hub_key, replay, hub_screen, bar.unwrap_or(rect), nofocus, desk_live));
            // The page needs the kind: over a borderless game the picking
            // tools may take the focus (it never minimises); over any other
            // full-screen game they are off.
            if let Some(k) = keys.as_mut() {
                k.kind = full.map_or("", |(_, k)| k.name()).to_string();
                if let Some(shown) = BAR_SHOWN.lock().as_mut() {
                    shown.kind = k.kind.clone();
                }
            }
            if nofocus && !hub_input::is_up() {
                // Without its input window the hub could not be clicked or
                // closed with Esc: it does not go up at all.
                log::warn!("[snip] hub press: the hub's input did not start, so it stays down");
                take_pending();
                crate::toast::show(&app, "The hub could not open", "Its input over the game did not start. Press the hub key again.");
                return;
            }
            // Before the page can paint: its input waits for the check.
            if checked_screen.is_some() {
                gate_check(seq);
            }
            let _ = app.emit_to(SNIP_LABEL, EVT_SNIP_OPEN, SnipOpen { seq, bar: true, replay, keys: keys.clone(), scroll: None });
            if READY.load(Ordering::Acquire) {
                put_on_screen(&app, seq, false);
            } else {
                watch_open(&app, seq, true);
            }
            if let Some(m) = checked_screen {
                check_open(&app, seq, m, asked);
            }
            // The live hub stays until its x, Esc or the hub key, or until
            // the game is left (no timer).
            drop(rx);
            return;
        }
        let (grabbed, grab_ms) = match rx.await {
            Ok(v) => v,
            Err(e) => return fail(&app, restore_main, format!("Could not take the screenshot: {e}")),
        };
        timeline_mark("screen taken");
        let grab = match grabbed {
            Ok(g) => g,
            Err(e) => return fail(&app, restore_main, format!("Could not take the screenshot: {e}")),
        };
        let seq = SEQ.fetch_add(1, Ordering::AcqRel) + 1;
        let capture = SnipCapture {
            image: String::new(),
            seq,
            width: area.w as u32,
            height: area.h as u32,
            windows: grab.windows,
            start_mode: mode.to_string(),
            monitors: mons.clone(),
            home,
            origin: [area.x, area.y],
            active: grab.active,
            hub_key: hub_key.clone(),
            nofocus,
            pointer: grab.pointer,
        };
        let monitors = mons.iter().map(|m| m.moved(rect.0, rect.1)).collect();
        *PENDING.lock() = Some(Pending {
            capture,
            bmp: Arc::new(grab.bmp),
            restore_main,
            opened: pressed,
            rect,
            monitors,
            front,
            grab_ms,
            sent_ms: None,
            cold,
            bar: bar.is_some(),
            nofocus,
            blind: false,
            over_game,
        });
        if over_game {
            COVERED_GAME.store(front, Ordering::Release);
        }
        HIDING.store(0, Ordering::Release);
        if nofocus {
            // The layer over a game, without the activation: its input
            // window (the mouse), Esc and the layer's keys, like a hub tool.
            let screen = game_screen.unwrap_or(area);
            let mut keys = bar_keys_on(&app, &hub_key, bar_replay(&app), screen, rect, true, false);
            keys.kind = full.map_or("", |(_, k)| k.name()).to_string();
            if let Some(shown) = BAR_SHOWN.lock().as_mut() {
                shown.kind = keys.kind.clone();
            }
            if !hub_input::is_up() {
                log::warn!("[snip] snip press over a game: the layer's input did not start, so it stays down");
                take_pending();
                crate::toast::show(&app, "The screenshot could not open", "Its input over the game did not start. Press the key again.");
                return;
            }
            hub_input::set_areas(&[(0, 0, rect.2 as i32, rect.3 as i32)]);
            hub_input::add_keys(layer_keys());
        }
        if checked_screen.is_some() {
            gate_check(seq);
        }
        let _ = app.emit_to(SNIP_LABEL, EVT_SNIP_OPEN, SnipOpen { seq, bar: false, replay: None, keys: None, scroll: None });
        // A page still loading (the first press) asks on its own once it is
        // up, and goes on screen then (`snip_ready`); if it never does, the
        // watch takes it down all the same.
        if READY.load(Ordering::Acquire) {
            put_on_screen(&app, seq, matches!(mode, "last" | "window"));
        } else {
            watch_open(&app, seq, true);
        }
        if let Some(m) = checked_screen {
            check_open(&app, seq, m, asked);
        }
    });
}

/// The hub over a game in exclusive full screen: nothing of ours can be seen
/// there (Windows gives the game the display), and a window shown over it
/// can make it minimise. So nothing goes up: no layer, no input window, no
/// mouse hook. The hub's keys (clip lengths, screenshot) are on until the
/// game is left; Esc stays the game's. What they did is said once the game
/// is left (Windows holds notifications back meanwhile), with, the first
/// time for a game, why the hub could not be seen. Returns the open's seq.
#[allow(clippy::too_many_arguments)]
fn open_blind(app: &AppHandle, pressed: Instant, front: isize, restore_main: bool, over_game: bool, screen: MonRect, rect: (i32, i32, u32, u32), mons: Vec<MonRect>, home: usize, area: MonRect, hub_key: &str) -> u64 {
    let seq = SEQ.fetch_add(1, Ordering::AcqRel) + 1;
    let capture = SnipCapture {
        image: String::new(),
        seq,
        width: area.w as u32,
        height: area.h as u32,
        windows: Vec::new(),
        start_mode: "bar".into(),
        monitors: mons.clone(),
        home,
        origin: [area.x, area.y],
        active: None,
        hub_key: hub_key.to_string(),
        nofocus: false,
        pointer: None,
    };
    let monitors = mons.iter().map(|m| m.moved(rect.0, rect.1)).collect();
    *PENDING.lock() = Some(Pending {
        capture,
        bmp: Arc::new(Vec::new()),
        restore_main,
        opened: pressed,
        rect,
        monitors,
        front,
        grab_ms: 0.0,
        sent_ms: None,
        cold: false,
        bar: true,
        nofocus: true,
        blind: true,
        over_game,
    });
    let replay = bar_replay(app);
    let keys = bar_keys_on(app, hub_key, replay, screen, (screen.x, screen.y, screen.w as u32, screen.h as u32), false, false);
    log::info!(
        "[snip] hub #{seq} on its keys over the exclusive game: {}{} (Esc stays the game's)",
        keys.lengths.iter().map(|l| format!("{}+{}", keys.mods, l.key)).collect::<Vec<_>>().join(", "),
        keys.shot.as_ref().map_or(String::new(), |k| format!(", {}+{k} a screenshot", keys.mods))
    );
    tell_begin(app, front, Some(blind_keys_words(&keys)));
    seq
}

/// The blind hub's keys in words, from what was really set: "Ctrl+Alt+1 to
/// 4 save the last 15 s, 30 s, 1 min or all of the replay, Ctrl+Alt+P takes
/// a screenshot".
pub(crate) fn blind_keys_words(keys: &BarKeys) -> String {
    let len = |s: Option<u32>| match s {
        None => "all of it".to_string(),
        Some(s) if s >= 60 && s % 60 == 0 => format!("{} min", s / 60),
        Some(s) => format!("{s} s"),
    };
    let mut parts = Vec::new();
    match keys.lengths.as_slice() {
        [] => {}
        [one] => parts.push(format!("{}+{} saves a clip ({})", keys.mods, one.key, len(one.seconds))),
        many => {
            let (first, last) = (&many[0], &many[many.len() - 1]);
            let lens: Vec<String> = many.iter().map(|l| len(l.seconds)).collect();
            parts.push(format!("{m}+{} to {} save a clip ({})", first.key, last.key, lens.join(", "), m = keys.mods));
        }
    }
    if let Some(k) = keys.shot.as_ref() {
        parts.push(format!("{}+{k} takes a screenshot", keys.mods));
    }
    if parts.is_empty() {
        "its keys could not be set (another app has them)".into()
    } else {
        parts.join(", ")
    }
}

/// A snip key over a game in exclusive full screen: nothing of ours can be
/// drawn there, and taking the focus would make the game leave full screen
/// (every screen goes black while the mode changes). So no layer: a picture
/// of the game's screen is taken at once (saved and copied as set), and the
/// actions that need the layer say why they cannot run. Said once the game
/// is left: while it holds the screen Windows drops notifications into the
/// Action Center unseen. A picture taken plays the save chime (the one
/// feedback that reaches over the game).
async fn blind_snip(app: &AppHandle, mode: &str, screen: MonRect, game: isize) {
    let what = match mode {
        "shot" | "last" | "window" | "free" => None,
        "rec" => Some("Recording an area"),
        "text" => Some("Copying text"),
        "colour" => Some("Picking a colour"),
        "live" => Some("Pin live"),
        _ => Some("This"),
    };
    if let Some(what) = what {
        log::info!("[snip] {mode} key over the exclusive game: not possible without the layer");
        tell_begin(app, game, None);
        tell_line(app, &format!("{what} was not started: it draws over the screen, and nothing can be drawn over a game in exclusive full screen."));
        tell_watch(app);
        return;
    }
    let t = Instant::now();
    let r = game_shot(app, screen).await;
    log::info!("[snip] snip key over the exclusive game: a screenshot of its screen in {:.0} ms ({})", t.elapsed().as_secs_f32() * 1000.0, if r.is_ok() { "done" } else { "failed" });
    tell_begin(app, game, None);
    match r {
        Ok(text) => {
            crate::startup::play_save_sound(app);
            tell_line(app, &format!("{text} (the whole screen: nothing can be drawn over a game in exclusive full screen)"));
        }
        Err(e) => tell_line(app, &format!("Screenshot not taken: {e}")),
    }
    tell_watch(app);
}

/// The capture layer's own keys while it is over a game without the focus
/// (besides Esc): played on the page as the real keys. Only while it is up;
/// the game gets them back the moment it closes. (MOD_CONTROL 2, MOD_SHIFT 4.)
const LAYER_KEYS: &[(u32, u32, &str)] = &[
    (0, 0x0D, "Enter"),
    (0, 0x2E, "Delete"),
    (0, 0x09, "Tab"),
    (2, 0x43, "Ctrl+C"),
    (2, 0x53, "Ctrl+S"),
    (2, 0x5A, "Ctrl+Z"),
    (2, 0x59, "Ctrl+Y"),
    (2 | 4, 0x5A, "Ctrl+Shift+Z"),
    (2, 0x50, "Ctrl+P"),
    (2, 0x45, "Ctrl+E"),
];
/// Their action ids start here (the hub's own keys count up from 1).
const LAYER_KEY_BASE: u8 = 200;

fn layer_keys() -> Vec<hub_input::HubKey> {
    LAYER_KEYS
        .iter()
        .enumerate()
        .map(|(i, &(mods, vk, name))| hub_input::HubKey { mods, vk, name: name.into(), action: LAYER_KEY_BASE + i as u8 })
        .collect()
}

/// To the layer's page: one of its keys was pressed over the game (the key's
/// name, "Ctrl+C").
pub const EVT_LAYER_KEY: &str = "lastshot://layer-key";

/// A hub action's outcome: the hub's own note shows it while the hub is on
/// screen; over an exclusive game it is told once the game is left (the
/// save chime says at once that it worked); with no hub any more, a
/// notification.
fn report_result(app: &AppHandle, ok: bool, text: &str) {
    if text.is_empty() {
        return;
    }
    let (blind, shown) = PENDING.lock().as_ref().map_or((false, false), |p| (p.blind, p.bar));
    if blind {
        tell_line(app, &if ok { text.to_string() } else { format!("Not done: {text}") });
    } else if !shown {
        if ok { crate::toast::show_info(app, "Lastshot", text) } else { crate::toast::show(app, "Lastshot: not done", text) }
    }
}

// ------------------------------------------- can the hub be seen over a game?
//
// Windows says a Direct3D game has the screen in exclusive full screen
// (QUNS_RUNNING_D3D_FULL_SCREEN) both when it really holds it (nothing of
// ours is drawn) and when it is a flip-model game composed like any window
// (full-screen optimisations). Nothing cheap tells the two apart, and
// "desktop duplication still delivers frames" does not either: it delivers
// the game's frames in both cases (the invisible-but-clickable hub of
// 2026-11-30). So a key press over such a game asks the screen itself
// (`screen_probe::check`: a marker of ours looked for in the screen's own
// picture), and nothing of ours takes a click until it says "seen".
// Never during play: only on a key press (the user is opening an overlay)
// or when the hub, up, opens again (its screen changed, or its game went to
// exclusive full screen under it). A "not seen" is checked again at most
// every 30 s per game window; a "seen" is trusted without a check for 2 s
// only, and only while Windows describes the game as it did at the check.

/// What a check said.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Verdict {
    /// The marker was in the screen's picture: our windows show.
    Seen,
    /// Frames came, none with the marker: nothing of ours shows.
    NotSeen,
    /// No answer worth keeping (no frame: a still scene; the check could
    /// not run; a picture it could not read): not seen for that open only,
    /// checked again soon.
    Unsure,
}

/// What the last check found for a game window on a screen, and how
/// Windows described it then. Any other description seen since (another
/// kind, another QUNS, another screen) drops it: a game that left exclusive
/// full screen and came back is unknown again (it may hold the screen now).
struct SeenCheck {
    screen: (i32, i32, i32, i32),
    game: isize,
    kind: Option<crate::frames::FullKind>,
    quns: i32,
    verdict: Verdict,
    at: Instant,
}
static SEEN_CHECK: Mutex<Option<SeenCheck>> = Mutex::new(None);
/// One check at a time (one duplication per screen in a process).
static CHECKING: AtomicBool = AtomicBool::new(false);
/// A "seen" this fresh is trusted without a check (the keys-only hub that
/// just gave way to the live hub; a reopen right after a check). Older, it
/// is only a hint: the hub opens live, its input waits for a new check.
const SEEN_FRESH: Duration = Duration::from_secs(2);
/// A "not seen" is checked again at most this often for the same game
/// window (no marker over a game that holds its screen on every press),
/// unless Windows describes the game differently since.
const RECHECK_AFTER: Duration = Duration::from_secs(30);
/// An unsure answer is checked again sooner.
const UNSURE_AFTER: Duration = Duration::from_secs(5);

/// Pure: whether a kept check still describes the window in front as it is.
fn check_matches(c: &SeenCheck, f: &crate::frames::Front) -> bool {
    c.game == f.hwnd && c.screen == f.monitor && c.kind == f.kind && c.quns == f.quns
}

/// The last check for the window in front, if Windows still describes it as
/// it did then: (what it said, how long ago). A different description of
/// the same window drops the check for good.
fn seen_known(f: &crate::frames::Front) -> Option<(Verdict, Duration)> {
    let mut g = SEEN_CHECK.lock();
    let c = g.as_ref()?;
    if check_matches(c, f) {
        return Some((c.verdict, c.at.elapsed()));
    }
    if c.game == f.hwnd {
        log::info!(
            "[snip] screen check dropped: the game is described differently now ({} on {:?}, QUNS {} then; {} on {:?}, QUNS {} now)",
            c.kind.map_or("not full screen", |k| k.name()),
            c.screen,
            c.quns,
            f.kind.map_or("not full screen", |k| k.name()),
            f.monitor,
            f.quns
        );
        *g = None;
    }
    None
}

/// Only a check that proved the hub visible, as the window is now.
fn known_seen(f: &crate::frames::Front) -> bool {
    matches!(seen_known(f), Some((Verdict::Seen, _)))
}

/// Pure: how an open over a game Windows calls exclusive starts, from what
/// is known for that game window and whether a check may run:
/// (on its keys alone, check the screen now).
/// - seen a moment ago: live, no check;
/// - no check allowed (the heartbeat's reopen, the reopen after "not
///   seen"): otherwise keys alone, never an input nobody proved visible;
/// - not seen lately (or unsure very lately): keys alone, no check (no
///   marker over the game on every press);
/// - not seen or unsure a while ago: keys alone at once, checked again
///   (composed now?);
/// - seen earlier or never checked: live at once, its input waits for the
///   check (the hub shows with no delay, takes no click before "seen").
pub(crate) fn open_plan(known: Option<(Verdict, Duration)>, may_check: bool) -> (bool, bool) {
    match (may_check, known) {
        (_, Some((Verdict::Seen, age))) if age < SEEN_FRESH => (false, false),
        (false, _) => (true, false),
        (true, Some((Verdict::NotSeen, age))) => (true, age >= RECHECK_AFTER),
        (true, Some((Verdict::Unsure, age))) => (true, age >= UNSURE_AFTER),
        (true, _) => (false, true),
    }
}

/// Pure: what a check's answer is kept as.
pub(crate) fn verdict_of(seen: &crate::screen_probe::Seen) -> Verdict {
    use crate::screen_probe::Seen;
    match seen {
        Seen::Yes { .. } => Verdict::Seen,
        Seen::No { .. } => Verdict::NotSeen,
        Seen::NoFrame { .. } | Seen::Failed(_) => Verdict::Unsure,
    }
}

/// Clears `CHECKING` however a check ends (a panic included).
struct CheckDone;
impl Drop for CheckDone {
    fn drop(&mut self) {
        CHECKING.store(false, Ordering::Release);
    }
}

/// One screen check of the game window `f` on a blocking thread below
/// normal priority, bounded; the answer is kept for the next press.
/// Some(true): the hub can be seen. None: another check held the screen
/// too long and nothing was checked (the open counts as not seen).
async fn check_seen(f: crate::frames::Front) -> Option<bool> {
    let m = f.monitor;
    let t = Instant::now();
    while CHECKING.swap(true, Ordering::AcqRel) {
        if t.elapsed() > Duration::from_millis(600) {
            log::info!("[snip] screen check: another one did not end in 600 ms; nothing checked, this open counts as not seen");
            return None;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // The replay's duplication of that screen: evidence for the log only.
    let replay = crate::media::recorder::screen_blocked(m);
    let task = tauri::async_runtime::spawn_blocking(move || {
        let _done = CheckDone;
        quietly(|| crate::screen_probe::check(m))
    });
    let look = match tokio::time::timeout(Duration::from_millis(crate::screen_probe::LIMIT_MS as u64 + 600), task).await {
        Ok(Ok(l)) => l,
        Ok(Err(e)) => crate::screen_probe::Look { seen: crate::screen_probe::Seen::Failed(format!("the check stopped: {e}")), via: "none", marker_ms: 0 },
        Err(_) => crate::screen_probe::Look { seen: crate::screen_probe::Seen::Failed("no answer in time".into()), via: "none", marker_ms: 0 },
    };
    let verdict = verdict_of(&look.seen);
    *SEEN_CHECK.lock() = Some(SeenCheck { screen: m, game: f.hwnd, kind: f.kind, quns: f.quns, verdict, at: Instant::now() });
    log::info!(
        "[snip] screen check in {:.0} ms ({}): {}; the marker was on the screen {} ms; the replay's duplication of that screen {}: {}",
        t.elapsed().as_secs_f32() * 1000.0,
        look.via,
        look.seen.describe(),
        look.marker_ms,
        match replay {
            Some(true) => "fails",
            Some(false) => "delivers",
            None => "is not running",
        },
        match verdict {
            Verdict::Seen => "the hub can be seen (capture hub)",
            Verdict::NotSeen => "the hub cannot be seen (it runs on its keys)",
            Verdict::Unsure => "no sure answer (the hub runs on its keys this time, checked again soon)",
        }
    );
    Some(verdict == Verdict::Seen)
}

/// The open whose input waits for its screen check, the hub input it
/// started (`hub_input::start_gen`), and the input that waits (open, the game
/// window), if its page painted first.
struct Gate {
    checking: u64,
    input: u64,
    waiting: Option<(u64, isize)>,
}
static GATE: Mutex<Gate> = Mutex::new(Gate { checking: 0, input: 0, waiting: None });

/// Open `seq`'s input waits for its check (set before its page can paint,
/// after its input window started).
fn gate_check(seq: u64) {
    let mut g = GATE.lock();
    g.checking = seq;
    g.input = hub_input::start_gen();
    g.waiting = None;
}

/// The page of open `seq` painted: true when its input must wait for the
/// check (it is kept and put up by `apply_seen`).
fn gate_input(seq: u64, front: isize) -> bool {
    let mut g = GATE.lock();
    if g.checking == seq && seq != 0 {
        g.waiting = Some((seq, front));
        true
    } else {
        false
    }
}

/// Open `seq`'s check has not answered yet.
fn gate_pending(seq: u64) -> bool {
    seq != 0 && GATE.lock().checking == seq
}

/// The check of open `seq` answered: the input that waited, if any, as
/// (the game window, that open's hub input).
fn gate_done(seq: u64) -> Option<(isize, u64)> {
    let mut g = GATE.lock();
    if g.checking != seq {
        return None;
    }
    g.checking = 0;
    let input = g.input;
    g.waiting.take().filter(|w| w.0 == seq).map(|w| (w.1, input))
}

/// Checks the screen for open `seq` (0: only to know it for the next
/// press) and acts on the answer.
fn check_open(app: &AppHandle, seq: u64, f: crate::frames::Front, mode: &'static str) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let visible = check_seen(f).await;
        if seq != 0 {
            apply_seen(&app, seq, visible, mode).await;
        }
    });
}

/// Waits (1 s at most) for an open on its way to finish.
async fn wait_not_opening() {
    let t = Instant::now();
    while OPENING.load(Ordering::Acquire) && t.elapsed() < Duration::from_secs(1) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The check of open `seq` answered (None: nothing was checked, which
/// counts as not seen for this open):
/// - live and seen: its input goes up (now, or when its page paints);
/// - live and not seen: it never took a click; it goes, and opens again on
///   its keys alone (a snip key: the game's screen is taken instead);
/// - on its keys and seen (the game is composed now): the live hub;
/// - on its keys and not seen: it stays as it is.
async fn apply_seen(app: &AppHandle, seq: u64, visible: Option<bool>, mode: &'static str) {
    let waiting = gate_done(seq);
    let blind = PENDING.lock().as_ref().filter(|p| p.capture.seq == seq).map(|p| p.blind);
    match (blind, visible == Some(true)) {
        (None, _) => log::info!("[snip] open #{seq} closed before its screen check answered: the answer is kept for the next press"),
        (Some(false), true) => match waiting {
            Some((front, input)) => {
                log::info!("[snip] open #{seq}: the hub is seen, its input goes up now");
                // Only this open's input, and only while it is still the
                // open on screen: a close and a new open in between never
                // get it (the input window checks it is that start too).
                let _ = app.run_on_main_thread(move || {
                    if PENDING.lock().as_ref().is_some_and(|p| p.capture.seq == seq && !p.blind) {
                        hub_input::show_for(input, true, front);
                    } else {
                        log::info!("[snip] open #{seq} went before its input could go up: nothing goes up");
                    }
                });
            }
            None => log::info!("[snip] open #{seq}: the hub is seen (its input goes up when its page has painted)"),
        },
        (Some(false), false) => {
            log::warn!(
                "[snip] open #{seq}: {}; it took no click (its input never went up), and it goes to its keys alone",
                if visible.is_none() { "the screen could not be checked" } else { "the hub cannot be seen over this game" }
            );
            close_overlay(app);
            wait_not_opening().await;
            begin_open(app.clone(), false, mode, false, false);
        }
        (Some(true), true) => {
            log::info!("[snip] open #{seq}: the game is composed now, the keys-only hub gives way to the live hub");
            // They will see the hub: no "why it could not be seen".
            if let Some(t) = TELL.lock().as_mut() {
                t.keys = None;
            }
            close_overlay(app);
            wait_not_opening().await;
            begin_open(app.clone(), false, mode, false, true);
        }
        (Some(true), false) => log::info!("[snip] open #{seq}: still not seen, the hub stays on its keys"),
    }
}

/// The heartbeat's reopen after the game went exclusive may check the
/// screen once per 10 s per game window: a game whose description keeps
/// changing never makes the hub reopen and check over and over (it goes to
/// its keys instead, the safe side).
fn flip_check_allowed(game: isize) -> bool {
    static LAST: Mutex<Option<(isize, Instant)>> = Mutex::new(None);
    let mut g = LAST.lock();
    if g.is_some_and(|(h, at)| h == game && at.elapsed() < Duration::from_secs(10)) {
        return false;
    }
    *g = Some((game, Instant::now()));
    true
}

/// The blind hub's game still holds its screen in exclusive full screen
/// (known answers only: never a check).
fn still_exclusive() -> bool {
    let Some(front) = PENDING.lock().as_ref().filter(|p| p.blind).map(|p| p.front) else { return false };
    crate::frames::front().is_some_and(|f| f.hwnd == front && f.kind == Some(crate::frames::FullKind::Exclusive) && !known_seen(&f))
}

// ------------------------------------------------- told once the game is left

/// What happened over a game that holds its screen in exclusive full
/// screen, told once Windows shows notifications again (while the game
/// holds the screen they go to the Action Center unseen).
struct Tell {
    game: isize,
    /// "Aimbeast", and its exe for the "said once" list.
    name: String,
    exe: String,
    /// The hub ran on its keys (in words): the first time for a game, why it
    /// could not be seen is told too.
    keys: Option<String>,
    lines: Vec<String>,
}
static TELL: Mutex<Option<Tell>> = Mutex::new(None);
static TELL_WATCH: AtomicBool = AtomicBool::new(false);

/// The game's exe and its name for people.
fn game_names(game: isize) -> (String, String) {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
        let mut pid = 0u32;
        if game != 0 {
            unsafe { GetWindowThreadProcessId(HWND(game as _), Some(&mut pid)) };
        }
        let exe = (pid != 0).then(|| crate::foreground::exe_of_pid(pid)).flatten().unwrap_or_default();
        if !exe.is_empty() {
            let name = crate::appname::window_app(game, &exe);
            return (exe, name);
        }
    }
    let _ = game;
    (String::new(), "the game".into())
}

/// Starts (or adds to) what is told about `game`. `keys`: the hub runs on
/// its keys over it (in words).
fn tell_begin(app: &AppHandle, game: isize, keys: Option<String>) {
    let old = {
        let mut t = TELL.lock();
        if t.as_ref().is_some_and(|t| t.game == game) {
            if let (Some(t), Some(k)) = (t.as_mut(), keys) {
                t.keys = Some(k);
            }
            return;
        }
        let (exe, name) = game_names(game);
        t.replace(Tell { game, name, exe, keys, lines: Vec::new() })
    };
    // Another game's: that one was left.
    if let Some(old) = old {
        tell_show(app, old);
    }
}

fn tell_line(app: &AppHandle, line: &str) {
    let mut t = TELL.lock();
    match t.as_mut() {
        Some(t) if t.lines.len() < 20 => t.lines.push(line.to_string()),
        Some(_) => {}
        None => {
            drop(t);
            crate::toast::show_info(app, "Lastshot", line);
        }
    }
}

/// Pure: whether what is held can be said now: no keys-only hub is up over
/// the game, and Windows shows notifications again (the game let go of the
/// screen, or it is gone).
pub(crate) fn tell_now(blind_up: bool, exclusive_now: bool, game_gone: bool) -> bool {
    !blind_up && (!exclusive_now || game_gone)
}

/// Says what is held once the game lets go of the screen (checked twice a
/// second: one window query and Windows' notification state).
fn tell_watch(app: &AppHandle) {
    if TELL.lock().is_none() || TELL_WATCH.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut ready_since: Option<Instant> = None;
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let Some(game) = TELL.lock().as_ref().map(|t| t.game) else { break };
            let blind_up = PENDING.lock().as_ref().is_some_and(|p| p.blind && p.front == game);
            if tell_now(blind_up, crate::frames::d3d_exclusive(), !window_alive(game)) {
                // A moment more: Windows' own state settles after a mode change.
                let since = *ready_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= Duration::from_millis(700) {
                    let t = TELL.lock().take();
                    if let Some(t) = t {
                        tell_show(&app, t);
                    }
                    break;
                }
            } else {
                ready_since = None;
            }
        }
        TELL_WATCH.store(false, Ordering::Release);
    });
}

fn window_alive(hwnd: isize) -> bool {
    #[cfg(windows)]
    unsafe {
        hwnd != 0 && windows::Win32::UI::WindowsAndMessaging::IsWindow(windows::Win32::Foundation::HWND(hwnd as _)).as_bool()
    }
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        false
    }
}

/// Pure: the notification for what was held: (title, body), or None when
/// there is nothing to say. `first`: why the hub could not be seen is said
/// (the first time for this game).
pub(crate) fn tell_text(name: &str, keys: Option<&str>, first: bool, lines: &[String]) -> Option<(String, String)> {
    let done = lines.join("\n");
    match keys {
        Some(keys) if first => {
            let mut body = format!(
                "{name} runs in exclusive full screen, where Windows lets nothing be drawn over a game, so the hub stayed hidden. Its keys still worked: {keys}. To see the hub, set the game to borderless or windowed full screen in its video settings."
            );
            if !done.is_empty() {
                body.push_str("\n\n");
                body.push_str(&done);
            }
            Some((format!("The hub can't show over {name}"), body))
        }
        _ if done.is_empty() => None,
        _ => Some((format!("While you played {name}"), done)),
    }
}

fn tell_show(app: &AppHandle, t: Tell) {
    let key = t.exe.to_ascii_lowercase();
    let first = t.keys.is_some()
        && app.try_state::<AppState>().is_some_and(|st| {
            let mut s = st.settings.write();
            if s.hub_blind_told.iter().any(|e| e == &key) {
                false
            } else {
                if !key.is_empty() {
                    s.hub_blind_told.push(key.clone());
                    let s2 = s.clone();
                    std::thread::spawn(move || {
                        let _ = s2.save();
                    });
                }
                true
            }
        });
    if let Some((title, body)) = tell_text(&t.name, t.keys.as_deref(), first, &t.lines) {
        log::info!("[snip] over {} in exclusive full screen: told now ({title}): {}", t.name, body.replace('\n', " · "));
        crate::toast::show_info(app, &title, &body);
    }
}

/// Waits until the desktop compositor has shown `n` more frames (a window
/// hidden before is gone from the screen then). 220 ms at most.
async fn wait_frames(n: u32) {
    let t = Instant::now();
    let done = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        for _ in 0..n {
            if unsafe { windows::Win32::Graphics::Dwm::DwmFlush() }.is_err() {
                return false;
            }
        }
        #[cfg(not(windows))]
        let _ = n;
        cfg!(windows)
    });
    match tokio::time::timeout(Duration::from_millis(220), done).await {
        Ok(Ok(true)) => log::debug!("[snip] compositor caught up in {:.0} ms", t.elapsed().as_secs_f32() * 1000.0),
        _ => tokio::time::sleep(Duration::from_millis(220).saturating_sub(t.elapsed())).await,
    }
}

/// The live hub's window on a desktop screen (physical px): the work area,
/// so the taskbar stays visible and clickable (see `snip_geo::live_hub_rect`).
fn desk_hub_rect(screen: MonRect) -> MonRect {
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::Foundation::{HWND, POINT, RECT};
        use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST};
        use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, FindWindowW, GetWindowRect};
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        let rect_of = |r: RECT| MonRect::new(r.left, r.top, r.right - r.left, r.bottom - r.top);
        unsafe {
            let mon = MonitorFromPoint(POINT { x: screen.x + screen.w / 2, y: screen.y + screen.h / 2 }, MONITOR_DEFAULTTONEAREST);
            if !GetMonitorInfoW(mon, &mut mi).as_bool() {
                return crate::snip_geo::live_hub_rect(screen, None, None);
            }
            // The screen as Windows has it now (same as `screen` normally).
            let mon_rect = rect_of(mi.rcMonitor);
            let work = rect_of(mi.rcWork);
            // The taskbar's edge matters only when it is hidden away.
            let mut edge = None;
            if work == mon_rect {
                let mut trays: Vec<HWND> = Vec::new();
                if let Ok(h) = FindWindowW(w!("Shell_TrayWnd"), None) {
                    trays.push(h);
                }
                let mut prev = HWND::default();
                while let Ok(h) = FindWindowExW(None, prev, w!("Shell_SecondaryTrayWnd"), None) {
                    trays.push(h);
                    prev = h;
                }
                for t in trays {
                    let mut r = RECT::default();
                    if GetWindowRect(t, &mut r).is_ok() {
                        edge = edge.or(crate::snip_geo::taskbar_edge(mon_rect, rect_of(r)));
                    }
                }
            }
            crate::snip_geo::live_hub_rect(mon_rect, Some(work), edge)
        }
    }
    #[cfg(not(windows))]
    {
        crate::snip_geo::live_hub_rect(screen, None, None)
    }
}

/// The quick bar's size in logical pixels (the page lays it out to fit).
const BAR_W: f64 = 720.0;
const BAR_H: f64 = 58.0;

/// Where the quick bar goes on `screen` (desktop px): where the user left it
/// (fractions of the screen), else top centre, clear of the edge.
fn bar_rect(app: &AppHandle, screen: MonRect, at: Option<[f32; 2]>) -> (i32, i32, u32, u32) {
    let scale = app
        .monitor_from_point((screen.x + screen.w / 2) as f64, (screen.y + screen.h / 2) as f64)
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    bar_place(screen, scale, at)
}

/// The bar's rectangle on a screen at a DPI scale (pure, tested).
pub(crate) fn bar_place(screen: MonRect, scale: f64, at: Option<[f32; 2]>) -> (i32, i32, u32, u32) {
    let w = ((BAR_W * scale).round() as i32).min(screen.w).max(1);
    let h = ((BAR_H * scale).round() as i32).min(screen.h).max(1);
    let [fx, fy] = at.unwrap_or([0.5, 0.0]);
    let margin = (16.0 * scale).round() as i32;
    let cx = screen.x + (fx.clamp(0.0, 1.0) as f64 * screen.w as f64).round() as i32;
    let x = (cx - w / 2).clamp(screen.x, screen.x + screen.w - w);
    let top = if at.is_some() { screen.y + (fy.clamp(0.0, 1.0) as f64 * screen.h as f64).round() as i32 } else { screen.y + margin };
    let y = top.clamp(screen.y, screen.y + screen.h - h);
    (x, y, w as u32, h as u32)
}

/// The quick bar's Snip, Record or Hub: the window grows over the screen
/// and the full layer opens on the picture taken at the press. `mode`:
/// "shot", "rec", "hub", "text" or "colour".
#[tauri::command]
pub async fn snip_expand(app: AppHandle, mode: String) -> Result<SnipCapture, String> {
    let mode = match mode.as_str() {
        "rec" | "hub" | "text" | "colour" | "free" | "live" => mode,
        _ => "shot".to_string(),
    };
    if PENDING.lock().as_ref().is_some_and(|p| p.blind) {
        return Err("Nothing can be drawn over a game in exclusive full screen.".into());
    }
    // Over a game the layer never takes the focus (Valorant minimises even
    // borderless): it grows over its picture without it, and the hub's
    // input window and mouse hook drive it (every press on its screen is
    // the layer's while it is up), Esc is the hub's own key.
    // The picture is taken now, of the live screen (the hub is never in it:
    // the layer is kept out of captures; shown in captures, it hides first).
    let need = PENDING.lock().as_ref().filter(|p| p.bmp.is_empty()).map(|p| p.rect);
    if let Some((x, y, w, h)) = need {
        let area = MonRect::new(x, y, w as i32, h as i32);
        let test_screen = crate::startup::test_offscreen() || std::env::var_os("LASTSHOT_TEST_SCREEN").is_some();
        let hide_first = crate::area_frame::shown_in_captures() && !test_screen;
        if hide_first {
            if let Some(win) = app.get_webview_window(SNIP_LABEL) {
                let _ = win.hide();
            }
            wait_frames(2).await;
        }
        let t = Instant::now();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let grabbed = match std::thread::Builder::new().name("snip-grab".into()).spawn(move || {
            let _ = tx.send(quietly(|| if test_screen { test_grab(area) } else { imp::grab_area(area) }));
        }) {
            Ok(_) => match rx.await {
                Ok(Ok(g)) => Ok(g),
                Ok(Err(e)) => Err(format!("Could not take the screen picture: {e}")),
                Err(e) => Err(e.to_string()),
            },
            Err(e) => Err(e.to_string()),
        };
        let g = match grabbed {
            Ok(g) => g,
            Err(e) => {
                // Never a hidden hub whose input still takes presses over
                // invisible widgets: it comes back as it was, the page says
                // why the tool did not start.
                log::warn!("[snip] a hub tool could not start: {e}");
                if hide_first {
                    let a = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Some(w) = a.get_webview_window(SNIP_LABEL) {
                            show_quietly(&w);
                        }
                    });
                }
                return Err(e);
            }
        };
        let ms = t.elapsed().as_secs_f32() * 1000.0;
        let mut guard = PENDING.lock();
        if guard.is_none() {
            drop(guard);
            hub_input::close();
            return Err("no screenshot is open".into());
        }
        let Some(p) = guard.as_mut() else { return Err("no screenshot is open".into()) };
        p.bmp = Arc::new(g.bmp);
        p.capture.windows = g.windows;
        p.capture.active = g.active;
        p.capture.pointer = g.pointer;
        p.grab_ms = ms;
        log::info!("[snip] hub #{}: a tool starts, the picture is taken now ({ms:.0} ms)", p.capture.seq);
    }
    let (rect, capture) = {
        let mut p = PENDING.lock();
        let p = p.as_mut().ok_or("no screenshot is open")?;
        p.bar = false;
        p.capture.start_mode = mode;
        p.capture.nofocus = p.nofocus;
        if p.nofocus {
            log::info!("[snip] the live hub grows into the layer over its picture, still without the focus (the game keeps it)");
        }
        (p.rect, p.capture.clone())
    };
    let Some(win) = app.get_webview_window(SNIP_LABEL) else {
        // No layer: nothing may keep taking presses.
        close_overlay(&app);
        return Err("the layer is gone".into());
    };
    if capture.nofocus {
        // All of the screen is the layer's now: no press reaches the game
        // while it is up. Its keys (Enter, Ctrl+C, ...) too.
        hub_input::set_areas(&[(0, 0, rect.2 as i32, rect.3 as i32)]);
        hub_input::add_keys(layer_keys());
        let front = PENDING.lock().as_ref().filter(|p| p.over_game).map_or(0, |p| p.front);
        COVERED_GAME.store(front, Ordering::Release);
    } else {
        bar_keys_off(&app);
        // The grown layer takes the focus: no NOACTIVATE or click-through
        // left over from the live hub.
        let w2 = win.clone();
        let _ = app.run_on_main_thread(move || {
            no_activate(&w2, false);
            click_through(&w2, false);
        });
    }
    let (x, y, w, h) = rect;
    let place = if crate::startup::test_offscreen() { (-30000, 100, w, h) } else { (x, y, w, h) };
    place_window(&win, place).map_err(|e| e.to_string())?;
    Ok(capture)
}

/// The quick bar's "Clip last N s": the game gets the focus back and the bar
/// goes first, then the replay is saved and a notification (which never takes
/// the focus) says how it went. `seconds`: None keeps all of the buffer.
#[tauri::command]
pub async fn snip_clip(app: AppHandle, seconds: Option<f32>) -> Result<(), String> {
    close_overlay(&app);
    let st = app.state::<AppState>();
    // A save says itself (the card, or with the card off a notification).
    if let Err(e) = crate::commands::save_instant_replay(st, app.clone(), seconds, Some("quick-bar".into()), None).await {
        crate::save_card::failed(&app, "Clip not saved", &e);
    }
    Ok(())
}

// ------------------------------------------------- the bar without the focus

/// What a short-lived bar key does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BarAction {
    Clip(Option<u32>),
    Shot,
    Close,
}

/// The live hub's own keys while it is up without the focus: their action
/// ids (hub_input registers them on its own window) and what they do.
static BAR_KEYS: parking_lot::Mutex<Vec<(u8, BarAction)>> = parking_lot::Mutex::new(Vec::new());
/// What the page shows for them (for a page that loads late).
static BAR_SHOWN: parking_lot::Mutex<Option<BarKeys>> = parking_lot::Mutex::new(None);
/// The screen the bar's screenshot key saves.
static BAR_SCREEN: parking_lot::Mutex<Option<MonRect>> = parking_lot::Mutex::new(None);
/// The last time a bar key was used (the bar goes when nothing is pressed).
static BAR_USED: parking_lot::Mutex<Option<Instant>> = parking_lot::Mutex::new(None);
/// A clip or a screenshot from the bar is running.
static BAR_BUSY: AtomicBool = AtomicBool::new(false);

/// The lengths the bar offers for a buffer of `buffer` s: the ready ones
/// shorter than the buffer, then all of it (None); five at most. Same list as
/// the page's `barLengths`.
pub(crate) fn bar_lengths(buffer: u32) -> Vec<Option<u32>> {
    let mut v: Vec<Option<u32>> = [15u32, 30, 60, 120, 300].into_iter().filter(|s| *s < buffer).map(Some).collect();
    v.push(None);
    let skip = v.len().saturating_sub(5);
    v.split_off(skip)
}

/// The modifiers of the hub key ("Ctrl+Alt" for Ctrl+Alt+S). A key with no
/// modifier, or Shift alone, gets Ctrl+Alt: the bar never takes a plain key.
pub(crate) fn bar_mods(hub_key: &str) -> String {
    let parts: Vec<&str> = hub_key.split('+').map(str::trim).filter(|p| !p.is_empty()).collect();
    let mods = if parts.len() > 1 { parts[..parts.len() - 1].join("+") } else { String::new() };
    let real = mods.split('+').any(|m| matches!(m.to_ascii_lowercase().as_str(), "ctrl" | "control" | "alt" | "win" | "super" | "meta"));
    if real {
        mods
    } else {
        "Ctrl+Alt".into()
    }
}

/// Starts the live hub's input (its window over `rect`, hidden until the page
/// is painted) and its keys, each one only if it is free; says which.
fn bar_keys_on(app: &AppHandle, hub_key: &str, replay: Option<BarReplay>, screen: MonRect, rect: (i32, i32, u32, u32), esc: bool, focus: bool) -> BarKeys {
    bar_keys_off(app);
    let mods = bar_mods(hub_key);
    let (record, taken): (Option<String>, Vec<String>) = match app.try_state::<AppState>() {
        Some(st) => {
            let s = st.settings.read();
            let all: Vec<String> = s.taken_keys(&[]);
            ((!s.hotkey_record.trim().is_empty()).then(|| s.hotkey_record.clone()), all)
        }
        None => (None, Vec::new()),
    };
    if esc {
        LIVE_ASKED.store(false, Ordering::Release);
    }
    let mod_bits = hub_input::mods_of(&mods);
    let mut wanted: Vec<hub_input::HubKey> = Vec::new();
    let mut actions: Vec<(u8, BarAction)> = Vec::new();
    let mut missing = Vec::new();
    // Esc first: the hub has no focus, so Esc is a key of the hub's own
    // window while it is up (the game gets it back the moment the hub closes).
    // With the focus (the desktop) the page has Esc; over an exclusive game
    // Esc stays the game's (nothing is on screen to close).
    if esc {
        wanted.push(hub_input::HubKey { mods: 0, vk: 0x1B, name: "Esc".into(), action: hub_input::ACTION_ESC });
    }
    let mut add = |last: &str, vk: u32, action: BarAction| {
        let accel = format!("{mods}+{last}");
        if taken.contains(&accel.to_ascii_lowercase()) {
            log::info!("[snip] hub key {accel} not set: a Lastshot key uses it");
            missing.push(accel);
            return;
        }
        let id = actions.len() as u8 + 1;
        actions.push((id, action));
        wanted.push(hub_input::HubKey { mods: mod_bits, vk, name: accel, action: id });
    };
    let mut lengths = Vec::new();
    if replay.is_some_and(|r| r.on) {
        let buffer = replay.map_or(60, |r| r.buffer_seconds.round() as u32);
        for (i, l) in bar_lengths(buffer).into_iter().enumerate() {
            let key = (i + 1).to_string();
            add(&key, 0x31 + i as u32, BarAction::Clip(l));
            lengths.push(BarLen { seconds: l, key });
        }
    }
    add("P", 0x50, BarAction::Shot);
    let not_set = hub_input::start(live_sink(app), wanted, (rect.0, rect.1, rect.2 as i32, rect.3 as i32));
    lengths.retain(|l| !not_set.contains(&format!("{mods}+{}", l.key)));
    let shot = (!not_set.contains(&format!("{mods}+P")) && !missing.contains(&format!("{mods}+P"))).then(|| "P".to_string());
    lengths.retain(|l| !missing.contains(&format!("{mods}+{}", l.key)));
    missing.extend(not_set);
    *BAR_KEYS.lock() = actions;
    *BAR_SCREEN.lock() = Some(screen);
    *BAR_USED.lock() = Some(Instant::now());
    let recording = app.try_state::<AppState>().is_some_and(|st| st.engine.recording_status().is_some());
    let wheel = esc || focus || hub_input::wheel_reaches_hub();
    let keys = BarKeys { mods, lengths, shot, close: hub_key.to_string(), record, kind: String::new(), recording, missing, wheel, focus };
    *BAR_SHOWN.lock() = Some(keys.clone());
    log::info!("[snip] live hub keys {:?}", keys);
    heartbeat(app);
    keys
}

/// While the live hub is up, the UI thread says it is alive every 500 ms;
/// the input thread takes its window and keys down after 3 s of silence (a
/// stuck UI thread never traps the mouse or Esc).
///
/// It also watches the game: the live hub is drawn over it, so when the user
/// leaves it (Alt+Tab to another app, Win+D, the game minimised, Lastshot's
/// window opened) the hub closes. Its input window lies over the whole
/// screen, taskbar included, and would block that app otherwise. Clicks on
/// the hub never change the window in front (it never activates), and
/// Alt+Tab's switcher, Start and search are let be (the user may come back).
fn heartbeat(app: &AppHandle) {
    let app = app.clone();
    // This open only (a quick reopen starts its own).
    let Some(seq) = PENDING.lock().as_ref().map(|p| p.capture.seq) else { return };
    tauri::async_runtime::spawn(async move {
        loop {
            let _ = app.run_on_main_thread(hub_input::ping);
            tokio::time::sleep(Duration::from_millis(500)).await;
            if !hub_input::is_up() {
                break;
            }
            // The input thread itself stopped answering (its hook would make
            // every mouse event wait): its hook goes from here, the hub closes.
            if hub_input::unstick() {
                live_gone(&app, hub_input::GONE_NO_HEARTBEAT);
                break;
            }
            let now = PENDING.lock().as_ref().filter(|p| p.capture.seq == seq).map(|p| (p.front, p.nofocus, p.blind));
            let Some((front, nofocus, blind)) = now else { break };
            if !nofocus {
                continue;
            }
            if let Some(what) = left_game(&app, front) {
                log::info!("[snip] the {} closes: the game is not in front any more ({what})", if blind { "hub's keys" } else { "live hub" });
                close_overlay(&app);
                break;
            }
            // The game left exclusive full screen while the hub ran on its
            // keys (Alt+Enter, a mode change in its menu): the keys go, so
            // the hub key opens the live hub next time.
            if blind && !still_exclusive() {
                log::info!("[snip] the game left exclusive full screen: the hub's keys are released (the hub key opens the live hub now)");
                close_overlay(&app);
                break;
            }
            // The game went to exclusive full screen while the hub was up
            // (Alt+Enter, its own menu), or Windows describes it otherwise
            // since the check that proved the hub visible: that check says
            // nothing about it now (it may hold the screen, and the hub's
            // input would take clicks over an invisible hub). The input goes
            // with the hub, and the hub opens again with a new check: live
            // if seen, its keys alone if not. Every tick looks (a change and
            // back drops the check too). While this open's own check runs,
            // its answer decides (its input is not up yet).
            if !blind && !gate_pending(seq) {
                if let Some(f) = crate::frames::front().filter(|f| f.hwnd == front) {
                    let seen = known_seen(&f);
                    if f.kind == Some(crate::frames::FullKind::Exclusive) && !seen {
                        let check = flip_check_allowed(front);
                        log::info!(
                            "[snip] Windows calls the game exclusive full screen now ({}), and no check proves the hub visible as it is: the hub and its input go, {}",
                            f.what,
                            if check { "it opens again and the screen is checked" } else { "it opens again on its keys (checked moments ago)" }
                        );
                        close_overlay(&app);
                        reopen_hub(app.clone(), check);
                        break;
                    }
                }
            }
        }
    });
}

/// What is in front instead of the game, when the user left it (None: the
/// game, or a passing shell window such as Alt+Tab's switcher or Start).
#[cfg(windows)]
fn left_game(app: &AppHandle, game: isize) -> Option<String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetForegroundWindow, GetWindowThreadProcessId, IsIconic};
    if test_front().is_some() || game == 0 {
        return None;
    }
    unsafe {
        if IsIconic(HWND(game as _)).as_bool() {
            return Some("the game was minimised".into());
        }
        let h = GetForegroundWindow();
        if h.is_invalid() || h.0 as isize == game {
            return None;
        }
        let mut cls = [0u16; 64];
        let n = GetClassNameW(h, &mut cls).max(0) as usize;
        let class = String::from_utf16_lossy(&cls[..n]);
        if matches!(class.as_str(), "Progman" | "WorkerW") {
            return Some("the desktop".into());
        }
        if crate::frames::is_shell_class(&class) {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, Some(&mut pid));
        let mut game_pid = 0u32;
        GetWindowThreadProcessId(HWND(game as _), Some(&mut game_pid));
        // Another window of the game itself (its own popup): still the game.
        if pid != 0 && pid == game_pid {
            return None;
        }
        if pid == std::process::id() {
            // Our own layer never takes it; any other window of ours does.
            let layer = app.get_webview_window(SNIP_LABEL).and_then(|w| w.hwnd().ok()).map_or(0, |w| w.0 as isize);
            return (h.0 as isize != layer).then(|| "Lastshot's window".into());
        }
        Some(format!("{} [{class}]", crate::foreground::exe_of_pid(pid).unwrap_or_default()))
    }
}

#[cfg(not(windows))]
fn left_game(_app: &AppHandle, _game: isize) -> Option<String> {
    None
}

/// The live hub's keys and input window go (the hub closed or grew into
/// the layer). Only posts to the input thread: safe anywhere.
fn bar_keys_off(_app: &AppHandle) {
    BAR_KEYS.lock().clear();
    BAR_SHOWN.lock().take();
    hub_input::close();
}

/// When the live hub last closed.
static LIVE_CLOSED: parking_lot::Mutex<Option<Instant>> = parking_lot::Mutex::new(None);

/// When a click on the capture layer or hub asked for a page or window of
/// ours to come to the front ("Open in Lastshot", a clip from Recent, Open in
/// the editor, "Bring Lastshot to the front" for typing). Only then may
/// Lastshot come to the front over a full-screen game: the user is leaving
/// it on purpose. Never a time window after any hub (CAP-001: that let any
/// show in the 2 s after a hub closed take the focus from the game).
static FRONT_ASKED: parking_lot::Mutex<Option<Instant>> = parking_lot::Mutex::new(None);
/// How long one ask holds (a cold main window takes a moment to build).
const FRONT_ASK_FOR: Duration = Duration::from_secs(5);

/// The user asked, with a click on one of our over-screen surfaces, for
/// Lastshot to come to the front (`why` goes to the log).
pub fn ask_front(why: &str) {
    *FRONT_ASKED.lock() = Some(Instant::now());
    // Asked for: the focus log does not call the change a leak.
    LIVE_ASKED.store(true, Ordering::Release);
    log::info!("[focus] coming to the front was asked for: {why}");
}

/// Whether coming to the front over a full-screen app was asked for a
/// moment ago. Pure: reading it changes nothing.
pub fn front_asked() -> bool {
    FRONT_ASKED.lock().is_some_and(|t| t.elapsed() < FRONT_ASK_FOR)
}

/// The game (its window) the open layer covers with its picture, 0 when
/// none: while one of our windows is in front over it, the full-screen
/// checks still see it (CAP-002). Set with the open, cleared with it.
static COVERED_GAME: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

/// The full-screen game under the open layer (0: none).
pub fn covered_game() -> isize {
    COVERED_GAME.load(Ordering::Acquire)
}

/// The game the last live hub was over, and whether something of ours was
/// asked to come to the front from it.
static LIVE_GAME: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);
static LIVE_ASKED: AtomicBool = AtomicBool::new(false);
/// The last live close came from a press the hub's own window took (not the
/// hook): the one path that can hand the foreground to us. And whether Alt
/// was already down then (the hub key Alt+S closes it with Alt held).
static LIVE_LEAK_ARMED: AtomicBool = AtomicBool::new(false);
static ALT_AT_CLOSE: AtomicBool = AtomicBool::new(false);

/// A hub is over a game, or closed a moment ago: the focus log names every
/// change of the window in front.
pub fn hub_watch() -> bool {
    PENDING.lock().as_ref().is_some_and(|p| p.nofocus) || LIVE_CLOSED.lock().is_some_and(|t| t.elapsed() < Duration::from_secs(3))
}

/// A window of ours took the foreground from `from` (the game) within 1.5 s
/// of its hub closing, and nobody asked for it.
pub fn foreground_leak(from: isize) -> bool {
    from != 0
        && from == LIVE_GAME.load(Ordering::Acquire)
        && !LIVE_ASKED.load(Ordering::Acquire)
        && LIVE_CLOSED.lock().is_some_and(|t| t.elapsed() < Duration::from_millis(800))
        && leak_rule(LIVE_LEAK_ARMED.load(Ordering::Acquire), ALT_AT_CLOSE.load(Ordering::Acquire), alt_down())
}

/// Pure: give the foreground back only when the close came through the
/// hub's own window (with the hook, a click never touches the foreground),
/// and not when Alt went down after the close (the user switched on
/// purpose; Alt held since the hub key Alt+S does not count).
fn leak_rule(armed: bool, alt_at_close: bool, alt_now: bool) -> bool {
    armed && !(alt_now && !alt_at_close)
}

#[cfg(windows)]
fn alt_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_MENU};
    unsafe { GetAsyncKeyState(VK_MENU.0 as i32) as u16 & 0x8000 != 0 }
}

#[cfg(not(windows))]
fn alt_down() -> bool {
    false
}

/// The live hub's buttons: "clip" (seconds: None = all of it), "shot",
/// "close"; and its answer to Esc: "kept" (it closed a popover instead).
/// Async: never on the UI thread.
#[tauri::command]
pub async fn snip_live(app: AppHandle, action: String, seconds: Option<u32>) -> Result<(), String> {
    if action == "kept" {
        log::info!("[snip] Esc closed a popover on the hub: the hub stays");
        hub_input::esc_kept();
        return Ok(());
    }
    let seq = live_seq();
    let Some(seq) = seq else {
        // Nothing to close, but the input window must never outlive the hub.
        hub_input::close();
        return if action == "close" { Ok(()) } else { Err("the hub is not open".into()) };
    };
    let a = match action.as_str() {
        "clip" => BarAction::Clip(seconds),
        "shot" => BarAction::Shot,
        "close" => BarAction::Close,
        other => return Err(format!("unknown hub action: {other}")),
    };
    run_bar_action(&app, seq, a);
    Ok(())
}

/// What the live hub's input thread tells: the mouse and Esc go to the
/// page (Esc: it closes a popover and answers "kept", or asks to close);
/// the keys and "gone" run on a worker, never on the input thread.
fn live_sink(app: &AppHandle) -> hub_input::Sink {
    let app = app.clone();
    Arc::new(move |o| match o {
        hub_input::Out::Mouse(m) => {
            let _ = app.emit_to(SNIP_LABEL, hub_input::EVT_HUB_MOUSE, m);
        }
        hub_input::Out::Esc => {
            let _ = app.emit_to(SNIP_LABEL, hub_input::EVT_HUB_ESC, ());
        }
        hub_input::Out::Key(k) => {
            let a = app.clone();
            tauri::async_runtime::spawn(async move { on_live_key(&a, k) });
        }
        hub_input::Out::Gone(why) => {
            let a = app.clone();
            tauri::async_runtime::spawn(async move { live_gone(&a, why) });
        }
        hub_input::Out::Screen => {
            let a = app.clone();
            tauri::async_runtime::spawn(async move { on_screen_changed(&a).await });
        }
    })
}

/// The live hub's open (over a game, or on the desktop), if one is up.
fn live_seq() -> Option<u64> {
    let keys = BAR_SHOWN.lock().is_some();
    PENDING.lock().as_ref().filter(|p| p.nofocus || (p.bar && keys)).map(|p| p.capture.seq)
}

/// One of the live hub's keys (from its input thread, on a worker).
pub fn on_live_key(app: &AppHandle, action: u8) {
    if let Some(&(_, _, name)) = action.checked_sub(LAYER_KEY_BASE).and_then(|i| LAYER_KEYS.get(i as usize)) {
        // The layer's own key: the page plays it as the real key.
        let _ = app.emit_to(SNIP_LABEL, EVT_LAYER_KEY, name);
        return;
    }
    let Some(a) = BAR_KEYS.lock().iter().find(|(id, _)| *id == action).map(|(_, a)| *a) else { return };
    let Some(seq) = live_seq() else { return };
    *BAR_USED.lock() = Some(Instant::now());
    run_bar_action(app, seq, a);
}

/// The live hub's input went down on its own (Esc with no answer from the
/// page, or no heartbeat): the hub closes too, never a hub without input.
pub fn live_gone(app: &AppHandle, why: &str) {
    if live_seq().is_some() {
        log::info!("[snip] the live hub closes: {why}");
        close_overlay(app);
        // Said once, so a hub that vanished is never a mystery. A Windows
        // notification never takes the focus (and waits while a game holds
        // the screen in exclusive full screen).
        if why == hub_input::GONE_NO_ANSWER || why == hub_input::GONE_NO_HEARTBEAT {
            crate::toast::show(app, "Capture hub closed", "Its page stopped answering, so the mouse and your shortcuts went back to the game. Press the hub shortcut to open it again.");
        } else if why == hub_input::GONE_NO_HOOK {
            crate::toast::show(app, "Could not open the capture hub over the game", "Windows did not let it take the mouse, so a click on it would have reached the game too. Press the hub shortcut to try again.");
        }
    }
}

/// The screens changed while the live hub was up (the game switched
/// resolution, a monitor came or went, the scaling changed): once things
/// settle, the hub opens again on the game's screen as it is now, or goes
/// to its keys alone if the game took the screen in exclusive full screen.
/// Nothing happens when the game's screen is as it was.
async fn on_screen_changed(app: &AppHandle) {
    let Some((seq, front, rect)) = PENDING.lock().as_ref().filter(|p| p.nofocus && !p.blind).map(|p| (p.capture.seq, p.front, p.rect)) else { return };
    // A resolution change comes as a burst of messages.
    tokio::time::sleep(Duration::from_millis(400)).await;
    if PENDING.lock().as_ref().map(|p| p.capture.seq) != Some(seq) {
        return;
    }
    let now = crate::frames::front().filter(|f| f.hwnd == front).map(|f| f.monitor);
    match now {
        Some((l, t, r, b)) if (l, t, (r - l) as u32, (b - t) as u32) == rect => {
            log::info!("[snip] the screens changed, but not the game's: the hub stays where it is");
            // Told again on the next change.
            hub_input::screen_seen();
        }
        Some(_) => {
            log::info!("[snip] the game's screen changed under the hub: it opens again on the screen as it is now");
            close_overlay(app);
            // The user is in the hub, not playing: the screen is checked again.
            reopen_hub(app.clone(), true);
        }
        None => {
            log::info!("[snip] the screens changed and the game is no longer in front in full screen: the hub closes");
            close_overlay(app);
        }
    }
}

/// Where the live hub's widgets and bars are (client pixels, physical:
/// left, top, right, bottom): presses there are the hub's, all others the game's.
#[tauri::command]
pub fn snip_live_areas(areas: Vec<[i32; 4]>) {
    let a: Vec<_> = areas.iter().map(|r| (r[0], r[1], r[2], r[3])).collect();
    hub_input::set_areas(&a);
}

/// The live hub's cursor over what the mouse is on ("pointer", "text", ...).
#[tauri::command]
pub fn snip_live_cursor(kind: String) {
    hub_input::set_cursor(&kind);
}

/// Shows a line on the bar (a clip being saved, saved, an error).
fn bar_note(app: &AppHandle, text: &str) {
    let _ = app.emit_to(SNIP_LABEL, EVT_BAR_NOTE, text.to_string());
}

/// The bar shows `text` a moment, then closes (if it is still that open).
async fn bar_done(app: &AppHandle, seq: u64, text: &str, wait_ms: u64) {
    bar_note(app, text);
    // The live hub stays: the note shows on it.
    if PENDING.lock().as_ref().is_some_and(|p| p.capture.seq == seq && p.nofocus) {
        return;
    }
    tokio::time::sleep(Duration::from_millis(wait_ms)).await;
    if PENDING.lock().as_ref().is_some_and(|p| p.capture.seq == seq) {
        close_overlay(app);
    }
}

fn run_bar_action(app: &AppHandle, seq: u64, action: BarAction) {
    if let BarAction::Close = action {
        log::info!("[snip] the live hub closes (its x or Esc)");
        // On a worker: never inside a key handler or on the UI thread.
        let app = app.clone();
        tauri::async_runtime::spawn(async move { close_overlay(&app) });
        return;
    }
    // One at a time (a clip takes a moment): a press meanwhile waits its
    // turn and the hub says so; none is dropped.
    {
        let mut q = BAR_QUEUE.lock();
        if BAR_BUSY.swap(true, Ordering::AcqRel) {
            if q.len() >= 4 {
                log::info!("[snip] hub press {action:?}: dropped (4 already waiting)");
                bar_note(app, "Still saving: wait a moment.");
                return;
            }
            q.push_back(action);
            log::info!("[snip] hub press {action:?}: queued behind the one running");
            bar_note(app, &format!("{} next (still saving)", action_words(action)));
            return;
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut next = Some(action);
        while let Some(action) = next {
            let (ok, text) = run_one(&app, action).await;
            log::info!("[snip] hub press {action:?}: {} ({text})", if ok { "done" } else { "failed" });
            // Over a game nothing can be drawn on: the save chime (if on) is
            // the one sign that it worked. A clip's chime and card come with
            // every save (hotkeys::publish_saved_clip_len); a screenshot has
            // none there.
            if ok && action == BarAction::Shot && PENDING.lock().as_ref().is_some_and(|p| p.blind) {
                crate::startup::play_save_sound(&app);
            }
            report_result(&app, ok, &text);
            bar_done(&app, seq, &text, if ok { 1300 } else { 3000 }).await;
            let mut q = BAR_QUEUE.lock();
            next = q.pop_front();
            if next.is_none() {
                BAR_BUSY.store(false, Ordering::Release);
            }
        }
    });
}

/// Presses waiting for the one running.
static BAR_QUEUE: parking_lot::Mutex<std::collections::VecDeque<BarAction>> = parking_lot::Mutex::new(std::collections::VecDeque::new());

fn action_words(a: BarAction) -> String {
    match a {
        BarAction::Clip(Some(s)) => format!("Clip of the last {s} s"),
        BarAction::Clip(None) => "Clip of all of it".into(),
        BarAction::Shot => "Screenshot".into(),
        BarAction::Close => "Close".into(),
    }
}

/// Runs one hub action: (it worked, what to say).
async fn run_one(app: &AppHandle, action: BarAction) -> (bool, String) {
    let t = Instant::now();
    match action {
        BarAction::Clip(secs) => {
            bar_note(app, &match secs {
                Some(s) => format!("Saving the last {s} s…"),
                None => "Saving all of it…".into(),
            });
            let st = app.state::<AppState>();
            let r = crate::commands::save_instant_replay(st, app.clone(), secs.map(|s| s as f32), Some("quick-bar".into()), None).await;
            log::info!("[snip] hub clip ({secs:?} s) in {:.0} ms: {}", t.elapsed().as_secs_f32() * 1000.0, if r.is_ok() { "saved" } else { "failed" });
            match r {
                Ok(c) => (true, format!("Saved the last {:.0} s to Clips", c.duration_seconds)),
                Err(e) => (false, e),
            }
        }
        BarAction::Shot => {
            bar_note(app, "Screenshot…");
            let screen = *BAR_SCREEN.lock();
            let r = match screen {
                Some(screen) => game_shot(app, screen).await,
                None => Err("No screen to take".into()),
            };
            log::info!("[snip] hub screenshot in {:.0} ms", t.elapsed().as_secs_f32() * 1000.0);
            match r {
                Ok(t) => (true, t),
                Err(e) => (false, e),
            }
        }
        BarAction::Close => (true, String::new()),
    }
}

/// Test copies: LASTSHOT_TEST_FULLSCREEN=1 pretends an app fills the first
/// made-up screen (the bar then opens without the focus); "exclusive"
/// pretends Windows calls it exclusive full screen (the screen check's
/// answer then comes from LASTSHOT_TEST_HUB_SEEN, see `screen_probe`).
fn test_front() -> Option<crate::frames::Front> {
    let how = std::env::var("LASTSHOT_TEST_FULLSCREEN").ok()?;
    let t = TestScreen::parse(std::env::var("LASTSHOT_TEST_SCREEN").ok().as_deref());
    let m = *t.rects().first()?;
    let kind = if how.eq_ignore_ascii_case("exclusive") { crate::frames::FullKind::Exclusive } else { crate::frames::FullKind::Borderless };
    Some(crate::frames::Front { hwnd: 0, monitor: (m.x, m.y, m.x + m.w, m.y + m.h), kind: Some(kind), what: "test [full screen]".into(), quns: if kind == crate::frames::FullKind::Exclusive { 3 } else { 1 } })
}

/// The layer lost the focus (Alt+Tab, the Windows key, a click elsewhere):
/// the quick bar closes, so nothing of ours stays over the game. The full
/// layer stays (it may have a dialog of its own open).
pub fn on_focus_lost(app: &AppHandle) {
    // A save dialog (Save as...) took the focus: the bar stays.
    if crate::save_as::dialog_open(SNIP_LABEL) {
        return;
    }
    // The live hub never has the focus to lose: it stays until its x or Esc.
    let bar = PENDING.lock().as_ref().is_some_and(|p| p.bar && !p.nofocus && SHOWN.load(Ordering::Acquire) == p.capture.seq);
    if bar {
        close_overlay(app);
    }
}

/// The quick bar was dragged: remember where, as fractions of its screen.
pub fn on_moved(app: &AppHandle, x: i32, y: i32) {
    if !PENDING.lock().as_ref().is_some_and(|p| p.bar) {
        return;
    }
    let Some(w) = app.get_webview_window(SNIP_LABEL) else { return };
    if !w.is_visible().unwrap_or(false) {
        return;
    }
    let Ok(size) = w.outer_size() else { return };
    let Ok(Some(m)) = w.current_monitor() else { return };
    let (mp, ms) = (m.position(), m.size());
    if ms.width == 0 || ms.height == 0 {
        return;
    }
    let fx = (x - mp.x + size.width as i32 / 2) as f32 / ms.width as f32;
    let fy = (y - mp.y) as f32 / ms.height as f32;
    if let Some(st) = app.try_state::<AppState>() {
        st.settings.write().quick_bar_at = Some([fx.clamp(0.0, 1.0), fy.clamp(0.0, 1.0)]);
        BAR_MOVED.store(true, Ordering::Release);
    }
}

/// The screens to snip and how they sit in the picture.
fn area_for(scope: &str, test_screen: bool, game: Option<MonRect>) -> Result<SnipArea, String> {
    if test_screen {
        let t = TestScreen::parse(std::env::var("LASTSHOT_TEST_SCREEN").ok().as_deref());
        let mons = t.rects();
        let chosen = scope.strip_prefix("monitor:").and_then(|n| n.parse::<usize>().ok()).and_then(|i| mons.get(i).copied());
        return snip_area(&mons, scope, (t.cursor[0], t.cursor[1]), chosen).ok_or_else(|| "no monitors".into());
    }
    imp::area_now(scope, game)
}

/// Runs `f` below normal priority, then puts the thread back: work the user
/// waits for a moment longer is fine, a game that stutters is not.
fn quietly<T>(f: impl FnOnce() -> T) -> T {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL, THREAD_PRIORITY_NORMAL};
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
        let r = f();
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
        r
    }
    #[cfg(not(windows))]
    {
        f()
    }
}

/// The window in front, when it is another app's (0 = none or ours).
fn front_window_handle() -> isize {
    #[cfg(windows)]
    unsafe {
        let h = windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow();
        if h.is_invalid() || crate::appname::foreground_pid() == Some(std::process::id()) {
            return 0;
        }
        h.0 as isize
    }
    #[cfg(not(windows))]
    {
        0
    }
}

/// The snip shortcut in an exclusive full-screen game: a screenshot of the
/// game's screen, saved and copied by the usual settings. No window opens
/// and the game keeps the focus and its display mode.
/// A BGRA picture with next to nothing in it (every sampled pixel black).
pub(crate) fn looks_black(bgra: &[u8]) -> bool {
    let px = bgra.len() / 4;
    if px == 0 {
        return true;
    }
    let step = (px / 4096).max(1);
    (0..px).step_by(step).all(|i| {
        let p = &bgra[i * 4..i * 4 + 3];
        p[0] < 8 && p[1] < 8 && p[2] < 8
    })
}

async fn game_shot(app: &AppHandle, screen: MonRect) -> Result<String, String> {
    let state = app.state::<AppState>();
    // The replay's own frame when it captures that screen: one read-back of
    // a picture it has anyway (a GDI grab of an exclusive game can be black).
    let engine = Arc::clone(&state.engine);
    let from_engine = engine_screen(&state) == Some(screen);
    let mut shot = None;
    if from_engine {
        shot = tauri::async_runtime::spawn_blocking(move || engine.screen_shot(Duration::from_millis(300)).ok())
            .await
            .ok()
            .flatten()
            .map(|s| (s.bgra, s.width, s.height));
    }
    if shot.is_none() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = std::thread::Builder::new().name("snip-grab".into()).spawn(move || {
            let _ = tx.send(quietly(|| imp::grab_bgra(screen)));
        });
        shot = rx.await.ok().and_then(|r| r.ok()).map(|b| (b, screen.w as u32, screen.h as u32));
        // Windows cannot always read an exclusive game's screen this way:
        // a black picture is no screenshot.
        if shot.as_ref().is_some_and(|(b, _, _)| looks_black(b)) {
            return Err("The screenshot came out black: Windows does not give this game's screen to other apps in exclusive full screen. Turn on instant replay (its capture reads the game), or switch the game to borderless.".into());
        }
    }
    let Some((bgra, w, h)) = shot else {
        return Err("Could not take a screenshot of the full-screen game.".into());
    };
    match deliver_bgra(app, bgra, w, h).await {
        Ok(done) => Ok(match (done.copied, done.path.is_some()) {
            (true, true) => "Screenshot copied and saved",
            (true, false) => "Screenshot copied",
            _ => "Screenshot saved",
        }
        .into()),
        Err(e) => Err(format!("Screenshot failed: {e}")),
    }
}

/// The screen the replay engine captures (Settings › Screen), when it
/// captures a screen (not a window).
fn engine_screen(state: &AppState) -> Option<MonRect> {
    let (wanted, display) = {
        let s = state.settings.read();
        (s.monitor_index, s.capture_source == crate::media::CaptureSource::Display)
    };
    if !display || !state.engine.is_running() {
        return None;
    }
    let monitors = crate::media::recorder::enumerate_monitors();
    monitors
        .iter()
        .find(|m| m.index == wanted)
        .or_else(|| monitors.iter().find(|m| m.primary))
        .or(monitors.first())
        .map(|m| MonRect::new(m.x, m.y, m.width as i32, m.height as i32))
}

fn fail(app: &AppHandle, restore_main: bool, msg: String) {
    if restore_main {
        show_main(app);
    }
    let _ = app.emit(EVT_ERROR, msg);
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        crate::shell::bring_to_front(&w);
    }
}

/// The layer's window is being destroyed (its page died or never painted).
static DYING: AtomicBool = AtomicBool::new(false);

/// One build of the layer's window at a time (the early build and a press
/// may meet; a second window with the same label would fail).
static BUILDING: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();

/// The layer's window: the one there is, else built now (`true`: built).
async fn layer_window(app: &AppHandle) -> tauri::Result<(tauri::WebviewWindow, bool)> {
    let _one = BUILDING.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    // One being taken down (a dead page): wait until it is gone.
    let t = Instant::now();
    while DYING.load(Ordering::Acquire) && t.elapsed() < Duration::from_secs(2) {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    for _ in 0..100 {
        if !DYING.load(Ordering::Acquire) || app.get_webview_window(SNIP_LABEL).is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    DYING.store(false, Ordering::Release);
    if let Some(w) = app.get_webview_window(SNIP_LABEL) {
        return Ok((w, false));
    }
    READY.store(false, Ordering::Release);
    let t = Instant::now();
    let w = build_window(app)?;
    log::info!("[snip] capture layer built in {:.0} ms", t.elapsed().as_secs_f32() * 1000.0);
    Ok((w, true))
}

/// The layer's page died (renderer crash, killed after a sleep, out of
/// memory): the open in flight ends, the window goes, and the next press
/// builds a new one, instead of showing a page that cannot paint.
fn on_page_death(app: &AppHandle, win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let app = app.clone();
        let _ = win.with_webview(move |wv| unsafe {
            use webview2_com::ProcessFailedEventHandler;
            let Ok(core) = wv.controller().CoreWebView2() else { return };
            let handler = ProcessFailedEventHandler::create(Box::new(move |_, _| {
                log::warn!("[snip] the capture layer's page died; it is built again on the next press");
                READY.store(false, Ordering::Release);
                DYING.store(true, Ordering::Release);
                let a = app.clone();
                tauri::async_runtime::spawn(async move {
                    let open = take_pending();
                    let h = a.clone();
                    let _ = a.run_on_main_thread(move || {
                        if let Some(p) = &open {
                            if p.restore_main {
                                show_main(&h);
                            } else {
                                give_focus_back(&h, p.front);
                            }
                        }
                        if let Some(w) = h.get_webview_window(SNIP_LABEL) {
                            let _ = w.destroy();
                        }
                        DYING.store(false, Ordering::Release);
                    });
                });
                Ok(())
            }));
            let mut token = 0i64;
            let _ = core.add_ProcessFailed(&handler, &mut token);
        });
    }
    #[cfg(not(windows))]
    let _ = (app, win);
}

/// Builds the layer's window, hidden: its page loads once and then waits
/// for opens, so the shortcut only has to show it.
fn build_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let win = tauri::WebviewWindowBuilder::new(app, SNIP_LABEL, tauri::WebviewUrl::default())
        .title("Lastshot screenshot")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false)
        .focused(false)
        // Transparent until the frozen picture is on it: a frame shown too
        // early is invisible, never a black screen.
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .build()?;
    crate::recording::hide_from_alt_tab(&win);
    on_page_death(app, &win);
    Ok(win)
}

/// Builds the hidden layer window ahead of the first press, a second after
/// the hotkeys are up (Settings › Screenshots › "Keep the capture layer
/// ready"). Over a borderless game too: a press would build it at the worst
/// moment instead. Only an exclusive full-screen game waits: its press needs
/// no window (a screenshot), and a new web view's GPU start could cost it a
/// frame.
pub fn prewarm(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let mut waited = 0u32;
        loop {
            let Some(st) = app.try_state::<AppState>() else { return };
            let wanted = {
                let s = st.settings.read();
                s.snip_keep_ready && s.modules.as_ref().map_or(true, |m| m.iter().any(|x| x == "snip"))
            };
            if !wanted || app.get_webview_window(SNIP_LABEL).is_some() {
                return;
            }
            // Warm loading (warm.rs): on a busy PC or with a game in front the
            // build waits until the PC is idle; it then happens once, unseen.
            // A PC busy for 90 s (but no game in front) gets it anyway:
            // keep-ready is the user's own setting, and a cold first open is
            // worse than one quiet build.
            if crate::warm::enabled(&app, "hub") && !crate::warm::wait_idle(Duration::from_secs(30)).await {
                waited += 1;
                if waited < 3 || crate::frames::fullscreen_app().is_some() {
                    continue;
                }
            }
            // Built from this task, not the UI thread (WebView2 would wait on
            // itself there).
            if !matches!(crate::frames::fullscreen_app(), Some((_, true))) {
                match layer_window(&app).await {
                    Ok(_) => {
                        crate::startup::mark("hub-built");
                        keep_warm(&app);
                    }
                    Err(e) => log::warn!("[snip] could not build the capture layer ahead: {e}"),
                }
                return;
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
}

/// The hidden hub's page is told to rehearse an open (`lastshot://snip-rehearse`):
/// it renders the hub unseen once and answers with `snip_rehearsed`.
pub const EVT_SNIP_REHEARSE: &str = "lastshot://snip-rehearse";

/// The last open or rehearsal (the hub's memory was touched then).
static WARM_TOUCH: Mutex<Option<Instant>> = Mutex::new(None);
static WARM_LOOP: AtomicBool = AtomicBool::new(false);
/// A rehearsal asked and not answered yet: (when, why).
static REHEARSING: Mutex<Option<(Instant, &'static str)>> = Mutex::new(None);

/// While a full-screen app is in front, how long the hidden hub may go
/// untouched before it rehearses again.
const WARM_EVERY: Duration = Duration::from_secs(240);

/// Whether the hidden hub rehearses now (pure): `game` a full-screen app is
/// in front, `was_game` one was at the last look, `since` the last open or
/// rehearsal. A game that just came to the front: at once (unless the hub
/// was touched in the last minute); while it stays: every 4 minutes. Never
/// without a game (the desktop has the time; nothing runs while idle).
pub(crate) fn warm_due(game: bool, was_game: bool, since: Option<Duration>) -> bool {
    if !game {
        return false;
    }
    let since = since.unwrap_or(Duration::MAX);
    if !was_game {
        return since >= Duration::from_secs(60);
    }
    since >= WARM_EVERY
}

/// Keeps the hidden hub ready for the first press over a game (once per
/// app run; any thread). Every 15 s it looks whether a full-screen app is
/// in front; when one comes, and every 4 minutes while it stays, the
/// hidden hub's page renders the hub once, unseen (`rehearse`): what the
/// first open needs (its code, its page, the web view's processes) is in
/// memory again, not paged out while the game played. About a frame of one
/// core, at the renderer's background priority; nothing is drawn on
/// screen and no GPU work is done. Without a game it does nothing.
pub fn keep_warm(app: &AppHandle) {
    if WARM_LOOP.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut was_game = false;
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let Some(st) = app.try_state::<AppState>() else { return };
            if !st.settings.read().snip_keep_ready {
                was_game = false;
                continue;
            }
            let game = crate::frames::fullscreen_app().is_some();
            let since = WARM_TOUCH.lock().map(|t| t.elapsed());
            if warm_due(game, was_game, since) {
                rehearse(&app, if was_game { "the game is still in front" } else { "a full-screen app came to the front" });
            }
            was_game = game;
        }
    });
}

/// The hidden hub renders itself once, unseen (see `keep_warm`). Only while
/// it is hidden, loaded and nothing is open.
fn rehearse(app: &AppHandle, why: &'static str) -> bool {
    let idle = READY.load(Ordering::Acquire) && !OPENING.load(Ordering::Acquire) && PENDING.lock().is_none();
    let Some(w) = app.get_webview_window(SNIP_LABEL) else { return false };
    if !idle || w.is_visible().unwrap_or(true) {
        return false;
    }
    // A memory target set low by an older build (or by WebView2 itself) goes.
    memory_low(&w, false);
    *WARM_TOUCH.lock() = Some(Instant::now());
    *REHEARSING.lock() = Some((Instant::now(), why));
    app.emit_to(SNIP_LABEL, EVT_SNIP_REHEARSE, ()).is_ok()
}

/// The hub's page rehearsed (`ms`: its own time for the unseen render).
#[tauri::command]
pub fn snip_rehearsed(ms: f64) {
    if let Some((at, why)) = REHEARSING.lock().take() {
        log::info!(
            "[snip] the hidden hub rehearsed an open ({why}): {:.0} ms from the ask, {ms:.0} ms of rendering (a slow one means it had been paged out)",
            at.elapsed().as_secs_f32() * 1000.0
        );
    }
}

/// Test copies and the timing probes: the hidden hub rehearses now.
#[tauri::command]
pub fn snip_warm_now(app: AppHandle) -> bool {
    rehearse(&app, "asked")
}

/// Test copies only (`LASTSHOT_TEST_POINTER=1`): one made-up mouse event for
/// the hub's own pointer (see `hub_input::test_pointer`), and where the
/// pointer is after it (screen px).
#[tauri::command]
pub fn snip_test_pointer(t: String, dx: i32, dy: i32, b: u8) -> Option<(i32, i32)> {
    if !crate::startup::is_test_instance() {
        return None;
    }
    hub_input::test_pointer(&t, dx, dy, b);
    hub_input::pointer_at()
}

/// "Keep the capture hub ready" was switched: on builds the layer now, off
/// frees the hidden one at once (a layer that is open is freed when it hides).
pub fn keep_ready_changed(app: &AppHandle, on: bool) {
    if on {
        prewarm(app);
    } else if let Some(w) = app.get_webview_window(SNIP_LABEL) {
        // Never under an open that is on its way: it frees the layer itself
        // when it hides (keep-ready is off by then).
        if !OPENING.load(Ordering::Acquire) && !w.is_visible().unwrap_or(true) {
            READY.store(false, Ordering::Release);
            let _ = w.destroy();
        }
    }
}

/// The layer's window, hidden, over the area: kept from before (warm) or
/// built now (cold, returns true).
async fn ready_window(app: &AppHandle, rect: (i32, i32, u32, u32)) -> tauri::Result<bool> {
    let (win, built) = layer_window(app).await?;
    // Built but its page still loading counts as cold too.
    let cold = built || !READY.load(Ordering::Acquire);
    // Never in a capture: the replay (and a "Save replay" from the hub) keeps
    // the live screen, not a frozen, dimmed copy with the hub on it.
    crate::floating::exclude(&win);
    memory_low(&win, false);
    // Test copies keep it far off screen (it shows a made-up desktop).
    let (x, y, w, h) = rect;
    let place = if crate::startup::test_offscreen() { (-30000, 100, w, h) } else { (x, y, w, h) };
    place_window(&win, place)?;
    Ok(cold)
}

/// Puts a window over a desktop area (physical pixels). Over monitors with
/// different scaling, Windows may resize the window when it lands on
/// another monitor's scale (WM_DPICHANGED): the place is set again until it
/// holds. A window already there is left alone (no resize, no relayout).
pub(crate) fn place_window(win: &tauri::WebviewWindow, rect: (i32, i32, u32, u32)) -> tauri::Result<()> {
    let (x, y, w, h) = rect;
    let at = |win: &tauri::WebviewWindow| -> tauri::Result<bool> {
        let pos = win.outer_position()?;
        let size = win.outer_size()?;
        Ok((pos.x, pos.y, size.width, size.height) == (x, y, w, h))
    };
    if at(win)? {
        return Ok(());
    }
    for _ in 0..4 {
        win.set_position(tauri::PhysicalPosition::new(x, y))?;
        win.set_size(tauri::PhysicalSize::new(w, h))?;
        if at(win)? {
            break;
        }
        log::info!("[snip] window landed at {:?} {:?}, setting it again", win.outer_position()?, win.outer_size()?);
    }
    Ok(())
}

/// While hidden, WebView2 may page the layer's memory out (it gets it back
/// on the next open, before the picture arrives).
fn memory_low(win: &tauri::WebviewWindow, low: bool) {
    crate::webmem::set_low(win, low);
}

/// Puts the layer on screen over everything without taking the focus. Its
/// page is still empty and transparent, so nothing changes for the eye; the
/// web view now counts as visible and paints the picture at once (a hidden
/// one may not paint at all). The page then asks for the focus
/// (`snip_shown`).
///
/// Shown and hidden with Win32 calls of our own, never tao's show/hide: tao
/// keeps its own idea of the window's visibility and would skip a change.
fn show_quietly(win: &tauri::WebviewWindow) {
    // Until the page says it painted, clicks go through to what is under it.
    if SHOWN.load(Ordering::Acquire) != PENDING.lock().as_ref().map_or(0, |p| p.capture.seq) {
        click_through(win, true);
    }
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW};
        let _ = unsafe { SetWindowPos(HWND(h.0 as _), HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW) };
    }
    #[cfg(not(windows))]
    {
        let _ = win.set_always_on_top(true);
        let _ = win.show();
    }
}

/// WS_EX_NOACTIVATE on the layer (`true` over a full-screen app): a click
/// or a show never activates it.
fn no_activate(win: &tauri::WebviewWindow, on: bool) {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE};
        let h = HWND(h.0 as _);
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
            let want = if on { ex | WS_EX_NOACTIVATE.0 } else { ex & !WS_EX_NOACTIVATE.0 };
            if want != ex {
                SetWindowLongPtrW(h, GWL_EXSTYLE, want as isize);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (win, on);
}

/// Click-through whatever happened before (the bar over a full-screen app).
fn click_through_always(win: &tauri::WebviewWindow) {
    let was = CLICK_THROUGH_OK.swap(true, Ordering::AcqRel);
    click_through(win, true);
    CLICK_THROUGH_OK.store(was, Ordering::Release);
}

/// Clicks pass through the layer (`true`) while it is on screen but not
/// painted yet, so a slow or dead page never holds the mouse. The same
/// styles tao uses for click-through, with full alpha so the layered window
/// is still drawn. Given up for good if an open ever fails to paint with it.
fn click_through(win: &tauri::WebviewWindow, on: bool) {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::{COLORREF, HWND};
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, GWL_EXSTYLE, LWA_ALPHA, WS_EX_LAYERED, WS_EX_TRANSPARENT,
        };
        if on && !CLICK_THROUGH_OK.load(Ordering::Acquire) {
            return;
        }
        let h = HWND(h.0 as _);
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE) as u32;
            let want = if on { ex | WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0 } else { ex & !(WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0) };
            if want != ex {
                SetWindowLongPtrW(h, GWL_EXSTYLE, want as isize);
                if on {
                    let _ = SetLayeredWindowAttributes(h, COLORREF(0), 255, LWA_ALPHA);
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (win, on);
}

/// Click-through still lets the page paint (it stops being used after one
/// open that never painted with it).
static CLICK_THROUGH_OK: AtomicBool = AtomicBool::new(true);

/// Takes the layer off screen (an ordinary hidden window again, its memory
/// paged out).
fn hide_now(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
        let _ = unsafe { ShowWindow(HWND(h.0 as _), SW_HIDE) };
    }
    #[cfg(not(windows))]
    let _ = win.hide();
    set_topmost(win, false);
    // Kept at WebView2's normal memory target (never "low" while it waits):
    // low let Windows page the hub's renderer out, and the first open over
    // a game then took 0.6-1.8 s to page it back (user logs 2026-11-29 to
    // 12-01). "Keep the capture hub ready" is the speed choice; off, the
    // hidden layer is freed instead.
}

/// Gives the shown layer the focus (keys, the mouse out of the game).
fn activate(win: &tauri::WebviewWindow) {
    if crate::startup::test_offscreen() {
        return;
    }
    // The last guard of the focus rule: never take the activation from an
    // app that fills its screen (a game minimises on losing it).
    let over_game = win.label() == SNIP_LABEL && PENDING.lock().as_ref().is_some_and(|p| p.over_game);
    if let Some(f) = crate::frames::front().filter(|f| f.kind.is_some()) {
        if !over_game {
            log::info!("[focus] {} not activated: {} fills its screen ({})", win.label(), f.what, f.kind.map(|k| k.name()).unwrap_or(""));
            return;
        }
        log::info!("[focus] the layer takes the focus over {} ({}), covering it with its picture", f.what, f.kind.map(|k| k.name()).unwrap_or(""));
    }
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::SetForegroundWindow;
        let _ = unsafe { SetForegroundWindow(HWND(h.0 as _)) };
    }
    #[cfg(not(windows))]
    let _ = win.set_focus();
}

/// Open `seq` is on screen for the page to paint: if it never says it did
/// (a broken page), the layer goes away again, so an invisible window can
/// never sit over the screen and swallow the clicks.
fn watch_open(app: &AppHandle, seq: u64, instant: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(if instant { 10_000 } else { 2_500 })).await;
        if SHOWN.load(Ordering::Acquire) == seq {
            return;
        }
        let stuck = PENDING.lock().as_ref().is_some_and(|p| p.capture.seq == seq);
        if !stuck {
            return;
        }
        log::warn!("[snip] open #{seq} never painted; taking the layer down and building it again next time");
        if CLICK_THROUGH_OK.swap(false, Ordering::AcqRel) {
            log::warn!("[snip] click-through until painted is off from now on (in case it kept the page from painting)");
        }
        let restore = take_pending().is_some_and(|p| p.restore_main);
        READY.store(false, Ordering::Release);
        DYING.store(true, Ordering::Release);
        let h = app.clone();
        let _ = app.run_on_main_thread(move || {
            if restore {
                show_main(&h);
            }
            if let Some(w) = h.get_webview_window(SNIP_LABEL) {
                let _ = w.destroy();
            }
            DYING.store(false, Ordering::Release);
        });
        let _ = app.emit(EVT_ERROR, "The screenshot layer did not open in time. Press the shortcut again.".to_string());
    });
}

/// The layer goes on screen for open `seq` (its page is loaded).
fn put_on_screen(app: &AppHandle, seq: u64, instant: bool) {
    *WARM_TOUCH.lock() = Some(Instant::now());
    REHEARSING.lock().take();
    // The keys-only hub never goes on screen: nothing of it can be seen,
    // and its input would take clicks over invisible widgets (a page that
    // finished loading after the open went to its keys asks for this).
    if PENDING.lock().as_ref().is_some_and(|p| p.capture.seq == seq && p.blind) {
        log::info!("[snip] open #{seq} runs on its keys alone: the layer stays hidden");
        return;
    }
    timeline_mark("put on screen");
    let h = app.clone();
    let nofocus = PENDING.lock().as_ref().is_some_and(|p| p.capture.seq == seq && p.nofocus);
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = h.get_webview_window(SNIP_LABEL) {
            no_activate(&w, nofocus);
            show_quietly(&w);
            if nofocus {
                // Clicks land on our own input window over it (a click on
                // WebView2 would activate the layer and minimise the game).
                // The window shows in snip_shown, once the page listens.
                click_through_always(&w);
            }
        }
    });
    watch_open(app, seq, instant);
}

/// Over everything while shown, an ordinary window while hidden.
fn set_topmost(win: &tauri::WebviewWindow, on: bool) {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE};
        let after = if on { HWND_TOPMOST } else { HWND_NOTOPMOST };
        let _ = unsafe { SetWindowPos(HWND(h.0 as _), after, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) };
    }
    #[cfg(not(windows))]
    let _ = win.set_always_on_top(on);
}

/// A snip has frozen the screen (its overlay is opening or open).
pub fn frozen() -> bool {
    PENDING.lock().is_some()
}

/// The scope's monitor for "monitor:<index>" (Settings › Instant replay's
/// screen numbers), on the desktop.
fn chosen_monitor(scope: &str) -> Option<MonRect> {
    let n: u32 = scope.strip_prefix("monitor:")?.parse().ok()?;
    crate::media::recorder::enumerate_monitors()
        .into_iter()
        .find(|m| m.index == n)
        .map(|m| MonRect::new(m.x, m.y, m.width as i32, m.height as i32))
}

/// What a grab brings back: the picture (a BMP file) and the windows on it.
pub(crate) struct Grab {
    pub bmp: Vec<u8>,
    pub windows: Vec<WinRect>,
    pub active: Option<WinRect>,
    /// The mouse pointer at the press (CAP-155): a small patch of the picture
    /// with the pointer drawn on it, so "Include the pointer" can be switched
    /// on and off in the layer and the result is exact (an I-beam that
    /// inverts what is under it too). None: no pointer on the area.
    pub pointer: Option<PointerShot>,
}

/// The pointer as the press saw it: a BMP file of a small patch, and where
/// that patch sits in the picture (physical px).
#[derive(Debug, Clone, Serialize)]
pub struct PointerShot {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    /// `data:image/bmp;base64,...` (a few KB).
    pub image: String,
}

/// Bytes before the pixels in the picture.
pub(crate) const BMP_HEAD: usize = 54;

/// The header of a top-down 32-bit BMP file `w` x `h` (BITMAPFILEHEADER +
/// BITMAPINFOHEADER): with the BGRA rows after it, any browser shows it
/// without an encode or a real decode.
pub(crate) fn bmp_header(w: u32, h: u32) -> [u8; BMP_HEAD] {
    let data = w * h * 4;
    let mut b = [0u8; BMP_HEAD];
    b[0..2].copy_from_slice(b"BM");
    b[2..6].copy_from_slice(&(BMP_HEAD as u32 + data).to_le_bytes());
    b[10..14].copy_from_slice(&(BMP_HEAD as u32).to_le_bytes());
    b[14..18].copy_from_slice(&40u32.to_le_bytes());
    b[18..22].copy_from_slice(&(w as i32).to_le_bytes());
    // Negative height: the first row is the top one.
    b[22..26].copy_from_slice(&(-(h as i32)).to_le_bytes());
    b[26..28].copy_from_slice(&1u16.to_le_bytes());
    b[28..30].copy_from_slice(&32u16.to_le_bytes());
    // BI_RGB (0), then the data size; the rest stays 0.
    b[34..38].copy_from_slice(&data.to_le_bytes());
    b
}

/// The picture's pixels as RGB (text and QR reading).
fn rgb_of(bmp: &[u8]) -> Vec<u8> {
    let px = &bmp[BMP_HEAD.min(bmp.len())..];
    let mut rgb = Vec::with_capacity(px.len() / 4 * 3);
    for p in px.chunks_exact(4) {
        rgb.extend_from_slice(&[p[2], p[1], p[0]]);
    }
    rgb
}

/// A grab of the made-up test desktop (`LASTSHOT_TEST_SCREEN`): one colour
/// per monitor in 100-px squares, black between monitors.
fn test_grab(area: MonRect) -> Result<Grab, String> {
    let t = TestScreen::parse(std::env::var("LASTSHOT_TEST_SCREEN").ok().as_deref());
    let mons = t.rects();
    let (w, h) = (area.w.max(1) as u32, area.h.max(1) as u32);
    let mut bmp = Vec::with_capacity(BMP_HEAD + (w * h * 4) as usize);
    bmp.extend_from_slice(&bmp_header(w, h));
    for y in 0..area.h {
        for x in 0..area.w {
            let [r, g, b] = test_pixel(&mons, (area.x + x, area.y + y));
            bmp.extend_from_slice(&[b, g, r, 255]);
        }
    }
    let windows: Vec<WinRect> = t
        .windows
        .iter()
        .filter_map(|w| {
            let r = MonRect::new(w.x, w.y, w.w, w.h).intersect(&area)?;
            Some(WinRect { x: r.x - area.x, y: r.y - area.y, w: r.w, h: r.h, title: w.title.clone() })
        })
        .collect();
    // The front window of the made-up desktop is "in front".
    let active = windows.first().cloned();
    Ok(Grab { bmp, windows, active, pointer: None })
}

/// Hides the layer, or frees it when it is not kept ready. Its page drops
/// the picture and waits for the next open.
///
/// The page empties itself first and says so (`snip_cleared`), and only then
/// does the window hide: the next open shows an empty, transparent page,
/// never a frame of this snip. A page that does not answer is hidden anyway.
fn hide_overlay(app: &AppHandle, seq: u64) {
    let Some(w) = app.get_webview_window(SNIP_LABEL) else { return };
    let keep = match app.try_state::<AppState>() {
        Some(s) => {
            let k = s.settings.read().snip_keep_ready;
            k
        }
        None => true,
    };
    if !keep {
        READY.store(false, Ordering::Release);
        let _ = w.destroy();
        return;
    }
    let key = seq.max(1);
    HIDING.store(key, Ordering::Release);
    let _ = app.emit_to(SNIP_LABEL, EVT_SNIP_CLOSED, seq);
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        if HIDING.compare_exchange(key, 0, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            let a = h.clone();
            let _ = h.run_on_main_thread(move || {
                if let Some(w) = a.get_webview_window(SNIP_LABEL) {
                    hide_now(&w);
                }
            });
        }
    });
}

/// The page dropped open `seq` and painted the empty page: hide the window.
#[tauri::command]
pub fn snip_cleared(app: AppHandle, seq: u64) {
    if HIDING.compare_exchange(seq.max(1), 0, Ordering::AcqRel, Ordering::Acquire).is_ok() {
        if let Some(w) = app.get_webview_window(SNIP_LABEL) {
            hide_now(&w);
        }
    }
}

/// The game (or whatever was in front) gets the focus back as the layer
/// closes, but only while the layer still has it: an action that opened
/// another of our windows keeps that one in front.
/// Gives a game the layer covered its focus back, restoring it first when it
/// minimised on losing it. Only while the layer has the foreground (a user
/// who went elsewhere keeps it). Returns whether it was minimised.
fn game_back(app: &AppHandle, front: isize) -> bool {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindow, SetForegroundWindow, ShowWindowAsync, SW_RESTORE};
        if front == 0 || crate::startup::test_offscreen() {
            return false;
        }
        let Some(ours) = app.get_webview_window(SNIP_LABEL).and_then(|w| w.hwnd().ok()) else { return false };
        if GetForegroundWindow().0 as isize != ours.0 as isize {
            log::info!("[focus] the game is not given the focus back: the layer no longer has it");
            return false;
        }
        let back = HWND(front as _);
        if !IsWindow(back).as_bool() {
            return false;
        }
        let was_min = is_minimised(front);
        if was_min {
            // Async: a game that is busy never holds up our UI thread.
            let _ = ShowWindowAsync(back, SW_RESTORE);
        }
        let _ = SetForegroundWindow(back);
        was_min
    }
    #[cfg(not(windows))]
    {
        let _ = (app, front);
        false
    }
}

fn is_minimised(hwnd: isize) -> bool {
    #[cfg(windows)]
    unsafe {
        hwnd != 0 && windows::Win32::UI::WindowsAndMessaging::IsIconic(windows::Win32::Foundation::HWND(hwnd as _)).as_bool()
    }
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        false
    }
}

fn give_focus_back(app: &AppHandle, front: isize) {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, IsWindow, SetForegroundWindow};
        if front == 0 || crate::startup::test_offscreen() {
            return;
        }
        let Some(ours) = app.get_webview_window(SNIP_LABEL).and_then(|w| w.hwnd().ok()) else { return };
        if GetForegroundWindow().0 as isize != ours.0 as isize {
            return;
        }
        let back = HWND(front as _);
        if IsWindow(back).as_bool() {
            let _ = SetForegroundWindow(back);
        }
    }
    #[cfg(not(windows))]
    let _ = (app, front);
}

/// Closes the overlay; Lastshot's window comes back when the snip hid it,
/// else the window that was in front gets the focus back.
///
/// Order matters for focus (the "Alt+Tab needs two presses" bug): the next
/// window is shown and given the foreground first, on the UI thread, while
/// the overlay still holds it; only then does the overlay hide. Done the
/// other way round (as `snip_finish` did from a worker thread), Windows
/// hands the foreground to the desktop, refuses ours, and the next Alt+Tab
/// lands on Lastshot instead of the app you wanted.
fn close_overlay(app: &AppHandle) {
    let (restore, front, seq, over_game, live, blind) = take_pending().map(|p| (p.restore_main, p.front, p.capture.seq, p.over_game, p.nofocus, p.blind)).unwrap_or((false, 0, 0, false, false, false));
    bar_keys_off(app);
    // Whatever ends the keys-only hub, what its keys did is told, once the
    // game lets go of the screen.
    if blind {
        tell_watch(app);
    }
    if live {
        LIVE_GAME.store(front, Ordering::Release);
        *LIVE_CLOSED.lock() = Some(Instant::now());
        LIVE_LEAK_ARMED.store(hub_input::window_press_recent(), Ordering::Release);
        ALT_AT_CLOSE.store(alt_down(), Ordering::Release);
        log::info!("[snip] live hub #{seq} closing: 1/3 keys and input window released");
    }
    // The live hub never had the focus: nothing to give back, the game
    // was never minimised.
    let over_game = over_game && !live;
    if BAR_MOVED.swap(false, Ordering::AcqRel) {
        let h = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(st) = h.try_state::<AppState>() {
                let _ = st.settings.read().save();
            }
        });
    }
    let h = app.clone();
    let run = move || {
        if restore {
            show_main(&h);
        } else if over_game {
            // The game first, the layer after it is back (never a desktop
            // or a minimised game on screen).
            let t = Instant::now();
            let was_min = game_back(&h, front);
            let a = h.clone();
            tauri::async_runtime::spawn(async move {
                let mut frames = 0;
                while frames < 90 && is_minimised(front) {
                    wait_frames(1).await;
                    frames += 1;
                }
                // Two more frames: the game's first picture is on screen.
                wait_frames(2).await;
                log::info!(
                    "[focus] the game is back in {:.0} ms (it was minimised: {}{})",
                    t.elapsed().as_secs_f32() * 1000.0,
                    if was_min { "yes" } else { "no" },
                    if is_minimised(front) { ", still minimised" } else { "" }
                );
                // A press meanwhile started a new open on the same window: it
                // owns the window now (this late hide would take it down).
                // One still being made is waited for; if it fails, the old
                // picture is still hidden.
                let t2 = Instant::now();
                while OPENING.load(Ordering::Acquire) && t2.elapsed() < Duration::from_secs(3) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                if PENDING.lock().as_ref().is_some_and(|p| p.capture.seq != seq) {
                    log::info!("[snip] layer #{seq} not hidden: a new open took the window");
                    return;
                }
                let b = a.clone();
                let _ = a.run_on_main_thread(move || hide_overlay(&b, seq));
            });
            return;
        } else if !live {
            give_focus_back(&h, front);
        }
        hide_overlay(&h, seq);
        if live {
            log::info!("[snip] live hub #{seq} closing: 3/3 the layer is hidden, the game kept the focus");
        }
    };
    if live {
        log::info!("[snip] live hub #{seq} closing: 2/3 the layer hides (on the UI thread)");
    }
    if let Err(e) = app.run_on_main_thread(run) {
        log::warn!("[snip] close on the UI thread: {e}");
    }
}

/// Alt+F4 (or any close) on the layer: a cancel; the window stays for the
/// next open.
pub fn on_close_requested(app: &AppHandle) {
    if scroll_seq().is_some() {
        snip_scroll_stop(false);
        return;
    }
    close_overlay(app);
}

/// The layer's page is up and listening: the open in flight, if a press
/// came while it loaded.
#[tauri::command]
pub fn snip_ready(app: AppHandle) -> Option<SnipOpen> {
    READY.store(true, Ordering::Release);
    // The keys-only hub has nothing for the page.
    let open = PENDING.lock().as_ref().filter(|p| !p.blind).map(|p| (p.capture.seq, matches!(p.capture.start_mode.as_str(), "last" | "window"), p.bar, p.nofocus));
    match open {
        // A press came while the page loaded: on screen now.
        Some((seq, instant, _, _)) => put_on_screen(&app, seq, instant),
        // Built ahead and loaded: it waits, ready (see `hide_now` on memory),
        // and stays warm while a game is in front (`keep_warm`).
        None => keep_warm(&app),
    }
    open.map(|(seq, _, bar, nofocus)| SnipOpen {
        seq,
        bar,
        replay: if bar { bar_replay(&app) } else { None },
        keys: if bar || nofocus { BAR_SHOWN.lock().clone() } else { None },
        scroll: None,
    })
    .or_else(|| SCROLL_OPEN.lock().clone())
}

/// What the page is told when the layer opens: which open, and whether it is
/// the quick bar (no picture needed) or the full layer.
#[derive(Clone, Serialize)]
pub struct SnipOpen {
    pub seq: u64,
    pub bar: bool,
    /// For the quick bar: whether instant replay runs, its length and what
    /// it holds so far (s), so it paints at once without asking.
    pub replay: Option<BarReplay>,
    /// The bar without the focus (over a full-screen app): its keys.
    pub keys: Option<BarKeys>,
    /// A scrolling capture's bar.
    pub scroll: Option<ScrollOpen>,
}

/// The quick bar's keys while it has no focus: global shortcuts that live
/// only while it is up (never a plain key: the game keeps every one).
#[derive(Clone, Serialize, Debug)]
pub struct BarKeys {
    /// What every key starts with ("Ctrl+Alt").
    pub mods: String,
    /// The lengths, each with its key's last part ("1"): None = all of it.
    pub lengths: Vec<BarLen>,
    /// The screenshot key's last part, if it could be set.
    pub shot: Option<String>,
    /// The hub key (pressed again it closes the bar).
    pub close: String,
    /// The record key from Settings, if any.
    pub record: Option<String>,
    /// How the app in front fills its screen (for the bar's hint).
    pub kind: String,
    /// A recording runs (the record key stops it).
    pub recording: bool,
    /// Keys that could not be set (another app, or a Lastshot key, has
    /// them): the bar says so instead of a key that does nothing.
    pub missing: Vec<String>,
    /// The wheel reaches the hub ("Scroll inactive windows when I hover over
    /// them" is on); off, Windows sends it to the game.
    pub wheel: bool,
    /// No full-screen app in front: the hub has the focus (typing works).
    pub focus: bool,
}

#[derive(Clone, Serialize, Debug)]
pub struct BarLen {
    pub seconds: Option<u32>,
    pub key: String,
}

#[derive(Clone, Copy, Serialize)]
pub struct BarReplay {
    pub on: bool,
    pub buffer_seconds: f32,
    pub buffered_seconds: f32,
}

fn bar_replay(app: &AppHandle) -> Option<BarReplay> {
    let st = app.try_state::<AppState>()?;
    let s = st.engine.stats();
    Some(BarReplay {
        // While the capture recovers (a game changing its display mode) the
        // replay keeps its history: its clip keys stay.
        // The one replay status (replay_status): the clip keys stay while a
        // Save writes a clip (also while it recovers), never with nothing held.
        on: s.replay.can_save,
        buffer_seconds: s.buffer_seconds as f32,
        buffered_seconds: s.buffered_seconds as f32,
    })
}

/// The overlay asks for the frozen screen it should show (without the
/// picture: `snip_picture`).
#[tauri::command]
pub async fn snip_get_capture() -> Result<SnipCapture, String> {
    PENDING
        .lock()
        .as_ref()
        .map(|p| p.capture.clone())
        .ok_or_else(|| "no screenshot is open".into())
}

/// The frozen picture as a BMP file, raw bytes (no PNG, no base64, no
/// JSON): the page makes a blob URL of it and decodes it off its main
/// thread.
#[tauri::command]
pub async fn snip_picture() -> Result<tauri::ipc::Response, String> {
    let bmp = {
        let mut p = PENDING.lock();
        let p = p.as_mut().ok_or("no screenshot is open")?;
        p.sent_ms = Some(p.opened.elapsed().as_secs_f32() * 1000.0);
        Arc::clone(&p.bmp)
    };
    timeline_mark("picture asked for");
    Ok(tauri::ipc::Response::new((*bmp).clone()))
}

/// The page painted open `seq`: show the layer over everything, give it the
/// focus, and log how long the press took to reach the screen.
#[tauri::command]
pub async fn snip_shown(app: AppHandle, seq: u64, got: Option<f64>, painted: Option<f64>) -> Result<(), String> {
    if scroll_seq() == Some(seq) {
        SHOWN.store(seq, Ordering::Release);
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = a.get_webview_window(SNIP_LABEL) {
                no_activate(&w, true);
                click_through(&w, false);
                show_quietly(&w);
            }
        });
        return Ok(());
    }
    let Some((opened, cold, grab_ms, sent_ms, width, height, bar, nofocus, front)) = PENDING
        .lock()
        .as_ref()
        .filter(|p| p.capture.seq == seq && !p.blind)
        .map(|p| (p.opened, p.cold, p.grab_ms, p.sent_ms.unwrap_or(0.0), p.capture.width, p.capture.height, p.bar, p.nofocus, p.front))
    else {
        return Ok(());
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    let a = app.clone();
    // Shown before (the quick bar, now grown into the layer): no new timing.
    let again = SHOWN.swap(seq, Ordering::AcqRel) == seq;
    app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window(SNIP_LABEL) {
            show_quietly(&w);
            // Over a full-screen app it stays click-through and is never
            // activated: the game keeps the focus.
            if !nofocus {
                click_through(&w, false);
                activate(&w);
            }
        }
        // The page listens for the mouse now: the input window goes over
        // the hub and sends where the mouse already is. Over a game whose
        // screen is being checked, only once the check says the hub is seen
        // (never an invisible hub that takes clicks).
        if nofocus {
            if gate_input(seq, front) {
                log::info!("[snip] open #{seq} painted: its input waits for the screen check");
            } else {
                hub_input::show(true, front);
            }
        }
        let _ = tx.send(());
    })
    .map_err(|e| e.to_string())?;
    let _ = rx.await;
    if again {
        return Ok(());
    }
    let shown_ms = opened.elapsed().as_secs_f32() * 1000.0;
    log::info!(
        "[snip] open #{seq} ({}{}, {width}x{height}): screen grab {grab_ms:.0} ms, picture on the page at {sent_ms:.0} ms, shown at {shown_ms:.0} ms",
        if cold { "cold" } else { "warm" },
        if nofocus && bar { ", capture hub without the focus" } else if nofocus { ", layer without the focus" } else if bar { ", capture hub" } else { "" }
    );
    let line = timeline_done(seq, cold, Some((got.unwrap_or(0.0), painted.unwrap_or(0.0))));
    if !line.is_empty() {
        log::info!("[snip] timeline: {line}");
    }
    let mut t = TIMINGS.lock();
    if t.len() >= 20 {
        t.remove(0);
    }
    t.push(SnipTiming { seq, cold, width, height, grab_ms, sent_ms, shown_ms });
    Ok(())
}

/// Draw on screen (the snip bar's Draw, D): closes the snip and opens the
/// drawing window over the same screens, on the live desktop. Async: a
/// window made inside a synchronous command deadlocks WebView2's event loop.
#[tauri::command]
pub async fn snip_draw(app: AppHandle) -> Result<(), String> {
    let (rect, monitors, home) = {
        let p = PENDING.lock();
        let p = p.as_ref().ok_or("nothing to draw on")?;
        if p.over_game {
            return Err("Draw on screen needs the game out of full screen (it draws on the live screen). Leave full screen first (Alt+Tab).".into());
        }
        (p.rect, p.capture.monitors.clone(), p.capture.home)
    };
    close_overlay(&app);
    crate::present::open(&app, rect, monitors, home)
}

/// Starts a snip from Lastshot's own window (the window hides itself first).
/// `mode`: "shot" (default), "rec" to record an area, "text", "colour",
/// "last" (the last area at once) or "window" (the window in front at once).
#[tauri::command]
pub fn start_snip(app: AppHandle, mode: Option<String>) {
    let mode = match mode.as_deref() {
        Some("rec") => "rec",
        Some("text") => "text",
        Some("colour") => "colour",
        Some("live") => "live",
        Some("last") => "last",
        Some("window") => "window",
        Some("hub") => "hub",
        Some("hub-full") => "hub-full",
        _ => "shot",
    };
    begin_with(app, true, mode);
}

/// Region in the snip picture's physical pixels.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct SnipRegion {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// Closes the overlay and records the picked area (the whole screen when
/// the area covers it). Lastshot's window stays hidden so it is not in the
/// recording; the control bar brings it back.
#[tauri::command]
pub async fn snip_record(
    app: AppHandle,
    state: State<'_, AppState>,
    region: SnipRegion,
) -> Result<crate::media::recorder::RecordingStatus, String> {
    let (cap_w, cap_h, area, restore_main, snipped) = {
        let p = PENDING.lock();
        let p = p.as_ref().ok_or("nothing to record")?;
        (p.capture.width as i32, p.capture.height as i32, p.rect, p.restore_main, p.monitors.clone())
    };
    // The box on the desktop.
    let x = region.x.clamp(0, cap_w);
    let y = region.y.clamp(0, cap_h);
    let w = region.w.clamp(1, (cap_w - x).max(1));
    let h = region.h.clamp(1, (cap_h - y).max(1));
    let boxed = MonRect::new(area.0 + x, area.1 + y, w, h);
    // The screen the engine captures for the replay (Settings › Screen). An
    // area anywhere else is recorded just the same, by its own capture of
    // that screen; nothing in Settings changes.
    let (wanted, display) = {
        let s = state.settings.read();
        (s.monitor_index, s.capture_source == crate::media::CaptureSource::Display)
    };
    let monitors = crate::media::recorder::enumerate_monitors();
    let recorded = monitors
        .iter()
        .find(|m| m.index == wanted)
        .or_else(|| monitors.iter().find(|m| m.primary))
        .or(monitors.first())
        .map(|m| MonRect::new(m.x, m.y, m.width as i32, m.height as i32));
    // Test copies snip a made-up desktop and record a made-up picture.
    let synthetic = crate::media::recorder::synthetic_source();
    let screens: Vec<MonRect> =
        if synthetic { snipped.clone() } else { monitors.iter().map(|m| MonRect::new(m.x, m.y, m.width as i32, m.height as i32)).collect() };
    let plan = record_plan(boxed, &screens).ok_or("A recording covers one screen: draw the box inside one screen.")?;
    let screen = screens[plan.screen];
    let engines = synthetic || recorded == Some(screen);
    let area = if plan.whole && engines && display {
        // The screen the engine records anyway, all of it.
        None
    } else {
        let a = plan.area;
        // Standing in when the live cut cannot run: the engine's own screen, cut after the stop.
        let crop = (engines && display)
            .then(|| record_crop(a, screen).ok().flatten())
            .flatten()
            .map(|c| crate::media::shrink::Crop { x: c[0], y: c[1], w: c[2], h: c[3] });
        Some(crate::recording::Area {
            crop,
            label: format!("{}×{}", a.w, a.h),
            desk: (a.x, a.y, a.w, a.h),
            frame: !plan.whole,
            live: Some(crate::media::recorder::AreaSpec {
                monitor: if synthetic { 0 } else { imp::monitor_handle(a.x + a.w / 2, a.y + a.h / 2) },
                x: (a.x - screen.x) as u32,
                y: (a.y - screen.y) as u32,
                w: a.w as u32,
                h: a.h as u32,
            }),
        })
    };
    // Close the overlay without bringing Lastshot's window back. A layer
    // that had the focus over a game (typing was asked for) gives it back
    // first, restored if it minimised, like every other close (CAP-006);
    // the recording starts once the game is back on screen.
    let (seq, give_back) = take_pending().map_or((0, 0), |p| (p.capture.seq, if p.over_game && !p.nofocus { p.front } else { 0 }));
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        if give_back != 0 {
            game_back(&h, give_back);
        }
        hide_overlay(&h, seq)
    });
    if give_back != 0 {
        let mut frames = 0;
        while frames < 90 && is_minimised(give_back) {
            wait_frames(1).await;
            frames += 1;
        }
        log::info!("[focus] recording from the layer over a game: the game is back ({frames} frames)");
    }
    // The layer is never in a capture (it is excluded) unless the user
    // wants it shown; then let it leave the screen before the first frame.
    if crate::area_frame::shown_in_captures() {
        let t = Instant::now();
        while HIDING.load(Ordering::Acquire) != 0 && t.elapsed() < Duration::from_millis(450) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        wait_frames(2).await;
    }
    let started = crate::recording::start_with(&app, area).await;
    match &started {
        // Keep Lastshot on the taskbar but out of the picture.
        Ok(_) if restore_main => {
            if let Some(w) = app.get_webview_window("main") {
                // SW_MINIMIZE also un-hides the window.
                let _ = w.minimize();
            }
        }
        Ok(_) => {}
        Err(e) => {
            if restore_main {
                show_main(&app);
            }
            let _ = app.emit(EVT_ERROR, format!("Could not start recording: {e}"));
        }
    }
    started
}

#[tauri::command]
pub async fn snip_cancel(app: AppHandle) {
    if let Some((seq, bar)) = PENDING.lock().as_ref().map(|p| (p.capture.seq, p.bar)) {
        log::info!("[snip] open #{seq} closed by its page ({}: Esc, its x or a click)", if bar { "the hub" } else { "the layer" });
    }
    // A cancelled "Pick the part again" must not move that frame on a later pick.
    crate::live_view::clear_repick();
    close_overlay(&app);
}

/// "Bring Lastshot to the front" on the layer over a game (to type: a text
/// box, OCR edits, Save as): the user's own click, the one way the layer
/// takes the focus over a game. The input window and its keys go (the page
/// has the real keyboard and mouse now); on close the game gets the focus
/// back, restored if it minimised.
#[tauri::command]
pub async fn snip_take_focus(app: AppHandle) -> Result<(), String> {
    let took = {
        let mut g = PENDING.lock();
        match g.as_mut() {
            Some(p) if p.nofocus && !p.blind && !p.bar => {
                p.nofocus = false;
                p.capture.nofocus = false;
                true
            }
            _ => false,
        }
    };
    if !took {
        return Err("The layer is not over a game.".into());
    }
    ask_front("Bring Lastshot to the front, from the capture hub over a game");
    bar_keys_off(&app);
    let a = app.clone();
    app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window(SNIP_LABEL) {
            no_activate(&w, false);
            click_through(&w, false);
            activate(&w);
        }
    })
    .map_err(|e| e.to_string())
}

/// The frozen screens (the BMP) and their size.
fn frozen_pixels() -> Result<(Arc<Vec<u8>>, u32, u32), String> {
    let p = PENDING.lock();
    let p = p.as_ref().ok_or("nothing to read")?;
    Ok((Arc::clone(&p.bmp), p.capture.width, p.capture.height))
}

/// The text in an area of the frozen screens (Windows' own OCR).
#[tauri::command]
pub async fn snip_ocr(region: SnipRegion, lang: Option<String>) -> Result<crate::ocr::OcrResult, String> {
    let (bmp, w, h) = frozen_pixels()?;
    let a = crate::ocr::Area::clamp(region.x, region.y, region.w, region.h, w, h).ok_or("That area is empty.")?;
    tauri::async_runtime::spawn_blocking(move || crate::ocr::recognize(&rgb_of(&bmp), w, a, lang.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

/// The QR codes in an area of the frozen screens: their text.
#[tauri::command]
pub async fn snip_qr(region: SnipRegion) -> Result<Vec<String>, String> {
    let (bmp, w, h) = frozen_pixels()?;
    let Some(a) = crate::ocr::Area::clamp(region.x, region.y, region.w, region.h, w, h) else { return Ok(Vec::new()) };
    tauri::async_runtime::spawn_blocking(move || crate::ocr::decode_qr(&rgb_of(&bmp), w, a)).await.map_err(|e| e.to_string())
}

/// The languages Windows can read text in.
#[tauri::command]
pub async fn ocr_languages() -> Vec<crate::ocr::OcrLanguage> {
    tauri::async_runtime::spawn_blocking(crate::ocr::languages).await.unwrap_or_default()
}

/// Installs a Windows OCR language (the "Language.OCR" capability). Windows
/// asks for admin rights (UAC); this waits until the install ends.
#[tauri::command]
pub async fn ocr_install_language(tag: String) -> Result<Vec<crate::ocr::OcrLanguage>, String> {
    if !crate::ocr::valid_tag(&tag) {
        return Err(format!("\"{tag}\" is not a language tag (like ro-RO)."));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // The inner PowerShell runs elevated; the tag is checked above, so it
        // can't carry anything else into the command.
        let inner = format!("Add-WindowsCapability -Online -Name 'Language.OCR~~~{tag}~0.0.1.0' | Out-Null");
        let outer = format!(
            "$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-Command','{}'; exit $p.ExitCode",
            inner.replace('\'', "''")
        );
        let out = tauri::async_runtime::spawn_blocking(move || {
            std::process::Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &outer]).creation_flags(0x0800_0000).output()
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err("Windows did not add the language (admin permission refused, offline, or not a language Copy text can read).".into());
        }
    }
    Ok(tauri::async_runtime::spawn_blocking(crate::ocr::languages).await.unwrap_or_default())
}

/// Copies text (recognised text, a colour), closes the overlay and says so
/// with `title` / `body`. Test copies never touch the clipboard.
#[tauri::command]
pub fn snip_copy_text(app: AppHandle, text: String, title: String, body: Option<String>, stay: Option<bool>) -> Result<(), String> {
    let copied = if crate::startup::test_offscreen() {
        false
    } else {
        imp::copy_text(&text)?;
        true
    };
    if !stay.unwrap_or(false) {
        close_overlay(&app);
    }
    announce_done(&app, &SnipDone { path: None, copied, title: Some(title), body }, stay.unwrap_or(false));
    Ok(())
}

/// Snips again after `secs` seconds (time to open a menu or hover a
/// tooltip). The overlay closes meanwhile; Lastshot's window stays hidden
/// if the snip hid it.
#[tauri::command]
pub async fn snip_delay(app: AppHandle, secs: u32, mode: Option<String>) -> Result<(), String> {
    let (restore, seq) = take_pending().map_or((false, 0), |p| (p.restore_main, p.capture.seq));
    let h = app.clone();
    let _ = app.run_on_main_thread(move || hide_overlay(&h, seq));
    let mode = if mode.as_deref() == Some("rec") { "rec" } else { "shot" };
    run_delay(app, secs, mode, restore).await;
    Ok(())
}

/// The running delayed screenshot (0 = none); a new number cancels the old one.
static DELAY: AtomicU64 = AtomicU64::new(0);
static DELAY_NEXT: AtomicU64 = AtomicU64::new(1);

/// Cancels a delayed screenshot that is counting down; true when there was one.
pub fn cancel_delay(app: &AppHandle) -> bool {
    if DELAY.swap(0, Ordering::AcqRel) == 0 {
        return false;
    }
    crate::countdown_overlay::hide(app);
    log::info!("[snip] delayed screenshot cancelled");
    true
}

/// Counts `secs` down as a big number on the screen under the mouse (never
/// over a full-screen game, never focused, left out of captures), takes it
/// away, then opens the snip on what is on screen then (CAP-027). A snip key
/// meanwhile cancels it.
async fn run_delay(app: AppHandle, secs: u32, mode: &'static str, restore: bool) {
    let secs = secs.clamp(1, 60);
    let id = DELAY_NEXT.fetch_add(1, Ordering::Relaxed);
    DELAY.store(id, Ordering::Release);
    let screen = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .map(|m| (m.position().x, m.position().y, m.position().x + m.size().width as i32, m.position().y + m.size().height as i32));
    log::info!("[snip] delayed {mode} in {secs} s");
    for left in (1..=secs).rev() {
        if DELAY.load(Ordering::Acquire) != id {
            return;
        }
        if let Some(sc) = screen {
            if !crate::countdown_overlay::game_covers(sc) {
                crate::countdown_overlay::show(&app, sc, left);
            } else {
                crate::countdown_overlay::hide(&app);
            }
        }
        for _ in 0..10 {
            if DELAY.load(Ordering::Acquire) != id {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    if DELAY.compare_exchange(id, 0, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    // The number is left out of captures anyway; gone from the screen too before the picture.
    crate::countdown_overlay::hide(&app);
    tokio::time::sleep(Duration::from_millis(60)).await;
    begin_full(app, false, mode, restore);
}

/// The delayed-screenshot key (Settings › Shortcuts): the seconds set there.
pub fn delay_now(app: &AppHandle) {
    if cancel_delay(app) {
        crate::toast::show(app, "Delayed screenshot cancelled", "The key was pressed again during the countdown.");
        return;
    }
    let secs = app.try_state::<AppState>().map(|s| s.settings.read().snip_delay_secs).unwrap_or(5);
    tauri::async_runtime::spawn(run_delay(app.clone(), secs, "shot", false));
}

/// Draw on screen without a snip first (its own hotkey): over the snip's
/// screens (Settings › Screenshots › Screens).
pub fn draw_now(app: &AppHandle) {
    if let Some(k) = crate::frames::front().and_then(|f| f.kind) {
        log::info!("[snip] Draw on screen not opened: a full-screen app is in front ({})", k.name());
        crate::toast::show(app, "Not over a full-screen game", "Draw on screen needs the focus, and the game would minimise. Leave full screen first (Alt+Tab).");
        return;
    }
    let app = app.clone();
    // Async: a window made on the main thread here would block WebView2.
    tauri::async_runtime::spawn(async move {
        let scope = app.state::<AppState>().settings.read().snip_scope.clone();
        let test = crate::startup::test_offscreen() || std::env::var_os("LASTSHOT_TEST_SCREEN").is_some();
        let area = if test {
            let t = TestScreen::parse(std::env::var("LASTSHOT_TEST_SCREEN").ok().as_deref());
            let mons = t.rects();
            let chosen = scope.strip_prefix("monitor:").and_then(|n| n.parse::<usize>().ok()).and_then(|i| mons.get(i).copied());
            snip_area(&mons, &scope, (t.cursor[0], t.cursor[1]), chosen).ok_or_else(|| "no monitors".to_string())
        } else {
            let game = crate::frames::fullscreen_app().map(|(m, _)| MonRect::new(m.0, m.1, m.2 - m.0, m.3 - m.1));
            imp::area_now(&scope, game)
        };
        match area {
            Ok(SnipArea { area, monitors, home }) => {
                if let Err(e) = crate::present::open(&app, (area.x, area.y, area.w as u32, area.h as u32), monitors, home) {
                    let _ = app.emit(EVT_ERROR, format!("Could not open Draw on screen: {e}"));
                }
            }
            Err(e) => {
                let _ = app.emit(EVT_ERROR, format!("Could not open Draw on screen: {e}"));
            }
        }
    });
}

// ---------------------------------------------------------------------------
// More screenshot hotkeys (Settings › Screenshots), none by default
// ---------------------------------------------------------------------------

/// Registers the extra screenshot hotkeys with the shortcut guard.
pub fn init_hotkeys(app: &AppHandle) {
    let Some(st) = app.try_state::<AppState>() else { return };
    let keys = st.settings.read().snip_keys.clone();
    for (action, _, k) in keys.all() {
        if !k.is_empty() {
            if let Err(e) = crate::hotkey_guard::set(app, &format!("snip-{action}"), &k) {
                log::warn!("[snip] shortcut {k}: {e}");
            }
        }
    }
}

/// Runs the extra screenshot action bound to `shortcut`, if any.
pub fn on_hotkey(app: &AppHandle, shortcut: &tauri_plugin_global_shortcut::Shortcut) -> bool {
    let Some(st) = app.try_state::<AppState>() else { return false };
    let keys = st.settings.read().snip_keys.clone();
    let Some((action, _, _)) = keys
        .all()
        .into_iter()
        .find(|(_, _, k)| !k.is_empty() && crate::hotkeys::parse(k).map(|s| &s == shortcut).unwrap_or(false))
    else {
        return false;
    };
    match action {
        "area" => begin_with(app.clone(), false, "shot"),
        "draw" => draw_now(app),
        "text" => begin_with(app.clone(), false, "text"),
        "colour" => begin_with(app.clone(), false, "colour"),
        "last" => begin_with(app.clone(), false, "last"),
        "window" => begin_with(app.clone(), false, "window"),
        "rec" => begin_with(app.clone(), false, "rec"),
        "live" => begin_with(app.clone(), false, "live"),
        "delay" => delay_now(app),
        // Not a capture: the floating bars collapse to a tiny button and back (no focus taken).
        "bars" => {
            // Frame bars (a pinned picture, Pin live) collapse with it; with only frame bars up, the recording bar is not brought up.
            // One state for all: the first bar on screen says what it is now, every bar goes to the other one.
            // Bars that are hidden (a game in front) are left alone; with none on screen the recording bar comes up.
            match bars_target(
                crate::recording::bar_mini_state(app),
                crate::present::bar_mini_state(app),
                crate::frames::bars_mini_state(app),
            ) {
                Some(mini) => {
                    crate::recording::set_bar_mini(app, mini);
                    crate::present::set_bar_mini(app, mini);
                    crate::frames::set_bars_mini(app, mini);
                }
                None => crate::recording::toggle_bar_collapsed(app),
            }
        }
        // Its own key: the full hub, whatever the main key opens.
        "hub" => begin_with(app.clone(), false, "hub-full"),
        _ => return false,
    }
    true
}

/// Sets one extra screenshot hotkey ("" removes it). Returns the keys set.
#[tauri::command]
pub fn set_snip_hotkey(app: AppHandle, state: State<'_, AppState>, action: String, hotkey: String) -> Result<String, String> {
    let hotkey = hotkey.trim().to_string();
    let id = format!("snip-{action}");
    let old = state.settings.read().snip_keys.get(&action).cloned().ok_or("unknown screenshot action")?;
    if hotkey == old {
        return Ok(hotkey);
    }
    if !hotkey.is_empty() {
        crate::hotkeys::validate_for(&id, &hotkey)?;
        if let Some(other) = crate::hotkeys::used_by(&app, &hotkey, &id) {
            return Err(format!("'{hotkey}' is already the shortcut for {other}"));
        }
    }
    if let Err(e) = crate::hotkey_guard::set(&app, &id, &hotkey) {
        log::warn!("[snip] shortcut {hotkey}: {e}");
    }
    let mut s = state.settings.write();
    if let Some(k) = s.snip_keys.get_mut(&action) {
        *k = hotkey.clone();
    }
    s.save()?;
    // Every window's copy of the settings follows (Settings shows the key).
    let _ = app.emit(crate::commands::EVT_SETTINGS, &*s);
    Ok(hotkey)
}

/// Whether any pixel of an RGBA picture is not fully opaque.
pub(crate) fn has_alpha(rgba: &[u8]) -> bool {
    rgba.chunks_exact(4).any(|p| p[3] != 255)
}

/// Bottom-up BGRA rows for a DIB. `white`: composited on white and made opaque (readers that ignore alpha);
/// otherwise the colours as they are.
pub(crate) fn dib_rows(rgba: &[u8], w: usize, h: usize, white: bool) -> Vec<u8> {
    let row = w * 4;
    let mut out = vec![0u8; row * h];
    for y in 0..h {
        let src = &rgba[y * row..(y + 1) * row];
        let dst = &mut out[(h - 1 - y) * row..(h - y) * row];
        for (d, s) in dst.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
            if white {
                let a = s[3] as u32;
                let mix = |c: u8| ((c as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
                d[0] = mix(s[2]);
                d[1] = mix(s[1]);
                d[2] = mix(s[0]);
                d[3] = 255;
            } else {
                d[0] = s[2];
                d[1] = s[1];
                d[2] = s[0];
                d[3] = s[3];
            }
        }
    }
    out
}

/// A CF_DIBV5 picture: the 124-byte header (sRGB, BGRA masks) and bottom-up premultiplied pixels.
pub(crate) fn dib_v5(rgba: &[u8], w: usize, h: usize) -> Vec<u8> {
    let mut out = vec![0u8; 124];
    let put32 = |o: &mut Vec<u8>, at: usize, v: u32| o[at..at + 4].copy_from_slice(&v.to_le_bytes());
    put32(&mut out, 0, 124);
    put32(&mut out, 4, w as u32);
    put32(&mut out, 8, h as u32);
    out[12..14].copy_from_slice(&1u16.to_le_bytes());
    out[14..16].copy_from_slice(&32u16.to_le_bytes());
    put32(&mut out, 16, 3); // BI_BITFIELDS
    put32(&mut out, 20, (w * h * 4) as u32);
    put32(&mut out, 40, 0x00FF_0000);
    put32(&mut out, 44, 0x0000_FF00);
    put32(&mut out, 48, 0x0000_00FF);
    put32(&mut out, 52, 0xFF00_0000);
    put32(&mut out, 56, 0x7352_4742); // LCS_sRGB
    put32(&mut out, 108, 4); // LCS_GM_IMAGES
    let mut px = dib_rows(rgba, w, h, false);
    for p in px.chunks_exact_mut(4) {
        let a = p[3] as u32;
        for c in &mut p[..3] {
            *c = ((*c as u32 * a + 127) / 255) as u8;
        }
    }
    out.extend_from_slice(&px);
    out
}

/// What the bars key sets every bar to: the opposite of the first bar on screen (recording, Draw, frames, in that order);
/// None when no bar is on screen.
pub(crate) fn bars_target(recording: Option<bool>, draw: Option<bool>, frames: Option<bool>) -> Option<bool> {
    recording.or(draw).or(frames).map(|mini| !mini)
}

/// The transparent marks picture "Open in the editor" saves next to a screenshot: a part of that picture, not a screenshot of its own.
pub(crate) fn is_marks_layer(p: &std::path::Path) -> bool {
    p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.to_ascii_lowercase().contains(" (marks"))
}

/// Receives the finished snip (`data:image/png;base64,...`), copies it and/or
/// saves it, then closes the overlay.
#[tauri::command]
pub async fn snip_finish(
    app: AppHandle,
    state: State<'_, AppState>,
    png: String,
    copy: bool,
    save: bool,
    jpg: Option<String>,
    stay: Option<bool>,
) -> Result<SnipDone, String> {
    let (save_setting, copy_setting, after_pin) = {
        let s = state.settings.read();
        (s.snip_save_to_folder, s.screenshot_copy, s.screenshot_after == "pin")
    };
    // "Also pin it" (Settings > Screenshots): the picture as it is, kept for after the save.
    let pin_data = (after_pin && !stay.unwrap_or(false)).then(|| png.clone());
    // Named after the template, in the app's folder (like clips).
    let sink = Sink::new(&state);
    // What was clicked decides (CAP-039): Copy (also Enter, a double-click)
    // always copies, and saves too when "save every screenshot" is on; Save
    // always saves, and copies too when "put screenshots on the clipboard"
    // is on. (With that setting off, a Copy click used to save a file and
    // say "Saved", under a button called Copy.)
    let (copy, save) = snip_outputs(copy, save, copy_setting, save_setting);
    // Test copies off screen never touch the user's clipboard.
    let copy = copy && !crate::startup::test_offscreen();
    let result = tauri::async_runtime::spawn_blocking(move || quietly(|| -> Result<SnipDone, String> {
        use base64::Engine;
        let decode = |data: &str| -> Result<Vec<u8>, String> {
            let b64 = data.split_once(',').map(|(_, d)| d).unwrap_or(data);
            base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|e| format!("bad image data: {e}"))
        };
        let bytes = decode(&png)?;
        let mut path = None;
        if save {
            // JPG when the overlay sent one (Settings › Screenshots › Format).
            let (file_bytes, ext) = match jpg.as_deref() {
                Some(j) => (decode(j)?, "jpg"),
                None => (bytes.clone(), "png"),
            };
            let p = sink.save(ext, file_bytes, crate::snip_name::png_size(&bytes))?;
            path = Some(p.to_string_lossy().to_string());
        }
        finish_copy(path, copy, &bytes, sink.copy_path)
    }))
    .await
    .map_err(|e| e.to_string())?;

    // `stay`: the capture layer goes back to its hub instead of closing.
    if !stay.unwrap_or(false) {
        close_overlay(&app);
    }
    let done = result?;
    announce_done(&app, &done, stay.unwrap_or(false));
    if let Some(data) = pin_data {
        pin_after(&app, data).await;
    }
    Ok(done)
}

/// "Also pin it": the finished picture becomes a pinned frame. A frame that
/// would not open is no reason to fail a screenshot that was taken: it is
/// logged and the user sees the usual "copied" or "saved" card.
async fn pin_after(app: &AppHandle, data: String) {
    let req = crate::frames::OpenFrame { kind: "image".into(), data: Some(data), title: Some("Screenshot".into()), ..Default::default() };
    if let Err(e) = crate::frames::frame_open(app.clone(), req).await {
        log::warn!("[snip] the screenshot was not pinned: {e}");
    }
}

/// (copy, save) for a finished snip: `copy` / `save` what the page asked for
/// (Copy asks for copy only, Save for both), then the two settings. Pure.
pub(crate) fn snip_outputs(copy: bool, save: bool, copy_setting: bool, save_setting: bool) -> (bool, bool) {
    if save {
        // Save: the file always, the clipboard as set.
        (copy && copy_setting, true)
    } else if copy {
        // Copy: the clipboard always, the file as set.
        (true, save_setting)
    } else {
        // Neither asked: never lose the picture.
        (false, true)
    }
}

// ------------------------------------------------------- scrolling capture

/// Where and how a screenshot is saved: the folder (per app when the user
/// sorts by game), the name template, and whether the path joins the picture
/// on the clipboard. One place, so every way of taking a picture names and
/// tags its file the same way.
struct Sink {
    dir: std::path::PathBuf,
    app: String,
    template: String,
    copy_path: bool,
}

impl Sink {
    fn new(state: &AppState) -> Sink {
        let (dir, template, copy_path) = {
            let s = state.settings.read();
            (s.screenshots_dir(), s.screenshot_name.clone(), s.screenshot_copy_path)
        };
        let (app, folder) = crate::commands::resolve_app_and_folder(state, None);
        let dir = match folder {
            Some(f) => dir.join(f),
            None => dir,
        };
        Sink { dir, app, template, copy_path }
    }

    /// Saves the picture (a PNG is tagged sRGB first) and returns its path.
    fn save(&self, ext: &str, bytes: Vec<u8>, size: Option<(u32, u32)>) -> Result<std::path::PathBuf, String> {
        let bytes = if ext == "png" { crate::snip_name::tag_srgb(bytes) } else { bytes };
        let (w, h) = size.unwrap_or((0, 0));
        let now = chrono::Local::now();
        let ctx = |n: u32| crate::snip_name::NameCtx { app: &self.app, now, w, h, n };
        let mut stem = crate::snip_name::render(&self.template, &ctx(1));
        if crate::snip_name::has_n(&self.template) {
            // The first free number.
            for n in 1..10_000 {
                stem = crate::snip_name::render(&self.template, &ctx(n));
                if !self.dir.join(format!("{stem}.{ext}")).exists() {
                    break;
                }
            }
        }
        save_unique(&self.dir, &stem, ext, &bytes)
    }
}

/// Saves a picture under a name nobody else holds: the name is claimed with
/// create-new (two saves in the same second never overwrite each other), then
/// the bytes go in atomically (temp file, flush, rename), so a power cut or a
/// full disk never leaves a cut-off picture under a real name.
fn save_unique(dir: &std::path::Path, stem: &str, ext: &str, bytes: &[u8]) -> Result<std::path::PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut n = 1;
    loop {
        let name = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem}_{n}.{ext}") };
        let p = dir.join(name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => {
                return match crate::paths::write_atomic(&p, bytes) {
                    Ok(()) => Ok(p),
                    Err(e) => {
                        let _ = std::fs::remove_file(&p);
                        Err(crate::errors::explain_io(&e, Some(&p)))
                    }
                };
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 1000 => n += 1,
            Err(e) => return Err(crate::errors::explain_io(&e, Some(&p))),
        }
    }
}

/// The clipboard half of a snip. A picture that was saved is never lost to a
/// clipboard that would not open: the result says "Saved, but could not copy"
/// and where the file is.
fn finish_copy(path: Option<String>, copy: bool, png: &[u8], with_path: bool) -> Result<SnipDone, String> {
    if copy {
        if let Err(e) = imp::copy_png_with(png, with_path.then_some(path.as_deref()).flatten()) {
            return match path {
                Some(p) => Ok(SnipDone {
                    title: Some("Saved, but could not copy".into()),
                    body: Some(format!("{e} It is in {p}.")),
                    path: Some(p),
                    copied: false,
                }),
                None => Err(e),
            };
        }
    }
    Ok(SnipDone { path, copied: copy, ..Default::default() })
}

/// To the layer's page: how a scrolling capture is going.
pub const EVT_SNIP_SCROLL: &str = "lastshot://snip-scroll";

/// The scrolling capture running now (one at a time).
struct ScrollRun {
    seq: u64,
    ctl: Arc<crate::snip_scroll::Ctl>,
}
static SCROLL: Mutex<Option<ScrollRun>> = Mutex::new(None);

/// What the bar's page is told when a scrolling capture starts.
#[derive(Clone, Serialize)]
pub struct ScrollOpen {
    pub manual: bool,
    pub width: u32,
    pub height: u32,
}

/// The running scrolling capture's bar (its open number), if one runs.
fn scroll_seq() -> Option<u64> {
    SCROLL.lock().as_ref().map(|r| r.seq)
}

/// Stops the running scrolling capture: `keep` the picture so far (Stop,
/// Esc, a snip key), or throw it away (Cancel).
#[tauri::command]
pub fn snip_scroll_stop(keep: bool) {
    if let Some(r) = SCROLL.lock().as_ref() {
        let flag = if keep { &r.ctl.stop } else { &r.ctl.cancel };
        flag.store(true, Ordering::Release);
    }
}

/// Switches the running capture between scrolling by itself and by hand.
#[tauri::command]
pub fn snip_scroll_manual(on: bool) {
    if let Some(r) = SCROLL.lock().as_ref() {
        r.ctl.manual.store(on, Ordering::Release);
    }
}

/// Where the scrolling capture's bar goes (desktop px): under the area when
/// it fits on that screen, else over it, else inside its top edge.
pub(crate) fn scroll_bar_place(area: MonRect, screen: MonRect, scale: f64) -> (i32, i32, u32, u32) {
    let w = ((460.0 * scale).round() as i32).min(screen.w).max(1);
    let h = ((52.0 * scale).round() as i32).min(screen.h).max(1);
    let gap = (10.0 * scale).round() as i32;
    let x = (area.x + area.w / 2 - w / 2).clamp(screen.x, screen.x + screen.w - w);
    let y = if area.bottom() + gap + h <= screen.bottom() {
        area.bottom() + gap
    } else if area.y - gap - h >= screen.y {
        area.y - gap - h
    } else {
        area.y + gap
    };
    (x, y, w as u32, h as u32)
}

/// The snip's Scrolling capture: the layer leaves the screen, the area's
/// window scrolls (or the user scrolls it) and the pictures are stitched
/// into one, saved and copied like a snip. The wheel goes to that window
/// only, by message: nothing reaches the desktop or a game. Never over a
/// full-screen app.
#[tauri::command]
pub async fn snip_scroll(app: AppHandle, region: SnipRegion, manual: Option<bool>) -> Result<(), String> {
    let manual = manual.unwrap_or(false);
    let (cap_w, cap_h, area, over_game, nofocus, restore_main, front, monitors) = {
        let p = PENDING.lock();
        let p = p.as_ref().ok_or("nothing to capture")?;
        (p.capture.width as i32, p.capture.height as i32, p.rect, p.over_game, p.nofocus, p.restore_main, p.front, p.monitors.clone())
    };
    if over_game || nofocus {
        return Err("Scrolling capture does not run over a full-screen game. Leave full screen first.".into());
    }
    if SCROLL.lock().is_some() {
        return Err("A scrolling capture is already running.".into());
    }
    let x = region.x.clamp(0, cap_w);
    let y = region.y.clamp(0, cap_h);
    let boxed = MonRect::new(area.0 + x, area.1 + y, region.w.clamp(1, (cap_w - x).max(1)), region.h.clamp(1, (cap_h - y).max(1)));
    // One screen: the one under the area's middle.
    let (cx, cy) = (boxed.x + boxed.w / 2, boxed.y + boxed.h / 2);
    let screen = monitors
        .iter()
        .copied()
        .find(|m| cx >= m.x && cx < m.right() && cy >= m.y && cy < m.bottom())
        .or(monitors.first().copied())
        .ok_or("no screen")?;
    let boxed = scroll_area(boxed, screen).ok_or("Draw a bigger area for a scrolling capture (at least 40 x 80 px), over the part of the window that scrolls.")?;
    // The snip closes; Lastshot's window stays hidden until the end (it
    // might be over the area). The app that was in front gets the focus.
    let seq = take_pending().map_or(0, |p| p.capture.seq);
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        give_focus_back(&h, front);
        hide_overlay(&h, seq);
    });
    let t0 = Instant::now();
    while HIDING.load(Ordering::Acquire) != 0 && t0.elapsed() < Duration::from_millis(450) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    wait_frames(2).await;
    let fail = |app: &AppHandle, msg: String| {
        if restore_main {
            show_main(app);
        }
        let _ = app.emit(EVT_ERROR, msg.clone());
        Err::<(), String>(msg)
    };
    let target = match crate::snip_scroll::win::target_at(cx, cy) {
        Ok(t) => t,
        Err(e) => return fail(&app, e),
    };
    // Never into a game or any app that holds its screen.
    if crate::frames::front().is_some_and(|f| f.hwnd == target.root && f.kind.is_some()) {
        return fail(&app, "Scrolling capture does not run on an app in full screen (a game). Leave full screen first.".into());
    }
    let ctl = Arc::new(crate::snip_scroll::Ctl::default());
    ctl.manual.store(manual, Ordering::Release);
    let bar_seq = SEQ.fetch_add(1, Ordering::AcqRel) + 1;
    *SCROLL.lock() = Some(ScrollRun { seq: bar_seq, ctl: Arc::clone(&ctl) });
    log::info!(
        "[snip] scrolling capture #{bar_seq}: {}x{} at {},{} ({}), window {}",
        boxed.w,
        boxed.h,
        boxed.x,
        boxed.y,
        if manual { "by hand" } else { "by itself" },
        target.what
    );
    // The ring shows the area (unless a recording's ring is up).
    let ring = app.try_state::<AppState>().is_some_and(|s| s.engine.recording_status().is_none());
    let was_locked = crate::area_frame::locked();
    if ring {
        crate::area_frame::set_locked(&app, true);
        crate::area_frame::show(&app, (boxed.x, boxed.y, boxed.w, boxed.h));
    }
    // The bar: the layer's window, small, beside the area, never activated
    // when it shows (it goes up in snip_shown once its page painted).
    let scale = app.monitor_from_point(cx as f64, cy as f64).ok().flatten().map(|m| m.scale_factor()).unwrap_or(1.0);
    let bar = scroll_bar_place(boxed, screen, scale);
    HIDING.store(0, Ordering::Release);
    // Never run without its bar (its Stop and Cancel): no bar on screen
    // within 5 s, no capture.
    let mut bar_up = false;
    if let Ok(cold) = ready_window(&app, bar).await {
        // Our own pictures never show it, whatever the capture setting says.
        #[cfg(windows)]
        if let Some(h) = app.get_webview_window(SNIP_LABEL).and_then(|w| w.hwnd().ok()) {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE};
            let _ = unsafe { SetWindowDisplayAffinity(HWND(h.0 as _), WDA_EXCLUDEFROMCAPTURE) };
        }
        let open = SnipOpen { seq: bar_seq, bar: true, replay: None, keys: None, scroll: Some(ScrollOpen { manual, width: boxed.w as u32, height: boxed.h as u32 }) };
        *SCROLL_OPEN.lock() = Some(open.clone());
        let _ = app.emit_to(SNIP_LABEL, EVT_SNIP_OPEN, open);
        let t0 = Instant::now();
        let wait = Duration::from_millis(if cold { 8000 } else { 5000 });
        while t0.elapsed() < wait && !ctl.cancel.load(Ordering::Acquire) {
            if SHOWN.load(Ordering::Acquire) == bar_seq {
                bar_up = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    if !bar_up {
        if ring {
            crate::area_frame::hide(&app);
            crate::area_frame::set_locked(&app, was_locked);
        }
        SCROLL.lock().take();
        SCROLL_OPEN.lock().take();
        let h2 = app.clone();
        let _ = app.run_on_main_thread(move || hide_overlay(&h2, bar_seq));
        if ctl.cancel.load(Ordering::Acquire) {
            if restore_main {
                show_main(&app);
            }
            return Ok(());
        }
        return fail(&app, "Could not start the scrolling screenshot: its bar (with Stop) did not appear. Try again.".into());
    }
    let a = app.clone();
    let w = boxed.w as usize;
    let worker = std::thread::Builder::new().name("snip-scroll".into()).spawn(move || {
        quietly(|| {
            let report = move |p: &crate::snip_scroll::Progress| {
                let _ = a.emit_to(SNIP_LABEL, EVT_SNIP_SCROLL, p.clone());
            };
            crate::snip_scroll::win::run(boxed, target, &ctl, report)
        })
    });
    let result = match worker {
        Ok(h) => tauri::async_runtime::spawn_blocking(move || h.join().map_err(|_| "the capture stopped unexpectedly".to_string()))
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r)
            .and_then(|r| r),
        Err(e) => Err(e.to_string()),
    };
    // Whatever happened: the ring, the bar and the run go.
    if ring {
        crate::area_frame::hide(&app);
        crate::area_frame::set_locked(&app, was_locked);
    }
    SCROLL.lock().take();
    SCROLL_OPEN.lock().take();
    let h2 = app.clone();
    let _ = app.run_on_main_thread(move || hide_overlay(&h2, bar_seq));
    if restore_main {
        show_main(&app);
    }
    let (end, png, pic_h) = match result {
        Ok(Some(v)) => v,
        Ok(None) => {
            log::info!("[snip] scrolling capture #{bar_seq} cancelled");
            return Ok(());
        }
        Err(e) => {
            log::warn!("[snip] scrolling capture #{bar_seq} failed: {e}");
            let _ = app.emit(EVT_ERROR, format!("Could not finish the scrolling screenshot. Try again with a smaller area. ({e})"));
            return Err(e);
        }
    };
    use crate::snip_scroll::End;
    let cap = crate::snip_scroll::max_height(w);
    let cap_text;
    let why = match end {
        End::Bottom => "it reached the end",
        End::Cap => {
            cap_text = format!("it stopped at {cap} px, the most one picture of this width keeps");
            cap_text.as_str()
        }
        End::Lost => "it stopped where two pictures did not line up (a jump, or too little on screen to tell by)",
        End::Covered => "it stopped because the window was no longer the one under the area (another window came over it, or it was minimised)",
        End::Stopped | End::Cancelled => "you stopped it",
    };
    log::info!("[snip] scrolling capture #{bar_seq}: {w} x {pic_h} px, {why}");
    // A very tall picture is too big for the clipboard (most apps refuse
    // it): saved only, and said so.
    // (12 MP: the clipboard copy alone is about 50 MB.)
    let copy_ok = w * pic_h <= 12_000_000;
    match deliver_png(&app, png, copy_ok).await {
        Ok(done) => {
            let what = if done.copied { "copied" } else if copy_ok { "saved" } else { "saved (too tall to copy)" };
            crate::toast::show_info(&app, "Scrolling screenshot", &format!("{w} × {pic_h} px, {what}: {why}."));
            Ok(())
        }
        Err(e) => {
            let _ = app.emit(EVT_ERROR, format!("Could not save the scrolling screenshot. Check the Screenshots folder in Settings. ({e})"));
            Err(e)
        }
    }
}

/// The open for a scrolling capture's bar (a page that loads late asks).
static SCROLL_OPEN: Mutex<Option<SnipOpen>> = Mutex::new(None);

/// The area a scrolling capture covers on `screen` (the part of `boxed` on
/// it), if big enough to stitch (pure, tested).
pub(crate) fn scroll_area(boxed: MonRect, screen: MonRect) -> Option<MonRect> {
    let l = boxed.x.max(screen.x);
    let t = boxed.y.max(screen.y);
    let r = boxed.right().min(screen.right());
    let b = boxed.bottom().min(screen.bottom());
    (r - l >= 40 && b - t >= 80).then(|| MonRect::new(l, t, r - l, b - t))
}

/// A finished PNG: saved to the Screenshots folder and copied, by the same
/// settings as a snip (`may_copy` false: saved only).
async fn deliver_png(app: &AppHandle, png: Vec<u8>, may_copy: bool) -> Result<SnipDone, String> {
    let state = app.state::<AppState>();
    let (save_setting, copy_setting) = {
        let s = state.settings.read();
        (s.snip_save_to_folder, s.screenshot_copy)
    };
    let sink = Sink::new(&state);
    let copy = may_copy && copy_setting && !crate::startup::test_offscreen();
    let save = save_setting || !copy;
    let done = tauri::async_runtime::spawn_blocking(move || {
        quietly(|| -> Result<SnipDone, String> {
            let mut path = None;
            if save {
                let size = crate::snip_name::png_size(&png);
                let p = sink.save("png", png.clone(), size)?;
                path = Some(p.to_string_lossy().to_string());
            }
            finish_copy(path, copy, &png, sink.copy_path)
        })
    })
    .await
    .map_err(|e| e.to_string())??;
    announce_done(&app, &done, false);
    Ok(done)
}

/// A picture that did not come through the snip overlay (a still of the
/// area being recorded): saved to the Screenshots folder and copied, by the
/// same settings as a snip. `bgra`: tightly packed pixels.
pub(crate) async fn deliver_bgra(app: &AppHandle, bgra: Vec<u8>, w: u32, h: u32) -> Result<SnipDone, String> {
    let state = app.state::<AppState>();
    let (save_setting, copy_setting) = {
        let s = state.settings.read();
        (s.snip_save_to_folder, s.screenshot_copy)
    };
    let sink = Sink::new(&state);
    // Test copies off screen never touch the user's clipboard.
    let copy = copy_setting && !crate::startup::test_offscreen();
    let save = save_setting || !copy;
    let done = tauri::async_runtime::spawn_blocking(move || quietly(|| -> Result<SnipDone, String> {
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        for px in bgra.chunks_exact(4) {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]);
        }
        let mut png = Vec::new();
        let enc = image::codecs::png::PngEncoder::new_with_quality(
            &mut png,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::Sub,
        );
        image::ImageEncoder::write_image(enc, &rgb, w, h, image::ExtendedColorType::Rgb8).map_err(|e| format!("png encode: {e}"))?;
        let mut path = None;
        if save {
            let p = sink.save("png", png.clone(), Some((w, h)))?;
            path = Some(p.to_string_lossy().to_string());
        }
        if copy {
            imp::copy_png_with(&png, sink.copy_path.then_some(path.as_deref()).flatten())?;
        }
        Ok(SnipDone { path, copied: copy, ..Default::default() })
    }))
    .await
    .map_err(|e| e.to_string())??;
    announce_done(&app, &done, false);
    Ok(done)
}

/// One screenshot in the hub's Recent strip.
#[derive(Debug, Clone, serde::Serialize)]
pub struct RecentShot {
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    /// Last written, ms since 1970.
    pub modified_ms: u64,
}

/// The newest screenshots (the Screenshots folder and its per-app
/// folders), newest first; the page may show them (asset scope).
#[tauri::command]
pub async fn recent_shots(app: AppHandle, state: State<'_, AppState>, limit: Option<usize>) -> Result<Vec<RecentShot>, String> {
    let dir = state.settings.read().screenshots_dir();
    let n = limit.unwrap_or(12).clamp(1, 60);
    let shots = tauri::async_runtime::spawn_blocking(move || {
        crate::tray_recent::newest(&[dir], n * 2)
            .into_iter()
            .filter(|p| crate::tray_recent::is_picture(p) && !is_marks_layer(p))
            .take(n)
            .filter_map(|p| {
                let m = std::fs::metadata(&p).ok()?;
                let modified_ms = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
                Some(RecentShot {
                    file_name: p.file_name()?.to_string_lossy().to_string(),
                    path: p.to_string_lossy().to_string(),
                    size_bytes: m.len(),
                    modified_ms,
                })
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| e.to_string())?;
    for s in &shots {
        crate::frames::allow_file(&app, &s.path);
    }
    Ok(shots)
}

/// Puts a PNG file on the clipboard as a picture (paste it in a chat, a
/// document or Paint), like a fresh snip. Other formats are drawn by the
/// page and sent with `viewer_copy_png` (the free build has no JPG decoder).
#[tauri::command]
pub async fn copy_picture_file(path: String) -> Result<(), String> {
    if crate::startup::test_offscreen() {
        return Err("Test copies never touch the clipboard.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(&path).map_err(|e| format!("Could not read the picture: {e}"))?;
        if !bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
            return Err("not a PNG".into());
        }
        imp::copy_png(&bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Opens the Screenshots folder.
#[tauri::command]
pub fn open_screenshots_folder(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = state.settings.read().screenshots_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

// ===========================================================================
//                        WINDOWS IMPLEMENTATION
// ===========================================================================

#[cfg(all(windows, not(feature = "headless-sim")))]
mod imp {
    use super::*;
    use windows::Win32::Foundation::{BOOL, HANDLE, HWND, LPARAM, POINT, RECT, TRUE};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows::Win32::System::Ole::CF_DIB;
    use windows::Win32::UI::WindowsAndMessaging::*;

    unsafe extern "system" fn add_monitor(_m: HMONITOR, _dc: HDC, r: *mut RECT, lparam: LPARAM) -> BOOL {
        let list = &mut *(lparam.0 as *mut Vec<MonRect>);
        let r = &*r;
        list.push(MonRect::new(r.left, r.top, r.right - r.left, r.bottom - r.top));
        TRUE
    }

    /// The screen under a desktop point, as a handle (0 = none).
    pub fn monitor_handle(x: i32, y: i32) -> isize {
        unsafe { MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST).0 as isize }
    }

    /// Every monitor on the desktop, physical pixels.
    pub fn monitors() -> Vec<MonRect> {
        let mut out: Vec<MonRect> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(add_monitor), LPARAM(&mut out as *mut _ as isize));
        }
        out
    }

    /// Grabs a desktop area (physical pixels) as a BMP file, with the
    /// windows on it.
    pub fn grab_area(a: MonRect) -> Result<Grab, String> {
        if a.w <= 0 || a.h <= 0 {
            return Err("empty monitor".into());
        }
        unsafe {
            let mut bmp = grab_into(a.x, a.y, a.w, a.h, BMP_HEAD)?;
            bmp[..BMP_HEAD].copy_from_slice(&bmp_header(a.w as u32, a.h as u32));
            let r = RECT { left: a.x, top: a.y, right: a.x + a.w, bottom: a.y + a.h };
            Ok(Grab { bmp, windows: list_windows(r), active: front_window(r), pointer: pointer_shot(a) })
        }
    }

    /// A desktop area as tightly packed BGRA.
    pub fn grab_bgra(a: MonRect) -> Result<Vec<u8>, String> {
        if a.w <= 0 || a.h <= 0 {
            return Err("empty monitor".into());
        }
        unsafe { grab(a.x, a.y, a.w, a.h) }
    }

    /// The screen area as a small PNG data URL, at most `max_w` wide.
    pub fn snapshot(x: i32, y: i32, w: u32, h: u32, max_w: u32) -> Result<String, String> {
        let bgra = unsafe { grab(x, y, w as i32, h as i32)? };
        let mut rgba = image::RgbaImage::new(w, h);
        for (i, px) in bgra.chunks_exact(4).enumerate() {
            rgba.as_mut()[i * 4..i * 4 + 4].copy_from_slice(&[px[2], px[1], px[0], 255]);
        }
        let small = if w > max_w {
            let nh = (h as f64 * max_w as f64 / w as f64).round().max(1.0) as u32;
            image::imageops::resize(&rgba, max_w, nh, image::imageops::FilterType::Triangle)
        } else {
            rgba
        };
        let mut png = Vec::new();
        image::ImageEncoder::write_image(
            image::codecs::png::PngEncoder::new(&mut png),
            small.as_raw(),
            small.width(),
            small.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|e| format!("png encode: {e}"))?;
        use base64::Engine;
        Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png)))
    }

    /// The screen area as a PNG data URL, quickly made (fast compression): a
    /// still for the zoom in Draw on screen. (No JPEG: that codec is not in the
    /// free app, which has to stay small.)
    pub fn grab_still(x: i32, y: i32, w: u32, h: u32) -> Result<String, String> {
        let bgra = unsafe { grab(x, y, w as i32, h as i32)? };
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        for px in bgra.chunks_exact(4) {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]);
        }
        let mut png = Vec::new();
        let enc = image::codecs::png::PngEncoder::new_with_quality(&mut png, image::codecs::png::CompressionType::Fast, image::codecs::png::FilterType::Sub);
        image::ImageEncoder::write_image(enc, &rgb, w, h, image::ExtendedColorType::Rgb8).map_err(|e| format!("png encode: {e}"))?;
        use base64::Engine;
        Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png)))
    }

    unsafe fn grab(x: i32, y: i32, w: i32, h: i32) -> Result<Vec<u8>, String> {
        grab_into(x, y, w, h, 0)
    }

    /// The pointer over area `a` right now, drawn on a patch of the screen
    /// under it (the patch is what the picture has there, plus the pointer).
    fn pointer_shot(a: MonRect) -> Option<PointerShot> {
        unsafe {
            let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
            GetCursorInfo(&mut ci).ok()?;
            if ci.flags.0 & CURSOR_SHOWING.0 == 0 || ci.hCursor.is_invalid() {
                return None;
            }
            let mut ii = ICONINFO::default();
            GetIconInfo(HICON(ci.hCursor.0), &mut ii).ok()?;
            // Its size: the colour bitmap, else the mask (twice as tall: AND and XOR).
            let mut bm = BITMAP::default();
            let src = if !ii.hbmColor.is_invalid() { ii.hbmColor } else { ii.hbmMask };
            let got = GetObjectW(src, std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _));
            let (cw, ch) = (bm.bmWidth, if ii.hbmColor.is_invalid() { bm.bmHeight / 2 } else { bm.bmHeight });
            let hot = (ii.xHotspot as i32, ii.yHotspot as i32);
            if !ii.hbmColor.is_invalid() {
                let _ = DeleteObject(ii.hbmColor);
            }
            if !ii.hbmMask.is_invalid() {
                let _ = DeleteObject(ii.hbmMask);
            }
            if got == 0 || cw <= 0 || ch <= 0 || cw > 256 || ch > 256 {
                return None;
            }
            // The patch on the desktop, kept inside the area.
            let (px, py) = (ci.ptScreenPos.x - hot.0, ci.ptScreenPos.y - hot.1);
            let x0 = px.max(a.x);
            let y0 = py.max(a.y);
            let x1 = (px + cw).min(a.x + a.w);
            let y1 = (py + ch).min(a.y + a.h);
            if x1 <= x0 || y1 <= y0 {
                return None;
            }
            let (w, h) = (x1 - x0, y1 - y0);
            let screen = GetDC(None);
            if screen.is_invalid() {
                return None;
            }
            let mem = CreateCompatibleDC(screen);
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, bmp);
            let blit = BitBlt(mem, 0, 0, w, h, screen, x0, y0, ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0));
            let drawn = DrawIconEx(mem, px - x0, py - y0, HICON(ci.hCursor.0), 0, 0, 0, None, DI_NORMAL);
            SelectObject(mem, old);
            let mut bi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut buf = vec![0u8; BMP_HEAD + (w * h * 4) as usize];
            let lines = GetDIBits(mem, bmp, 0, h as u32, Some(buf[BMP_HEAD..].as_mut_ptr() as *mut _), &mut bi, DIB_RGB_COLORS);
            let _ = DeleteObject(bmp);
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            if blit.is_err() || drawn.is_err() || lines == 0 {
                return None;
            }
            for px in buf[BMP_HEAD..].chunks_exact_mut(4) {
                px[3] = 255;
            }
            buf[..BMP_HEAD].copy_from_slice(&bmp_header(w as u32, h as u32));
            use base64::Engine;
            Some(PointerShot { x: x0 - a.x, y: y0 - a.y, w: w as u32, h: h as u32, image: format!("data:image/bmp;base64,{}", base64::engine::general_purpose::STANDARD.encode(&buf)) })
        }
    }

    /// The screen area as BGRA after `skip` free bytes (room for a file
    /// header), alpha set to opaque.
    unsafe fn grab_into(x: i32, y: i32, w: i32, h: i32, skip: usize) -> Result<Vec<u8>, String> {
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("GetDC failed".into());
        }
        let mem = CreateCompatibleDC(screen);
        let bmp = CreateCompatibleBitmap(screen, w, h);
        let old = SelectObject(mem, bmp);
        let blit = BitBlt(mem, 0, 0, w, h, screen, x, y, ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0));
        SelectObject(mem, old);

        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = vec![0u8; skip + (w * h * 4) as usize];
        let lines = GetDIBits(
            mem,
            bmp,
            0,
            h as u32,
            Some(buf[skip..].as_mut_ptr() as *mut _),
            &mut bi,
            DIB_RGB_COLORS,
        );
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        blit.map_err(|e| format!("BitBlt: {e}"))?;
        if lines == 0 {
            return Err("GetDIBits failed".into());
        }
        // GDI leaves the fourth byte 0; a picture shown as it is must be opaque.
        for px in buf[skip..].chunks_exact_mut(4) {
            px[3] = 255;
        }
        Ok(buf)
    }

    /// The window in front (not Lastshot's own), clipped to the area.
    unsafe fn front_window(mon: RECT) -> Option<WinRect> {
        let hwnd = GetForegroundWindow();
        if hwnd.is_invalid() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == std::process::id() {
            return None;
        }
        let mut r = RECT::default();
        if DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut r as *mut _ as *mut _, std::mem::size_of::<RECT>() as u32).is_err()
            && GetWindowRect(hwnd, &mut r).is_err()
        {
            return None;
        }
        let (left, top) = (r.left.max(mon.left), r.top.max(mon.top));
        let (right, bottom) = (r.right.min(mon.right), r.bottom.min(mon.bottom));
        if right - left < 8 || bottom - top < 8 {
            return None;
        }
        let len = GetWindowTextLengthW(hwnd).max(0) as usize;
        let mut title = vec![0u16; len + 1];
        let n = GetWindowTextW(hwnd, &mut title);
        Some(WinRect {
            x: left - mon.left,
            y: top - mon.top,
            w: right - left,
            h: bottom - top,
            title: String::from_utf16_lossy(&title[..n.max(0) as usize]),
        })
    }

    /// The scope's screens now (no picture): Draw on screen's hotkey.
    /// The scope's screens now. `game`: the screen a full-screen game
    /// fills ("auto" takes it).
    pub fn area_now(scope: &str, game: Option<MonRect>) -> Result<SnipArea, String> {
        let mut pt = POINT::default();
        unsafe { GetCursorPos(&mut pt).map_err(|e| e.to_string())? };
        let chosen = if scope == "auto" { game } else { chosen_monitor(scope) };
        snip_area(&monitors(), scope, (pt.x, pt.y), chosen).ok_or_else(|| "could not read the monitors".into())
    }

    unsafe extern "system" fn collect(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let list = &mut *(lparam.0 as *mut Vec<HWND>);
        list.push(hwnd);
        TRUE
    }

    /// Visible, titled, uncloaked top-level windows in the area, front-most
    /// first, clipped to it. The desktop itself (Progman / WorkerW, which
    /// spans every monitor) is left out: a click there takes that monitor.
    unsafe fn list_windows(mon: RECT) -> Vec<WinRect> {
        let mut hwnds: Vec<HWND> = Vec::new();
        let _ = EnumWindows(Some(collect), LPARAM(&mut hwnds as *mut _ as isize));
        let mut out = Vec::new();
        for hwnd in hwnds {
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                continue;
            }
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            if ex & WS_EX_TOOLWINDOW.0 != 0 {
                continue;
            }
            let mut class = [0u16; 32];
            let n = GetClassNameW(hwnd, &mut class);
            let class = String::from_utf16_lossy(&class[..n.max(0) as usize]);
            if class == "Progman" || class == "WorkerW" {
                continue;
            }
            let mut cloaked: u32 = 0;
            let _ = DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut _ as *mut _,
                std::mem::size_of::<u32>() as u32,
            );
            if cloaked != 0 {
                continue;
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                continue;
            }
            let mut title = vec![0u16; len as usize + 1];
            let n = GetWindowTextW(hwnd, &mut title);
            let title = String::from_utf16_lossy(&title[..n.max(0) as usize]);

            let mut r = RECT::default();
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut r as *mut _ as *mut _,
                std::mem::size_of::<RECT>() as u32,
            )
            .is_err()
                && GetWindowRect(hwnd, &mut r).is_err()
            {
                continue;
            }
            let left = r.left.max(mon.left);
            let top = r.top.max(mon.top);
            let right = r.right.min(mon.right);
            let bottom = r.bottom.min(mon.bottom);
            if right - left < 40 || bottom - top < 30 {
                continue;
            }
            out.push(WinRect {
                x: left - mon.left,
                y: top - mon.top,
                w: right - left,
                h: bottom - top,
                title,
            });
        }
        out
    }

    /// Puts a PNG on the clipboard twice: as the "PNG" format (kept with
    /// transparency, read by browsers, Discord, Office) and as a classic DIB
    /// (read by everything else, e.g. Paint).
    pub fn copy_png(png: &[u8]) -> Result<(), String> {
        copy_png_with(png, None)
    }

    /// Like `copy_png`, with the saved file's path as text next to the picture.
    pub fn copy_png_with(png: &[u8], path: Option<&str>) -> Result<(), String> {
        let img = image::load_from_memory_with_format(png, image::ImageFormat::Png)
            .map_err(|e| format!("png decode: {e}"))?
            .to_rgba8();
        let (w, h) = img.dimensions();

        let header = std::mem::size_of::<BITMAPINFOHEADER>();
        let mut dib = vec![0u8; header + w as usize * h as usize * 4];
        let bih = BITMAPINFOHEADER {
            biSize: header as u32,
            biWidth: w as i32,
            biHeight: h as i32, // bottom-up, the most compatible layout
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            biSizeImage: w * h * 4,
            ..Default::default()
        };
        unsafe {
            std::ptr::copy_nonoverlapping(
                &bih as *const _ as *const u8,
                dib.as_mut_ptr(),
                header,
            );
        }
        // The plain DIB has no alpha for most readers (Paint): a picture with see-through parts goes on white there,
        // never on black. Readers that take alpha get the V5 DIB (premultiplied) and the "PNG" format.
        let alpha = has_alpha(img.as_raw());
        dib[header..].copy_from_slice(&dib_rows(img.as_raw(), w as usize, h as usize, alpha));
        let v5 = alpha.then(|| dib_v5(img.as_raw(), w as usize, h as usize));

        unsafe {
            crate::commands::clipboard::open_with_retry().map_err(|e| {
                crate::errors::tagged("Windows did not let Lastshot put the picture on the clipboard (another app may be using it). Try again.", crate::errors::Kind::InUse, &e)
            })?;
            let r = (|| -> Result<(), String> {
                EmptyClipboard().map_err(|e| format!("EmptyClipboard: {e}"))?;
                put(CF_DIB.0 as u32, &dib)?;
                if let Some(v5) = &v5 {
                    put(17 /* CF_DIBV5 */, v5)?;
                }
                let png_fmt = RegisterClipboardFormatW(windows::core::w!("PNG"));
                if png_fmt != 0 {
                    put(png_fmt, png)?;
                }
                if let Some(p) = path {
                    let mut wide: Vec<u16> = p.encode_utf16().collect();
                    wide.push(0);
                    let bytes = std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2);
                    put(13 /* CF_UNICODETEXT */, bytes)?;
                }
                Ok(())
            })();
            let _ = CloseClipboard();
            r
        }
    }

    /// Puts text on the clipboard (CF_UNICODETEXT).
    pub fn copy_text(text: &str) -> Result<(), String> {
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        wide.push(0);
        let bytes = unsafe { std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2) };
        unsafe {
            OpenClipboard(None).map_err(|e| format!("OpenClipboard: {e}"))?;
            let r = (|| -> Result<(), String> {
                EmptyClipboard().map_err(|e| format!("EmptyClipboard: {e}"))?;
                put(13 /* CF_UNICODETEXT */, bytes)
            })();
            let _ = CloseClipboard();
            r
        }
    }

    unsafe fn put(format: u32, data: &[u8]) -> Result<(), String> {
        let hmem = GlobalAlloc(GMEM_MOVEABLE, data.len()).map_err(|e| format!("GlobalAlloc: {e}"))?;
        let ptr = GlobalLock(hmem);
        if ptr.is_null() {
            let _ = windows::Win32::Foundation::GlobalFree(hmem);
            return Err("GlobalLock returned null".into());
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
        let _ = GlobalUnlock(hmem);
        // The clipboard owns the memory once it accepts it; if not, it is ours to free.
        if let Err(e) = SetClipboardData(format, HANDLE(hmem.0)) {
            let _ = windows::Win32::Foundation::GlobalFree(hmem);
            return Err(format!("SetClipboardData: {e}"));
        }
        Ok(())
    }
}

#[cfg(any(not(windows), feature = "headless-sim"))]
mod imp {
    use super::*;
    pub fn grab_area(_a: MonRect) -> Result<Grab, String> {
        Err("snipping requires Windows".into())
    }
    pub fn grab_bgra(_a: MonRect) -> Result<Vec<u8>, String> {
        Err("snipping requires Windows".into())
    }
    pub fn snapshot(_x: i32, _y: i32, _w: u32, _h: u32, _max_w: u32) -> Result<String, String> {
        Err("requires Windows".into())
    }
    pub fn grab_still(_x: i32, _y: i32, _w: u32, _h: u32) -> Result<String, String> {
        Err("requires Windows".into())
    }
    pub fn copy_png(_png: &[u8]) -> Result<(), String> {
        Err("snipping requires Windows".into())
    }
    pub fn copy_png_with(_png: &[u8], _path: Option<&str>) -> Result<(), String> {
        Err("snipping requires Windows".into())
    }
    pub fn copy_text(_text: &str) -> Result<(), String> {
        Err("snipping requires Windows".into())
    }
    pub fn area_now(_scope: &str, _game: Option<MonRect>) -> Result<SnipArea, String> {
        Err("snipping requires Windows".into())
    }
    pub fn monitor_handle(_x: i32, _y: i32) -> isize {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_see_through_picture_never_goes_black_on_the_clipboard() {
        // One transparent black pixel (a canvas PNG stores 0,0,0), one half-see-through black, one opaque red.
        let rgba = [0, 0, 0, 0, 0, 0, 0, 128, 255, 0, 0, 255];
        assert!(has_alpha(&rgba));
        assert!(!has_alpha(&[1, 2, 3, 255]));
        // Plain DIB: BGRA on white; transparent = white, half = mid grey, opaque kept.
        let plain = dib_rows(&rgba, 3, 1, true);
        assert_eq!(&plain[0..4], &[255, 255, 255, 255]);
        assert_eq!(plain[4], 127);
        assert_eq!(plain[11], 255);
        assert_eq!(&plain[8..11], &[0, 0, 255]);
        // V5: header says 124 / BITFIELDS, pixels premultiplied (transparent stays 0 alpha).
        let v5 = dib_v5(&rgba, 3, 1);
        assert_eq!(u32::from_le_bytes(v5[0..4].try_into().unwrap()), 124);
        assert_eq!(u32::from_le_bytes(v5[16..20].try_into().unwrap()), 3);
        assert_eq!(&v5[124..128], &[0, 0, 0, 0]);
        assert_eq!(&v5[132..136], &[0, 0, 255, 255]);
        // Rows go bottom-up.
        let two = dib_rows(&[1, 2, 3, 255, 4, 5, 6, 255], 1, 2, false);
        assert_eq!(&two[0..4], &[6, 5, 4, 255]);
    }

    #[test]
    fn the_bars_key_sets_every_bar_to_one_state() {
        // The first bar on screen decides; hidden bars (None) never do.
        assert_eq!(bars_target(None, Some(true), Some(false)), Some(false));
        assert_eq!(bars_target(Some(false), Some(true), None), Some(true));
        assert_eq!(bars_target(None, None, Some(false)), Some(true));
        assert_eq!(bars_target(None, None, None), None);
    }

    #[test]
    fn a_marks_layer_is_not_a_screenshot_of_its_own() {
        assert!(is_marks_layer(std::path::Path::new("C:\\Shots\\Game 2026 (marks).png")));
        assert!(is_marks_layer(std::path::Path::new("C:\\Shots\\Game 2026 (marks) (2).png")));
        assert!(!is_marks_layer(std::path::Path::new("C:\\Shots\\Game 2026.png")));
    }

    #[test]
    fn the_hidden_hub_rehearses_only_around_a_game() {
        let s = Duration::from_secs;
        // No game: never (nothing runs while the PC is idle).
        assert!(!warm_due(false, false, None));
        assert!(!warm_due(false, true, Some(s(3600))));
        // A game came to the front: at once, unless the hub was touched in the last minute.
        assert!(warm_due(true, false, None));
        assert!(warm_due(true, false, Some(s(61))));
        assert!(!warm_due(true, false, Some(s(30))));
        // While it stays: every 4 minutes.
        assert!(!warm_due(true, true, Some(s(200))));
        assert!(warm_due(true, true, Some(s(241))));
        assert!(warm_due(true, true, None));
    }

    #[test]
    fn a_finished_picture_says_what_happened_in_words() {
        let d = |p: Option<&str>, c: bool| SnipDone { path: p.map(String::from), copied: c, ..Default::default() };
        assert_eq!(done_text(&d(None, true)).unwrap().0, "Screenshot copied");
        let (t, b) = done_text(&d(Some("C:\\Shots\\a.png"), true)).unwrap();
        assert_eq!(t, "Screenshot copied and saved");
        assert!(b.contains("a.png") && !b.contains("Shots"));
        assert_eq!(done_text(&d(Some("C:\\Shots\\a.png"), false)).unwrap(), ("Screenshot saved".into(), "a.png".into()));
        assert!(done_text(&d(None, false)).is_none());
        let text = SnipDone { title: Some("Copied the text".into()), copied: true, ..Default::default() };
        assert_eq!(done_text(&text).unwrap().1, "Paste it with Ctrl+V.");
    }

    #[test]
    fn the_foreground_goes_back_only_after_a_window_click_and_never_on_a_fresh_alt() {
        // Closed through the hub's own window, no Alt: a leak, given back.
        assert!(leak_rule(true, false, false));
        // Closed with the hub key Alt+S, Alt still held: still a leak.
        assert!(leak_rule(true, true, true));
        // Alt pressed after the close (Alt+Tab to Lastshot): on purpose.
        assert!(!leak_rule(true, false, true));
        // Closed with the hook on (a click never touched the foreground): never bounced.
        assert!(!leak_rule(false, false, false));
    }

    #[test]
    fn the_picture_is_a_top_down_bmp_with_the_pixels_as_grabbed() {
        let h = bmp_header(3, 2);
        assert_eq!(&h[0..2], b"BM");
        assert_eq!(u32::from_le_bytes(h[2..6].try_into().unwrap()), 54 + 3 * 2 * 4);
        assert_eq!(u32::from_le_bytes(h[10..14].try_into().unwrap()), 54);
        assert_eq!(i32::from_le_bytes(h[18..22].try_into().unwrap()), 3);
        // Negative height: rows top to bottom, as GDI hands them over.
        assert_eq!(i32::from_le_bytes(h[22..26].try_into().unwrap()), -2);
        assert_eq!(u16::from_le_bytes(h[28..30].try_into().unwrap()), 32);
        assert_eq!(u32::from_le_bytes(h[30..34].try_into().unwrap()), 0);
        // Text and QR reading get RGB back.
        let mut bmp = h.to_vec();
        bmp.extend_from_slice(&[1, 2, 3, 255, 4, 5, 6, 255]);
        assert_eq!(rgb_of(&bmp), vec![3, 2, 1, 6, 5, 4]);
    }

    #[test]
    fn the_bar_lengths_match_the_page() {
        assert_eq!(bar_lengths(60), vec![Some(15), Some(30), None]);
        assert_eq!(bar_lengths(120), vec![Some(15), Some(30), Some(60), None]);
        assert_eq!(bar_lengths(600), vec![Some(30), Some(60), Some(120), Some(300), None]);
        assert_eq!(bar_lengths(10), vec![None]);
    }

    #[test]
    fn the_bar_never_takes_a_plain_key() {
        assert_eq!(bar_mods("Ctrl+Alt+S"), "Ctrl+Alt");
        assert_eq!(bar_mods("Alt+S"), "Alt");
        assert_eq!(bar_mods("Ctrl+Shift+F9"), "Ctrl+Shift");
        assert_eq!(bar_mods("F9"), "Ctrl+Alt");
        assert_eq!(bar_mods("Shift+S"), "Ctrl+Alt");
    }

    #[test]
    fn a_black_grab_is_seen_as_black() {
        assert!(looks_black(&[0u8; 4 * 1000]));
        assert!(looks_black(&[]));
        let mut px = vec![0u8; 4 * 1000];
        px[4 * 500 + 1] = 200;
        // Sampled every pixel at this size: one lit pixel is a picture.
        assert!(!looks_black(&px));
    }

    #[test]
    fn the_quick_bar_sits_top_centre_or_where_it_was_left() {
        let s = MonRect::new(1920, 0, 2560, 1440);
        // Top centre, 16 px down, at 100 % and at 150 %.
        assert_eq!(bar_place(s, 1.0, None), (1920 + 1280 - 360, 16, 720, 58));
        assert_eq!(bar_place(s, 1.5, None), (1920 + 1280 - 540, 24, 1080, 87));
        // Where the user left it, kept on the screen.
        assert_eq!(bar_place(s, 1.0, Some([0.25, 0.5])), (1920 + 640 - 360, 720, 720, 58));
        assert_eq!(bar_place(s, 1.0, Some([1.0, 1.0])), (1920 + 2560 - 720, 1440 - 58, 720, 58));
        // A screen smaller than the bar.
        assert_eq!(bar_place(MonRect::new(0, 0, 400, 40), 1.0, None).2, 400);
    }

    #[test]
    fn the_test_desktop_grab_is_opaque_and_sized() {
        let a = MonRect::new(0, 0, 40, 30);
        let g = test_grab(a).unwrap();
        assert_eq!(g.bmp.len(), BMP_HEAD + 40 * 30 * 4);
        assert!(g.bmp[BMP_HEAD..].chunks_exact(4).all(|p| p[3] == 255));
    }

    #[test]
    fn an_exclusive_game_opens_live_only_with_its_input_behind_a_check() {
        use Verdict::*;
        let s = |secs: u64| Duration::from_secs(secs);
        // Never checked: live at once, its input waits for the check.
        assert_eq!(open_plan(None, true), (false, true));
        // Seen a moment ago: live, no check (the keys-only hub that just
        // gave way, two presses in a row), from a reopen too.
        assert_eq!(open_plan(Some((Seen, s(1))), true), (false, false));
        assert_eq!(open_plan(Some((Seen, s(1))), false), (false, false));
        // Seen a while ago: live, checked again before it takes a click.
        assert_eq!(open_plan(Some((Seen, s(60))), true), (false, true));
        // Not seen lately: on its keys, no marker over the game on every
        // press; checked again after 30 s.
        assert_eq!(open_plan(Some((NotSeen, s(1))), true), (true, false));
        assert_eq!(open_plan(Some((NotSeen, s(29))), true), (true, false));
        assert_eq!(open_plan(Some((NotSeen, s(31))), true), (true, true));
        // No sure answer (a still scene, a failed check): keys this time,
        // checked again after a few seconds.
        assert_eq!(open_plan(Some((Unsure, s(1))), true), (true, false));
        assert_eq!(open_plan(Some((Unsure, s(6))), true), (true, true));
        // No check allowed (the heartbeat's reopen, the reopen after "not
        // seen"): keys only unless seen a moment ago; an old "seen" proves
        // nothing (the game may have gone exclusive since).
        assert_eq!(open_plan(None, false), (true, false));
        assert_eq!(open_plan(Some((NotSeen, s(1))), false), (true, false));
        assert_eq!(open_plan(Some((Seen, s(3))), false), (true, false));
        assert_eq!(open_plan(Some((Seen, s(600))), false), (true, false));
    }

    #[test]
    fn a_check_counts_only_while_the_game_is_described_as_it_was() {
        use crate::frames::{Front, FullKind};
        let f = |hwnd: isize, kind: Option<FullKind>, quns: i32| Front { hwnd, monitor: (0, 0, 1920, 1080), kind, what: String::new(), quns };
        let c = SeenCheck { screen: (0, 0, 1920, 1080), game: 7, kind: Some(FullKind::Exclusive), quns: 3, verdict: Verdict::Seen, at: Instant::now() };
        assert!(check_matches(&c, &f(7, Some(FullKind::Exclusive), 3)));
        // Alt+Enter to borderless, another QUNS, another window, another
        // screen: the check says nothing about it.
        assert!(!check_matches(&c, &f(7, Some(FullKind::Borderless), 3)));
        assert!(!check_matches(&c, &f(7, Some(FullKind::Exclusive), 1)));
        assert!(!check_matches(&c, &f(8, Some(FullKind::Exclusive), 3)));
        let mut other = f(7, Some(FullKind::Exclusive), 3);
        other.monitor = (1920, 0, 3840, 1080);
        assert!(!check_matches(&c, &other));
        // What a check's answer is kept as: only a marker seen is "seen"; a
        // still scene or a failed check is no sure answer.
        use crate::screen_probe::Seen as S;
        assert_eq!(verdict_of(&S::Yes { ms: 20, frames: 1 }), Verdict::Seen);
        assert_eq!(verdict_of(&S::No { ms: 120, frames: 4 }), Verdict::NotSeen);
        assert_eq!(verdict_of(&S::NoFrame { ms: 250 }), Verdict::Unsure);
        assert_eq!(verdict_of(&S::Failed("format 10".into())), Verdict::Unsure);
    }

    #[test]
    fn the_blind_hub_says_its_real_keys() {
        let keys = |lens: Vec<Option<u32>>, shot: bool| BarKeys {
            mods: "Ctrl+Alt".into(),
            lengths: lens.into_iter().enumerate().map(|(i, s)| BarLen { seconds: s, key: (i + 1).to_string() }).collect(),
            shot: shot.then(|| "P".to_string()),
            close: "Ctrl+Alt+S".into(),
            record: None,
            kind: String::new(),
            recording: false,
            missing: Vec::new(),
            wheel: false,
            focus: false,
        };
        assert_eq!(
            blind_keys_words(&keys(vec![Some(15), Some(30), Some(60), None], true)),
            "Ctrl+Alt+1 to 4 save a clip (15 s, 30 s, 1 min, all of it), Ctrl+Alt+P takes a screenshot"
        );
        assert_eq!(blind_keys_words(&keys(vec![None], false)), "Ctrl+Alt+1 saves a clip (all of it)");
        // Replay off: only the screenshot.
        assert_eq!(blind_keys_words(&keys(vec![], true)), "Ctrl+Alt+P takes a screenshot");
        assert!(blind_keys_words(&keys(vec![], false)).contains("could not be set"));
    }

    #[test]
    fn what_happened_over_the_game_is_told_once_it_lets_go() {
        // The keys-only hub still up, or the game still holding the screen:
        // Windows would drop the notification unseen, so it waits.
        assert!(!tell_now(true, false, false));
        assert!(!tell_now(false, true, false));
        // Left (or the game is gone): now.
        assert!(tell_now(false, false, false));
        assert!(tell_now(false, true, true));
        let lines = vec!["Saved the last 30 s to Clips".to_string()];
        // The first time for this game: why, the keys, how to see the hub.
        let (t, b) = tell_text("Aimbeast", Some("Ctrl+Alt+P takes a screenshot"), true, &lines).unwrap();
        assert_eq!(t, "The hub can't show over Aimbeast");
        assert!(b.contains("exclusive full screen") && b.contains("Ctrl+Alt+P") && b.contains("borderless") && b.ends_with("Saved the last 30 s to Clips"));
        // After that: only what was done, and nothing when nothing was.
        assert_eq!(tell_text("Aimbeast", Some("k"), false, &lines), Some(("While you played Aimbeast".into(), lines[0].clone())));
        assert_eq!(tell_text("Aimbeast", Some("k"), false, &[]), None);
        assert_eq!(tell_text("Aimbeast", None, true, &[]), None);
    }
}
