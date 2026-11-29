//! Global keys for everyday sound: an app's volume (up, down, mute) and the
//! next output / input device.
//!
//! - Registered through `hotkey_guard` (RegisterHotKey, no low-level hook):
//!   retried, re-checked after sleep, shown red in Settings when taken.
//! - The handler only starts a thread; nothing is drawn. The "indicator" is
//!   one silent Windows notification a moment after the last press (a window
//!   of ours over a full-screen game could take it out of independent flip,
//!   and a notification per press would pile up), so a burst of presses says
//!   the final level once.
//! - Never takes focus, never reads the keyboard, never touches anything but
//!   the chosen app's own volume and the default device the user asked for.
//!
//! The decisions (the next volume, who the target is, which device is next,
//! the words) are plain functions with tests; the Windows calls are thin.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Once, OnceLock};
use std::time::Instant;

use parking_lot::Mutex;

use tauri::AppHandle;
use tauri_plugin_global_shortcut::Shortcut;

use super::model::GuardSettings;

/// One key of this module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    VolUp,
    VolDown,
    VolMute,
    OutNext,
    InNext,
}

/// (hotkey_guard / clash id, name shown in clash messages).
pub const KEYS: [(Key, &str, &str); 5] = [
    (Key::VolUp, "vol-up", "App volume up"),
    (Key::VolDown, "vol-down", "App volume down"),
    (Key::VolMute, "vol-mute", "Mute the app"),
    (Key::OutNext, "out-next", "Next sound output"),
    (Key::InNext, "in-next", "Next microphone"),
];

impl Key {
    pub fn accel(self, g: &GuardSettings) -> &str {
        match self {
            Key::VolUp => &g.vol_up_hotkey,
            Key::VolDown => &g.vol_down_hotkey,
            Key::VolMute => &g.vol_mute_hotkey,
            Key::OutNext => &g.out_next_hotkey,
            Key::InNext => &g.in_next_hotkey,
        }
    }
}

/// The accelerators currently set, with their ids and names (for clash checks).
pub fn set_keys(g: &GuardSettings) -> Vec<(&'static str, &'static str, String)> {
    KEYS.iter().filter(|(k, _, _)| !k.accel(g).is_empty()).map(|(k, id, name)| (*id, *name, k.accel(g).to_string())).collect()
}

// ---------------------------------------------------------------------------
// Decisions (pure)
// ---------------------------------------------------------------------------

/// The volume after one step: moves to the next multiple of `step_pct`
/// (so 53 % with 5 up gives 55 %, not 58 %), never outside 0..1.
pub fn step_volume(cur: f32, up: bool, step_pct: u32) -> f32 {
    let step = step_pct.clamp(1, 25) as i32;
    let pct = (cur.clamp(0.0, 1.0) * 100.0).round() as i32;
    let next = if up { (pct / step + 1) * step } else { ((pct + step - 1) / step - 1) * step };
    (next.clamp(0, 100) as f32) / 100.0
}

/// Whose volume a key changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    App(String),
    /// Nothing to change; the sentence says why.
    None(String),
}

/// `chosen`: the app picked in Audio ("" = the app in front). `front`: the
/// exe in front now. `own`: Lastshot's exe, never a target of its own keys
/// (the app in front is Lastshot when the user is in its window).
pub fn resolve_target(chosen: &str, front: Option<&str>, own: &str) -> Target {
    let c = chosen.trim();
    if !c.is_empty() {
        return Target::App(c.to_string());
    }
    match front.map(str::trim).filter(|f| !f.is_empty()) {
        Some(f) if f.eq_ignore_ascii_case(own) => Target::None("Lastshot is in front: pick an app in Audio to use these keys from here.".into()),
        Some(f) => Target::App(f.to_string()),
        None => Target::None("No app is in front.".into()),
    }
}

/// The devices a "next" key goes through, in the order Windows lists them
/// (stable: switching never reorders it). The devices the user listed in
/// Default devices when two or more of them are plugged in, otherwise every
/// plugged-in device that is not a Lastshot cable or Voicemeeter's.
pub fn cycle_list(listed: &[String], connected: &[(String, String)], cables: &HashSet<String>) -> Vec<(String, String)> {
    let chosen: Vec<(String, String)> = connected.iter().filter(|(i, _)| listed.contains(i)).cloned().collect();
    if chosen.len() >= 2 {
        return chosen;
    }
    connected.iter().filter(|(i, n)| !cables.contains(i) && !is_virtual_mixer(n)).cloned().collect()
}

/// Voicemeeter's own virtual devices (a "next" key never lands on them).
fn is_virtual_mixer(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.contains("voicemeeter") || n.contains("vb-audio")
}

/// The device after `current` in `list` (wraps); the first one when the
/// current default is not in the list; None when there is nowhere to go.
pub fn next_in_list(list: &[(String, String)], current: Option<&str>) -> Option<(String, String)> {
    if list.len() < 2 && list.first().map(|d| Some(d.0.as_str()) == current).unwrap_or(true) {
        return None;
    }
    let at = current.and_then(|c| list.iter().position(|(i, _)| i == c));
    Some(list[at.map(|i| (i + 1) % list.len()).unwrap_or(0)].clone())
}

/// A level as a short text bar: "45%  ▮▮▮▮▯▯▯▯▯▯".
pub fn level_text(volume: f32, muted: bool) -> String {
    if muted {
        return "Muted".into();
    }
    let pct = (volume.clamp(0.0, 1.0) * 100.0).round() as u32;
    let on = ((pct + 5) / 10).min(10) as usize;
    format!("{pct}%  {}{}", "▮".repeat(on), "▯".repeat(10 - on))
}

/// The app's name for people: no ".exe", first letter up.
pub fn nice_name(exe: &str) -> String {
    let s = exe.strip_suffix(".exe").or_else(|| exe.strip_suffix(".EXE")).unwrap_or(exe);
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

// ---------------------------------------------------------------------------
// The Windows side
// ---------------------------------------------------------------------------

/// All six keys of the Audio page (the mic mute included) as (id, name, keys).
pub fn all_keys(g: &GuardSettings) -> Vec<(&'static str, &'static str, String)> {
    let mut v = vec![("mic", "Mute microphone", g.mic_mute_hotkey.clone())];
    v.extend(KEYS.iter().map(|(k, id, name)| (*id, *name, k.accel(g).to_string())));
    v
}

/// Whether `shortcut` is one of these keys, and which.
pub fn which(app: &AppHandle, shortcut: &Shortcut) -> Option<Key> {
    use tauri::Manager;
    let g = app.try_state::<crate::commands::AppState>()?.settings.read().audio_guard.clone();
    KEYS.iter().find(|(k, _, _)| !k.accel(&g).is_empty() && crate::hotkeys::parse(k.accel(&g)).map(|s| &s == shortcut).unwrap_or(false)).map(|(k, _, _)| *k)
}

/// A key of this module was pressed. The work goes to ONE worker thread, so
/// presses are applied in the order they came and each one reads what the
/// one before it wrote (two quick presses are two steps, never one).
pub fn handle(app: &AppHandle, shortcut: &Shortcut) -> bool {
    let Some(key) = which(app, shortcut) else { return false };
    submit(app, key);
    true
}

type Job = (AppHandle, Key);

fn submit(app: &AppHandle, key: Key) {
    static TX: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    let tx = TX.get_or_init(|| {
        let (tx, rx) = channel::<Job>();
        let _ = std::thread::Builder::new().name("audio-keys".into()).spawn(move || {
            for (app, key) in rx {
                // One press gets 8 s: a hung driver call must not hold every later key. A press that
                // times out is dropped and logged (its thread is left to finish on its own).
                let (done_tx, done_rx) = channel::<()>();
                let h = app.clone();
                let _ = std::thread::Builder::new().name("audio-key-press".into()).spawn(move || {
                    run(&h, key);
                    let _ = done_tx.send(());
                });
                if done_rx.recv_timeout(std::time::Duration::from_secs(8)).is_err() {
                    log::warn!("[audio-guard] a key press took longer than 8 s and was dropped");
                }
            }
        });
        Mutex::new(tx)
    });
    let _ = tx.lock().send((app.clone(), key));
}

static SEQ: AtomicU64 = AtomicU64::new(0);

/// Says `title` / `body` once, 600 ms after the last call (a burst of key
/// presses says the final level only). Like every news that can wait it is
/// held while the screen is being recorded, so it is never filmed.
fn say_soon(app: &AppHandle, title: String, body: String) {
    let n = SEQ.fetch_add(1, Ordering::AcqRel) + 1;
    let h = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(600));
        if SEQ.load(Ordering::Acquire) == n {
            crate::toast::show_info(&h, &title, &body);
        }
    });
}

// The app the volume keys mean when Lastshot itself is in front (its hub or
// a window took the focus): the last other app that was. Watched once a
// second, only while one of the keys is set; one read of the front window's
// process id, nothing sent to any window.
static LAST_OTHER_PID: AtomicU32 = AtomicU32::new(0);
static TRACK_ON: AtomicBool = AtomicBool::new(false);
static TRACKER: Once = Once::new();

static TRACKER_THREAD: Mutex<Option<std::thread::Thread>> = Mutex::new(None);

/// Whether a key that needs the app in front (the three volume keys) is set.
pub fn needs_front(g: &GuardSettings) -> bool {
    !g.vol_up_hotkey.is_empty() || !g.vol_down_hotkey.is_empty() || !g.vol_mute_hotkey.is_empty()
}

/// Called at start and after every settings change. With no volume key set the watcher is parked
/// (no wake-ups at all) and what it remembered is cleared.
pub fn track(on: bool) {
    TRACK_ON.store(on, Ordering::Release);
    if !on {
        LAST_OTHER_PID.store(0, Ordering::Release);
        return;
    }
    TRACKER.call_once(|| {
        if let Ok(h) = std::thread::Builder::new().name("audio-keys-front".into()).spawn(|| loop {
            if !TRACK_ON.load(Ordering::Acquire) {
                std::thread::park();
                continue;
            }
            std::thread::sleep(std::time::Duration::from_secs(1));
            if !TRACK_ON.load(Ordering::Acquire) {
                continue;
            }
            if let Some(pid) = crate::foreground::foreground_pid() {
                if pid != std::process::id() {
                    LAST_OTHER_PID.store(pid, Ordering::Release);
                }
            }
        }) {
            *TRACKER_THREAD.lock() = Some(h.thread().clone());
        }
    });
    if let Some(t) = TRACKER_THREAD.lock().as_ref() {
        t.unpark();
    }
}

/// The exe the keys mean now: the one in front, or when that is Lastshot the last other one still running.
fn front_exe() -> Option<String> {
    let me = std::process::id();
    match crate::foreground::foreground_pid() {
        Some(p) if p != me => {
            LAST_OTHER_PID.store(p, Ordering::Release);
            crate::foreground::exe_of_pid(p)
        }
        Some(_) => match LAST_OTHER_PID.load(Ordering::Acquire) {
            0 => None,
            p => crate::foreground::exe_of_pid(p),
        },
        None => None,
    }
}

fn run(app: &AppHandle, key: Key) {
    match key {
        Key::VolUp | Key::VolDown | Key::VolMute => app_volume(app, key),
        Key::OutNext => next_device(app, 0),
        Key::InNext => next_device(app, 1),
    }
}

fn app_volume(app: &AppHandle, key: Key) {
    let g = super::settings(app);
    let own = std::env::current_exe().ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string())).unwrap_or_else(|| "lastshot.exe".into());
    let front = front_exe();
    let exe = match resolve_target(&g.vol_target, front.as_deref(), &own) {
        Target::App(e) => e,
        Target::None(why) => {
            say_soon(app, "App volume".into(), why);
            return;
        }
    };
    let me = std::process::id();
    let sessions: Vec<_> = super::win::sessions(false).into_iter().filter(|s| s.render && s.pid != me && s.exe.eq_ignore_ascii_case(&exe)).collect();
    let name = nice_name(&exe);
    let Some(first) = sessions.first() else {
        say_soon(app, name.clone(), format!("{name} has no sound to change (it has not played anything yet)."));
        return;
    };
    // The loudest session stands for the app (an app can have several).
    let cur = sessions.iter().map(|s| s.volume).fold(first.volume, f32::max);
    let muted = sessions.iter().all(|s| s.mute);
    let (vol, mute) = match key {
        Key::VolMute => (None, Some(!muted)),
        // Turning it up (or down) from muted un-mutes it, as every volume key does.
        Key::VolUp => (Some(step_volume(cur, true, g.vol_step)), if muted { Some(false) } else { None }),
        _ => (Some(step_volume(cur, false, g.vol_step)), if muted { Some(false) } else { None }),
    };
    super::win::set_app_volume(&exe, vol, mute);
    // An app whose volume Lastshot remembers keeps what the key set.
    let _w = super::GUARD_WRITE.lock();
    let mut saved = super::settings(app);
    let changed = saved.apps.iter_mut().find(|a| a.exe.eq_ignore_ascii_case(&exe)).map(|a| {
        let mut c = false;
        if let (Some(v), true) = (vol, a.volume.is_some()) {
            a.volume = Some(v);
            c = true;
        }
        if let (Some(m), true) = (mute, a.mute.is_some()) {
            a.mute = Some(m);
            c = true;
        }
        c
    });
    if changed == Some(true) {
        let _ = super::save_settings(app, saved);
    }
    say_soon(app, name, level_text(vol.unwrap_or(cur), mute.unwrap_or(muted)));
}

/// When the last undo snapshot of a key was written: one per burst of presses.
static LAST_SNAP: Mutex<Option<Instant>> = Mutex::new(None);

fn next_device(app: &AppHandle, flow: super::model::Flow) {
    let g = super::settings(app);
    let connected = super::active(flow);
    let cables: HashSet<String> = super::cable_ids().into_iter().collect();
    // The devices the user listed in Default devices (their order there is the guard's, not the cycle's).
    let listed: Vec<String> = g.defaults.iter().filter(|d| d.flow == flow && !d.comm).flat_map(|d| d.order.iter().map(|p| p.id.clone())).collect();
    let list = cycle_list(&listed, &connected, &cables);
    let current = super::devices::snapshot_defaults().into_iter().find(|d| d.flow == flow && d.role == 0).map(|d| d.id);
    let what = if flow == 0 { "Sound output" } else { "Microphone" };
    let Some((id, name)) = next_in_list(&list, current.as_deref()) else {
        say_soon(app, what.into(), "No other device to switch to.".into());
        return;
    };
    let snapshot = {
        let mut l = LAST_SNAP.lock();
        let due = l.map(|t| t.elapsed() > std::time::Duration::from_secs(10)).unwrap_or(true);
        if due {
            *l = Some(Instant::now());
        }
        due
    };
    match super::set_default_inner(app, flow, false, &id, snapshot) {
        Ok(()) => say_soon(app, what.into(), name),
        Err(e) => say_soon(app, format!("{what} did not change"), e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(id: &str) -> (String, String) {
        (id.to_string(), format!("Device {id}"))
    }

    #[test]
    fn volume_moves_to_the_next_multiple_of_the_step() {
        assert_eq!(step_volume(0.53, true, 5), 0.55);
        assert_eq!(step_volume(0.55, true, 5), 0.60);
        assert_eq!(step_volume(0.53, false, 5), 0.50);
        assert_eq!(step_volume(0.50, false, 5), 0.45);
        assert_eq!(step_volume(1.0, true, 5), 1.0);
        assert_eq!(step_volume(0.0, false, 5), 0.0);
        assert_eq!(step_volume(0.02, false, 5), 0.0);
        assert_eq!(step_volume(0.98, true, 5), 1.0);
        // A silly step is held in range.
        assert_eq!(step_volume(0.5, true, 0), 0.51);
        assert_eq!(step_volume(0.5, true, 99), 0.75);
    }

    #[test]
    fn a_long_press_walks_the_whole_range_without_getting_stuck() {
        let mut v = 0.0;
        let mut n = 0;
        while v < 1.0 && n < 100 {
            v = step_volume(v, true, 5);
            n += 1;
        }
        assert_eq!((v, n), (1.0, 20));
        while v > 0.0 && n < 200 {
            v = step_volume(v, false, 2);
            n += 1;
        }
        assert_eq!(v, 0.0);
    }

    #[test]
    fn the_target_is_the_chosen_app_or_the_one_in_front() {
        assert_eq!(resolve_target("discord.exe", Some("game.exe"), "lastshot.exe"), Target::App("discord.exe".into()));
        assert_eq!(resolve_target("", Some("game.exe"), "lastshot.exe"), Target::App("game.exe".into()));
        assert!(matches!(resolve_target("", Some("Lastshot.exe"), "lastshot.exe"), Target::None(_)));
        assert!(matches!(resolve_target("  ", None, "lastshot.exe"), Target::None(_)));
        // Chosen wins even while Lastshot is in front.
        assert_eq!(resolve_target("spotify.exe", Some("lastshot.exe"), "lastshot.exe"), Target::App("spotify.exe".into()));
    }

    #[test]
    fn next_goes_through_the_users_order_then_every_plain_device() {
        let connected = vec![d("a"), d("b"), d("cable"), d("c"), ("vm".to_string(), "Voicemeeter Input (VB-Audio)".to_string())];
        let cables: HashSet<String> = ["cable".to_string()].into();
        // Two of the listed devices are plugged in: just those, in Windows' order (stable).
        let l = cycle_list(&["c".into(), "gone".into(), "a".into()], &connected, &cables);
        assert_eq!(l.iter().map(|x| x.0.as_str()).collect::<Vec<_>>(), ["a", "c"]);
        // One is not a list: every device but the cables.
        let l = cycle_list(&["c".into()], &connected, &cables);
        assert_eq!(l.iter().map(|x| x.0.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
        let l = cycle_list(&[], &connected, &cables);
        assert_eq!(l.len(), 3);
    }

    #[test]
    fn next_wraps_and_never_stays_put() {
        let l = vec![d("a"), d("b"), d("c")];
        assert_eq!(next_in_list(&l, Some("a")).unwrap().0, "b");
        assert_eq!(next_in_list(&l, Some("c")).unwrap().0, "a");
        // The default is not in the list (a cable, say): the first one.
        assert_eq!(next_in_list(&l, Some("zzz")).unwrap().0, "a");
        assert_eq!(next_in_list(&l, None).unwrap().0, "a");
        // Nowhere to go.
        assert!(next_in_list(&[d("a")], Some("a")).is_none());
        assert!(next_in_list(&[], Some("a")).is_none());
        // One device that is not the default: go to it.
        assert_eq!(next_in_list(&[d("a")], Some("x")).unwrap().0, "a");
    }

    #[test]
    fn the_words() {
        assert_eq!(level_text(0.45, false), "45%  ▮▮▮▮▮▯▯▯▯▯");
        assert_eq!(level_text(1.0, false), "100%  ▮▮▮▮▮▮▮▮▮▮");
        assert_eq!(level_text(0.0, false), "0%  ▯▯▯▯▯▯▯▯▯▯");
        assert_eq!(level_text(0.45, true), "Muted");
        assert_eq!(nice_name("discord.exe"), "Discord");
        assert_eq!(nice_name("VALORANT-Win64-Shipping.exe"), "VALORANT-Win64-Shipping");
    }

    #[test]
    fn keys_in_use_are_listed_with_their_names() {
        let mut g = GuardSettings::default();
        assert!(set_keys(&g).is_empty());
        g.vol_up_hotkey = "Ctrl+Alt+Up".into();
        g.in_next_hotkey = "Ctrl+Alt+M".into();
        let k = set_keys(&g);
        assert_eq!(k.len(), 2);
        assert_eq!(k[0], ("vol-up", "App volume up", "Ctrl+Alt+Up".to_string()));
    }
}
