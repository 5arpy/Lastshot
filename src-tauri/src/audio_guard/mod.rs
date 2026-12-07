//! Audio tab → Devices and the Audio guard: Lastshot keeps the user's
//! default devices, per-app outputs and microphones, volumes and mutes
//! where the user put them, and decides what to do when Windows (or
//! anything else) changes them: ask, put them back, or accept.
//!
//! - Event-driven: device notifications (IMMNotificationClient) and new
//!   audio sessions (IAudioSessionNotification) wake the guard thread; a
//!   slow 3 s tick catches what no event reports (an app moved by its own
//!   settings, new processes for remembered microphones).
//! - Every change is preceded by an automatic snapshot of the whole setup,
//!   and logged (time, what, from → to, who, what the guard did).
//! - Off by default: nothing is watched or touched until the user turns the
//!   guard on (remembered per-app microphones apply like "Send to" does).
//! - IPolicyConfig and IAudioPolicyConfigFactory are undocumented; when
//!   either fails the UI says so in plain words.
//! - Nothing changes silently: every automatic change (a default put back,
//!   an app moved back, strict mode's mute, a remembered volume, output or
//!   microphone, a slider left alone during ducking) goes into the list of
//!   automatic changes with an Undo, and an undone change is not redone.
//!   Questions never expire into an answer: they wait for the user, and are
//!   withdrawn only when the situation they ask about is gone.

pub mod calm;
pub mod keys;
pub mod model;
pub mod picks;
pub mod recovery;
pub mod store;
pub mod win;

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::audio_routing::app_output;
use crate::audio_routing::endpoints as devices;
use crate::commands::AppState;
pub use model::*;
use store::{now_ms, SnapshotMeta, Store};
use win::Event;

// Lastshot Plus: the guard's History and Snapshots commands and Auto-duck live in
// the private overlay (`pro/guard_plus.rs`), compiled here as a child module so it
// sees the guard's own state. The free build has no such module: the values the
// user saved for them stay in the settings file and nothing else happens.
#[cfg(feature = "pro")]
#[path = "../pro/guard_plus.rs"]
pub mod plus;
/// Whether this build ducks other apps while the mic is in use (the Plus overlay does).
const DUCK_BUILT: bool = cfg!(feature = "pro");

pub const EVT_GUARD: &str = "lastshot://audio-guard";
/// One automatic change, as it happens (payload: `AutoChange`), for the
/// in-app toast with Undo.
pub const EVT_AUTO: &str = "lastshot://audio-auto";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
enum Question {
    /// Windows (or someone) moved a default: `roles` of `flow` now on `new`.
    Default { flow: Flow, roles: Vec<Role>, mine: String, mine_name: String, new: String, new_name: String },
    /// An app's sessions are on `now` instead of `mine`: ONE question per
    /// app and output pair, however many of its processes are there.
    App { exe: String, pid: u32, pids: Vec<u32>, render: bool, mine: String, mine_name: String, now: String, now_name: String },
    /// The app keeps flipping between outputs (its own settings and our rule
    /// fight): Lastshot stopped and asks which one wins.
    Conflict { exe: String, pids: Vec<u32>, render: bool, mine: String, mine_name: String, others: String },
}

struct Pending {
    id: u64,
    q: Question,
    at: Instant,
    /// ms since 1970, for "asked 5 min ago".
    asked: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingView {
    pub id: u64,
    pub text: String,
    pub asked: u64,
    /// The four answers, naming the devices like the notification's buttons.
    pub restore: String,
    pub keep: String,
    pub always_restore: String,
    pub always_keep: String,
    /// "default" | "app" | "conflict" (a conflict has its own wording).
    pub kind: &'static str,
    pub title: String,
}

fn pending_view(p: &Pending) -> PendingView {
    let (restore, keep, always_restore) = question_buttons(&p.q);
    let (kind, always_keep) = match &p.q {
        Question::Default { .. } => ("default", format!("Always {}", lower_first(&keep))),
        Question::App { .. } => ("app", format!("Always {}", lower_first(&keep))),
        Question::Conflict { .. } => ("conflict", String::new()),
    };
    let (title, text) = question_text(&p.q);
    PendingView { id: p.id, text, asked: p.asked, restore, keep, always_restore, always_keep, kind, title }
}

#[derive(Default)]
struct GState {
    known_defaults: HashMap<(Flow, Role), String>,
    own_writes: HashMap<String, Instant>,
    last_device_event: Option<Instant>,
    pending: Vec<Pending>,
    next_id: u64,
    /// Keeps the guard calm: settle, answered, flips.
    calm: calm::Calm,
    /// pid → exe, muted by strict mode.
    strict_muted: HashMap<u32, String>,
    /// (pid, render) → the wrong device we already dealt with.
    handled: HashMap<(u32, bool), String>,
    /// Same for an app's Windows setting (its sound may not have moved yet).
    handled_setting: HashMap<(u32, bool), String>,
    /// pids whose remembered microphone / volume was applied.
    applied_input: HashSet<u32>,
    applied_volume: HashSet<u32>,
    last_fix: Option<(Instant, String)>,
    error: Option<String>,
    ducker: Ducker,
    /// pid → (exe, volume before ducking).
    ducked: HashMap<u32, (String, f32)>,
    /// Solo: the app, and the pids Lastshot muted for it.
    solo: Option<(String, Vec<u32>)>,
    /// pid → exe of the apps solo muted (for the crash-recovery file).
    solo_exe: HashMap<u32, String>,
    /// Lastshot muted the default microphone and it has not been unmuted.
    mic_muted: bool,
    /// pid → (exe path, start time) of every process the guard changed.
    ident: HashMap<u32, (String, u64)>,
    /// Automatic changes of this run, newest first.
    changes: Vec<AutoChange>,
    next_change: u64,
    /// (pid, render) the user put back by Undo: the guard leaves them alone
    /// until the process ends.
    hands_off: HashSet<(u32, bool)>,
    /// (flow, role, device) the user kept by Undo: not switched away from
    /// while it is the default.
    keep_default: HashSet<(Flow, Role, String)>,
    /// What Lastshot last wrote to each ducked app.
    duck_last: HashMap<u32, f32>,
    /// Apps whose volume someone moved while ducked: left alone until the duck ends.
    duck_hands_off: HashSet<u32>,
    /// Solo: apps the user unmuted by hand while solo was on.
    solo_hands_off: HashSet<u32>,
    /// The last thing the guard could not do, for the status line.
    last_fail: Option<(Instant, String)>,
    /// Why per-app devices can't be used here (read-only probe at start).
    routing_error: Option<String>,
    /// The last automatic-change toast, and how many were held back since.
    last_auto_toast: Option<Instant>,
    held_toasts: u32,
}

pub struct Guard {
    st: Mutex<GState>,
    tx: Mutex<Option<Sender<Event>>>,
    store: Store,
    app_id: String,
    /// What `pending.json` holds now (also orders the writes).
    pend: Mutex<recovery::Pending>,
    /// What the crashed run left, until `recover` has dealt with it. Every
    /// persist keeps it in the file, so nothing can overwrite it unread.
    crashed: Mutex<recovery::Pending>,
}

fn guard(app: &AppHandle) -> Option<tauri::State<'_, Arc<Guard>>> {
    app.try_state::<Arc<Guard>>()
}

fn settings(app: &AppHandle) -> GuardSettings {
    app.state::<AppState>().settings.read().audio_guard.clone()
}

fn save_settings(app: &AppHandle, g: GuardSettings) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut s = state.settings.read().clone();
    s.audio_guard = g;
    s.save()?;
    *state.settings.write() = s;
    Ok(())
}

fn emit(app: &AppHandle) {
    let _ = app.emit(EVT_GUARD, ());
}

fn ago(t: Option<Instant>) -> Option<u64> {
    t.map(|t| t.elapsed().as_millis() as u64)
}

fn short(exe: &str) -> &str {
    exe.strip_suffix(".exe").or_else(|| exe.strip_suffix(".EXE")).unwrap_or(exe)
}

/// id → name for the active devices of one flow.
fn active(flow: Flow) -> Vec<(String, String)> {
    devices::list_endpoints(flow == 0).into_iter().map(|e| (e.id, e.name)).collect()
}

fn name_of(id: &str) -> String {
    devices::list_endpoints(true)
        .into_iter()
        .chain(devices::list_endpoints(false))
        .find(|e| e.id == id)
        .map(|e| e.name)
        .unwrap_or_else(|| if id.is_empty() { "nothing".into() } else { "a device that is not connected".into() })
}

/// What the guard needs from Lastshot's virtual cables (Pro). A build
/// without cables never sets it: then there are no cables.
pub trait CableHooks: Send + Sync {
    /// Endpoint ids of every cable (both sides).
    fn endpoint_ids(&self) -> Vec<String>;
    /// The cable settings were replaced (a restored snapshot): apply them.
    fn reload(&self, app: &AppHandle);
}

static CABLE_HOOKS: std::sync::OnceLock<Box<dyn CableHooks>> = std::sync::OnceLock::new();

/// Called once by the cables module when it starts.
pub fn set_cable_hooks(h: Box<dyn CableHooks>) {
    let _ = CABLE_HOOKS.set(h);
}

fn cable_ids() -> HashSet<String> {
    CABLE_HOOKS.get().map(|h| h.endpoint_ids()).unwrap_or_default().into_iter().collect()
}

/// The output the user chose for `exe` ("Send to").
fn wanted_output(app: &AppHandle, exe: &str) -> Option<DevicePick> {
    app.state::<AppState>()
        .settings
        .read()
        .app_outputs
        .iter()
        .find(|r| r.exe.eq_ignore_ascii_case(exe))
        .map(|r| DevicePick { id: r.device_id.clone(), name: r.device_name.clone() })
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

/// The whole setup now. `patch` replaces one default (the value it had just
/// before a detected change), so the snapshot shows the setup before it.
fn live_snapshot(app: &AppHandle, reason: &str, patch: Option<(Flow, Role, &str)>) -> Snapshot {
    let names: HashMap<String, String> =
        devices::list_endpoints(true).into_iter().chain(devices::list_endpoints(false)).map(|e| (e.id, e.name)).collect();
    let mut defaults: Vec<SnapDefault> = devices::snapshot_defaults()
        .into_iter()
        .map(|d| SnapDefault { flow: d.flow, role: d.role, name: names.get(&d.id).cloned().unwrap_or_default(), id: d.id })
        .collect();
    if let Some((f, r, id)) = patch {
        if let Some(d) = defaults.iter_mut().find(|d| d.flow == f && d.role == r) {
            d.id = id.to_string();
            d.name = names.get(id).cloned().unwrap_or_default();
        }
    }
    let s = app.state::<AppState>().settings.read().clone();
    let g = s.audio_guard.clone();
    let mut apps: Vec<SnapApp> = Vec::new();
    fn add(apps: &mut Vec<SnapApp>, exe: &str) -> usize {
        if let Some(i) = apps.iter().position(|a| a.exe.eq_ignore_ascii_case(exe)) {
            return i;
        }
        apps.push(SnapApp { exe: exe.to_string(), ..Default::default() });
        apps.len() - 1
    }
    for r in &s.app_outputs {
        let i = add(&mut apps, &r.exe);
        apps[i].output = Some(DevicePick { id: r.device_id.clone(), name: r.device_name.clone() });
        apps[i].ruled = true;
    }
    for p in &g.apps {
        let i = add(&mut apps, &p.exe);
        apps[i].input = p.input.clone();
        apps[i].volume = p.volume;
        apps[i].mute = p.mute;
    }
    // Running apps: their live devices (including ones set outside
    // Lastshot), volume and mute, so a restore puts back exactly this.
    let names: HashMap<String, String> = names;
    let pick = |id: Option<String>| id.map(|id| DevicePick { name: names.get(&id).cloned().unwrap_or_default(), id });
    let mut seen: HashSet<String> = HashSet::new();
    for sess in win::sessions(false) {
        let i = add(&mut apps, &sess.exe);
        if seen.insert(sess.exe.to_lowercase()) {
            let ruled = s.app_outputs.iter().any(|r| r.exe.eq_ignore_ascii_case(&sess.exe));
            if !ruled {
                apps[i].output = pick(app_output::get_app_device(sess.pid, true).ok().flatten());
            }
            if apps[i].input.is_none() {
                apps[i].input = pick(app_output::get_app_device(sess.pid, false).ok().flatten());
            }
        }
        if sess.render && apps[i].volume.is_none() {
            apps[i].volume = Some(sess.volume);
            apps[i].mute = Some(sess.mute);
        }
    }
    apps.sort_by_key(|a| a.exe.to_lowercase());
    Snapshot {
        id: String::new(),
        name: None,
        time: now_ms(),
        reason: reason.to_string(),
        defaults,
        apps,
        cables: (!s.cables.is_null()).then(|| s.cables.clone()),
        guard: Some(g),
    }
}

/// An automatic snapshot before a change.
fn auto_snapshot(app: &AppHandle, reason: &str, patch: Option<(Flow, Role, &str)>) {
    if let Some(g) = guard(app) {
        let s = live_snapshot(app, reason, patch);
        g.store.auto(s);
    }
}

fn log(app: &AppHandle, kind: &str, what: String, from: String, to: String, who: Cause, action: &str) {
    if let Some(g) = guard(app) {
        g.store.log(&LogEntry { time: now_ms(), kind: kind.into(), what, from, to, who, action: action.into() });
    }
}

// ---------------------------------------------------------------------------
// Acting
// ---------------------------------------------------------------------------

fn mark_own(app: &AppHandle, key: String) {
    if let Some(g) = guard(app) {
        g.st.lock().own_writes.insert(key, Instant::now());
    }
}

fn set_error(app: &AppHandle, e: Option<String>) {
    if let Some(g) = guard(app) {
        g.st.lock().error = e;
    }
}

/// Makes `id` the default for `roles` (Lastshot's own write).
fn set_default(app: &AppHandle, flow: Flow, roles: &[Role], id: &str) -> Result<(), String> {
    for r in roles {
        mark_own(app, format!("d{flow}{r}"));
        if let Err(e) = devices::set_default_endpoint(id, *r) {
            // Shown for 2 min (status line) and logged; it no longer stays
            // red until a restart after the next write works. The words say
            // what to do, not only Windows' code.
            let name = active(flow).into_iter().find(|(i, _)| i == id).map(|(_, n)| n).unwrap_or_default();
            let plain = crate::audio_routing::owner::plain_default_error(&e, &name);
            failed(app, format!("Lastshot could not change the default {}: {plain}", flow_name(flow)));
            return Err(plain);
        }
    }
    if let Some(g) = guard(app) {
        let mut st = g.st.lock();
        st.last_fail = None;
        for r in roles {
            st.known_defaults.insert((flow, *r), id.to_string());
        }
    }
    Ok(())
}

fn set_app_device(app: &AppHandle, pid: u32, render: bool, id: Option<&str>) -> Result<(), String> {
    mark_own(app, format!("a{pid}{render}"));
    // One failed move is not "the guard is broken": it shows for a while in
    // the status line and in the log, and the next move may work.
    let r = app_output::set_app_device(pid, render, id).inspect_err(|e| failed(app, format!("Lastshot could not move an app's sound ({e})")));
    if r.is_ok() {
        // Its setting is now ours: the next change to it is news again.
        if let Some(g) = guard(app) {
            g.st.lock().handled_setting.remove(&(pid, render));
        }
    }
    r
}

fn fixed(app: &AppHandle, text: String) {
    if let Some(g) = guard(app) {
        g.st.lock().last_fix = Some((Instant::now(), text));
    }
}

fn failed(app: &AppHandle, text: String) {
    log::warn!("[audio-guard] {text}");
    if let Some(g) = guard(app) {
        g.st.lock().last_fail = Some((Instant::now(), text));
    }
}

/// Lists one automatic change. Unless `quiet` (a rule the user set, doing
/// what they asked), the app shows it as a toast with Undo, and so does
/// Windows when "Tell me when Lastshot fixes something" is on.
fn note_auto(app: &AppHandle, text: String, undo: Option<Undo>, quiet: bool) -> Option<u64> {
    let g = guard(app)?;
    let c = {
        let mut st = g.st.lock();
        st.next_change += 1;
        let c = AutoChange { id: st.next_change, time: now_ms(), text, undo, undone: false, quiet };
        push_change(&mut st.changes, c.clone());
        c
    };
    if !quiet {
        // A device that flaps (Bluetooth, a dock) can make several changes
        // in a few seconds: one toast, then the rest are counted and summed
        // up once it is calm (all of them stay in the list with Undo).
        let show = {
            let mut st = g.st.lock();
            if st.last_auto_toast.is_some_and(|t| t.elapsed() < AUTO_TOAST_HOLD) {
                st.held_toasts += 1;
                false
            } else {
                st.last_auto_toast = Some(Instant::now());
                true
            }
        };
        if show {
            let _ = app.emit(EVT_AUTO, &c);
            if settings(app).notify_restores {
                undo_toast(app, &c);
            }
        }
    }
    emit(app);
    Some(c.id)
}

/// One toast per this long for automatic changes.
const AUTO_TOAST_HOLD: Duration = Duration::from_secs(10);

/// After a burst: "N more changes", once the hold is over (3 s tick).
fn flush_held_toasts(app: &AppHandle) {
    let Some(g) = guard(app) else { return };
    let n = {
        let mut st = g.st.lock();
        if st.held_toasts == 0 || st.last_auto_toast.is_some_and(|t| t.elapsed() < AUTO_TOAST_HOLD) {
            return;
        }
        st.last_auto_toast = Some(Instant::now());
        std::mem::take(&mut st.held_toasts)
    };
    let c = AutoChange {
        id: 0,
        time: now_ms(),
        text: format!("{n} more automatic change{} to your sound. Each one is in Audio › Devices, with Undo.", if n == 1 { "" } else { "s" }),
        undo: None,
        undone: false,
        quiet: false,
    };
    let _ = app.emit(EVT_AUTO, &c);
    if settings(app).notify_restores {
        undo_toast(app, &c);
    }
}

/// For the per-app output rules (audio_routing): listed quietly, with Undo.
/// Copies of the same app the rule moves within a few seconds share one
/// entry, so its Undo puts all of them back.
pub fn note_rule_change(app: &AppHandle, text: String, undo: Undo) {
    if let (Some(g), Undo::AppDevice { exe, pids, render, set, .. }) = (guard(app), &undo) {
        let now = now_ms();
        let mut st = g.st.lock();
        let joined = st.changes.iter_mut().take(6).any(|c| {
            if c.undone || now.saturating_sub(c.time) > 5000 {
                return false;
            }
            match &mut c.undo {
                Some(Undo::AppDevice { exe: e2, pids: p2, render: r2, set: s2, .. }) if e2.eq_ignore_ascii_case(exe) && r2 == render && s2 == set => {
                    for p in pids {
                        if !p2.contains(p) {
                            p2.push(*p);
                        }
                    }
                    true
                }
                _ => false,
            }
        });
        if joined {
            return;
        }
    }
    note_auto(app, text, Some(undo), true);
}

/// A Windows notification for one automatic change, with an Undo button.
fn undo_toast(app: &AppHandle, c: &AutoChange) {
    if test_instance() {
        return;
    }
    #[cfg(windows)]
    {
        use tauri_winrt_notification::Toast;
        let Some(g) = guard(app) else { return };
        let h = app.clone();
        let id = c.id;
        let mut t = Toast::new(&g.app_id).title("Lastshot changed your sound").text1(&c.text).sound(None);
        if c.undo.is_some() {
            t = t.add_button("Undo", "undo");
        }
        let r = t
            .on_activated(move |action| {
                if action.as_deref() == Some("undo") {
                    let h2 = h.clone();
                    std::thread::spawn(move || {
                        if let Err(e) = undo(&h2, id) {
                            notify(&h2, "Sound", &format!("Could not undo it: {e}"));
                        }
                    });
                }
                Ok(())
            })
            .show();
        if let Err(e) = r {
            log::warn!("[audio-guard] notification not shown: {e:?}");
        }
    }
    #[cfg(not(windows))]
    let _ = (app, c);
}

/// Puts one automatic change back, and keeps the guard from redoing it.
/// Only if it is still what Lastshot set: a late Undo (an old Windows
/// notification, a toast left open) never overwrites a newer change.
pub fn undo(app: &AppHandle, id: u64) -> Result<(), String> {
    let g = guard(app).ok_or("Not ready")?;
    let c = g.st.lock().changes.iter().find(|c| c.id == id).cloned().ok_or("That change is no longer listed")?;
    if c.undone {
        return Err("Already undone".into());
    }
    let u = c.undo.clone().ok_or("This one can't be undone")?;
    let defaults: HashMap<(Flow, Role), String> = devices::snapshot_defaults().into_iter().map(|d| ((d.flow, d.role), d.id)).collect();
    let alive: HashSet<u32> = app_output::processes().into_iter().map(|(p, _)| p).collect();
    let sessions = win::sessions(false);
    let default_of = |f: Flow, r: Role| defaults.get(&(f, r)).cloned();
    let app_device = |p: u32, render: bool| alive.contains(&p).then(|| app_output::get_app_device(p, render).ok().flatten());
    let volume = |p: u32| sessions.iter().find(|s| s.pid == p && s.render).map(|s| (s.volume, s.mute));
    let strict = |p: u32| g.st.lock().strict_muted.contains_key(&p);
    let ours = undo_check(&u, &Live { default_of: &default_of, app_device: &app_device, volume: &volume, strict_muted: &strict })?;
    auto_snapshot(app, "Before undoing an automatic change", None);
    let (what, to) = match &u {
        Undo::Default { flow, roles, id, name, .. } => {
            set_default(app, *flow, roles, id)?;
            let mut st = g.st.lock();
            for r in roles {
                st.keep_default.insert((*flow, *r, id.clone()));
            }
            (format!("Default {} device", flow_name(*flow)), name.clone())
        }
        Undo::AppDevice { exe, render, id, name, .. } => {
            let mut done = 0;
            let mut last_err = None;
            for pid in &ours {
                {
                    // The guard (and the per-app rule's watcher, which marks
                    // the process done) must not send it straight back.
                    let mut st = g.st.lock();
                    st.hands_off.insert((*pid, *render));
                    st.applied_input.insert(*pid);
                }
                match set_app_device(app, *pid, *render, id.as_deref()) {
                    Ok(()) => done += 1,
                    Err(e) => last_err = Some(e),
                }
            }
            if done == 0 {
                return Err(last_err.unwrap_or_else(|| format!("{} did not move", short(exe))));
            }
            let shown = if name.is_empty() { id.as_deref().map(name_of).unwrap_or_else(|| "the Windows default".into()) } else { name.clone() };
            (short(exe).to_string(), shown)
        }
        Undo::Unmute { exe, pid } => {
            g.st.lock().hands_off.insert((*pid, true));
            unmute_strict(app, *pid);
            (short(exe).to_string(), "not muted".into())
        }
        Undo::Volume { exe, pid, volume, mute, .. } => {
            if win::set_pid_volume(*pid, *volume, *mute, false) == 0 {
                return Err(format!("{} is not playing any more", short(exe)));
            }
            (short(exe).to_string(), volume.map(|v| format!("{}%", (v * 100.0).round())).unwrap_or_else(|| "as it was".into()))
        }
    };
    if let Some(x) = g.st.lock().changes.iter_mut().find(|x| x.id == id) {
        x.undone = true;
    }
    log(app, "undo", what, c.text.clone(), to, Cause::User, "undone (your click)");
    emit(app);
    Ok(())
}

// ---------------------------------------------------------------------------
// Questions wait for the user (and survive a restart)
// ---------------------------------------------------------------------------

#[derive(Serialize, serde::Deserialize)]
struct SavedQuestion {
    q: Question,
    asked: u64,
}

/// Only default-device questions are kept across a restart: an app's
/// question names a process that is gone after a restart anyway.
fn save_questions(app: &AppHandle) {
    let Some(g) = guard(app) else { return };
    let list: Vec<SavedQuestion> = g
        .st
        .lock()
        .pending
        .iter()
        .filter(|p| matches!(p.q, Question::Default { .. }))
        .map(|p| SavedQuestion { q: p.q.clone(), asked: p.asked })
        .collect();
    let path = g.store.dir().join("questions.json");
    let r = match serde_json::to_vec_pretty(&list) {
        Ok(b) => crate::paths::write_atomic(&path, &b).map_err(|e| e.to_string()),
        Err(e) => Err(e.to_string()),
    };
    if let Err(e) = r {
        log::warn!("[audio-guard] could not keep the open questions: {e}");
    }
}

/// At start: the questions the last run left open, if they still apply.
fn load_questions(app: &AppHandle) {
    let Some(g) = guard(app) else { return };
    let path = g.store.dir().join("questions.json");
    let Some(list) = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Vec<SavedQuestion>>(&b).ok()) else { return };
    {
        let mut st = g.st.lock();
        for s in list {
            st.next_id += 1;
            let id = st.next_id;
            st.pending.push(Pending { id, q: s.q, at: Instant::now(), asked: s.asked });
        }
    }
    withdraw_stale(app);
}

/// Pure: is the situation a question asks about still there?
fn still_applies(q: &Question, defaults: &HashMap<(Flow, Role), String>, alive: &HashSet<u32>, app_now: &dyn Fn(u32, bool) -> Option<String>) -> bool {
    match q {
        // The default is still the one it asks about (not back on the user's, not moved on).
        Question::Default { flow, roles, new, .. } => roles.iter().any(|r| defaults.get(&(*flow, *r)) == Some(new)),
        // The process still runs and is still not on its device.
        Question::App { pids, render, mine, .. } => pids.iter().any(|p| alive.contains(p) && app_now(*p, *render).as_deref() != Some(mine.as_str())),
        // A conflict stays until the app is gone (or the user answers).
        Question::Conflict { pids, .. } => pids.iter().any(|p| alive.contains(p)),
    }
}

/// Withdraws questions whose situation is gone (the default changed again,
/// the app ended or is back on its device). Never answers them.
fn withdraw_stale(app: &AppHandle) {
    let Some(g) = guard(app) else { return };
    if g.st.lock().pending.is_empty() {
        return;
    }
    let alive: HashSet<u32> = app_output::processes().into_iter().map(|(p, _)| p).collect();
    let sessions = win::settled(win::sessions(false));
    let app_now = |pid: u32, render: bool| sessions.iter().find(|s| s.pid == pid && s.render == render).map(|s| s.device_id.clone());
    let gone: Vec<(u64, u32, String)> = {
        let st = g.st.lock();
        st.pending
            .iter()
            .filter(|p| !still_applies(&p.q, &st.known_defaults, &alive, &app_now))
            .map(|p| (p.id, if let Question::App { pid, .. } = &p.q { *pid } else { 0 }, question_text(&p.q).1))
            .collect()
    };
    // An app that ended takes its conflict (and its pause) with it.
    let ended: Vec<String> = {
        let st = g.st.lock();
        st.pending
            .iter()
            .filter(|p| gone.iter().any(|x| x.0 == p.id))
            .filter_map(|p| if let Question::Conflict { exe, .. } = &p.q { Some(exe.clone()) } else { None })
            .collect()
    };
    for exe in &ended {
        g.st.lock().calm.forget_app(exe);
        if let Some(e) = app.try_state::<crate::audio_routing::EngineState>() {
            e.lock().resume(exe);
        }
    }
    if gone.is_empty() {
        return;
    }
    g.st.lock().pending.retain(|p| !gone.iter().any(|x| x.0 == p.id));
    for (_, pid, text) in &gone {
        log::info!("[audio-guard] question withdrawn (no longer applies): {text}");
        if *pid != 0 {
            unmute_strict(app, *pid);
        }
    }
    save_questions(app);
    emit(app);
}

/// Test copies (LASTSHOT_TEST_INSTANCE=1) show nothing on the desktop.
fn test_instance() -> bool {
    std::env::var("LASTSHOT_TEST_INSTANCE").as_deref() == Ok("1")
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    crate::toast::show(app, title, body);
}

/// A notification with buttons. It never takes focus; in a full-screen game
/// Windows holds it in the notification center.
fn ask_toast(app: &AppHandle, id: u64, title: &str, body: &str, labels: (String, String, String)) -> Option<()> {
    if test_instance() {
        return None;
    }
    #[cfg(windows)]
    {
        use tauri_winrt_notification::Toast;
        let g = guard(app)?;
        let h = app.clone();
        let toast = Toast::new(&g.app_id)
            .title(title)
            .text1(body)
            .sound(if crate::toast::sound_on(app) { Some(tauri_winrt_notification::Sound::Default) } else { None })
            .add_button(&labels.0, &format!("{id}:restore"))
            .add_button(&labels.1, &format!("{id}:keep"))
            .add_button(&labels.2, &format!("{id}:alwaysRestore"))
            .on_activated(move |action| {
                if let Some(a) = action {
                    let mut it = a.splitn(2, ':');
                    if let (Some(Ok(id)), Some(choice)) = (it.next().map(|x| x.parse::<u64>()), it.next()) {
                        let h2 = h.clone();
                        let choice = choice.to_string();
                        std::thread::spawn(move || {
                            let _ = answer(&h2, id, &choice);
                        });
                    }
                }
                Ok(())
            });
        if let Err(e) = toast.show() {
            log::warn!("[audio-guard] notification not shown: {e:?}");
            return None;
        }
        return Some(());
    }
    #[allow(unreachable_code)]
    {
        let _ = (app, id, title, body);
        None
    }
}

/// A device name short enough for a notification button.
/// The two device names for a pair of buttons: when their first words differ
/// ("VB1 (VB-Audio Voicemeeter VAIO)" vs "VB3 (...)"), just those, so a button
/// reads in full; otherwise the usual shortening.
fn button_pair(a: &str, b: &str) -> (String, String) {
    let head = |n: &str| n.trim().split(" (").next().unwrap_or("").trim().to_string();
    let (ha, hb) = (head(a), head(b));
    if !ha.is_empty() && !hb.is_empty() && ha != hb && ha.chars().count() <= 22 && hb.chars().count() <= 22 {
        (ha, hb)
    } else {
        (button_name(a), button_name(b))
    }
}

fn lower_first(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_lowercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

fn button_name(name: &str) -> String {
    let n = name.trim();
    if n.chars().count() > 22 {
        format!("{}…", n.chars().take(21).collect::<String>().trim_end())
    } else {
        n.to_string()
    }
}

/// The three buttons of a question name the devices, so the choice is clear
/// without reading the body: "Use {mine}", "Keep {new}", "Always use {mine}".
fn question_buttons(q: &Question) -> (String, String, String) {
    let (mine, new) = match q {
        Question::Default { mine_name, new_name, .. } => button_pair(mine_name, new_name),
        Question::App { mine_name, now_name, .. } => button_pair(mine_name, now_name),
        Question::Conflict { exe, mine_name, .. } => {
            let app = short(exe);
            return (format!("Use {}", button_name(mine_name.split(" (").next().filter(|h| !h.is_empty()).unwrap_or(mine_name))), format!("Leave {} alone", button_name(app)), "Remove the rule".to_string());
        }
    };
    (format!("Use {mine}"), format!("Keep {new}"), format!("Always use {mine}"))
}

fn question_text(q: &Question) -> (String, String) {
    match q {
        Question::Default { flow, new_name, mine_name, roles, .. } => (
            format!("Windows changed your default {}", if *flow == 0 { "output" } else { "microphone" }),
            format!(
                "{}{} is now the default. Yours was {}.",
                new_name,
                if roles == &[2] { " (communications)" } else { "" },
                mine_name
            ),
        ),
        Question::Conflict { exe, render, mine_name, others, .. } => (
            format!("{} uses two outputs", short(exe)),
            format!(
                "{app} keeps switching between {others} ({verb}). Lastshot stopped moving it. Your rule says {mine_name}.",
                app = short(exe),
                verb = if *render { "playback" } else { "recording" },
            ),
        ),
        Question::App { exe, render, now_name, mine_name, .. } => {
            // "VB3 instead of VB1" when the first words tell them apart; the full names otherwise.
            let (now_s, mine_s) = {
                let (m, n) = button_pair(mine_name, now_name);
                if m.ends_with('…') || n.ends_with('…') { (now_name.clone(), mine_name.clone()) } else { (n, m) }
            };
            (
            format!("{} moved", short(exe)),
            format!(
                "{} now {} {} instead of {}.",
                short(exe),
                if *render { "plays on" } else { "records from" },
                now_s,
                mine_s
            ),
        )}
    }
}

/// If an open question already covers `q`'s app and output pair, folds `q`
/// into it (its id stays) and says whether anything changed; None = a new
/// question is needed.
fn merge_question(pending: &mut [Pending], q: &Question) -> Option<bool> {
    match q {
        Question::App { exe, render, mine, pids, now, now_name, .. } => {
            for p in pending.iter_mut() {
                if let Question::App { exe: e2, render: r2, mine: m2, pids: ps, now: n2, now_name: nn2, .. } = &mut p.q {
                    if e2.eq_ignore_ascii_case(exe) && r2 == render && m2 == mine {
                        let mut changed = false;
                        for x in pids {
                            if !ps.contains(x) {
                                ps.push(*x);
                                changed = true;
                            }
                        }
                        if n2 != now {
                            *n2 = now.clone();
                            *nn2 = now_name.clone();
                            changed = true;
                        }
                        return Some(changed);
                    }
                }
            }
            None
        }
        Question::Conflict { exe, render, .. } => pending
            .iter()
            .any(|p| matches!(&p.q, Question::Conflict { exe: e2, render: r2, .. } if e2.eq_ignore_ascii_case(exe) && r2 == render))
            .then_some(false),
        Question::Default { .. } => None,
    }
}

fn ask(app: &AppHandle, q: Question) {
    let Some(g) = guard(app) else { return };
    // Windows moves the three roles one by one: one question for all.
    {
        let mut st = g.st.lock();
        if let Question::Default { flow, roles, new, .. } = &q {
            for p in st.pending.iter_mut() {
                if let Question::Default { flow: f2, roles: r2, new: n2, .. } = &mut p.q {
                    if f2 == flow && n2 == new && p.at.elapsed() < Duration::from_secs(3) {
                        for r in roles {
                            if !r2.contains(r) {
                                r2.push(*r);
                            }
                        }
                        return;
                    }
                }
            }
        }
    }
    // One question per app and output pair: more processes join it, a new
    // output replaces its text, and the id (so the banner) stays.
    {
        let mut st = g.st.lock();
        if let Some(changed) = merge_question(&mut st.pending, &q) {
            drop(st);
            if changed {
                emit(app);
            }
            return;
        }
    }
    let id = {
        let mut st = g.st.lock();
        st.next_id += 1;
        st.next_id
    };
    let (title, body) = question_text(&q);
    if ask_toast(app, id, &title, &body, question_buttons(&q)).is_none() {
        log::info!("[audio-guard] question {id} is in the Audio tab only");
    }
    g.st.lock().pending.push(Pending { id, q, at: Instant::now(), asked: now_ms() });
    save_questions(app);
    emit(app);
}

/// The user's answer to a question: "restore", "keep", "alwaysRestore",
/// "alwaysKeep".
pub fn answer(app: &AppHandle, id: u64, choice: &str) -> Result<(), String> {
    let g = guard(app).ok_or("Not ready")?;
    let p = {
        let mut st = g.st.lock();
        let i = st.pending.iter().position(|p| p.id == id).ok_or("That question was already answered")?;
        st.pending.remove(i)
    };
    save_questions(app);
    if let Question::Conflict { exe, pids, render, mine, mine_name, .. } = &p.q {
        return answer_conflict(app, exe, pids, *render, mine, mine_name, choice);
    }
    let restore = choice == "restore" || choice == "alwaysRestore";
    let always = choice.starts_with("always");
    if always {
        let mut gs = settings(app);
        let pol = if restore { Policy::Restore } else { Policy::Accept };
        match &p.q {
            Question::Default { new, .. } => {
                gs.device_rules.retain(|r| &r.device_id != new);
                gs.device_rules.push(DeviceRule { device_id: new.clone(), policy: pol });
            }
            Question::App { exe, .. } => gs.app_mut(exe).policy = Some(pol),
            Question::Conflict { .. } => {}
        }
        auto_snapshot(app, "Before remembering your answer", None);
        save_settings(app, gs)?;
    }
    match &p.q {
        Question::Default { flow, roles, mine, mine_name, new_name, .. } => {
            let what = format!("Default {} device", flow_name(*flow));
            if restore {
                auto_snapshot(app, "Before putting your default back", None);
                set_default(app, *flow, roles, mine)?;
                fixed(app, format!("Put your default {} back on {mine_name}", flow_name(*flow)));
            } else if let Question::Default { new, new_name, .. } = &p.q {
                // "Keep" is the user's pick in Windows: it becomes the preferred one, so the guard
                // never asks about (or fights) the same choice again.
                let mut gs = settings(app);
                gs.prefer_first(*flow, roles, &DevicePick { id: new.clone(), name: new_name.clone() });
                save_settings(app, gs)?;
            }
            log(app, "default", what, new_name.clone(), if restore { mine_name.clone() } else { new_name.clone() }, Cause::User, if restore { "restored (your answer)" } else { "kept (your answer)" });
        }
        Question::Conflict { .. } => {}
        Question::App { exe, pids, render, mine, mine_name, now, now_name, .. } => {
            // The answer is final for this app and output pair.
            g.st.lock().calm.answered(now_ms(), &calm::Pair::new(exe, *render, mine, now));
            if restore {
                auto_snapshot(app, &format!("Before moving {} back", short(exe)), None);
                let mut last_err = None;
                let mut moved = 0;
                for pid in pids {
                    match set_app_device(app, *pid, *render, Some(mine)) {
                        Ok(()) => moved += 1,
                        Err(e) => last_err = Some(e),
                    }
                }
                if moved == 0 {
                    // Never leave the app muted because the move failed.
                    for pid in pids {
                        unmute_strict(app, *pid);
                    }
                    if let Some(e) = last_err {
                        return Err(e);
                    }
                }
                fixed(app, format!("Moved {} back to {mine_name}", short(exe)));
            }
            for pid in pids {
                unmute_strict(app, *pid);
            }
            log(
                app,
                if *render { "app-output" } else { "app-input" },
                short(exe).to_string(),
                now_name.clone(),
                if restore { mine_name.clone() } else { now_name.clone() },
                Cause::User,
                if restore { "restored (your answer)" } else { "kept (your answer)" },
            );
        }
    }
    emit(app);
    Ok(())
}

/// The user's choice after an app was found fighting its rule.
fn answer_conflict(app: &AppHandle, exe: &str, pids: &[u32], render: bool, mine: &str, mine_name: &str, choice: &str) -> Result<(), String> {
    let g = guard(app).ok_or("Not ready")?;
    let kind = if render { "app-output" } else { "app-input" };
    let name = short(exe).to_string();
    g.st.lock().calm.settle(exe, render);
    let engine = app.try_state::<crate::audio_routing::EngineState>();
    match choice {
        "restore" => {
            if let Some(e) = &engine {
                e.lock().resume(exe);
            }
            auto_snapshot(app, &format!("Before moving {name} to {mine_name}"), None);
            for pid in pids {
                let _ = set_app_device(app, *pid, render, Some(mine));
            }
            fixed(app, format!("Moved {name} to {mine_name}"));
            log(app, kind, name, "two outputs".into(), mine_name.to_string(), Cause::User, "your rule wins (your answer)");
        }
        "alwaysRestore" => {
            // Stop sending it: the rule goes, the app uses its own output.
            let st = app.state::<AppState>();
            let mut s = st.settings.read().clone();
            if crate::audio_routing::upsert_rule(&mut s.app_outputs, exe, None) {
                s.save()?;
                *st.settings.write() = s;
            }
            if let Some(e) = &engine {
                e.lock().resume(exe);
            }
            log(app, kind, name, mine_name.to_string(), "its own output".into(), Cause::User, "rule removed (your answer)");
        }
        _ => {
            log(app, kind, name, mine_name.to_string(), "left alone".into(), Cause::User, "left alone (your answer)");
        }
    }
    emit(app);
    Ok(())
}

/// A per-app output rule was added, changed or removed: what the guard
/// learned about that app (answers, conflicts) starts over.
pub fn rule_changed(app: &AppHandle, exe: &str) {
    if let Some(g) = guard(app) {
        g.st.lock().calm.forget_app(exe);
        let had = g.st.lock().pending.iter().any(|p| matches!(&p.q, Question::Conflict { exe: e, .. } | Question::App { exe: e, .. } if e.eq_ignore_ascii_case(exe)));
        if had {
            g.st.lock().pending.retain(|p| !matches!(&p.q, Question::Conflict { exe: e, .. } | Question::App { exe: e, .. } if e.eq_ignore_ascii_case(exe)));
            save_questions(app);
            emit(app);
        }
    }
}

/// The app keeps flipping between outputs: stop acting on it (both the rule
/// and the guard) and ask once which one wins.
fn raise_conflict(app: &AppHandle, exe: &str, render: bool, want: &DevicePick, want_id: &str, sessions: &[win::Session]) {
    let mine_name = want.name.clone();
    let mut others: Vec<String> = Vec::new();
    let mut pids = Vec::new();
    for s in sessions.iter().filter(|s| s.render == render && s.exe.eq_ignore_ascii_case(exe)) {
        let n = name_of(&s.device_id);
        if !others.contains(&n) {
            others.push(n);
        }
        pids.push(s.pid);
    }
    if let Some(e) = app.try_state::<crate::audio_routing::EngineState>() {
        e.lock().pause(exe);
    }
    log::warn!("[audio-guard] {exe} keeps flipping between {}: stopped fighting", others.join(" / "));
    log(app, if render { "app-output" } else { "app-input" }, short(exe).to_string(), mine_name.clone(), others.join(" / "), Cause::Guard, "keeps flipping: stopped, asked");
    // "VB1 and VB3" when the first words tell the outputs apart.
    let heads: Vec<String> = others.iter().map(|n| n.split(" (").next().unwrap_or(n).trim().to_string()).collect();
    let distinct = heads.iter().all(|h| !h.is_empty() && h.chars().count() <= 22) && heads.iter().collect::<HashSet<_>>().len() == heads.len();
    let (others_txt, mine_txt) = if distinct {
        (heads.join(" and "), mine_name.split(" (").next().unwrap_or(&mine_name).trim().to_string())
    } else {
        (others.join(" and "), mine_name)
    };
    ask(app, Question::Conflict { exe: exe.to_string(), pids, render, mine: want_id.to_string(), mine_name: mine_txt, others: others_txt });
}

fn unmute_strict(app: &AppHandle, pid: u32) {
    let Some(g) = guard(app) else { return };
    let was = g.st.lock().strict_muted.remove(&pid);
    if let Some(exe) = was {
        win::set_pid_volume(pid, None, Some(false), true);
        persist(app);
        log(app, "app-volume", short(&exe).to_string(), "muted".into(), "not muted".into(), Cause::Guard, "unmuted (strict mode)");
    }
}

// ---------------------------------------------------------------------------
// Reacting
// ---------------------------------------------------------------------------

fn on_default_changed(app: &AppHandle, flow: Flow, role: Role, new: String) {
    let Some(g) = guard(app) else { return };
    let (prev, since_dev, since_own) = {
        let mut st = g.st.lock();
        let prev = st.known_defaults.insert((flow, role), new.clone());
        (prev, ago(st.last_device_event), ago(st.own_writes.get(&format!("d{flow}{role}")).copied()))
    };
    if prev.as_deref() == Some(new.as_str()) {
        return;
    }
    let gs = settings(app);
    if !gs.enabled {
        return;
    }
    let cause = classify(since_dev, since_own);
    if cause == Cause::Guard {
        return;
    }
    // A default the user moved anywhere else ends an earlier "keep this one" (Undo).
    g.st.lock().keep_default.retain(|(f, r, id)| !(*f == flow && *r == role && *id != new));
    // What the user wants here: the first connected preferred device, or
    // (no preference set) what it was before.
    let wanted = match gs.preferred(flow, role) {
        Some(p) => pick_connected(&p.order, &active(flow)).map(|(_, id)| id),
        None => prev.clone(),
    };
    let Some(wanted) = wanted.filter(|w| !w.is_empty()) else { return };
    if wanted == new {
        return;
    }
    let is_cable = cable_ids().contains(&new);
    let picked = gs.preferred(flow, role).is_some_and(|p| p.order.iter().any(|d| d.id == new));
    let decision = decide(cause, gs.policy_for(None, Some(&new)), is_cable, picked);
    let (new_name, mine_name) = (name_of(&new), name_of(&wanted));
    let what = format!("Default {} device ({})", flow_name(flow), role_name(role));
    auto_snapshot(app, &format!("Before: {what} changed"), prev.as_deref().map(|p| (flow, role, p)));
    match decision {
        Decision::Ignore => {}
        Decision::Restore => {
            let action = match set_default(app, flow, &[role], &wanted) {
                Ok(()) => {
                    let who = if cause == Cause::Windows { "Windows" } else { "Something" };
                    let text = format!("Fixed: {who} switched your {} to {new_name}", flow_name(flow));
                    fixed(app, text.clone());
                    // One entry per switch: Windows moves the three roles one by
                    // one, so a role that follows within 3 s joins the first
                    // one's entry (and its Undo puts all of them back).
                    let joined = {
                        let mut st = g.st.lock();
                        let now = now_ms();
                        st.changes.iter_mut().take(4).any(|c| {
                            if c.undone || now.saturating_sub(c.time) > 3000 {
                                return false;
                            }
                            match &mut c.undo {
                                Some(Undo::Default { flow: f, roles, id, set, .. }) if *f == flow && *id == new && *set == wanted => {
                                    if !roles.contains(&role) {
                                        roles.push(role);
                                    }
                                    true
                                }
                                _ => false,
                            }
                        })
                    };
                    if !joined {
                        note_auto(
                            app,
                            format!("{who} switched your {} to {new_name}; Lastshot put it back on {mine_name}", flow_name(flow)),
                            Some(Undo::Default { flow, roles: vec![role], id: new.clone(), name: new_name.clone(), set: wanted.clone() }),
                            false,
                        );
                    }
                    "restored"
                }
                Err(e) => {
                    let text = format!("Lastshot could not put your {} back on {mine_name} ({e}). It stays on {new_name}.", flow_name(flow));
                    failed(app, text.clone());
                    note_auto(app, text, None, false);
                    "could not restore"
                }
            };
            log(app, "default", what, new_name, mine_name, cause, action);
        }
        Decision::Ask => {
            log(app, "default", what, mine_name.clone(), new_name.clone(), cause, "asked");
            ask(app, Question::Default { flow, roles: vec![role], mine: wanted, mine_name, new, new_name });
        }
        Decision::Accept => log(app, "default", what, mine_name, new_name, cause, "kept (your setting)"),
    }
    emit(app);
}

/// Puts each default on the first connected preferred device (after a
/// device came or went).
fn apply_preferred(app: &AppHandle, gs: &GuardSettings) {
    let Some(g) = guard(app) else { return };
    for p in &gs.defaults {
        let Some((pick, id)) = pick_connected(&p.order, &active(p.flow)) else { continue };
        let roles: Vec<Role> = p
            .roles()
            .iter()
            .copied()
            .filter(|r| g.st.lock().known_defaults.get(&(p.flow, *r)) != Some(&id))
            // The user undid a switch and kept this default: leave it.
            .filter(|r| {
                let st = g.st.lock();
                let now = st.known_defaults.get(&(p.flow, *r)).cloned().unwrap_or_default();
                !st.keep_default.contains(&(p.flow, *r, now))
            })
            .collect();
        if roles.is_empty() {
            continue;
        }
        let from = g.st.lock().known_defaults.get(&(p.flow, roles[0])).cloned().unwrap_or_default();
        // A device event is Windows' doing: the policy decides, like any change.
        let decision = decide(Cause::Windows, gs.policy_for(None, Some(&from)), cable_ids().contains(&from), false);
        if decision != Decision::Restore {
            continue; // on_default_changed already asked or accepted
        }
        auto_snapshot(app, "Before switching to your preferred device", None);
        let what = format!("Default {} device", flow_name(p.flow));
        if set_default(app, p.flow, &roles, &id).is_ok() {
            fixed(app, format!("Switched your {} to {}", flow_name(p.flow), pick.name));
            note_auto(
                app,
                format!("Switched your {} from {} to {}, your preferred device", flow_name(p.flow), name_of(&from), pick.name),
                (!from.is_empty()).then(|| Undo::Default { flow: p.flow, roles: roles.clone(), id: from.clone(), name: name_of(&from), set: id.clone() }),
                false,
            );
            log(app, "default", what, name_of(&from), pick.name.clone(), Cause::Guard, "switched to your preferred device");
        }
    }
}

/// Apps on the wrong device; remembered microphones and volumes for new
/// processes.
fn check_apps(app: &AppHandle) {
    let Some(g) = guard(app) else { return };
    let gs = settings(app);
    let all_sessions = win::sessions(false);
    let sessions = win::settled(all_sessions.clone());
    let procs = app_output::processes();
    let alive: HashSet<u32> = procs.iter().map(|(p, _)| *p).collect();
    {
        let mut st = g.st.lock();
        st.handled.retain(|(p, _), _| alive.contains(p));
        st.handled_setting.retain(|(p, _), _| alive.contains(p));
        st.applied_input.retain(|p| alive.contains(p));
        st.applied_volume.retain(|p| alive.contains(p));
        st.strict_muted.retain(|p, _| alive.contains(p));
        st.hands_off.retain(|(p, _)| alive.contains(p));
        st.solo_hands_off.retain(|p| alive.contains(p));
    }
    // An app that ended takes its mute with it: forget it in the recovery file too.
    persist(app);
    // ...and what the guard learned about it (answers, flips).
    {
        let live: HashSet<String> = procs.iter().map(|(_, e)| e.to_lowercase()).collect();
        let mut st = g.st.lock();
        for a in st.calm.apps() {
            if !live.contains(&a) {
                st.calm.forget_app(&a);
            }
        }
    }
    let now_t = now_ms();
    // Remembered microphones: once per new process (like "Send to").
    for (pid, exe) in &procs {
        let Some(pick) = gs.app(exe).and_then(|a| a.input.clone()) else { continue };
        if !g.st.lock().applied_input.insert(*pid) {
            continue;
        }
        if let Some((_, id)) = pick_connected(std::slice::from_ref(&pick), &active(1)) {
            let before = app_output::get_app_device(*pid, false).ok().flatten();
            if before.as_deref() != Some(id.as_str()) && set_app_device(app, *pid, false, Some(&id)).is_ok() {
                note_auto(
                    app,
                    format!("{} records from {} (your remembered microphone)", short(exe), pick.name),
                    Some(Undo::AppDevice { exe: exe.clone(), pids: vec![*pid], render: false, id: before, name: String::new(), set: Some(id.clone()) }),
                    true,
                );
            }
        }
    }
    // Remembered volume / mute: once per process, when its sound starts.
    for s in sessions.iter().filter(|s| s.render) {
        let Some(p) = gs.app(&s.exe) else { continue };
        if (p.volume.is_some() || p.mute.is_some()) && g.st.lock().applied_volume.insert(s.pid) {
            let differs = p.volume.is_some_and(|v| (v - s.volume).abs() > 0.01) || p.mute.is_some_and(|m| m != s.mute);
            if differs && win::set_pid_volume(s.pid, p.volume, p.mute, false) > 0 {
                let what = match (p.volume, p.mute) {
                    (_, Some(true)) => "muted".to_string(),
                    (Some(v), _) => format!("at {}%", (v * 100.0).round()),
                    _ => "unmuted".to_string(),
                };
                note_auto(
                    app,
                    format!("{} {what} (your remembered volume)", short(&s.exe)),
                    Some(Undo::Volume { exe: s.exe.clone(), pid: s.pid, volume: p.volume.map(|_| s.volume), mute: p.mute.map(|_| s.mute), set_volume: p.volume, set_mute: p.mute }),
                    true,
                );
            }
        }
    }
    // Solo is the user's own switch: kept whether or not the guard is on.
    solo_keep(app, &all_sessions);
    if !gs.enabled {
        g.st.lock().calm.sweep(now_t, &HashSet::new());
        return;
    }
    let (act_r, act_c) = (active(0), active(1));
    let mut present: HashSet<calm::Pair> = HashSet::new();
    // Sessions that are off their route this pass: only a process with none left is forgotten (a sibling session
    // back on the route must not reset it: that was the 3 s loop of questions and mutes).
    let mut off_route: HashSet<(u32, bool)> = HashSet::new();
    for s in &sessions {
        if g.st.lock().hands_off.contains(&(s.pid, s.render)) {
            continue;
        }
        let want = if s.render { wanted_output(app, &s.exe) } else { gs.app(&s.exe).and_then(|a| a.input.clone()) };
        let Some(want) = want else { continue };
        let Some((_, want_id)) = pick_connected(std::slice::from_ref(&want), if s.render { &act_r } else { &act_c }) else { continue };
        if s.device_id == want_id {
            // Strict mute only ends when NO session of this process is off its route.
            let still_off = sessions.iter().any(|o| o.pid == s.pid && o.render == s.render && o.device_id != want_id && !own_pick_of(app, o, &sessions, &want_id));
            if !still_off && g.st.lock().strict_muted.contains_key(&s.pid) {
                unmute_strict(app, s.pid);
            }
            continue;
        }
        // The app's own choice (Discord's Output Device, OBS monitoring): not Windows' move, not ours to fix.
        if own_pick_of(app, s, &sessions, &want_id) {
            continue;
        }
        off_route.insert((s.pid, s.render));
        // Settled? answered? flipping? One verdict per app and output pair.
        let pair = calm::Pair::new(&s.exe, s.render, &want_id, &s.device_id);
        present.insert(pair.clone());
        let verdict = g.st.lock().calm.observe(now_t, &pair);
        match verdict {
            calm::Verdict::Wait | calm::Verdict::Quiet => continue,
            calm::Verdict::Conflict => {
                raise_conflict(app, &s.exe, s.render, &want, &want_id, &sessions);
                emit(app);
                continue;
            }
            calm::Verdict::Act => {}
        }
        // Already handled this exact situation.
        {
            let mut st = g.st.lock();
            if st.handled.get(&(s.pid, s.render)) == Some(&s.device_id) {
                continue;
            }
            st.handled.insert((s.pid, s.render), s.device_id.clone());
        }
        let routed = app_output::get_app_device(s.pid, s.render).ok().flatten();
        if let Some(r) = routed.as_deref().filter(|r| *r != want_id) {
            // Dealt with here, so the setting check below doesn't ask twice.
            g.st.lock().handled_setting.insert((s.pid, s.render), r.to_string());
        }
        let m = Misroute { pid: s.pid, exe: &s.exe, render: s.render, now: &s.device_id, want: &want, want_id: &want_id };
        misrouted(app, &gs, &m, routed.as_deref(), true);
    }
    // The app's own Windows setting was changed (Settings → App volume,
    // another tool) while its sound is still right: some apps only switch
    // when they next open their sound, so catch the setting itself.
    let mut seen = HashSet::new();
    for (pid, exe) in &procs {
        if !seen.insert(*pid) {
            continue;
        }
        for render in [true, false] {
            if g.st.lock().hands_off.contains(&(*pid, render)) {
                continue;
            }
            let want = if render { wanted_output(app, exe) } else { gs.app(exe).and_then(|a| a.input.clone()) };
            let Some(want) = want else { continue };
            let Some((_, want_id)) = pick_connected(std::slice::from_ref(&want), if render { &act_r } else { &act_c }) else { continue };
            let key = (*pid, render);
            let routed = match app_output::get_app_device(*pid, render) {
                Ok(Some(r)) if r != want_id => r,
                _ => {
                    g.st.lock().handled_setting.remove(&key);
                    continue;
                }
            };
            let pair = calm::Pair::new(exe, render, &want_id, &routed);
            present.insert(pair.clone());
            let verdict = g.st.lock().calm.observe(now_t, &pair);
            match verdict {
                calm::Verdict::Wait | calm::Verdict::Quiet => continue,
                calm::Verdict::Conflict => {
                    raise_conflict(app, exe, render, &want, &want_id, &sessions);
                    emit(app);
                    continue;
                }
                calm::Verdict::Act => {}
            }
            {
                let mut st = g.st.lock();
                if st.handled_setting.get(&key) == Some(&routed) {
                    continue;
                }
                st.handled_setting.insert(key, routed.clone());
            }
            let m = Misroute { pid: *pid, exe, render, now: &routed, want: &want, want_id: &want_id };
            misrouted(app, &gs, &m, Some(&routed), false);
        }
    }
    g.st.lock().calm.sweep(now_t, &present);
    g.st.lock().handled.retain(|k, _| off_route.contains(k));
}

/// This session sits on its app's own choice of output: its Windows setting already says `want_id`
/// and a session of the same app is on `want_id` (see `picks`).
fn own_pick_of(_app: &AppHandle, s: &win::Session, sessions: &[win::Session], want_id: &str) -> bool {
    if !s.render || s.device_id == want_id {
        return false;
    }
    let routed = app_output::get_app_device(s.pid, true).ok().flatten();
    let devs: Vec<&str> = sessions.iter().filter(|o| o.render && o.exe.eq_ignore_ascii_case(&s.exe)).map(|o| o.device_id.as_str()).collect();
    picks::is_own_pick(&s.device_id, want_id, routed.as_deref(), &devs)
}

/// One app on a device it should not be on.
struct Misroute<'a> {
    pid: u32,
    exe: &'a str,
    render: bool,
    /// Where it is now (its sound, or its Windows setting).
    now: &'a str,
    want: &'a DevicePick,
    want_id: &'a str,
}

/// What the guard does about it, by the policy. `by_sound`: its sound is
/// on the wrong device (strict mode may mute it); else only its Windows
/// setting changed.
fn misrouted(app: &AppHandle, gs: &GuardSettings, m: &Misroute, routed: Option<&str>, by_sound: bool) {
    let Some(g) = guard(app) else { return };
    let (since_dev, since_own) = {
        let st = g.st.lock();
        (ago(st.last_device_event), ago(st.own_writes.get(&format!("a{}{}", m.pid, m.render)).copied()))
    };
    // Setting right but the sound elsewhere: Windows fell back, or the app
    // picks its own device.
    let setting_right = routed == Some(m.want_id);
    let cause = if by_sound && setting_right { Cause::Windows } else { classify(since_dev, since_own) };
    if cause == Cause::Guard {
        return;
    }
    let decision = decide(cause, gs.policy_for(Some(m.exe), Some(m.now)), false, false);
    let (now_name, mine_name) = (name_of(m.now), m.want.name.clone());
    let kind = if m.render { "app-output" } else { "app-input" };
    let app_name = short(m.exe).to_string();
    // More processes of an app already asked about join its question: no new snapshot or log line.
    let joins = matches!(decision, Decision::Ask)
        && g.st.lock().pending.iter().any(|p| matches!(&p.q, Question::App { exe, render, mine, .. } if exe.eq_ignore_ascii_case(m.exe) && *render == m.render && mine == m.want_id));
    if !joins {
        auto_snapshot(app, &format!("Before: {app_name} moved"), None);
    }
    match decision {
        Decision::Ignore => {}
        Decision::Restore => {
            let ok = set_app_device(app, m.pid, m.render, Some(m.want_id)).is_ok();
            let who = if cause == Cause::Windows { "Windows" } else { "Something" };
            if ok {
                let text = format!("Fixed: {who} moved {app_name} to {now_name}");
                fixed(app, text.clone());
                note_auto(
                    app,
                    format!("{who} moved {app_name} to {now_name}; Lastshot moved it back to {mine_name}"),
                    Some(Undo::AppDevice { exe: m.exe.to_string(), pids: vec![m.pid], render: m.render, id: routed.map(str::to_string), name: String::new(), set: Some(m.want_id.to_string()) }),
                    false,
                );
            }
            if !ok {
                let text = format!("Lastshot could not move {app_name} back to {mine_name}; it stays on {now_name}.");
                failed(app, text.clone());
                note_auto(app, text, None, false);
            }
            let action = match (ok, by_sound && setting_right) {
                (false, _) => "could not move it back",
                (true, true) => "moved back (if it stays, the app picks its own device in its settings)",
                (true, false) => "moved back",
            };
            log(app, kind, app_name, now_name, mine_name, cause, action);
        }
        Decision::Ask => {
            // Strict mode mutes only sound that really is on the wrong device.
            let strict = gs.strict && by_sound;
            // Written down BEFORE the mute: a crash in between must not leave it unknown.
            // If it cannot be written down, the app is not muted.
            // An app that is already muted (by the user) is left as it is: there is nothing of ours to undo.
            let already = win::sessions(false).iter().any(|s| s.pid == m.pid && s.mute);
            let strict = strict && !already && {
                note_ident(&g, m.pid);
                g.st.lock().strict_muted.insert(m.pid, m.exe.to_string());
                if persist(app) && win::set_pid_volume(m.pid, None, Some(true), true) > 0 {
                    true
                } else {
                    g.st.lock().strict_muted.remove(&m.pid);
                    persist(app);
                    false
                }
            };
            if strict {
                note_auto(
                    app,
                    format!("{app_name} is muted until it's back on {mine_name} (strict mode)"),
                    Some(Undo::Unmute { exe: m.exe.to_string(), pid: m.pid }),
                    true,
                );
            }
            if !joins {
                log(app, kind, app_name, mine_name.clone(), now_name.clone(), cause, if strict { "asked; muted until answered (strict)" } else { "asked" });
            }
            ask(
                app,
                Question::App {
                    exe: m.exe.to_string(),
                    pid: m.pid,
                    pids: vec![m.pid],
                    render: m.render,
                    mine: m.want_id.to_string(),
                    mine_name,
                    now: m.now.to_string(),
                    now_name,
                },
            );
        }
        Decision::Accept => log(app, kind, app_name, mine_name, now_name, cause, "kept (your setting)"),
    }
    emit(app);
}

/// Solo stays solo: an app that starts playing while solo is on is muted
/// too (written down first), and an app the user unmuted by hand is theirs.
fn solo_keep(app: &AppHandle, sessions: &[win::Session]) {
    let Some(g) = guard(app) else { return };
    let Some((exe, pids)) = g.st.lock().solo.clone() else { return };
    let me = std::process::id();
    // Unmuted by hand: no longer Lastshot's to unmute, and never muted again.
    let unmuted: Vec<u32> = pids.iter().copied().filter(|p| sessions.iter().any(|s| s.pid == *p && s.render && !s.mute)).collect();
    if !unmuted.is_empty() {
        let mut st = g.st.lock();
        st.solo_hands_off.extend(unmuted.iter().copied());
        st.solo_exe.retain(|p, _| !unmuted.contains(p));
        if let Some((_, list)) = st.solo.as_mut() {
            list.retain(|p| !unmuted.contains(p));
        }
    }
    let new: Vec<&win::Session> = sessions
        .iter()
        .filter(|s| s.render && !s.mute && s.pid != me && !s.exe.eq_ignore_ascii_case(&exe))
        .filter(|s| {
            let st = g.st.lock();
            !pids.contains(&s.pid) && !st.solo_hands_off.contains(&s.pid)
        })
        .collect();
    if new.is_empty() {
        if !unmuted.is_empty() {
            persist(app);
            emit(app);
        }
        return;
    }
    {
        let mut st = g.st.lock();
        for s in &new {
            st.ident.entry(s.pid).or_insert_with(|| win::identity(s.pid));
            st.solo_exe.insert(s.pid, s.exe.clone());
        }
    }
    if !persist(app) {
        let mut st = g.st.lock();
        for s in &new {
            st.solo_exe.remove(&s.pid);
        }
        return;
    }
    let mut muted = Vec::new();
    for s in &new {
        if !muted.contains(&s.pid) && win::set_pid_volume(s.pid, None, Some(true), false) > 0 {
            muted.push(s.pid);
        }
    }
    {
        let mut st = g.st.lock();
        let failed: Vec<u32> = new.iter().map(|s| s.pid).filter(|p| !muted.contains(p)).collect();
        st.solo_exe.retain(|p, _| !failed.contains(p));
        if let Some((_, list)) = st.solo.as_mut() {
            list.extend(muted.iter().copied());
        }
    }
    persist(app);
    emit(app);
}

fn run(app: AppHandle, rx: std::sync::mpsc::Receiver<Event>, tx: Sender<Event>) {
    // First thing, before the guard acts on anything: put back what a crashed
    // run left muted or ducked.
    recover(&app);
    let mut watcher = match win::Watcher::start(tx) {
        Ok(w) => Some(w),
        Err(e) => {
            set_error(&app, Some(format!("Lastshot can't watch audio devices ({e})")));
            None
        }
    };
    // Probe the undocumented interfaces once (read-only). Only per-app
    // devices depend on it: the defaults and everything else still work.
    if let Err(e) = app_output::get_app_device(std::process::id(), true) {
        if let Some(g) = guard(&app) {
            g.st.lock().routing_error = Some(e);
        }
    }
    if let Some(g) = guard(&app) {
        let mut st = g.st.lock();
        for d in devices::snapshot_defaults() {
            st.known_defaults.insert((d.flow, d.role), d.id);
        }
    }
    load_questions(&app);
    let mut last_tick = Instant::now();
    let mut device_settle: Option<Instant> = None;
    loop {
        let gs = settings(&app);
        let wait = if DUCK_BUILT && gs.duck.enabled { Duration::from_millis(50) } else { Duration::from_millis(1000) };
        match rx.recv_timeout(wait) {
            Ok(Event::DefaultChanged(f, r, id)) => on_default_changed(&app, f, r, id),
            Ok(Event::DeviceEvent) => {
                if let Some(g) = guard(&app) {
                    g.st.lock().last_device_event = Some(Instant::now());
                }
                device_settle = Some(Instant::now());
            }
            Ok(Event::SessionCreated) => {
                // Let the new session settle on its device first.
                std::thread::sleep(Duration::from_millis(150));
                check_apps(&app);
                emit(&app);
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
        if device_settle.is_some_and(|t| t.elapsed() > Duration::from_millis(600)) {
            device_settle = None;
            if let Some(w) = watcher.as_mut() {
                w.rewatch_sessions();
            }
            let gs = settings(&app);
            if gs.enabled {
                apply_preferred(&app, &gs);
            }
            check_apps(&app);
            emit(&app);
        }
        #[cfg(feature = "pro")]
        if gs.duck.enabled || guard(&app).is_some_and(|g| !g.st.lock().ducked.is_empty()) {
            plus::duck_step(&app, &gs, 50);
        }
        if last_tick.elapsed() >= Duration::from_secs(3) {
            last_tick = Instant::now();
            check_apps(&app);
            // Questions never expire into an answer (an unanswered question
            // used to become "keep" after 15 min: Windows' change accepted for
            // the user without a word). They are withdrawn only when what they
            // ask about is gone.
            withdraw_stale(&app);
            flush_held_toasts(&app);
        }
        if guard(&app).is_none() {
            break;
        }
    }
    drop(watcher);
}

/// Called once at app start.
pub fn init(app: &AppHandle) {
    let dir = crate::paths::app_data_dir().join("audio-guard");
    // Installed copies have a registered app id; a portable exe borrows
    // PowerShell's, which Windows always accepts.
    let installed = std::env::current_exe()
        .ok()
        .and_then(|p| p.to_str().map(|s| s.to_ascii_lowercase()))
        .is_some_and(|p| p.contains("\\program files"));
    let app_id = if installed {
        app.config().identifier.clone()
    } else {
        "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe".to_string()
    };
    // Read first, before anything can write the file. A test copy reads nothing.
    let crashed = recovery::load_for_start(&dir, test_instance());
    let g = Arc::new(Guard { st: Mutex::new(GState::default()), tx: Mutex::new(None), store: Store::new(dir), app_id, pend: Mutex::new(crashed.clone()), crashed: Mutex::new(crashed) });
    g.store.empty_old_trash();
    app.manage(g.clone());
    let (tx, rx) = channel();
    *g.tx.lock() = Some(tx.clone());
    let h = app.clone();
    if let Err(e) = std::thread::Builder::new().name("audio-guard".into()).spawn(move || run(h, rx, tx)) {
        log::error!("[audio-guard] the guard thread could not start: {e}");
        set_error(app, Some(format!("The Audio guard could not start ({e})")));
    }
    // The mic-mute shortcut.
    let key = settings(app).mic_mute_hotkey;
    if !key.is_empty() {
        if let Err(e) = crate::hotkey_guard::set(app, "mic", &key) {
            log::warn!("[audio-guard] mic shortcut: {e}");
        }
    }
    // The everyday sound keys (app volume, next output / microphone).
    for (id, _, accel) in keys::set_keys(&settings(app)) {
        if let Err(e) = crate::hotkey_guard::set(app, id, &accel) {
            log::warn!("[audio-guard] {id} shortcut: {e}");
        }
    }
    keys::track(keys::needs_front(&settings(app)));
}

/// Called on quit: give ducked and strict-muted apps their sound back.
pub fn shutdown(app: &AppHandle) {
    let Some(g) = guard(app) else { return };
    let (ducked, muted, solo) = {
        let mut st = g.st.lock();
        st.solo_exe.clear();
        (st.ducked.drain().collect::<Vec<_>>(), st.strict_muted.drain().collect::<Vec<_>>(), st.solo.take())
    };
    for (pid, (_, v)) in ducked {
        win::set_pid_volume(pid, Some(v), None, false);
    }
    for (pid, _) in muted {
        win::set_pid_volume(pid, None, Some(false), true);
    }
    if let Some((_, pids)) = solo {
        for pid in pids {
            win::set_pid_volume(pid, None, Some(false), false);
        }
    }
    // Everything is back. A normal quit is not a crash: a mic the user muted
    // on purpose stays muted and is not reminded about next time.
    g.st.lock().mic_muted = false;
    persist(app);
    *g.tx.lock() = None;
}

/// Remembers who `pid` really is (path + start time) before it is changed.
fn note_ident(g: &Guard, pid: u32) {
    if !g.st.lock().ident.contains_key(&pid) {
        let id = win::identity(pid);
        g.st.lock().ident.insert(pid, id);
    }
}

/// Mutes or unmutes the default microphone. A mute Lastshot makes on a mic
/// that was not muted is written down first, so a crash while it is muted is
/// reported at the next start (never unmuted silently: the user may have
/// muted it on purpose). A mic that was already muted is not ours.
fn mic_set(app: &AppHandle, mute: bool) -> Result<bool, String> {
    let prior = win::mic_mute(None).ok();
    if mute && prior == Some(false) {
        if let Some(g) = guard(app) {
            g.st.lock().mic_muted = true;
            persist(app);
        }
    }
    let m = win::mic_mute(Some(mute));
    if let Some(g) = guard(app) {
        {
            let mut st = g.st.lock();
            match m {
                // Unmuted: nothing to remember.
                Ok(false) => st.mic_muted = false,
                // Muted: the flag stays as decided above (ours only if it was unmuted before).
                Ok(true) => {}
                // Failed: the real state is unknown, so the old note stays (a failed
                // unmute must not lose the reminder; a failed mute is corrected below).
                Err(_) => {
                    if mute && prior == Some(false) {
                        st.mic_muted = false;
                    }
                }
            }
        }
        persist(app);
    }
    m
}

/// Rewrites `pending.json` from what the guard holds (plus the crashed run's
/// record until it is dealt with). False when it could not be written
/// (callers then do not change the sound). Nothing is written when nothing
/// changed.
fn persist(app: &AppHandle) -> bool {
    let Some(g) = guard(app) else { return true };
    let mut last = g.pend.lock();
    let new = {
        let st = g.st.lock();
        let mine = recovery::collect(&st.strict_muted, &st.ducked, &st.solo_exe, &st.ident, st.mic_muted, &last, now_ms());
        recovery::with_crashed(mine, &g.crashed.lock())
    };
    if new == *last {
        return true;
    }
    match recovery::save(g.store.dir(), &new) {
        Ok(()) => {
            *last = new;
            true
        }
        Err(e) => {
            log::warn!("[audio-guard] could not write pending.json: {e}");
            false
        }
    }
}

/// The apps with playback sessions right now, as the restore needs them.
fn live_apps() -> Vec<recovery::Live> {
    let mut out: Vec<recovery::Live> = Vec::new();
    for s in win::sessions(false).into_iter().filter(|s| s.render) {
        if let Some(l) = out.iter_mut().find(|l| l.pid == s.pid) {
            l.volume = l.volume.min(s.volume);
            l.muted |= s.mute;
        } else {
            let (path, started) = win::identity(s.pid);
            out.push(recovery::Live { pid: s.pid, exe: s.exe, path, started, volume: s.volume, muted: s.mute });
        }
    }
    out
}

/// First thing the guard thread does: put back what a crashed run left muted
/// or ducked, but only for the exact same process and only if the user has
/// not changed it since; say so once.
fn recover(app: &AppHandle) {
    let Some(g) = guard(app) else { return };
    let saved = g.crashed.lock().clone();
    if saved.is_empty() {
        return;
    }
    let plan = recovery::plan(&saved, &live_apps());
    let mut done = Vec::new();
    let mut left_alone = plan.changed.clone();
    for e in &plan.restore {
        let (v, m) = recovery::fix_for(e);
        if win::set_pid_volume(e.pid, v, m, e.kind == recovery::Kind::Mute) > 0 {
            done.push(e.clone());
        } else {
            log::warn!("[audio-guard] could not restore {}", e.exe);
            left_alone.push(e.clone());
        }
    }
    for e in &plan.gone {
        log::info!("[audio-guard] {} is not running any more; nothing to restore", e.exe);
    }
    let mic = saved.mic_muted && win::mic_mute(None).unwrap_or(false);
    g.st.lock().mic_muted |= mic;
    // Resolved: from now on the file holds only what this run holds.
    *g.crashed.lock() = recovery::Pending::default();
    persist(app);
    for e in &done {
        log(app, "app-volume", short(&e.exe).to_string(), "changed by Lastshot".into(), "restored".into(), Cause::Guard, "restored after Lastshot closed unexpectedly");
    }
    if let Some(t) = recovery::summary(&done, &left_alone) {
        notify(app, "Sound", &t);
        note_auto(app, t, None, true);
    }
    if mic {
        mic_reminder(app);
    }
    emit(app);
}

/// "Your microphone is still muted", with an Unmute button.
fn mic_reminder(app: &AppHandle) {
    const TITLE: &str = "Your microphone is muted";
    const BODY: &str = "Lastshot closed unexpectedly while it had muted your microphone.";
    if test_instance() {
        return;
    }
    #[cfg(windows)]
    {
        use tauri_winrt_notification::Toast;
        let Some(g) = guard(app) else { return };
        let h = app.clone();
        let r = Toast::new(&g.app_id)
            .title(TITLE)
            .text1(BODY)
            .sound(None)
            .add_button("Unmute", "unmute")
            .on_activated(move |action| {
                if action.as_deref() == Some("unmute") {
                    let h2 = h.clone();
                    std::thread::spawn(move || {
                        if mic_set(&h2, false).is_ok() {
                            log(&h2, "mic", "Default microphone".into(), "true".into(), "false".into(), Cause::Lastshot, "unmuted (reminder)");
                            emit(&h2);
                        }
                    });
                }
                Ok(())
            })
            .show();
        if r.is_err() {
            notify(app, TITLE, BODY);
        }
    }
    #[cfg(not(windows))]
    notify(app, TITLE, BODY);
}

/// The mic-mute shortcut was pressed.
pub fn toggle_mic(app: &AppHandle) {
    let h = app.clone();
    std::thread::spawn(move || match win::mic_mute(None).and_then(|m| mic_set(&h, !m)) {
        Ok(m) => {
            log(&h, "mic", "Default microphone".into(), (!m).to_string(), m.to_string(), Cause::Lastshot, if m { "muted (shortcut)" } else { "unmuted (shortcut)" });
            // Not the clip-only mute: this one mutes the Windows mic, for every app.
            notify(
                &h,
                if m { "Mic muted for all apps" } else { "Mic on for all apps" },
                if m { "Discord, games and every other app hear nothing until you press it again." } else { "Every app hears your mic again." },
            );
            emit(&h);
        }
        Err(e) => log::warn!("[audio-guard] mic mute: {e}"),
    });
}

pub fn is_mic_hotkey(app: &AppHandle, shortcut: &tauri_plugin_global_shortcut::Shortcut) -> bool {
    let key = app.state::<AppState>().settings.read().audio_guard.mic_mute_hotkey.clone();
    !key.is_empty() && crate::hotkeys::parse(&key).map(|s| &s == shortcut).unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> Result<R, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardView {
    pub settings: GuardSettings,
    pub status: StatusLine,
    pub pending: Vec<PendingView>,
    pub render: Vec<devices::Endpoint>,
    pub capture: Vec<devices::Endpoint>,
    pub defaults: Vec<SnapDefault>,
    pub cable_ids: Vec<String>,
    pub mic_muted: Option<bool>,
    pub error: Option<String>,
    /// Automatic changes of this run, newest first, each with its Undo.
    pub changes: Vec<AutoChange>,
    /// Per-app devices on this PC.
    pub routing: RoutingInfo,
    /// Solo: the app the user hears alone, if on.
    pub solo: Option<String>,
    /// The newest automatic snapshot ("Back to how it was").
    pub latest_auto: Option<SnapshotMeta>,
}

/// Whether "this app on that device" works here, and why not.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingInfo {
    pub available: bool,
    pub reason: Option<String>,
    pub windows_build: Option<u32>,
}

fn routing_info(st: &GState) -> RoutingInfo {
    #[cfg(windows)]
    let build = crate::hotkeys::windows_build();
    #[cfg(not(windows))]
    let build: Option<u32> = None;
    // The per-app device interface exists since Windows 10 1803 (build 17134).
    let too_old = build.is_some_and(|b| b < 17134);
    let reason = if too_old {
        Some(format!("Per-app devices need Windows 10 version 1803 or newer (this PC is build {}).", build.unwrap_or(0)))
    } else {
        st.routing_error.as_ref().map(|e| format!("Windows refused the per-app device interface ({e}). Default devices, volumes and the guard still work."))
    };
    RoutingInfo { available: reason.is_none(), reason, windows_build: build }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusLine {
    pub tone: &'static str,
    pub text: String,
}

fn status_line(gs: &GuardSettings, st: &GState) -> StatusLine {
    if let Some(e) = &st.error {
        return StatusLine { tone: "err", text: e.clone() };
    }
    if let Some((t, text)) = &st.last_fail {
        if t.elapsed() < Duration::from_secs(120) {
            return StatusLine { tone: "err", text: text.clone() };
        }
    }
    if let Some((exe, _)) = &st.solo {
        return StatusLine { tone: "warn", text: format!("Solo: only {} is playing. Every other app is muted until you turn solo off.", short(exe)) };
    }
    if !gs.enabled {
        return StatusLine { tone: "info", text: "The guard is off: Windows can change your devices.".into() };
    }
    if let Some(p) = st.pending.first() {
        return StatusLine { tone: "warn", text: format!("Waiting for your answer: {}", question_text(&p.q).1) };
    }
    if let Some(exe) = st.strict_muted.values().next() {
        return StatusLine { tone: "warn", text: format!("{} is muted until it's back on its device (strict mode).", short(exe)) };
    }
    if let Some((t, text)) = &st.last_fix {
        if t.elapsed() < Duration::from_secs(120) {
            return StatusLine { tone: "ok", text: text.clone() };
        }
    }
    StatusLine { tone: "ok", text: "All audio where it should be.".into() }
}

fn view(app: &AppHandle) -> GuardView {
    let gs = settings(app);
    let (status, pending, error, changes, routing, solo) = match guard(app) {
        Some(g) => {
            let st = g.st.lock();
            (
                status_line(&gs, &st),
                st.pending.iter().map(pending_view).collect(),
                st.error.clone(),
                st.changes.clone(),
                routing_info(&st),
                st.solo.as_ref().map(|s| s.0.clone()),
            )
        }
        None => (StatusLine { tone: "info", text: "Starting…".into() }, Vec::new(), None, Vec::new(), routing_info(&GState::default()), None),
    };
    let latest_auto = guard(app).and_then(|g| g.store.latest_auto_meta());
    let render = devices::list_endpoints(true);
    let capture = devices::list_endpoints(false);
    let names: HashMap<&str, &str> = render.iter().chain(capture.iter()).map(|e| (e.id.as_str(), e.name.as_str())).collect();
    let defaults = devices::snapshot_defaults()
        .into_iter()
        .map(|d| SnapDefault { flow: d.flow, role: d.role, name: names.get(d.id.as_str()).map(|s| s.to_string()).unwrap_or_default(), id: d.id })
        .collect();
    GuardView {
        settings: gs,
        status,
        pending,
        defaults,
        cable_ids: cable_ids().into_iter().collect(),
        mic_muted: win::mic_mute(None).ok(),
        error,
        render,
        capture,
        changes,
        routing,
        solo,
        latest_auto,
    }
}

/// The open questions only (cheap: no device lists), for Home's pill.
#[tauri::command]
pub fn guard_questions(app: AppHandle) -> Vec<PendingView> {
    guard(&app)
        .map(|g| g.st.lock().pending.iter().map(pending_view).collect())
        .unwrap_or_default()
}

/// Undo of one automatic change (from the list, the toast or the
/// notification).
#[tauri::command]
pub async fn guard_undo(app: AppHandle, id: u64) -> Result<GuardView, String> {
    blocking(move || {
        undo(&app, id)?;
        Ok(view(&app))
    })
    .await?
}

#[tauri::command]
pub async fn guard_status(app: AppHandle) -> Result<GuardView, String> {
    blocking(move || view(&app)).await
}

/// Saves the guard settings (policy, strict, notifications, preferred
/// devices, ducking, the mic shortcut). Turning the guard on with no
/// preferred devices yet takes today's defaults as the preference.
#[tauri::command]
pub async fn guard_set_settings(app: AppHandle, settings_new: GuardSettings) -> Result<GuardView, String> {
    blocking(move || {
        let _w = GUARD_WRITE.lock();
        set_settings_inner(&app, settings_new)
    })
    .await?
}

/// Changes only the fields in `patch` (a JSON object with the settings'
/// own names) on the settings as they are now, so two quick saves from the
/// page never undo each other with an old copy of the whole object.
#[tauri::command]
pub async fn guard_patch_settings(app: AppHandle, patch: serde_json::Value) -> Result<GuardView, String> {
    blocking(move || {
        let _w = GUARD_WRITE.lock();
        let merged = merge_patch(&settings(&app), &patch)?;
        set_settings_inner(&app, merged)
    })
    .await?
}

/// One writer at a time for every read-merge-save of the guard settings (a key press, a page change, a switch).
pub(super) static GUARD_WRITE: Mutex<()> = Mutex::new(());

/// `current` with the fields of `patch` replaced. `duck` merges field by field, `apps` by exe and
/// `defaults` by (flow, calls), so a partial patch never drops what it did not mention. A field that does
/// not exist is an error in debug builds (a typo is a no-op otherwise) and a log line in release.
fn merge_patch(current: &GuardSettings, patch: &serde_json::Value) -> Result<GuardSettings, String> {
    use serde_json::Value;
    let mut v = serde_json::to_value(current).map_err(|e| e.to_string())?;
    let (Some(o), Some(p)) = (v.as_object_mut(), patch.as_object()) else { return Err("Not a settings change".into()) };
    for (k, x) in p {
        let Some(old) = o.get_mut(k) else {
            if cfg!(debug_assertions) {
                return Err(format!("Unknown guard setting '{k}'"));
            }
            log::warn!("[audio-guard] unknown setting '{k}' in a patch was ignored");
            continue;
        };
        match (k.as_str(), old, x) {
            ("duck", Value::Object(a), Value::Object(b)) => a.extend(b.iter().map(|(k, v)| (k.clone(), v.clone()))),
            ("apps", Value::Array(a), Value::Array(b)) => merge_by(a, b, &["exe"]),
            ("defaults", Value::Array(a), Value::Array(b)) => merge_by(a, b, &["flow", "comm"]),
            (_, slot, x) => *slot = x.clone(),
        }
    }
    serde_json::from_value(v).map_err(|e| format!("Not a settings change: {e}"))
}

/// Replaces the entries of `a` that have the same `keys` as one in `b`; appends the others.
fn merge_by(a: &mut Vec<serde_json::Value>, b: &[serde_json::Value], keys: &[&str]) {
    let same = |x: &serde_json::Value, y: &serde_json::Value| keys.iter().all(|k| x.get(*k) == y.get(*k));
    for e in b {
        match a.iter_mut().find(|x| same(x, e)) {
            Some(slot) => *slot = e.clone(),
            None => a.push(e.clone()),
        }
    }
}
fn set_settings_inner(app: &AppHandle, settings_new: GuardSettings) -> Result<GuardView, String> {
    let old = settings(app);
    let mut gs = settings_new;
    gs.duck.amount_db = gs.duck.amount_db.clamp(3.0, 30.0);
    gs.duck.threshold_db = gs.duck.threshold_db.clamp(-80.0, 0.0);
    gs.duck.release_ms = gs.duck.release_ms.clamp(100, 5000);
    gs.vol_step = gs.vol_step.clamp(1, 25);
    gs.vol_target = gs.vol_target.trim().to_string();
    if gs.enabled && !old.enabled && gs.defaults.is_empty() {
        let names: HashMap<String, String> =
            devices::list_endpoints(true).into_iter().chain(devices::list_endpoints(false)).map(|e| (e.id, e.name)).collect();
        for d in devices::snapshot_defaults() {
            if d.role == 0 || d.role == 2 {
                gs.defaults.push(PreferredDefault {
                    flow: d.flow,
                    comm: d.role == 2,
                    order: vec![DevicePick { name: names.get(&d.id).cloned().unwrap_or_default(), id: d.id }],
                });
            }
        }
    }
    // 1. Check every changed key before anything is registered or saved.
    let (new_keys, old_keys) = (keys::all_keys(&gs), keys::all_keys(&old));
    for (id, _, accel) in &new_keys {
        if accel.is_empty() || old_keys.iter().any(|(oid, _, a)| oid == id && a == accel) {
            continue;
        }
        crate::hotkeys::validate(accel)?;
        if let Some(other) = crate::hotkeys::used_by(app, accel, id) {
            return Err(format!("'{accel}' is already the shortcut for {other}"));
        }
        if let Some((_, other, _)) = new_keys.iter().find(|(oid, _, a)| oid != id && a.eq_ignore_ascii_case(accel)) {
            return Err(format!("'{accel}' is already the shortcut for {other}"));
        }
    }
    gs.tidy();
    auto_snapshot(app, "Before changing the guard settings", None);
    if old.enabled != gs.enabled {
        log(app, "guard", "Audio guard".into(), if old.enabled { "on" } else { "off" }.into(), if gs.enabled { "on" } else { "off" }.into(), Cause::Lastshot, "changed in Lastshot");
    }
    // 2. Save, 3. only then register (a taken combo shows in Settings, kept working by the shortcut guard).
    save_settings(app, gs.clone())?;
    for (id, name, accel) in &new_keys {
        if old_keys.iter().any(|(oid, _, a)| oid == id && a == accel) {
            continue;
        }
        if let Err(e) = crate::hotkey_guard::set(app, id, accel) {
            log::warn!("[audio-guard] {name} shortcut: {e}");
        }
    }
    keys::track(keys::needs_front(&gs));
    if gs.enabled {
        apply_preferred(app, &gs);
    }
    emit(app);
    Ok(view(app))
}

/// Makes a device the Windows default now ("comm": the communications
/// role, else console + multimedia) and puts it first in the preferred list.
#[tauri::command]
pub async fn guard_set_default(app: AppHandle, flow: Flow, comm: bool, id: String) -> Result<GuardView, String> {
    blocking(move || {
        set_default_inner(&app, flow, comm, &id, true)?;
        Ok(view(&app))
    })
    .await?
}

/// The work of `guard_set_default`. `snapshot`: write an undo snapshot first
/// (the keys write one per burst, not one per press). With "Also set the
/// communications device" on, the everyday role takes the calls role too.
fn set_default_inner(app: &AppHandle, flow: Flow, comm: bool, id: &str, snapshot: bool) -> Result<(), String> {
    let _w = GUARD_WRITE.lock();
    let name = active(flow).into_iter().find(|(i, _)| i == id).map(|(_, n)| n).ok_or("That device is not connected")?;
    if snapshot {
        auto_snapshot(app, "Before changing a default device", None);
    }
    let roles: &[Role] = if comm { &[2] } else { &[0, 1] };
    let from = devices::snapshot_defaults().into_iter().find(|d| d.flow == flow && d.role == roles[0]).map(|d| d.id).unwrap_or_default();
    set_default(app, flow, roles, id)?;
    let mut gs = settings(app);
    if gs.switch_comms && !comm {
        // A refusal here is not worth failing the switch for: the everyday role is already set.
        if let Err(e) = set_default(app, flow, &[2], id) {
            log::warn!("[audio-guard] the communications device did not follow: {e}");
        }
    }
    let pick = DevicePick { id: id.to_string(), name: name.clone() };
    // The calls role follows too (when asked), so the guard does not put it back.
    let mut kinds = vec![comm];
    if gs.switch_comms && !comm {
        kinds.push(true);
    }
    for c in kinds {
        match gs.defaults.iter_mut().find(|d| d.flow == flow && d.comm == c) {
            Some(d) => {
                d.order.retain(|x| x.id != id);
                d.order.insert(0, pick.clone());
            }
            None => gs.defaults.push(PreferredDefault { flow, comm: c, order: vec![pick.clone()] }),
        }
    }
    save_settings(app, gs)?;
    log(app, "default", format!("Default {} device{}", flow_name(flow), if comm { " (communications)" } else { "" }), name_of(&from), name, Cause::Lastshot, "changed in Lastshot");
    emit(app);
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppView {
    pub exe: String,
    pub pids: Vec<u32>,
    pub playing: bool,
    pub recording: bool,
    pub volume: f32,
    pub mute: bool,
    pub peak: f32,
    /// Where its sound goes / comes from now.
    pub output_now: Option<String>,
    /// Every output its sessions are on now (playing ones first choice).
    pub outputs_now: Vec<String>,
    pub input_now: Option<String>,
    pub output: Option<DevicePick>,
    pub input: Option<DevicePick>,
    pub pref: Option<AppPref>,
    pub solo: bool,
    /// What Windows' own per-app setting says for it now (None = follows the default), read from the system,
    /// not from a playing session: a change made in Windows' App volume and device preferences shows at once.
    pub routed: Option<String>,
    /// Outputs holding sessions of this app that are not where Windows routes it, while it is also on its route:
    /// the app picks its own device for them.
    pub own_picks: Vec<String>,
}

/// Running apps with sound, with live volume, mute and level.
#[tauri::command]
pub async fn guard_apps(app: AppHandle) -> Result<Vec<AppView>, String> {
    blocking(move || {
        let gs = settings(&app);
        let solo = guard(&app).and_then(|g| g.st.lock().solo.as_ref().map(|s| s.0.clone()));
        let me = std::process::id();
        let mut by: Vec<AppView> = Vec::new();
        let mut idle_outputs: Vec<Vec<String>> = Vec::new();
        let own = crate::audio_routing::owner::own_exe();
        for s in win::sessions(true)
            .into_iter()
            .filter(|s| s.pid != me && !s.exe.eq_ignore_ascii_case(&own) && !crate::audio_routing::owner::is_shared_host(&s.exe))
        {
            let i = match by.iter().position(|a| a.exe.eq_ignore_ascii_case(&s.exe)) {
                Some(i) => i,
                None => {
                    by.push(AppView {
                        exe: s.exe.clone(),
                        pids: Vec::new(),
                        playing: false,
                        recording: false,
                        volume: 1.0,
                        mute: false,
                        peak: 0.0,
                        output_now: None,
                        outputs_now: Vec::new(),
                        input_now: None,
                        output: wanted_output(&app, &s.exe),
                        input: gs.app(&s.exe).and_then(|a| a.input.clone()),
                        pref: gs.app(&s.exe).cloned(),
                        solo: solo.as_deref().is_some_and(|x| x.eq_ignore_ascii_case(&s.exe)),
                        routed: None,
                        own_picks: Vec::new(),
                    });
                    idle_outputs.push(Vec::new());
                    by.len() - 1
                }
            };
            let a = &mut by[i];
            if !a.pids.contains(&s.pid) {
                a.pids.push(s.pid);
            }
            if s.render {
                a.playing |= s.active;
                a.volume = s.volume;
                a.mute = s.mute;
                a.peak = a.peak.max(s.peak);
                if s.active || a.output_now.is_none() {
                    a.output_now = Some(s.device_id.clone());
                }
                note_output(&mut a.outputs_now, &mut idle_outputs[i], &s.device_id, s.active);
            } else {
                a.recording |= s.active;
                if s.active || a.input_now.is_none() {
                    a.input_now = Some(s.device_id.clone());
                }
            }
        }
        // Nothing playing: where its open (quiet) sessions are.
        for (a, idle) in by.iter_mut().zip(idle_outputs) {
            if a.outputs_now.is_empty() {
                a.outputs_now = idle;
            }
        }
        let default_out = devices::snapshot_defaults().into_iter().find(|d| d.flow == 0 && d.role == 0).map(|d| d.id);
        for a in by.iter_mut() {
            a.routed = a.pids.iter().find_map(|p| routed_cached(*p));
            let route = a.routed.clone().or_else(|| a.output.as_ref().map(|o| o.id.clone())).or_else(|| default_out.clone());
            if let Some(route) = route {
                a.own_picks = picks::own_picks(&route, &a.outputs_now);
            }
        }
        by.sort_by_key(|a| a.exe.to_lowercase());
        by
    })
    .await
}

/// Windows' per-app output of one process, read at most every 1.5 s (the Audio tab asks 10 times a second).
fn routed_cached(pid: u32) -> Option<String> {
    use std::sync::OnceLock;
    static C: OnceLock<Mutex<(Option<Instant>, HashMap<u32, Option<String>>)>> = OnceLock::new();
    let c = C.get_or_init(|| Mutex::new((None, HashMap::new())));
    let mut c = c.lock();
    if c.0.is_none_or(|t| t.elapsed() > Duration::from_millis(1500)) {
        *c = (Some(Instant::now()), HashMap::new());
    }
    if let Some(v) = c.1.get(&pid) {
        return v.clone();
    }
    let v = app_output::get_output(pid).ok().flatten();
    c.1.insert(pid, v.clone());
    v
}

/// Where an app's playback sessions are: the outputs with a session that
/// plays now (`active`), else the outputs holding only quiet ones. One app
/// can sit on two outputs (a browser's child processes), so it is a list.
fn note_output(playing: &mut Vec<String>, idle: &mut Vec<String>, device: &str, active: bool) {
    let list = if active { playing } else { idle };
    if !list.iter().any(|d| d == device) {
        list.push(device.to_string());
    }
}

/// Sets an app's microphone (Some = that device, None = Windows default).
#[tauri::command]
pub async fn guard_set_app_input(app: AppHandle, exe: String, device: Option<DevicePick>) -> Result<(), String> {
    blocking(move || {
        if !crate::audio_routing::valid_exe(&exe) {
            return Err(format!("Not an app name: {exe}"));
        }
        auto_snapshot(&app, &format!("Before changing {}'s microphone", short(&exe)), None);
        let mut gs = settings(&app);
        let from = gs.app(&exe).and_then(|a| a.input.clone());
        gs.app_mut(&exe).input = device.clone();
        gs.tidy();
        save_settings(&app, gs)?;
        let pids: Vec<u32> = app_output::processes().into_iter().filter(|(_, e)| e.eq_ignore_ascii_case(&exe)).map(|(p, _)| p).collect();
        let mut last = Ok(());
        for p in &pids {
            last = set_app_device(&app, *p, false, device.as_ref().map(|d| d.id.as_str()));
            if let Some(g) = guard(&app) {
                g.st.lock().applied_input.insert(*p);
            }
        }
        let l = |d: &Option<DevicePick>| d.as_ref().map(|d| d.name.clone()).unwrap_or_else(|| "Windows' default".into());
        log(&app, "app-input", short(&exe).to_string(), l(&from), l(&device), Cause::Lastshot, "changed in Lastshot");
        emit(&app);
        last
    })
    .await?
}

/// Sets an app's volume and/or mute now; `remember` keeps it for next time.
#[tauri::command]
pub async fn guard_set_app_volume(app: AppHandle, exe: String, volume: Option<f32>, mute: Option<bool>, remember: bool) -> Result<u32, String> {
    blocking(move || {
        let volume = volume.map(|v| v.clamp(0.0, 1.0));
        if mute.is_some() || remember {
            auto_snapshot(&app, &format!("Before changing {}'s volume", short(&exe)), None);
        }
        let n = win::set_app_volume(&exe, volume, mute);
        if remember {
            let mut gs = settings(&app);
            let p = gs.app_mut(&exe);
            if volume.is_some() {
                p.volume = volume;
            }
            if mute.is_some() {
                p.mute = mute;
            }
            save_settings(&app, gs)?;
        }
        if let Some(m) = mute {
            log(&app, "app-volume", short(&exe).to_string(), (if m { "not muted" } else { "muted" }).into(), (if m { "muted" } else { "not muted" }).into(), Cause::Lastshot, "changed in Lastshot");
        }
        Ok(n)
    })
    .await?
}

/// Per-app options kept by the guard (policy override, never-duck).
#[tauri::command]
pub async fn guard_set_app_options(app: AppHandle, exe: String, policy: Option<Policy>, no_duck: bool, forget_volume: bool) -> Result<GuardView, String> {
    blocking(move || {
        let mut gs = settings(&app);
        let p = gs.app_mut(&exe);
        p.policy = policy;
        p.no_duck = no_duck;
        if forget_volume {
            p.volume = None;
            p.mute = None;
        }
        gs.tidy();
        save_settings(&app, gs)?;
        Ok(view(&app))
    })
    .await?
}

/// Solo: hear only `exe` (every other app muted); None undoes it.
#[tauri::command]
pub async fn guard_solo(app: AppHandle, exe: Option<String>) -> Result<(), String> {
    blocking(move || {
        let g = guard(&app).ok_or("Not ready")?;
        let prev = {
            let mut st = g.st.lock();
            st.solo_exe.clear();
            st.solo_hands_off.clear();
            st.solo.take()
        };
        if let Some((_, pids)) = prev {
            for pid in pids {
                win::set_pid_volume(pid, None, Some(false), false);
            }
            persist(&app);
        }
        if let Some(exe) = exe {
            let me = std::process::id();
            let targets: Vec<win::Session> =
                win::sessions(false).into_iter().filter(|s| s.render && !s.mute && s.pid != me && !s.exe.eq_ignore_ascii_case(&exe)).collect();
            // Written down BEFORE anything is muted; if that fails nothing is muted.
            {
                let mut st = g.st.lock();
                for s in &targets {
                    st.ident.entry(s.pid).or_insert_with(|| win::identity(s.pid));
                    st.solo_exe.insert(s.pid, s.exe.clone());
                }
            }
            if !persist(&app) {
                g.st.lock().solo_exe.clear();
                return Err("Lastshot could not write down what it would mute, so it muted nothing.".into());
            }
            let mut muted = Vec::new();
            for s in &targets {
                if win::set_pid_volume(s.pid, None, Some(true), false) > 0 && !muted.contains(&s.pid) {
                    muted.push(s.pid);
                }
            }
            {
                let mut st = g.st.lock();
                st.solo_exe.retain(|p, _| muted.contains(p));
                st.solo = Some((exe, muted));
            }
            persist(&app);
        }
        emit(&app);
        Ok(())
    })
    .await?
}

#[tauri::command]
pub async fn guard_answer(app: AppHandle, id: u64, choice: String) -> Result<GuardView, String> {
    blocking(move || {
        answer(&app, id, &choice)?;
        Ok(view(&app))
    })
    .await?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Levels {
    pub output: f32,
    pub mic: f32,
}

/// Default output and microphone levels (for the bus meters).
#[tauri::command]
pub fn guard_levels() -> Levels {
    let (output, mic) = win::device_peaks();
    Levels { output, mic }
}

#[tauri::command]
pub async fn guard_mic_mute(app: AppHandle, mute: bool) -> Result<bool, String> {
    blocking(move || {
        let m = mic_set(&app, mute)?;
        log(&app, "mic", "Default microphone".into(), (!m).to_string(), m.to_string(), Cause::Lastshot, "changed in Lastshot");
        emit(&app);
        Ok(m)
    })
    .await?
}

#[cfg(test)]
mod fixd_tests {
    use super::*;


    fn app_q(pid: u32, now: &str) -> Question {
        Question::App { exe: "Widgets.exe".into(), pid, pids: vec![pid], render: true, mine: "vb1".into(), mine_name: "VB1".into(), now: now.into(), now_name: now.to_uppercase() }
    }

    #[test]
    fn an_app_on_two_outputs_plays_where_its_active_sessions_are() {
        // Brave: a quiet old session on vb3, the real sound on vb1 (the user's case).
        let (mut playing, mut idle) = (Vec::new(), Vec::new());
        note_output(&mut playing, &mut idle, "vb3", false);
        note_output(&mut playing, &mut idle, "vb1", true);
        note_output(&mut playing, &mut idle, "vb1", true);
        assert_eq!(playing, ["vb1"]);
        assert_eq!(idle, ["vb3"]);
        // Two playing outputs are both listed, once each.
        note_output(&mut playing, &mut idle, "aux", true);
        assert_eq!(playing, ["vb1", "aux"]);
    }

    #[test]
    fn several_processes_of_one_app_are_one_question_with_a_stable_id() {
        let mut pending = vec![Pending { id: 7, q: app_q(4101, "vb3"), at: Instant::now(), asked: 1 }];
        // The user's case: more WebView2 processes of the same app on the same other output.
        for pid in [4102, 4103, 4104] {
            assert_eq!(merge_question(&mut pending, &app_q(pid, "vb3")), Some(true));
        }
        assert_eq!(merge_question(&mut pending, &app_q(4102, "vb3")), Some(false), "the same again changes nothing: no emit, no flash");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, 7);
        // The app moves to a third output: the same question, new text.
        assert_eq!(merge_question(&mut pending, &app_q(4101, "aux")), Some(true));
        assert_eq!(pending.len(), 1);
        assert!(question_text(&pending[0].q).1.contains("AUX"));
        // Another app is a new question.
        let other = Question::App { exe: "Discord.exe".into(), pid: 1, pids: vec![1], render: true, mine: "vb1".into(), mine_name: "VB1".into(), now: "vb3".into(), now_name: "VB3".into() };
        assert_eq!(merge_question(&mut pending, &other), None);
    }

    #[test]
    fn buttons_read_in_full_and_tell_the_outputs_apart() {
        let q = app_q(1, "vb3");
        let q = if let Question::App { exe, pid, pids, render, mine, now, .. } = q {
            Question::App { exe, pid, pids, render, mine, mine_name: "VB1 (VB-Audio Voicemeeter VAIO)".into(), now, now_name: "VB3 (VB-Audio Voicemeeter VAIO)".into() }
        } else {
            unreachable!()
        };
        let (a, b, c) = question_buttons(&q);
        assert_eq!((a.as_str(), b.as_str(), c.as_str()), ("Use VB1", "Keep VB3", "Always use VB1"));
        let v = pending_view(&Pending { id: 1, q, at: Instant::now(), asked: 1 });
        assert_eq!(v.always_keep, "Always keep VB3");
    }

    #[test]
    fn a_conflict_is_asked_once_and_reads_calmly() {
        let c = Question::Conflict { exe: "Widgets.exe".into(), pids: vec![1, 2], render: true, mine: "vb1".into(), mine_name: "VB1".into(), others: "VB1 and VB3".into() };
        let mut pending = vec![Pending { id: 3, q: c.clone(), at: Instant::now(), asked: 1 }];
        assert_eq!(merge_question(&mut pending, &c), Some(false));
        let (title, body) = question_text(&c);
        assert_eq!(title, "Widgets uses two outputs");
        assert!(body.contains("keeps switching between VB1 and VB3") && body.contains("stopped moving it"), "{body}");
        let v = pending_view(&pending[0]);
        assert_eq!((v.kind, v.always_keep.as_str()), ("conflict", ""));
        assert_eq!(v.keep, "Leave Widgets alone");
    }

    #[test]
    fn a_question_waits_until_its_situation_is_gone() {
        let q = Question::Default { flow: 0, roles: vec![0, 1], mine: "arctis".into(), mine_name: "Arctis".into(), new: "tv".into(), new_name: "TV".into() };
        let mut d = HashMap::new();
        d.insert((0u8, 0u8), "tv".to_string());
        let alive = HashSet::new();
        let none = |_: u32, _: bool| None;
        assert!(still_applies(&q, &d, &alive, &none), "still on the TV: the question stays, however old");
        d.insert((0, 0), "arctis".into());
        assert!(!still_applies(&q, &d, &alive, &none), "back on the user's own: withdrawn");
        let a = Question::App { exe: "Discord.exe".into(), pid: 9, pids: vec![9], render: true, mine: "arctis".into(), mine_name: "Arctis".into(), now: "tv".into(), now_name: "TV".into() };
        let alive: HashSet<u32> = [9].into_iter().collect();
        let on_tv = |_: u32, _: bool| Some("tv".to_string());
        let home = |_: u32, _: bool| Some("arctis".to_string());
        assert!(still_applies(&a, &d, &alive, &on_tv));
        assert!(!still_applies(&a, &d, &alive, &home), "back on its device");
        assert!(!still_applies(&a, &d, &HashSet::new(), &on_tv), "the app ended");
        // Saved questions read back the same.
        let j = serde_json::to_string(&SavedQuestion { q: q.clone(), asked: 5 }).unwrap();
        let back: SavedQuestion = serde_json::from_str(&j).unwrap();
        assert_eq!(back.asked, 5);
    }
}

/// Windows' master volume and mute of the default playback (`render`) or
/// recording device, optionally changed; returns what it is now.
#[tauri::command]
pub async fn guard_master(render: bool, volume: Option<f32>, mute: Option<bool>) -> Result<(f32, bool), String> {
    blocking(move || win::master(render, volume, mute)).await?
}

/// For the tray's sound menus: the devices a person would pick (no Lastshot
/// cables, no Voicemeeter's) as (id, name, is the default now).
pub fn tray_devices(flow: Flow) -> Vec<(String, String, bool)> {
    let cables: HashSet<String> = cable_ids().into_iter().collect();
    let connected = active(flow);
    let current = devices::snapshot_defaults().into_iter().find(|d| d.flow == flow && d.role == 0).map(|d| d.id);
    keys::cycle_list(&[], &connected, &cables).into_iter().map(|(id, name)| (current.as_deref() == Some(id.as_str()), id, name)).map(|(c, id, name)| (id, name, c)).collect()
}

/// A tray click on a device: the same switch as the Audio page's.
pub fn tray_switch(app: &AppHandle, flow: Flow, id: &str) {
    let app = app.clone();
    let id = id.to_string();
    std::thread::spawn(move || {
        if let Err(e) = set_default_inner(&app, flow, false, &id, true) {
            crate::toast::show_info(&app, if flow == 0 { "Sound output did not change" } else { "Microphone did not change" }, &e);
        }
    });
}
