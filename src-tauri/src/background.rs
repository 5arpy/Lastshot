//! Game-aware work that runs with no window (APP-MODEL 2.1: the engine never
//! assumes a window exists). Four opt-in features, all driven by the app in
//! front and the power state:
//!
//! - **Auto profiles:** the capture profile mapped to the game in front is
//!   applied; an unmapped app goes back to Default (4 s anti-flap).
//! - **Auto-save on game exit:** a game played for at least 10 s whose
//!   process really ends (within 20 s of leaving the front: quitting from
//!   its menu) gets what was played of it saved, up to the replay's length,
//!   tagged with it (60 s apart at most). An Alt+Tab never saves (it used
//!   to: every focus change of a game saved 30 s).
//! - **Privacy pause:** capture pauses while Lastshot itself or the desktop
//!   is in front (5 s of stability first, so an Alt+Tab never wipes the ring).
//! - **Adaptive ECO:** on low battery or low free RAM the buffer drops to
//!   30 s (6 s of stability first); it comes back when the PC recovers.
//!
//! Off means zero: the thread exists only while at least one is on, and it
//! ends (undoing what it applied) when the last one is turned off. These used
//! to run in the main window's JavaScript, which kept a hidden WebView alive
//! in the tray just for them.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::AppState;
use crate::settings::Settings;

/// Sent whenever the active profile or the ECO state changes (payload: [`Status`]).
pub const EVT_BACKGROUND: &str = "lastshot://background";

const TICK: Duration = Duration::from_secs(5);
const PRIVACY_STABLE: Duration = Duration::from_secs(5);
const ECO_STABLE: Duration = Duration::from_secs(6);
const AUTOSAVE_FOCUS: Duration = Duration::from_secs(10);
const AUTOSAVE_GAP: Duration = Duration::from_secs(60);
/// A game that ends this long after it left the front was quit from outside
/// (the taskbar, a launcher): what the replay holds by then is not the game.
const EXIT_WITHIN: Duration = Duration::from_secs(20);
const SWITCH_GAP: Duration = Duration::from_secs(4);
const ECO_BUFFER_SECONDS: u32 = 30;

static RUNNING: AtomicBool = AtomicBool::new(false);
static STATUS: Mutex<Status> = Mutex::new(Status { active_profile_id: None, eco: None });

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Eco {
    pub active: bool,
    /// "battery", "ram" or "off".
    pub reason: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The profile auto-switching applied last (None until it applies one).
    pub active_profile_id: Option<String>,
    /// None while ECO is off.
    pub eco: Option<Eco>,
}

fn wanted(s: &Settings) -> bool {
    s.auto_switch_profiles || s.privacy_pause_when_unfocused || s.autosave_on_game_exit || s.adaptive_eco
}

/// Starts the watcher when a feature needs it (at start, and after every
/// settings change). It stops by itself when none does.
pub fn sync(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else { return };
    if !wanted(&state.settings.read()) || RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("lastshot-background".into()).spawn(move || {
        log::info!("[background] watcher on");
        run(&app);
        log::info!("[background] watcher off");
        RUNNING.store(false, Ordering::SeqCst);
        // A feature turned on in the moment it was stopping.
        sync(&app);
    });
    if spawned.is_err() {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
pub fn background_status() -> Status {
    STATUS.lock().clone()
}

/// Called when the user applies a profile by hand, so auto-switching knows
/// which one is active.
pub fn set_active_profile(app: &AppHandle, id: Option<String>) {
    let out = {
        let mut st = STATUS.lock();
        if st.active_profile_id == id {
            return;
        }
        st.active_profile_id = id;
        st.clone()
    };
    let _ = app.emit(EVT_BACKGROUND, out);
}

fn set_eco(app: &AppHandle, eco: Option<Eco>) {
    let out = {
        let mut st = STATUS.lock();
        if st.eco == eco {
            return;
        }
        st.eco = eco;
        st.clone()
    };
    let _ = app.emit(EVT_BACKGROUND, out);
}

/// A value that is applied only after it stayed the same for `stable`.
struct Settle<T: PartialEq + Copy> {
    want: Option<T>,
    since: Instant,
    applied: Option<T>,
}

impl<T: PartialEq + Copy> Settle<T> {
    fn new() -> Self {
        Settle { want: None, since: Instant::now(), applied: None }
    }
    /// The value to apply now, if any.
    fn tick(&mut self, want: T, stable: Duration, now: Instant) -> Option<T> {
        if self.want != Some(want) {
            self.want = Some(want);
            self.since = now;
        }
        (now.duration_since(self.since) >= stable && self.applied != Some(want)).then_some(want)
    }
}

/// The app in front, played since `since` (game exit auto-save).
#[derive(Debug, Clone)]
struct Played {
    exe: String,
    pid: u32,
    since: Instant,
    /// A game: a known or launcher-installed one, or it filled its screen
    /// at some point (not a browser in a window).
    full: bool,
}

/// A game that left the front, watched for its process to end.
#[derive(Debug, Clone)]
struct Left {
    played: Played,
    at: Instant,
}

/// How many seconds the game-exit save keeps: what was played plus the
/// moments since it left the front (its closing), up to the replay's
/// length. None when it was not played long enough or ended too late.
pub fn exit_save_seconds(played: Duration, since_left: Duration, buffer_seconds: u32) -> Option<f32> {
    if played < AUTOSAVE_FOCUS || since_left > EXIT_WITHIN {
        return None;
    }
    Some(((played + since_left).as_secs_f32() + 1.0).min(buffer_seconds as f32))
}

struct Run {
    played: Option<Played>,
    /// Games that left the front and are watched for their end (a few: two
    /// games left in turn lose neither save).
    left: Vec<Left>,
    last_autosave: Option<Instant>,
    last_switch_exe: String,
    last_apply: Option<Instant>,
    privacy: Settle<bool>,
    eco: Settle<bool>,
    eco_buffer: Option<u32>,
}

fn run(app: &AppHandle) {
    let mut r = Run {
        played: None,
        left: Vec::new(),
        last_autosave: None,
        last_switch_exe: String::new(),
        last_apply: None,
        privacy: Settle::new(),
        eco: Settle::new(),
        eco_buffer: None,
    };
    loop {
        let Some(state) = app.try_state::<AppState>() else { return };
        let s = state.settings.read().clone();
        if !wanted(&s) {
            undo(app, &state, &mut r, &s);
            return;
        }
        let now = Instant::now();
        let exe = crate::foreground::foreground_exe().unwrap_or_default();
        autosave(app, &state, &mut r, &s, &exe, now);
        privacy(app, &state, &mut r, &s, &exe, now);
        profiles(app, &state, &mut r, &s, &exe, now);
        eco(app, &state, &mut r, &s, now);
        std::thread::sleep(TICK);
    }
}

/// Everything off: give back what the watcher changed.
fn undo(app: &AppHandle, state: &AppState, r: &mut Run, s: &Settings) {
    r.played = None;
    r.left.clear();
    if r.privacy.applied == Some(true) {
        state.engine.set_privacy_gate(false);
    }
    if r.eco_buffer.take().is_some() {
        state.engine.set_buffer_seconds(s.buffer_seconds);
    }
    set_eco(app, None);
}

fn autosave(app: &AppHandle, state: &AppState, r: &mut Run, s: &Settings, exe: &str, now: Instant) {
    if !s.autosave_on_game_exit {
        r.played = None;
        r.left.clear();
        return;
    }
    let pid = crate::foreground::foreground_pid().unwrap_or(0);
    let real = !exe.is_empty() && !crate::hotkeys::is_own_or_desktop(exe) && pid != 0;
    let same = r.played.as_ref().is_some_and(|p| p.pid == pid && p.exe == exe);
    if !same {
        // The app in front changed: the one that was played is watched for
        // its end; back in front again, it simply goes on.
        if let Some(p) = r.played.take() {
            if now.duration_since(p.since) >= AUTOSAVE_FOCUS {
                if r.left.len() >= 4 {
                    r.left.remove(0);
                }
                r.left.push(Left { played: p, at: now });
            }
        }
        if real {
            let back = r.left.iter().position(|l| l.played.pid == pid && l.played.exe == exe);
            r.played = match back {
                Some(i) => Some(r.left.remove(i).played),
                // Read now: once the process ends its path is gone.
                None => Some(Played { exe: exe.to_string(), pid, since: now, full: crate::appname::is_game(pid, exe) }),
            };
        }
    }
    if let Some(p) = r.played.as_mut() {
        if !p.full && !crate::appname::never_a_game(&p.exe) && crate::frames::front().is_some_and(|f| f.kind.is_some()) {
            p.full = true;
        }
    }
    // Each watched game: gone (its save), still running (kept for a while),
    // or running too long after it left (let go).
    let mut ended: Vec<Left> = Vec::new();
    r.left.retain(|l| {
        let alive = crate::foreground::exe_of_pid(l.played.pid).is_some_and(|e| e.eq_ignore_ascii_case(&l.played.exe));
        if alive {
            return now.duration_since(l.at) <= EXIT_WITHIN;
        }
        ended.push(l.clone());
        false
    });
    for l in ended {
        exit_save(app, state, r, s, l, now);
    }
}

/// A watched game's process ended: its save, when it was a game played long
/// enough and quit soon enough.
fn exit_save(app: &AppHandle, state: &AppState, r: &mut Run, s: &Settings, l: Left, now: Instant) {
    let since_left = now.duration_since(l.at);
    let game = l.played.full;
    let played = l.at.duration_since(l.played.since);
    if game {
        let exe = l.played.exe.clone();
        std::thread::spawn(move || crate::notes::on_game_exit(&exe, played.as_secs()));
    }
    if !s.autosave_on_game_exit {
        return;
    }
    let gap_ok = r.last_autosave.map_or(true, |t| now.duration_since(t) >= AUTOSAVE_GAP);
    let Some(secs) = exit_save_seconds(played, since_left, s.buffer_seconds).filter(|_| game && gap_ok) else {
        log::info!(
            "[background] {} ended ({:.0} s played, {:.0} s after it left the front, a game: {game}): no auto-save",
            l.played.exe,
            played.as_secs_f32(),
            since_left.as_secs_f32()
        );
        return;
    };
    r.last_autosave = Some(now);
    let left = l.played.exe;
    let folder = crate::commands::prepare_save(state, Some(&left));
    // Never waits behind a manual Save: this loop also runs the privacy
    // gate and the profiles.
    match state.engine.flush_to_disk_now(Some(secs)) {
        Ok(write) => {
            crate::hotkeys::publish_saved_clip(app, &write, folder, "autosave", false, false);
            crate::recording::notice(app, format!("Saved as {left} closed: the last {:.0} s", write.duration_seconds), "info");
        }
        // Instant replay is off: nothing to save.
        Err(e) => log::info!("[background] auto-save for {left} skipped: {e}"),
    }
}

fn privacy(app: &AppHandle, state: &AppState, r: &mut Run, s: &Settings, exe: &str, now: Instant) {
    if !s.privacy_pause_when_unfocused {
        r.privacy = Settle::new();
        return;
    }
    // Only when the app in front is positively ours or the desktop (an
    // unreadable foreground, like an elevated game, keeps recording).
    let gate = !exe.is_empty() && crate::hotkeys::is_own_or_desktop(exe);
    if let Some(g) = r.privacy.tick(gate, PRIVACY_STABLE, now) {
        // The first decision after start is silent (it is just the state).
        let first = r.privacy.applied.is_none();
        state.engine.set_privacy_gate(g);
        r.privacy.applied = Some(g);
        if !first {
            crate::recording::notice(
                app,
                if g { "Privacy pause: no game in front, nothing is being kept" } else { "Privacy pause over: the game is being kept again" },
                "info",
            );
        }
    }
}

fn profiles(app: &AppHandle, state: &AppState, r: &mut Run, s: &Settings, exe: &str, now: Instant) {
    if !s.auto_switch_profiles || exe.is_empty() || exe == r.last_switch_exe {
        return;
    }
    r.last_switch_exe = exe.to_string();
    if r.last_apply.is_some_and(|t| now.duration_since(t) < SWITCH_GAP) {
        return;
    }
    let active = STATUS.lock().active_profile_id.clone();
    let target = s.profile_map.iter().find(|m| m.exe_name.eq_ignore_ascii_case(exe)).map(|m| m.profile_id.clone());
    let target = match target {
        Some(id) if active.as_deref() == Some(id.as_str()) => return,
        Some(id) => id,
        // An unmapped app: back to Default.
        None if active.as_deref().is_some_and(|a| a != "default") => "default".to_string(),
        None => return,
    };
    let (applied, restart) = {
        let mut w = state.settings.write();
        let before = w.clone();
        let Some(p) = w.profile_by_id(&target).cloned() else { return };
        w.apply_profile_values(&p);
        state.engine.set_buffer_seconds(w.buffer_seconds);
        if let Err(e) = w.save() {
            log::warn!("[background] profile not saved: {e}");
        }
        ((p.name.clone(), w.clone()), before.engine_changed(&w))
    };
    r.last_apply = Some(now);
    let _ = app.emit(crate::commands::EVT_SETTINGS, &applied.1);
    set_active_profile(app, Some(target));
    // The profile's frame rate and quality run now, not at the next start
    // (the replay keeps what it holds; a recording is never cut).
    if restart && state.engine.is_running() {
        crate::recording::restart_engine_soon(app);
    }
    crate::recording::notice(app, format!("{} profile active ({exe})", applied.0), "info");
}

/// Free memory (bytes) below which ECO counts the PC as short: the chosen GB, but never more than
/// 15 % of the PC's RAM, so "4 GB" on a 4 GB PC does not mean "always" (the settings row shows this number).
pub fn eco_ram_floor(gbs: u32, total: u64) -> u64 {
    let want = gbs as u64 * 1024 * 1024 * 1024;
    if total == 0 {
        want
    } else {
        want.min(total / 100 * 15)
    }
}

fn eco(app: &AppHandle, state: &AppState, r: &mut Run, s: &Settings, now: Instant) {
    if !s.adaptive_eco {
        if r.eco_buffer.take().is_some() {
            state.engine.set_buffer_seconds(s.buffer_seconds);
        }
        r.eco = Settle::new();
        set_eco(app, None);
        return;
    }
    let Ok(p) = crate::power::read_power_state() else { return };
    let low_battery = p.on_battery && (p.battery_percent as u32) <= s.eco_battery_threshold_pct;
    let low_ram = p.available_ram_bytes < eco_ram_floor(s.eco_ram_free_gbs, p.total_ram_bytes);
    let active = low_battery || low_ram;
    let reason = if low_battery { "battery" } else if low_ram { "ram" } else { "off" };
    set_eco(app, Some(Eco { active, reason }));
    let flip = r.eco.tick(active, ECO_STABLE, now);
    let target = if active { s.buffer_seconds.min(ECO_BUFFER_SECONDS) } else { s.buffer_seconds };
    let current = r.eco_buffer.unwrap_or(s.buffer_seconds);
    if let Some(a) = flip {
        r.eco.applied = Some(a);
        if current != target {
            state.engine.set_buffer_seconds(target);
            crate::recording::notice(
                app,
                if a {
                    format!("Shorter replay for now ({}): {target} s", if low_battery { "battery low" } else { "little free memory" })
                } else {
                    format!("The full {} s replay is back", s.buffer_seconds)
                },
                "info",
            );
        }
        r.eco_buffer = a.then_some(target);
    } else if r.eco.applied == Some(true) && r.eco_buffer != Some(target) {
        // The buffer was changed in Settings while ECO holds it down.
        state.engine.set_buffer_seconds(target);
        r.eco_buffer = Some(target);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn eco_ram_floor_is_never_more_than_a_sixth_of_the_pc() {
        const GB: u64 = 1024 * 1024 * 1024;
        assert_eq!(super::eco_ram_floor(4, 32 * GB), 4 * GB);
        assert!(super::eco_ram_floor(4, 4 * GB) < GB);
        assert_eq!(super::eco_ram_floor(4, 0), 4 * GB);
    }

    use super::*;

    #[test]
    fn settle_waits_for_a_stable_value() {
        let t0 = Instant::now();
        let mut s = Settle::<bool>::new();
        assert_eq!(s.tick(true, Duration::from_secs(5), t0), None);
        assert_eq!(s.tick(true, Duration::from_secs(5), t0 + Duration::from_secs(4)), None);
        assert_eq!(s.tick(true, Duration::from_secs(5), t0 + Duration::from_secs(5)), Some(true));
        s.applied = Some(true);
        assert_eq!(s.tick(true, Duration::from_secs(5), t0 + Duration::from_secs(10)), None);
        // A blip resets the clock.
        assert_eq!(s.tick(false, Duration::from_secs(5), t0 + Duration::from_secs(11)), None);
        assert_eq!(s.tick(true, Duration::from_secs(5), t0 + Duration::from_secs(12)), None);
        assert_eq!(s.tick(false, Duration::from_secs(5), t0 + Duration::from_secs(13)), None);
        assert_eq!(s.tick(false, Duration::from_secs(5), t0 + Duration::from_secs(18)), Some(false));
    }

    #[test]
    fn a_game_that_closes_saves_what_was_played_and_an_alt_tab_saves_nothing() {
        let s = Duration::from_secs;
        // Played 45 s, closed 3 s after leaving the front: 49 s (+1 s lead).
        assert_eq!(exit_save_seconds(s(45), s(3), 120), Some(49.0));
        // A long match: the replay's length at most.
        assert_eq!(exit_save_seconds(s(3600), s(2), 120), Some(120.0));
        // Barely played: nothing.
        assert_eq!(exit_save_seconds(s(5), s(1), 120), None);
        // Quit long after it left the front (from the taskbar): the replay
        // holds the desktop by then, not the game.
        assert_eq!(exit_save_seconds(s(600), s(45), 120), None);
    }
}
