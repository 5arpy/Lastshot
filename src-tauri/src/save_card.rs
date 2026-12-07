//! The save notice: every save, mark and failure says so where the user is
//! looking (NOTES misc 2026-12-01: "small notif on screen when clip is saved.
//! must work in fullscreen too"; 2026-12-02: "maybe at least a small notif in
//! bottom right thats compact and a bit transparent? also saying how many ms
//! it took to save is pretty useless").
//!
//! ONE mechanism for every event (`notify`): replay saves, recordings,
//! screenshots, exports, autosaves, marks, deletes, progress, storage
//! warnings and failures. Each event kind has its words, its per-kind switch
//! and the same card; a guard test lists every kind.
//!
//! The card is a small native window in a corner of a screen, drawn by us,
//! not a Windows notification:
//! - never takes the focus (no-activate, shown without activation), click-
//!   through, never in Alt+Tab;
//! - left out of every capture, so it is never filmed into the next clip (a
//!   Windows notification is: it is drawn by Windows, not by our window);
//! - compact (300 x 52 at 100 %), a bit see-through (80 % by default), about
//!   two seconds, fading; a new card replaces the one showing, and several of
//!   the same kind in a row are counted ("3 clips saved");
//! - inside the screen's work area, so never under the taskbar.
//!
//! **Over a full-screen game** (user, 2026-12-04: "DIDNT I CLEARLY SAY
//! BEFORE TO HAVE A SMALL LOW OPACITY NOTIF EVEN IN FULLSCREEN GAMES IN
//! BOTTOM RIGHT WHEN CLIPPING"; the 2026-12-02 default sent it to the other
//! screen instead, and he saw it there):
//! - "auto" (default; "always" is the same, the old name): the card goes on
//!   **the game's own screen** (the screen of the window in front), in the
//!   picked corner, over windowed and borderless full-screen games alike.
//!   True exclusive full screen composes nothing of ours (Windows shows no
//!   window over it, and drawing into the game would need a hook or an
//!   injected DLL, which Lastshot never uses): there the card goes to a free
//!   other screen, else the chime, the tray dot and "Saved while you played".
//!   Any other full-screen case is checked after drawing (`confirm_seen`):
//!   a card not seen is held for the summary too.
//! - "elsewhere": never over a full-screen game (the 2026-12-02 rule: the
//!   other screen, else the chime and the summary).
//! - "off": no card (the chime, the summary and failures stay).
//!
//! **What the card costs the game (latency is the top rule).** A borderless
//! flip-model game normally runs in independent flip (its frames go straight
//! to the screen, no DWM copy). Any window of another process over it means
//! DWM has something to compose on that screen. Windows then does one of
//! two things:
//! - GPUs with multiplane overlay (MPO: Intel Gen 9+, AMD RDNA, NVIDIA RTX on
//!   current drivers, unless MPO was turned off) put the game's swap chain
//!   on its own hardware plane and blend our small layered window above it
//!   in the display engine: PresentMon reports "Hardware Composed:
//!   Independent Flip", with the same latency as independent flip;
//! - without a free plane the game drops to "Composed: Flip" while the card
//!   is on screen (about one refresh of added latency, no tearing), and goes
//!   back to independent flip within a frame or two after it.
//! So the card is kept as cheap as possible for that case: small (300 x 52
//! at 100 %), click-through (WS_EX_TRANSPARENT, HTTRANSPARENT), never
//! activated (WS_EX_NOACTIVATE, SW_SHOWNOACTIVATE, MA_NOACTIVATE: the game
//! keeps the focus and every key), a tool window (no taskbar, no Alt+Tab),
//! topmost, and **destroyed** when it has faded (an invisible window left up
//! would keep the game composed). About 2.5 s in all with the default time.
//! "Never over a full-screen game" is the choice for a GPU without MPO.
//!
//! A failure is never silent: its own lower sound (even with the chime off),
//! the red card where it can be seen (even with the card off), and a Windows
//! notification when it could not be seen.
//!
//! The window lives on the main thread (the one with the message loop).

use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

/// What the card says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Saved, nothing wrong.
    Ok,
    /// Saved, but the clip checked itself and found a problem.
    Warn,
    /// Not saved.
    Err,
    /// News on the way to a save ("Saving in 10 s"), a mark.
    Info,
    /// Work going on ("Finishing recording..."): stays until the result
    /// replaces it (60 s at most).
    Busy,
}

impl Kind {
    /// How long the card stays at full strength, ms (fades come on top),
    /// for a time setting of `seconds`: a problem stays longer, to be read.
    pub fn hold_ms(self, seconds: f32) -> u32 {
        let base = (seconds.clamp(1.0, 10.0) * 1000.0) as u32;
        match self {
            Kind::Ok | Kind::Info => base,
            Kind::Warn => base.max(3600),
            Kind::Err => base.max(5200),
            Kind::Busy => 60_000,
        }
    }
    /// Accent colour, 0x00BBGGRR: green only for ok, amber warn, red only
    /// for a failure.
    fn accent(self) -> u32 {
        match self {
            Kind::Ok => 0x0050_B93F,   // #3FB950
            Kind::Warn => 0x0022_99D2, // #D29922
            Kind::Err => 0x0049_51F8,  // #F85149
            Kind::Info | Kind::Busy => 0x00FF_A658, // #58A6FF
        }
    }
    fn glyph(self) -> &'static str {
        match self {
            Kind::Ok => "\u{2713}",
            Kind::Warn => "!",
            Kind::Err => "\u{2715}",
            Kind::Info => "i",
            Kind::Busy => "\u{2026}",
        }
    }
}

/// Every kind of event the notice tells. One list: the guard test walks it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    /// A replay clip (key, tray, hub, quick bar, delayed save).
    Clip,
    /// A screen recording finished.
    Recording,
    /// Saved by itself as a game closed.
    Autosave,
    /// A screenshot or snip saved or copied (text, a colour).
    Screenshot,
    /// An export of the editor finished.
    Export,
    /// A mark, or a mark taken back.
    Mark,
    /// The last save went to the Recycle Bin, or came back.
    Deleted,
    /// Work going on ("Saving in 10 s", "Finishing recording...").
    Progress,
    /// Something was not saved.
    Failure,
    /// The drive is nearly full, the size limit cleared old clips.
    Storage,
}

impl Event {
    pub const ALL: [Event; 10] = [
        Event::Clip,
        Event::Recording,
        Event::Autosave,
        Event::Screenshot,
        Event::Export,
        Event::Mark,
        Event::Deleted,
        Event::Progress,
        Event::Failure,
        Event::Storage,
    ];

    /// The per-kind switch in Settings that turns its card off ("clip",
    /// "recording", "screenshot", "mark"). None: follows the card setting
    /// alone (failures even ignore that).
    pub fn switch(self) -> Option<&'static str> {
        match self {
            Event::Clip | Event::Autosave | Event::Export => Some("clip"),
            Event::Recording => Some("recording"),
            Event::Screenshot => Some("screenshot"),
            Event::Mark => Some("mark"),
            Event::Deleted | Event::Progress | Event::Failure | Event::Storage => None,
        }
    }

    /// It made a file: kept for "Saved while you played" when no card can
    /// show, and said by a Windows notification when the card is off.
    pub fn made_file(self) -> bool {
        matches!(self, Event::Clip | Event::Recording | Event::Autosave | Event::Screenshot | Event::Export)
    }

    /// How several in a row are counted: "3 clips saved".
    pub fn plural(self) -> &'static str {
        match self {
            Event::Clip | Event::Autosave => "clips saved",
            Event::Recording => "recordings saved",
            Event::Screenshot => "screenshots saved",
            Event::Export => "exports done",
            Event::Mark => "marks",
            Event::Deleted => "deleted",
            Event::Progress | Event::Failure | Event::Storage => "",
        }
    }

    /// The save sound plays for it (the "Sound when a clip is saved" setting).
    fn chimes(self) -> bool {
        matches!(self, Event::Clip | Event::Recording | Event::Autosave | Event::Export)
    }
}

#[derive(Debug, Clone)]
struct Card {
    kind: Kind,
    title: String,
    detail: String,
}

static CARD: Mutex<Option<Card>> = Mutex::new(None);
static WIN: AtomicIsize = AtomicIsize::new(0);

/// Width and the two heights at 100 % scaling, normal size: one line of
/// title, one of detail (a failure may wrap to two).
pub const W: i32 = 300;
pub const H_ONE: i32 = 52;
pub const H_TWO: i32 = 72;
/// Distance from the work area's edges at 100 %.
const MARGIN: i32 = 20;

/// Where the card goes in `area` (left, top, right, bottom: the screen's
/// work area, so never under the taskbar) for a corner setting; an unknown
/// value is the bottom right.
pub fn place(corner: &str, area: (i32, i32, i32, i32), w: i32, h: i32, margin: i32) -> (i32, i32) {
    let (l, t, r, b) = area;
    let left = l + margin;
    let right = r - w - margin;
    let mid = l + (r - l - w) / 2;
    let top = t + margin;
    let bottom = b - h - margin;
    let (x, y) = match corner {
        "top-left" => (left, top),
        "top-middle" => (mid, top),
        "top-right" => (right, top),
        "bottom-left" => (left, bottom),
        "bottom-middle" => (mid, bottom),
        _ => (right, bottom),
    };
    // A card wider than a tiny screen still starts inside it.
    (x.max(l).min((r - w).max(l)), y.max(t).min((b - h).max(t)))
}

/// The size setting as a factor.
pub fn size_factor(size: &str) -> f64 {
    match size {
        "small" => 0.85,
        "large" => 1.3,
        _ => 1.0,
    }
}

/// The opacity setting (percent) as the window's alpha: 30-100 %.
pub fn alpha_of(percent: u32) -> u8 {
    ((percent.clamp(30, 100) * 255 + 50) / 100) as u8
}

/// Where a card goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Where {
    /// On this screen (left, top, right, bottom).
    On((i32, i32, i32, i32)),
    /// Nowhere now: a full-screen game holds the only screen ("auto"), or
    /// the card is off.
    Nowhere,
}

/// The setting's choice: `front` is the screen the user is on (the game's),
/// whether a full-screen app covers it and whether that app holds it in
/// exclusive full screen; `free_other` a screen with no full-screen app on
/// it, if there is one.
pub fn decide(mode: &str, front: (i32, i32, i32, i32), front_covered: bool, front_exclusive: bool, free_other: Option<(i32, i32, i32, i32)>) -> Where {
    match mode {
        "off" => Where::Nowhere,
        // Never over a full-screen game: the other screen, else nowhere.
        "elsewhere" if front_covered => free_other.map_or(Where::Nowhere, Where::On),
        "elsewhere" => Where::On(front),
        // Automatic (and the old "always"): on the game's own screen.
        // Exclusive full screen shows no window: the other screen instead.
        _ if front_covered && front_exclusive => free_other.map_or(Where::Nowhere, Where::On),
        _ => Where::On(front),
    }
}

/// What a notice does, given everything about the moment. Pure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// Lastshot's own window (or the hub) is in front and says it itself.
    InApp,
    /// The card, where `decide` put it.
    Card,
    /// Kept for "Saved while you played" (a game holds the only screen, or
    /// this game is set to never get the card).
    Hold,
    /// A Windows notification (the card is off for it, or could not show).
    Notify,
    /// Nothing more than the sound.
    Quiet,
}

/// The notice's rule: `mode` the card setting, `switched_off` this kind's
/// own switch, `in_app` Lastshot or the hub in front, `never_game` the game
/// in front is set to "never show over this game", `can_draw` the card has
/// a screen (see `decide`).
pub fn route(ev: Event, mode: &str, switched_off: bool, in_app: bool, never_game: bool, can_draw: bool) -> Route {
    if in_app {
        return Route::InApp;
    }
    if ev == Event::Failure {
        // Never silent: the card where it can be seen, whatever the setting.
        return if can_draw && !never_game { Route::Card } else { Route::Notify };
    }
    if mode == "off" || switched_off {
        return if ev.made_file() || ev == Event::Storage { Route::Notify } else { Route::Quiet };
    }
    if never_game || !can_draw {
        return if ev.made_file() {
            Route::Hold
        } else if ev == Event::Storage {
            Route::Notify
        } else {
            Route::Quiet
        };
    }
    Route::Card
}

/// A length in the card's words: "45 s", "1:00", "1:02:03".
pub fn length_words(seconds: f32) -> String {
    let s = seconds.max(0.0).round() as u64;
    if s < 60 {
        format!("{s} s")
    } else if s < 3600 {
        format!("{}:{:02}", s / 60, s % 60)
    } else {
        format!("{}:{:02}:{:02}", s / 3600, (s / 60) % 60, s % 60)
    }
}

/// The card's words for a saved clip.
pub fn saved_words(triggered_by: &str, length: Option<&str>, seconds: f32, game: Option<&str>, file_name: &str, warning: Option<&str>) -> (Kind, String, String) {
    let len = length_words(seconds);
    let what = if triggered_by == "recording" { "Recording" } else { "Clip" };
    let title = match (triggered_by, length) {
        ("autosave", _) => format!("Saved as the game closed \u{00b7} {len}"),
        (_, Some(l)) => format!("Saved {l} \u{00b7} {len}"),
        _ => format!("{what} saved \u{00b7} {len}"),
    };
    let place = game.filter(|g| !g.trim().is_empty() && *g != "Desktop").map(str::to_string).unwrap_or_else(|| file_name.to_string());
    match warning {
        Some(w) => (Kind::Warn, format!("{what} saved, check it \u{00b7} {len}"), w.to_string()),
        None => (Kind::Ok, title, place),
    }
}

/// A failure's words: the title names the kind (from the error's tag line,
/// see errors.rs) and the detail is the plain sentence, never the raw tag.
pub fn failure_words(title: &str, detail: &str) -> (String, String) {
    let tag = detail.lines().find_map(|l| l.trim().strip_prefix('[').and_then(|r| r.split(']').next())).unwrap_or("");
    let lower = detail.to_ascii_lowercase();
    let plain = crate::errors::plain(detail);
    let named = match tag {
        "disk-full" => Some("Not saved: the drive is full"),
        "missing" | "drive-gone" | "share-offline" => Some("Not saved: the folder is not there"),
        "access-denied" | "read-only" => Some("Not saved: the folder is protected"),
        "encoder" | "gpu" => Some("Not saved: the encoder stopped"),
        _ if lower.contains("disk full") || lower.contains("not enough space") => Some("Not saved: the drive is full"),
        _ => None,
    };
    let detail = match (tag, named) {
        ("disk-full", _) | ("", Some(_)) if !plain.to_ascii_lowercase().contains("free up") => format!("{plain} Free up space, or change the clip folder in Settings."),
        ("missing" | "drive-gone" | "share-offline", _) => format!("{plain} Change the clip folder in Settings, or plug the drive back in."),
        _ => plain.to_string(),
    };
    (named.map(str::to_string).unwrap_or_else(|| title.to_string()), detail.trim().to_string())
}

/// The game is on the "never show over this game" list: matched by its name
/// or exe, any case, with or without ".exe".
pub fn game_listed(list: &[String], candidates: &[&str]) -> bool {
    let norm = |s: &str| {
        let s = s.trim().to_lowercase();
        s.strip_suffix(".exe").map(str::to_string).unwrap_or(s)
    };
    let names: Vec<String> = candidates.iter().map(|c| norm(c)).filter(|c| !c.is_empty()).collect();
    list.iter().map(|g| norm(g)).filter(|g| !g.is_empty()).any(|g| names.iter().any(|n| *n == g))
}

/// Several cards of one kind in a row: the title says how many.
pub fn counted_title(ev: Event, n: u32, title: &str) -> String {
    if n < 2 || ev.plural().is_empty() {
        return title.to_string();
    }
    match ev {
        Event::Mark => format!("{n} marks"),
        _ => format!("{n} {}", ev.plural()),
    }
}

struct Prefs {
    mode: String,
    corner: String,
    size: String,
    seconds: f32,
    opacity: u32,
    chime: bool,
    off: Vec<String>,
    never: Vec<String>,
}

fn prefs(app: &AppHandle) -> Prefs {
    app.try_state::<crate::commands::AppState>()
        .map(|s| {
            let s = s.settings.read();
            Prefs {
                mode: s.save_card.clone(),
                corner: s.save_card_corner.clone(),
                size: s.save_card_size.clone(),
                seconds: s.save_card_seconds,
                opacity: s.save_card_opacity,
                chime: s.play_save_sound,
                off: s.save_card_off.clone(),
                never: s.save_card_never_games.clone(),
            }
        })
        .unwrap_or_else(|| Prefs {
            mode: "auto".into(),
            corner: "bottom-right".into(),
            size: "normal".into(),
            seconds: 2.0,
            opacity: 80,
            chime: true,
            off: Vec::new(),
            never: Vec::new(),
        })
}

/// The main window is the one in front: its own toast says it.
fn main_in_front(app: &AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| w.is_focused().unwrap_or(false))
}

/// Lastshot's window or the hub/snip layer is in front: they say it themselves.
/// For an export, any Lastshot window in front (a popped-out editor says it).
fn in_app(app: &AppHandle, ev: Event) -> bool {
    main_in_front(app) || crate::snip::frozen() || (ev == Event::Export && app.webview_windows().values().any(|w| w.is_focused().unwrap_or(false)))
}

/// The game in front is on the "never over this game" list. `game` is the
/// clip's own game name when known.
fn never_here(list: &[String], game: Option<&str>) -> bool {
    if list.is_empty() {
        return false;
    }
    let fg = crate::foreground::get_foreground_game();
    let (exe, title) = fg.as_ref().map(|g| (g.exe.as_str(), g.title.as_str())).unwrap_or(("", ""));
    game_listed(list, &[game.unwrap_or(""), exe, title])
}

/// What a notice did.
#[derive(Debug, Clone, Copy, Default)]
pub struct Told {
    /// The chime was played here (the window plays none then).
    pub chimed: bool,
    /// The card went up, or the save is held for "While you played": either
    /// way no "Clip saved" Windows notification is needed now.
    pub card: bool,
}

/// The one way every event is told. `path`: the file it made (the last save
/// for the in-game keys, the notification's click); `game`: its game when
/// known (for "never over this game").
pub fn notify(app: &AppHandle, ev: Event, kind: Kind, title: &str, detail: &str, path: Option<&str>, game: Option<&str>) -> Told {
    let p = prefs(app);
    let mut chimed = false;
    if ev == Event::Failure {
        play(Tone::Failed);
    } else if ev.chimes() && p.chime {
        play(Tone::Saved);
        chimed = true;
    }
    if let (true, Some(f)) = (ev.made_file(), path) {
        crate::last_saved::remember(f);
    }
    let (title, detail) = if ev == Event::Failure { failure_words(title, detail) } else { (title.to_string(), crate::errors::plain(detail).to_string()) };
    let switched_off = ev.switch().is_some_and(|k| p.off.iter().any(|o| o == k));
    let inside = in_app(app, ev);
    let never = !inside && never_here(&p.never, game);
    // Failures ignore "off": a failed save always shows where it can.
    let mode = if ev == Event::Failure && p.mode == "off" { "auto" } else { p.mode.as_str() };
    let screen = if inside || never || (mode == "off" && ev != Event::Failure) || switched_off { None } else { target(mode) };
    let r = route(ev, &p.mode, switched_off, inside, never, screen.is_some());
    log::info!("[lastshot] notice {ev:?}: {r:?} ({}): {title}", p.mode);
    match r {
        Route::InApp | Route::Quiet => Told { chimed, card: false },
        Route::Card => {
            let shown = screen.is_some_and(|s| draw(app, ev, kind, &title, &detail, s, &p));
            if !shown {
                if ev.made_file() {
                    hold_for_later(app, &format!("{title}: {detail}"), path);
                    return Told { chimed, card: true };
                }
                if ev == Event::Failure {
                    crate::toast::show(app, &title, &detail);
                }
                return Told { chimed, card: false };
            }
            // Over a full-screen game: is it really seen there?
            if mode != "elsewhere" && ev.made_file() {
                confirm_seen(app, format!("{title}: {detail}"), path.map(str::to_string));
            }
            if ev == Event::Failure && mode != "elsewhere" && seen_over_game() == Some(false) {
                crate::toast::show(app, &title, &detail);
            }
            Told { chimed, card: true }
        }
        Route::Hold => {
            hold_for_later(app, &format!("{title}: {detail}"), path);
            Told { chimed, card: true }
        }
        Route::Notify => {
            match ev {
                Event::Failure => crate::toast::show(app, &title, &detail),
                Event::Storage if kind == Kind::Warn => crate::toast::show(app, &title, &detail),
                Event::Storage => crate::toast::show_info(app, &title, &detail),
                _ => crate::toast::show_info_file(app, &title, &detail, path),
            }
            Told { chimed, card: false }
        }
    }
}

/// A save went through (the replay, a recording, an autosave): see `notify`.
/// `card`: this kind of save gets one (saves made inside Lastshot, its Save
/// button and the editor, are said by its own toast).
pub fn saved(app: &AppHandle, ev: Event, kind: Kind, title: &str, detail: &str, path: Option<&str>, game: Option<&str>, card: bool) -> Told {
    if !card {
        let chime = prefs(app).chime;
        if chime {
            play(Tone::Saved);
        }
        if let Some(f) = path {
            crate::last_saved::remember(f);
        }
        return Told { chimed: chime, card: false };
    }
    notify(app, ev, kind, title, detail, path, game)
}

/// A save did not go through: the error sound (always: a failure is never
/// silent, even with the save chime off), the red card where it can be
/// seen (even with the card off), and a Windows notification when it could
/// not be seen.
pub fn failed(app: &AppHandle, title: &str, detail: &str) {
    log::warn!("[lastshot] save card: {title}: {detail}");
    notify(app, Event::Failure, Kind::Err, title, detail, None, None);
}

/// News on the way ("Saving in 10 s", "Finishing recording..."): the card
/// only, where it can be seen.
pub fn info(app: &AppHandle, title: &str, detail: &str) -> bool {
    notify(app, Event::Progress, Kind::Info, title, detail, None, None).card
}

/// An open asked for over a full-screen game waits for it (`open_safe`):
/// the card says so where it can be seen; where it cannot (the game's only
/// screen, the card off), the key's sound says it was heard and the
/// summary after the game lists it.
pub fn waiting_open(app: &AppHandle, name: &str) {
    if notify(app, Event::Progress, Kind::Info, "Opens when you leave the game", name, None, None).card {
        return;
    }
    if prefs(app).chime {
        play(Tone::Saved);
    }
    hold_for_later(app, &format!("Opens when you leave the game: {name}"), None);
}

/// Work going on that the next notice ends ("Finishing recording..."): stays
/// up to a minute; `end_busy` takes it away if nothing replaced it.
pub fn busy(app: &AppHandle, title: &str, detail: &str) -> bool {
    notify(app, Event::Progress, Kind::Busy, title, detail, None, None).card
}

/// Takes a "busy" card away when the work ended without a notice of its own.
pub fn end_busy(app: &AppHandle) {
    let is_busy = CARD.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|c| c.kind == Kind::Busy);
    if is_busy {
        hide(app);
    }
}

/// Hides the card now (the "Hide the card now" key, Esc on Show me).
pub fn hide(app: &AppHandle) {
    let _ = app.run_on_main_thread(|| {
        #[cfg(windows)]
        imp::hide();
    });
}

/// Settings' "Show me": the card as a save would show it, with the current
/// corner, size, opacity and time, on the screen Settings is on (no sound).
/// A value just picked in Settings is passed along (it may not be saved yet).
pub fn preview(app: &AppHandle, corner: Option<String>, size: Option<String>, opacity: Option<u32>) -> bool {
    let mut p = prefs(app);
    if let Some(c) = corner {
        p.corner = c;
    }
    if let Some(s) = size {
        p.size = s;
    }
    if let Some(o) = opacity {
        p.opacity = o;
    }
    let screen = front_screen();
    draw(app, Event::Progress, Kind::Ok, "Clip saved \u{00b7} 1:30 (a preview)", "Your game \u{00b7} how every save shows", screen, &p)
}

/// The news after its first sentence (shared by both versions).
macro_rules! news_rest {
    () => {
        "It is small and see-through, with no timing numbers, and it shows on your game's own screen, over full-screen games too (never taking the focus). Exclusive full screen shows no window: there you hear the save sound, the tray icon gets a dot, and one note lists the saves when you leave the game. Keys to open or delete the last save without leaving the game, the corner, opacity and which saves show a card: Settings › Instant replay › When a clip is saved."
    };
}

/// The news for an old file: `rule` 3 = its corner moved from the top
/// right, said first with the one click back.
pub fn news(rule: u8) -> (String, Option<&'static str>) {
    if rule == 3 {
        (concat!("New: your save card moved from the top right to the bottom right (Keep top right puts it back). ", news_rest!()).to_string(), Some("Keep top right"))
    } else {
        (NEWS.to_string(), None)
    }
}

/// What the first run after this update says once in Lastshot's window
/// (an old profile: `save_card_rule` 1 or 3).
pub const NEWS: &str = concat!("New: the card that says a clip was saved now sits in the bottom right. ", news_rest!());

/// Says `NEWS` once, in Lastshot's window, when the profile is from before
/// this update. Waits until the window is shown so it is seen. True when
/// done (said, or nothing to say).
pub fn announce_once(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<crate::commands::AppState>() else { return false };
    let rule = state.settings.read().save_card_rule;
    if rule == 2 || rule == 0 {
        return true;
    }
    let shown = app.get_webview_window("main").and_then(|w| w.is_visible().ok()).unwrap_or(false);
    if !shown {
        return false;
    }
    match news(rule) {
        (text, Some(label)) => crate::recording::notice_with_setting(app, text, "info", label, serde_json::json!({ "saveCardCorner": "top-right" })),
        (text, None) => crate::recording::notice(app, text, "info"),
    }
    let mut s = state.settings.write();
    s.save_card_rule = 2;
    if let Err(e) = s.save() {
        log::warn!("[lastshot] save card: could not note that the news was said: {e}");
    }
    true
}

/// The screen the card goes on now, by the setting (see `decide`).
fn target(mode: &str) -> Option<(i32, i32, i32, i32)> {
    let front = front_screen();
    let covered = crate::countdown_overlay::game_covers(front);
    let exclusive = covered && crate::frames::front().is_some_and(|f| matches!(f.kind, Some(crate::frames::FullKind::Exclusive)));
    let free_other = if covered { other_screens(front).into_iter().find(|s| !crate::countdown_overlay::game_covers(*s)) } else { None };
    match decide(mode, front, covered, exclusive, free_other) {
        Where::On(s) => {
            if covered && s == front {
                log::info!("[lastshot] save card over the full-screen game on its own screen ({mode})");
            }
            Some(s)
        }
        Where::Nowhere => {
            log::info!("[lastshot] save card not drawn ({mode}, a full-screen app covers the screen: {covered}, exclusive: {exclusive})");
            None
        }
    }
}

/// The last card shown of a kind that counts (for "3 clips saved").
static RUN: Mutex<Option<(Event, Instant, u32, u32)>> = Mutex::new(None);

/// Draws the card on `screen`, replacing any card showing. False in a test
/// copy that keeps windows on screen (never shown on the user's desktop).
fn draw(app: &AppHandle, ev: Event, kind: Kind, title: &str, detail: &str, screen: (i32, i32, i32, i32), p: &Prefs) -> bool {
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") && !crate::startup::test_offscreen() {
        return false;
    }
    let hold = kind.hold_ms(p.seconds);
    // The same kind again while its card still shows: counted, not stacked.
    let title = {
        let mut run = RUN.lock().unwrap_or_else(|e| e.into_inner());
        let n = match *run {
            Some((e, at, n, h)) if e == ev && kind == Kind::Ok && at.elapsed() < Duration::from_millis(h as u64 + 400) => n + 1,
            _ => 1,
        };
        *run = (kind == Kind::Ok && !ev.plural().is_empty()).then(|| (ev, Instant::now(), n, hold));
        counted_title(ev, n, title)
    };
    *CARD.lock().unwrap_or_else(|e| e.into_inner()) = Some(Card { kind, title, detail: detail.to_string() });
    let scale = app
        .monitor_from_point(((screen.0 + screen.2) / 2) as f64, ((screen.1 + screen.3) / 2) as f64)
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0)
        * size_factor(&p.size);
    let offscreen = crate::startup::test_offscreen();
    let corner = p.corner.clone();
    OPACITY.store(alpha_of(p.opacity), Ordering::Relaxed);
    let _ = app.run_on_main_thread(move || {
        #[cfg(windows)]
        imp::show(screen, &corner, scale, hold, offscreen);
        #[cfg(not(windows))]
        let _ = (screen, corner, scale, hold, offscreen);
    });
    true
}

/// The card's strength at full show (from the opacity setting).
static OPACITY: AtomicU8 = AtomicU8::new(204);

/// Over a full-screen game: whether the card was really seen
/// (None: no game covers the screen, nothing to ask).
fn seen_over_game() -> Option<bool> {
    let front = front_screen();
    crate::countdown_overlay::game_covers(front).then(|| crate::screen_probe::check(front).seen.visible())
}

/// The card was drawn over a full-screen game: whether it can be seen
/// there is asked of the screen itself (`screen_probe`, the hub's ground
/// truth: a 12 px marker looked for in the screen's own picture). True
/// exclusive full screen composes nothing of ours, so a card not seen is
/// held for "Saved while you played". Off the save's
/// thread; only when a full-screen game covers the screen.
fn confirm_seen(app: &AppHandle, line: String, path: Option<String>) {
    let front = front_screen();
    if !crate::countdown_overlay::game_covers(front) {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new().name("lastshot-save-card-seen".into()).spawn(move || {
        let look = crate::screen_probe::check(front);
        log::info!("[lastshot] save card over a full-screen game: {} ({})", look.seen.describe(), look.via);
        if !look.seen.visible() {
            hold_for_later(&app, &line, path.as_deref());
        }
    });
}

// ------------------------------------------------- "While you played"

/// A save no card could show: its line and its file.
#[derive(Debug, Clone, PartialEq)]
pub struct Held {
    pub line: String,
    pub path: Option<String>,
}

/// Saves no card could show, said once the game lets go of the screen.
static HELD: Mutex<Vec<Held>> = Mutex::new(Vec::new());
static WATCHING: AtomicBool = AtomicBool::new(false);

/// What the summary says for the held lines: one as it is; several as a
/// count and the newest few. The notification opens the newest file.
pub fn summary(held: &[String]) -> Option<(String, String)> {
    match held.len() {
        0 => None,
        1 => Some(("Saved while you played".into(), held[0].clone())),
        n => {
            let skip = n.saturating_sub(5);
            let mut lines: Vec<String> = held[skip..].to_vec();
            if skip > 0 {
                lines.insert(0, format!("and {skip} earlier"));
            }
            Some((format!("{n} saved while you played"), lines.join("\n")))
        }
    }
}

/// How many saves are held now (the tray badge).
pub fn held_count() -> usize {
    HELD.lock().unwrap_or_else(|e| e.into_inner()).len()
}

/// The last save went to the Recycle Bin: it leaves the held list (it is no
/// longer "saved while you played"); put back, it returns.
pub fn forget_held(path: &str) -> Option<Held> {
    let mut h = HELD.lock().unwrap_or_else(|e| e.into_inner());
    let i = h.iter().rposition(|x| x.path.as_deref() == Some(path))?;
    Some(h.remove(i))
}

/// Puts a held line back (the deleted save came back).
pub fn restore_held(app: &AppHandle, held: Held) {
    hold_for_later(app, &held.line, held.path.as_deref());
}

fn hold_for_later(app: &AppHandle, line: &str, path: Option<&str>) {
    let n = {
        let mut h = HELD.lock().unwrap_or_else(|e| e.into_inner());
        if h.len() < 50 {
            h.push(Held { line: line.to_string(), path: path.map(str::to_string) });
        }
        h.len()
    };
    tray_badge(app, n);
    if WATCHING.swap(true, Ordering::AcqRel) {
        return;
    }
    let screen = front_screen();
    let app = app.clone();
    std::thread::Builder::new()
        .name("lastshot-save-later".into())
        .spawn(move || {
            // Twice a second, one window walk: is the game still covering
            // its screen? Said 1 s after it let go (or after 2 h at most).
            let start = Instant::now();
            let mut free_since: Option<Instant> = None;
            loop {
                std::thread::sleep(Duration::from_millis(500));
                if crate::countdown_overlay::game_covers(screen) && start.elapsed() < Duration::from_secs(7200) {
                    free_since = None;
                    continue;
                }
                if free_since.get_or_insert_with(Instant::now).elapsed() >= Duration::from_secs(1) {
                    break;
                }
            }
            // Released first: a save held in between starts a new watch
            // rather than waiting for the next one.
            WATCHING.store(false, Ordering::Release);
            let held: Vec<Held> = std::mem::take(&mut *HELD.lock().unwrap_or_else(|e| e.into_inner()));
            tray_badge(&app, 0);
            let lines: Vec<String> = held.iter().map(|h| h.line.clone()).collect();
            if let Some((t, b)) = summary(&lines) {
                // A click opens the newest in Lastshot (and so the library).
                let newest = held.iter().rev().find_map(|h| h.path.clone());
                crate::toast::show_info_file(&app, &t, &b, newest.as_deref());
            }
        })
        .map_err(|_| WATCHING.store(false, Ordering::Release))
        .ok();
}

// ------------------------------------------------------------ tray badge

/// The tray icon with a green dot in its corner: something was saved while a
/// game held the screen. `n` = 0 puts the plain icon back.
fn tray_badge(app: &AppHandle, n: usize) {
    static SHOWN: AtomicBool = AtomicBool::new(false);
    if n == 0 && !SHOWN.swap(false, Ordering::AcqRel) {
        return;
    }
    let Some(tray) = app.tray_by_id(crate::TRAY_ID) else { return };
    let Some(icon) = app.default_window_icon().cloned() else { return };
    if n == 0 {
        let _ = tray.set_icon(Some(icon));
        crate::busy::set_tip_note(app, None);
        return;
    }
    SHOWN.store(true, Ordering::Release);
    let (w, h) = (icon.width(), icon.height());
    let rgba = badged(icon.rgba(), w, h);
    let _ = tray.set_icon(Some(tauri::image::Image::new_owned(rgba, w, h)));
    crate::busy::set_tip_note(app, Some(format!("{n} saved while you played (told when you leave the game)")));
}

/// `rgba` (w x h) with a green dot and a dark ring in its bottom-right corner.
pub fn badged(rgba: &[u8], w: u32, h: u32) -> Vec<u8> {
    let mut out = rgba.to_vec();
    let side = w.min(h) as f32;
    let r = side * 0.24;
    let (cx, cy) = (w as f32 - r - side * 0.02, h as f32 - r - side * 0.02);
    for y in 0..h {
        for x in 0..w {
            let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let i = ((y * w + x) * 4) as usize;
            if i + 3 >= out.len() {
                continue;
            }
            let px: Option<[u8; 4]> = if d <= r * 0.72 {
                Some([0x3F, 0xB9, 0x50, 0xFF])
            } else if d <= r {
                Some([0x10, 0x14, 0x18, 0xFF])
            } else {
                None
            };
            if let Some(px) = px {
                out[i..i + 4].copy_from_slice(&px);
            }
        }
    }
    out
}

/// The window's handle (0 = none), for tests and the log.
pub fn hwnd() -> isize {
    WIN.load(Ordering::Relaxed)
}

/// The screen (left, top, right, bottom) of the window in front, or the
/// primary screen.
pub(crate) fn front_screen() -> (i32, i32, i32, i32) {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTOPRIMARY};
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let mon = MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTOPRIMARY);
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(mon, &mut mi).as_bool() {
            let r = mi.rcMonitor;
            return (r.left, r.top, r.right, r.bottom);
        }
    }
    (0, 0, 1920, 1080)
}

/// The work area (the screen without the taskbar) of the screen `screen`.
#[cfg(windows)]
fn work_area(screen: (i32, i32, i32, i32)) -> (i32, i32, i32, i32) {
    unsafe {
        use windows::Win32::Foundation::POINT;
        use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST};
        let mid = POINT { x: (screen.0 + screen.2) / 2, y: (screen.1 + screen.3) / 2 };
        let mon = MonitorFromPoint(mid, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(mon, &mut mi).as_bool() {
            let r = mi.rcWork;
            return within(screen, (r.left, r.top, r.right, r.bottom));
        }
    }
    screen
}

/// `work` clipped to `screen`; the screen itself when they do not meet.
pub fn within(screen: (i32, i32, i32, i32), work: (i32, i32, i32, i32)) -> (i32, i32, i32, i32) {
    let r = (work.0.max(screen.0), work.1.max(screen.1), work.2.min(screen.2), work.3.min(screen.3));
    if r.2 - r.0 < 100 || r.3 - r.1 < 100 {
        screen
    } else {
        r
    }
}

/// Every other screen, the primary first.
fn other_screens(front: (i32, i32, i32, i32)) -> Vec<(i32, i32, i32, i32)> {
    let mut out: Vec<(i32, i32, i32, i32)> = crate::media::recorder::enumerate_monitors()
        .into_iter()
        .map(|m| (m.x, m.y, m.x + m.width as i32, m.y + m.height as i32))
        .filter(|s| *s != front)
        .collect();
    out.sort_by_key(|s| (s.0 != 0 || s.1 != 0) as u8);
    out.dedup();
    out
}

// ------------------------------------------------------------- sounds

/// The notice's sounds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    /// The save chime.
    Saved,
    /// Two falling tones: not saved.
    Failed,
    /// One short low tone: the last save went to the Recycle Bin.
    Removed,
}

/// The failure sound: two falling soft tones, clearly not the save chime.
pub fn error_wav() -> Vec<u8> {
    tones(0.34, &[(523.25, 0.0, 0.16), (392.0, 0.13, 0.34)])
}

/// The delete sound: one short low tone (neither the chime nor the failure).
pub fn removed_wav() -> Vec<u8> {
    tones(0.16, &[(330.0, 0.0, 0.16)])
}

fn tones(length: f32, parts: &[(f32, f32, f32)]) -> Vec<u8> {
    const RATE: u32 = 44_100;
    let n = (RATE as f32 * length) as usize;
    let mut pcm = Vec::with_capacity(n);
    for i in 0..n {
        let t = i as f32 / RATE as f32;
        let env = |start: f32, end: f32, amp: f32| -> f32 {
            if t < start || t > end {
                0.0
            } else {
                let x = (t - start) / (end - start);
                amp * (x * 40.0).min(1.0) * (1.0 - x).powf(1.6)
            }
        };
        let s: f32 = parts.iter().map(|&(f, a, b)| (t * f * std::f32::consts::TAU).sin() * env(a, b, 0.07)).sum();
        pcm.push(((s * 4.0).clamp(-1.0, 1.0) * i16::MAX as f32) as i16);
    }
    wav(RATE, &pcm)
}

fn wav(rate: u32, pcm: &[i16]) -> Vec<u8> {
    let data_len = (pcm.len() * 2) as u32;
    let mut w = Vec::with_capacity(44 + data_len as usize);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data_len).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&rate.to_le_bytes());
    w.extend_from_slice(&(rate * 2).to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&data_len.to_le_bytes());
    for s in pcm {
        w.extend_from_slice(&s.to_le_bytes());
    }
    w
}

/// Plays a notice sound. Test copies are silent (LESSONS 13b: no sound on
/// the user's PC, ever, from a test).
pub fn play(tone: Tone) {
    if std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1") {
        return;
    }
    // On Lastshot's output at Lastshot's volume, in a hidden session (still
    // one "Lastshot" in the mixers); never through PlaySound's system session.
    use std::sync::OnceLock;
    static OK: OnceLock<Vec<u8>> = OnceLock::new();
    static BAD: OnceLock<Vec<u8>> = OnceLock::new();
    static GONE: OnceLock<Vec<u8>> = OnceLock::new();
    let wav = match tone {
        Tone::Saved => OK.get_or_init(crate::startup::chime_wav),
        Tone::Failed => BAD.get_or_init(error_wav),
        Tone::Removed => GONE.get_or_init(removed_wav),
    };
    crate::audio_self::chime(wav);
}

// ------------------------------------------------------------- the window

#[cfg(windows)]
mod imp {
    use super::*;
    use std::sync::atomic::{AtomicI32, AtomicU32};
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteDC,
        DeleteObject, DrawTextW, Ellipse, EndPaint, FillRect, InvalidateRect, SelectObject, SetBkMode, SetTextColor, SetWindowRgn, DT_CENTER,
        DT_CALCRECT, DT_END_ELLIPSIS, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, DT_WORDBREAK, HDC, PAINTSTRUCT, SRCCOPY, TRANSPARENT, GetStockObject, NULL_PEN,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, KillTimer, RegisterClassW, SetLayeredWindowAttributes, SetTimer, SetWindowDisplayAffinity,
        SetWindowPos, ShowWindow, HTTRANSPARENT, HWND_TOPMOST, LWA_ALPHA, SWP_NOACTIVATE, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE, WM_DESTROY,
        WM_ERASEBKGND, WM_MOUSEACTIVATE, WM_NCHITTEST, WM_PAINT, WM_TIMER, WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP, MA_NOACTIVATE,
    };

    const CLASS: PCWSTR = w!("LastshotSaveCard");
    const TIMER: usize = 1;
    const FADE_IN_MS: u32 = 110;
    const FADE_OUT_MS: u32 = 320;

    static SIZE: (AtomicI32, AtomicI32) = (AtomicI32::new(W), AtomicI32::new(H_ONE));
    static SCALE_PCT: AtomicU32 = AtomicU32::new(100);
    static SHOWN_AT: Mutex<Option<(Instant, u32)>> = Mutex::new(None);

    fn sc(v: i32) -> i32 {
        (v as i64 * SCALE_PCT.load(Ordering::Relaxed) as i64 / 100) as i32
    }

    fn utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// Draws `card` into `dc` (w x h). Shared by the window and the test
    /// that renders the card to a picture.
    pub(super) unsafe fn render(dc: HDC, card: &Card, w: i32, h: i32) {
        let back = CreateSolidBrush(COLORREF(0x0028_211B)); // #1B2128
        FillRect(dc, &RECT { left: 0, top: 0, right: w, bottom: h }, back);
        let accent = CreateSolidBrush(COLORREF(card.kind.accent()));
        FillRect(dc, &RECT { left: 0, top: 0, right: sc(3), bottom: h }, accent);
        // The round badge with the sign.
        let d = sc(24);
        let (bx, by) = (sc(13), (h - d) / 2);
        let old_pen = SelectObject(dc, GetStockObject(NULL_PEN));
        let old_brush = SelectObject(dc, accent);
        let _ = Ellipse(dc, bx, by, bx + d + 1, by + d + 1);
        SelectObject(dc, old_brush);
        SelectObject(dc, old_pen);
        SetBkMode(dc, TRANSPARENT);
        let glyph_font = CreateFontW(-sc(15), 0, 0, 0, 700, 0, 0, 0, 0, 0, 0, 5, 0, w!("Segoe UI Symbol"));
        let old_font = SelectObject(dc, glyph_font);
        SetTextColor(dc, COLORREF(0x0028_211B));
        let mut g = utf16(card.kind.glyph());
        let mut gr = RECT { left: bx, top: by, right: bx + d, bottom: by + d };
        DrawTextW(dc, &mut g, &mut gr, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
        // Title and detail (Segoe UI: Windows falls back to a font that has
        // the letters for other scripts, so a Japanese game name is no tofu).
        let tx = bx + d + sc(10);
        let title_font = CreateFontW(-sc(14), 0, 0, 0, 600, 0, 0, 0, 0, 0, 0, 5, 0, w!("Segoe UI"));
        SelectObject(dc, title_font);
        SetTextColor(dc, COLORREF(0x00FF_FFFF));
        let mut t = utf16(&card.title);
        let mut tr = RECT { left: tx, top: sc(8), right: w - sc(10), bottom: sc(8) + sc(19) };
        DrawTextW(dc, &mut t, &mut tr, DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX);
        let detail_font = CreateFontW(-sc(12), 0, 0, 0, 400, 0, 0, 0, 0, 0, 0, 5, 0, w!("Segoe UI"));
        SelectObject(dc, detail_font);
        SetTextColor(dc, COLORREF(0x00C8_C0B8)); // #B8C0C8
        let mut dt = utf16(&card.detail);
        let mut dr = RECT { left: tx, top: sc(27), right: w - sc(10), bottom: h - sc(5) };
        let two = h > sc(H_ONE) + 2;
        if two {
            // Windows puts no ellipsis on a wrapped text: words go from the
            // end until it fits the two lines, then "…" says there was more.
            let room = dr.bottom - dr.top;
            let mut words: Vec<&str> = card.detail.split(' ').collect();
            loop {
                let mut probe = dr;
                DrawTextW(dc, &mut dt, &mut probe, DT_LEFT | DT_WORDBREAK | DT_NOPREFIX | DT_CALCRECT);
                if probe.bottom - probe.top <= room || words.len() <= 1 {
                    break;
                }
                words.pop();
                let kept = words.join(" ");
                dt = utf16(&format!("{}\u{2026}", kept.trim_end_matches([',', '.', ';', ':', ' '])));
            }
        }
        let flags = if two { DT_LEFT | DT_WORDBREAK | DT_END_ELLIPSIS | DT_NOPREFIX } else { DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX };
        DrawTextW(dc, &mut dt, &mut dr, flags);
        SelectObject(dc, old_font);
        let _ = DeleteObject(glyph_font);
        let _ = DeleteObject(title_font);
        let _ = DeleteObject(detail_font);
        let _ = DeleteObject(back);
        let _ = DeleteObject(accent);
    }

    unsafe fn paint(hwnd: HWND) {
        let card = CARD.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(card) = card else { return };
        let (w, h) = (SIZE.0.load(Ordering::Relaxed), SIZE.1.load(Ordering::Relaxed));
        let mut ps = PAINTSTRUCT::default();
        let screen_dc = BeginPaint(hwnd, &mut ps);
        // Drawn off screen, then copied in one go (no flicker on a re-text).
        let dc = CreateCompatibleDC(screen_dc);
        let bmp = CreateCompatibleBitmap(screen_dc, w, h);
        let old_bmp = SelectObject(dc, bmp);
        render(dc, &card, w, h);
        let _ = BitBlt(screen_dc, 0, 0, w, h, dc, 0, 0, SRCCOPY);
        SelectObject(dc, old_bmp);
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(dc);
        let _ = EndPaint(hwnd, &ps);
    }

    /// The card's strength `t` ms after it was shown at full strength
    /// `full`, or None when it is done.
    pub(super) fn alpha_at(t: u32, hold: u32, full: u8) -> Option<u8> {
        if t < FADE_IN_MS {
            Some((full as u32 * t / FADE_IN_MS) as u8)
        } else if t < FADE_IN_MS + hold {
            Some(full)
        } else if t < FADE_IN_MS + hold + FADE_OUT_MS {
            let left = FADE_IN_MS + hold + FADE_OUT_MS - t;
            Some((full as u32 * left / FADE_OUT_MS) as u8)
        } else {
            None
        }
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_ERASEBKGND => LRESULT(1),
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            WM_TIMER if wparam.0 == TIMER => {
                let at = *SHOWN_AT.lock().unwrap_or_else(|e| e.into_inner());
                let full = OPACITY.load(Ordering::Relaxed);
                match at.and_then(|(t0, hold)| alpha_at(t0.elapsed().as_millis().min(u32::MAX as u128) as u32, hold, full)) {
                    Some(a) => {
                        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), a, LWA_ALPHA);
                    }
                    None => {
                        let _ = KillTimer(hwnd, TIMER);
                        hide();
                    }
                }
                LRESULT(0)
            }
            WM_DESTROY => {
                let _ = KillTimer(hwnd, TIMER);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    /// The card's size at `scale` for what it says.
    pub(super) fn size_for(card: &Card) -> (i32, i32) {
        let two = card.detail.chars().count() > 40 && matches!(card.kind, Kind::Err | Kind::Warn);
        (sc(W), sc(if two { H_TWO } else { H_ONE }))
    }

    pub(super) fn set_scale(scale: f64) {
        SCALE_PCT.store(((scale * 100.0).round() as u32).clamp(60, 500), Ordering::Relaxed);
    }

    pub fn show(screen: (i32, i32, i32, i32), corner: &str, scale: f64, hold: u32, offscreen: bool) {
        let card = CARD.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(card) = card else { return };
        set_scale(scale);
        let (w, h) = size_for(&card);
        SIZE.0.store(w, Ordering::Relaxed);
        SIZE.1.store(h, Ordering::Relaxed);
        let (x, y) = if offscreen { (-30000, 300) } else { place(corner, work_area(screen), w, h, sc(MARGIN)) };
        unsafe {
            let Ok(module) = GetModuleHandleW(None) else { return };
            static REGISTERED: std::sync::Once = std::sync::Once::new();
            REGISTERED.call_once(|| {
                let class = WNDCLASSW { lpfnWndProc: Some(proc), hInstance: module.into(), lpszClassName: CLASS, ..Default::default() };
                RegisterClassW(&class);
            });
            let mut hwnd = HWND(WIN.load(Ordering::Relaxed) as _);
            if hwnd.0.is_null() {
                let Ok(h) = CreateWindowExW(
                    WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                    CLASS,
                    w!("Lastshot"),
                    WS_POPUP,
                    x,
                    y,
                    w,
                    h,
                    None,
                    None,
                    module,
                    None,
                ) else {
                    log::warn!("[lastshot] save card: the window could not be made");
                    return;
                };
                hwnd = h;
                WIN.store(h.0 as isize, Ordering::Relaxed);
                // Never filmed into the next clip. Windows before 2004 can't
                // leave it out: it still shows (the confirmation matters more).
                if SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE).is_err() {
                    log::info!("[lastshot] save card: this Windows cannot leave it out of captures");
                }
            } else {
                let _ = SetWindowPos(hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE);
            }
            let r = sc(10);
            SetWindowRgn(hwnd, CreateRoundRectRgn(0, 0, w + 1, h + 1, r, r), true);
            // A card already up keeps its strength while it changes text (no
            // flicker); a new one fades in.
            let replacing = SHOWN_AT.lock().unwrap_or_else(|e| e.into_inner()).is_some();
            if !replacing {
                let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 0, LWA_ALPHA);
            }
            let start = if replacing { Instant::now() - Duration::from_millis(FADE_IN_MS as u64) } else { Instant::now() };
            *SHOWN_AT.lock().unwrap_or_else(|e| e.into_inner()) = Some((start, hold));
            let _ = InvalidateRect(hwnd, None, false);
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | windows::Win32::UI::WindowsAndMessaging::SWP_NOMOVE | windows::Win32::UI::WindowsAndMessaging::SWP_NOSIZE);
            SetTimer(hwnd, TIMER, 15, None);
        }
    }

    pub fn hide() {
        let h = WIN.swap(0, Ordering::Relaxed);
        *SHOWN_AT.lock().unwrap_or_else(|e| e.into_inner()) = None;
        *CARD.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if h != 0 {
            unsafe {
                let _ = DestroyWindow(HWND(h as _));
            }
        }
    }

    /// Renders a card to 32-bit BGRA pixels, as the window would draw it
    /// (for the layout test: nothing is shown on any screen).
    #[cfg(test)]
    pub(super) fn render_to_pixels(card: &Card, scale: f64) -> (i32, i32, Vec<u8>) {
        use windows::Win32::Graphics::Gdi::{GetDIBits, GetDC, ReleaseDC, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS};
        set_scale(scale);
        let (w, h) = size_for(card);
        unsafe {
            let screen = GetDC(None);
            let dc = CreateCompatibleDC(screen);
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(dc, bmp);
            render(dc, card, w, h);
            SelectObject(dc, old);
            let mut info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
                ..Default::default()
            };
            let mut px = vec![0u8; (w * h * 4) as usize];
            GetDIBits(dc, bmp, 0, h as u32, Some(px.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS);
            let _ = DeleteObject(bmp);
            let _ = DeleteDC(dc);
            ReleaseDC(None, screen);
            (w, h, px)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_card_goes_in_the_asked_corner_of_the_work_area() {
        let s = (0, 0, 1920, 1040); // a 1080p screen with a 40 px taskbar at the bottom
        assert_eq!(place("top-right", s, 300, 52, 20), (1600, 20));
        assert_eq!(place("top-left", s, 300, 52, 20), (20, 20));
        assert_eq!(place("bottom-right", s, 300, 52, 20), (1600, 968), "above the taskbar");
        assert_eq!(place("top-middle", s, 300, 52, 20), (810, 20));
        assert_eq!(place("nonsense", s, 300, 52, 20), (1600, 968), "an unknown corner is the bottom right");
        // A screen left of the main one.
        assert_eq!(place("top-left", (-2560, 0, 0, 1440), 300, 52, 20), (-2540, 20));
        // A taskbar on the left / top: the work area starts after it.
        assert_eq!(place("bottom-left", (48, 0, 1920, 1080), 300, 52, 20), (68, 1008));
        assert_eq!(place("top-right", (0, 48, 1920, 1080), 300, 52, 20), (1600, 68));
        // Portrait 1080x1920 and an ultrawide: still the true corner.
        assert_eq!(place("bottom-right", (0, 0, 1080, 1872), 300, 52, 20), (760, 1800));
        assert_eq!(place("bottom-right", (0, 0, 3440, 1400), 600, 104, 40), (2800, 1256));
        // A card bigger than a tiny screen starts inside it.
        let (x, y) = place("bottom-right", (0, 0, 200, 80), 300, 104, 20);
        assert!(x >= 0 && y >= 0);
    }

    #[test]
    fn the_work_area_keeps_the_card_off_the_taskbar() {
        let screen = (0, 0, 1920, 1080);
        assert_eq!(within(screen, (0, 0, 1920, 1032)), (0, 0, 1920, 1032));
        assert_eq!(within(screen, (-10, 0, 3000, 1080)), screen, "a work area beyond the screen is cut to it");
        assert_eq!(within(screen, (1920, 0, 3840, 1080)), screen, "another screen's work area: the screen itself");
    }

    #[test]
    fn the_card_shows_on_the_games_own_screen_even_in_full_screen() {
        let game = (0, 0, 1920, 1080);
        let side = (1920, 0, 3840, 1080);
        assert_eq!(decide("auto", game, false, false, None), Where::On(game), "the desktop or a windowed game: on the screen the user is on");
        // The user, 2026-12-04: "A SMALL LOW OPACITY NOTIF EVEN IN FULLSCREEN GAMES IN BOTTOM RIGHT".
        assert_eq!(decide("auto", game, true, false, Some(side)), Where::On(game), "a borderless full-screen game: on the game's screen, not the other one");
        assert_eq!(decide("auto", game, true, false, None), Where::On(game), "one screen with a borderless game: over it");
        assert_eq!(decide("always", game, true, false, Some(side)), Where::On(game), "the old name is the same");
        assert_eq!(decide("auto", game, true, true, Some(side)), Where::On(side), "exclusive full screen shows no window: the free screen");
        assert_eq!(decide("auto", game, true, true, None), Where::Nowhere, "exclusive on the only screen: sound, tray dot and the summary");
        assert_eq!(decide("elsewhere", game, true, false, Some(side)), Where::On(side), "never over a full-screen game: the other screen");
        assert_eq!(decide("elsewhere", game, true, false, None), Where::Nowhere);
        assert_eq!(decide("elsewhere", game, false, false, Some(side)), Where::On(game), "no full-screen game: where the user is");
        assert_eq!(decide("off", game, false, false, Some(side)), Where::Nowhere);
        assert_eq!(decide("nonsense", game, true, false, None), Where::On(game), "an unknown mode is auto");
    }

    #[test]
    fn every_event_kind_is_told_one_way_and_never_silently_lost() {
        // The guard of the notice system (A39): every kind of event has a
        // route in every situation, files are never lost (held or said by
        // Windows), and a failure is never quiet.
        for ev in Event::ALL {
            for mode in ["auto", "always", "off"] {
                for switched_off in [false, true] {
                    for never in [false, true] {
                        for can_draw in [false, true] {
                            let r = route(ev, mode, switched_off, false, never, can_draw);
                            if ev.made_file() {
                                assert!(matches!(r, Route::Card | Route::Hold | Route::Notify), "{ev:?} {mode} off={switched_off} never={never} draw={can_draw}: {r:?}");
                            }
                            if ev == Event::Failure {
                                assert!(matches!(r, Route::Card | Route::Notify), "a failure is never quiet: {r:?}");
                                if can_draw && !never {
                                    assert_eq!(r, Route::Card, "a failure shows the red card even with the card off");
                                }
                            }
                            if r == Route::Card {
                                assert!(can_draw, "{ev:?}: a card needs a screen");
                            }
                        }
                    }
                }
            }
            assert_eq!(route(ev, "auto", false, true, false, true), Route::InApp, "{ev:?}: Lastshot in front says it itself");
        }
        // A full-screen game on the only screen: files are held for the summary.
        assert_eq!(route(Event::Clip, "auto", false, false, false, false), Route::Hold);
        assert_eq!(route(Event::Screenshot, "auto", false, false, false, false), Route::Hold);
        assert_eq!(route(Event::Mark, "auto", false, false, false, false), Route::Quiet, "a mark over a full-screen game: its tick only");
        assert_eq!(route(Event::Clip, "auto", false, false, false, true), Route::Card, "a windowed game or the desktop: the card");
        assert_eq!(route(Event::Clip, "off", false, false, false, true), Route::Notify, "the card off: Windows says it");
        assert_eq!(route(Event::Mark, "auto", true, false, false, true), Route::Quiet, "marks switched off: nothing drawn");
        assert_eq!(route(Event::Clip, "auto", false, false, true, true), Route::Hold, "never over this game: held for the summary");
        // Every kind that counts has words for several.
        for ev in [Event::Clip, Event::Recording, Event::Screenshot, Event::Mark, Event::Autosave, Event::Export] {
            assert!(counted_title(ev, 3, "x").starts_with('3'), "{ev:?}");
            assert!(ev.switch().is_some(), "{ev:?} has its own switch in Settings");
        }
    }

    #[test]
    fn several_saves_in_a_row_are_counted_not_stacked() {
        assert_eq!(counted_title(Event::Clip, 1, "Clip saved \u{b7} 30 s"), "Clip saved \u{b7} 30 s");
        assert_eq!(counted_title(Event::Clip, 3, "Clip saved \u{b7} 30 s"), "3 clips saved");
        assert_eq!(counted_title(Event::Screenshot, 2, "Screenshot saved"), "2 screenshots saved");
        assert_eq!(counted_title(Event::Mark, 4, "Marked"), "4 marks");
        assert_eq!(counted_title(Event::Failure, 3, "Not saved"), "Not saved", "failures are not counted");
    }

    #[test]
    fn never_over_this_game_matches_name_or_exe_in_any_case() {
        let list = vec!["Valorant".to_string(), "cs2.exe".to_string(), "  ".to_string()];
        assert!(game_listed(&list, &["VALORANT", "", ""]));
        assert!(game_listed(&list, &["", "cs2.exe", "Counter-Strike 2"]));
        assert!(game_listed(&list, &["", "CS2", ""]), "with or without .exe");
        assert!(!game_listed(&list, &["Elden Ring", "eldenring.exe", ""]));
        assert!(!game_listed(&list, &["", "", ""]), "nothing known matches nothing");
        assert!(!game_listed(&[], &["Valorant"]));
    }

    #[test]
    fn saves_while_playing_are_summed_up_once() {
        assert!(summary(&[]).is_none());
        let one = summary(&["Clip saved: Valorant".to_string()]).unwrap();
        assert_eq!(one.0, "Saved while you played");
        let many: Vec<String> = (0..8).map(|i| format!("Clip {i}")).collect();
        let (t, b) = summary(&many).unwrap();
        assert_eq!(t, "8 saved while you played");
        assert!(b.starts_with("and 3 earlier") && b.contains("Clip 7") && !b.contains("Clip 2"));
        assert_eq!(size_factor("large"), 1.3);
        assert_eq!(size_factor("x"), 1.0);
    }

    #[test]
    fn the_news_names_a_moved_corner_with_one_click_back() {
        let (moved, label) = news(3);
        assert!(moved.contains("from the top right to the bottom right"), "{moved}");
        assert_eq!(label, Some("Keep top right"));
        let (plain, none) = news(1);
        assert!(plain.starts_with("New: the card") && none.is_none());
        for t in [&moved, &plain] {
            assert!(t.contains("over full-screen games too") && t.contains("Exclusive full screen shows no window"), "says it shows over the game, and where it cannot: {t}");
        }
    }

    #[test]
    fn opacity_is_a_percent_with_a_floor() {
        assert_eq!(alpha_of(100), 255);
        assert_eq!(alpha_of(80), 204);
        assert_eq!(alpha_of(0), alpha_of(30), "never invisible");
        assert_eq!(alpha_of(500), 255);
    }

    #[test]
    fn lengths_and_words_read_like_a_person_wrote_them() {
        assert_eq!(length_words(44.6), "45 s");
        assert_eq!(length_words(60.0), "1:00");
        assert_eq!(length_words(3725.0), "1:02:05");
        assert_eq!(length_words(8047.0), "2:14:07");
        let (k, t, d) = saved_words("hotkey", None, 60.0, Some("Valorant"), "Valorant 2026.mp4", None);
        assert_eq!((k, t.as_str(), d.as_str()), (Kind::Ok, "Clip saved \u{00b7} 1:00", "Valorant"));
        let (_, t, d) = saved_words("hotkey", Some("the last 30 s"), 30.2, Some("Desktop"), "Desktop 2026.mp4", None);
        assert_eq!(t, "Saved the last 30 s \u{00b7} 30 s");
        assert_eq!(d, "Desktop 2026.mp4", "the desktop is no game name: the file is named instead");
        let (k, t, d) = saved_words("recording", None, 75.0, None, "a.mp4", Some("The picture was black."));
        assert_eq!(k, Kind::Warn);
        assert!(t.starts_with("Recording saved, check it"));
        assert_eq!(d, "The picture was black.");
        let (_, t, _) = saved_words("autosave", None, 90.0, Some("Elden Ring"), "x.mp4", None);
        assert_eq!(t, "Saved as the game closed \u{00b7} 1:30");
    }

    #[test]
    fn no_visible_word_says_how_long_a_save_took() {
        // A39 / A13: the card, the notification and the summary never show a
        // timing ("saved in 12.3 ms"). Every string the notice and its
        // callers show is read in the source; log lines are not shown.
        let saved_in = ["saved", " in "].concat();
        let ms = [" ", "ms"].concat();
        for (name, src) in [
            ("save_card.rs", include_str!("save_card.rs")),
            ("hotkeys.rs", include_str!("hotkeys.rs")),
            ("snip.rs", include_str!("snip.rs")),
            ("recording.rs", include_str!("recording.rs")),
            ("last_saved.rs", include_str!("last_saved.rs")),
            ("toast.rs", include_str!("toast.rs")),
        ] {
            for (i, line) in src.lines().enumerate() {
                let code = line.trim_start();
                if code.starts_with("//") || code.starts_with("log::") || code.starts_with("\"[") {
                    continue;
                }
                let l = line.to_ascii_lowercase();
                let hit = l.find(&saved_in).is_some_and(|at| l[at..].contains(&ms));
                assert!(!hit, "{name}:{}: a timing in a visible string: {line}", i + 1);
            }
        }
    }

    #[test]
    fn a_failure_names_its_kind_and_the_next_step_never_the_raw_tag() {
        let (t, d) = failure_words("Not saved", "The drive is full. Free up space, or save to another drive.\n[disk-full] os error 112");
        assert_eq!(t, "Not saved: the drive is full");
        assert!(!d.contains("[disk-full]") && !d.contains("os error"), "{d}");
        assert!(d.contains("Free up space"));
        let (t, d) = failure_words("Not saved", "\u{201c}Clips\u{201d} is not there (moved, renamed or deleted).\n[missing] path not found");
        assert_eq!(t, "Not saved: the folder is not there");
        assert!(d.contains("Change the clip folder"), "{d}");
        let (t, d) = failure_words("Not saved", "disk full");
        assert_eq!(t, "Not saved: the drive is full");
        assert!(d.contains("Free up space"));
        let (t, d) = failure_words("Not saved", "Instant replay is off, so there is nothing to save.");
        assert_eq!((t.as_str(), d.as_str()), ("Not saved", "Instant replay is off, so there is nothing to save."));
    }

    #[cfg(windows)]
    #[test]
    fn the_card_fades_in_holds_and_goes() {
        use imp::alpha_at;
        assert_eq!(alpha_at(0, 1000, 204), Some(0));
        assert!(alpha_at(55, 1000, 204).unwrap() > 80);
        assert_eq!(alpha_at(500, 1000, 204), Some(204), "a bit see-through at full show");
        assert!(alpha_at(1110 + 160, 1000, 204).unwrap() < 204);
        assert_eq!(alpha_at(1110 + 320, 1000, 204), None);
        // Every kind stays long enough to read and goes by itself.
        assert_eq!(Kind::Ok.hold_ms(2.0), 2000);
        assert_eq!(Kind::Ok.hold_ms(99.0), 10_000, "at most 10 s");
        assert!(Kind::Err.hold_ms(1.0) >= 5000, "a problem stays long enough to be read");
        assert_eq!(Kind::Busy.hold_ms(2.0), 60_000, "work going on stays until its result replaces it");
    }

    /// A33/A34: the card rendered as the window draws it, at 100/150/200 %,
    /// with a 120-character name and a Japanese title: the size stays the
    /// compact card's, and no text runs into the right margin (ellipsis).
    /// Nothing is shown on a screen; the pictures go to the temp folder.
    #[cfg(windows)]
    #[test]
    fn the_card_stays_compact_and_its_text_stays_inside_at_every_scale() {
        let long = "A".repeat(60) + " " + &"b".repeat(59);
        let cards = [
            Card { kind: Kind::Ok, title: "Clip saved \u{b7} 2:14:07".into(), detail: long.clone() },
            Card { kind: Kind::Ok, title: format!("Saved the last 30 s \u{b7} 30 s {long}"), detail: "\u{30a8}\u{30fc}\u{30da}\u{30c3}\u{30af}\u{30b9} \u{30ec}\u{30b8}\u{30a7}\u{30f3}\u{30ba}".into() },
            Card { kind: Kind::Err, title: "Not saved: the drive is full".into(), detail: "Drive D: is full. Free up space, or save to another drive. Free up space, or change the clip folder in Settings.".into() },
        ];
        let dir = std::env::temp_dir().join("lastshot-save-card-shots");
        let _ = std::fs::create_dir_all(&dir);
        for scale in [1.0f64, 1.5, 2.0] {
            for (i, card) in cards.iter().enumerate() {
                let (w, h, px) = imp::render_to_pixels(card, scale);
                assert!(w as f64 <= 300.0 * scale + 1.0 && h as f64 <= 72.0 * scale + 1.0, "compact at {scale}: {w}x{h}");
                if card.kind != Kind::Err {
                    assert!(h as f64 <= 52.0 * scale + 1.0, "one line of detail: {h}");
                }
                // The right padding (10 px at 100 %, less a pixel of ClearType edge) holds only the background.
                let margin_from = w - (8.0 * scale) as i32;
                for y in 0..h {
                    for x in margin_from..w {
                        let p = ((y * w + x) * 4) as usize;
                        let (b, g, r) = (px[p], px[p + 1], px[p + 2]);
                        assert!((r, g, b) == (0x1B, 0x21, 0x28), "text in the right margin at {scale}x, card {i}, ({x},{y}): {r:02x}{g:02x}{b:02x}");
                    }
                }
                // The bottom padding too: no line cut in half at the card's edge.
                for y in h - (3.0 * scale) as i32..h {
                    for x in (50.0 * scale) as i32..w {
                        let p = ((y * w + x) * 4) as usize;
                        let (b, g, r) = (px[p], px[p + 1], px[p + 2]);
                        assert!((r, g, b) == (0x1B, 0x21, 0x28), "a line cut at the bottom at {scale}x, card {i}, ({x},{y}): {r:02x}{g:02x}{b:02x}");
                    }
                }
                // Something was drawn in the text column (no tofu-free blank card).
                let lit = px.chunks_exact(4).filter(|p| p[0] > 0x90 && p[1] > 0x90 && p[2] > 0x90).count();
                assert!(lit > 20, "text drawn at {scale}x, card {i}");
                // The picture, for a person to look at.
                let mut rgba = px.clone();
                for p in rgba.chunks_exact_mut(4) {
                    p.swap(0, 2);
                    p[3] = 255;
                }
                let name = dir.join(format!("card-{i}-{}pct.png", (scale * 100.0) as u32));
                let _ = image::save_buffer(&name, &rgba, w as u32, h as u32, image::ColorType::Rgba8);
            }
        }
    }

    #[test]
    fn the_tray_dot_sits_in_the_corner_and_leaves_the_rest() {
        let w = 32;
        let src = vec![9u8; (w * w * 4) as usize];
        let out = badged(&src, w, w);
        let at = |x: u32, y: u32| &out[((y * w + x) * 4) as usize..((y * w + x) * 4 + 4) as usize];
        assert_eq!(at(1, 1), &[9, 9, 9, 9], "the icon stays");
        assert_eq!(at(w - 8, w - 8), &[0x3F, 0xB9, 0x50, 0xFF], "the green dot");
    }

    #[test]
    fn the_sounds_are_valid_wavs_and_all_different() {
        for w in [error_wav(), removed_wav()] {
            assert_eq!(&w[0..4], b"RIFF");
            assert_eq!(&w[8..12], b"WAVE");
            let len = u32::from_le_bytes([w[40], w[41], w[42], w[43]]) as usize;
            assert_eq!(w.len(), 44 + len);
            assert_ne!(w, crate::startup::chime_wav());
        }
        assert_ne!(error_wav(), removed_wav());
    }
}
