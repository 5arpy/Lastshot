//! Game-aware work that runs with no window (APP-MODEL 2.1: the engine never
//! assumes a window exists). Four opt-in features, all driven by the app in
//! front and the power state:
//!
//! - **Auto profiles:** the capture profile mapped to the game in front is
//!   applied; an unmapped app goes back to Default (4 s anti-flap).
//! - **Auto-save on game exit:** a game that had the focus for 10 s and then
//!   loses it gets its last 30 s saved (60 s apart at most), tagged with it.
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

struct Run {
    last_exe: String,
    focused_since: Instant,
    last_autosave: Option<Instant>,
    last_switch_exe: String,
    last_apply: Option<Instant>,
    privacy: Settle<bool>,
    eco: Settle<bool>,
    eco_buffer: Option<u32>,
}

fn run(app: &AppHandle) {
    let mut r = Run {
        last_exe: String::new(),
        focused_since: Instant::now(),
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
    if r.privacy.applied == Some(true) {
        state.engine.set_privacy_gate(false);
    }
    if r.eco_buffer.take().is_some() {
        state.engine.set_buffer_seconds(s.buffer_seconds);
    }
    set_eco(app, None);
}

fn autosave(app: &AppHandle, state: &AppState, r: &mut Run, s: &Settings, exe: &str, now: Instant) {
    let left = r.last_exe.clone();
    if exe != left {
        r.last_exe = exe.to_string();
        let held = now.duration_since(r.focused_since);
        r.focused_since = now;
        let gap_ok = r.last_autosave.map_or(true, |t| now.duration_since(t) >= AUTOSAVE_GAP);
        if !s.autosave_on_game_exit || left.is_empty() || crate::hotkeys::is_own_or_desktop(&left) || held < AUTOSAVE_FOCUS || !gap_ok {
            return;
        }
        r.last_autosave = Some(now);
        let folder = crate::commands::prepare_save(state, Some(&left));
        // Never waits behind a manual Save: this loop also runs the privacy
        // gate and the profiles.
        match state.engine.flush_to_disk_now(Some(30.0)) {
            Ok(write) => {
                crate::hotkeys::publish_saved_clip(app, &write, folder, "autosave", false, false);
                crate::recording::notice(app, format!("Auto-saved on game exit: the last 30 s of {left}"), "info");
            }
            // Instant replay is off: nothing to save.
            Err(e) => log::info!("[background] auto-save for {left} skipped: {e}"),
        }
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
    let applied = {
        let mut w = state.settings.write();
        let Some(p) = w.profile_by_id(&target).cloned() else { return };
        w.apply_profile_values(&p);
        state.engine.set_buffer_seconds(w.buffer_seconds);
        if let Err(e) = w.save() {
            log::warn!("[background] profile not saved: {e}");
        }
        (p.name.clone(), w.clone())
    };
    r.last_apply = Some(now);
    let _ = app.emit(crate::commands::EVT_SETTINGS, &applied.1);
    set_active_profile(app, Some(target));
    crate::recording::notice(app, format!("{} profile active ({exe})", applied.0), "info");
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
    let low_ram = p.available_ram_bytes < s.eco_ram_free_gbs as u64 * 1024 * 1024 * 1024;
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
                    format!("ECO: {}. Replay length {target} s for now", if low_battery { "battery low" } else { "little free memory" })
                } else {
                    format!("ECO off: the full {} s replay is back", s.buffer_seconds)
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
}
